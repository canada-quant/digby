/**
 * Mount-time run re-attach decisions (ticket d63ac05c, defect 2: "when i
 * leave a chat and come back mid response i dont see the current progress").
 *
 * The chat screen's mount effect used to hydrate the transcript and stop:
 * the `running` field the GET already returns was never read, and the only
 * re-attach (the AppState foreground handler) is gated on a ref that is
 * FALSE on every fresh mount (it is only set by `send`). Navigating away
 * mid-run (unmount disposes the stream; the run keeps executing
 * server-side) and coming back therefore rendered the transcript with NO
 * live row and NO progress until the run finished. These pure helpers
 * mirror the WEB's 5060c3d2 decision (CodeSessionView session-load effect)
 * so the mount attaches from SERVER truth:
 *
 *   - decideMountAttach: strict `running === true` attaches. `undefined`
 *     (older backend / deploy skew) does NOT — pre-existing behaviour is
 *     preserved exactly, the same rule the web pinned in 5060c3d2.
 *   - prepareMountAttach: the state the component must apply BEFORE the
 *     attach promise resolves — the live-row key FIRST, or the first
 *     replayed chunk arrives while the live key is null and the chunk
 *     handler silently drops it.
 *   - shouldResyncOnComplete: an ATTACH-terminal `complete` must re-sync
 *     the transcript from REST — the replay that filled the live row can
 *     be TRUNCATED (the cross-instance mirror caps coalesced events), so
 *     the persisted row is the authority, exactly like the web's
 *     attach-complete → reloadSession. A send-terminal complete with a
 *     messageId keeps today's behaviour (no resync).
 */

export type MountAttachDecision = 'attach' | 'skip';

/**
 * Attach on mount iff the server says a run is live. STRICT `=== true`:
 * `undefined` (older backend / deploy skew — the field was added with the
 * web 5060c3d2 fix) and `false` both keep today's no-attach behaviour.
 * `running` is the same cross-process busy truth the sidebar trusts
 * (in-process registry ∪ Redis liverun key ∪ durable agent_runs).
 */
export function decideMountAttach(chat: { running?: boolean }): MountAttachDecision {
  return chat.running === true ? 'attach' : 'skip';
}

export interface MountAttachPrep {
  /** Unique live-row key (same `live-<ts>` shape the send path uses). */
  liveKey: string;
  /** A live run is expected — lets the AppState foreground re-attach tail it too. */
  chatRunActive: true;
  /** Marks the live turn as an ATTACH (not a send) for the complete handler. */
  attachMode: true;
}

/**
 * The state to apply SYNCHRONOUSLY, BEFORE awaiting the attach stream:
 * the SSE replay starts delivering `chunk` frames the moment the stream
 * opens, and the chunk handler drops every event while the live key is
 * null — seeding after the attach would lose the first replayed deltas.
 */
export function prepareMountAttach(now: number = Date.now()): MountAttachPrep {
  return { liveKey: `live-${now}`, chatRunActive: true, attachMode: true };
}

/**
 * After a terminal `complete`, re-sync the transcript from REST iff this
 * turn was an ATTACH (the replay may be truncated — the persisted row is
 * the truth) OR the complete carries no messageId (the pre-existing rule,
 * kept byte-for-byte).
 */
export function shouldResyncOnComplete(opts: { wasAttach: boolean; hasMessageId: boolean }): boolean {
  return opts.wasAttach || !opts.hasMessageId;
}

export type PreSendChatCreationKind = 'existing' | 'folder' | 'direct';

/**
 * Every signed-in Home send must create a persistent `crossModelChat` row
 * BEFORE calling `/api/digby/stream/register` (matching web
 * `frontend/app/digby/page.tsx`). Sending `chatId: undefined` starts an
 * ephemeral `chatless-*` server run that never saves messages, never appears
 * in the sidebar, and can never be re-attached if iOS drops the socket.
 */
export function decidePreSendChatCreation(opts: {
  activeChatId: string | null | undefined;
  activeFolderId: string | null | undefined;
}): PreSendChatCreationKind {
  if (opts.activeChatId) return 'existing';
  if (opts.activeFolderId) return 'folder';
  return 'direct';
}

/**
 * Placeholder chat title for initial `POST /api/digby/chats` (mirrors
 * web `page.tsx` + backend `title-placeholder.ts`, replaced asynchronously by
 * the server's `chat-title` SSE event).
 */
export function buildPlaceholderChatTitle(message: string, fallback: string): string {
  const clean = (message ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

/** Bounded reconnect delays (ms) when an SSE stream drops mid-run before `complete`. */
export const STREAM_RECONNECT_DELAYS_MS: readonly number[] = [1200, 2500, 4500, 8000, 12000];

export function nextStreamReconnectDelayMs(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= STREAM_RECONNECT_DELAYS_MS.length) {
    return null;
  }
  return STREAM_RECONNECT_DELAYS_MS[attempt];
}

/**
 * Decide whether a stream that ended without `complete` should auto-recover
 * by checking server truth (`GET /chats/:id`) and re-attaching if `running`.
 */
export function shouldAttemptStreamRecovery(opts: {
  streamTerminated: boolean;
  targetChatId: string | null | undefined;
  attempt: number;
}): boolean {
  if (opts.streamTerminated) return false;
  if (!opts.targetChatId) return false;
  return nextStreamReconnectDelayMs(opts.attempt) !== null;
}

/**
 * Backend `complete` SSE events emit `totalTime` in whole seconds (whereas
 * `formatDurationMs` expects milliseconds). Convert seconds to ms while
 * tolerating callers that already pass ms.
 */
export function normalizeCompleteDurationMs(rawTotalTime: unknown): number | undefined {
  if (typeof rawTotalTime !== 'number' || !Number.isFinite(rawTotalTime) || rawTotalTime <= 0) {
    return undefined;
  }
  return rawTotalTime < 1000 ? Math.round(rawTotalTime * 1000) : Math.round(rawTotalTime);
}
