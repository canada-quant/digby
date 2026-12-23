/**
 * LATE BACKGROUND TOOL RESULT WAKE
 *
 * Closes the dead-end silent stop when a handed-off background tool call
 * finishes AFTER the run that started it had ended and its late
 * `[BACKGROUND TOOL RESULT]` row lands unanswered in a plain chat.
 *
 * After a late result row is posted to a plain chat, arms ONE bounded
 * follow-up round through the existing continuation path
 * (`turn-continuation.ts` `armTurnContinuation` -> `enqueueChatMessage` ->
 * `nudgeQueueDrainSoon`), with reason `late_tool_result` and `maxRounds: 1`.
 * The follow-up reads the transcript row, delivers the user-facing outcome,
 * and corrects any earlier automatic reply that said the call was still
 * running.
 *
 * Guards:
 * - Refuses when a non-background assistant answer or user message is newer
 *   than the result row.
 * - Refuses when a continuation round is already queued.
 * - Refuses on coding chats (which keep their own transcript flow).
 * - Fail-open / bounded: never throws into the settle path.
 * - Kill switch: `LATE_BG_TOOL_RESULT_WAKE_DISABLED=1`.
 */
import { armTurnContinuation, CONTINUATION_PROMPT_PREFIX, type ArmContinuationInput, type ContinuationRun } from './turn-continuation';

export const LATE_TOOL_RESULT_WAKE_DISABLED_ENV = 'LATE_BG_TOOL_RESULT_WAKE_DISABLED';

export function lateToolResultWakeDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env[LATE_TOOL_RESULT_WAKE_DISABLED_ENV] ?? '').trim() === '1';
}

export interface LateResultMessageRow {
  id: string;
  role: string;
  content?: string | null;
  metadata?: unknown;
  createdAt?: Date | string | null;
}

export interface LateResultWakeInput {
  chatId: string;
  correlationId: string;
  tool: string;
}

export interface LateResultWakeDeps {
  /** Plain-chat metadata for the enqueue; null when the chat row is gone. */
  loadChat: (chatId: string) => Promise<{ userId: string; mode?: string | null; isCoding?: boolean } | null>;
  /** The chat's newest messages, NEWEST FIRST (>= 6 rows; 12+ preferred). */
  loadRecentMessages: (chatId: string) => Promise<LateResultMessageRow[]>;
  /** Contents of the chat's pending (queued) messages, for pending-continuation dedupe. */
  loadPendingContents: (chatId: string) => Promise<string[]>;
  arm: (input: ArmContinuationInput) => Promise<ContinuationRun | null>;
  nudge: (chatId: string, userId: string) => void;
  now?: () => Date;
}

export type LateResultWakeDecisionReason =
  | 'ok'
  | 'disabled'
  | 'no_chat'
  | 'coding_chat'
  | 'pending_continuation'
  | 'no_result_row'
  | 'already_answered'
  | 'user_spoke';

export interface LateResultWakeDecision {
  ok: boolean;
  reason: LateResultWakeDecisionReason;
  resultRow?: LateResultMessageRow;
  askText?: string;
  previousAnswer?: string;
}

const metaOf = (row: LateResultMessageRow): Record<string, unknown> => {
  const m = row?.metadata;
  return m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
};
const isBackgroundToolResultRow = (row: LateResultMessageRow): boolean =>
  row.role === 'assistant' && metaOf(row).kind === 'background_tool_result';
const rowCarriesCorrelation = (row: LateResultMessageRow, correlationId: string): boolean => {
  const m = metaOf(row);
  if (m.correlationId === correlationId) return true;
  if (Array.isArray(m.correlationIds) && m.correlationIds.includes(correlationId)) return true;
  if (Array.isArray(m.runningIds) && m.runningIds.includes(correlationId)) return true;
  return false;
};
const oneLine = (s: unknown, max: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Pure decision: is the late result row the chat's newest unanswered assistant
 * output, and is nothing already going to answer it? Rows are NEWEST FIRST.
 */
export function decideLateResultWake(input: {
  correlationId: string;
  rows: LateResultMessageRow[];
  pendingContents: string[];
  isCoding?: boolean;
}): LateResultWakeDecision {
  if (input.isCoding) return { ok: false, reason: 'coding_chat' };
  if (input.pendingContents.some((c) => String(c ?? '').startsWith(CONTINUATION_PROMPT_PREFIX))) {
    return { ok: false, reason: 'pending_continuation' };
  }
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const resultRow = rows.find((r) => isBackgroundToolResultRow(r) && rowCarriesCorrelation(r, input.correlationId));
  if (!resultRow) return { ok: false, reason: 'no_result_row' };
  // Walk from newest row down to the result row: any non-background row above
  // it is newer than the result — a real answer or a user message.
  for (const row of rows) {
    if (row === resultRow) break;
    if (isBackgroundToolResultRow(row)) continue;
    if (row.role === 'assistant') return { ok: false, reason: 'already_answered' };
    if (row.role === 'user') return { ok: false, reason: 'user_spoke' };
  }
  const askRow = rows.find((r) => r.role === 'user');
  const askText = oneLine(askRow?.content, 600) || 'the background task';
  const promiseRow = rows.find((r) => r !== resultRow && isBackgroundToolResultRow(r));
  const previousAnswer = oneLine(promiseRow?.content || resultRow.content, 500);
  return { ok: true, reason: 'ok', resultRow, askText, previousAnswer };
}

export interface LateResultWakeResult {
  armed: boolean;
  reason: LateResultWakeDecisionReason | 'arm_refused' | 'error';
  round?: ContinuationRun;
}

/**
 * Arm ONE bounded synthesis round for a late background tool result. Never
 * throws; the caller (`coding/agent.ts` `onLateResult`) fire-and-forgets it
 * after a successful late post.
 */
export async function armLateToolResultWake(
  input: LateResultWakeInput,
  deps: LateResultWakeDeps,
  env: Record<string, string | undefined> = process.env,
): Promise<LateResultWakeResult> {
  try {
    if (lateToolResultWakeDisabled(env)) return { armed: false, reason: 'disabled' };
    const chat = await deps.loadChat(input.chatId);
    if (!chat) return { armed: false, reason: 'no_chat' };
    if (chat.isCoding) return { armed: false, reason: 'coding_chat' };
    const [rows, pendingContents] = await Promise.all([
      deps.loadRecentMessages(input.chatId),
      deps.loadPendingContents(input.chatId),
    ]);
    const decision = decideLateResultWake({ correlationId: input.correlationId, rows, pendingContents, isCoding: chat.isCoding });
    if (!decision.ok || !decision.resultRow) return { armed: false, reason: decision.reason };
    const extraNote =
      `A background ${input.tool} call (${input.correlationId}) finished AFTER the run that started it had ended, and its ` +
      `result row is now the newest entry in this chat — the user was told the result would be posted here. Read the ` +
      `transcript entry for ${input.correlationId} (get_chat_messages) and reply NOW with the user-facing answer it ` +
      `enables: LEAD with the outcome. If an earlier automatic reply said the call was still running or had not posted ` +
      `its result yet, correct that plainly — the result is in hand now. Do not re-run the call unless its result says it failed.`;
    const round = await deps.arm({
      chatId: input.chatId,
      userId: chat.userId,
      mode: chat.mode || 'auto',
      reason: 'late_tool_result',
      askText: decision.askText ?? 'the background task',
      previousAnswer: decision.previousAnswer ?? '',
      ofMessageId: decision.resultRow.id,
      askMessageId: rows.find((r) => r.role === 'user')?.id,
      maxRounds: 1,
      extraNote,
    });
    if (!round) return { armed: false, reason: 'arm_refused' };
    deps.nudge(input.chatId, chat.userId);
    return { armed: true, reason: 'ok', round };
  } catch {
    return { armed: false, reason: 'error' };
  }
}

/**
 * Runtime wiring: load the chat/rows/queue from Postgres, arm through the
 * existing continuation enqueue path and nudge the queue drain. Never throws.
 */
export async function notifyLateBackgroundToolResult(input: LateResultWakeInput): Promise<LateResultWakeResult> {
  try {
    if (lateToolResultWakeDisabled()) return { armed: false, reason: 'disabled' };
    const [prismaMod, queueMod, svcMod] = await Promise.all([
      import('../../../config/database'),
      import('./message-queue.service'),
      import('./chat-agent.service'),
    ]);
    const prisma = prismaMod.default as any;
    const deps: LateResultWakeDeps = {
      loadChat: async (chatId) => {
        const [chat, coding] = await Promise.all([
          prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { id: true, userId: true, mode: true } }).catch(() => null),
          prisma.chatCodingState.findUnique({ where: { id: chatId }, select: { id: true } }).catch(() => null),
        ]);
        if (!chat?.userId) return null;
        return { userId: chat.userId, mode: chat.mode ?? null, isCoding: !!coding };
      },
      loadRecentMessages: (chatId) =>
        prisma.crossModelMessage
          .findMany({ where: { chatId }, orderBy: { createdAt: 'desc' }, take: 12, select: { id: true, role: true, content: true, metadata: true, createdAt: true } })
          .catch(() => []),
      loadPendingContents: async (chatId) => {
        const rows = await prisma.pendingChatMessage.findMany({ where: { chatId }, select: { content: true } }).catch(() => []);
        return (rows as Array<{ content?: string | null }>).map((r) => String(r.content ?? ''));
      },
      arm: (inp) => armTurnContinuation(inp, { enqueue: async (a) => queueMod.enqueueChatMessage(a) }),
      nudge: (chatId, userId) => svcMod.nudgeQueueDrainSoon(chatId, userId, [1_500, 8_000]),
    };
    return await armLateToolResultWake(input, deps);
  } catch {
    return { armed: false, reason: 'error' };
  }
}
