/**
 * Durable reasoning-effort latch — Redis mirror of coding-model.ts's
 * `reasoningEffortLatches` map (ticket d1a7676a, log-signal lane 2026-12-02;
 * the system-first.ts / 5809b75f pattern, deliberately a sibling leaf).
 *
 * PROBLEM (observed 2026-11-30→12-01, the ticket's own window): when a
 * custom-endpoint model rejects `reasoning_effort=max` (HTTP 400 — e.g.
 * Gemini thinking-level "XHIGH is not supported for this model"), the turn
 * retries once at the next ladder value and LATCHES it for (endpoint, model)
 * — but the latch lived in a PROCESS-LOCAL Map. Every coding worker process
 * (fresh after each blue-green flip, and the fleet flips colors every few
 * hours) re-bought the same live 400 to re-learn a value another process
 * already knew: 21 warn rows across 17 distinct hours in 24 h, volume
 * tracking worker-boot cadence, not whether a fix works — the exact
 * 5809b75f steady-drip shape ("once per process" is really "once per boot"
 * in a fleet that restarts workers every few hours).
 *
 * THIS LEAF: the Redis HASH `cm:effort-latch` maps `${url}::${model}` → the
 * latched effort value. `latchReasoningEffort` (coding-model.ts) writes
 * through to it best-effort; `ensureReasoningEffortLatchesHydrated`
 * (coding-model.ts) reads it ONCE per process so a fresh worker starts
 * already-latched — its first request for that seat never pays the 400.
 *
 * SCOPE — CUSTOM-ENDPOINT SEATS ONLY (the system-first.ts review-N1
 * doctrine): the rejection ladder's classifier is deliberately broad, and a
 * mis-classified 400 must cost ONE process, not a 90-day fleet-wide effort
 * downgrade on a frontier provider. The retry arm that latches
 * (coding-model.ts `isCustomEndpointProvider(provider)`) is already scoped
 * to custom endpoints, so the mirror follows the same seam.
 *
 * Fail direction: EVERY failure (no REDIS_URL, a jest worker, a failed
 * require, a read timeout, a write error) is best-effort/in-memory-only —
 * the worst case is exactly the pre-d1a7676a behaviour: this process pays
 * its one rejection and latches locally.
 *
 * Removal: `redis-cli HDEL cm:effort-latch '<url>::<model>'` (or DEL the
 * whole hash) — there is deliberately no code path that un-latches.
 *
 * Import-graph discipline (system-first.ts precedent): imports NOTHING from
 * the codebase. Redis is required lazily so a jest worker never triggers
 * config/redis's load-time env validation (which process.exit(1)s on a
 * ZodError — uncatchable, the batch-train.service precedent).
 */

/** Redis HASH of `${url}::${model}` → latched effort value. */
const LATCH_REDIS_KEY = 'cm:effort-latch';

/**
 * The latch should outlive many deploys — same TTL policy as the system-first
 * set: on the SHARED hash, not per field, so any seat's latch refreshes it
 * for all of them (the hash lapses only when NO seat is latched for this
 * long, not "this seat went quiet").
 */
const LATCH_TTL_SEC = 90 * 24 * 60 * 60;

/**
 * Lazy redis accessor — NEVER require config/redis inside a jest worker: its
 * top-level env validation calls process.exit(1) on a ZodError, which cannot
 * be caught and kills the worker. Returns null there, so every caller fails
 * open to the in-memory behaviour. (Verbatim the system-first.ts seam.)
 */
let testRedis: any | null | undefined;

/** Test seam: inject a fake client; `null` = no redis, `undefined` = restore. */
export function __setEffortLatchRedisForTests(r: any | null | undefined): void {
  testRedis = r;
}

function lazyRedis(): any | null {
  if (testRedis !== undefined) return testRedis;
  if (process.env.JEST_WORKER_ID) return null;
  if (!process.env.REDIS_URL) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('../../../config/redis');
    return mod?.default ?? mod ?? null;
  } catch { return null; }
}

/**
 * Bound on how long the durable read may delay a turn. node-redis QUEUES
 * commands while its socket is down, so an unreachable Redis would otherwise
 * put a connect timeout in front of the first turn of every process — the
 * latch is an optimisation and must never cost a turn more than this.
 * (Same bound as system-first.ts's hydration.)
 */
const HYDRATE_TIMEOUT_MS = 750;

/**
 * Read the whole durable latch hash. NEVER throws; returns null on every
 * miss shape (no redis / timeout / error) so the caller treats it as "nothing
 * to inherit". A TIMEOUT resolves undefined (not a throw) — node-redis
 * queues commands while its socket is down, so the miss must be detected by
 * SHAPE, not only by catch (the system-first reviewer-B1 lesson: memoizing a
 * queued-forever read would leave the process permanently pre-fix).
 */
export async function effortLatchReadAll(): Promise<Record<string, string> | null> {
  try {
    const redis = lazyRedis();
    if (!redis) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entries: unknown = await Promise.race([
      (redis as any).hGetAll(LATCH_REDIS_KEY),
      new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), HYDRATE_TIMEOUT_MS); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'string' && k && v) out[k] = v;
    }
    return out;
  } catch { return null; }
}

/**
 * Write ONE latch field through (fire-and-forget by the caller — a redis
 * failure must never touch the turn; the in-memory map already holds). Also
 * refreshes the shared-hash TTL, mirroring system-first's latchSystemFirst.
 */
export async function effortLatchWrite(field: string, value: string): Promise<void> {
  const redis = lazyRedis();
  if (!redis || !field || !value) return;
  await (redis as any).hSet(LATCH_REDIS_KEY, field, value);
  await (redis as any).expire(LATCH_REDIS_KEY, LATCH_TTL_SEC);
}
