/**
 * Browser push throttle (AGT-1 port, 2026-11-20) — the spam rail a lane cannot
 * talk its way past: dedupe per (user, kind, chat), a per-chat hourly cap, a
 * per-user hourly cap, the test kind exempt, and a store that falls back to
 * memory when Redis errors.
 */

import {
  WEB_PUSH_DEDUPE_SEC,
  WEB_PUSH_MAX_PER_CHAT_PER_HOUR,
  WEB_PUSH_MAX_PER_USER_PER_HOUR,
  createMemoryThrottleStore,
  throttleWebPush,
  withFallback,
  type ThrottleStore,
} from './web-push-throttle';

function clockStore() {
  let t = 1_000_000;
  const store = createMemoryThrottleStore(5000, () => t);
  return { store, advance: (sec: number) => { t += sec * 1000; } };
}

describe('throttleWebPush', () => {
  it('dedupes the same user + kind + chat inside the window, then lets it through again', async () => {
    const { store, advance } = clockStore();
    const args = { userId: 'u1', kind: 'approval', chatId: 'c1' };
    expect(await throttleWebPush(store, args)).toBe('ok');
    expect(await throttleWebPush(store, args)).toBe('duplicate');
    advance(WEB_PUSH_DEDUPE_SEC.approval - 1);
    expect(await throttleWebPush(store, args)).toBe('duplicate');
    advance(2);
    expect(await throttleWebPush(store, args)).toBe('ok');
  });

  it('a different kind, chat or user is not a duplicate', async () => {
    const { store } = clockStore();
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c1' })).toBe('ok');
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'question', chatId: 'c1' })).toBe('ok');
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c2' })).toBe('ok');
    expect(await throttleWebPush(store, { userId: 'u2', kind: 'approval', chatId: 'c1' })).toBe('ok');
  });

  it('caps one chat per hour, and the whole user per hour', async () => {
    const { store, advance } = clockStore();
    const verdicts: string[] = [];
    for (let i = 0; i < WEB_PUSH_MAX_PER_CHAT_PER_HOUR + 2; i++) {
      verdicts.push(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'noisy' }));
      advance(WEB_PUSH_DEDUPE_SEC.approval + 1);
    }
    expect(verdicts.filter((v) => v === 'ok')).toHaveLength(WEB_PUSH_MAX_PER_CHAT_PER_HOUR);
    expect(verdicts.slice(-2)).toEqual(['capped_chat', 'capped_chat']);

    const { store: s2 } = clockStore();
    const user: string[] = [];
    for (let i = 0; i < WEB_PUSH_MAX_PER_USER_PER_HOUR + 3; i++) {
      user.push(await throttleWebPush(s2, { userId: 'u1', kind: 'question', chatId: `chat-${i}` }));
    }
    expect(user.filter((v) => v === 'ok')).toHaveLength(WEB_PUSH_MAX_PER_USER_PER_HOUR);
    expect(user.slice(-3)).toEqual(['capped_user', 'capped_user', 'capped_user']);
  });

  it('the hourly window resets', async () => {
    const { store, advance } = clockStore();
    for (let i = 0; i < WEB_PUSH_MAX_PER_CHAT_PER_HOUR; i++) {
      await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c' });
      advance(WEB_PUSH_DEDUPE_SEC.approval + 1);
    }
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c' })).toBe('capped_chat');
    advance(3600);
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c' })).toBe('ok');
  });

  it('the settings test kind is never throttled', async () => {
    const { store } = clockStore();
    for (let i = 0; i < 50; i++) expect(await throttleWebPush(store, { userId: 'u1', kind: 'test', chatId: null })).toBe('ok');
  });
});

describe('stores', () => {
  it('withFallback answers from memory when the primary (Redis) throws', async () => {
    const broken: ThrottleStore = {
      claim: async () => { throw new Error('redis closed'); },
      incr: async () => { throw new Error('redis closed'); },
    };
    const store = withFallback(broken, createMemoryThrottleStore());
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c' })).toBe('ok');
    expect(await throttleWebPush(store, { userId: 'u1', kind: 'approval', chatId: 'c' })).toBe('duplicate');
  });

  it('the memory store stays bounded', async () => {
    const store = createMemoryThrottleStore(10);
    for (let i = 0; i < 100; i++) await store.claim(`k${i}`, 60);
    // The newest key is held, the oldest was evicted (an evicted counter can only allow one extra push).
    expect(await store.claim('k99', 60)).toBe(false);
    expect(await store.claim('k0', 60)).toBe(true);
  });
});
