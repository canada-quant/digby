/**
 * Question-answer transcript persistence (ticket e2a8b4b2, user_repair_friction —
 * "then why did you ask").
 *
 * PROBLEM: an answered chat ask_user lived ONLY in the in-memory tool result
 * (postChatQuestion resolved the registry/m mailbox; message-as-answer resolved
 * the parked wait). No `crossModelMessage` row was ever written, so the next
 * model turn — which builds history from crossModelMessage rows (role+content
 * only, see context.service loadChatContext) — saw NEITHER the question NOR the
 * answer and re-asked it. A run killed mid-wait (crash, deploy, the 10:26:57Z
 * host reset class) never even finalized its own rows, so nothing anywhere
 * carried the exchange.
 *
 * FIX SHAPE (this module): every successful answer resolution ALSO lands a
 * durable user row in the chat's transcript:
 *   - `persistQuestionAnswerRow()` — idempotent (one row per questionId,
 *     ever: a re-click on an already-answered card is a no-op, and self-heals
 *     a pre-fix answer whose row was never written). Best-effort: never throws,
 *     never fails the answer resolve that called it.
 *   - `questionAnswerHistoryPrefix()` — the MODEL-side half. The history
 *     loader reads role+content and drops metadata, so the stored row alone
 *     would show the model a bare answer with no question. The context-build
 *     seam (context.service loadChatContext, same place the pending-confirmation
 *     rehydration note is applied) prepends this note for rows carrying the
 *     `question_answer` kind, giving the next turn the full pair. Storage stays
 *     byte-identical — the prefix is model-context only, never persisted.
 *
 * WHO CALLS IT (and who deliberately does NOT):
 *   - confirmations.controller postChatQuestion — every branch that actually
 *     resolves/records an answer (card answers are never persisted by anyone
 *     else).
 *   - crossmodel.controller streamQuery + platform.service sendChatMessage —
 *     ONLY the "user run parked on the card" early-return branch, where the
 *     inbound text is consumed as the answer and nothing else persists it. The
 *     machine-run-preempt branches queue/start the message as a NORMAL user
 *     turn, which persists its own row — writing ours too would duplicate the
 *     user's text twice in the visible transcript (the reply-clutter class the
 *     sister ticket 56c994b3 just fought).
 *   - coding-stream.controller steer path — already persists the answer as a
 *     user row (appendCodingMessage, "transcript honesty"); it stamps the
 *     metadata kind here so the history prefix applies there too.
 */

import prisma from '../../config/database';
import logger from '../../utils/logger';
import { sanitizePgJson, sanitizePgText } from '../digby/chat-agent/pg-sanitize';

/** metadata.kind marker for a persisted Q&A answer row (role 'user'). */
export const QUESTION_ANSWER_ROW_KIND = 'question_answer';

/** Cap for the question text carried in metadata (jsonb) and the history note. */
const QUESTION_CONTEXT_MAX = 400;
/** Cap for the answer text — same bound the resolve paths already enforce. */
const ANSWER_MAX = 8000;

/** Where the row was written from — audit trail in metadata. */
export type QuestionAnswerOrigin = 'chat-card' | 'stream-parked-answer' | 'platform-parked-answer';

/**
 * Persist the answered Q&A as a user-role transcript row. Idempotent per
 * questionId: a card answered twice (double-click, re-click after a refresh,
 * pre-fix answer replayed by the durable record) writes exactly one row.
 * Best-effort — a failure logs and returns null, never throws.
 * @returns the created row id, or null (existing row / skipped / failed).
 */
export async function persistQuestionAnswerRow(args: {
  chatId: string;
  userId?: string | null;
  questionId: string;
  question?: string | null;
  answer: string;
  origin: QuestionAnswerOrigin;
}): Promise<string | null> {
  const chatId = String(args.chatId ?? '');
  const questionId = String(args.questionId ?? '');
  const answer = sanitizePgText(String(args.answer ?? '').slice(0, ANSWER_MAX));
  if (!chatId || !questionId || !answer.trim()) return null;
  try {
    // Idempotency: one row per (chatId, questionId) ever. Prisma jsonb path
    // filter — same shape as the metadata filters elsewhere in this codebase
    // (single path segment per filter; two combined with AND).
    const existing = await prisma.crossModelMessage.findFirst({
      where: {
        chatId,
        role: 'user',
        AND: [
          { metadata: { path: ['kind'], equals: QUESTION_ANSWER_ROW_KIND } },
          { metadata: { path: ['questionId'], equals: questionId } },
        ],
      },
      select: { id: true },
    });
    if (existing) return null;
    const row = await prisma.crossModelMessage.create({
      data: {
        chatId,
        role: 'user',
        content: answer,
        metadata: sanitizePgJson({
          kind: QUESTION_ANSWER_ROW_KIND,
          questionId,
          question: String(args.question ?? '').slice(0, QUESTION_CONTEXT_MAX),
          origin: args.origin,
          ...(args.userId ? { userId: args.userId } : {}),
        }),
      },
      select: { id: true },
    });
    logger.info(`question-answer: persisted answer row for chat ${chatId.slice(0, 8)} question ${questionId.slice(0, 8)} (origin=${args.origin})`);
    return row.id;
  } catch (err: any) {
    logger.warn(`question-answer: transcript row persist failed (chat ${chatId.slice(0, 8)}): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * The model-context prefix for a persisted answer row: the history loader
 * reads role+content only, so rows carrying the `question_answer` kind get the
 * question text prepended AT CONTEXT BUILD (never stored). Mirrors the
 * pending-confirmation rehydration note at the same seam.
 * @returns the note line, or null when the metadata is not a question-answer row.
 */
export function questionAnswerHistoryPrefix(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const m = metadata as Record<string, unknown>;
  if (m.kind !== QUESTION_ANSWER_ROW_KIND) return null;
  const question = typeof m.question === 'string' ? m.question.trim().slice(0, QUESTION_CONTEXT_MAX) : '';
  return question
    ? `[System note — the user's message below is their answer to the question you asked in a previous turn: "${question}". Treat it as answered; do not re-ask.]`
    : `[System note — the user's message below is their answer to a question you asked in a previous turn. Treat it as answered; do not re-ask.]`;
}
