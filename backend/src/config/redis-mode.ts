/**
 * Which Redis client config/redis.ts builds (roadmap SEC-5, Digby Lite).
 *
 *   REDIS_URL=redis://… / rediss://…  → node-redis, exactly as before. The full
 *                                       stack always sets one of these, so its
 *                                       client is built by the same
 *                                       `createClient({ url })` call it always was.
 *   REDIS_URL=memory://               → the in-process store (config/redis-memory.ts).
 *                                       ONE process only: locks, counters and
 *                                       pub/sub never leave the process. Digby
 *                                       Lite's supervisor sets it when the
 *                                       operator gave no REDIS_URL, because Lite
 *                                       runs the web tier and the cron tier in
 *                                       one Node process.
 *
 * `memory://?maxmemory=128mb` caps the store (default 64 MB) the way the full
 * stack's `--maxmemory 256mb --maxmemory-policy allkeys-lru` caps Redis: past
 * the cap the least recently used keys are evicted.
 *
 * Pure (no env import) so the factory choice is unit-testable on its own.
 */

export const MEMORY_REDIS_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export type RedisMode =
  | { kind: 'network'; url: string | undefined }
  | { kind: 'memory'; maxMemoryBytes: number };

const SIZE_RE = /^(\d+)\s*(b|kb|k|mb|m|gb|g)?$/i;

/** "64mb" / "512kb" / "1g" / "1048576" → bytes; null when it does not parse. */
export function parseMemorySize(raw: string): number | null {
  const m = SIZE_RE.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 'b').toLowerCase();
  const mult = unit.startsWith('g') ? 1024 ** 3 : unit.startsWith('m') ? 1024 ** 2 : unit.startsWith('k') ? 1024 : 1;
  const bytes = n * mult;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

/** True for a `memory:` URL (any case, with or without `//`). */
export function isMemoryRedisUrl(url: string | undefined | null): boolean {
  return typeof url === 'string' && /^memory:/i.test(url.trim());
}

export function resolveRedisMode(url: string | undefined | null): RedisMode {
  if (!isMemoryRedisUrl(url)) return { kind: 'network', url: url ?? undefined };
  const raw = String(url).trim();
  const q = raw.indexOf('?');
  let maxMemoryBytes = MEMORY_REDIS_DEFAULT_MAX_BYTES;
  if (q >= 0) {
    const params = new URLSearchParams(raw.slice(q + 1));
    const max = params.get('maxmemory');
    if (max !== null) {
      const parsed = parseMemorySize(max);
      if (parsed === null) throw new Error(`REDIS_URL: cannot parse maxmemory=${JSON.stringify(max)} (use e.g. 64mb)`);
      maxMemoryBytes = parsed;
    }
  }
  return { kind: 'memory', maxMemoryBytes };
}
