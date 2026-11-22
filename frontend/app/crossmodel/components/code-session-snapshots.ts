/**
 * CodeSessionView's module-level caches — the per-message stream-seq memory, the session view snapshots and the
 * plain transcript snapshots — and the latest-page merges that keep them honest. Module state: this module holds
 * the ONE instance (it outlives the view's key={chatId} remounts). Split out of CodeSessionView.tsx (SEC-10,
 * 2026-11-20; a pure move); CodeSessionView.tsx re-exports purgeSessionSnapshot.
 */

import { CodingProject, CodingSession, CodingMessage } from '@/lib/api/coding';
import { reconcileQueuedEchoes } from '@/lib/queued-echoes';
import { createSnapshotStore } from '@/lib/plain-transcript-snapshot';
import type { SessionUsage } from './code-session-types';

// 0c158104: per-chat SSE resume cursors. Every coding-stream frame carries a
// composite `<runId>:<seq>` SSE id; remembering the last one rendered lets a
// re-attach (refocus, reconnect) ask the server for ONLY the events past it
// (after_seq) instead of re-fetching the whole run log. MEMORY-ONLY on
// purpose: a full page reload or chat switch zeroes the live parts, and a
// cursor resume there would rebuild just the TAIL of the in-flight turn —
// those paths must keep the full replay (the transcript's only source).
const streamSeqMemory = new Map<string, string>();
// Ticket 017f090b (review F1): only persisted crossModelMessage row ids are valid
// feedback messageIds — fresh/streamed rows carry a-${Date.now()} / tmp- / m-${i}-
// placeholder ids that the feedback schema (z.string().uuid()) would 400 on.
export const CROSSMODEL_MSG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function noteStreamSeq(chatId: string, cursor: string): void {
  streamSeqMemory.set(chatId, cursor);
}
export function storedStreamSeq(chatId: string): string | undefined {
  return streamSeqMemory.get(chatId);
}
export function clearStreamSeq(chatId: string): void {
  streamSeqMemory.delete(chatId);
}

// 2026-08-31 session-open perf: module-level snapshot of the last viewed state
// per coding chat. A remount (chat switch — key={chatId} wipes ALL component
// state) renders the snapshot instantly and revalidates in the background
// instead of spinlocking on the transcript GET. MEMORY-ONLY (same lifetime
// argument as streamSeqMemory) and bounded to the last few chats.
interface SessionViewSnapshot {
  at: number;
  session: CodingSession & { project?: CodingProject };
  project: CodingProject | null;
  messages: CodingMessage[];
  paging: { hasMore: boolean; cursor: string | null };
  sessionUsage: SessionUsage | null;
}
const SESSION_SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const SESSION_SNAPSHOT_MAX = 5;
const sessionSnapshots = new Map<string, SessionViewSnapshot>();
export function readSessionSnapshot(chatId: string): SessionViewSnapshot | null {
  const snap = sessionSnapshots.get(chatId);
  if (!snap) return null;
  if (Date.now() - snap.at > SESSION_SNAPSHOT_TTL_MS) { sessionSnapshots.delete(chatId); return null; }
  return snap;
}
export function writeSessionSnapshot(chatId: string, snap: Omit<SessionViewSnapshot, 'at'>): void {
  sessionSnapshots.delete(chatId); // re-insert at the tail = most-recently-written
  sessionSnapshots.set(chatId, { ...snap, at: Date.now() });
  while (sessionSnapshots.size > SESSION_SNAPSHOT_MAX) {
    const oldest = sessionSnapshots.keys().next().value;
    if (oldest === undefined) break;
    sessionSnapshots.delete(oldest);
  }
}

/** Drop a chat's cached transcript snapshot (owner 2026-10-27 stale-delete UI
 *  report). The module-level cache survives CodeSessionView's key={chatId}
 *  remount, so without an explicit purge a deleted chat re-opens (deep link,
 *  dashboard row click) from its cached transcript — the deleted session
 *  "still sits" in the view until the first GET 404s. Called by the PAGE on
 *  delete/archive/SSE-notice, so it is exported (default-importable). */
export function purgeSessionSnapshot(chatId: string): void {
  sessionSnapshots.delete(chatId);
  // Ticket ce78ab80: the PLAIN transcript cache shares this purge — every
  // delete/archive/terminal-404 path that drops a coding snapshot must drop a
  // plain one, or a deleted plain chat re-opens from its cached transcript.
  plainTranscriptSnapshots.drop(chatId);
}

// Ticket ce78ab80 (owner report 2026-11-04: "everytime i navigate away from
// chats and then back i have to wait so long for chats to load? arent they in
// cache or anything ?"): the PLAIN half of the snapshot above. Plain chats had
// NO cache — the load effect zeroed the transcript and then waited on a
// blocking getChat(50), so every re-open was an empty screen plus a full round
// trip, while coding sessions painted instantly. Same lifetime rules as the
// coding snapshot (MEMORY-ONLY, TTL'd, bounded) and the same revalidate-behind
// discipline; the store itself is lib/plain-transcript-snapshot.ts so its TTL
// and eviction are unit-tested instead of pinned as source text.
export const plainTranscriptSnapshots = createSnapshotStore<CodingMessage>();

/** Write a plain chat's snapshot from a transcript the SERVER just confirmed.
 *  Every call site passes the rows it is committing right now — never a prior
 *  snapshot — so the cache can only ever hold content the server has served. */
export function rememberPlainTranscript(
  chatId: string,
  messages: CodingMessage[],
  paging: { hasMore: boolean; cursor: string | null },
  pendingIds: Iterable<string>,
  supervisorChat: boolean,
): void {
  plainTranscriptSnapshots.write(chatId, {
    messages,
    paging,
    pendingIds: Array.from(pendingIds),
    supervisorChat,
  });
}

/** Refresh the ROWS of an existing plain snapshot after a server-confirmed
 *  transcript change (review MAJOR-2 on ticket ce78ab80): a completed turn is
 *  appended to the live view and persisted by the server, so a re-open inside
 *  the TTL would otherwise paint the transcript WITHOUT the answer that just
 *  arrived — "my reply is missing" for a moment, the mirror of the bug the
 *  snapshot exists to fix. Paging/queue/supervisor fields are preserved (they
 *  did not change); a chat with no snapshot stays uncached (nothing to keep
 *  fresh, and the next open is an honest cold load). */
export function refreshPlainSnapshotMessages(chatId: string, messages: CodingMessage[]): void {
  const snap = plainTranscriptSnapshots.read(chatId);
  if (!snap) return;
  rememberPlainTranscript(chatId, messages, snap.paging, snap.pendingIds, snap.supervisorChat);
}

// Local-only echo rows (optimistic sends/steers, the just-completed assistant
// append) carry client-minted ids — never server row ids. A transcript refetch
// now MERGES the newest page into the loaded history (older prepended pages
// must survive) instead of replacing it, so these are stripped before merging:
// the persisted row arrives in the page and an un-stripped echo would linger
// as a duplicate forever.
const LOCAL_ECHO_ID_RE = /^(tmp-|steer-|a-\d+$|m-\d+-)/;

/** Union the freshest server page into the loaded transcript by row id (page
 *  wins — the in-flight assistant row's parts/content refresh), dropping
 *  local-only echoes, chronological by (createdAt, id). */
/**
 * Coding transcript rows arrive with their server `metadata` (2026-09-15 —
 * provenance stamps on machine-run finals, harness status cards). The plain
 * path maps CrossModelMessage.metadata → plainMeta in mapPlainMessages; this
 * is the coding-side twin so classifySystemRow / classifyAssistantCard /
 * groupMachineRows read ONE field on both surfaces. A row that already has
 * plainMeta (local echoes, plain rows) is left alone.
 */
export function bridgeCodingMeta(rows: CodingMessage[]): CodingMessage[] {
  return rows.map((m) => (!m.plainMeta && m.metadata && typeof m.metadata === 'object' ? { ...m, plainMeta: m.metadata } : m));
}

// Owner report 2026-09-16 ("I don't visually see my queued messages in coding
// sessions like I used to"): the merge used to drop EVERY local echo, so a
// mid-run re-attach (tab switch, network blip, deploy flip) erased the queued
// bubble while the server's eager steer row landed ABOVE the live block.
// reconcileQueuedEchoes re-keys a pending echo to its server twin instead
// (lib/queued-echoes.ts) — the caller re-keys pendingSteerIds via idMap.
export function mergeLatestTranscriptPage(prev: CodingMessage[], page: CodingMessage[], pendingIds: ReadonlySet<string>): { messages: CodingMessage[]; idMap: Map<string, string> } {
  return reconcileQueuedEchoes(prev, page, pendingIds, { isLocalEcho: (id) => LOCAL_ECHO_ID_RE.test(id) });
}
// Plain twin of the merge above (owner report 2026-09-18, "when I send a
// message and it queues it disappears but shows the toast, then later on
// reappears"): a plain busy-queue message lives in the server's
// pending_chat_messages until the drain RUNS it — it is NOT in the chat's
// message list — so reloadPlain's wholesale replace dropped the `tmp-*` echo
// on every transcript reload while the run was live (window focus resync,
// re-attach, stop) and the bubble came back only when the drained turn's
// user row landed. The merge keeps a pending echo without a twin; the twin
// may be arbitrarily NEWER (persisted at drain time), never older.
export function mergeLatestPlainPage(prev: CodingMessage[], page: CodingMessage[], pendingIds: ReadonlySet<string>): { messages: CodingMessage[]; idMap: Map<string, string> } {
  return reconcileQueuedEchoes(prev, page, pendingIds, {
    isLocalEcho: (id) => LOCAL_ECHO_ID_RE.test(id),
    windowBeforeMs: 60_000,
    windowAfterMs: Number.POSITIVE_INFINITY,
    // Ticket c0b2b0c8: `pending-<rowId>` rows come from the GET's
    // pendingMessages (the server-side queue). The fresh page is the source
    // of truth for which queue entries still exist — a prev pending row the
    // page no longer lists has been drained into a persisted row, and
    // keeping it would duplicate that row. (Coding path never passes this:
    // its steers are persisted eagerly, not queued.)
    dropPrevAbsent: (id) => id.startsWith('pending-'),
  });
}
