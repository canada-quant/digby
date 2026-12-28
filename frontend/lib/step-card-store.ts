/**
 * Step card (ticket 9f94d009) — per-chat store, in localStorage.
 *
 * The card has to survive leaving the chat and coming back, and a full reload
 * of the page, so it is persisted rather than kept in memory like the composer
 * drafts (lib/draft-store.ts). The ACCOUNT SCOPING is the same idea as that
 * store's: the owner bucket — `draftOwnerUserId()`, so both stores address the
 * same account — is part of every key, and the latest-card lookup scans the
 * CURRENT owner's keys only. A second person on the same browser cannot read
 * the first person's card title.
 *
 * One card per chat: a newer card replaces the older one (the steps are a
 * snapshot of the newest instruction message, and the per-step ticks travel
 * with that snapshot — a replaced card starts unticked).
 *
 * Never throws: no window (SSR, tests), a full quota or a security error that
 * disables storage all degrade to "no card".
 *
 * No React import — the subscribing hook lives in lib/use-step-card.ts.
 */

import type { StepCard } from './step-card';
import { draftOwnerUserId } from './draft-store';

export const STEP_CARD_KEY_PREFIX = 'digby:step-card:';

/** Key prefix of the dismissal markers: the messageId a dismissed card was pinned to. */
export const STEP_CARD_DISMISSED_PREFIX = 'digby:step-card-dismissed:';

/** Owner namespace for a signed-out / not-yet-resolved browser (mirrors draft-store's). */
const ANON_OWNER = 'anon';

/** Storage guard: the object, or null when there is none / it is unusable. */
function storage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The owner bucket a card is stored under (the draft store's owner, or anonymous). */
export function stepCardOwnerBucket(): string {
  const owner = draftOwnerUserId();
  return owner ? `u:${owner}` : ANON_OWNER;
}

function keyFor(chatId: string, bucket: string = stepCardOwnerBucket()): string {
  return `${STEP_CARD_KEY_PREFIX}${bucket}:${chatId}`;
}

/** All keys of the current owner's cards, newest first by createdAt (reads each card). */
function ownerCards(): { chatId: string; card: StepCard }[] {
  const store = storage();
  if (!store) return [];
  const prefix = `${STEP_CARD_KEY_PREFIX}${stepCardOwnerBucket()}:`;
  const out: { chatId: string; card: StepCard }[] = [];
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      try {
        const raw = store.getItem(key);
        if (!raw) continue;
        const card = parseCard(raw);
        if (card) out.push({ chatId: key.slice(prefix.length), card });
      } catch { /* one unreadable slot must not hide the rest */ }
    }
  } catch { /* storage disabled */ }
  return out.sort((a, b) => b.card.createdAt - a.card.createdAt);
}

function parseCard(raw: string): StepCard | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<StepCard>;
  if (typeof v.title !== 'string' || typeof v.messageId !== 'string' || typeof v.createdAt !== 'number') return null;
  if (!Array.isArray(v.steps) || v.steps.some((s) => !s || typeof s.text !== 'string' || typeof s.done !== 'boolean')) return null;
  return { title: v.title, messageId: v.messageId, createdAt: v.createdAt, steps: v.steps.map((s) => ({ text: s.text, done: s.done })) };
}

/** Same-tab subscribers; cross-tab changes arrive through the `storage` event. */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a listener must not break the others */ }
  }
}

let storageEventBound = false;

/** The card pinned to a chat, or null (none, another account's, or unreadable). */
export function readStepCard(chatId: string): StepCard | null {
  if (!chatId) return null;
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(keyFor(chatId));
    return raw ? parseCard(raw) : null;
  } catch {
    return null;
  }
}

/** Pin a card to a chat, replacing any older card for that chat. */
export function writeStepCard(chatId: string, card: StepCard): void {
  if (!chatId || !card) return;
  const store = storage();
  if (!store) return;
  try {
    store.setItem(keyFor(chatId), JSON.stringify(card));
  } catch {
    return; // quota / security: no card, never an exception
  }
  notify();
}

/** Drop the chat's card (the user dismissed it). */
export function clearStepCard(chatId: string): void {
  if (!chatId) return;
  const store = storage();
  if (!store) return;
  try {
    if (store.getItem(keyFor(chatId)) === null) return;
    store.removeItem(keyFor(chatId));
  } catch {
    return;
  }
  notify();
}

/** Has the user dismissed the card pinned to this message? (So the view does not pin it straight back.) */
export function isStepCardDismissed(chatId: string, messageId: string): boolean {
  const store = storage();
  if (!store || !chatId || !messageId) return false;
  try {
    return store.getItem(`${STEP_CARD_DISMISSED_PREFIX}${stepCardOwnerBucket()}:${chatId}`) === messageId;
  } catch {
    return false;
  }
}

/** Dismiss: clear the card and remember which message it belonged to. */
export function dismissStepCard(chatId: string): void {
  const card = readStepCard(chatId);
  const store = storage();
  if (card && store) {
    try {
      store.setItem(`${STEP_CARD_DISMISSED_PREFIX}${stepCardOwnerBucket()}:${chatId}`, card.messageId);
    } catch { /* the clear below still happens */ }
  }
  clearStepCard(chatId);
}

/** Tick or untick one step; returns the updated card, or null when there is none / the index is out of range. */
export function setStepDone(chatId: string, index: number, done: boolean): StepCard | null {
  const card = readStepCard(chatId);
  if (!card || !Number.isInteger(index) || index < 0 || index >= card.steps.length) return null;
  const steps = card.steps.map((s, i) => (i === index ? { ...s, done } : s));
  const next = { ...card, steps };
  // Written through the same path as any other write, so subscribers hear it.
  const store = storage();
  if (!store) return null;
  try {
    store.setItem(keyFor(chatId), JSON.stringify(next));
  } catch {
    return card;
  }
  notify();
  return next;
}

/** The most recent card of the current account that still has an unticked step, or null. */
export function latestStepCardChat(): { chatId: string; card: StepCard } | null {
  return ownerCards().find(({ card }) => card.steps.some((s) => !s.done)) ?? null;
}

/**
 * Be told about any card write / clear — in this tab (the store's own calls)
 * and from another tab (the window `storage` event). Returns the unsubscribe.
 */
export function subscribeStepCards(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageEventBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    storageEventBound = true;
    try {
      window.addEventListener('storage', (event: StorageEvent) => {
        if (typeof event.key === 'string' && event.key.startsWith(STEP_CARD_KEY_PREFIX)) notify();
      });
    } catch { /* no events in this environment */ }
  }
  return () => { listeners.delete(listener); };
}
