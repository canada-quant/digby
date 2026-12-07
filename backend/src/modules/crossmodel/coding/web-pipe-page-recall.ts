/**
 * web-pipe-page-recall.ts — the SESSION PAGE-RECALL seam for web_pipe (owner
 * latency audit 2026-11-13, user Breanne's "Factually Health Competitor Due
 * Diligence" chat: 543 of 1,097 page-store attempts in ONE chat were
 * content-identical re-fetches — 283 of them inside a single 62-minute run —
 * because web_pipe's dedupe is WRITE-side only: the scrape (the 15–36 s of
 * latency) is always re-paid, only the INSERT is skipped).
 *
 * WHAT THIS SEAM DOES: before scraping, web_pipe asks "is THIS url's content
 * already in THIS session's memory from an earlier read?" — and after a store
 * lands, it remembers every url it stored. A recalled url is skipped: the
 * content is in session memory and `search_memory` retrieves it; the model
 * gets an explicit note saying so. The TTL bounds staleness (a page CAN
 * change); the kill switch turns the whole seam off.
 *
 * WHY A SEAM AND NOT AN IMPORT (same hard-won rule as platform/spawn-claim-store.ts,
 * ticket d1120ffc): `config/redis` validates the WHOLE environment at import
 * time and `process.exit(1)`s in a bare test env — and jest suites run without
 * those vars. Any module reachable from `coding/tools.ts` (web-pipe is) that
 * imports config/redis — even dynamically, even in a try/catch, because
 * process.exit is not an exception — reds dozens of UNRELATED suites. So the
 * store is RESOLVED, never imported:
 *
 *   • `config/redis.ts` registers a Redis-backed store at module load (it owns
 *     the client). Redis survives the blue-green flip, so recall also holds
 *     across a deploy-interrupted re-fire — the same re-fetch storm the
 *     deploy-resume research pointer (deploy-resume-brief.ts) attacks from the
 *     prompt side.
 *   • When nothing registered one (hermetic jest suites, a CLI tool, a partial
 *     boot) the answer is null = RECALL OFF: web_pipe behaves exactly as
 *     before this seam existed. Never a fatal path, never an import chain.
 *
 * PRECISION RULE (borrowed from deploy-resume-brief.ts): a remembered url must
 * mean "this verifiably IS in session memory". web_pipe only remembers urls
 * whose storeFindings call returned > 0 (rows landed OR were already there —
 * the dedupe path counts both, and both mean the content is in memory). A url
 * whose store failed is never remembered, so it is re-fetched — the pre-fix
 * behavior, never a regression.
 *
 * Pure leaf: no imports at all. `config/redis.ts` may import it without a cycle.
 */

/** The (deliberately tiny) store contract the recall seam needs. */
export interface PageRecallStore {
  /** Values for `keys` in order (null where unset). One round-trip — the scrape
   *  loop must not pay a Redis GET per target. */
  recallMany(keys: string[]): Promise<Array<string | null>>;
  /** Remember `key` for `ttlSec` more seconds. */
  remember(key: string, ttlSec: number): Promise<void>;
}

/** In-process store with the same TTL semantics as the Redis one. TESTS ONLY
 *  in practice (production registers the Redis store) — exported so a test can
 *  prove the wiring by registering a fake, same as spawn-claim-store. */
export function createMemoryPageRecallStore(now: () => number = Date.now): PageRecallStore & { clearAll(): void } {
  const rows = new Map<string, number>(); // key → expiresAtMs
  const live = (key: string): boolean => {
    const at = rows.get(key);
    if (at === undefined) return false;
    if (at <= now()) { rows.delete(key); return false; }
    return true;
  };
  return {
    async recallMany(keys) { return keys.map((k) => (live(k) ? '1' : null)); },
    async remember(key, ttlSec) { rows.set(key, now() + Math.max(1, ttlSec) * 1000); },
    clearAll() { rows.clear(); },
  };
}

let registered: PageRecallStore | null = null;

/** Register the store the seam should use (production: config/redis.ts). `null` clears. */
export function registerPageRecallStore(store: PageRecallStore | null): void {
  registered = store;
}

/** True when a SHARED (cross-process) store is registered — observability for the timing row. */
export function pageRecallStoreIsShared(): boolean {
  return registered !== null;
}

/** Recall keys for (sessionId, urls) — never throws; a store error reads as "not recalled" (fail-open to a scrape). */
export async function recallPageKeys(keys: string[]): Promise<Array<string | null>> {
  if (!keys.length) return [];
  try {
    const store = registered;
    if (!store) return keys.map(() => null);
    const vals = await store.recallMany(keys);
    return keys.map((_, i) => (Array.isArray(vals) ? (vals[i] ?? null) : null));
  } catch {
    return keys.map(() => null);
  }
}

/** Remember urls as stored — fire-and-forget by contract; never throws. */
export async function rememberPageKeys(keys: string[], ttlSec: number): Promise<void> {
  if (!keys.length || ttlSec <= 0) return;
  try {
    const store = registered;
    if (!store) return;
    await Promise.all(keys.map((k) => store.remember(k, ttlSec)));
  } catch {
    /* best-effort: a missed remember only costs one future scrape */
  }
}

// ── Key + knobs (pure — unit-tested) ────────────────────────────────────────

/** Normalized identity of a page for recall: lowercase host + path + query,
 *  fragment dropped (a #anchor never changes the served content). Unparseable
 *  urls key on the raw string. */
export function pageRecallUrlIdentity(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** Redis key for (sessionId, url) — sha1 so arbitrary urls stay bounded. */
export function pageRecallKey(sessionId: string, url: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('crypto') as typeof import('crypto');
  return `webpipe:page:${sessionId}:${createHash('sha1').update(pageRecallUrlIdentity(url)).digest('hex')}`;
}

/** Default recall TTL: bounded staleness. The audited waste was minutes-scale
 *  re-fetches inside one research session; 45 min covers a whole deep-research
 *  run while keeping a changed page honest within the hour. */
export const PAGE_RECALL_TTL_MIN_DEFAULT = 45;

/** Recall TTL in SECONDS from WEB_PIPE_PAGE_RECALL_TTL_MIN (0 or junk → the default; negative → 0 = off). Pure. */
export function pageRecallTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WEB_PIPE_PAGE_RECALL_TTL_MIN;
  if (raw === undefined || raw === '') return PAGE_RECALL_TTL_MIN_DEFAULT * 60;
  const n = Number(raw);
  if (!Number.isFinite(n)) return PAGE_RECALL_TTL_MIN_DEFAULT * 60;
  return Math.max(0, Math.floor(n)) * 60;
}

/** Kill switch: WEB_PIPE_PAGE_RECALL_DISABLED=1 turns the seam off entirely. Pure. */
export function pageRecallDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEB_PIPE_PAGE_RECALL_DISABLED === '1' || pageRecallTtlSec(env) <= 0;
}
