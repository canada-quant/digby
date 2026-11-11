/**
 * Per-conversation composer drafts (audit 2026-11-10, frontend-chat-ux #1).
 *
 * The composer's text deliberately lives INSIDE ChatComposerTextarea (typing
 * must not re-render the ~6,000-line page — see the comment in page.tsx). But
 * the chat view is remounted on every chat switch (`key={chatId…}` in
 * page.tsx), so that local state died on the most common flow there is: type a
 * long message, click another chat, come back. It also died on a client-side
 * route change (/account and back), which unmounts the page entirely.
 *
 * This is a module-level Map, the same pattern as lib/chat-view-cache.ts: a
 * draft is a UI convenience, not data — it should die with the tab, but it
 * must survive a component remount. The key is the CONVERSATION (chat id or
 * guest session id), never the pathname: every chat shares `/` after the
 * clean-URL rewrite, which is why the SW-update stash could not tell two chats
 * apart. A hard reload is still covered by lib/sw-update-draft.ts.
 *
 * ── ACCOUNT SCOPING (review finding B1, 2026-11-11) ────────────────────────
 * A module-level Map outlives the signed-in user, so a conversation-only key
 * leaked one person's unsent text to the next: on a shared browser, A types a
 * private draft, signs out (which only removed the accessToken), B signs in and
 * the home composer restored A's text — a draft is routinely more sensitive
 * than the messages themselves. Three layers now hold, and only the first one
 * has to be remembered by a caller:
 *
 *   1. STRUCTURAL — every slot is namespaced by the draft OWNER (the signed-in
 *      user id, or the anonymous bucket when there is none), and the owner is
 *      part of the slot ADDRESS. `readDraft('home')` as B cannot address the
 *      slot A wrote, whatever any hook did or did not fire.
 *   2. EXPLICIT — `setDraftOwner` clears the whole store when the owner
 *      actually CHANGES (logout, session expiry, account switch), and
 *      `clearAllDrafts` drops it outright, so A's text does not even linger in
 *      memory for the rest of the tab's life.
 *   3. WRITE-BOUND — a write can be pinned to the owner that was current when
 *      the composer MOUNTED (`writeDraft(key, text, owner)`). This is not
 *      pedantry: logging out unmounts the composer, and its unmount cleanup
 *      runs AFTER the store was cleared — unbounded, it would write A's text
 *      straight back into the anonymous bucket B is about to read.
 *
 * The caller must not report "signed out" while it merely does not know yet:
 * page.tsx drives this through `syncDraftOwnerFromAuth`, which leaves the
 * owner untouched when a session token is present but /auth/me has not
 * resolved — otherwise the bootstrap's transient `user === null` would wipe
 * the drafts a route change is supposed to preserve.
 *
 * ── BOUNDS (review finding M4, 2026-11-11) ─────────────────────────────────
 * The store is capped by slot count and by total retained characters, evicting
 * least-recently-written slots, so a long session scrolling through hundreds of
 * chats cannot pin tens of megabytes in the tab. A single slot larger than the
 * composer's own maximum is refused rather than silently truncated — truncating
 * would lose exactly the tail this store exists to protect.
 *
 * Pure and dependency-free so it can be unit-tested in the node environment.
 */

const drafts = new Map<string, string>();

/** The home (no chat open) composer's slot. */
export const HOME_DRAFT_KEY = 'home';

/** Owner namespace for a signed-out / not-yet-resolved browser. */
const ANON_OWNER = 'anon';

/** The signed-in user id the store currently addresses; null = anonymous. */
let currentOwnerUserId: string | null = null;

/**
 * How many slots may be retained. Drafts are a convenience, not data; this is
 * generous for real use (a person switches among a handful of chats) while
 * bounding a tab that churns through every chat in the sidebar.
 */
export const MAX_DRAFT_SLOTS = 24;

/** Total characters retained across all slots. */
export const MAX_DRAFT_TOTAL_CHARS = 1_000_000;

/**
 * Largest single slot. Mirrors page.tsx's MAX_CHAT_MESSAGE_CHARS (the composer
 * cannot produce more); kept as a local constant so this module stays a leaf.
 */
export const MAX_DRAFT_SLOT_CHARS = 100_000;

/** Characters currently retained (maintained incrementally — no scanning). */
let totalChars = 0;

/** The owner bucket a user id belongs to. */
function ownerBucket(userId: string | null): string {
  return userId ? `u:${userId}` : ANON_OWNER;
}

/**
 * The full storage address of a conversation slot for an owner. The NUL
 * separator cannot occur in a chat id or a user id, so `home` and
 * `chat:home`-shaped collisions stay impossible.
 */
function composite(key: string, ownerUserId: string | null): string {
  return `${ownerBucket(ownerUserId)}\u0000${key}`;
}

/**
 * The draft slot for a conversation: `chat:<id>`, or `guest:<sessionId>` for a
 * chatId-less guest session. null = no persistence (the signed-in
 * createChat-failure fallback, which has no stable identity).
 *
 * The ACCOUNT is applied by the store (see `setDraftOwner`), not by the caller:
 * a conversation key alone is not an address — the same chat id must never
 * resolve to the same slot for two different people.
 */
export function chatDraftKey(chatId?: string | null, guestSessionId?: string | null): string | null {
  if (chatId) return `chat:${chatId}`;
  if (guestSessionId) return `guest:${guestSessionId}`;
  return null;
}

/** The signed-in user id the store addresses (null = anonymous). */
export function draftOwnerUserId(): string | null {
  return currentOwnerUserId;
}

/** Account-transition subscribers (see onDraftOwnerChange). */
const ownerListeners = new Set<(prev: string | null, next: string | null) => void>();

/**
 * Point the store at the signed-in account.
 *
 * Call this whenever the authenticated identity is KNOWN: the resolved user id,
 * or `null` for a definitively signed-out browser. Changing the owner clears
 * every slot — that is the point: a draft must never outlive the account that
 * typed it. Calling it with the owner already in force is a no-op, so ordinary
 * remounts and re-renders preserve same-account drafts.
 */
export function setDraftOwner(userId?: string | null): void {
  const next = userId || null;
  if (next === currentOwnerUserId) return;
  // Notify FIRST, while `currentOwnerUserId` still names the outgoing account:
  // a mounted composer uses this to flush text typed under the old account into
  // the OLD namespace and blank its box. The clear below then wipes that flush,
  // so the text does not outlive the account even for the account itself.
  const prev = currentOwnerUserId;
  for (const listener of [...ownerListeners]) {
    try { listener(prev, next); } catch { /* a listener must not break the transition */ }
  }
  // A real transition (login from anonymous, logout, expiry, account switch):
  // nothing from the previous owner may survive it.
  drafts.clear();
  totalChars = 0;
  currentOwnerUserId = next;
}

/**
 * Subscribe to account transitions. A mounted composer uses this because the
 * account can change WHILE it is on screen (`/auth/me` resolving after mount,
 * a logout, an account switch) and the text it is holding belongs to whoever
 * was signed in when it was TYPED — not to whoever is signed in when the
 * cleanup finally runs.
 */
export function onDraftOwnerChange(
  listener: (prev: string | null, next: string | null) => void,
): () => void {
  ownerListeners.add(listener);
  return () => { ownerListeners.delete(listener); };
}

/**
 * Drive `setDraftOwner` from the page's auth state, distinguishing "signed
 * out" from "not resolved yet".
 *
 * - a resolved user id                      → that account
 * - no user AND no session token            → genuinely anonymous (switches)
 * - no user BUT a session token is present  → identity still in flight (the
 *   /auth/me bootstrap, or its bounded retry); leave the owner alone so a route
 *   change does not wipe the drafts it exists to preserve.
 *
 * The token is passed in rather than read here so this stays pure and so the
 * decision is testable without a DOM.
 */
export function syncDraftOwnerFromAuth(
  userId: string | null | undefined,
  hasSessionToken: boolean,
): void {
  if (userId) { setDraftOwner(userId); return; }
  if (!hasSessionToken) setDraftOwner(null);
}

/**
 * The stored draft for a slot ('' when none). Reads the CURRENT owner's
 * namespace only.
 */
export function readDraft(key: string | null | undefined): string {
  if (!key) return '';
  return drafts.get(composite(key, currentOwnerUserId)) ?? '';
}

/** Drop one slot, keeping the retained-character total honest. */
function dropSlot(storageKey: string): void {
  const prev = drafts.get(storageKey);
  if (prev === undefined) return;
  drafts.delete(storageKey);
  totalChars -= prev.length;
}

/** Evict least-recently-written slots until the bounds hold, sparing `keep`. */
function evictOverflow(keep: string): void {
  while ((drafts.size > MAX_DRAFT_SLOTS || totalChars > MAX_DRAFT_TOTAL_CHARS) && drafts.size > 1) {
    let oldest: string | null = null;
    for (const k of drafts.keys()) {
      if (k !== keep) { oldest = k; break; }
    }
    if (oldest === null) return;
    dropSlot(oldest);
  }
}

/**
 * Store a draft. Empty/whitespace-only text CLEARS the slot (nothing to
 * restore).
 *
 * `ownerUserId` pins the write to a specific account — pass the owner captured
 * when the composer mounted. Omit it for the ordinary "write as whoever is
 * signed in now" case.
 */
export function writeDraft(
  key: string | null | undefined,
  text: string,
  ownerUserId?: string | null,
): void {
  if (!key) return;
  const owner = ownerUserId === undefined ? currentOwnerUserId : (ownerUserId || null);
  const storageKey = composite(key, owner);
  if (!text.trim()) { dropSlot(storageKey); return; }
  // Refuse rather than truncate: a silently shortened draft is the bug class
  // this PR fixes elsewhere. Unreachable from the composer (its own max is
  // this bound); it only stops a malformed caller from pinning the tab.
  if (text.length > MAX_DRAFT_SLOT_CHARS) { dropSlot(storageKey); return; }
  // Re-insert so Map order tracks recency (the eviction order).
  dropSlot(storageKey);
  drafts.set(storageKey, text);
  totalChars += text.length;
  evictOverflow(storageKey);
}

/** Drop a slot — the message was actually sent, so there is nothing to restore. */
export function clearDraft(key: string | null | undefined, ownerUserId?: string | null): void {
  if (!key) return;
  const owner = ownerUserId === undefined ? currentOwnerUserId : (ownerUserId || null);
  dropSlot(composite(key, owner));
}

/**
 * Drop EVERY slot for every owner. Called on logout and on a definitive
 * session failure (page.tsx) so the text is gone even from this tab's memory.
 */
export function clearAllDrafts(): void {
  drafts.clear();
  totalChars = 0;
}

/**
 * Test hook: the store and the owner are module state, so suites must reset
 * both between cases — a leaked owner would make the next case read another
 * account's slots.
 */
export function __resetDraftsForTests(): void {
  drafts.clear();
  totalChars = 0;
  currentOwnerUserId = null;
}

/** Test hook: observed retention, so the bounds are asserted on real state. */
export function __draftStatsForTests(): { slots: number; totalChars: number; owner: string | null } {
  return { slots: drafts.size, totalChars, owner: currentOwnerUserId };
}
