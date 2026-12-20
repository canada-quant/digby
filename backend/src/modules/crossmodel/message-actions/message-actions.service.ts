/**
 * CHAT-2 — message actions on a chat transcript: Regenerate, Edit and resend,
 * Branch from here.
 *
 * REGENERATE / EDIT never run a turn here and never change the transcript
 * here. prepareChatRerun only DECIDES (owner, chat kind, busy, which rows) and
 * returns the rerun descriptor; the controller mints an ordinary stream token
 * with it and the client opens GET /stream — the composer's own entry point —
 * so every send policy applies. The transcript change happens inside the run
 * start, under the run claim (chat-agent/chat-rerun.ts explains why).
 *
 * BRANCH copies the transcript prefix into a NEW chat owned by the caller —
 * non-destructive (the source chat is never written). Only the message rows
 * are copied: never ownership, project membership, schedules, standing
 * instructions, the per-chat model, share links or files.
 *
 * ACCESS follows crossModelService.getChatAccess — the primitive every chat
 * route uses: a stranger (or a framework-hidden lane) gets 404 with no
 * existence leak; regenerate, edit AND branch need OWNERSHIP (a project member
 * gets 403) — branch matches chat export (CHAT-5), since the copy is the
 * caller's to keep and export.
 *
 * CHAT KINDS: supervisor chats (fleet / project) and coding sessions are
 * refused — their turns do not run like a plain chat's (supervisor turns carry
 * directive capture, owner-ask ledgers and wake state; coding sessions run on
 * the worker harness), so the actions are hidden there in the UI as well.
 *
 * MACHINE TURNS: a Regenerate re-runs the nearest HUMAN question and deletes
 * every row after it. Some assistant rows answer no user row of their own — a
 * control note, an owner-inbox notice, a meeting or telephony note, a machine
 * wake's reply (metadata.origin set) — so a Regenerate is refused whenever any
 * row it would delete carries a machine origin: those rows are not this turn's
 * to replace. Rows with no origin (or origin 'user') belong to the human turn
 * and are replaced with it.
 *
 * LATE CHECK: the Double Checker can run BEHIND an answer
 * (chat-agent/late-crosscheck.ts) after the run that wrote it has ended, so the
 * chat reads idle while the checker may still rewrite that row or post an
 * addendum for it. A rerun that would delete a row still marked
 * `pendingCrossCheck` is refused (409) until the check lands — bounded by the
 * checker's own hard cap, so a flag a crashed process stranded never blocks
 * for good.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import crossModelService from '../crossmodel.service';
import { ensureUserSpace } from '../../digby/platform/user-space.service';
import { publishChatListEvent } from '../../digby/platform/chat-events';
import { isChatBusy } from '../../digby/chat-agent/chat-busy';
import { CROSS_CHECK_HARD_MS } from '../../digby/coding/agent-profiles';
import {
  type ChatRerun,
  type ChatRerunKind,
  RERUN_CONTENT_MAX_CHARS,
  NEWEST_FIRST,
  strictlyBefore,
  strictlyAfter,
  atOrBefore,
  isHumanUserRow,
  asRecord,
} from '../../digby/chat-agent/chat-rerun';

/**
 * Regenerate scans the rows it would replace; a "turn" this long is not one
 * human turn (it is refused rather than half-checked).
 */
const REGENERATE_SCAN_MAX = 200;

/**
 * How long a `pendingCrossCheck` row blocks a rerun: the late reconcile's own
 * bound (CROSS_CHECK_HARD_MS) plus a margin. Older flags are treated as
 * stranded and never block.
 */
export const LATE_CHECK_GUARD_MS = CROSS_CHECK_HARD_MS + 5 * 60_000;

/**
 * Refuse a rerun while a row it would delete is still being double-checked
 * (module header, LATE CHECK). Reads only recent assistant rows after `kept`.
 */
async function refuseWhileLateCheckPending(chatId: string, kept: { id: string; createdAt: Date }): Promise<void> {
  const recent: Array<{ metadata: unknown }> = await prisma.crossModelMessage.findMany({
    where: { chatId, role: 'assistant', createdAt: { gte: new Date(Date.now() - LATE_CHECK_GUARD_MS) }, ...strictlyAfter(kept) },
    // Newest first: the row still being checked is the latest answer, so a
    // capped scan must keep the NEWEST rows — unordered, `take` returns an
    // arbitrary 50 and can drop exactly that one.
    orderBy: NEWEST_FIRST,
    select: { metadata: true },
    take: 50,
  });
  if (recent.some((r) => asRecord(r.metadata).pendingCrossCheck === true)) throw new AppError(409, MESSAGE_ACTION_ERRORS.checking);
}

/** The longest chat title createChatSchema accepts. */
const CHAT_TITLE_MAX = 200;
const BRANCH_SUFFIX = ' (branch)';

export const MESSAGE_ACTION_ERRORS = {
  notFound: 'Chat not found',
  messageNotFound: 'Message not found in this chat',
  ownerOnly: 'Only the chat owner can regenerate or edit messages',
  branchOwnerOnly: 'Only the chat owner can branch it',
  supervisor: 'Regenerate, edit and branch are not available in supervisor chats',
  coding: 'Regenerate, edit and branch are not available in coding sessions — use the session controls instead',
  ghostBranch: 'This chat is in ghost mode — branching would copy its private transcript into a normal chat. Turn ghost mode off to branch it.',
  busy: 'Digby is still working in this chat — wait for it to finish (or stop it), then try again',
  queued: 'Messages are still queued in this chat — wait for them to run, then try again',
  notAssistant: 'Only a reply can be regenerated',
  notLatest: 'Only the latest reply can be regenerated — branch from here instead to try again from this point',
  noQuestion: 'This reply does not answer a message of yours, so it cannot be regenerated',
  machineTurn: 'This reply came from an automated run, so it cannot be regenerated — branch from here instead',
  checking: 'Digby is still double-checking this reply — try again when the check finishes',
  notUserMessage: 'Only your own messages can be edited',
  notOwnMessage: 'You can only edit messages you wrote',
  emptyEdit: 'The edited message is empty',
  editTooLong: `The edited message is too long (max ${RERUN_CONTENT_MAX_CHARS.toLocaleString('en-US')} characters)`,
} as const;

/** Mirrors getChatById's denial split, including the breadth-feed marker on the 'none' arm only. */
function denied(access: 'none' | 'read' | 'write' | 'owner', chatId: string, ownerMessage: string): AppError {
  return new AppError(
    access === 'none' ? 404 : 403,
    access === 'none' ? MESSAGE_ACTION_ERRORS.notFound : ownerMessage,
    true,
    access === 'none' ? { kind: 'chat', id: chatId } : null,
  );
}

/** Supervisor chats and coding sessions run their turns differently — refused for every action. */
async function refuseUnsupportedChatKind(chatId: string, chat: { isSupervisor: boolean; isProjectSupervisor: boolean }): Promise<void> {
  if (chat.isSupervisor || chat.isProjectSupervisor) throw new AppError(400, MESSAGE_ACTION_ERRORS.supervisor);
  const coding = await (prisma as any).chatCodingState.findUnique({ where: { id: chatId }, select: { id: true } });
  if (coding) throw new AppError(400, MESSAGE_ACTION_ERRORS.coding);
}

export interface PreparedRerun {
  rerun: ChatRerun;
  /** The text the re-run answers: the kept question (regenerate) or the edited text. */
  message: string;
}

/**
 * Decide a Regenerate / Edit-and-resend. Changes NOTHING.
 *   regenerate — `messageId` is the chat's LATEST row and an assistant reply;
 *     the turn re-runs for the nearest preceding HUMAN user message, and every
 *     row after that message (this reply and anything else of the same turn)
 *     is replaced when the run starts.
 *   edit — `messageId` is a HUMAN user message the caller wrote; its text is
 *     replaced and every row after it is removed when the run starts.
 * Refused (409) while a turn runs or messages are queued in the chat.
 */
export async function prepareChatRerun(input: {
  userId: string;
  chatId: string;
  messageId: string;
  kind: ChatRerunKind;
  content?: string;
}): Promise<PreparedRerun> {
  const { userId, chatId, messageId, kind } = input;
  const { access, exists } = await crossModelService.getChatAccess(chatId, userId);
  if (!exists) throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound);
  if (access !== 'owner') throw denied(access, chatId, MESSAGE_ACTION_ERRORS.ownerOnly);

  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { isSupervisor: true, isProjectSupervisor: true },
  });
  if (!chat) throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound);
  await refuseUnsupportedChatKind(chatId, chat);

  // Concurrency: a turn in flight (any process — chat-busy's cross-process
  // truth) or a queued message means the transcript is about to move. The
  // run-claim check inside the run start is the real guarantee; this is the
  // honest early answer.
  if (await isChatBusy(chatId)) throw new AppError(409, MESSAGE_ACTION_ERRORS.busy);
  const queued = await prisma.pendingChatMessage.count({ where: { chatId } });
  if (queued > 0) throw new AppError(409, MESSAGE_ACTION_ERRORS.queued);

  const target = await prisma.crossModelMessage.findUnique({
    where: { id: messageId },
    select: { id: true, chatId: true, role: true, content: true, metadata: true, createdAt: true },
  });
  if (!target || target.chatId !== chatId) throw new AppError(404, MESSAGE_ACTION_ERRORS.messageNotFound);
  const newest = await prisma.crossModelMessage.findFirst({ where: { chatId }, orderBy: NEWEST_FIRST, select: { id: true } });
  if (!newest) throw new AppError(404, MESSAGE_ACTION_ERRORS.messageNotFound);

  if (kind === 'regenerate') {
    if (target.role !== 'assistant') throw new AppError(400, MESSAGE_ACTION_ERRORS.notAssistant);
    if (newest.id !== target.id) throw new AppError(409, MESSAGE_ACTION_ERRORS.notLatest);
    const question = await prisma.crossModelMessage.findFirst({
      where: { chatId, role: 'user', ...strictlyBefore(target) },
      orderBy: NEWEST_FIRST,
      // createdAt + id: the (createdAt, id) boundary of the scans below.
      select: { id: true, content: true, metadata: true, createdAt: true },
    });
    if (!question || !isHumanUserRow(question.metadata) || !String(question.content ?? '').trim()) {
      throw new AppError(400, MESSAGE_ACTION_ERRORS.noQuestion);
    }
    // Every row the rerun would delete must belong to the human turn — no
    // machine-origin row (module header, MACHINE TURNS).
    const replaced: Array<{ metadata: unknown }> = await prisma.crossModelMessage.findMany({
      where: { chatId, ...strictlyAfter(question) },
      select: { metadata: true },
      take: REGENERATE_SCAN_MAX,
    });
    if (replaced.length >= REGENERATE_SCAN_MAX || replaced.some((r) => !isHumanUserRow(r.metadata))) {
      throw new AppError(400, MESSAGE_ACTION_ERRORS.machineTurn);
    }
    await refuseWhileLateCheckPending(chatId, question);
    return {
      rerun: { kind: 'regenerate', userMessageId: question.id, expectLastMessageId: target.id },
      message: question.content,
    };
  }

  // edit
  if (target.role !== 'user' || !isHumanUserRow(target.metadata)) throw new AppError(400, MESSAGE_ACTION_ERRORS.notUserMessage);
  // Shared-project chats stamp metadata.authorId on human rows: the owner may
  // re-run the conversation, but never put new words in a teammate's mouth.
  const authorId = asRecord(target.metadata).authorId;
  if (typeof authorId === 'string' && authorId && authorId !== userId) throw new AppError(403, MESSAGE_ACTION_ERRORS.notOwnMessage);
  const text = String(input.content ?? '').trim();
  if (!text) throw new AppError(400, MESSAGE_ACTION_ERRORS.emptyEdit);
  if (text.length > RERUN_CONTENT_MAX_CHARS) throw new AppError(400, MESSAGE_ACTION_ERRORS.editTooLong);
  await refuseWhileLateCheckPending(chatId, target);
  return {
    rerun: { kind: 'edit', userMessageId: target.id, expectLastMessageId: newest.id, content: text },
    message: text,
  };
}

/** "<title> (branch)", cut to the title column's accepted length. */
export function branchTitle(title: string): string {
  const base = String(title ?? '').trim() || 'New chat';
  const room = CHAT_TITLE_MAX - BRANCH_SUFFIX.length;
  const cut = base.length > room ? `${base.slice(0, room - 1).trimEnd()}…` : base;
  return `${cut}${BRANCH_SUFFIX}`;
}

/**
 * Copy times for the branch rows: the original createdAt, nudged forward 1 ms
 * when it would tie or precede the previous copy. The transcript order is
 * (createdAt, id) and the copies get FRESH random ids, so a tie (possible at ms
 * precision) would otherwise let the new ids reorder the copied rows.
 */
export function strictlyIncreasingTimes(times: Date[]): Date[] {
  const out: Date[] = [];
  let prev = -Infinity;
  for (const t of times) {
    const ms = Math.max(t.getTime(), prev + 1);
    out.push(new Date(ms));
    prev = ms;
  }
  return out;
}

export interface BranchResult {
  id: string;
  title: string;
  messageCount: number;
  sourceChatId: string;
  branchedFromMessageId: string;
}

/**
 * Branch from here: a NEW chat owned by the caller holding a copy of the
 * source transcript up to AND including `messageId` (fresh row ids, original
 * order and times). Filed into the caller's own user space, like any new chat
 * without a folder. One transaction: the chat and all its rows, or nothing.
 *
 * Ghost chats are refused: GHOST_MODE.md promises a ghost transcript never
 * reaches a model the admin did not designate, and the branch is a NORMAL chat
 * (the ghost designation is not copied) — so the owner turns ghost off first,
 * explicitly, if they want that.
 *
 * A branch that ends on a copied USER row carries metadata.branchedFrom on that
 * row: it never had a run, and the orphan sweeper must not answer it on its own
 * (orphan-recovery Rule B) — the owner sends it with Edit and resend.
 */
export async function branchChatFromMessage(input: { userId: string; chatId: string; messageId: string }): Promise<BranchResult> {
  const { userId, chatId, messageId } = input;
  const { access, exists } = await crossModelService.getChatAccess(chatId, userId);
  if (!exists) throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound);
  // OWNER-only, like chat export (CHAT-5 GET /chats/:id/export): a branch is a
  // copy the caller then owns (and can export), so read access must not widen
  // into a durable copy of someone else's chat that outlives their project
  // membership.
  if (access !== 'owner') throw denied(access, chatId, MESSAGE_ACTION_ERRORS.branchOwnerOnly);

  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { title: true, isSupervisor: true, isProjectSupervisor: true, ghostMode: true },
  });
  if (!chat) throw new AppError(404, MESSAGE_ACTION_ERRORS.notFound);
  await refuseUnsupportedChatKind(chatId, chat);
  if (chat.ghostMode) throw new AppError(409, MESSAGE_ACTION_ERRORS.ghostBranch);

  const target = await prisma.crossModelMessage.findUnique({
    where: { id: messageId },
    select: { id: true, chatId: true, createdAt: true },
  });
  if (!target || target.chatId !== chatId) throw new AppError(404, MESSAGE_ACTION_ERRORS.messageNotFound);

  const rows = await prisma.crossModelMessage.findMany({
    where: { chatId, ...atOrBefore(target) },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { role: true, content: true, metadata: true, parts: true, createdAt: true },
  });

  const space = await ensureUserSpace(userId);
  const id = randomUUID();
  const title = branchTitle(chat.title);
  const times = strictlyIncreasingTimes(rows.map((r) => r.createdAt));
  const lastIndex = rows.length - 1;
  const messageRows = rows.map((r, i) => {
    const meta = r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? (r.metadata as Record<string, unknown>) : null;
    const trailingUserRow = i === lastIndex && r.role === 'user';
    const metadata = trailingUserRow ? { ...(meta ?? {}), branchedFrom: { chatId, messageId } } : (r.metadata ?? undefined);
    return {
      chatId: id,
      role: r.role,
      content: r.content,
      createdAt: times[i],
      ...(metadata !== undefined && metadata !== null ? { metadata: metadata as any } : {}),
      ...(r.parts !== null && r.parts !== undefined ? { parts: r.parts as any } : {}),
    };
  });

  await prisma.$transaction([
    prisma.crossModelChat.create({
      data: { id, userId, title, mode: 'auto', projectId: space?.id ?? null },
    }),
    prisma.crossModelMessage.createMany({ data: messageRows }),
  ]);

  try {
    await prisma.activity.create({
      data: {
        userId,
        action: 'chat.branch',
        resource: 'platform',
        metadata: { chatId: id, sourceChatId: chatId, messageId, messages: messageRows.length },
      },
    });
  } catch (err: any) {
    logger.warn(`message-actions: branch audit write failed (${chatId} → ${id}): ${err?.message ?? err}`);
  }
  // Sidebar hint (hint-only: the client re-runs its delta fetch).
  publishChatListEvent(userId, { kind: 'chat.created', chatId: id });

  return { id, title, messageCount: messageRows.length, sourceChatId: chatId, branchedFromMessageId: messageId };
}
