/**
 * CHAT-2 — which message actions a plain-chat transcript row offers:
 * Regenerate (the LATEST assistant reply), Edit and resend (your own messages),
 * Branch from here (any message). Pure so the rules are pinned in one place
 * (message-actions.test.ts) and CodeSessionView only wires them.
 *
 * The server is the gate (backend message-actions module: owner-only
 * regenerate / edit / branch (all owner-only), supervisor / coding / ghost refusals,
 * 409 while a turn runs) — this module only keeps the UI honest: an action the
 * server would refuse is never drawn.
 */

/** Persisted crossModelMessage row ids — a live/guest echo (`tmp-*`, `a-<ts>`, `pending-*`) has no server row. */
const PERSISTED_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPersistedMessageId(id: string | null | undefined): boolean {
  return typeof id === 'string' && PERSISTED_ID_RE.test(id);
}

/** What the MOUNTED chat allows — decided once per render by the view. */
export interface MessageActionScope {
  /** The viewer owns this plain chat (regenerate / edit are owner-only). */
  owner: boolean;
  /** The viewer may fork this chat (signed in, not a guest / kid, not a ghost chat). */
  canBranch: boolean;
  /** Supervisor chats and coding sessions run turns differently — no actions there. */
  supportedChat: boolean;
  /** A turn is streaming, a message is queued, or an action is in flight. */
  busy: boolean;
}

/** One transcript row, as the view sees it. */
export interface MessageActionRow {
  id: string;
  role: string;
  /** The newest row of the loaded transcript (regenerate targets ONLY this row). */
  isLastRow: boolean;
  /** A HUMAN message is behind this row: for a user row, it is not a machine row
   *  and was not written by a teammate; for an assistant row, the nearest
   *  preceding user row is a human message (the server re-runs THAT one). */
  human: boolean;
}

export interface MessageActionSet {
  regenerate: boolean;
  edit: boolean;
  branch: boolean;
}

const NONE: MessageActionSet = { regenerate: false, edit: false, branch: false };

/**
 * The visibility rules:
 *  - nothing on an unpersisted row, in an unsupported chat, or while busy
 *    (streaming / queued / an action in flight) — every action forks or
 *    rewrites the transcript the live turn is writing;
 *  - Regenerate: the LAST row only, an assistant reply to a human message, owner only;
 *  - Edit and resend: a human user message of the viewer's own, owner only;
 *  - Branch from here: any persisted row, whenever the viewer may branch.
 */
export function messageActionsFor(row: MessageActionRow, scope: MessageActionScope): MessageActionSet {
  if (!isPersistedMessageId(row.id) || !scope.supportedChat || scope.busy) return NONE;
  return {
    regenerate: scope.owner && row.role === 'assistant' && row.isLastRow && row.human,
    edit: scope.owner && row.role === 'user' && row.human,
    branch: scope.canBranch,
  };
}

/**
 * The transcript as it stands once a rerun of `userMessageId` starts: every row
 * AFTER the kept message dropped (the server deletes exactly those when the run
 * claims the chat), the kept message's text replaced for an edit. Rows the
 * transcript does not contain are left alone (null = the message is not loaded).
 */
export function truncateAfterMessage<T extends { id: string; content?: string }>(
  messages: readonly T[],
  userMessageId: string,
  editedContent?: string,
): T[] | null {
  const at = messages.findIndex((m) => m.id === userMessageId);
  if (at < 0) return null;
  const kept = messages.slice(0, at + 1);
  if (editedContent !== undefined) kept[at] = { ...kept[at], content: editedContent };
  return kept;
}

/** The user row a Regenerate of `assistantId` re-runs: the nearest preceding user row (null when none is loaded). */
export function precedingUserMessageId<T extends { id: string; role: string }>(messages: readonly T[], assistantId: string): string | null {
  const at = messages.findIndex((m) => m.id === assistantId);
  for (let i = at - 1; i >= 0; i--) if (messages[i].role === 'user') return messages[i].id;
  return null;
}

/** The server's refusal sentence from an axios-style error, or the fallback. */
export function messageActionError(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' && data.error.trim() ? data.error : fallback;
}
