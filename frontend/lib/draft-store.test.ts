/**
 * Per-conversation composer drafts — EXECUTED behaviour (audit 2026-11-10
 * frontend-chat-ux #1; account scoping added for review finding B1, 2026-11-11).
 *
 * ── WHY THIS SUITE IS BEHAVIOURAL AND NOT A SOURCE PIN ──────────────────────
 * The first cut of this file asserted that `draft-store.ts` was WIRED: it read
 * the composer sources with readFileSync and checked `toContain` on import and
 * call strings. That passed while the store shipped one user's unsent text to
 * the next on a shared browser — because "the restore call is present" and "the
 * restore cannot cross accounts" are different claims, and only the second one
 * matters. An adversarial reviewer executed the leak in three lines; green CI
 * never saw it.
 *
 * So every case below DRIVES the real module and asserts the observable
 * outcome (what a second person on the same browser can read), not the shape of
 * the source that produces it. The browser-level half — the composer actually
 * restoring text on mount and clearing it on send — is executed in
 * ChatComposerTextarea.draft.test.tsx against a real DOM.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  HOME_DRAFT_KEY,
  MAX_DRAFT_SLOTS,
  MAX_DRAFT_SLOT_CHARS,
  MAX_DRAFT_TOTAL_CHARS,
  __draftStatsForTests,
  __resetDraftsForTests,
  chatDraftKey,
  clearAllDrafts,
  clearDraft,
  draftOwnerUserId,
  readDraft,
  setDraftOwner,
  syncDraftOwnerFromAuth,
  writeDraft,
} from './draft-store';

const A = 'user-alice';
const B = 'user-bob';

beforeEach(() => { __resetDraftsForTests(); });

describe('draft-store — per-conversation store/restore', () => {
  it('restores what was written for the SAME chat', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), 'half a thought');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('half a thought');
  });

  it('keeps chats isolated: switching to B and back restores A, not B', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), 'draft A');
    writeDraft(chatDraftKey('chat-b'), 'draft B');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('draft A');
    expect(readDraft(chatDraftKey('chat-b'))).toBe('draft B');
    expect(readDraft(chatDraftKey('chat-c'))).toBe('');
  });

  it('keys the home composer separately from every chat', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'home draft');
    writeDraft(chatDraftKey('chat-a'), 'chat draft');
    expect(readDraft(HOME_DRAFT_KEY)).toBe('home draft');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('chat draft');
  });

  it('a guest session gets its own slot; a chatless fallback with no id gets none', () => {
    setDraftOwner(null);
    expect(chatDraftKey(null, 'guest-session-1')).toBe('guest:guest-session-1');
    expect(chatDraftKey('chat-a', 'guest-session-1')).toBe('chat:chat-a');
    expect(chatDraftKey(null, null)).toBeNull();
    writeDraft(chatDraftKey(null, null), 'unreachable');
    expect(readDraft(chatDraftKey(null, null))).toBe('');
  });

  it('empty / whitespace-only text clears the slot (nothing worth restoring)', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), 'text');
    writeDraft(chatDraftKey('chat-a'), '   \n\t ');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
    writeDraft(chatDraftKey('chat-a'), 'again');
    writeDraft(chatDraftKey('chat-a'), '');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
  });

  it('clearDraft drops the slot — a sent message must not come back', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), 'sent text');
    clearDraft(chatDraftKey('chat-a'));
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
  });
});

describe('draft-store — cross-account isolation (review B1)', () => {
  /**
   * The exact reviewer scenario, executed end to end: A types a private draft,
   * signs out (which at this head only removed the accessToken), B signs in on
   * the same browser and the home composer restores on mount.
   */
  it('user B cannot read the draft user A left behind after logout', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'A private draft: my salary is 123k');

    // Logout: page.tsx performLogout.
    clearAllDrafts();
    setDraftOwner(null);

    // B signs in — the bootstrap resolves bob's id.
    setDraftOwner(B);

    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
    expect(readDraft(chatDraftKey('chat-shared'))).toBe('');
  });

  it('the leak does not depend on a logout hook firing — keys are structurally namespaced', () => {
    // This case must NOT rely on setDraftOwner's clear: it pins the write to an
    // explicit previous owner (the composer-unmount path) and then reads as the
    // CURRENT owner without any transition in between. Only the key namespace
    // can make that, and it is what a future sign-out path that forgets the
    // store falls back on.
    setDraftOwner(B);
    writeDraft(HOME_DRAFT_KEY, 'A private draft', A);
    writeDraft(chatDraftKey('chat-a'), 'A chat draft', A);
    // No clear, no owner change: B is already the current owner.
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
  });

  it('clearing a pinned slot for another account does not clear the current one', () => {
    setDraftOwner(B);
    writeDraft(HOME_DRAFT_KEY, 'bob text');            // bob's own draft
    writeDraft(HOME_DRAFT_KEY, 'alice text', A);       // a pinned write for alice
    clearDraft(HOME_DRAFT_KEY, A);                     // clear alice's, as alice
    expect(readDraft(HOME_DRAFT_KEY)).toBe('bob text'); // bob's survives
  });

  it('a signed-out (anonymous) browser cannot read a signed-in account draft', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'A private draft');
    setDraftOwner(null); // session expiry, no explicit clear
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
  });

  it('two accounts never collide on the same chat id', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-1'), 'alice text');
    setDraftOwner(B);
    writeDraft(chatDraftKey('chat-1'), 'bob text');
    expect(readDraft(chatDraftKey('chat-1'))).toBe('bob text');
    setDraftOwner(A);
    // Switch back: A's own draft is gone (a transition clears), never bob's text.
    expect(readDraft(chatDraftKey('chat-1'))).toBe('');
  });

  it('a composer unmounting AFTER logout re-writes into the old namespace, not the next person\'s', () => {
    // The order that matters: logout clears + switches the owner, and only then
    // does the composer's unmount cleanup run with the text it still holds.
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'A private draft');

    clearAllDrafts();
    setDraftOwner(null);          // logout
    writeDraft(HOME_DRAFT_KEY, 'A private draft', A); // pinned unmount write

    setDraftOwner(B);             // next person signs in
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
    // ...and the stray text is not recoverable by A either (the clear stands).
    setDraftOwner(A);
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
  });
});

describe('draft-store — same-account persistence survives ordinary churn', () => {
  it('re-pointing at the SAME account keeps its drafts (route change / remount)', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'keep me');
    // /account and back: bootstrap resolves the same user again.
    syncDraftOwnerFromAuth(A, true);
    setDraftOwner(A);
    expect(readDraft(HOME_DRAFT_KEY)).toBe('keep me');
  });

  it('a bootstrap still in flight (token present, user unresolved) does not wipe drafts', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'keep me across a route change');
    // user === null while /auth/me is pending, but the token is present.
    syncDraftOwnerFromAuth(null, true);
    syncDraftOwnerFromAuth(undefined, true);
    expect(draftOwnerUserId()).toBe(A);
    expect(readDraft(HOME_DRAFT_KEY)).toBe('keep me across a route change');
  });

  it('a genuinely signed-out browser (no token, no user) does switch to anonymous', () => {
    setDraftOwner(A);
    writeDraft(HOME_DRAFT_KEY, 'A private draft');
    syncDraftOwnerFromAuth(null, false);
    expect(draftOwnerUserId()).toBeNull();
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
  });

  it('logging in from anonymous switches to the account', () => {
    setDraftOwner(null);
    writeDraft(HOME_DRAFT_KEY, 'guest-ish text');
    syncDraftOwnerFromAuth(A, true);
    expect(draftOwnerUserId()).toBe(A);
    // The anonymous text does not follow the user into their account.
    expect(readDraft(HOME_DRAFT_KEY)).toBe('');
  });
});

describe('draft-store — bounds (review M4)', () => {
  it('caps the number of retained slots, evicting the least recently written', () => {
    setDraftOwner(A);
    for (let i = 0; i < MAX_DRAFT_SLOTS + 10; i++) {
      writeDraft(chatDraftKey(`chat-${i}`), `draft ${i}`);
    }
    const stats = __draftStatsForTests();
    expect(stats.slots).toBeLessThanOrEqual(MAX_DRAFT_SLOTS);
    // The newest survives; the oldest was evicted.
    expect(readDraft(chatDraftKey(`chat-${MAX_DRAFT_SLOTS + 9}`))).toBe(`draft ${MAX_DRAFT_SLOTS + 9}`);
    expect(readDraft(chatDraftKey('chat-0'))).toBe('');
  });

  it('caps total retained characters well below the 50 MB the reviewer measured', () => {
    setDraftOwner(A);
    // 500 x 100k was the observed worst case: 50,000,000 chars.
    const big = 'x'.repeat(MAX_DRAFT_SLOT_CHARS);
    for (let i = 0; i < 500; i++) writeDraft(chatDraftKey(`chat-${i}`), big);
    const stats = __draftStatsForTests();
    expect(stats.totalChars).toBeLessThanOrEqual(MAX_DRAFT_TOTAL_CHARS);
    expect(stats.slots).toBeLessThanOrEqual(MAX_DRAFT_SLOTS);
  });

  it('the retained-character accounting stays exact across writes, clears and evictions', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), '12345');
    expect(__draftStatsForTests().totalChars).toBe(5);
    writeDraft(chatDraftKey('chat-a'), '123');          // shrink replaces, no double count
    expect(__draftStatsForTests().totalChars).toBe(3);
    writeDraft(chatDraftKey('chat-b'), '1234567');
    expect(__draftStatsForTests().totalChars).toBe(10);
    clearDraft(chatDraftKey('chat-a'));
    expect(__draftStatsForTests().totalChars).toBe(7);
    writeDraft(chatDraftKey('chat-b'), '');             // whitespace-only clears
    expect(__draftStatsForTests().totalChars).toBe(0);
    clearAllDrafts();
    expect(__draftStatsForTests()).toEqual({ slots: 0, totalChars: 0, owner: A });
  });

  it('refuses an over-max slot rather than silently truncating it', () => {
    setDraftOwner(A);
    writeDraft(chatDraftKey('chat-a'), 'ok');
    writeDraft(chatDraftKey('chat-a'), 'y'.repeat(MAX_DRAFT_SLOT_CHARS + 1));
    // Refused outright — never a shortened draft, which is the bug class this
    // PR fixes for long messages elsewhere.
    expect(readDraft(chatDraftKey('chat-a'))).toBe('');
    writeDraft(chatDraftKey('chat-a'), 'z'.repeat(MAX_DRAFT_SLOT_CHARS));
    expect(readDraft(chatDraftKey('chat-a'))).toHaveLength(MAX_DRAFT_SLOT_CHARS);
  });
});
