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
 * Pure and dependency-free so it can be unit-tested in the node environment.
 */

const drafts = new Map<string, string>();

/** The home (no chat open) composer's slot. */
export const HOME_DRAFT_KEY = 'home';

/**
 * The draft slot for a conversation: `chat:<id>`, or `guest:<sessionId>` for a
 * chatId-less guest session. null = no persistence (the signed-in
 * createChat-failure fallback, which has no stable identity).
 */
export function chatDraftKey(chatId?: string | null, guestSessionId?: string | null): string | null {
  if (chatId) return `chat:${chatId}`;
  if (guestSessionId) return `guest:${guestSessionId}`;
  return null;
}

/** The stored draft for a slot ('' when none). */
export function readDraft(key: string | null | undefined): string {
  if (!key) return '';
  return drafts.get(key) ?? '';
}

/** Store a draft. Empty/whitespace-only text CLEARS the slot (nothing to restore). */
export function writeDraft(key: string | null | undefined, text: string): void {
  if (!key) return;
  if (text.trim()) drafts.set(key, text);
  else drafts.delete(key);
}

/** Drop a slot — the message was actually sent, so there is nothing to restore. */
export function clearDraft(key: string | null | undefined): void {
  if (key) drafts.delete(key);
}

/** Test hook: the store is module state, so suites must reset it between cases. */
export function __resetDraftsForTests(): void {
  drafts.clear();
}
