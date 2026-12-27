/**
 * Tests for embed-cache-store.ts — zero-import shared query-embedding cache seam.
 *
 * Intentionally runs in a bare environment (zero config/redis or config/env imports)
 * to pin hermetic Jest safety alongside L1 Float32Array LRU, L2 shared store,
 * in-flight coalescing, and Ghost-mode L2 bypass invariants.
 */

import {
  EMBED_CACHE_L1_MAX,
  EMBED_CACHE_L1_TTL_MS,
  EMBED_CACHE_L2_TTL_SEC,
  canonicalMemoryQuery,
  clearEmbedCacheL1,
  createMemoryEmbedCacheStore,
  decodeFloat32Base64,
  embedCacheL1Size,
  embedCacheL2Key,
  embedWithSharedCache,
  encodeFloat32Base64,
  getEmbedCacheStore,
  registerEmbedCacheStore,
  type EmbedCacheStore,
} from './embed-cache-store';

beforeEach(() => {
  clearEmbedCacheL1();
  registerEmbedCacheStore(null);
});

afterEach(() => {
  clearEmbedCacheL1();
  registerEmbedCacheStore(null);
});

describe('embed-cache-store (hermetic zero-import leaf)', () => {
  it('normalizes canonical queries consistently across casing, whitespace, NULs, and >2000-char inputs', () => {
    expect(canonicalMemoryQuery('  What  blocked\n\tthe\u0000 Deploy?  ')).toBe('what blocked the deploy?');
    const longQ = `${'a'.repeat(1800)} MIDDLE ${'z'.repeat(1800)}`;
    const canon = canonicalMemoryQuery(longQ);
    expect(canon.length).toBeLessThanOrEqual(2000);
    expect(canon.startsWith('aaaa')).toBe(true);
    expect(canon.endsWith('zzzz')).toBe(true);
  });

  it('round-trips Float32Array base64 cleanly and rejects corrupt payloads', () => {
    const vec = [0.125, -0.5, 0.75, 1.0];
    const b64 = encodeFloat32Base64(vec);
    const decoded = decodeFloat32Base64(b64);
    expect(decoded).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded!)).toEqual(vec);
    expect(decodeFloat32Base64('')).toBeNull();
    expect(decodeFloat32Base64('abc')).toBeNull();
    // NaN payload rejected
    const nanBuf = Buffer.from(new Float32Array([Number.NaN]).buffer).toString('base64');
    expect(decodeFloat32Base64(nanBuf)).toBeNull();
  });

  it('serves L1 hits, coalesces concurrent turn legs, and writes through to L2', async () => {
    const l2 = createMemoryEmbedCacheStore();
    registerEmbedCacheStore(l2);
    expect(getEmbedCacheStore()).toBe(l2);

    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return [0.25, 0.5, 0.75, 1.0];
    };

    const [a, b] = await Promise.all([
      embedWithSharedCache('dashscope:v4', 'What blocked the deploy?', fetcher),
      embedWithSharedCache('dashscope:v4', '  what   blocked\nthe deploy? ', fetcher),
    ]);
    expect(calls).toBe(1);
    expect(a.vec).toEqual([0.25, 0.5, 0.75, 1.0]);
    expect(b.vec).toEqual([0.25, 0.5, 0.75, 1.0]);
    expect([a.cached, b.cached].sort()).toEqual(['coalesced', 'miss']);

    // Warm L1 hit
    const c = await embedWithSharedCache('dashscope:v4', 'WHAT BLOCKED THE DEPLOY?', fetcher);
    expect(c.cached).toBe('l1');
    expect(calls).toBe(1);

    // Cold L1 (e.g. another replica) hits L2 and repopulates L1
    clearEmbedCacheL1();
    const d = await embedWithSharedCache('dashscope:v4', 'what blocked the deploy?', fetcher);
    expect(d.cached).toBe('l2');
    expect(d.vec).toEqual([0.25, 0.5, 0.75, 1.0]);
    expect(calls).toBe(1);

    // Key format pinned to embed:q:v1:<specHash>:<queryHash>
    const key = embedCacheL2Key('dashscope:v4', canonicalMemoryQuery('what blocked the deploy?'));
    expect(key).toMatch(/^embed:q:v1:[0-9a-f]{16}:[0-9a-f]{40}$/);
    expect(await l2.get(key)).toBeTruthy();
  });

  it('Ghost privacy: ghostMode === true bypasses L2 reads AND writes completely', async () => {
    const getSpy = jest.fn(async () => encodeFloat32Base64([9, 9, 9, 9]));
    const setSpy = jest.fn(async () => undefined);
    const l2: EmbedCacheStore = { get: getSpy, set: setSpy };
    registerEmbedCacheStore(l2);

    const fetcher = jest.fn(async () => [0.5, 0.25, 0.125, 0.0]);
    const res = await embedWithSharedCache('dashscope:v4', 'private ghost prompt', fetcher, { ghostMode: true });
    expect(res.cached).toBe('miss');
    expect(res.vec).toEqual([0.5, 0.25, 0.125, 0.0]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    // Even skipFetchOnMiss on ghostMode never reads L2
    clearEmbedCacheL1();
    const peek = await embedWithSharedCache('dashscope:v4', 'private ghost prompt', fetcher, {
      ghostMode: true,
      skipFetchOnMiss: true,
    });
    expect(peek).toEqual({ vec: null, cached: 'miss' });
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('fails open when L2 throws or exceeds the 80 ms timeout', async () => {
    const throwingStore: EmbedCacheStore = {
      async get() { throw new Error('store unreachable'); },
      async set() { throw new Error('store unreachable'); },
    };
    registerEmbedCacheStore(throwingStore);
    const r1 = await embedWithSharedCache('s1', 'hello world', async () => [1, 2]);
    expect(r1).toEqual({ vec: [1, 2], cached: 'miss' });

    clearEmbedCacheL1();
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const slowStore: EmbedCacheStore = {
      get: () => new Promise((resolve) => { slowTimer = setTimeout(() => resolve(null), 500); }),
      set: async () => undefined,
    };
    registerEmbedCacheStore(slowStore);
    const t0 = Date.now();
    const r2 = await embedWithSharedCache('s1', 'slow l2 query', async () => [3, 4], { l2TimeoutMs: 25 });
    const elapsed = Date.now() - t0;
    if (slowTimer) clearTimeout(slowTimer);
    expect(r2).toEqual({ vec: [3, 4], cached: 'miss' });
    expect(elapsed).toBeLessThan(250);
  });

  it('caps L1 strictly at EMBED_CACHE_L1_MAX (1024) entries with LRU eviction and respects TTL', async () => {
    expect(EMBED_CACHE_L1_MAX).toBe(1024);
    expect(EMBED_CACHE_L2_TTL_SEC).toBe(900);
    for (let i = 0; i < EMBED_CACHE_L1_MAX + 25; i++) {
      await embedWithSharedCache('s1', `q-${i}`, async () => [i, 0]);
    }
    expect(embedCacheL1Size()).toBe(EMBED_CACHE_L1_MAX);
    // Entry 0 was evicted; newest entry is still in L1
    let refetched = 0;
    const rOld = await embedWithSharedCache('s1', 'q-0', async () => { refetched += 1; return [99, 0]; });
    expect(rOld.cached).toBe('miss');
    expect(refetched).toBe(1);

    const rNew = await embedWithSharedCache('s1', `q-${EMBED_CACHE_L1_MAX + 24}`, async () => { refetched += 1; return [88, 0]; });
    expect(rNew.cached).toBe('l1');
    expect(refetched).toBe(1);

    // TTL expiration
    jest.useFakeTimers({ now: 10_000_000 });
    try {
      clearEmbedCacheL1();
      await embedWithSharedCache('s1', 'ttl-q', async () => [1, 1]);
      jest.advanceTimersByTime(EMBED_CACHE_L1_TTL_MS + 100);
      const expired = await embedWithSharedCache('s1', 'ttl-q', async () => [2, 2]);
      expect(expired).toEqual({ vec: [2, 2], cached: 'miss' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails open when a custom store.set() throws synchronously and preserves exact number[] precision on cache miss', async () => {
    registerEmbedCacheStore({
      get: async () => null,
      set: () => {
        throw new Error('sync set boom');
      },
    });
    const miss = await embedWithSharedCache('s1', 'exact precision query', async () => [0.1, 0.2, 0.3]);
    expect(miss).toEqual({ vec: [0.1, 0.2, 0.3], cached: 'miss' });
    // Subsequent L1 hit reads from compact Float32Array storage
    const hit = await embedWithSharedCache('s1', 'exact precision query', async () => [9, 9, 9]);
    expect(hit.cached).toBe('l1');
    expect(hit.vec).toEqual([Math.fround(0.1), Math.fround(0.2), Math.fround(0.3)]);
  });
});
