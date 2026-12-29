/**
 * Chat export / import — persistence (CHAT-5). The format work lives in the
 * pure chat-transfer.format.ts; this module only reads and writes rows.
 *
 * TENANCY. Chats are USER-owned (docs/api-reference.md "Scoping note": org
 * membership never widens chat access), so the scoping is the caller's user id:
 *   - export is OWNER-only, decided by digbyService.getChatAccess — the
 *     same primitive every chat route uses (framework-hidden lanes and
 *     strangers get 'none' → 404, no existence leak; a project member who can
 *     READ the chat but does not own it gets 403, exactly getChatById's
 *     'owner' gate);
 *   - import creates NEW chats owned by the caller, filed into the caller's
 *     own user space (the same filing digbyService.createChat applies to a
 *     folder-less chat). Every chat and message id is minted here; nothing in
 *     the file can name or attach to an existing row.
 *
 * Import writes are ONE transaction (all chats + all messages, or nothing), so
 * a failure never leaves a half-import that a retry would duplicate.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import digbyService from '../digby.service';
import { ensureUserSpace } from '../platform/user-space.service';
import { publishChatListEvent } from '../platform/chat-events';
import { minimalMessages } from '../view/minimal-view';
import {
  assignMessageTimes,
  parseChatImportText,
  type ExportChatInput,
  type ImportFormat,
} from './chat-transfer.format';

/** Best-effort Activity audit row — the crossmodel / platform audit shape. */
async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({ data: { userId, action, resource: 'platform', metadata: metadata as any } });
  } catch (err: any) {
    logger.warn(`chat-transfer audit write failed (${action}): ${err?.message}`);
  }
}

/**
 * Load one chat for export. Owner-only: 404 when the chat is missing or the
 * caller has no relationship to it, 403 for a non-owner member.
 */
export async function loadChatForExport(userId: string, chatId: string, opts: { minimal?: boolean } = {}): Promise<ExportChatInput> {
  const { access, exists } = await digbyService.getChatAccess(chatId, userId);
  if (!exists) throw new AppError(404, 'Chat not found');
  if (access !== 'owner') {
    // Mirrors getChatById's denial split, including the breadth-feed marker on
    // the 'none' arm only (a real chat the caller has no relationship to).
    throw new AppError(
      access === 'none' ? 404 : 403,
      access === 'none' ? 'Chat not found' : 'Only the chat owner can export it',
      true,
      access === 'none' ? { kind: 'chat', id: chatId } : null,
    );
  }
  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { title: true, createdAt: true, updatedAt: true },
  });
  if (!chat) throw new AppError(404, 'Chat not found');
  const messages = await prisma.crossModelMessage.findMany({
    where: { chatId },
    // (createdAt, id): the transcript's own ordering contract (ties are possible at ms precision).
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { role: true, content: true, createdAt: true, metadata: true },
  });
  const visible = opts.minimal
    ? (minimalMessages(messages as any[]) as Array<(typeof messages)[number] & { minimal?: unknown }>).filter((m) => !m.minimal)
    : messages;
  return { title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, messages: visible };
}

/** Record that a chat was exported (best-effort; never fails the download). */
export async function auditChatExport(userId: string, chatId: string, format: 'markdown' | 'json'): Promise<void> {
  await audit(userId, 'chat.export', { chatId, format });
}

export interface ImportedChatSummary {
  id: string;
  title: string;
  messageCount: number;
  /** Messages beyond the per-conversation cap that were not imported. */
  truncatedMessages: number;
}

export interface ImportSummary {
  format: ImportFormat;
  imported: number;
  skipped: number;
  messageCount: number;
  chats: ImportedChatSummary[];
}

/** One import in flight per user on this process — a parallel duplicate is refused (409). */
const importsInFlight = new Set<string>();

/**
 * Parse `text` (the uploaded file, UTF-8) and create one new chat per
 * conversation for `userId`. Throws ChatImportError (400) for a file it cannot
 * import, AppError 409 while another import of this user is running.
 */
export async function importChatsForUser(userId: string, text: string, now: Date = new Date()): Promise<ImportSummary> {
  if (importsInFlight.has(userId)) throw new AppError(409, 'An import is already running for your account. Wait for it to finish, then try again.');
  importsInFlight.add(userId);
  try {
    const parsed = parseChatImportText(text);
    // Folder-less chats are filed into the owner's user space (digbyService.createChat's rule).
    const space = await ensureUserSpace(userId);

    const chatRows: any[] = [];
    const messageRows: any[] = [];
    const chats: ImportedChatSummary[] = [];
    parsed.conversations.forEach((conv, i) => {
      const id = randomUUID();
      chatRows.push({
        id,
        userId,
        title: conv.title,
        mode: 'auto', // the stored default for every new chat since 2026-09-26
        projectId: space?.id ?? null,
        createdAt: now,
        // File order = sidebar order (newest-first list), all above existing chats.
        updatedAt: new Date(now.getTime() - i),
      });
      const times = assignMessageTimes(conv, now);
      conv.messages.forEach((m, j) => {
        messageRows.push({
          chatId: id,
          role: m.role,
          content: m.content,
          createdAt: times[j],
          metadata: { importedFrom: parsed.format },
        });
      });
      chats.push({ id, title: conv.title, messageCount: conv.messages.length, truncatedMessages: conv.truncatedMessages });
    });

    await prisma.$transaction([
      prisma.crossModelChat.createMany({ data: chatRows }),
      prisma.crossModelMessage.createMany({ data: messageRows }),
    ]);

    await audit(userId, 'chat.import', {
      format: parsed.format,
      imported: chats.length,
      skipped: parsed.skippedConversations,
      messages: messageRows.length,
      chatIds: chats.slice(0, 50).map((c) => c.id),
    });
    // ONE sidebar hint is enough: it re-runs the delta fetch, which returns
    // every chat updated since the client's watermark.
    publishChatListEvent(userId, { kind: 'chat.created', chatId: chats[0].id });

    return {
      format: parsed.format,
      imported: chats.length,
      skipped: parsed.skippedConversations,
      messageCount: messageRows.length,
      chats,
    };
  } finally {
    importsInFlight.delete(userId);
  }
}
