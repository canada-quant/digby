/**
 * Sidebar chat-list retention across route round trips (ticket b5734922): the retained first page and the
 * fleet-hidden chat ids. Module state — this module holds the ONE instance. Split out of page.tsx (SEC-10,
 * 2026-11-20; a pure move).
 */

import { createRetainedCache, CHAT_LIST_CACHE_MAX, CHAT_LIST_CACHE_TTL_MS } from '@/lib/chat-view-cache';
import { CrossModelChat } from '@/lib/api/crossmodel';
import { clearRailSeed, patchRailSeed, writeRailSeed } from '@/lib/rail-seed';

/**
 * Sidebar chat-list retention (ticket b5734922 — owner 2026-11-04: "every
 * navigation away from chats and back causes a long wait... why are chats not
 * cached?"). /account, /files and /management are sibling routes, so a round
 * trip UNMOUNTS this page and every reload is a cold load: the rail paints
 * "Loading chats…" skeletons until `listChats` settles.
 *
 * Module scope survives that unmount (it is the only thing that does), so the
 * last list seeds the rail's first paint and `fetchChatList` re-fetches on top
 * as it always did. `railSeeded` is the ONE new gate: while it is true the
 * retained rows render and the hydration gate is not consulted, which is what
 * turns the return visit from "skeleton → list" into "list → list (fresh)".
 *
 * CORRECTNESS: the seed is replaced wholesale by the fresh list on every
 * load (`setChats(chatsArr)` in fetchChatList), so a chat deleted on another
 * device, a rename, or a framework-spawned session all reconcile on the same
 * round trip. The retained rows can delay the truth by that round trip and can
 * never overwrite it. Memory-only (see lib/chat-view-cache.ts) so a deploy
 * never serves pre-deploy rows into a post-deploy bundle.
 */
export const chatListCache = createRetainedCache<CrossModelChat[]>({
  ttlMs: CHAT_LIST_CACHE_TTL_MS,
  max: CHAT_LIST_CACHE_MAX,
});

/**
 * Keep the retained sidebar page in step with a LOCAL row change — called from
 * every path that patches `chats` in place (delete, archive, restore-Undo,
 * rename, move-to-project) and from every path that APPENDS a row (create,
 * spawn, load-more).
 *
 * WHY a patch and not a drop (review finding 1, 2026-11-04): `archiveChat` does
 * not remove a row, it sets `archivedAt`; a rename sets `title`; a move sets
 * `projectId`. Dropping those rows would be wrong (the chat still exists) and
 * doing nothing would let the PRE-change shape first-paint on the next return
 * visit — the owner's 2026-10-27 "a deleted chat still sits there" class
 * reached through the cache. `patch === null` means "this row is gone".
 *
 * A no-op when the id is not on the retained page: the retained page is only
 * ever a first paint, and a row it never held cannot go stale in it.
 */
export function patchRetainedChat(chatId: string, patch: Partial<CrossModelChat> | null): void {
  patchRailSeed(chatId, patch);
  const retained = chatListCache.read('first-page');
  if (!retained) return;
  if (patch === null) {
    const next = retained.value.filter((c) => c.id !== chatId);
    if (next.length === retained.value.length) return; // not in the retained page
    // Re-stamp at the ORIGINAL time: a delete must not extend the life of the
    // rows it leaves behind (review finding, 2026-11-04).
    if (next.length) chatListCache.write('first-page', next, retained.at);
    else chatListCache.purge('first-page');
    return;
  }
  const next = retained.value.map((c) => (c.id === chatId ? { ...c, ...patch } : c));
  chatListCache.write('first-page', next, retained.at);
}

/** Retain the CURRENT list after a local append (create / spawn / load-more).
 *  Without this the next return visit first-paints a list missing the chat the
 *  user just created — with `railReady` true there is no skeleton, and
 *  `hasMoreChats` starts false so "Load more" is not even offered until the
 *  refetch lands (review finding 1, 2026-11-04). */
export function retainApiChatRow(chat: CrossModelChat | null | undefined): void {
  if (!chat?.id) return;
  const retained = chatListCache.read('first-page');
  if (!retained) return;
  if (retained.value.some((c) => c.id === chat.id)) return; // already known
  const next = [chat, ...retained.value].slice(0, 30);
  chatListCache.write('first-page', next);
  persistRail(next);
}

export let retainedFleetHiddenChatIds: ReadonlySet<string> = new Set();
let fleetHiddenKnown = false;
let railSeedUserId: string | null = null;

export function setRailSeedUser(userId: string | null): void {
  railSeedUserId = userId;
}

export function clearRetainedAndDeviceRail(): void {
  chatListCache.clear();
  clearRailSeed();
  railSeedUserId = null;
}

export function persistRail(rows: readonly CrossModelChat[]): void {
  if (!railSeedUserId) return;
  writeRailSeed(railSeedUserId, rows, { hiddenIds: retainedFleetHiddenChatIds, filtered: fleetHiddenKnown });
}

export function rememberFleetHidden(chatIds: ReadonlySet<string>): void {
  retainedFleetHiddenChatIds = chatIds;
  fleetHiddenKnown = true;
  const retained = chatListCache.read('first-page');
  if (retained) persistRail(retained.value);
}
