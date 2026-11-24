/**
 * Single-flight token refresh in the web axios interceptor (lib/api-client.ts).
 *
 * The interceptor used to refresh per request: a burst of concurrent 401s
 * (several pollers firing in the same tick when the 15-minute access token
 * expires) each POSTed /api/auth/refresh on its own. The server ROTATES the
 * refresh token on every refresh, so the losers of that race presented an
 * already-consumed token → 401 → markSessionDead() + localStorage.removeItem,
 * which could land AFTER the winner's setItem and latch a live session dead
 * until reload. packages/api/src/client.ts already guards its refresh with a
 * shared promise; the web client now does the same.
 *
 * Pins:
 *   • a concurrent 401 burst costs exactly ONE POST /api/auth/refresh
 *   • every waiter retries with the winner's token; no loser exists, so the
 *     session is never latched dead by a consumed-token 401
 *   • the shared promise closes after settle — a later 401 refreshes again
 *   • a genuinely refused refresh still rejects every waiter and latches;
 *     a network failure rejects every waiter without latching
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

type RejectedHandler = (error: unknown) => Promise<unknown>;

const h = vi.hoisted(() => ({
  postMock: vi.fn(),
  instanceMock: vi.fn(() => Promise.resolve({ data: {}, config: { headers: {} } })),
  rejected: null as RejectedHandler | null,
}));

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => Object.assign(
      // the instance itself is callable (the refresh-success path re-issues
      // the original request through it)
      h.instanceMock,
      {
        interceptors: {
          request: { use: vi.fn() },
          response: {
            use: vi.fn((_fulfilled: unknown, rejected: RejectedHandler) => { h.rejected = rejected; }),
          },
        },
        get: vi.fn(() => Promise.resolve({ data: {}, config: { headers: {} } })),
      },
    )),
    post: (...args: unknown[]) => h.postMock(...args),
  },
}));
vi.mock('./visitor-analytics', () => ({ VISITOR_HEADER: 'x-dg-visitor', visitorIdForHeader: () => null }));

import { __resetSessionLatchForTest, isSessionDead } from './session-latch';
import './api-client'; // registers the interceptors on the stub instance

const storage = {
  getItem: vi.fn((_key: string): string | null => 'stale-access-token'),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};

function unauthorized(id: string): { config: Record<string, unknown>; response: { status: number } } {
  return { config: { url: `/crossmodel/poller/${id}`, headers: {} }, response: { status: 401 } };
}

/** A refresh that stays in flight for `ms` — the window in which a 401 burst piles up. */
function slowRefresh(ms: number, impl: () => Promise<unknown>): void {
  h.postMock.mockImplementation(() => new Promise((resolve, reject) => {
    setTimeout(() => impl().then(resolve, reject), ms);
  }));
}

describe('api-client single-flight refresh', () => {
  beforeEach(() => {
    __resetSessionLatchForTest();
    h.postMock.mockReset();
    h.instanceMock.mockClear();
    h.instanceMock.mockImplementation(() => Promise.resolve({ data: {}, config: { headers: {} } }));
    storage.getItem.mockReset().mockReturnValue('stale-access-token');
    storage.setItem.mockReset();
    storage.removeItem.mockReset();
    vi.stubGlobal('localStorage', storage);
  });

  it('a concurrent 401 burst costs exactly ONE refresh POST and every waiter retries with the winner\'s token', async () => {
    expect(h.rejected).toBeTypeOf('function');
    slowRefresh(25, () => Promise.resolve({ data: { data: { accessToken: 'fresh-token' } } }));

    // Three pollers 401 in the same tick while the refresh is in flight.
    const settled = await Promise.all([
      h.rejected!(unauthorized('a')),
      h.rejected!(unauthorized('b')),
      h.rejected!(unauthorized('c')),
    ]);

    expect(h.postMock).toHaveBeenCalledTimes(1);
    expect(h.postMock).toHaveBeenCalledWith('/api/auth/refresh', {}, expect.objectContaining({ withCredentials: true }));
    // Every original request is re-issued through the instance with the fresh token.
    expect(h.instanceMock).toHaveBeenCalledTimes(3);
    for (const call of h.instanceMock.mock.calls as unknown[][]) {
      expect((call[0] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer fresh-token');
    }
    // The token is stored ONCE (by the single flight) — and no loser exists
    // to removeItem after the winner's setItem.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(storage.setItem).toHaveBeenCalledWith('accessToken', 'fresh-token');
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(isSessionDead()).toBe(false);
    expect(settled).toHaveLength(3);
  });

  it('a refused refresh rejects every waiter (one POST) and latches the session dead', async () => {
    slowRefresh(25, () => Promise.reject({ response: { status: 401 } }));

    const results = await Promise.allSettled([
      h.rejected!(unauthorized('a')),
      h.rejected!(unauthorized('b')),
    ]);

    expect(h.postMock).toHaveBeenCalledTimes(1);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(storage.removeItem).toHaveBeenCalledWith('accessToken');
    expect(isSessionDead()).toBe(true);
  });

  it('the single-flight window closes after settle — a LATER 401 fires a fresh refresh', async () => {
    h.postMock.mockResolvedValueOnce({ data: { data: { accessToken: 'token-one' } } });
    await h.rejected!(unauthorized('first'));
    expect(h.postMock).toHaveBeenCalledTimes(1);

    h.postMock.mockResolvedValueOnce({ data: { data: { accessToken: 'token-two' } } });
    await h.rejected!(unauthorized('second'));
    expect(h.postMock).toHaveBeenCalledTimes(2);
    expect(storage.setItem).toHaveBeenLastCalledWith('accessToken', 'token-two');
    expect(isSessionDead()).toBe(false);
  });

  it('a network failure during the shared refresh rejects every waiter WITHOUT latching the session dead', async () => {
    // A network blip during refresh is not definitive: the dead latch must
    // stay clear so pollers keep trying; only a 401/403 refusal latches. Every
    // waiter now runs the same catch path, so this must still hold.
    slowRefresh(25, () => Promise.reject({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }));

    const results = await Promise.allSettled([
      h.rejected!(unauthorized('a')),
      h.rejected!(unauthorized('b')),
    ]);

    expect(h.postMock).toHaveBeenCalledTimes(1);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(storage.removeItem).toHaveBeenCalledWith('accessToken');
    expect(isSessionDead()).toBe(false);
  });
});
