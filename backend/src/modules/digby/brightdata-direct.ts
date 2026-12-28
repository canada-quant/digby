/**
 * BrightData DIRECT REST client — the hardened failover tier (2026-07-14).
 *
 * Every web-search outage we've had was OUR gateway plumbing (supergateway child
 * OOM-kills, parent memory leak, hung bridge) — BrightData itself answered in
 * seconds whenever probed directly. This module calls BrightData's REST API
 * (api.brightdata.com/request — the exact API the @brightdata/mcp server wraps)
 * straight from the backend: no gateway container, no MCP bridge, no child
 * process. `callMcpTool` fails over here for the three hot tools, so web
 * search/scrape keeps working through ANY gateway failure mode.
 *
 * Env: BRIGHTDATA_API_TOKEN (+ BRIGHTDATA_WEB_UNLOCKER_ZONE, default
 * web_unlocker1) — passed to the backend container via docker-compose.app.yml.
 */

import * as https from 'node:https';
import axios from 'axios';
import logger from '../../utils/logger';
import { logExternal } from '../../utils/log-level';
import { isZoneErrorCode } from './platform/brightdata-zone';
import { recordZoneFailure } from './platform/search-config-state';
import { bindInstanceStore, guidanceFor, playbookFor, refusedUntilSync } from './scrape-strategy';
import { isRedditScrapeUrl, redditHtmlToMarkdown } from './reddit-direct';
import { notePolicyRefusal as persistPolicyRefusalHost } from './scrape-strategy';

const BD_REQUEST_URL = 'https://api.brightdata.com/request';
const TOKEN = process.env.BRIGHTDATA_API_TOKEN;
const UNLOCKER_ZONE = process.env.BRIGHTDATA_WEB_UNLOCKER_ZONE || 'web_unlocker1';

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * DIRECT-scrape attempt ceiling (ticket c58d3cdd, 2026-11-10).
 *
 * The direct BrightData scrape leg defaults to 60 s per attempt, and bdRequest
 * multiplies that by BD_TOTAL_BUDGET_FACTOR 1.5 → a 90 s wall. Measured
 * post-deploy: rows 00:10:37.768Z (81421 ms) and 00:12:22.719Z (91137 ms) both
 * carry `directMs: 60008, directClass:"timeout"` — the 60 s attempt ceiling
 * firing while the gateway then took ~91 s end-to-end.
 *
 * A scrape does not get better by being waited on: the unlocker either returns
 * the page quickly or holds a hard-blocked target. Capping the DIRECT attempt
 * lets the hedged gateway (asked at 6 s, measured ~7.4 s to answer) deliver the
 * user's answer inside mcp-search's hedged-call wall instead of being outrun by
 * a direct leg still burning its minute.
 *
 * ONLY the default is capped: an explicit caller override (the browser agent's
 * 45 s window, web_pipe's 45 s) is passed through untouched — those callers
 * deliberately allow a longer scrape. Set WEB_DIRECT_SCRAPE_TIMEOUT_MS to tune;
 * 0 or negative falls back to the default.
 */
export const WEB_DIRECT_SCRAPE_TIMEOUT_MS = 12_000;
function scrapeDirectTimeoutMs(timeoutMs: number): number {
  if (timeoutMs !== DEFAULT_TIMEOUT_MS) return timeoutMs; // explicit caller override always wins
  const n = Number(process.env.WEB_DIRECT_SCRAPE_TIMEOUT_MS);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return WEB_DIRECT_SCRAPE_TIMEOUT_MS;
}

/**
 * Deterministic content failure: BrightData answered, but the target page has
 * no extractable content (PDF, image, JS-shell SPA, hard block). This is NOT a
 * plumbing failure — retrying the same page via the gateway tier (the SAME
 * BrightData backend) just burns ~30s attempts and floods logs (prod: ~820
 * warns/48h, issue #85), so callMcpTool skips the gateway for this one case.
 */
export class DirectEmptyBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectEmptyBodyError';
  }
}

/**
 * Upstream rejection: BrightData answered HTTP 200 but carried structured
 * error headers (x-brd-err-code) — the zone/ACL/credential layer refused the
 * request. This is ALWAYS a loud failure (warn): our config is wrong, not the
 * target page. The 2026-08-06 ca-cutover outage (407 ip_forbidden /
 * client_10030 after the egress IP changed) stayed invisible for ~a day
 * because BrightData wraps such rejections as 200 + empty body, which looked
 * identical to a deterministic empty page.
 */
export class DirectUpstreamError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DirectUpstreamError';
  }
}

/**
 * ZONE CONFIG ERROR (ticket 02f8c83f): Bright Data answered HTTP **200 with a
 * zero-byte body** because the zone named in the request does not exist on the
 * account — the truth only appears in headers (`x-brd-status-code: 407`,
 * `x-brd-err-code: client_10002`, `x-brd-error: Zone not found`).
 *
 * This is a DISTINCT class from a generic upstream rejection and from a
 * deterministic empty page, because it is neither a bad target nor a transient
 * blip: OUR configuration is wrong, EVERY search and scrape will keep
 * answering 200-with-nothing, and the only fix is the operator naming a zone
 * that exists. Live evidence (digby.example.test, 2026-11-06): the stored row had
 * `zone: null` → the hardcoded default 'web_unlocker1' → every SERP and scrape
 * silently returned nothing for hours while the settings page showed a saved,
 * readable key. Recording it (search-config-state.recordZoneFailure) is what
 * lets Admin → Settings → Web search stop showing a dead default as healthy.
 */
export class DirectZoneError extends DirectUpstreamError {
  constructor(
    code: string,
    status: number,
    message: string,
    public readonly zone: string,
  ) {
    super(code, status, message);
    this.name = 'DirectZoneError';
  }
}

/**
 * DIRECT-tier MISS CLASS (backlog audit PE-06, 2026-09-28). The direct
 * search_engine tier answered nothing in ~35 % of prod searches (592/1,674 over
 * 7 d) and nothing recorded WHY — the "returned nothing" warn carried no body
 * class. tryDirectBrightData now hands its caller a DirectMissInfo through
 * `opts.onMiss` for every null it returns, and callMcpTool records it as
 * `directClass` on the web_fetch_path row. Classes:
 *   timeout | empty_body | serp_<bodyClass> | upstream_<x-brd-err-code> |
 *   http_<status> | net_<code> | no_token | error
 * where bodyClass (classifySerpBody) is one of consent | captcha | redirect |
 * json_no_organic | json_malformed | html | other, and a zone rejection is
 * `zone_<x-brd-err-code>` (ticket 02f8c83f — a 200-with-empty-body because the
 * zone does not exist, NEVER reported as "no results").
 */
export interface DirectMissInfo {
  class: string;
  status?: number;
  code?: string;
  detail?: string;
  /** RUNG ATTRIBUTION (ticket c58d3cdd, 2026-11-09). One entry per engine rung
   *  the ladder actually attempted, in order, each with the class THAT rung
   *  failed with and the wall time it burned. Absent for every non-ladder tool.
   *  Present-but-length-1 is the load-bearing case: it proves the ladder never
   *  failed over (e.g. a rung-0 timeout is NOT engine-specific and throws at
   *  once), which a bare `class` can never express. */
  rungs?: SerpRungTrace[];
  /** The engine whose engine-specific miss TRIGGERED the failover — set only
   *  when a second rung was actually attempted. */
  failoverFrom?: string;
}

/** One attempted engine rung: which engine, what it failed with, and how long
 *  it held the direct leg. `ms` is the discriminator that separates a fast
 *  engine refusal from a rung that hung to the wall. */
export interface SerpRungTrace {
  engine: string;
  class: string;
  ms: number;
}

/** The ladder trace carried on the thrown error out of
 *  `directSearchEngineWithFailover`. */
export interface SerpLadderTrace {
  rungs: SerpRungTrace[];
  failoverFrom?: string;
}

/** A SERP body BrightData answered with that carries no `organic` key —
 *  classified so the telemetry can say consent page vs captcha vs JSON shape. */
export class DirectSerpShapeError extends Error {
  constructor(public readonly bodyClass: string) {
    super(`direct SERP response missing organic results (${bodyClass})`);
    this.name = 'DirectSerpShapeError';
  }
}

const SERP_CLASS_SAMPLE_CHARS = 4000;

/**
 * Classify a SERP body that failed the `"organic":` sanity check. Pure —
 * looks at the first 4k chars only; never throws.
 */
export function classifySerpBody(text: string): string {
  const head = String(text || '').slice(0, SERP_CLASS_SAMPLE_CHARS);
  const trimmed = head.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(String(text));
      return 'json_no_organic';
    } catch {
      return 'json_malformed';
    }
  }
  if (/consent\.google\.|before you continue to google|consent\.youtube/i.test(head)) return 'consent';
  if (/recaptcha|captcha|unusual traffic|\/sorry\/index|automated queries/i.test(head)) return 'captcha';
  if (/<meta[^>]+http-equiv=["']?refresh|document has moved|30[1278] (moved|found|redirect)|location\.replace\(/i.test(head)) return 'redirect';
  if (/<!doctype html|<html/i.test(head)) return 'html';
  return 'other';
}

/** Map any direct-tier failure to its DirectMissInfo (pure; never throws). */
export function classifyDirectMiss(err: any): DirectMissInfo {
  const miss = baseDirectMiss(err);
  // RUNG ATTRIBUTION (ticket c58d3cdd): a thrown SERP-ladder failure carries its
  // rung trace; surface it so telemetry can tell WHICH rung produced `class`.
  // Attached to EVERY class, not just empty_body — a rung-0 timeout and a rung-1
  // timeout after an empty rung-0 both classify as `timeout`, and only the trace
  // separates them. Absent for every non-ladder tool (unchanged rows).
  const trace: SerpLadderTrace | undefined = err?.serpLadder;
  if (trace && Array.isArray(trace.rungs) && trace.rungs.length) {
    miss.rungs = trace.rungs;
    if (trace.failoverFrom) miss.failoverFrom = trace.failoverFrom;
  }
  return miss;
}

/** The class mapping alone — no ladder attribution (see classifyDirectMiss). */
function baseDirectMiss(err: any): DirectMissInfo {
  // Zone rejection FIRST: it is a DirectUpstreamError subclass, but it is a
  // CONFIG error (the zone does not exist), not an ACL/policy refusal — the
  // class must be distinguishable so telemetry and the admin surface never
  // file it as "returned no results" (ticket 02f8c83f).
  if (err instanceof DirectZoneError) return { class: `zone_${err.code}`, status: err.status, code: err.code, detail: err.zone };
  if (err instanceof DirectUpstreamError) return { class: `upstream_${err.code}`, status: err.status, code: err.code };
  if (err instanceof DirectSerpShapeError) return { class: `serp_${err.bodyClass}`, detail: err.bodyClass };
  if (err instanceof DirectEmptyBodyError) return { class: 'empty_body' };
  if (err?.code === 'ECONNABORTED') return { class: 'timeout', code: 'ECONNABORTED' };
  const status = err?.response?.status;
  if (typeof status === 'number') return { class: `http_${status}`, status };
  if (typeof err?.code === 'string' && err.code) return { class: `net_${err.code}`, code: err.code };
  return { class: 'error', detail: String(err?.message || err || '').slice(0, 120) };
}

/**
 * UNFETCHABLE TARGETS (autonomy loop #19, 2026-09-21). BrightData's unlocker
 * refuses raw-IP hosts, private/loopback names and non-standard ports by
 * policy (x-brd-err-code policy_20020 — live: a health-watch lane asked for
 * http://203.0.113.18:4000/v1/models 26× in 4 h: direct tier → refused →
 * gateway tier → refused, ~40 s and two warn lines per attempt, and the model
 * only ever saw "no content"). Classify BEFORE the request and tell the model
 * how to reach such an endpoint (curl from the sandbox). Hosts BrightData
 * refuses by policy are memoized for POLICY_REFUSAL_MEMO_MS so repeats fail
 * fast with the same guidance.
 */
export class DirectUnfetchableTargetError extends DirectEmptyBodyError {
  constructor(public readonly url: string, public readonly reason: string) {
    super(`unfetchable target: ${reason}`);
    this.name = 'DirectUnfetchableTargetError';
  }
}
export const POLICY_REFUSAL_MEMO_MS = 60 * 60 * 1000;
const policyRefusedHosts = new Map<string, number>();
export function __resetPolicyRefusalsForTest(): void { policyRefusedHosts.clear(); }

function hostOf(url: string): string | null {
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}
export function rememberPolicyRefusal(url: string, now: number = Date.now()): void {
  // 2026-11-15 (scrape-strategy): the runtime memo below fails fast in THIS
  // process; ALSO persist the host (7-day TTL, BrightData's own message) so
  // every process converges and restarts keep the memory. Fire-and-forget.
  try {
    const h = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
    if (h) persistPolicyRefusalHost(h);
  } catch { /* telemetry only */ }
  const h = hostOf(url);
  if (h) policyRefusedHosts.set(h, now + POLICY_REFUSAL_MEMO_MS);
}

/**
 * WHOSE VERDICT IS AN UPSTREAM REJECTION? (log-signal family bba09037,
 * 2026-11-10 — tickets e9ea5bdf / 25ad8233 / 16cceb09.)
 *
 * `DirectUpstreamError` is NOT homogeneous, but the warn at the catch site was —
 * untagged, once per attempt — so the hourly sweep fingerprinted the whole class
 * and filed a weekly RULE 1 ticket for the vendor judging ONE request. The three
 * live members, verbatim from prod:
 *   - `invalid_path` (http=400) "this endpoint is not supported"
 *   - `sr_rate_limit` (http=429) "auto-throttled due to low success rate;
 *     decrease your request rate to 14/min"
 *   - `failed_query_rejected` (http=429) "this query recently failed…
 *     try again after a minimum of 15 seconds"
 * Each is a statement about the REQUEST or the TARGET, holds for one attempt,
 * and self-heals (a supported URL, a slower cadence, 15 s later) — and the
 * gateway tier still answers the call, so the user is SERVED. Filing them is
 * what buried the classes that are OURS.
 *
 * STAYS AN UNTAGGED warn — these must keep filing, they are the 2026-08-06
 * invisible-outage class: a revoked/absent token, a disabled zone, and an
 * ACL/IP refusal (`client_10030`, `client_10020`, `auth_*`) are OUR config
 * being wrong, they never heal on retry, and every search answers
 * 200-with-nothing until an operator fixes them. This is the same split the
 * raw catch-all below already makes for `http_5xx`/`net_*` (tagged) versus
 * `http_401/402/403` (untagged, must escalate), and the same treatment ticket
 * 73fc96b4 gave the transient-retry announcement above.
 *
 * Message text is UNCHANGED — the fingerprint, the operator greps and each
 * test's `stringContaining` keep matching; only the logClass tag moves, the
 * same retirement the web-search miss line got (family 281d04c2). Recall is
 * not blunted: every fall-through still calls noteMiss, so the web_fetch_path
 * loop_metric carries directClass, and the tag only excludes the row from
 * TICKETING — the row itself is still written and queryable.
 */
export const VENDOR_VERDICT_UPSTREAM_CODES = new Set([
  'invalid_path',
  'sr_rate_limit',
  'failed_query_rejected',
  'repeat_query_rejected',
]);

/** True when an upstream rejection code is the VENDOR's verdict about this
 *  request/target/rate (tag `external`), false when it is OUR config or
 *  credentials being broken (must stay an untagged warn that files). */
export function isVendorVerdictUpstreamCode(code: unknown): boolean {
  const c = String(code ?? '');
  if (!c) return false;
  return c.startsWith('policy_') || VENDOR_VERDICT_UPSTREAM_CODES.has(c);
}
/** Why the cloud fetcher cannot serve this URL, or null when it looks fetchable. */
export function classifyUnfetchableTarget(url: string, now: number = Date.now()): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return 'not a valid absolute URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported scheme ${u.protocol}`;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return `private hostname ${host}`;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return `raw IP address host ${host}`;
  if (u.port && u.port !== '80' && u.port !== '443') return `non-standard port ${u.port}`;
  const until = policyRefusedHosts.get(host);
  if (until && until > now) return `BrightData refused this host by policy (policy_20020) within the last ${Math.round(POLICY_REFUSAL_MEMO_MS / 60000)} min`;
  if (until) policyRefusedHosts.delete(host);
  // 2026-11-15 (scrape-strategy): the curated per-host playbook — a hard
  // refuse here fails fast BEFORE the call is burned; unfetchableGuidance
  // appends the WHY + the better path.
  const play = playbookFor(url);
  if (play?.refuse) return `refused by the site playbook: ${play.guidance}`;
  // OBSERVED policy refusals — persisted (7-day TTL) and seeded from the
  // 2026-11-15 incident, so the first call on a refused host fails fast.
  const lifts = refusedUntilSync(url);
  if (lifts) return `BrightData refused this host by policy (observed) — the refusal lifts ${lifts}; do not spend scrape calls on it until then`;
  return null;
}
/** The text the model receives instead of "no content" — names the reason and the working alternative. */
export function unfetchableGuidance(url: string, reason: string): string {
  const extra = guidanceFor(url);
  if (extra) return `${reason}. ${extra}`;
  return `[unfetchable target] The cloud fetcher cannot reach ${url.slice(0, 200)}: ${reason}. It serves public hostnames on ports 80/443 only. `
    + `To read this endpoint run it from the sandbox instead, e.g. run_command: curl -sS --max-time 20 '${url.slice(0, 200).replace(/'/g, "'\\''")}'`;
}

let _warnedNoToken = false;

/**
 * Direct-tier credentials for THIS request (ticket 6f4d42f2). ENV FIRST — a
 * cloud deploy's BRIGHTDATA_API_TOKEN always wins and the admin store is
 * never consulted for it; when env is absent, the instance-wide admin store
 * (Admin → Settings → Web search, searchProviderConfig) supplies the key +
 * zone for self-hosted/Edge instances. Null = no credential anywhere (the
 * direct tier cannot run). Resolved PER REQUEST, never cached at module
 * scope: an admin saving a key must take effect within the resolver's 30 s
 * cache, and the module-level TOKEN const (read once at import) is kept ONLY
 * as the env-side snapshot for the fast path.
 */
export interface DirectBrightDataCreds {
  token: string;
  zone: string;
  /**
   * 2026-11-15: the zone SEARCH actually rides — the resolved SERP zone when
   * one is configured (store serpZone / env BRIGHTDATA_SERP_ZONE), else the
   * unlocker `zone` (the pre-2026-11-15 behavior). Scrapes/screenshots keep
   * using `zone`; directSearchEngine's rungs use this. Optional so legacy
   * creds objects (tests, older callers) keep working — the rungs fall back
   * to `zone`.
   */
  serpZone?: string;
  /** 'env' | 'store' — which side supplied the token (telemetry/status). */
  source: 'env' | 'store';
}

/** The env-only credentials, or null when BRIGHTDATA_API_TOKEN is unset (fast path — no store read). */
function envCreds(): DirectBrightDataCreds | null {
  if (!TOKEN) return null;
  return { token: TOKEN, zone: UNLOCKER_ZONE, serpZone: resolveEnvSerpZone(), source: 'env' };
}

/** The env SERP zone, else the unlocker zone (the no-serp-zone behavior). */
function resolveEnvSerpZone(): string {
  return (process.env.BRIGHTDATA_SERP_ZONE || '').trim() || UNLOCKER_ZONE;
}

/** The last store resolution seen in this process (a one-slot memo so the
 *  pre-flight availability check in the sync directBrightDataAvailable()
 *  reflects the store too, without making that function async). Refreshed by
 *  every direct call attempt, every resolveDirectBrightDataCreds() await, and
 *  mcp-search's per-call pre-flight (noteStoreCredsForAvailability). */
let _lastStoreCreds: { at: number; creds: { token: string; zone: string; source: 'store' } | null } | null = null;
const STORE_MEMO_TTL_MS = 30_000;

/** Prime the store-creds memo from an EXTERNAL resolution (reviewer Blocking 1,
 *  ticket 6f4d42f2). The sync directBrightDataAvailable() gate reads this memo,
 *  but it was previously written ONLY inside resolveDirectBrightDataCreds() —
 *  whose callers are reachable only THROUGH the gate itself, so on a store-only
 *  instance (no env token) the memo never warmed, the direct tier never armed,
 *  and every search/scrape silently returned null. mcp-search's per-call
 *  pre-flight resolves the composite credential state BEFORE the gate runs in
 *  the same call and feeds the STORE leg here. Pure setter — never throws,
 *  never reads env; null primes "store resolved empty", which is also the
 *  self-heal path after the resolver's 30 s cache expires. */
export function noteStoreCredsForAvailability(creds: { token: string; zone: string } | null): void {
  _lastStoreCreds = {
    at: Date.now(),
    creds: creds ? { token: creds.token, zone: creds.zone, source: 'store' } : null,
  };
}

/** Env-first, store-fallback credential resolution (async — the store read is
 *  cached 30 s server-side). This is the ONE resolution path; direct calls
 *  take creds as a parameter so tests can pin the order deterministically. */
export async function resolveDirectBrightDataCreds(): Promise<DirectBrightDataCreds | null> {
  // scrape-strategy (2026-11-15, review r2-B3): bind + hydrate the observed-
  // refusal store FIRST — an env-token deployment (the common shape) early-
  // returns below, which used to skip the bind entirely and leave the
  // persistent refusal memory inert on those boxes (no store read AND no
  // write: newly observed refusals stayed process-local for 60 min only).
  // Fire-and-forget, fail-open by contract — a bind failure degrades to the
  // static playbook + the runtime memo, never a thrown error.
  void bindInstanceStore().catch(() => {});
  const env = envCreds();
  if (env) return env; // env precedence — the store can never override it
  // Dynamic import on purpose (ticket 6f4d42f2): brightdata-direct is loaded
  // by suites that mock axios/logger only, and the platform service drags the
  // prisma client — the tool-executor → premise-register idiom keeps this
  // module import-light until credentials are actually needed. The WHOLE store
  // leg is best-effort: a module-load failure (env validation in the store
  // module's import graph, e.g. in a jest suite that mocks axios only) or a
  // store read failure degrades to "no store creds" — the gateway tier and
  // the not-configured message own the rest, never a thrown error.
  try {
    // scrape-strategy (2026-11-15): bind + hydrate the observed-refusal store
    // here — the creds path is already async/dynamic (import-light), and a
    // fresh process should see persisted refusals before its first scrape.
    void bindInstanceStore().catch(() => {});
    const { resolveStoreBrightDataCredentials, resolveWireZone, resolveSerpZone } = await import('./platform/search-provider-config');
    const store = await resolveStoreBrightDataCredentials();
    if (store) {
      // F1 (ticket 02f8c83f): the zone on the wire MUST come from the one
      // shared resolver — computing it locally (store.zone || DEFAULT) made the
      // admin panel report a different zone than the tier actually used, which
      // is how a dead stored zone rendered as verified (and a good one as dead)
      // on every compose install (the env zone is always set there).
      // 2026-11-15: same single-resolver rule for the SEARCH zone (serpZone).
      const creds = { token: store.token, zone: resolveWireZone(store.zone), serpZone: resolveSerpZone(store.serpZone, store.zone), source: 'store' as const };
      _lastStoreCreds = { at: Date.now(), creds };
      return creds;
    }
    _lastStoreCreds = { at: Date.now(), creds: null };
    return null;
  } catch {
    _lastStoreCreds = { at: Date.now(), creds: null };
    return null;
  }
}

/**
 * Direct tier is usable (a token is resolvable from env OR the admin store).
 * Synchronous best-effort: reflects env at import + the last store
 * resolution seen (within its memo TTL). The authoritative per-call check is
 * the creds parameter tryDirectBrightData/bdRequest receive — this function
 * only gates the module-level "is the direct tier dead" log + routing hints.
 * Warns ONCE per process when NO credential is resolvable — a token-less
 * deployment previously fell through to the gateway tier with zero trace.
 */
export function directBrightDataAvailable(): boolean {
  const storeFresh = _lastStoreCreds && Date.now() - _lastStoreCreds.at < STORE_MEMO_TTL_MS ? _lastStoreCreds.creds : null;
  const any = !!(TOKEN || storeFresh);
  if (!any && !_warnedNoToken) {
    _warnedNoToken = true;
    logger.warn(
      'BrightData direct: no API token resolvable (env BRIGHTDATA_API_TOKEN unset and no admin store key — set one in Admin → Settings → Web search on self-hosted) — ' +
      'direct tier disabled; every search/scrape falls through to the gateway tier',
      { source: 'brightdata-direct', tool: 'direct-tier' },
    );
  }
  return any;
}

/** Test seam: reset the once-per-process no-token warn + the store memo. */
export function __resetDirectCredsForTest(): void {
  _warnedNoToken = false;
  _lastStoreCreds = null;
}

/**
 * Transient vendor-edge failures get bounded retries with short backoff.
 * Observed prod pattern (2026-08-08): ~1/3 of SERP calls failed FAST (raw 403/502
 * from the BrightData edge, interleaved with 200s on identical config and a
 * passing whitelist) — a retry-after-400ms succeeds most of the time.
 * NEVER retried: DirectUpstreamError / DirectEmptyBodyError (deterministic —
 * config/content problems don't heal in 400ms) and our own timeouts
 * (ECONNABORTED — the target was slow; retrying triples worst-case latency).
 */
const BD_MAX_ATTEMPTS = 3;
const BD_RETRY_BACKOFF_MS = [400, 1200];
/** Small additive jitter so concurrent retries (scrape_batch fan-out, parallel
 *  model searches) don't re-hit a rate-limited edge in a synchronized burst. */
const BD_RETRY_JITTER_MS = 250;
/** 403 is often transient at the BrightData edge (the observed prod pattern),
 *  but a revoked token / disabled zone 403s forever — retry it at most ONCE,
 *  then fail fast to the gateway tier instead of burning the full loop. */
const BD_MAX_403_ATTEMPTS = 2;
/** Overall budget spanning ALL attempts of one request, as a multiple of the
 *  per-attempt timeout. A slow failing attempt (the unlocker can hold a
 *  hard-blocked page for tens of seconds before answering 5xx) must not stack
 *  3 full timeouts in front of the gateway tier, which retries the same
 *  backend up to 4 more times. */
const BD_TOTAL_BUDGET_FACTOR = 1.5;
/** Honor a Retry-After response header up to this cap (the overall deadline
 *  still wins — a Retry-After that pushes past it means give up now). */
const BD_RETRY_AFTER_CAP_MS = 15_000;
/** Shared retry allowance for scrape_batch: 5 concurrent URLs each running the
 *  full retry loop turn one 429 into a synchronized 15-request burst — cap the
 *  batch-wide retries instead. */
const BD_BATCH_RETRY_BUDGET = 4;
const RETRYABLE_STATUS = new Set([403, 429, 500, 502, 503, 504]);
const RETRYABLE_NET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPROTO', 'EAI_AGAIN', 'ENETUNREACH', 'ETIMEDOUT']);

/** Retry allowance shared by the concurrent bdRequests of one scrape_batch. */
interface BdRetryBudget { remaining: number }

function isRetryableBdError(err: any): boolean {
  const status = err?.response?.status;
  if (typeof status === 'number') return RETRYABLE_STATUS.has(status);
  if (err?.code === 'ECONNABORTED') return false; // our timeoutMs fired — slow target, not a transient
  return typeof err?.code === 'string' && RETRYABLE_NET_CODES.has(err.code);
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) to ms, capped. */
function parseRetryAfterMs(err: any): number | null {
  const raw = err?.response?.headers?.['retry-after'];
  if (raw == null) return null;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) return Math.min(parseInt(s, 10) * 1000, BD_RETRY_AFTER_CAP_MS);
  const when = Date.parse(s);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 0), BD_RETRY_AFTER_CAP_MS);
  return null;
}

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

const makeCancelErr = () => Object.assign(new Error('BrightData direct canceled'), { code: 'ERR_CANCELED' });

/** Bounded keep-alive HTTPS agent for BrightData direct calls (Wave 9B Class 4.1). */
export const bdHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  maxTotalSockets: 64,
});

/** Process-wide BrightData direct HTTP concurrency ceiling (Wave 9B Class 4.1). */
export const BD_MAX_INFLIGHT = 16;

interface BdSlotWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

let bdInFlight = 0;
const bdWaitQueue: BdSlotWaiter[] = [];

/** Test seam: observe live in-flight BrightData slot count. */
export function __getBdInflightForTest(): number {
  return bdInFlight;
}

function releaseBdSlot(): void {
  while (bdWaitQueue.length > 0) {
    const next = bdWaitQueue.shift()!;
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    if (next.signal?.aborted) {
      next.reject(makeCancelErr());
      continue;
    }
    // Hand off the slot directly to this waiter — bdInFlight stays unchanged
    // so concurrent wakeups can never overshoot BD_MAX_INFLIGHT.
    next.resolve();
    return;
  }
  bdInFlight = Math.max(0, bdInFlight - 1);
}

async function acquireBdSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw makeCancelErr();
  const makeReleaser = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseBdSlot();
    };
  };
  if (bdInFlight < BD_MAX_INFLIGHT) {
    bdInFlight += 1;
    return makeReleaser();
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: BdSlotWaiter = { resolve, reject, signal };
    if (signal) {
      const onAbort = () => {
        const idx = bdWaitQueue.indexOf(waiter);
        if (idx >= 0) bdWaitQueue.splice(idx, 1);
        reject(makeCancelErr());
      };
      waiter.onAbort = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    bdWaitQueue.push(waiter);
  });
  const release = makeReleaser();
  if (signal?.aborted) {
    release();
    throw makeCancelErr();
  }
  return release;
}

async function bdRequest(
  body: Record<string, any>,
  timeoutMs: number,
  retryBudget?: BdRetryBudget,
  creds?: DirectBrightDataCreds,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + Math.round(timeoutMs * BD_TOTAL_BUDGET_FACTOR);
  for (let attempt = 1; attempt <= BD_MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw makeCancelErr();
    try {
      const releaseSlot = await acquireBdSlot(signal);
      let r: any;
      try {
        r = await axios.post(BD_REQUEST_URL, body, {
          headers: { Authorization: `Bearer ${creds ? creds.token : TOKEN}`, 'Content-Type': 'application/json' },
          // Per-attempt timeout never exceeds what's left of the overall budget.
          timeout: Math.max(1, Math.min(timeoutMs, deadline - Date.now())),
          ...(signal ? { signal } : {}),
          httpsAgent: bdHttpsAgent,
          // BrightData returns the target's body (string) with format:'raw'.
          responseType: 'text',
          transformResponse: [(d: any) => d],
        });
      } finally {
        releaseSlot();
      }
      if (signal?.aborted) throw makeCancelErr();
      // BrightData's API wraps zone-level rejections (IP not whitelisted, zone
      // suspended, bad credentials) as HTTP 200 + empty body + structured error
      // headers. Classify on the headers FIRST so an upstream rejection is always
      // loud and never masquerades as a deterministic empty page (see
      // DirectUpstreamError doc).
      // THREE spellings are in live use, not two (ticket c58d3cdd, reviewer B1):
      // `x-brd-err-code` / `x-brd-err_code` for zone+ACL rejections, and
      // `x-brd-error-code` — with `x-brd-status-code: 502` and a ZERO-BYTE body —
      // for a bot block (`captcha` / `expect_body`). Reading only the first two
      // meant a blocked SERP looked like an empty body, so it never reached the
      // engine failover that exists to handle exactly it.
      const errCode = r.headers?.['x-brd-err-code']
        ?? r.headers?.['x-brd-err_code']
        ?? r.headers?.['x-brd-error-code'];
      if (errCode) {
        const zone = String(body?.zone ?? (creds ? creds.zone : UNLOCKER_ZONE));
        // The `error` spelling carries its human text in `x-brd-error`.
        const detail = String(
          r.headers?.['x-brd-error']
          || r.headers?.['x-brd-err-msg']
          || 'BrightData upstream rejection',
        );
        // The REAL cause code is in x-brd-status-code (407 'Zone not found');
        // r.status is 200 — reporting http=200 next to "does not exist" reads
        // like a success (reviewer F7).
        const providerStatus = Number(r.headers?.['x-brd-status-code']) || r.status;
        // A ZONE rejection is a CONFIG error, not an ACL/policy one: the zone in
        // the request does not exist on the account, so EVERY call will keep
        // answering 200-with-nothing. Record it for the admin surface, then throw
        // the distinct class so telemetry says zone_<code>, never "no results".
        if (isZoneErrorCode(errCode)) {
          recordZoneFailure({ at: Date.now(), zone, code: String(errCode) });
          throw new DirectZoneError(String(errCode), providerStatus, detail, zone);
        }
        // A BOT BLOCK is about the ENGINE, not our config — it is the class the
        // engine failover answers. Throwing the shape error (rather than an
        // upstream rejection) is what lets the ladder try the other engine
        // instead of handing the user to the slow gateway tier.
        if (SERP_BLOCK_CODES.has(String(errCode))) {
          throw new DirectSerpShapeError(String(errCode));
        }
        throw new DirectUpstreamError(String(errCode), providerStatus, detail);
      }
      const text = typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? '');
      if (!text || !text.trim()) throw new DirectEmptyBodyError('empty body from BrightData direct');
      if (attempt > 1) logger.info(`BrightData direct: recovered on attempt ${attempt}/${BD_MAX_ATTEMPTS}`);
      return text;
    } catch (err: any) {
      if (signal?.aborted || err?.code === 'ERR_CANCELED') throw err;
      if (err instanceof DirectUpstreamError || err instanceof DirectEmptyBodyError) throw err;
      if (attempt >= BD_MAX_ATTEMPTS || !isRetryableBdError(err)) throw err;
      // Permanent auth/zone 403s (revoked token, disabled zone) never heal —
      // one retry covers the observed transient-edge pattern, then fail fast.
      if (err?.response?.status === 403 && attempt >= BD_MAX_403_ATTEMPTS) throw err;
      // Batch-wide retry allowance exhausted (scrape_batch fan-out).
      if (retryBudget && retryBudget.remaining <= 0) throw err;
      const base = BD_RETRY_BACKOFF_MS[attempt - 1] ?? BD_RETRY_BACKOFF_MS[BD_RETRY_BACKOFF_MS.length - 1];
      const retryAfterMs = parseRetryAfterMs(err);
      const backoff = Math.max(base, retryAfterMs ?? 0) + Math.floor(Math.random() * BD_RETRY_JITTER_MS);
      // Out of overall budget — hand off to the gateway tier instead of
      // stacking another full-timeout attempt behind a slow failure.
      if (Date.now() + backoff >= deadline) throw err;
      if (retryBudget) retryBudget.remaining--;
      // The retry ANNOUNCEMENT is designed observability, not a fault (ticket
      // 73fc96b4). It is bounded by construction — at most BD_MAX_ATTEMPTS-1
      // notices per call — and names the vendor's own transient edge blip
      // (5xx/network) that the retry exists to absorb, so it can never storm.
      // Untagged it filed a weekly log-signal ticket forever: its own family
      // queue adjudicated it 0-true-defect across three batches and it
      // reopened twice. logExternal tags it logClass:'external' (still level
      // warn and still PERSISTED, so it stays visible) and isNonFaultLogRow()
      // drops it from ticketing — the same treatment 564ba137 gave its
      // terminal sibling. Recall is NOT blunted: the TERMINAL escalation is
      // emitted separately below (logExternal for vendor 5xx/network, an
      // untagged warn for our-own-budget/owner-actionable classes), and every
      // call still records its directClass on the web_fetch_path loop_metric.
      logExternal(
        `BrightData direct: transient ${err.response?.status || err.code || err.message} ` +
        `(attempt ${attempt}/${BD_MAX_ATTEMPTS}) — retrying in ${backoff}ms`,
        { source: 'brightdata-direct', tool: 'bd-request-retry' },
      );
      await sleep(backoff);
    }
  }
  throw new Error('unreachable'); // loop always returns or throws
}

/**
 * BrightData SERP BLOCK codes — the vendor's bot defence refused the query.
 * Engine-SPECIFIC: Google blocks far more often than Bing (live measure:
 * google 1/4 answered, bing 4/4 on the same four queries), so these are the
 * codes that justify the engine failover.
 *
 * `captcha` / `expect_body` arrive on the **third** header spelling
 * (`x-brd-error-code`, with `x-brd-status-code: 502`) and a ZERO-BYTE body —
 * the shape a live probe caught on prod while the code read only
 * `x-brd-err-code` / `x-brd-err_code`. Missing them meant the dominant block
 * shape fell to `DirectEmptyBodyError`, which is not a shape error, so the
 * failover never fired (ticket c58d3cdd, reviewer B1).
 */
export const SERP_BLOCK_CODES = new Set(['captcha', 'expect_body', 'verifying']);

/**
 * ENGINE FAILOVER (ticket c58d3cdd, 2026-11-09). The direct tier asked Google
 * and ONLY Google, so a Google bot-block was the END of the direct attempt:
 * the call handed off to the MCP gateway tier, which is slow enough to time out
 * (~20-90 s) — and the user saw "the search service was unavailable" for a
 * search backend that was up.
 *
 * Measured on prod before the fix: `web_fetch_path` rows carried
 * `directMissRate` 0.70-0.82 with `directClass` `serp_other` /
 * `serp_json_no_organic`, pages of `search_engine failed: direct SERP response
 * missing organic results` warns, and 222 app_error_logs rows / 24 h. A live
 * probe of the SAME unlocker zone on the SAME four queries answered Google
 * 1/4 and Bing 4/4.
 *
 * So an ENGINE-SPECIFIC miss retries ONCE on the other engine before the
 * gateway tier. Two classes qualify: a SHAPE miss (a block page, or a body with
 * no organic key — `DirectSerpShapeError`), and — since the residual
 * (ticket c58d3cdd, 2026-11-09) — a bare EMPTY BODY (`DirectEmptyBodyError`),
 * which is what a zero-byte SERP carrying NO recognised error header becomes.
 * Nothing else fails over: a zone/upstream/config rejection or a network
 * timeout would answer identically on the next engine, so those still fail fast
 * to the gateway instead of spending the budget twice.
 *
 * The ladder is bounded by the wall clock a SINGLE call already had today:
 * `timeoutMs * BD_TOTAL_BUDGET_FACTOR` (bdRequest applies that factor itself).
 * The FIRST attempt is handed `timeoutMs` unchanged — byte-identical to the
 * pre-fix behaviour, so no caller's existing budget moves. A later rung is
 * handed what is LEFT of that same wall, divided back out of the factor, so the
 * ladder can never exceed one call's ceiling. Do not compute the first rung
 * from the remaining wall (a floor there inflated small budgets and broke the
 * pinned deadline contract) and do not subtract elapsed time cumulatively
 * (that double-counted the first attempt and overran ~50% — c58d3cdd N1/N3).
 */
export function serpEngineLadder(engine: 'google' | 'bing'): Array<'google' | 'bing'> {
  // Google first when we must choose (better result quality when it answers);
  // an explicit bing request never falls BACK to the engine we already know is
  // the flakier one.
  return engine === 'bing' ? ['bing'] : ['google', 'bing'];
}

/**
 * Would the OTHER engine plausibly answer where this one did not? Only these
 * two classes are ENGINE-SPECIFIC:
 *  - `DirectSerpShapeError` — a block/captcha/consent page or an organic-less
 *    body: the engine refused the query, so the sibling engine is worth a try.
 *  - `DirectEmptyBodyError` — a zero-byte SERP carrying NO recognised error
 *    header (residual of ticket c58d3cdd). Before this, such a body ended the
 *    direct attempt and every search paid the slow gateway round trip, which is
 *    the user-visible "search unavailable" the ticket was opened for.
 * A zone/ACL/config rejection or a network/timeout failure answers identically
 * on the next engine, so it is NOT engine-specific and still fails fast.
 *
 * `DirectUnfetchableTargetError` extends `DirectEmptyBodyError` but is a POLICY
 * refusal about the TARGET — identical on every engine, and today reachable
 * only from the scrape paths (`classifyUnfetchableTarget` is never called for
 * search_engine), so it is excluded here defensively as well as structurally.
 */
function isEngineSpecificMiss(err: unknown): boolean {
  if (err instanceof DirectSerpShapeError) return true;
  if (err instanceof DirectEmptyBodyError && !(err instanceof DirectUnfetchableTargetError)) return true;
  return false;
}

/** Telemetry label for a ladder miss: a shape keeps its bodyClass, a bare empty
 *  body reports `empty_body` (so `directClass` stays truthful either way). */
function missLabel(err: unknown): string {
  return err instanceof DirectSerpShapeError ? err.bodyClass : 'empty_body';
}

/**
 * Ceiling on the per-attempt timeout of any NON-FIRST ladder rung (ticket
 * c58d3cdd, 2026-11-09).
 *
 * A failover rung exists to catch an ENGINE-SPECIFIC refusal — a block, captcha,
 * consent page or empty body — and production answers those in ~150–2,400 ms. A
 * rung-0 miss therefore never justifies handing the next engine the WHOLE
 * remaining wall: after this ladder gained its trace, production rows showed a
 * google miss at 511 ms followed by a bing rung that hung and burned ~29 s of the
 * user's time (`directMs` 30–45 s over 12+ rows) — i.e. the failover made the
 * user wait LONGER than the bare rung-0 timeout it replaced.
 *
 * TIGHTENED 12 s -> 6 s (time-boxed experiment, ticket c58d3cdd, 2026-11-09).
 * The 12 s value was pinned to the adaptive hedge (`WEB_HEDGE_DEFAULT_MS` in
 * mcp-search.ts) on the reasoning that a rung which had not answered by hedge
 * time was no longer worth the user's time. Production then showed what the cap
 * actually buys: the rung either ANSWERS quickly or HANGS to the cap — no row
 * has ever shown it answering late and rescuing the call — so every extra second
 * of cap is a second of pure hang burn, never a second of useful work. A miss
 * that the ladder is failing over FROM costs ~150–2,400 ms, so a failover rung
 * still gets several times the budget that a real engine-specific answer needs.
 * NOTE the honest limit of this band: the rung trace only records MISSES, so a
 * successful failover rung's latency is unmeasured — 6 s was deliberately the
 * CONSERVATIVE end of the directed 4–6 s experiment, halving the worst-case hang
 * (12 s -> 6 s) rather than cutting to the 4 s floor on no evidence.
 *
 * RAISED 6 s -> 15 s (self-host incident, 2026-11-15). The 6 s cap was now
 * measured killing the SUCCESSFUL path, not just a hang: with google /search
 * captcha-blocked through web_unlocker2, the bing failover rung returned a
 * VALID organic SERP at ~7.4 s (measured live with the stored store
 * credentials) — the cap severed it ~1.4 s before it landed, so every
 * search_engine call failed with "timeout of 6000ms exceeded" and web_pipe's
 * circuit opened behind it. The "answers quickly or hangs" reading was an
 * artifact of the miss-only trace: a SLOW SUCCESS was invisible. 15 s covers
 * the measured 7.4 s bing answer with ~2x headroom while staying under the
 * 90 s direct wall; rung 0 and the remaining-wall contract are untouched.
 * It remains a CEILING, not a floor — when the caller's own timeout is small,
 * the remaining-wall computation still wins (the "rung 2 gets the remainder"
 * contract is unchanged), and rung 0 — the only rung a caller's timeout ever
 * sized — is untouched, so the direct-class contract cannot shift.
 */
export const BD_SERP_FAILOVER_RUNG_CAP_MS = 15_000;

/** Run the engine ladder for ONE search. Rethrows the LAST engine-specific miss
 *  so telemetry keeps its class; any other error propagates untouched. */
async function directSearchEngineWithFailover(
  query: string,
  engine: 'google' | 'bing',
  timeoutMs: number,
  creds?: DirectBrightDataCreds,
  signal?: AbortSignal,
): Promise<string> {
  const ladder = serpEngineLadder(engine);
  // The wall clock ONE call already had — the ladder's hard ceiling.
  const wallDeadline = Date.now() + Math.round(timeoutMs * BD_TOTAL_BUDGET_FACTOR);
  let lastErr: unknown;
  // RUNG ATTRIBUTION (ticket c58d3cdd, 2026-11-09). Before this, the ladder
  // rethrew ONLY the last error, so classifyDirectMiss reported the final rung's
  // class and the rung that actually TRIGGERED the failover was destroyed. That
  // made a rung-0 google `timeout` and a rung-1 bing `timeout` after a rung-0
  // `empty_body` byte-identical in telemetry — the exact ambiguity that blocked
  // the c58d3cdd outcome read. Every attempted rung is now traced, with the wall
  // time it burned, so "which rung hung" is answerable from the row alone.
  const rungs: SerpRungTrace[] = [];
  let failoverFrom: string | undefined;
  for (let i = 0; i < ladder.length; i++) {
    // First rung: `timeoutMs`, exactly as a single directSearchEngine call gets
    // it today — the only rung the caller ever sized, so its contract cannot
    // shift. Later rungs: what is left of the SAME wall, divided back out of the
    // factor bdRequest will re-apply, and CAPPED (c58d3cdd): an engine-specific
    // rung-0 miss answers in ~150–2,400 ms, so it must not hand the next engine
    // the entire remaining wall — a hung failover rung made the user wait longer
    // than the bare timeout it replaced.
    const attemptTimeout = i === 0
      ? timeoutMs
      : Math.min(
          Math.max(1, Math.floor((wallDeadline - Date.now()) / BD_TOTAL_BUDGET_FACTOR)),
          BD_SERP_FAILOVER_RUNG_CAP_MS,
        );
    const rungStarted = Date.now();
    try {
      return await directSearchEngine(query, ladder[i], attemptTimeout, creds, signal);
    } catch (err) {
      if (signal?.aborted || (err as any)?.code === 'ERR_CANCELED') throw err;
      lastErr = err;
      const rungClass = classifyDirectMiss(err).class;
      rungs.push({ engine: ladder[i], class: rungClass, ms: Date.now() - rungStarted });
      // A block/captcha/empty SERP is ENGINE-SPECIFIC — worth one more engine.
      // Everything else (zone, ACL, network, our own timeout) is not engine-
      // specific and ends the ladder. Break (rather than throw here) so the trace
      // still attaches below: "rung 0 of 1, timeout, 30123ms" is exactly the row
      // that PROVES the shortcut — a bare throw would leave it indistinguishable
      // from a rung-1 timeout, the ambiguity this exists to remove.
      if (!isEngineSpecificMiss(err)) break;
      const next = ladder[i + 1];
      if (!next) break;
      if (wallDeadline - Date.now() <= 0) {
        logger.info(`BrightData direct: SERP ${ladder[i]} no results (${missLabel(err)}) and the budget is spent — skipping ${next}`);
        break;
      }
      failoverFrom = ladder[i];
      logger.info(`BrightData direct: SERP ${ladder[i]} no results (${missLabel(err)}) — retrying on ${next} (engine failover, ticket c58d3cdd)`);
    }
  }
  // Carry the trace out on the error so classifyDirectMiss can surface it on the
  // web_fetch_path row. Attach defensively: a frozen/primitive rejection must
  // still propagate unchanged (telemetry must never alter the failure contract).
  try {
    if (lastErr && typeof lastErr === 'object') {
      const trace: SerpLadderTrace = failoverFrom ? { rungs, failoverFrom } : { rungs };
      (lastErr as any).serpLadder = trace;
    }
  } catch { /* telemetry only — never mask the original error */ }
  throw lastErr;
}

/** SERP via the unlocker zone with brd_json=1 → parsed JSON ({organic:[...]}) —
 *  the same payload shape the MCP's search_engine returns as text. */
export async function directSearchEngine(
  query: string,
  engine: 'google' | 'bing' = 'google',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  creds?: DirectBrightDataCreds,
  signal?: AbortSignal,
): Promise<string> {
  const base = engine === 'bing' ? 'https://www.bing.com/search' : 'https://www.google.com/search';
  const url = `${base}?q=${encodeURIComponent(query)}&brd_json=1`;
  // 2026-11-15: search rides the resolved SERP zone (a `serp`-type zone is the
  // purpose-built product — parsed JSON, no captcha fighting) and falls back
  // to the unlocker zone when none is configured. Same request shape either
  // way: /request + brd_json=1.
  const zone = creds ? (creds.serpZone || creds.zone) : resolveEnvSerpZone();
  const text = await bdRequest({ zone, url, format: 'raw' }, timeoutMs, undefined, creds, signal);
  // Sanity: parsed SERP JSON must carry results; a block/captcha page would not.
  if (!/"organic"\s*:/.test(text)) throw new DirectSerpShapeError(classifySerpBody(text));
  logger.info(`BrightData direct: SERP ok for "${query.slice(0, 50)}" (${text.length} chars)`);
  return text;
}

/** Scrape one URL to markdown via the unlocker zone (data_format: markdown). */
export async function directScrapeMarkdown(
  url: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryBudget?: BdRetryBudget,
  creds?: DirectBrightDataCreds,
  signal?: AbortSignal,
): Promise<string> {
  // 2026-11-15 (reddit-direct): www.reddit.com is fetched RAW and parsed
  // LOCALLY — BrightData's markdown conversion of reddit's JS-app HTML is an
  // empty shell, while the server HTML carries fully-structured shreddit
  // elements. One normal unlocker request, the content extracted by our own
  // parser. Reddit pages are big (600 KB+) — a 30 s budget floor.
  if (isRedditScrapeUrl(url)) {
    const budget = Math.max(timeoutMs, 30_000);
    const raw = await bdRequest({ zone: creds ? creds.zone : UNLOCKER_ZONE, url, format: 'raw' }, budget, retryBudget, creds, signal);
    const md = redditHtmlToMarkdown(String(raw), url);
    if (md) {
      logger.info(`BrightData direct: reddit scrape parsed locally for "${url.slice(0, 60)}" (${md.length} chars — own parser, no markdown-conversion dependency)`);
      return md;
    }
    // Review r2-B2: the honest contract, NOT a second call. Falling through to
    // the generic markdown-conversion request below burned a SECOND unlocker
    // call on a path measured dead for reddit (the 123-char shell) and
    // returned that shell as a successful string — a fake empty with zero
    // guidance. DirectEmptyBodyError keeps the ladder honest: the gateway
    // tier may still serve the call, and the model is told what happened.
    logger.warn(`BrightData direct: reddit parse yielded nothing for "${url.slice(0, 60)}" — reddit's HTML shape may have changed`, { source: 'brightdata-direct', tool: 'scrape_as_markdown' });
    throw new DirectEmptyBodyError(`reddit parse failed for ${url.slice(0, 120)} — the page was fetched but the local shreddit parser found no known structure (HTML shape change?); the markdown-conversion path is not retried because it is measured dead for reddit`);
  }
  const text = await bdRequest({ zone: creds ? creds.zone : UNLOCKER_ZONE, url, format: 'raw', data_format: 'markdown' }, timeoutMs, retryBudget, creds, signal);
  logger.info(`BrightData direct: scrape ok for "${url.slice(0, 60)}" (${text.length} chars)`);
  return text;
}

/**
 * Rendered page screenshot via the unlocker zone (data_format: screenshot —
 * the Web Unlocker renders the page and returns a PNG). Used ONLY as the
 * browser panel's live view for cloud (read-only scrape) browsing (2026-09-09):
 * the cloud driver has no live browser session, so without this the panel
 * showed "text mode — no visual preview" for every cloud browse. Best-effort by
 * contract: returns null on any failure (no token, upstream refusal, timeout,
 * non-image body) — the caller never blocks the model loop on it.
 */
export async function directScreenshotPng(url: string, timeoutMs = 30_000): Promise<string | null> {
  const creds = await resolveDirectBrightDataCreds();
  if (!creds || !url) return null;
  // Loop #19: an unfetchable target never reaches the unlocker (26 refused
  // screenshots of one raw-IP endpoint in 4 h); the panel shows text mode.
  const why = classifyUnfetchableTarget(url);
  if (why) { logger.info(`BrightData direct: screenshot skipped for "${url.slice(0, 60)}" — ${why}`); return null; }
  try {
    const r = await axios.post(BD_REQUEST_URL, { zone: creds.zone, url, format: 'raw', data_format: 'screenshot' }, {
      headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
      timeout: timeoutMs,
      responseType: 'arraybuffer',
      httpsAgent: bdHttpsAgent,
      validateStatus: (s) => s >= 200 && s < 300,
    });
    const errCode = r.headers?.['x-brd-err-code'];
    if (errCode) {
      if (String(errCode).startsWith('policy_')) rememberPolicyRefusal(url);
      logger.warn(`BrightData direct: screenshot refused upstream (${errCode}) for "${url.slice(0, 60)}"`, { source: 'brightdata-direct', tool: 'screenshot' });
      return null;
    }
    const buf = Buffer.from(r.data as ArrayBuffer);
    // PNG magic — anything else (an HTML error page, an empty body) is not a preview.
    if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
    return buf.toString('base64');
  } catch (e: any) {
    logger.info(`BrightData direct: screenshot unavailable for "${url.slice(0, 60)}": ${e?.message || e}`);
    return null;
  }
}

/**
 * Failover dispatcher used by callMcpTool: handles the three hot tools with the
 * same result shapes the MCP versions produce. Returns null for tools the direct
 * tier doesn't cover (browser_*, web_data_*) or when the token is absent.
 */
export async function tryDirectBrightData(
  toolName: string,
  args: Record<string, any>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  /** PE-06: receives the miss class for every null this call returns (never for a thrown deterministic empty). */
  opts?: { onMiss?: (miss: DirectMissInfo) => void; signal?: AbortSignal },
): Promise<string | null> {
  if (opts?.signal?.aborted) return null;
  const noteMiss = (miss: DirectMissInfo) => {
    try { opts?.onMiss?.(miss); } catch { /* telemetry only */ }
  };
  // Ticket 6f4d42f2: env-first, store-fallback credentials resolved PER CALL —
  // an admin saving a key in Admin → Settings arms the direct tier within the
  // 30 s resolver cache without a process restart. Null creds = the direct
  // tier cannot run on this instance (no env token, no admin store key).
  const creds = await resolveDirectBrightDataCreds();
  if (opts?.signal?.aborted) return null;
  if (!creds) {
    noteMiss({ class: 'no_token' });
    return null;
  }
  try {
    if (toolName === 'search_engine') {
      const engine = args.engine === 'bing' ? 'bing' : 'google';
      // Engine failover (ticket c58d3cdd): a Google block/captcha SERP is
      // engine-specific, not a reason to give up on the direct tier.
      return await directSearchEngineWithFailover(String(args.query || ''), engine, timeoutMs, creds, opts?.signal);
    }
    if (toolName === 'scrape_as_markdown') {
      const url = String(args.url || '');
      const why = classifyUnfetchableTarget(url);
      if (why) throw new DirectUnfetchableTargetError(url, why); // deterministic — skips the gateway too
      // c58d3cdd: cap the DIRECT attempt ceiling (default-only; an explicit
      // caller override such as the browser agent's 45 s passes through).
      return await directScrapeMarkdown(url, scrapeDirectTimeoutMs(timeoutMs), undefined, creds, opts?.signal);
    }
    if (toolName === 'scrape_batch') {
      const urls: string[] = Array.isArray(args.urls) ? args.urls.slice(0, 5) : [];
      if (!urls.length) return null;
      // One retry allowance shared across the whole batch: without it a single
      // 429 turns 5 concurrent URLs × 2 retries each into a synchronized
      // 15-request burst against the limiter that just said slow down.
      const retryBudget: BdRetryBudget = { remaining: BD_BATCH_RETRY_BUDGET };
      const results = await Promise.all(urls.map(u => {
        const why = classifyUnfetchableTarget(String(u));
        if (why) return Promise.resolve(`## ${u}\n\n[scrape failed: unfetchable target: ${why} — read it from the sandbox with run_command curl]`);
        return directScrapeMarkdown(String(u), timeoutMs, retryBudget, creds, opts?.signal)
          .then(md => `## ${u}\n\n${md}`)
          .catch(e => {
            // Upstream rejections must stay loud even when batched — the inline
            // text alone would repeat the 2026-08-06 invisible-outage pattern.
            if (e instanceof DirectZoneError) {
              logger.warn(
                `BrightData direct: scrape_batch URL ${String(u).slice(0, 60)} ZONE CONFIG ERROR — zone "${e.zone}" does not exist` +
                ` (x-brd-err-code=${e.code}); every search/scrape answers 200 with an empty body until a real zone is saved`,
                { source: 'brightdata-direct', tool: 'scrape_batch' },
              );
            } else if (e instanceof DirectUpstreamError) {
              // Same two-class split as the single-scrape catch below (family
              // bba09037): the vendor's verdict on one URL is tagged external;
              // OUR config being broken stays an untagged warn that files.
              const batchMessage =
                `BrightData direct: scrape_batch URL ${String(u).slice(0, 60)} UPSTREAM rejection` +
                ` (x-brd-err-code=${e.code}, http=${e.status}) — ${e.message}`;
              const batchMeta = { source: 'brightdata-direct', tool: 'scrape_batch' };
              if (isVendorVerdictUpstreamCode(e.code)) logExternal(batchMessage, batchMeta);
              else logger.warn(batchMessage, batchMeta);
            }
            if (e instanceof DirectUpstreamError && String(e.code).startsWith('policy_')) rememberPolicyRefusal(String(u));
            return `## ${u}\n\n[scrape failed: ${e.message}]`;
          });
      }));
      return results.join('\n\n---\n\n');
    }
    return null; // tool not covered by the direct tier
  } catch (err: any) {
    if (opts?.signal?.aborted || err?.code === 'ERR_CANCELED') return null;
    // ZONE CONFIG ERROR (ticket 02f8c83f) — the zone does not exist on the
    // account, so EVERY search/scrape answers 200 + empty body. Say that, out
    // loud, instead of the generic upstream wording: an operator reading the
    // logs must be told to fix the ZONE, not to check the target page or retry.
    if (err instanceof DirectZoneError) {
      logger.warn(
        `BrightData direct: ${toolName} ZONE CONFIG ERROR — zone "${err.zone}" does not exist on this account` +
        ` (x-brd-err-code=${err.code}, http=${err.status}, "${err.message}"); every search will answer 200 with an empty body` +
        ' until Admin → Settings → Web search names a zone that exists (GET https://api.brightdata.com/zone/get_active_zones)',
        { source: 'brightdata-direct', tool: toolName },
      );
      noteMiss(classifyDirectMiss(err));
      return null;
    }
    // Upstream rejection (ACL/zone/credentials refused): loud + specific —
    // config is broken, not the page. Still null (gateway may route around).
    //
    // TWO LOUDNESS CLASSES (log-signal family bba09037, 2026-11-10): the unit is
    // not homogeneous. OUR config being wrong (revoked/absent token, disabled
    // zone, ACL/IP refusal — `client_10030` / `client_10020` / `auth_*`) stays an
    // UNTAGGED warn, because that is the 2026-08-06 invisible-outage class: it
    // never heals on retry and every search answers 200-with-nothing until an
    // operator fixes it, so the hourly sweep MUST keep filing it. The VENDOR's
    // verdict about one request/target/rate (`invalid_path`, `sr_rate_limit`,
    // `failed_query_rejected`, `repeat_query_rejected`, `policy_*`) is tagged
    // `logExternal` — it self-heals, the gateway tier still serves the call, and
    // it was the only thing those tickets were reporting.
    if (err instanceof DirectUpstreamError) {
      // A POLICY refusal is about the TARGET, not our config: memo the host so
      // the next attempt fails fast with guidance instead of another round trip.
      if (String(err.code).startsWith('policy_') && args?.url) rememberPolicyRefusal(String(args.url));
      const upstreamMessage =
        `BrightData direct: ${toolName} UPSTREAM rejection (x-brd-err-code=${err.code}, http=${err.status})` +
        ` — ${err.message}; falling back to gateway tier`;
      const upstreamMeta = { source: 'brightdata-direct', tool: toolName };
      // Message text is IDENTICAL across both arms (the fingerprint, the operator
      // greps and every `stringContaining` assertion keep matching) — only the
      // logClass tag moves. logExternal is the OBJECT form, so a printf token in
      // the vendor's own error text cannot splat the tag away (family 5ae52ca3).
      if (isVendorVerdictUpstreamCode(err.code)) logExternal(upstreamMessage, upstreamMeta);
      else logger.warn(upstreamMessage, upstreamMeta);
      noteMiss(classifyDirectMiss(err));
      return null;
    }
    // Deterministic empty-body (PDF / blocked / JS-shell page): log at info —
    // this is an expected content outcome, not a failure (~17/hr in prod). For
    // scrape_as_markdown, rethrow so callMcpTool can SKIP the gateway tier (the
    // same BrightData backend would return empty too — burning ~30s/attempt and
    // flooding warns, issue #85). For search_engine keep the null → gateway
    // contract: the engine ladder has ALREADY given an empty SERP its one
    // cross-engine retry (ticket c58d3cdd), so reaching here means BOTH engines
    // answered nothing and the gateway tier is the remaining rung.
    if (err instanceof DirectEmptyBodyError) {
      logger.info(`BrightData direct: ${toolName} — target returned no extractable content (deterministic)`);
      if (toolName === 'scrape_as_markdown') throw err;
      noteMiss(classifyDirectMiss(err));
      return null;
    }
    // Raw HTTP error (e.g. 403 from api.brightdata.com): the response BODY names the
    // exact reason (ip not in zone whitelist, zone disabled, bad token) and often the
    // offending source IP — it was previously dropped, keeping outages undiagnosable.
    const body = typeof err.response?.data === 'string'
      ? err.response.data.slice(0, 500).replace(/\s+/g, ' ').trim()
      : '';
    // Taxonomy (log-signal family 30dfad06, 2026-11-06): the catch-all is NOT
    // homogeneous. `classifyDirectMiss` already separates the dependency's
    // degradation (`http_5xx`, `net_*`) from classes that are OURS or
    // owner-actionable — a `http_401/402/403` revoked token or a disabled zone
    // is an outage we must still escalate (the 2026-08-06 invisible-outage
    // class), and `timeout` is our own budget firing. Tag ONLY the vendor's
    // 5xx/network failures logExternal; everything else stays an untagged warn
    // that files. Recall is preserved: the audit's vendor_transient rung reads
    // app_error_logs with no logClass filter, and every fall-through still
    // writes a web_fetch_path loop_metric row carrying directClass.
    const missClass = classifyDirectMiss(err).class;
    const vendorDegraded = /^http_5\d\d$/.test(missClass) || missClass.startsWith('net_');
    const failedMessage = `BrightData direct: ${toolName} failed: ${err.response?.status || ''} ${err.message}${body ? ` — body: ${body}` : ''}`;
    if (vendorDegraded) logExternal(failedMessage, { source: 'brightdata-direct', tool: toolName });
    else logger.warn(failedMessage, { source: 'brightdata-direct', tool: toolName });
    noteMiss(classifyDirectMiss(err));
    return null;
  }
}
