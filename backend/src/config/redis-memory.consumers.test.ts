/**
 * Real Redis consumers running on the in-process store (Digby Lite, SEC-5):
 * the per-account login lockout and the shared express-rate-limit store. Both
 * FAIL OPEN on a Redis error, so a store that answered wrongly (or threw)
 * would look like "no lockout / per-process window" — these tests prove the
 * memory store gives them the real behaviour. The Lite smoke test repeats the
 * lockout check end to end against the built image.
 */
import { createMemoryRedisClient } from './redis-memory';

const mockClient = createMemoryRedisClient();
jest.mock('./redis', () => ({ __esModule: true, default: mockClient }));
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// error-handler (AppError) reads config/env, which exits without a full env.
jest.mock('./env', () => ({ __esModule: true, env: {} }));

import logger from '../utils/logger';
import { assertNotLockedOut, clearLoginFailures, lockoutKeys, LOGIN_FAIL_MAX, LOGIN_FAIL_WINDOW_SEC, recordLoginFailure } from '../modules/auth/login-lockout';
import { RedisRateLimitStore } from '../middleware/redis-rate-limit-store';

const T0 = new Date('2026-11-20T12:00:00Z').getTime();

beforeAll(async () => { await mockClient.connect(); });
afterAll(() => mockClient.store.close());
beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  (logger.warn as jest.Mock).mockClear();
});
afterEach(() => jest.useRealTimers());

describe('login lockout on the memory store', () => {
  it('counts failures in one window, cools down from the 4th, locks at 10, clears on success', async () => {
    const keys = lockoutKeys('admin@example.test');
    for (let i = 1; i <= 3; i++) {
      await assertNotLockedOut(keys);
      await recordLoginFailure(keys);
    }
    await assertNotLockedOut(keys); // 3 failures: no cooldown yet
    await recordLoginFailure(keys); // 4th → 2^0 = 1 s cooldown
    await expect(assertNotLockedOut(keys)).rejects.toMatchObject({ statusCode: 429 });
    await expect(assertNotLockedOut(keys)).rejects.toThrow(/Try again in 1 seconds/);
    jest.advanceTimersByTime(1_001);
    await assertNotLockedOut(keys);
    expect(await mockClient.ttl(keys.failKey)).toBe(LOGIN_FAIL_WINDOW_SEC - 1); // the window was never extended

    for (let i = 5; i <= LOGIN_FAIL_MAX; i++) {
      await recordLoginFailure(keys);
      jest.advanceTimersByTime(61_000); // past every cooldown
    }
    await expect(assertNotLockedOut(keys)).rejects.toThrow(/Too many failed login attempts for this account/);

    await clearLoginFailures(keys);
    await assertNotLockedOut(keys);
    expect(logger.warn).not.toHaveBeenCalled(); // never fell back to fail-open
  });

  it('the window expires on its own after 15 minutes', async () => {
    const keys = lockoutKeys('window@example.test');
    for (let i = 0; i < LOGIN_FAIL_MAX; i++) await recordLoginFailure(keys);
    jest.advanceTimersByTime(61_000);
    await expect(assertNotLockedOut(keys)).rejects.toMatchObject({ statusCode: 429 });
    jest.advanceTimersByTime(LOGIN_FAIL_WINDOW_SEC * 1000);
    await assertNotLockedOut(keys);
  });
});

describe('RedisRateLimitStore on the memory store', () => {
  const make = (windowMs: number) => {
    const s = new RedisRateLimitStore(`rl:t${Math.random()}:`);
    s.init({ windowMs } as any);
    return s;
  };

  it('accumulates hits in one window and starts a fresh one after it', async () => {
    const store = make(60_000);
    const a = await store.increment('1.2.3.4');
    expect(a.totalHits).toBe(1);
    expect(a.resetTime!.getTime()).toBe(T0 + 60_000);
    jest.advanceTimersByTime(10_000);
    const b = await store.increment('1.2.3.4');
    expect(b.totalHits).toBe(2);
    expect(b.resetTime!.getTime()).toBe(T0 + 60_000); // the window is not reset by later hits
    expect((await store.increment('5.6.7.8')).totalHits).toBe(1); // per client
    jest.advanceTimersByTime(50_001);
    expect((await store.increment('1.2.3.4')).totalHits).toBe(1);
    expect(logger.warn).not.toHaveBeenCalled(); // never degraded to the outage fallback
  });

  it('decrement and resetKey act on the shared counter', async () => {
    const store = make(60_000);
    await store.increment('k');
    await store.increment('k');
    await store.decrement('k');
    expect((await store.increment('k')).totalHits).toBe(2);
    await store.resetKey('k');
    expect((await store.increment('k')).totalHits).toBe(1);
  });
});
