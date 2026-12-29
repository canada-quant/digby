/**
 * Step card store (ticket 9f94d009) — lib/step-card-store.ts, driven against a
 * localStorage shim in the node environment (the module guards for a missing
 * window the same way lib/draft-store.ts does). Account scoping is asserted the
 * behavioural way: a second account cannot read the first account's card.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetDraftsForTests, setDraftOwner } from './draft-store';
import {
  STEP_CARD_KEY_PREFIX,
  clearStepCard,
  dismissStepCard,
  isStepCardDismissed,
  latestStepCardChat,
  readStepCard,
  setStepDone,
  subscribeStepCards,
  writeStepCard,
} from './step-card-store';

const card = (over: Record<string, unknown> = {}) => ({
  title: 'Connect Slack', messageId: '11111111-1111-4111-8111-111111111111', createdAt: 1000,
  steps: [{ text: 'Open settings', done: false }, { text: 'Paste token', done: false }], ...over,
});

let memory: Map<string, string>;
const listeners: ((e: { key: string | null }) => void)[] = [];

beforeEach(() => {
  __resetDraftsForTests();
  memory = new Map();
  listeners.length = 0;
  vi.stubGlobal('window', {
    localStorage: {
      get length() { return memory.size; },
      key: (i: number) => [...memory.keys()][i] ?? null,
      getItem: (k: string) => memory.get(k) ?? null,
      setItem: (k: string, v: string) => { memory.set(k, String(v)); },
      removeItem: (k: string) => { memory.delete(k); },
    },
    addEventListener: (_: string, fn: (e: { key: string | null }) => void) => { listeners.push(fn); },
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('step-card-store', () => {
  it('writes, reads, replaces (one card per chat) and clears', () => {
    expect(readStepCard('c1')).toBeNull();
    writeStepCard('c1', card());
    expect(readStepCard('c1')?.title).toBe('Connect Slack');
    writeStepCard('c1', card({ title: 'Newer', createdAt: 2000 }));
    expect(readStepCard('c1')?.title).toBe('Newer');
    clearStepCard('c1');
    expect(readStepCard('c1')).toBeNull();
  });

  it('stores under an owner-scoped key and hides a card from another account', () => {
    setDraftOwner('user-a');
    writeStepCard('c1', card());
    expect([...memory.keys()]).toEqual([`${STEP_CARD_KEY_PREFIX}u:user-a:c1`]);
    setDraftOwner('user-b');
    expect(readStepCard('c1')).toBeNull();
    expect(latestStepCardChat()).toBeNull();
  });

  it('setStepDone ticks one step and returns the updated card', () => {
    writeStepCard('c1', card());
    const next = setStepDone('c1', 0, true)!;
    expect(next.steps[0].done).toBe(true);
    expect(next.steps[1].done).toBe(false);
    expect(readStepCard('c1')?.steps[0].done).toBe(true);
    expect(setStepDone('c1', 9, true)).toBeNull();
    expect(setStepDone('nope', 0, true)).toBeNull();
  });

  it('latestStepCardChat is the most recent card that still has an unticked step', () => {
    writeStepCard('old', card({ createdAt: 1 }));
    writeStepCard('new', card({ createdAt: 2 }));
    expect(latestStepCardChat()?.chatId).toBe('new');
    setStepDone('new', 0, true);
    setStepDone('new', 1, true);
    expect(latestStepCardChat()?.chatId).toBe('old');
  });

  it('notifies subscribers on write, clear and tick, and through the window storage event', () => {
    let calls = 0;
    const unsub = subscribeStepCards(() => { calls += 1; });
    writeStepCard('c1', card());
    setStepDone('c1', 0, true);
    clearStepCard('c1');
    expect(calls).toBe(3);
    listeners.forEach((fn) => fn({ key: `${STEP_CARD_KEY_PREFIX}anon:x` }));
    listeners.forEach((fn) => fn({ key: 'other' }));
    expect(calls).toBe(4);
    unsub();
    writeStepCard('c1', card());
    expect(calls).toBe(4);
  });

  it('dismiss clears the card and remembers the message so the view does not pin it back', () => {
    const c = card();
    writeStepCard('c1', c);
    dismissStepCard('c1');
    expect(readStepCard('c1')).toBeNull();
    expect(isStepCardDismissed('c1', c.messageId)).toBe(true);
    expect(isStepCardDismissed('c1', '22222222-2222-4222-8222-222222222222')).toBe(false);
  });

  it('never throws without a window or when storage fails', () => {
    vi.stubGlobal('window', { localStorage: { get length() { throw new Error('SecurityError'); }, key: () => null, getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => undefined } });
    expect(() => { writeStepCard('c1', card()); clearStepCard('c1'); readStepCard('c1'); latestStepCardChat(); setStepDone('c1', 0, true); }).not.toThrow();
    vi.stubGlobal('window', undefined);
    expect(readStepCard('c1')).toBeNull();
    expect(() => writeStepCard('c1', card())).not.toThrow();
  });
});
