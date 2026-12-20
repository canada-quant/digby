/**
 * Instance-wide web-search provider configuration (ticket 6f4d42f2).
 *
 * On a self-hosted / Digby Edge instance there was NO way for an admin to
 * supply Bright Data credentials — the installer's env file is the only input
 * surface, and the edge installer never asks for them, so search_engine /
 * web_pipe / scrape tools failed outright with generic unreachable errors.
 * This service is the admin-settable store behind Admin → Settings → Web
 * search: a Bright Data API key (+ zone name), stored encrypted, resolved by
 * the search backend with env vars STILL TAKING PRECEDENCE when present
 * (backwards compatible with the cloud deploy, which configures the key via
 * docker env).
 *
 * Security model (mirrors coding/credentials.service.ts, per the ticket):
 *  - apiKeyEnc is AES-256-GCM at rest via the credentials.service helpers
 *    (key derived from JWT_SECRET) and is NEVER returned by any API response —
 *    the status read carries a masked preview (last 4 chars) only.
 *  - The zone is a NAME (web_unlocker1), not a secret — it is returned as-is.
 *  - provider is a slug ('brightdata' v1) so a second search provider can be
 *    added later without a migration.
 *
 * Resolution contract (pinned by search-provider-config.6f4d42f2.test.ts):
 *   resolveStoreBrightDataCredentials() — STORE-ONLY (the caller,
 *   brightdata-direct.ts, owns the env-first check so the env contract stays
 *   in one place). Best-effort: a DB error or an unreadable row resolves null
 *   (never throws — a broken store must not take down search on an instance
 *   whose creds come from env, because env is checked before this runs).
 *   resolveSearchCredentials() — the composite (env → store) the status read
 *   and the tests pin the ORDER on.
 *
 * Cache: the store read is cached in-process for 30 s (the model-endpoints
 * run-path-cache idiom — a coding/chat run hits the DB at most twice a
 * minute; mutations from THIS process clear it immediately, another worker's
 * converge within the TTL).
 */

import logger from '../../../utils/logger';
import { lastZoneFailure, clearZoneFailure, recordSearchConfigState, lastSearchProviderFailure, clearSearchProviderFailure } from './search-config-state';
import { noteWebSearchStoreArmed, noteWebSearchActiveProvider } from './instance-setup';
import { probeAccountZones, unblockerZones, serpZones, browserZones, zoneSaveErrorMessage, type ZoneProbe } from './brightdata-zone';
import { isSovereignProfile } from '../../../config/model-profile';
// The provider seam's PURE types leaf (zero imports) — the adapters themselves
// (axios) load lazily, only on a SearXNG save probe or an admin test search.
import {
  ALT_SEARCH_PROVIDER_IDS,
  SEARCH_PROVIDER_HOSTED,
  SEARCH_PROVIDER_LABEL,
  isAltSearchProviderId,
  isSearchProviderId,
  type AltSearchProviderId,
  type SearchProviderId,
} from '../../crossmodel/search-providers/types';
import type { AltProviderConfig, ResolvedSearchProvider } from '../../crossmodel/search-providers';

// BOTH heavy imports are LAZY (dynamic, cached): this service is reached from
// the search tier via dynamic import (brightdata-direct's credential
// resolution + mcp-search's pre-flight), and jest suites on that path mock
// axios/logger only. credentials.service statically imports config/database
// whose module load runs env validation → process.exit(1) on invalid env —
// an UNCATCHABLE exit that kills the jest worker. Keeping this module's load
// inert + the DATABASE_URL guard below means the store leg degrades to "no
// store creds" (never a crash) exactly like a DB outage; env-configured
// instances keep searching.
type CredentialsModule = typeof import('../coding/credentials.service');
let _credentials: CredentialsModule | null = null;
async function credentials(): Promise<CredentialsModule> {
  if (!_credentials) _credentials = await import('../coding/credentials.service');
  return _credentials;
}

type PrismaLike = NonNullable<typeof import('../../../config/database')['default']> extends infer T ? T : never;
let _prisma: PrismaLike | null = null;
async function db(): Promise<PrismaLike> {
  if (!_prisma) {
    _prisma = (await import('../../../config/database')).default;
  }
  return _prisma;
}

/** The one provider v1 knows: Bright Data (SERP + web unlocker). */
export const SEARCH_PROVIDER_BRIGHTDATA = 'brightdata';
/** Default Bright Data zone when neither env nor the store names one. */
export const DEFAULT_UNLOCKER_ZONE = 'web_unlocker1';

const CACHE_TTL_MS = 30_000;
const MAX_API_KEY_LEN = 512;
const MAX_ZONE_LEN = 64;
const ZONE_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface StoreSearchCreds {
  token: string;
  zone: string | null;
  serpZone: string | null;
  browserZone: string | null;
}

export interface ResolvedSearchCreds {
  token: string;
  zone: string;
  /** The zone SEARCH actually uses: serpZone (store/env), else the unlocker zone. */
  serpZone: string;
  /** 'env' = BRIGHTDATA_API_TOKEN (store ignored for the key) · 'store' = admin-set. */
  source: 'env' | 'store';
}

/** What Admin → Settings → Web search shows. NEVER carries the key itself. */
export interface WebSearchConfigStatus {
  provider: string;
  /** True when the store row exists (a key was saved), whether or not it is usable. */
  storeConfigured: boolean;
  /** False when the admin disabled the stored key (env creds are unaffected). */
  storeEnabled: boolean;
  /** True when the stored key no longer decrypts (JWT_SECRET rotated) — re-enter it. */
  storeReadable: boolean;
  /** Masked preview of the STORED key only ('••••1234'); null when none. The env key is the operator's own env — not echoed. */
  storePreview: string | null;
  zone: string | null;
  enabled: boolean;
  /** What the search backend resolves RIGHT NOW: 'env' | 'store' | null (not configured). */
  source: 'env' | 'store' | null;
  /** True when BRIGHTDATA_API_TOKEN is set in this process (store key ignored — precedence). */
  envPrecedence: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /**
   * The zone the search backend ACTUALLY uses right now (ticket 02f8c83f) —
   * row zone, else env zone, else DEFAULT_UNLOCKER_ZONE. Null when nothing is
   * configured. This is what the UI must show: `zone` alone is the STORED
   * value and reads as '(default: web_unlocker1)' exactly when the default is
   * the thing that is broken.
   */
  resolvedZone: string | null;
  /**
   * 2026-11-15: the zone SEARCH (search_engine / web_pipe's search leg) actually
   * uses — the resolved SERP zone when one is configured, else the unlocker
   * wire zone (the pre-2026-11-15 behavior). A Bright Data account with a
   * `serp`-type zone should route search there: it is the purpose-built
   * product (parsed SERP JSON via /request + brd_json=1, no captcha fighting)
   * while the unlocker zone scrapes through bot defenses.
   */
  resolvedSerpZone: string | null;
  /** The account's zone TYPE for resolvedSerpZone ('serp' is the goal; 'unblocker' = riding the unlocker; null = unknown). */
  serpZoneType: string | null;
  /** 2026-11-16 (reviewer b1): whether resolvedSerpZone EXISTS on the account — false = it does not, search is dead. */
  serpZoneVerified: boolean | null;
  /** The account's serp-type zones (the picker for the SERP zone field). */
  activeSerpZones: string[];
  /** The STORED serp zone (null = none saved; search falls back to the unlocker zone). */
  serpZone: string | null;
  /** 2026-11-15: the scraping-browser zone (browser_api type) — the browser_*
   *  tools' zone, consumed by the local --profile mcp gateway container
   *  (BRIGHTDATA_BROWSER_ZONE). The store field is the validated source of truth. */
  browserZone: string | null;
  /** The browser zone that resolves right now (store -> env BRIGHTDATA_BROWSER_ZONE). */
  resolvedBrowserZone: string | null;
  /** The account's TYPE for resolvedBrowserZone ('browser_api' is the goal). */
  browserZoneType: string | null;
  /** The account's browser_api-type zones (the browser zone picker). */
  activeBrowserZones: string[];
  /**
   * Whether `resolvedZone` was confirmed against the account's own zone list
   * (GET /zone/get_active_zones). true = exists · false = DOES NOT EXIST, every
   * search will answer HTTP 200 + empty body · null = could not be checked
   * (no credential, provider unreachable) — render as unverified, never green.
   */
  zoneVerified: boolean | null;
  /** Why the probe could not answer (only when zoneVerified is null). */
  zoneProbeError: string | null;
  /** Zones that exist on the account (empty when the probe could not answer). */
  activeZones: string[];
  /**
   * A zone rejection the search tier OBSERVED in this process (200 + empty
   * body + x-brd-err-code client_10002). Proof the configured zone is dead,
   * independent of what the zone list says.
   */
  zoneError: { zone: string; code: string; at: string } | null;
  /**
   * CHAT-6: the provider every search goes to RIGHT NOW. 'brightdata' unless
   * an admin explicitly selected another one — nothing switches on its own.
   */
  activeProvider: SearchProviderId;
  /** CHAT-6: set when the selected provider cannot run (key unreadable…) — search fails honestly, it never falls back. */
  activeProviderProblem: string | null;
  /** CHAT-6: the SearXNG / Brave / Kagi store rows. NEVER carries a key — only a masked preview. */
  providers: Record<AltSearchProviderId, AltProviderStatus>;
  /** CHAT-6: the last failure the ACTIVE non-Bright-Data provider returned in this process (cleared by a success or a save). */
  providerError: { provider: string; code: string; status: number | null; message: string; at: string } | null;
  /** CHAT-6: the active provider sends queries to a third-party service (false only for SearXNG). */
  activeProviderHosted: boolean;
  /** CHAT-6: MODEL_PROFILE=sovereign — its egress guard covers hosted MODEL APIs only; search providers stay reachable. */
  sovereignProfile: boolean;
  /** CHAT-6: an advisory from the save that produced this status (e.g. "saved unverified — SearXNG unreachable"). */
  saveNotice?: string | null;
}

/** CHAT-6: one SearXNG / Brave / Kagi store row as the admin panel sees it. */
export interface AltProviderStatus {
  /** A usable configuration is stored (SearXNG: a base URL; Brave/Kagi: a readable key). */
  configured: boolean;
  /** SearXNG only: the stored base URL (not a secret). */
  baseUrl: string | null;
  /** Brave/Kagi only: masked preview of the stored key ('••••1234'); null when none or unreadable. */
  keyPreview: string | null;
  /** Brave/Kagi only: false when a stored key no longer decrypts (JWT_SECRET rotated) — re-enter it. */
  readable: boolean;
  active: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

// ── Store resolution (cached) ────────────────────────────────────────────────

interface StoreCache { at: number; value: StoreSearchCreds | null }
let _storeCache: StoreCache | null = null;

/** Clear the store-resolution cache (save path + tests). */
export function __clearSearchCredsCache(): void {
  _storeCache = null;
  _activeCache = null;
}

/**
 * The STORED Bright Data credentials, or null when none are usable (no row,
 * disabled, or unreadable after a JWT_SECRET rotation). Never throws — a DB
 * outage must degrade to "no store creds", and the env-first caller keeps
 * env-configured instances searching.
 */
export async function resolveStoreBrightDataCredentials(): Promise<StoreSearchCreds | null> {
  const now = Date.now();
  if (_storeCache && now - _storeCache.at < CACHE_TTL_MS) { noteWebSearchStoreArmed(!!_storeCache.value); return _storeCache.value; }
  let value: StoreSearchCreds | null = null;
  try {
    // No DB configured in this process (jest suites, broken env) = no store.
    if (!process.env.DATABASE_URL) { _storeCache = { at: now, value: null }; return null; }
    const [prisma, cred] = await Promise.all([db(), credentials()]);
    const row = await prisma.searchProviderConfig.findUnique({
      where: { provider: SEARCH_PROVIDER_BRIGHTDATA },
    });
    if (row && row.enabled) {
      try {
        const token = cred.decryptValue(row.apiKeyEnc);
        if (token.trim()) value = { token, zone: row.zone ? row.zone : null, serpZone: row.serpZone ? row.serpZone : null, browserZone: row.browserZone ? row.browserZone : null };
      } catch {
        // JWT_SECRET rotated since the key was saved — unreadable, resolve null.
        logger.warn('web-search config: stored Bright Data key no longer decrypts (JWT_SECRET rotated?) — re-enter it in Admin → Settings → Web search', { source: 'search-provider-config' });
      }
    }
  } catch (err: any) {
    // Best-effort store: a DB error is NOT "no credentials configured" for the
    // resolution contract — but it IS the only answer we can give. Callers
    // treat env as checked-first, so only store-only instances see this.
    logger.warn(`web-search config: store read failed — ${err?.message || err}`, { source: 'search-provider-config' });
  }
  _storeCache = { at: now, value };
  // The instance-setup leaf (Admin → Setup, the Integrations / Feeds tabs, the
  // model-facing "not configured" texts) reads env only — tell it what the
  // store resolved so a store-armed instance never reads as "not set up".
  noteWebSearchStoreArmed(!!value);
  return value;
}

// ── CHAT-6: the active search provider (cached) ─────────────────────────────
//
// SELECTION MODEL: one row per provider in search_provider_configs (the same
// table, `provider` slug unique). A SearXNG / Brave / Kagi row with
// `active = true` is the instance's search backend; with no active row the
// backend is Bright Data — so every pre-CHAT-6 instance (no such rows, the
// column defaults false) keeps exactly its old behaviour, and nothing switches
// provider unless an admin saves a selection.

interface ActiveCache { at: number; value: ResolvedSearchProvider }
let _activeCache: ActiveCache | null = null;

const BRIGHTDATA_ACTIVE: ResolvedSearchProvider = { id: 'brightdata', config: null, problem: null };

/** Tell the instance-setup leaf which provider is armed (so the news tick, feeds and the checklist agree with the tier). */
function noteActive(value: ResolvedSearchProvider): void {
  noteWebSearchActiveProvider(value.config ? SEARCH_PROVIDER_LABEL[value.id] : null);
}

/** A stored row → a usable adapter config, or the reason it cannot run. */
async function altConfigFromRow(row: any): Promise<ResolvedSearchProvider> {
  const id = row?.provider as AltSearchProviderId;
  const label = SEARCH_PROVIDER_LABEL[id];
  if (id === 'searxng') {
    const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim() : '';
    if (!baseUrl) return { id, config: null, problem: `${label} has no base URL saved — an admin must enter it in Account → Admin → Settings → Web search (or select another provider).` };
    return { id, config: { id, baseUrl }, problem: null };
  }
  try {
    const apiKey = String((await credentials()).decryptValue(row.apiKeyEnc) || '').trim();
    if (!apiKey) return { id, config: null, problem: `${label} has no API key saved — an admin must re-enter it in Account → Admin → Settings → Web search (or select another provider).` };
    return { id, config: { id, apiKey } as AltProviderConfig, problem: null };
  } catch {
    logger.warn(`web-search config: stored ${label} key no longer decrypts (JWT_SECRET rotated?) — re-enter it in Admin → Settings → Web search`, { source: 'search-provider-config' });
    return { id, config: null, problem: `${label}'s stored API key no longer decrypts (JWT_SECRET was rotated) — an admin must re-enter it in Account → Admin → Settings → Web search (or select another provider).` };
  }
}

/**
 * CHAT-6: which provider the search tier must use RIGHT NOW. Bright Data when
 * nothing else is selected (and in any process with no DB). Cached 30 s; a
 * save in THIS process clears it.
 *
 * On a store READ failure the LAST known answer is kept (even past its TTL):
 * an instance whose admin chose SearXNG to keep queries in-house must not have
 * them sent to a hosted provider because the database blipped. With no
 * previous answer the default (Bright Data) applies — the same degradation
 * the Bright Data store leg has. Never throws.
 */
export async function resolveActiveSearchProvider(): Promise<ResolvedSearchProvider> {
  const now = Date.now();
  if (_activeCache && now - _activeCache.at < CACHE_TTL_MS) { noteActive(_activeCache.value); return _activeCache.value; }
  let value: ResolvedSearchProvider = BRIGHTDATA_ACTIVE;
  try {
    if (!process.env.DATABASE_URL) { _activeCache = { at: now, value }; noteActive(value); return value; }
    const prisma = await db();
    const table: any = (prisma as any).searchProviderConfig;
    // A partial prisma (older client, a suite that mocks only findUnique) has
    // no selection to read — that IS "nothing selected".
    if (typeof table?.findFirst === 'function') {
      const row = await table.findFirst({
        where: { active: true, provider: { in: [...ALT_SEARCH_PROVIDER_IDS] } },
        orderBy: { updatedAt: 'desc' },
      });
      if (row && isAltSearchProviderId(row.provider)) value = await altConfigFromRow(row);
    }
  } catch (err: any) {
    logger.warn(`web-search config: active-provider read failed — ${err?.message || err}${_activeCache ? ` (keeping the last known provider: ${_activeCache.value.id})` : ''}`, { source: 'search-provider-config' });
    if (_activeCache) value = _activeCache.value;
  }
  _activeCache = { at: now, value };
  noteActive(value);
  return value;
}

let _primer: NodeJS.Timeout | null = null;
/**
 * Keep the leaf's store note fresh in THIS process (self-host setup hardening,
 * 2026-10-20): resolve the admin-store key now and every CACHE_TTL_MS, so the
 * feed sweep, the news scheduler and the setup checklist agree with the
 * search tier before any search has run. A process with the env token never
 * polls (env wins — production is untouched); never throws; the timer never
 * keeps the process alive. CHAT-6: the same tick resolves the active provider,
 * so an instance searching through SearXNG / Brave / Kagi with no Bright Data
 * key reads as configured everywhere (an env-token process learns a non-Bright-Data
 * selection on its first search — it is "configured" either way).
 */
export function startWebSearchStorePrimer(): void {
  if ((process.env.BRIGHTDATA_API_TOKEN || '').trim()) { noteWebSearchStoreArmed(null); return; }
  if (_primer) return;
  const tick = () => {
    void resolveStoreBrightDataCredentials().catch(() => {});
    void resolveActiveSearchProvider().catch(() => {});
  };
  tick();
  _primer = setInterval(tick, CACHE_TTL_MS);
  _primer.unref?.();
}

/** Test seam. */
export function __stopWebSearchStorePrimer(): void {
  if (_primer) { clearInterval(_primer); _primer = null; }
}

/**
 * The composite resolution the search tier + status read use: env token first
 * (cloud-deploy backwards compatibility — the store can NEVER override env),
 * then the admin store. Null = this instance has no Bright Data credential.
 */
export async function resolveSearchCredentials(): Promise<ResolvedSearchCreds | null> {
  const envToken = (process.env.BRIGHTDATA_API_TOKEN || '').trim();
  if (envToken) {
    return { token: envToken, zone: envUnlockerZone(), serpZone: resolveSerpZone(null, null), source: 'env' };
  }
  const store = await resolveStoreBrightDataCredentials();
  if (store) {
    return { token: store.token, zone: resolveWireZone(store.zone), serpZone: resolveSerpZone(store.serpZone, store.zone), source: 'store' };
  }
  return null;
}

/**
 * THE one zone resolution — the single source of truth for "which zone name
 * goes on the wire" (ticket 02f8c83f, reviewer findings F1/F2).
 *
 * Before this existed there were TWO answers: `resolveSearchCredentials()`
 * computed `envZone || store.zone || DEFAULT` while `brightdata-direct`'s store
 * leg computed `store.zone || DEFAULT`. Every compose file ships
 * `BRIGHTDATA_WEB_UNLOCKER_ZONE=${BRIGHTDATA_WEB_UNLOCKER_ZONE:-web_unlocker1}`,
 * so the env zone is ALWAYS set — which made the two answers differ on a plain
 * compose install and produced both failure modes:
 *   - false GREEN: env zone real + stored zone dead → the panel reported the
 *     (unused) env zone as verified while the dead STORED zone went on the
 *     wire. The original silent-death defect, still green.
 *   - false RED: env zone dead + stored zone real → the panel screamed "search
 *     is silently dead" about a config that worked.
 *
 * ORDER, and why: a STORED zone is the operator's explicit choice for that
 * stored key, so it wins. The env zone is the fallback (it is what an operator
 * who sets BRIGHTDATA_WEB_UNLOCKER_ZONE means when the store names nothing),
 * then the built-in default last. Putting env first would let a compose default
 * of `web_unlocker1` permanently shadow the admin fix saved in the store —
 * i.e. it would undo the exact operational repair this ticket is about.
 *
 * Every consumer MUST call this: `resolveSearchCredentials`, the status read,
 * the save-path validation and `resolveDirectBrightDataCreds` (the wire).
 */
export function resolveWireZone(storeZone: string | null | undefined): string {
  return String(storeZone ?? '').trim() || envUnlockerZone() || DEFAULT_UNLOCKER_ZONE;
}

/**
 * THE search-zone resolution (2026-11-15): which zone name goes on the wire for
 * search_engine's SERP ladder. ORDER: a stored serpZone is the operator's
 * explicit choice → then env BRIGHTDATA_SERP_ZONE → then the UNLOCKER wire zone
 * (the pre-2026-11-15 behavior, so an upgrade without a serp zone changes
 * nothing). `storeZone` (the unlocker store row zone) is needed only for that
 * final fallback leg so the env-unlocker zone precedence rules hold.
 */
export function resolveSerpZone(storeSerpZone: string | null | undefined, storeZone: string | null | undefined): string {
  return String(storeSerpZone ?? '').trim()
    || envSerpZone()
    || resolveWireZone(storeZone);
}

/** The env SERP zone name, or '' when unset. */
function envSerpZone(): string {
  return (process.env.BRIGHTDATA_SERP_ZONE || '').trim();
}

/** The env zone name, or '' when unset (the fallback for a store credential that names no zone). */
function envUnlockerZone(): string {
  return (process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE || '').trim();
}

// ── Status read (admin) ──────────────────────────────────────────────────────

const mask = (v: string) => `••••${v.length > 4 ? v.slice(-4) : ''}`;

/** The Admin → Settings → Web search status. Never returns the key. */
export async function getWebSearchConfigStatus(opts: { skipZoneProbeCache?: boolean } = {}): Promise<WebSearchConfigStatus> {
  const resolved = await resolveSearchCredentials();
  const row = await (async () => {
    try {
      if (!process.env.DATABASE_URL) return null;
      const prisma = await db();
      return await prisma.searchProviderConfig.findUnique({ where: { provider: SEARCH_PROVIDER_BRIGHTDATA } });
    } catch { return null; }
  })();
  const storePreview = row ? await (async () => {
    try { return mask((await credentials()).decryptValue(row.apiKeyEnc)); } catch { return null; }
  })() : null;

  // Ticket 02f8c83f: the zone the backend ACTUALLY puts on the wire and whether
  // it exists on the account. `resolved.zone` IS the wire zone for BOTH legs now
  // that the store leg goes through resolveWireZone (F1) — computing anything
  // else here is what made the panel disagree with the tier. The env leg can
  // yield '' when BRIGHTDATA_WEB_UNLOCKER_ZONE is unset while brightdata-direct
  // falls back to the default, so normalize that one case.
  const resolvedZone = resolved ? (resolved.zone || DEFAULT_UNLOCKER_ZONE) : null;
  // 2026-11-15: what search actually rides — the resolved SERP zone (falls
  // back to the unlocker wire zone when no serp zone is configured).
  const resolvedSerpZone = resolved ? (resolved.serpZone || DEFAULT_UNLOCKER_ZONE) : null;
  let zoneVerified: boolean | null = null;
  let zoneProbeError: string | null = null;
  let activeZones: string[] = [];
  let activeSerpZones: string[] = [];
  let serpZoneType: string | null = null;
  let serpZoneVerified: boolean | null = null;
  let activeBrowserZones: string[] = [];
  let browserZoneType: string | null = null;
  const resolvedBrowserZone = row?.browserZone?.trim() || (process.env.BRIGHTDATA_BROWSER_ZONE || '').trim() || null;
  if (resolved && resolvedZone) {
    const probe: ZoneProbe = await probeAccountZones(resolved.token, { skipCache: opts.skipZoneProbeCache });
    if (probe.ok) {
      activeZones = unblockerZones(probe.zones);
      activeSerpZones = serpZones(probe.zones);
      activeBrowserZones = browserZones(probe.zones);
      const all = probe.zones.map(z => z.name);
      // Verify against EVERY zone the account has (any type): naming a
      // residential/serp zone by mistake must not read as "does not exist".
      zoneVerified = all.includes(resolvedZone);
      // The account's own TYPE for the zone search rides — the UI's honest
      // verdict: 'serp' is the purpose-built product, 'unblocker' means search
      // is riding the unlocker (works, captcha-prone on google).
      if (resolvedSerpZone) {
        const serpNamed = probe.zones.find(z => z.name === resolvedSerpZone);
        serpZoneType = serpNamed?.type ?? null;
        // 2026-11-16 (reviewer b1): the SERP zone gets the same existence
        // verdict as the unlocker zone — false means "the zone search rides
        // does not exist", not merely "unknown type".
        serpZoneVerified = !!serpNamed;
      }
      if (resolvedBrowserZone) {
        browserZoneType = probe.zones.find(z => z.name === resolvedBrowserZone)?.type ?? null;
      }
      // A zone confirmed to exist is GOOD again — drop any rejection recorded
      // before the fix, so a repaired config stops rendering the old failure
      // (reviewer F3).
      if (zoneVerified) clearZoneFailure();
    } else {
      zoneProbeError = probe.reason ?? 'zone list unavailable';
    }
  }
  // Only a rejection of the zone THAT IS IN USE now counts as current evidence.
  // A stale record about a zone the operator has since replaced would otherwise
  // contradict a verified verdict and blame the new zone for the old failure.
  const seen = lastZoneFailure();
  const zoneError = seen && seen.zone === resolvedZone && zoneVerified !== true
    ? { zone: seen.zone, code: seen.code, at: new Date(seen.at).toISOString() }
    : null;

  return {
    provider: SEARCH_PROVIDER_BRIGHTDATA,
    storeConfigured: !!row,
    storeEnabled: !!row?.enabled,
    storeReadable: !!row && storePreview !== null,
    storePreview,
    zone: row?.zone ?? null,
    serpZone: row?.serpZone ?? null,
    enabled: row ? row.enabled : false,
    source: resolved ? resolved.source : null,
    envPrecedence: !!(process.env.BRIGHTDATA_API_TOKEN || '').trim(),
    updatedAt: row ? row.updatedAt.toISOString() : null,
    updatedBy: row?.updatedBy ?? null,
    resolvedZone,
    resolvedSerpZone,
    serpZoneType,
    serpZoneVerified,
    activeSerpZones,
    browserZone: row?.browserZone ?? null,
    resolvedBrowserZone,
    browserZoneType,
    activeBrowserZones,
    zoneVerified,
    zoneProbeError,
    activeZones,
    zoneError,
    ...(await altProvidersStatus()),
  };
}

// ── CHAT-6: SearXNG / Brave / Kagi status ────────────────────────────────────

// No row = nothing stored: `readable` is false ONLY for a stored key that no longer decrypts.
const emptyAltStatus = (): AltProviderStatus => ({
  configured: false, baseUrl: null, keyPreview: null, readable: true, active: false, updatedAt: null, updatedBy: null,
});

/** The CHAT-6 half of the status read. Best-effort: a store failure reads as "nothing stored", never a 500. */
async function altProvidersStatus(): Promise<Pick<WebSearchConfigStatus, 'activeProvider' | 'activeProviderProblem' | 'providers' | 'providerError' | 'activeProviderHosted' | 'sovereignProfile'>> {
  const active = await resolveActiveSearchProvider();
  const providers: Record<AltSearchProviderId, AltProviderStatus> = { searxng: emptyAltStatus(), brave: emptyAltStatus(), kagi: emptyAltStatus() };
  const rows: any[] = await (async () => {
    try {
      if (!process.env.DATABASE_URL) return [];
      const table: any = ((await db()) as any).searchProviderConfig;
      if (typeof table?.findMany !== 'function') return [];
      const r = await table.findMany({ where: { provider: { in: [...ALT_SEARCH_PROVIDER_IDS] } } });
      return Array.isArray(r) ? r : [];
    } catch { return []; }
  })();
  for (const row of rows) {
    const id: unknown = row?.provider;
    if (!isAltSearchProviderId(id)) continue;
    const s = providers[id];
    s.active = !!row.active;
    s.updatedAt = row.updatedAt ? new Date(row.updatedAt).toISOString() : null;
    s.updatedBy = row.updatedBy ?? null;
    if (row.provider === 'searxng') {
      s.baseUrl = typeof row.baseUrl === 'string' && row.baseUrl ? row.baseUrl : null;
      s.configured = !!s.baseUrl;
      s.readable = true;
    } else {
      // The key is decrypted ONLY to mask it — the plaintext never leaves this function.
      s.keyPreview = await (async () => {
        try { const k = String((await credentials()).decryptValue(row.apiKeyEnc) || ''); return k ? mask(k) : null; } catch { return null; }
      })();
      s.readable = s.keyPreview !== null;
      s.configured = s.readable;
    }
  }
  const seen = lastSearchProviderFailure();
  const providerError = seen && seen.provider === active.id
    ? { provider: seen.provider, code: seen.code, status: typeof seen.status === 'number' ? seen.status : null, message: seen.message, at: new Date(seen.at).toISOString() }
    : null;
  return {
    activeProvider: active.id,
    activeProviderProblem: active.problem,
    providers,
    providerError,
    activeProviderHosted: SEARCH_PROVIDER_HOSTED[active.id],
    sovereignProfile: isSovereignProfile(),
  };
}

// ── Save (admin) ─────────────────────────────────────────────────────────────

export interface SaveWebSearchConfigInput {
  /** The Bright Data API key. Optional when only zone/enabled change. Never echoed back. */
  apiKey?: string;
  /** Zone name (e.g. web_unlocker1). Empty string clears it (default applies). */
  zone?: string;
  /**
   * 2026-11-15: dedicated SERP-type zone for search_engine. Empty string clears
   * it (search falls back to the unlocker zone). Validated TYPE-AWARE: a zone
   * that exists but is not `serp`-type is refused with the account's serp
   * zones named (best-effort, like the zone check).
   */
  serpZone?: string;
  /**
   * 2026-11-15: scraping-browser zone (browser_api type) for the browser_*
   * tools — consumed by the local --profile mcp gateway container. Empty string
   * clears it. Validated like serpZone: nonexistent or wrong-type zones are
   * refused with the account's real zones named.
   */
  browserZone?: string;
  /** Enable/disable the stored key (env creds unaffected). */
  enabled?: boolean;
  /** Delete the stored configuration entirely. */
  clear?: boolean;
  /**
   * CHAT-6: select the provider every search goes to. 'brightdata' restores
   * the default. A non-Bright-Data provider must be configured (after this
   * save's own changes) or the save is refused.
   */
  activeProvider?: string;
  /** CHAT-6: SearXNG — the instance's base URL (not a secret), or clear. */
  searxng?: { baseUrl?: string; clear?: boolean };
  /** CHAT-6: Brave Search API — the subscription token (encrypted, never echoed), or clear. */
  brave?: { apiKey?: string; clear?: boolean };
  /** CHAT-6: Kagi Search API — the bot token (encrypted, never echoed), or clear. */
  kagi?: { apiKey?: string; clear?: boolean };
}

/**
 * Reject a save whose zone does not exist on the account (ticket 02f8c83f).
 *
 * Throws the operator-actionable Error the route maps to a 400. Stays silent
 * (returns) when the zone cannot be verified — the probe is best-effort and an
 * unverifiable provider must never block the operator from fixing a zone.
 *
 * Verified: an explicit zone that is absent from the account's zone list is
 * rejected, AND so is an omitted/blank one whose DEFAULT fallback is absent (the
 * exact live trap: zone=null → 'web_unlocker1' → every search answered 200 with
 * an empty body). A zone that merely LOOKS wrong but exists is written as-is.
 */
async function validateZoneOnSave(args: {
  /** The plaintext key from THIS save, when one was supplied. */
  apiKey?: string;
  /** The zone being written: undefined = untouched, null = cleared, string = set. */
  zone: string | null | undefined;
  existing: any;
}): Promise<void> {
  const { apiKey, zone, existing } = args;
  // Nothing about the zone changed and no new key arrived → nothing to verify.
  if (zone === undefined && apiKey === undefined) return;
  // A new key can belong to a DIFFERENT account, so both the explicit-zone and
  // the default-fallback legs are worth checking whenever either changes.

  const token = (apiKey !== undefined ? String(apiKey).trim() : '') || await storedToken(existing);
  if (!token) return; // nothing to probe with — save unverified

  // F2 (reviewer): validate the zone that will ACTUALLY go on the wire, via the
  // one shared resolver — not a locally re-derived target. The reviewer
  // measured the bug this replaces: env zone real + row zone null was SAVED
  // while the wire used the (absent) default, i.e. the live incident's exact
  // input slipped through a check that looked at the env zone instead.
  const nextStoreZone = typeof zone === 'string' ? zone : (zone === null ? null : (existing?.zone ?? null));
  const target = resolveWireZone(nextStoreZone);
  if (!target) return;

  const probe = await probeAccountZones(token);
  if (!probe.ok) return; // provider unreachable → save unverified, never block
  const names = probe.zones.map(z => z.name);
  if (names.includes(target)) return;

  // The copy names the DEFAULT only when that is genuinely what resolved.
  const fromDefault = !nextStoreZone && !envUnlockerZone();
  throw new Error(zoneSaveErrorMessage(target, probe.zones, { fromDefault }));
}

/** The stored key in plaintext, or '' when there is none / it no longer decrypts. */
async function storedToken(existing: any): Promise<string> {
  if (!existing?.apiKeyEnc) return '';
  try { return String((await credentials()).decryptValue(existing.apiKeyEnc) || '').trim(); } catch { return ''; }
}

/**
 * Type-aware SERP zone validation (2026-11-15): a zone that exists but is NOT
 * `serp`-type gets search nothing (a `browser_api`/`res_rotating` zone answers
 * differently; an `unblocker` zone works but is the captcha-prone path the
 * field exists to move OFF of). Refuse at save time with the account's actual
 * serp zones named. Best-effort by the same contract as validateZoneOnSave:
 * an unreachable probe never blocks the operator.
 */
async function validateSerpZoneOnSave(args: {
  apiKey?: string;
  serpZone: string | null | undefined;
  existing: any;
}): Promise<void> {
  const { apiKey, serpZone, existing } = args;
  if (serpZone === undefined && apiKey === undefined) return;
  // 2026-11-16 (re-review blocker 1): validate the zone that will ACTUALLY be
  // stored after this save — a key rotation (apiKey only, serpZone undefined)
  // previously fell through the guards with serpZone===undefined and threw
  // `Search zone "undefined" does not exist`, blocking every rotation on a
  // reachable provider. Same nextStore derivation as validateZoneOnSave.
  const nextStoreSerpZone = typeof serpZone === 'string' ? serpZone : (serpZone === null ? null : (existing?.serpZone ?? null));
  if (nextStoreSerpZone === null) return; // cleared or none stored — search rides the unlocker zone, always valid

  const token = (apiKey !== undefined ? String(apiKey).trim() : '') || await storedToken(existing);
  if (!token) return; // nothing to probe with — save unverified

  const probe = await probeAccountZones(token);
  if (!probe.ok) return; // provider unreachable → save unverified, never block
  const named = probe.zones.find(z => z.name === nextStoreSerpZone);
  // 2026-11-16 (reviewer b1): a zone that does not exist is REFUSED here, not
  // silently saved. The generic zone check never sees serpZone (it validates
  // only the unlocker leg), and the status surface showed a typo'd serp zone
  // as "unverified" — so a nonexistent serpZone previously saved cleanly while
  // every search_engine call answered HTTP 200 + empty body (client_10002),
  // the exact invisible-outage class the unlocker check exists to make
  // impossible. Same refusal copy as the unlocker leg, serp-names substituted.
  if (!named) {
    const serpNames = serpZones(probe.zones);
    const listed = serpNames.length ? serpNames.join(', ') : probe.zones.map(z => z.name).join(', ');
    throw new Error(
      `Search zone "${nextStoreSerpZone}" does not exist on this Bright Data account (provider err-code client_10002 / HTTP 407 "Zone not found"). `
      + 'Left as is, every search_engine call would answer HTTP 200 with an empty body — the settings page would look healthy while search is dead. '
      + `Active zones on this account: ${listed || '(none listed)'}. `
      + 'Save again with one of those zone names (a `serp`-type zone for search), or clear the Search zone field to keep riding the unlocker zone. The API key itself is fine — do not rotate it.',
    );
  }
  if (named.type === 'serp') return;

  const serpNames = serpZones(probe.zones);
  throw new Error(
    `serpZone "${nextStoreSerpZone}" is a ${named.type}-type zone, not a SERP zone — search_engine needs a \`serp\`-type zone`
    + (serpNames.length ? ` (this account's serp zones: ${serpNames.join(', ')})` : ' (this account has no serp-type zone — leave the field empty and search keeps riding the unlocker zone)'),
  );
}

/**
 * 2026-11-15 (PR #43, re-based on main's stricter serp validation): the
 * scraping-browser zone gets the SAME save-time rigor as the SERP zone —
 * next-store derivation (a key rotation alone must not trip on the stored
 * zone), nonexistent zones REFUSED (the browser_* tools would fail every
 * navigation with a zone-not-found the settings page cannot see), and
 * wrong-type zones refused with the account's browser zones named.
 */
async function validateBrowserZoneOnSave(args: {
  apiKey?: string;
  browserZone: string | null | undefined;
  existing: any;
}): Promise<void> {
  const { apiKey, browserZone, existing } = args;
  if (browserZone === undefined && apiKey === undefined) return;
  // Same nextStore derivation as validateSerpZoneOnSave: validate the zone
  // that will ACTUALLY be stored after this save.
  const nextStoreBrowserZone = typeof browserZone === 'string' ? browserZone : (browserZone === null ? null : (existing?.browserZone ?? null));
  if (nextStoreBrowserZone === null) return; // cleared or none stored — the gateway falls back to its env zone

  const token = (apiKey !== undefined ? String(apiKey).trim() : '') || await storedToken(existing);
  if (!token) return; // nothing to probe with — save unverified

  const probe = await probeAccountZones(token);
  if (!probe.ok) return; // provider unreachable → save unverified, never block
  const named = probe.zones.find(z => z.name === nextStoreBrowserZone);
  if (!named) {
    const browserNames = browserZones(probe.zones);
    const listed = browserNames.length ? browserNames.join(', ') : probe.zones.map(z => z.name).join(', ');
    throw new Error(
      `Browser zone "${nextStoreBrowserZone}" does not exist on this Bright Data account. `
      + 'Left as is, every browser_* tool call would fail its navigation with a zone-not-found error the settings page cannot see. '
      + `Active zones on this account: ${listed || '(none listed)'}. `
      + 'Save again with one of those zone names (a `browser_api`-type Scraping Browser zone), or clear the Browser zone field to leave the gateway on its BRIGHTDATA_BROWSER_ZONE env value. The API key itself is fine — do not rotate it.',
    );
  }
  if (String(named.type || '').toLowerCase() === 'browser_api') return;

  const browserNames = browserZones(probe.zones);
  throw new Error(
    `browserZone "${nextStoreBrowserZone}" is a ${named.type}-type zone, not a Scraping Browser zone — the browser_* tools need a \`browser_api\`-type zone`
    + (browserNames.length ? ` (this account's browser zones: ${browserNames.join(', ')})` : ' (this account has no browser_api-type zone — leave the field empty and keep the gateway on its env value)'),
  );
}

/**
 * Save the web-search configuration (Admin → Settings → Web search). Throws
 * Error with an operator-actionable message on validation failures (the route
 * maps it to a 400). After a save the resolver caches are cleared, so the next
 * search uses the new configuration immediately in THIS process (workers
 * converge within the TTL).
 *
 * A body with only the pre-CHAT-6 fields (apiKey / zone / serpZone / enabled /
 * clear) takes the Bright Data path below UNCHANGED. CHAT-6 fields
 * (activeProvider / searxng / brave / kagi) are validated in full before
 * anything is written.
 */
export async function saveWebSearchConfig(
  input: SaveWebSearchConfigInput,
  updatedBy: string,
): Promise<WebSearchConfigStatus> {
  const by = String(updatedBy || 'admin').slice(0, 120);
  const hasAlt = input.activeProvider !== undefined || input.searxng !== undefined || input.brave !== undefined || input.kagi !== undefined;
  if (!hasAlt) return saveBrightDataConfig(input, by);
  return saveWithProviders(input, by);
}

// ── CHAT-6: provider selection + SearXNG / Brave / Kagi save ─────────────────

const MAX_BASE_URL_LEN = 512;

/**
 * Validate + normalize a SearXNG base URL. Throws the operator-facing Error.
 * Internal hostnames and private addresses are ALLOWED on purpose: the
 * instance is the operator's own (http://searxng:8080 on the compose network
 * is the expected shape), and only an admin can set it.
 */
export function normalizeSearxngBaseUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('SearXNG base URL must not be empty (use clear to remove the SearXNG configuration).');
  if (s.length > MAX_BASE_URL_LEN) throw new Error(`SearXNG base URL too long (max ${MAX_BASE_URL_LEN} chars).`);
  if (/[\s\0]/.test(s)) throw new Error('SearXNG base URL must not contain whitespace.');
  if (!/^https?:\/\//i.test(s)) throw new Error('SearXNG base URL must start with http:// or https:// (e.g. http://searxng:8080).');
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`SearXNG base URL is not a valid URL (got "${s.slice(0, 60)}").`); }
  if (u.username || u.password) {
    throw new Error('SearXNG base URL must not carry credentials (user:pass@…) — Digby sends none to SearXNG, and the URL is shown back in the admin panel.');
  }
  if (u.search || u.hash) throw new Error('SearXNG base URL must not carry a query string or fragment — enter the instance root (e.g. http://searxng:8080).');
  // A pasted search page URL (…/search) is the instance root plus /search.
  const path = u.pathname.replace(/\/+$/, '').replace(/\/search$/i, '');
  return `${u.protocol}//${u.host}${path}`;
}

function validateProviderKey(label: string, raw: unknown): string {
  const key = String(raw ?? '').trim();
  if (!key) throw new Error(`${label} API key must not be empty (use clear to remove it).`);
  if (key.length > MAX_API_KEY_LEN) throw new Error(`${label} API key too long (max ${MAX_API_KEY_LEN} chars).`);
  if (/[\n\r\0]/.test(key)) throw new Error(`${label} API key must be a single line.`);
  return key;
}

/** One planned write for a CHAT-6 provider row. */
type AltPlan =
  | { id: AltSearchProviderId; op: 'clear' }
  | { id: 'searxng'; op: 'set'; baseUrl: string }
  | { id: 'brave' | 'kagi'; op: 'set'; apiKey: string };

/** The provider rows, keyed by slug (best-effort: [] on a missing method). */
async function readAltRows(prisma: any): Promise<Map<string, any>> {
  const table: any = prisma?.searchProviderConfig;
  if (typeof table?.findMany !== 'function') return new Map();
  const rows = await table.findMany({ where: { provider: { in: [...ALT_SEARCH_PROVIDER_IDS] } } });
  return new Map((Array.isArray(rows) ? rows : []).map((r: any) => [String(r.provider), r]));
}

/**
 * Save-time SearXNG probe — the zone check's contract applied to SearXNG:
 * a VERIFIABLY wrong instance (JSON format off, a redirect, an auth wall, a
 * non-SearXNG answer) is refused with the fix named; an UNREACHABLE one
 * (timeout, DNS, 5xx, its limiter) is saved unverified with a notice — an
 * instance that is still starting must never block the operator.
 */
async function probeSearxngOnSave(baseUrl: string): Promise<string | null> {
  const { createSearxngProvider, WebSearchProviderError } = await import('../../crossmodel/search-providers');
  try {
    await createSearxngProvider({ baseUrl }).search('open source', { timeoutMs: 8_000, maxResults: 1 });
    return null;
  } catch (err: any) {
    if (err instanceof WebSearchProviderError && !err.retryable) throw new Error(err.message);
    const why = err instanceof WebSearchProviderError ? err.message : String(err?.message || err);
    return `Saved, but SearXNG could not be verified right now: ${why} Use "Test search" once the instance is reachable.`;
  }
}

async function saveWithProviders(input: SaveWebSearchConfigInput, by: string): Promise<WebSearchConfigStatus> {
  // ── 1. Validate everything (pure) ─────────────────────────────────────────
  let nextActive: SearchProviderId | undefined;
  if (input.activeProvider !== undefined) {
    const v = String(input.activeProvider).trim().toLowerCase();
    if (!isSearchProviderId(v)) throw new Error(`activeProvider must be one of brightdata, searxng, brave, kagi (got "${String(input.activeProvider).slice(0, 40)}").`);
    nextActive = v;
  }
  const plans: AltPlan[] = [];
  for (const id of ALT_SEARCH_PROVIDER_IDS) {
    const part = (input as any)[id] as { baseUrl?: unknown; apiKey?: unknown; clear?: unknown } | undefined;
    if (part === undefined || part === null) continue;
    if (typeof part !== 'object') throw new Error(`${id} must be an object.`);
    if (part.clear) { plans.push({ id, op: 'clear' }); continue; }
    if (id === 'searxng') {
      if (part.baseUrl === undefined) continue;
      plans.push({ id, op: 'set', baseUrl: normalizeSearxngBaseUrl(part.baseUrl) });
    } else {
      if (part.apiKey === undefined) continue;
      plans.push({ id, op: 'set', apiKey: validateProviderKey(SEARCH_PROVIDER_LABEL[id], part.apiKey) });
    }
  }

  const prisma: any = await db();
  const rows = await readAltRows(prisma);
  const currentActive: SearchProviderId = (() => {
    for (const id of ALT_SEARCH_PROVIDER_IDS) if (rows.get(id)?.active) return id;
    return 'brightdata';
  })();
  const finalActive: SearchProviderId = nextActive ?? currentActive;

  // ── 2. Consistency: never leave the selection pointing at nothing ─────────
  for (const p of plans) {
    if (p.op === 'clear' && p.id === finalActive) {
      throw new Error(`${SEARCH_PROVIDER_LABEL[p.id]} is the active web-search provider — select another provider first (or in the same save), then clear it.`);
    }
  }
  if (nextActive && nextActive !== 'brightdata') {
    const plan = plans.find(p => p.id === nextActive);
    const row = rows.get(nextActive);
    const willBeConfigured = plan
      ? plan.op === 'set'
      : nextActive === 'searxng'
        ? !!(row && typeof row.baseUrl === 'string' && row.baseUrl.trim())
        : !!(row && await (async () => { try { return !!String((await credentials()).decryptValue(row.apiKeyEnc) || '').trim(); } catch { return false; } })());
    if (!willBeConfigured) {
      const what = nextActive === 'searxng' ? 'a base URL' : (row ? 'a readable API key (the stored one no longer decrypts — re-enter it)' : 'an API key');
      throw new Error(`${SEARCH_PROVIDER_LABEL[nextActive]} cannot be selected yet — save ${what} for it first.`);
    }
  }

  // ── 3. Probe a NEW SearXNG URL (refuses a verifiably broken instance) ─────
  const notices: string[] = [];
  for (const p of plans) {
    if (p.id === 'searxng' && p.op === 'set' && p.baseUrl !== rows.get('searxng')?.baseUrl) {
      const notice = await probeSearxngOnSave(p.baseUrl);
      if (notice) notices.push(notice);
    }
  }

  // ── 4. Write ──────────────────────────────────────────────────────────────
  for (const p of plans) {
    const label = SEARCH_PROVIDER_LABEL[p.id];
    if (p.op === 'clear') {
      await prisma.searchProviderConfig.deleteMany({ where: { provider: p.id } });
      logger.info(`web-search config: ${label} configuration cleared (by ${by})`, { source: 'search-provider-config' });
      continue;
    }
    const data = p.id === 'searxng'
      // SearXNG takes no key — apiKeyEnc holds '' (the column is NOT NULL).
      ? { baseUrl: (p as any).baseUrl, apiKeyEnc: '' }
      : { apiKeyEnc: (await credentials()).encryptValue((p as any).apiKey), baseUrl: null };
    await prisma.searchProviderConfig.upsert({
      where: { provider: p.id },
      create: { provider: p.id, ...data, enabled: true, active: false, updatedBy: by },
      update: { ...data, updatedBy: by },
    });
    // Never log the value — the base URL is not a secret, but the key is.
    logger.info(`web-search config: ${label} ${p.id === 'searxng' ? `base URL saved (${(p as any).baseUrl})` : 'key saved'} (by ${by})`, { source: 'search-provider-config' });
  }

  // Pre-CHAT-6 Bright Data fields in the same body ride the unchanged path.
  if (input.apiKey !== undefined || input.zone !== undefined || input.serpZone !== undefined || input.enabled !== undefined || input.clear !== undefined) {
    await saveBrightDataConfig({ apiKey: input.apiKey, zone: input.zone, serpZone: input.serpZone, enabled: input.enabled, clear: input.clear }, by);
  }

  if (nextActive && nextActive !== currentActive) {
    if (nextActive === 'brightdata') {
      await prisma.searchProviderConfig.updateMany({ where: { active: true }, data: { active: false } });
    } else {
      await prisma.$transaction([
        prisma.searchProviderConfig.updateMany({ where: { active: true, NOT: { provider: nextActive } }, data: { active: false } }),
        prisma.searchProviderConfig.update({ where: { provider: nextActive }, data: { active: true, updatedBy: by } }),
      ]);
    }
    logger.info(`web-search config: active search provider ${SEARCH_PROVIDER_LABEL[currentActive]} → ${SEARCH_PROVIDER_LABEL[nextActive]} (by ${by})`, { source: 'search-provider-config' });
  }

  __clearSearchCredsCache();
  clearSearchProviderFailure();
  const status = await getWebSearchConfigStatus();
  return { ...status, saveNotice: notices.length ? notices.join(' ') : null };
}

// ── CHAT-6: admin "Test search" ──────────────────────────────────────────────

export interface WebSearchTestResult {
  provider: SearchProviderId;
  ok: boolean;
  /** Results the provider returned for the fixed probe query. */
  count: number;
  /** Up to three results (title + URL) so the admin sees real answers. */
  sample: Array<{ title: string; url: string }>;
  /** The provider's honest failure text when !ok. */
  error: string | null;
  /** The failure class when !ok (auth, json_format_disabled, timeout, …). */
  code: string | null;
  ms: number;
}

/** The fixed, neutral probe query (never user data). */
export const WEB_SEARCH_TEST_QUERY = 'open source software';

/**
 * Run ONE search on a provider — the active one by default, or a configured
 * one BEFORE selecting it — through the same adapter the search tier uses.
 * Spends one query of the provider's quota, only when an admin asks.
 */
export async function testWebSearchProvider(provider?: string): Promise<WebSearchTestResult> {
  const seam = await import('../../crossmodel/search-providers');
  const target: SearchProviderId = provider === undefined || provider === null || provider === ''
    ? (await resolveActiveSearchProvider()).id
    : (() => {
        const v = String(provider).trim().toLowerCase();
        if (!isSearchProviderId(v)) throw new Error(`provider must be one of brightdata, searxng, brave, kagi (got "${String(provider).slice(0, 40)}").`);
        return v;
      })();
  const t0 = Date.now();
  const done = (r: Omit<WebSearchTestResult, 'provider' | 'ms'>): WebSearchTestResult => ({ provider: target, ms: Date.now() - t0, ...r });

  let adapter: import('../../crossmodel/search-providers').WebSearchProvider;
  if (target === 'brightdata') {
    const { brightDataSerpText } = await import('../../crossmodel/mcp-search');
    adapter = seam.createBrightDataProvider((q, t) => brightDataSerpText(q, t));
  } else {
    const prisma: any = await db();
    const row = (await readAltRows(prisma)).get(target);
    const resolved = row ? await altConfigFromRow(row) : null;
    if (!resolved?.config) {
      return done({ ok: false, count: 0, sample: [], code: 'not_configured', error: resolved?.problem || `${SEARCH_PROVIDER_LABEL[target]} is not configured — save its ${target === 'searxng' ? 'base URL' : 'API key'} first.` });
    }
    adapter = seam.createAltProvider(resolved.config);
  }
  try {
    const resp = await adapter.search(WEB_SEARCH_TEST_QUERY, { timeoutMs: 15_000, maxResults: 5 });
    return done({ ok: true, count: resp.results.length, sample: resp.results.slice(0, 3).map(r => ({ title: r.title, url: r.url })), error: null, code: null });
  } catch (err: any) {
    if (err instanceof seam.WebSearchProviderError) return done({ ok: false, count: 0, sample: [], code: err.kind, error: err.message });
    return done({ ok: false, count: 0, sample: [], code: 'error', error: String(err?.message || err).slice(0, 200) });
  }
}

/**
 * The pre-CHAT-6 save path: save (or clear) the stored Bright Data
 * configuration, byte-for-byte the behaviour it always had.
 */
async function saveBrightDataConfig(
  input: SaveWebSearchConfigInput,
  by: string,
): Promise<WebSearchConfigStatus> {
  if (input.clear) {
    const prisma = await db();
    await prisma.searchProviderConfig.deleteMany({ where: { provider: SEARCH_PROVIDER_BRIGHTDATA } });
    __clearSearchCredsCache();
    logger.info(`web-search config: Bright Data configuration cleared (by ${by})`, { source: 'search-provider-config' });
    return getWebSearchConfigStatus();
  }

  let apiKeyEnc: string | undefined;
  /** The plaintext key from THIS save — held only to authenticate the zone
   *  probe, never stored or logged (ticket 02f8c83f). */
  let plaintextKey: string | undefined;
  if (input.apiKey !== undefined) {
    const key = String(input.apiKey).trim();
    if (!key) throw new Error('apiKey must not be empty (use clear to remove the configuration).');
    if (key.length > MAX_API_KEY_LEN) throw new Error(`apiKey too long (max ${MAX_API_KEY_LEN} chars).`);
    if (/[\n\r\0]/.test(key)) throw new Error('apiKey must be a single line.');
    plaintextKey = key;
    apiKeyEnc = (await credentials()).encryptValue(key);
  }

  let zone: string | null | undefined;
  if (input.zone !== undefined) {
    const z = String(input.zone).trim();
    if (z === '') zone = null;
    else if (z.length > MAX_ZONE_LEN || !ZONE_RE.test(z)) {
      throw new Error(`zone must be 1-${MAX_ZONE_LEN} chars of letters, digits, dots, dashes or underscores (got "${z.slice(0, 40)}").`);
    } else zone = z;
  }

  let serpZone: string | null | undefined;
  if (input.serpZone !== undefined) {
    const sz = String(input.serpZone).trim();
    if (sz === '') serpZone = null;
    else if (sz.length > MAX_ZONE_LEN || !ZONE_RE.test(sz)) {
      throw new Error(`serpZone must be 1-${MAX_ZONE_LEN} chars of letters, digits, dots, dashes or underscores (got "${sz.slice(0, 40)}").`);
    } else serpZone = sz;
  }

  let browserZone: string | null | undefined;
  if (input.browserZone !== undefined) {
    const bz = String(input.browserZone).trim();
    if (bz === '') browserZone = null;
    else if (bz.length > MAX_ZONE_LEN || !ZONE_RE.test(bz)) {
      throw new Error(`browserZone must be 1-${MAX_ZONE_LEN} chars of letters, digits, dots, dashes or underscores (got "${bz.slice(0, 40)}").`);
    } else browserZone = bz;
  }

  const prisma = await db();
  const existing = await prisma.searchProviderConfig.findUnique({ where: { provider: SEARCH_PROVIDER_BRIGHTDATA } });
  if (!existing && apiKeyEnc === undefined) {
    throw new Error('No stored key to update — provide apiKey (the key is required the first time).');
  }

  // ── Zone validation (ticket 02f8c83f) ─────────────────────────────────────
  // The defect class: a saved key + a zone that does not exist on the account
  // = HTTP 200 + zero-byte body on EVERY search, while this page looked
  // healthy. Reject it HERE, at save time, with the provider's own err-code
  // and the zones that DO exist, so the operator fixes it in one paste.
  //
  // Best-effort by contract: the probe needs the token that will actually be
  // used (the incoming key, else the stored one). If the probe cannot answer
  // (no token yet, provider unreachable), the save proceeds UNVERIFIED — an
  // unverifiable provider must never block an operator from fixing a zone.
  await validateZoneOnSave({ apiKey: plaintextKey, zone, existing });
  await validateSerpZoneOnSave({ apiKey: plaintextKey, serpZone, existing });
  await validateBrowserZoneOnSave({ apiKey: plaintextKey, browserZone, existing });

  if (existing) {
    await prisma.searchProviderConfig.update({
      where: { provider: SEARCH_PROVIDER_BRIGHTDATA },
      data: {
        ...(apiKeyEnc !== undefined ? { apiKeyEnc } : {}),
        ...(zone !== undefined ? { zone } : {}),
        ...(serpZone !== undefined ? { serpZone } : {}),
        ...(browserZone !== undefined ? { browserZone } : {}),
        ...(input.enabled !== undefined ? { enabled: !!input.enabled } : {}),
        updatedBy: by,
      },
    });
  } else {
    await prisma.searchProviderConfig.create({
      data: {
        provider: SEARCH_PROVIDER_BRIGHTDATA,
        apiKeyEnc: apiKeyEnc as string,
        zone: zone ?? null,
        serpZone: serpZone ?? null,
        browserZone: browserZone ?? null,
        enabled: input.enabled === undefined ? true : !!input.enabled,
        updatedBy: by,
      },
    });
  }
  __clearSearchCredsCache();
  // Keep the not-configured state leaf honest in THIS process: a fresh save
  // means the backend IS armed now (workers converge via the resolver cache).
  recordSearchConfigState({ at: Date.now(), anyBackendArmed: true });
  // A save can be the operator FIXING a dead zone, so the old rejection must not
  // outlive it — otherwise the panel renders a stale red banner blaming the
  // zone the operator just corrected (reviewer F3).
  clearZoneFailure();
  logger.info(`web-search config: Bright Data ${apiKeyEnc !== undefined ? 'key saved' : 'configuration updated'} (by ${by})`, { source: 'search-provider-config' });
  return getWebSearchConfigStatus();
}
