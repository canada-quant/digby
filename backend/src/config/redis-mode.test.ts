/**
 * Which client config/redis.ts builds (Digby Lite, roadmap SEC-5): the
 * in-process store for REDIS_URL=memory://, node-redis for everything else —
 * built by the very same createClient({ url }) call as before, so the full
 * stack (which always sets redis://…) is unchanged.
 */
import { isMemoryRedisUrl, MEMORY_REDIS_DEFAULT_MAX_BYTES, parseMemorySize, resolveRedisMode } from './redis-mode';

describe('resolveRedisMode (pure)', () => {
  it('redis:// and rediss:// URLs stay on node-redis, verbatim', () => {
    expect(resolveRedisMode('redis://redis:6379')).toEqual({ kind: 'network', url: 'redis://redis:6379' });
    expect(resolveRedisMode('rediss://u:p@host:6380/2')).toEqual({ kind: 'network', url: 'rediss://u:p@host:6380/2' });
    expect(resolveRedisMode(undefined)).toEqual({ kind: 'network', url: undefined });
    expect(resolveRedisMode('')).toEqual({ kind: 'network', url: '' });
  });

  it('memory:// selects the in-process store with the default cap', () => {
    expect(resolveRedisMode('memory://')).toEqual({ kind: 'memory', maxMemoryBytes: MEMORY_REDIS_DEFAULT_MAX_BYTES });
    expect(resolveRedisMode('MEMORY:')).toEqual({ kind: 'memory', maxMemoryBytes: MEMORY_REDIS_DEFAULT_MAX_BYTES });
    expect(isMemoryRedisUrl(' memory:// ')).toBe(true);
    expect(isMemoryRedisUrl('redis://memory')).toBe(false);
  });

  it('memory://?maxmemory=… sets the cap; garbage is refused loudly', () => {
    expect(resolveRedisMode('memory://?maxmemory=128mb')).toEqual({ kind: 'memory', maxMemoryBytes: 128 * 1024 * 1024 });
    expect(parseMemorySize('512kb')).toBe(512 * 1024);
    expect(parseMemorySize('1g')).toBe(1024 ** 3);
    expect(parseMemorySize('2048')).toBe(2048);
    expect(parseMemorySize('lots')).toBeNull();
    expect(() => resolveRedisMode('memory://?maxmemory=lots')).toThrow('cannot parse maxmemory');
  });
});

describe('config/redis.ts picks the client by env', () => {
  const saved = { ...process.env };
  const warn = jest.fn();
  beforeEach(() => {
    jest.resetModules();
    warn.mockReset();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:1/db?sslmode=disable';
    process.env.JWT_SECRET = 'j'.repeat(64);
    process.env.JWT_REFRESH_SECRET = 'r'.repeat(64);
    delete process.env.DIGBY_LITE;
    jest.doMock('../utils/logger', () => ({ __esModule: true, default: { warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
  });
  afterEach(() => {
    process.env = { ...saved };
    jest.dontMock('../utils/logger');
  });

  it('REDIS_URL=memory:// → the in-process store, which connects and serves the spawn-claim seam', async () => {
    process.env.REDIS_URL = 'memory://';
    process.env.DIGBY_LITE = '1';
    const mod = await import('./redis');
    const { isMemoryRedisClient } = await import('./redis-memory');
    expect(isMemoryRedisClient(mod.default)).toBe(true);
    await mod.connectRedis();
    expect(mod.default.isOpen).toBe(true);
    expect(await mod.default.ping()).toBe('PONG');
    expect(warn).not.toHaveBeenCalled(); // Lite: single process by construction

    // The cross-box spawn dedupe registered by config/redis.ts runs on it (SET NX EX + WATCH/MULTI reclaim).
    const { activeSpawnClaimStore } = await import('../modules/crossmodel/platform/spawn-claim-store');
    const store = activeSpawnClaimStore()!;
    expect(await store.claim('spawn:k', 'v1', 60)).toBe(true);
    expect(await store.claim('spawn:k', 'v2', 60)).toBe(false);
    expect(await store.reclaim('spawn:k', 'stale', 'v3', 60)).toBe(false);
    expect(await store.reclaim('spawn:k', 'v1', 'v3', 60)).toBe(true);
    expect(await store.read('spawn:k')).toBe('v3');
    await store.release('spawn:k');
    expect(await store.read('spawn:k')).toBeNull();
    (mod.default as any).store.close();
  });

  it('memory:// outside Lite still works but warns that it is single-process only', async () => {
    process.env.REDIS_URL = 'memory://';
    const mod = await import('./redis');
    const { isMemoryRedisClient } = await import('./redis-memory');
    expect(isMemoryRedisClient(mod.default)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('local to THIS process'));
    (mod.default as any).store.close();
  });

  it('REDIS_URL=redis://… → node-redis with that URL, untouched (the full stack)', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6399';
    process.env.DIGBY_LITE = '1'; // even inside a Lite image, an explicit Redis wins
    const mod = await import('./redis');
    const { isMemoryRedisClient } = await import('./redis-memory');
    expect(isMemoryRedisClient(mod.default)).toBe(false);
    expect(mod.default.isOpen).toBe(false); // never connected by the import
    expect((mod.default as any).options?.url).toBe('redis://127.0.0.1:6399');
    expect(typeof (mod.default as any).sendCommand).toBe('function'); // a real node-redis client
    expect(warn).not.toHaveBeenCalled();
  });
});
