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
import { lastZoneFailure, clearZoneFailure, recordSearchConfigState } from './search-config-state';
import { noteWebSearchStoreArmed } from './instance-setup';
import { probeAccountZones, unblockerZones, serpZones, browserZones, zoneSaveErrorMessage, type ZoneProbe } from './brightdata-zone';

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
}

// ── Store resolution (cached) ────────────────────────────────────────────────

interface StoreCache { at: number; value: StoreSearchCreds | null }
let _storeCache: StoreCache | null = null;

/** Clear the store-resolution cache (save path + tests). */
export function __clearSearchCredsCache(): void {
  _storeCache = null;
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

let _primer: NodeJS.Timeout | null = null;
/**
 * Keep the leaf's store note fresh in THIS process (self-host setup hardening,
 * 2026-10-20): resolve the admin-store key now and every CACHE_TTL_MS, so the
 * feed sweep, the news scheduler and the setup checklist agree with the
 * search tier before any search has run. A process with the env token never
 * polls (env wins — production is untouched); never throws; the timer never
 * keeps the process alive.
 */
export function startWebSearchStorePrimer(): void {
  if ((process.env.BRIGHTDATA_API_TOKEN || '').trim()) { noteWebSearchStoreArmed(null); return; }
  if (_primer) return;
  const tick = () => { void resolveStoreBrightDataCredentials().catch(() => {}); };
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
        serpZoneType = probe.zones.find(z => z.name === resolvedSerpZone)?.type ?? null;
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
    activeSerpZones,
    browserZone: row?.browserZone ?? null,
    resolvedBrowserZone,
    browserZoneType,
    activeBrowserZones,
    zoneVerified,
    zoneProbeError,
    activeZones,
    zoneError,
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
   * clears it. Type-checked like serpZone.
   */
  browserZone?: string;
  /** Enable/disable the stored key (env creds unaffected). */
  enabled?: boolean;
  /** Delete the stored configuration entirely. */
  clear?: boolean;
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
async function validateTypedZoneOnSave(args: {
  apiKey?: string;
  zone: string | null | undefined;
  existing: any;
  wantType: 'serp' | 'browser_api';
  fieldName: string;
}): Promise<void> {
  const { apiKey, zone: serpZone, existing, wantType, fieldName } = args;
  if (serpZone === undefined && apiKey === undefined) return;
  if (serpZone === null || serpZone === '') return; // cleared — search rides the unlocker zone, always valid

  const token = (apiKey !== undefined ? String(apiKey).trim() : '') || await storedToken(existing);
  if (!token) return; // nothing to probe with — save unverified

  const probe = await probeAccountZones(token);
  if (!probe.ok) return; // provider unreachable → save unverified, never block
  const named = probe.zones.find(z => z.name === serpZone);
  if (!named) return; // does not exist — the generic zone check's territory; here we only type-check
  if (named.type === wantType) return;

  const wantNames = wantType === 'serp' ? serpZones(probe.zones) : browserZones(probe.zones);
  const what = wantType === 'serp'
    ? 'search_engine needs a `serp`-type zone'
    : 'the browser_* tools need a `browser_api`-type (Scraping Browser) zone';
  throw new Error(
    `${fieldName} "${serpZone}" is a ${named.type}-type zone, not a ${wantType} zone — ${what}`
    + (wantNames.length ? ` (this account's zones: ${wantNames.join(', ')})` : ` (this account has no ${wantType}-type zone — leave the field empty)`),
  );
}

/**
 * Save (or clear) the stored Bright Data configuration. Throws Error with an
 * operator-actionable message on validation failures (the route maps it to a
 * 400). After a save the resolver cache is cleared, so the next search uses
 * the new key immediately in THIS process (workers converge within the TTL).
 */
export async function saveWebSearchConfig(
  input: SaveWebSearchConfigInput,
  updatedBy: string,
): Promise<WebSearchConfigStatus> {
  const by = String(updatedBy || 'admin').slice(0, 120);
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
  await validateTypedZoneOnSave({ apiKey: plaintextKey, zone: serpZone, existing, wantType: 'serp', fieldName: 'serpZone' });
  await validateTypedZoneOnSave({ apiKey: plaintextKey, zone: browserZone, existing, wantType: 'browser_api', fieldName: 'browserZone' });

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
