/**
 * embed-cache-store.ts — zero-import shared query-embedding cache seam.
 *
 * Mirrors `coding/web-pipe-page-recall.ts`: any module reachable from memory
 * or retrieval services MUST NOT import `config/redis` (which validates the
 * entire process environment at import time and calls `process.exit(1)` in
 * bare hermetic Jest suites). Instead, `config/redis.ts` registers the shared
 * L2 store at module load, and callers resolve it here without any import edge.
 *
 * Layers:
 *   - L1: bounded in-process LRU holding compact `Float32Array` vectors
 *     (max 1024 entries ≈ 6 MB at 1536 dims, 10 min TTL).
 *   - L2: shared cross-process cache (`embed:q:v1:<specHash>:<queryHash>`,
 *     15 min TTL, base64 Float32Array, fail-open <= 80 ms).
 *   - In-flight coalescing: concurrent turn legs (RAG, unified memory,
 *     user-facts) share ONE lookup / embedding HTTP call per turn.
 *   - Ghost privacy: when `ghostMode === true`, L2 reads and writes are
 *     completely bypassed so Ghost queries never leave process memory.
 *
 * Pure leaf: zero static imports.
 */

export interface EmbedCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, val: string, ttlSec: number): Promise<void>;
}

export type EmbedCacheHit = 'l1' | 'l2' | 'coalesced' | 'miss';

export const EMBED_CACHE_L1_MAX = 1024;
export const EMBED_CACHE_L1_TTL_MS = 10 * 60_000;
export const EMBED_CACHE_L2_TTL_SEC = 900;
export const EMBED_CACHE_L2_TIMEOUT_MS = 80;
export const EMBED_CACHE_QUERY_MAX_CHARS = 2000;

let registered: EmbedCacheStore | null = null;

/** Register the L2 store (production: `config/redis.ts`). Pass `null` to clear. */
export function registerEmbedCacheStore(store: EmbedCacheStore | null): void {
  registered = store;
}

/** Return the currently registered L2 store, or `null` when unset. */
export function getEmbedCacheStore(): EmbedCacheStore | null {
  return registered;
}

/** In-process L2 test double with TTL semantics. */
export function createMemoryEmbedCacheStore(
  now: () => number = Date.now,
): EmbedCacheStore & { clearAll(): void } {
  const rows = new Map<string, { val: string; exp: number }>();
  return {
    async get(key) {
      const entry = rows.get(key);
      if (!entry) return null;
      if (entry.exp <= now()) {
        rows.delete(key);
        return null;
      }
      return entry.val;
    },
    async set(key, val, ttlSec) {
      rows.set(key, { val, exp: now() + Math.max(1, ttlSec) * 1000 });
    },
    clearAll() {
      rows.clear();
    },
  };
}

function sha1Hex(input: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('crypto') as typeof import('crypto');
  return createHash('sha1').update(input).digest('hex');
}

/**
 * Canonical query normalization shared across RAG, unified memory, and
 * user-facts so every retrieval leg within a turn coalesces onto one key.
 */
export function canonicalMemoryQuery(query: string): string {
  const stripped = String(query ?? '')
    .replace(/\u0000/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  if (stripped.length <= EMBED_CACHE_QUERY_MAX_CHARS) return stripped;
  const sep = ' ... ';
  const headBudget = Math.floor((EMBED_CACHE_QUERY_MAX_CHARS - sep.length) * 0.6);
  const tailBudget = EMBED_CACHE_QUERY_MAX_CHARS - sep.length - headBudget;
  let headCut = headBudget;
  if (stripped.charCodeAt(headCut - 1) >= 0xd800 && stripped.charCodeAt(headCut - 1) <= 0xdbff) headCut -= 1;
  let tailStart = stripped.length - tailBudget;
  if (stripped.charCodeAt(tailStart) >= 0xdc00 && stripped.charCodeAt(tailStart) <= 0xdfff) tailStart += 1;
  return `${stripped.slice(0, headCut).trimEnd()}${sep}${stripped.slice(tailStart).trimStart()}`;
}

/** Build the L2 shared cache key (`embed:q:v1:<specHash>:<queryHash>`). */
export function embedCacheL2Key(spec: string, canonicalQuery: string): string {
  const specHash = sha1Hex(spec).slice(0, 16);
  const queryHash = sha1Hex(canonicalQuery);
  return `embed:q:v1:${specHash}:${queryHash}`;
}

/** Encode a numeric embedding vector as compact base64 Float32Array bytes. */
export function encodeFloat32Base64(vec: readonly number[] | Float32Array): string {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}

/** Decode base64 Float32Array bytes back into an aligned Float32Array (or null on invalid input). */
export function decodeFloat32Base64(raw: string): Float32Array | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const buf = Buffer.from(raw, 'base64');
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
    const ab = new ArrayBuffer(buf.byteLength);
    new Uint8Array(ab).set(buf);
    const f32 = new Float32Array(ab);
    for (let i = 0; i < f32.length; i++) {
      if (!Number.isFinite(f32[i])) return null;
    }
    return f32;
  } catch {
    return null;
  }
}

interface L1Entry {
  at: number;
  vec: Float32Array;
}

const l1Cache = new Map<string, L1Entry>();
const inFlight = new Map<string, Promise<{ vec: number[] | null; source: 'l2' | 'miss' }>>();

export function clearEmbedCacheL1(): void {
  l1Cache.clear();
  inFlight.clear();
}

export function embedCacheL1Size(): number {
  return l1Cache.size;
}

function l1Read(key: string, now: number): Float32Array | null {
  const hit = l1Cache.get(key);
  if (!hit) return null;
  if (now - hit.at >= EMBED_CACHE_L1_TTL_MS) {
    l1Cache.delete(key);
    return null;
  }
  l1Cache.delete(key);
  l1Cache.set(key, hit);
  return hit.vec;
}

function l1Write(key: string, vec: Float32Array, now: number): void {
  if (l1Cache.has(key)) l1Cache.delete(key);
  l1Cache.set(key, { at: now, vec });
  while (l1Cache.size > EMBED_CACHE_L1_MAX) {
    const oldest = l1Cache.keys().next().value;
    if (oldest === undefined) break;
    l1Cache.delete(oldest);
  }
}

async function readL2FailOpen(
  store: EmbedCacheStore,
  key: string,
  timeoutMs = EMBED_CACHE_L2_TIMEOUT_MS,
): Promise<Float32Array | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      store.get(key).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        if (typeof (timer as { unref?: () => void })?.unref === 'function') {
          (timer as { unref: () => void }).unref();
        }
      }),
    ]);
    return typeof raw === 'string' ? decodeFloat32Base64(raw) : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toValidFloat32(vec: readonly number[] | Float32Array | null | undefined): Float32Array | null {
  if (!vec || vec.length === 0) return null;
  const f32 = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
  for (let i = 0; i < f32.length; i++) {
    if (!Number.isFinite(f32[i])) return null;
  }
  return f32;
}

/**
 * Shared L1 (Float32Array LRU) + L2 (fail-open external store) + in-flight
 * coalescing query embedding cache.
 *
 * When `opts.ghostMode === true`, L2 reads and writes are completely skipped.
 * When `opts.skipFetchOnMiss === true`, checks L1/L2 only and never invokes `fetcher`.
 */
export async function embedWithSharedCache(
  spec: string,
  rawQuery: string,
  fetcher: (cleanedQuery: string) => Promise<number[] | null>,
  opts?: {
    ghostMode?: boolean;
    skipFetchOnMiss?: boolean;
    l2TimeoutMs?: number;
  },
): Promise<{ vec: number[] | null; cached: EmbedCacheHit }> {
  const cleaned = String(rawQuery ?? '').replace(/\u0000/g, '').trim();
  if (!cleaned) return { vec: null, cached: 'miss' };
  const canonical = canonicalMemoryQuery(cleaned);
  if (!canonical) return { vec: null, cached: 'miss' };

  const ghostMode = opts?.ghostMode === true;
  const l1Key = `${spec}\u0000${canonical}`;
  const l2Key = embedCacheL2Key(spec, canonical);
  const now = Date.now();

  const l1Hit = l1Read(l1Key, now);
  if (l1Hit) {
    return { vec: Array.from(l1Hit), cached: 'l1' };
  }

  if (opts?.skipFetchOnMiss) {
    const store = ghostMode ? null : registered;
    if (store) {
      const l2Hit = await readL2FailOpen(store, l2Key, opts.l2TimeoutMs);
      if (l2Hit) {
        l1Write(l1Key, l2Hit, Date.now());
        return { vec: Array.from(l2Hit), cached: 'l2' };
      }
    }
    return { vec: null, cached: 'miss' };
  }

  const flightKey = ghostMode ? `g\u0000${l1Key}` : l1Key;
  const existing = inFlight.get(flightKey);
  if (existing) {
    const settled = await existing;
    return settled.vec
      ? { vec: [...settled.vec], cached: 'coalesced' }
      : { vec: null, cached: 'miss' };
  }

  const p = (async (): Promise<{ vec: number[] | null; source: 'l2' | 'miss' }> => {
    const store = ghostMode ? null : registered;
    if (store) {
      const l2Hit = await readL2FailOpen(store, l2Key, opts?.l2TimeoutMs);
      if (l2Hit) {
        l1Write(l1Key, l2Hit, Date.now());
        return { vec: Array.from(l2Hit), source: 'l2' };
      }
    }
    const rawVec = await fetcher(cleaned);
    const f32 = toValidFloat32(rawVec);
    if (!f32 || !rawVec) return { vec: null, source: 'miss' };
    l1Write(l1Key, f32, Date.now());
    if (store) {
      void Promise.resolve()
        .then(() => store.set(l2Key, encodeFloat32Base64(f32), EMBED_CACHE_L2_TTL_SEC))
        .catch(() => undefined);
    }
    return { vec: Array.from(rawVec), source: 'miss' };
  })();

  inFlight.set(flightKey, p);
  try {
    const settled = await p;
    return settled.vec
      ? { vec: [...settled.vec], cached: settled.source }
      : { vec: null, cached: 'miss' };
  } finally {
    if (inFlight.get(flightKey) === p) inFlight.delete(flightKey);
  }
}
