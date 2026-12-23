/**
 * Telegram Bot Controller
 *
 * Single shared "Digby" bot. Flow:
 *   • User clicks "Connect Telegram" → GET /telegram/connect-link mints a one-time
 *     token and returns a t.me/<bot>?start=<token> deep link.
 *   • User presses Start in Telegram → Telegram POSTs /telegram/webhook with
 *     "/start <token>"; we map their chatId → Digby userId (TelegramLink).
 *   • Each Telegram chat (or supergroup forum topic) maps to a persistent Digby
 *     CrossModelChat via InboundThread (channel: 'telegram'), so conversations
 *     retain multi-turn history, persist into Digby's sidebar, support Auto
 *     routing (including deeper research), and handle photos/documents/voice.
 *   • Users can send /new (or /reset) anytime to start a fresh Digby chat while
 *     keeping previous conversations preserved in Digby history.
 *
 * Endpoints:
 *   GET    /api/digby/telegram/status        — connection status (auth)
 *   POST   /api/digby/telegram/connect-link   — mint deep link (auth)
 *   DELETE /api/digby/telegram/disconnect     — unlink (auth)
 *   POST   /api/digby/telegram/webhook         — Telegram updates (public; secret-header verified)
 */

import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import { invalidateIntegrationStatusCache } from '../langgraph/integration-status-cache';
import logger from '../../../utils/logger';
import {
  isConnectReady,
  connectMissing,
  getBotUsername,
  sendMessage,
  sendMessageWithId,
  editMessageText,
  deleteMessage,
  sendTyping,
  mintLinkToken,
  consumeLinkToken,
  buildConnectUrl,
} from './telegram.service';
import { ChannelStreamConsumer, createTelegramStreamTransport } from '../inbound/channel-stream';
import { executeInboundSlashCommand, isChannelMuted, parseInboundSlashCommand } from '../inbound/slash-commands';
import { instanceSiteLabel } from '../platform/instance-setup';
import {
  formatOwnerSteeringAttribution,
  isPrivateTelegramUpdate,
  PARENT_JOB_STEERING_WINDOW_MS,
  resolveOwnerSteeringTarget,
  tryHandleOwnerConfirmationSteering,
} from '../inbound/owner-steering';
import { evaluateGroupParticipation, frameGroupStandaloneMessage } from '../inbound/group-privacy';
import { getGroupPrivacySettings } from '../inbound/settings';
import { notices as inboundNotices } from '../inbound/notices';
import { redactOutboundSecrets } from '../platform/secret-scan';

/** The hostname users know THIS instance by — "digby.ai" on production, the self-host's own host elsewhere (2026-10-20). */
const SITE = instanceSiteLabel();

const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const BOT_ENABLED = !!process.env.TELEGRAM_BOT_TOKEN;
const THREAD_LOCK_TTL_SEC = 15;
const TYPING_REFRESH_MS = 4500;

export class TelegramController {

  /** GET /api/digby/telegram/status */
  async getStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      // Full connect readiness (the ONE definition shared with the
      // Integrations page's Connect button, /telegram/connect-link and the
      // account tools): a half-configured bot — no webhook secret — reports
      // false here too, so no surface can call it "available" while the page
      // hides the Connect affordance.
      const configured = isConnectReady();
      const row = await (prisma as any).telegramLink.findUnique({
        where: { userId },
        select: { username: true, firstName: true, linkedAt: true },
      });
      if (!row) {
        return res.json({ success: true, data: { connected: false, configured, botUsername: getBotUsername() } });
      }
      res.json({
        success: true,
        data: {
          connected: true, configured, botUsername: getBotUsername(),
          username: row.username || null, firstName: row.firstName || null, connectedAt: row.linkedAt,
        },
      });
    } catch (error) { next(error); }
  }

  /** POST /api/digby/telegram/connect-link — mint a one-time deep link. */
  async getConnectLink(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      // Fail closed on a half-configured bot: without TELEGRAM_WEBHOOK_SECRET
      // the webhook rejects the completion POST, so a minted deep link would
      // dead-end the user — exactly the state the Integrations page hides the
      // Connect button for. `reason` names the gap for the frontend toast.
      if (!isConnectReady()) {
        // Derive the reason from the ACTUAL missing envs (b4e71040 review):
        // the identity booleans mislabel degenerate shapes — e.g. a missing
        // username while the secret IS set read as "webhook_secret".
        const missing = connectMissing();
        const reason = missing.length === 1 && missing[0] === 'TELEGRAM_WEBHOOK_SECRET' ? 'webhook_secret' : 'bot';
        return res.status(400).json({ success: false, error: 'not_configured', reason });
      }
      const token = await mintLinkToken(userId);
      const url = buildConnectUrl(token);
      if (!url) return res.status(400).json({ success: false, error: 'not_configured' });
      res.json({ success: true, data: { url } });
    } catch (error) { next(error); }
  }

  /** DELETE /api/digby/telegram/disconnect */
  async disconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      await (prisma as any).telegramLink.deleteMany({ where: { userId } });
      await invalidateIntegrationStatusCache(userId);
      logger.info(`Telegram: disconnected userId=${userId}`);
      res.json({ success: true, message: 'Telegram disconnected' });
    } catch (error) { next(error); }
  }

  /**
   * POST /api/digby/telegram/webhook  [public]
   * Telegram calls this for every update. We verify the secret header, ACK 200
   * immediately, then process the update asynchronously (the pipeline can take
   * tens of seconds and Telegram would otherwise retry).
   */
  async webhook(req: Request, res: Response) {
    // FAIL CLOSED: without a configured secret we cannot verify Telegram is the
    // caller, so any anonymous POST could impersonate a linked user. Never skip
    // verification (2026-07-21 pre-launch audit). Constant-time compare.
    if (!WEBHOOK_SECRET) {
      if (BOT_ENABLED) logger.error('Telegram webhook rejected: TELEGRAM_WEBHOOK_SECRET is not set (cannot verify caller)');
      return res.status(503).json({ ok: false });
    }
    const provided = req.headers['x-telegram-bot-api-secret-token'];
    const expected = WEBHOOK_SECRET;
    const ok = typeof provided === 'string'
      && provided.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!ok) {
      logger.warn('Telegram webhook: bad secret token');
      return res.status(401).json({ ok: false });
    }
    // ACK immediately so Telegram doesn't retry while we think.
    res.status(200).json({ ok: true });

    const update = req.body;
    void handleUpdate(update).catch((err: any) => {
      logger.warn(`Telegram handleUpdate failed: ${err.message}`);
    });
  }
}

// ── Persistent Telegram thread ↔ CrossModelChat resolution (Phase 1B / G06) ───

/** External thread key for InboundThread (channel: 'telegram'). */
export function telegramThreadKey(chatId: string, messageThreadId?: number | string | null): string {
  return messageThreadId ? `${chatId}:${messageThreadId}` : String(chatId);
}

/** Clean sidebar title for a newly created Telegram CrossModelChat. */
export function buildTelegramChatTitle(prompt?: string): string {
  const clean = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Telegram chat';
  return clean.length > 50 ? `Telegram · ${clean.slice(0, 50)}…` : `Telegram · ${clean}`;
}

async function withTelegramThreadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = `inbound_thread_lock:${key}`;
  let held = false;
  if (typeof (redisClient as any)?.set === 'function') {
    for (let i = 0; i < 20 && !held; i++) {
      try {
        held = (await redisClient.set(lockKey, '1', { NX: true, EX: THREAD_LOCK_TTL_SEC })) === 'OK';
      } catch {
        break; // Redis hiccup: proceed unlocked (unique index still keeps one row per thread)
      }
      if (!held) await new Promise((r) => setTimeout(r, 150));
    }
  }
  try {
    return await fn();
  } finally {
    if (held && typeof (redisClient as any)?.del === 'function') {
      await redisClient.del(lockKey).catch(() => undefined);
    }
  }
}

export interface TelegramThreadResolution {
  chatId: string | null;
  created: boolean;
  refused?: 'ghost';
}

/**
 * Resolve (or create) the persistent Digby CrossModelChat backing a Telegram
 * thread via `prisma.inboundThread` (`channel: 'telegram'`).
 *
 * - Reuses the existing non-archived, non-ghost CrossModelChat owned by `userId`
 *   and bumps `InboundThread.lastInboundAt`.
 * - If the linked chat was deleted, archived, or owned by another user, creates
 *   a fresh non-ghost CrossModelChat and upserts `InboundThread`.
 * - Refuses to write into a ghost chat (matches `inbound-pipeline.ts`).
 * - Degrades gracefully to `{ chatId: null, created: false }` if the thread
 *   store is unavailable so transient DB hiccups do not silence Telegram.
 */
export async function resolveTelegramThreadChat(
  userId: string,
  threadKey: string,
  opts: { initialPrompt?: string; receivedAt?: Date } = {},
): Promise<TelegramThreadResolution> {
  if (
    typeof (prisma as any)?.inboundThread?.findUnique !== 'function' ||
    typeof (prisma as any)?.crossModelChat?.findUnique !== 'function'
  ) {
    return { chatId: null, created: false };
  }

  const receivedAt = opts.receivedAt ?? new Date();
  const where = {
    userId_channel_externalThreadId: {
      userId,
      channel: 'telegram',
      externalThreadId: threadKey,
    },
  };

  try {
    return await withTelegramThreadLock(`${userId}:telegram:${threadKey}`, async () => {
      const existing = await prisma.inboundThread.findUnique({
        where,
        select: { id: true, chatId: true },
      });
      if (existing) {
        const chat = await prisma.crossModelChat.findUnique({
          where: { id: existing.chatId },
          select: { id: true, userId: true, ghostMode: true, archivedAt: true },
        });
        if (chat && chat.userId === userId && !chat.archivedAt) {
          if (chat.ghostMode) return { chatId: null, created: false, refused: 'ghost' as const };
          await prisma.inboundThread
            .update({ where: { id: existing.id }, data: { lastInboundAt: receivedAt } })
            .catch(() => undefined);
          return { chatId: chat.id, created: false };
        }
      }

      const { createChat } = await import('../platform/platform.service');
      const chat = await createChat({ userId, title: buildTelegramChatTitle(opts.initialPrompt) });
      await prisma.inboundThread.upsert({
        where,
        create: {
          userId,
          channel: 'telegram',
          externalThreadId: threadKey,
          chatId: chat.id,
          lastInboundAt: receivedAt,
        },
        update: {
          chatId: chat.id,
          lastInboundAt: receivedAt,
        },
      });
      return { chatId: chat.id, created: true };
    });
  } catch (err: any) {
    logger.warn(`Telegram: thread resolution failed for userId=${userId} thread=${threadKey} (${err?.message ?? err}) — falling back to stateless turn`);
    return { chatId: null, created: false };
  }
}

/**
 * Rotate a Telegram thread to a brand-new Digby CrossModelChat (`/new` or
 * `/reset`), preserving the previous CrossModelChat in Digby's sidebar history.
 */
export async function rotateTelegramThreadChat(
  userId: string,
  threadKey: string,
  opts: { initialPrompt?: string; receivedAt?: Date } = {},
): Promise<{ chatId: string }> {
  const receivedAt = opts.receivedAt ?? new Date();
  const where = {
    userId_channel_externalThreadId: {
      userId,
      channel: 'telegram',
      externalThreadId: threadKey,
    },
  };

  return withTelegramThreadLock(`${userId}:telegram:${threadKey}`, async () => {
    const { createChat } = await import('../platform/platform.service');
    const chat = await createChat({ userId, title: buildTelegramChatTitle(opts.initialPrompt) });
    await prisma.inboundThread.upsert({
      where,
      create: {
        userId,
        channel: 'telegram',
        externalThreadId: threadKey,
        chatId: chat.id,
        lastInboundAt: receivedAt,
      },
      update: {
        chatId: chat.id,
        lastInboundAt: receivedAt,
      },
    });
    return { chatId: chat.id };
  });
}

// ── Group Privacy Mode helpers (G19) ───────────────────────────────────────────

function isTelegramGroupChat(message: any): boolean {
  const type = typeof message?.chat?.type === 'string' ? message.chat.type.toLowerCase() : '';
  if (type === 'group' || type === 'supergroup' || type === 'channel') return true;
  const numId = Number(message?.chat?.id);
  return Number.isFinite(numId) && numId < 0;
}

function isTelegramBotMentioned(message: any, botUsername: string | null): boolean {
  const bot = String(botUsername ?? '').trim().replace(/^@+/, '').toLowerCase();
  if (!bot) return false;
  const replyUser = String(message?.reply_to_message?.from?.username ?? '').trim().toLowerCase();
  if (message?.reply_to_message?.from?.is_bot === true && replyUser === bot) return true;
  const raw = typeof message?.text === 'string' ? message.text : typeof message?.caption === 'string' ? message.caption : '';
  const entities: any[] = [
    ...(Array.isArray(message?.entities) ? message.entities : []),
    ...(Array.isArray(message?.caption_entities) ? message.caption_entities : []),
  ];
  for (const ent of entities) {
    if (ent?.type === 'mention' && typeof ent.offset === 'number' && typeof ent.length === 'number') {
      const slice = raw.slice(ent.offset, ent.offset + ent.length).trim().toLowerCase();
      if (slice === `@${bot}`) return true;
    }
  }
  return false;
}

// ── Update processing (fire-and-forget after ACK) ──────────────────────────────

async function handleUpdate(update: any): Promise<void> {
  const message = update?.message;
  if (!message || typeof message !== 'object') return;

  const chatId = String(message.chat?.id ?? '');
  if (!chatId) return;

  const isGroupChat = isTelegramGroupChat(message);
  if (isGroupChat && String(message.chat?.type ?? '').toLowerCase() === 'channel') return;

  const messageThreadId =
    typeof message.message_thread_id === 'number' && message.message_thread_id > 0
      ? message.message_thread_id
      : undefined;
  const isTextMessage = typeof message.text === 'string';
  const rawText = isTextMessage
    ? message.text
    : typeof message.caption === 'string'
      ? message.caption
      : '';
  const text = rawText.trim();
  const hasMedia =
    (Array.isArray(message.photo) && message.photo.some((p: any) => typeof p?.file_id === 'string' && p.file_id.length > 0)) ||
    !!message.document?.file_id ||
    !!message.voice?.file_id ||
    !!message.audio?.file_id;

  if (!text && !hasMedia) return;

  const reply = (body: string) =>
    messageThreadId ? sendMessage(chatId, body, { messageThreadId }) : sendMessage(chatId, body);

  // /start [token] — linking + greeting (1:1 DMs only; never link a group chat)
  if (!isGroupChat && isTextMessage && /^\/start(?:@\S+)?(?:\s|$)/i.test(text)) {
    const token = text.split(/\s+/)[1]?.trim();
    if (token) {
      const userId = await consumeLinkToken(token);
      if (!userId) {
        await reply(`That connection link has expired. Open ${SITE} → Account → Integrations → Connect Telegram to get a fresh link.`);
        return;
      }
      // Replace any prior link for this user OR this chat to avoid unique conflicts.
      await (prisma as any).telegramLink.deleteMany({ where: { OR: [{ userId }, { chatId }] } });
      await (prisma as any).telegramLink.create({
        data: {
          userId, chatId,
          telegramUserId: message.from?.id ? String(message.from.id) : null,
          username: message.from?.username || null,
          firstName: message.from?.first_name || null,
        },
      });
      await invalidateIntegrationStatusCache(userId); // surface the new connection immediately (don't wait for TTL)
      logger.info(`Telegram: linked userId=${userId} chatId=${chatId}`);
      await reply('✅ Connected to Digby! Send me a message, photo, document, or voice note and I\'ll answer using Digby\'s multi-model AI. Send /new anytime to start a fresh chat.');
      return;
    }
    const existing = await (prisma as any).telegramLink.findUnique({ where: { chatId } });
    await reply(existing
      ? 'You\'re already connected to Digby — just send me a question (or /new to start a fresh chat)!'
      : `Welcome to Digby! To connect, open ${SITE} → Account → Integrations → Connect Telegram, then tap the link.`);
    return;
  }

  if (!isGroupChat && isTextMessage && /^\/help(?:@\S+)?$/i.test(text)) {
    await reply(`Send me any message, photo, document, or voice note and I'll answer with Digby's multi-model AI while keeping your conversation context. Send /new (or /reset) to start a fresh chat. Connect/disconnect from ${SITE} → Account → Integrations.`);
    return;
  }

  // Regular message / command → verify linked Digby user.
  let link = await (prisma as any).telegramLink.findUnique({ where: { chatId } });
  if (!link && isGroupChat && message.from?.id && typeof (prisma as any)?.telegramLink?.findFirst === 'function') {
    link = await (prisma as any).telegramLink.findFirst({ where: { telegramUserId: String(message.from.id) } });
  }
  if (!link) {
    if (isGroupChat) return; // never spam unsolicited pairing prompts into a group chat
    await reply(`Please connect first: ${SITE} → Account → Integrations → Connect Telegram.`);
    return;
  }

  // Digby Kids guard (patience plan Phase 1a §3.5, 2026-09-25): a linked CHILD
  // account never reaches the adult single-model agent (this path had no
  // isChild check — a child who linked Telegram ran the adult pipeline with
  // no Socratic guardrails). Refuse with the kid-mode message; the Phase 4
  // Telegram Auto item is conditional on this guard. Fail CLOSED: only an
  // ADULT row runs the agent — a missing row or a DB error refuses too, each
  // with its own neutral copy (the kids message goes only to a real child).
  const linkedKind = await linkedUserKind(link.userId);
  const refusal = linkedUserRefusal(linkedKind);
  if (refusal) {
    if (!isGroupChat) await reply(refusal);
    logger.info(`Telegram: not running the agent for this link (userId=${link.userId}, ${linkedKind})`);
    return;
  }

  // G19 — Strict Group Privacy Mode gate for Telegram group / supergroup chats.
  // Default OFF; explicit mention / wake-word locked ON; silent refusal on non-matching chatter.
  if (isGroupChat) {
    const groupSettings = await getGroupPrivacySettings(link.userId);
    const botUsername = getBotUsername();
    const decision = evaluateGroupParticipation({
      channel: 'telegram',
      isGroup: true,
      groupId: chatId,
      text,
      isPlatformMention: isTelegramBotMentioned(message, botUsername),
      botHandle: botUsername,
      isChild: linkedKind !== 'adult',
      settings: groupSettings.telegram,
    });
    if (!decision.allowed) {
      return;
    }
  }

  const threadKey = telegramThreadKey(chatId, messageThreadId);

  // /new or /reset — start a fresh persistent Digby chat while preserving old history.
  const newCmd = isTextMessage ? /^\/(?:new|reset)(?:@\S+)?(?:\s+([\s\S]+))?$/i.exec(text) : null;
  let preResolvedChatId: string | null | undefined;
  let promptText = text;
  if (newCmd) {
    const trailingPrompt = String(newCmd[1] ?? '').trim();
    try {
      const rotated = await rotateTelegramThreadChat(link.userId, threadKey, {
        initialPrompt: trailingPrompt || undefined,
        receivedAt: new Date(),
      });
      if (!trailingPrompt) {
        await reply('Started a fresh Digby chat. Your previous conversation is still saved in Digby history — send your next message whenever you\'re ready.');
        return;
      }
      preResolvedChatId = rotated.chatId;
      promptText = trailingPrompt;
    } catch (err: any) {
      logger.warn(`Telegram /new failed for chatId=${chatId}: ${err?.message ?? err}`);
      await reply('Sorry, I couldn\'t start a new chat right now. Please try again in a moment.');
      return;
    }
  }

  // Cross-channel slash commands (/resume, /branch, /stop, /mute, /model, /sethome, /status)
  // and zero-token harness-level mute drop (strictly after /start, /help, /new, /reset).
  if (!isGroupChat && !newCmd) {
    const slashCmd = isTextMessage && promptText ? parseInboundSlashCommand(promptText) : null;
    if (slashCmd) {
      const cmdRes = await executeInboundSlashCommand(
        {
          userId: link.userId,
          channel: 'telegram',
          externalThreadId: threadKey,
          threadLabel: message.chat?.title || message.from?.first_name || 'Telegram DM',
          replyTarget: { channel: 'telegram', chatId, ...(messageThreadId ? { messageThreadId } : {}) },
        },
        slashCmd,
      );
      await reply(cmdRes.reply);
      return;
    }
    if (await isChannelMuted(link.userId, 'telegram', threadKey)) {
      return;
    }
  }

  // Owner-question answer pre-router (remediation P2 item 4): 'answer <ref|N>
  // <text>' — or a Telegram REPLY to the bot's decision DM — closes the flagged
  // question through the SAME answer path as the Inbox (option matching
  // included) BEFORE anything reaches the chat pipeline. Private 1:1 DMs only.
  if (!isGroupChat && !newCmd && promptText && await tryAnswerOwnerQuestionFromTelegram(link.userId, chatId, promptText, message)) return;

  // Phase 2D (G13) — Verified-owner pending-approval quick steering (strict
  // private 1:1 Telegram DM only, after KID_TELEGRAM_MESSAGE + owner-question
  // pre-router, never on /new or media messages).
  const isPrivateDm = isPrivateTelegramUpdate(message) && !messageThreadId;
  const replyToText = typeof message?.reply_to_message?.text === 'string' ? message.reply_to_message.text : undefined;
  if (!newCmd && !hasMedia && promptText && isPrivateDm) {
    const confSteer = await tryHandleOwnerConfirmationSteering({
      ctx: { userId: link.userId, channel: 'telegram', verifiedOwner: true, isPrivateDm: true },
      text: promptText,
      replyToText,
    }).catch((err: any) => {
      logger.warn(`Telegram owner confirmation steering failed for chatId=${chatId}: ${err?.message ?? err}`);
      return { handled: false as const };
    });
    if (confSteer.handled) {
      await reply(confSteer.reply);
      return;
    }
  }

  const typingOpts = messageThreadId ? { messageThreadId } : undefined;
  await (typingOpts ? sendTyping(chatId, typingOpts) : sendTyping(chatId));
  const typingTimer = setInterval(() => {
    void (typingOpts ? sendTyping(chatId, typingOpts) : sendTyping(chatId));
  }, TYPING_REFRESH_MS);
  typingTimer.unref?.();

  try {
    let finalPrompt = promptText;
    let userImages: import('../coding/chat-images').ChatImage[] | undefined;
    let documentText: string | undefined;
    let attachmentMeta: Array<{ filename: string; type: string; uploadId?: string }> | undefined;
    let uploadsToPersist: import('../chat-files.service').LoadedUpload[] | undefined;

    if (hasMedia) {
      const { extractTelegramMedia } = await import('./telegram-media');
      const media = await extractTelegramMedia(message, promptText);
      if (!media.ok) {
        const { scrubUserFacingText } = await import('../view/disclosure-scrub');
        await reply(scrubUserFacingText(media.userMessage));
        return;
      }
      finalPrompt = media.prompt;
      userImages = media.userImages;
      documentText = media.documentText;
      attachmentMeta = media.attachmentMeta;
      uploadsToPersist = media.uploadsToPersist;
    }

    // Phase 2D (G13) — Active parent job / commitment steering (strict private
    // 1:1 Telegram DM only; never fires on /new, ghost threads, or fresh
    // unrelated questions). Peek existing InboundThread without mutating so
    // steering a recent web chat doesn't create an orphan Telegram chat.
    let steeredParent: { chatId: string; title: string } | null = null;
    if (!newCmd && preResolvedChatId === undefined && isPrivateDm && finalPrompt) {
      let currentThreadChatId: string | null = null;
      let currentThreadHasActiveContext = false;
      if (
        typeof (prisma as any)?.inboundThread?.findUnique === 'function' &&
        typeof (prisma as any)?.crossModelChat?.findUnique === 'function'
      ) {
        const existingThread = await prisma.inboundThread
          .findUnique({
            where: { userId_channel_externalThreadId: { userId: link.userId, channel: 'telegram', externalThreadId: threadKey } },
            select: { chatId: true, lastInboundAt: true },
          })
          .catch(() => null);
        if (existingThread) {
          const mappedChat = await prisma.crossModelChat
            .findUnique({
              where: { id: existingThread.chatId },
              select: { id: true, userId: true, ghostMode: true, archivedAt: true },
            })
            .catch(() => null);
          if (mappedChat && mappedChat.userId === link.userId && !mappedChat.archivedAt) {
            if (mappedChat.ghostMode) {
              await reply('This Telegram thread is linked to a ghost chat, so I can\'t continue it here. Send /new to start a fresh Digby chat.');
              return;
            }
            currentThreadChatId = mappedChat.id;
            currentThreadHasActiveContext =
              !!existingThread.lastInboundAt &&
              Date.now() - existingThread.lastInboundAt.getTime() <= PARENT_JOB_STEERING_WINDOW_MS;
          }
        }
      }
      const parentTarget = await resolveOwnerSteeringTarget({
        ctx: { userId: link.userId, channel: 'telegram', verifiedOwner: true, isPrivateDm: true },
        text: finalPrompt,
        replyToText,
        currentThreadChatId,
        currentThreadHasActiveContext,
      }).catch((err: any) => {
        logger.warn(`Telegram owner parent steering failed for chatId=${chatId}: ${err?.message ?? err}`);
        return null;
      });
      if (parentTarget) {
        steeredParent = { chatId: parentTarget.chatId, title: parentTarget.title };
      }
    }

    // Persistent thread → CrossModelChat resolution (Phase 1B / G06).
    let digbyChatId: string | null = steeredParent?.chatId ?? preResolvedChatId ?? null;
    if (!steeredParent && preResolvedChatId === undefined) {
      const threadPick = await resolveTelegramThreadChat(link.userId, threadKey, {
        initialPrompt: finalPrompt,
        receivedAt: new Date(),
      });
      if (threadPick.refused === 'ghost') {
        await reply('This Telegram thread is linked to a ghost chat, so I can\'t continue it here. Send /new to start a fresh Digby chat.');
        return;
      }
      digbyChatId = threadPick.chatId;
    }

    // Persist durable ChatFile rows so Telegram media renders inline in Digby's sidebar history.
    if (uploadsToPersist?.length && digbyChatId) {
      try {
        const { persistChatUploads } = await import('../chat-files.service');
        await persistChatUploads({ chatId: digbyChatId, userId: link.userId, loaded: uploadsToPersist });
      } catch { /* non-fatal — agent still receives userImages / documentText */ }
    }

    // Agentic-only cutover (2026-07-23): bot answers run through the agent chat
    // engine (web search is always on). There is no SSE client here — a
    // capturing send accumulates the streamed answer chunks and the end of the
    // run finalizes the text we reply with. (H3: 'complete' no longer carries a
    // summary field — the payload is slimmed for proxy-safe SSE — so the
    // accumulated chunks ARE the answer; clean them exactly as the engine's
    // finalize does: strip [CANVAS] blocks and any [FOLLOWUPS] tail.)
    const { runChatAgentTurn } = await import('../chat-agent/chat-agent.service');
    const { parseCanvasTags, parseFollowUps } = await import('../langgraph/pipeline-utils');
    // THE send-mode resolver (2026-09-26 audit routing-unify-6 + Phase 1B G06):
    // with a persistent CrossModelChat (`chatless: false`), Telegram routes like
    // a web send including deeper research (with quota reserve + demoteForQuota);
    // when thread persistence is unavailable, `chatless: true` keeps the Level 2
    // floor. (TELEGRAM_AUTO_ROUTE_DISABLED was retired 2026-12-06, RSW-1 t42 — the web-like routing is permanent.)
    const { resolveSendMode, demoteForQuota } = await import('../platform/send-mode');
    const sessionId = `telegram:${threadKey}`;
    const resolved = await resolveSendMode({
      mode: 'auto',
      userId: link.userId,
      origin: 'telegram',
      chatless: !digbyChatId,
      content: finalPrompt,
      sessionId,
    });

    let runMode: 'single_thinking' | 'thinking' | 'deep_research' =
      resolved.mode === 'thinking' || resolved.mode === 'deep_research'
        ? resolved.mode
        : 'single_thinking';
    let runRouting = resolved.routing;
    if (runMode === 'deep_research') {
      try {
        const { reserveDeepResearchQuota } = await import('../rate-limit.service');
        const quota = await reserveDeepResearchQuota(link.userId);
        if (!quota.allowed) {
          const demoted = demoteForQuota(runRouting);
          runMode = demoted.mode;
          runRouting = demoted.routing;
        }
      } catch {
        // fail-open matches reserveDeepResearchQuota contract
      }
    }

    let answer = '';
    let failed: string | null = null;
    // Progressive edit-in-place streaming on private DMs when editMessageText is available.
    // Public/group chats stay buffered so scanPublicContent always runs before any text leaves.
    const streamConsumer =
      !isGroupChat && typeof sendMessageWithId === 'function' && typeof editMessageText === 'function'
        ? new ChannelStreamConsumer(
            createTelegramStreamTransport({
              chatId,
              messageThreadId,
              sendInitial: sendMessageWithId,
              editMessage: editMessageText,
              ...(typeof deleteMessage === 'function' ? { deleteMessage } : {}),
            }),
            { minEditIntervalMs: 900, freshFinalAfterMs: 45_000 },
          )
        : null;
    // Location (owner 2026-11-24): Telegram has no browser and no client
    // address of its own, so it reads what the user's web sessions recorded —
    // the last device fix while it is recent, else the last connection area.
    // Best-effort: on any failure the turn runs exactly as before.
    const steeringContextBlock = !isGroupChat && steeredParent
      ? `[Cross-channel steering from Telegram DM into "${steeredParent.title}" — keep the reply concise and confirm what changed.]`
      : undefined;
    const additionalContext = steeringContextBlock || undefined;
    const senderLabel = [message.from?.first_name, message.from?.username ? `@${message.from.username}` : '']
      .filter(Boolean)
      .join(' ')
      .trim() || undefined;
    const turnMessage = isGroupChat
      ? frameGroupStandaloneMessage({
          channel: 'telegram',
          groupId: chatId,
          senderLabel,
          text: finalPrompt,
        })
      : finalPrompt;
    await runChatAgentTurn({
      userId:    link.userId,
      chatId:    digbyChatId,
      sessionId,
      message:   turnMessage,
      userTurnAt: new Date(),
      ...(additionalContext ? { additionalContext } : {}),
      ...(userImages?.length ? { userImages } : {}),
      ...(documentText ? { documentText } : {}),
      ...(attachmentMeta?.length ? { attachmentMeta } : {}),
      mode:      runMode,
      channel:   'telegram',
      ...(runRouting ? { routing: runRouting } : {}),
      ...(resolved.routingSource ? { routingSource: resolved.routingSource } : {}),
      send: (type, data) => {
        if (type === 'chunk' && typeof data?.content === 'string') {
          answer += data.content;
          streamConsumer?.onDelta(data.content);
        } else if (type === 'error') failed = String(data?.message || 'error');
      },
    });
    answer = parseFollowUps(parseCanvasTags(answer).cleanText).cleanText;
    // Telegram has no admin view: nothing about models, endpoints or providers
    // goes out on it (owner 2026-11-24). Harness notices are removed from the
    // answer (a failure becomes one plain sentence) and the raw error text —
    // which used to be pasted in brackets — is never sent.
    const { scrubUserFacingText } = await import('../view/disclosure-scrub');
    answer = scrubUserFacingText(answer);
    if (isGroupChat && answer.trim()) {
      const { scanPublicContent } = await import('../action-rules/content-check');
      const findings = scanPublicContent(answer);
      if (findings.length) {
        logger.info(`Telegram group reply held by public content scan for chatId=${chatId} (${findings.join('; ').slice(0, 160)})`);
        await reply(inboundNotices.held());
        return;
      }
      answer = redactOutboundSecrets(answer).text;
    }
    if (!isGroupChat && steeredParent && answer.trim() && !answer.toLowerCase().includes(steeredParent.title.toLowerCase())) {
      answer = `${formatOwnerSteeringAttribution(steeredParent.title)}\n${answer.trim()}`;
    }

    const finalReplyText =
      answer.trim() ||
      (failed
        ? 'Sorry, something went wrong answering that. Please try again in a moment.'
        : 'Sorry, I couldn\'t generate a response just now. Please try again.');
    if (streamConsumer) {
      const finalized = await streamConsumer.finalize(finalReplyText);
      if (finalized.delivered && streamConsumer.deliveredFinalMatches(finalReplyText)) {
        return;
      }
    }
    await reply(finalReplyText);
  } catch (err: any) {
    logger.warn(`Telegram pipeline failed for chatId=${chatId}: ${err.message}`);
    await reply('Sorry, something went wrong answering that. Please try again in a moment.');
  } finally {
    clearInterval(typingTimer);
  }
}

/** The reply a linked child account gets instead of an answer (Digby Kids lives in the app only). */
export const KID_TELEGRAM_MESSAGE = `Digby Kids works in the Digby app, not over Telegram — open ${SITE} and sign in with your kids account to keep going.`;

/** True when the linked Digby user is a child sub-account (users.isChild). Fails CLOSED (unreadable ⇒ child). Exported for tests. */
export async function isChildLinkedUser(userId: string): Promise<boolean> {
  return (await linkedUserKind(userId)) !== 'adult';
}

export type LinkedUserKind = 'adult' | 'child' | 'missing' | 'unreadable';
/** Shown when the link's user row is gone (a deleted account whose telegram_links row outlived it). */
export const UNLINKED_TELEGRAM_MESSAGE = `This Telegram link is no longer connected to a Digby account — open ${SITE} → Account → Integrations to connect again.`;
/** Shown when users.isChild could not be read (a transient DB error) — neutral, never the kids copy. */
export const UNAVAILABLE_TELEGRAM_MESSAGE = 'Digby is temporarily unavailable over Telegram — please try again in a moment.';

/**
 * What the link points at. Fail-CLOSED: only 'adult' runs the agent — but the
 * copy branches on WHY (review 2026-09-25): the kids message goes only to a
 * real child; a missing row and a DB error each get their own neutral line
 * (an adult mid-outage must not be told they are on a kids account).
 */
export async function linkedUserKind(userId: string): Promise<LinkedUserKind> {
  try {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true } });
    if (!row) return 'missing';
    return row.isChild ? 'child' : 'adult';
  } catch (err: any) {
    logger.warn(`Telegram: could not read users.isChild for ${userId} (${err?.message ?? err}) — not running the agent (fail-closed)`);
    return 'unreadable';
  }
}

/** The reply for a link that may not run the adult agent (null = adult, run it). */
export function linkedUserRefusal(kind: LinkedUserKind): string | null {
  if (kind === 'adult') return null;
  if (kind === 'child') return KID_TELEGRAM_MESSAGE;
  if (kind === 'missing') return UNLINKED_TELEGRAM_MESSAGE;
  return UNAVAILABLE_TELEGRAM_MESSAGE;
}

/** The inbound update handler (exported for tests; the webhook calls it after the ACK). */
export { handleUpdate };

// ── Owner-question answers over Telegram (remediation P2 item 4) ──────────────
// Two shapes close a flagged question through answerOwnerQuestion (the SAME
// path the Inbox uses — typed-option matching included):
//   1. 'answer <ref|N> <text…>' — ref = the 8-char short ref the DM printed
//      (the id chars after 'oq_'), a full oq_ id, or a 1-based number N into
//      the open list (newest first, as listed by 'answer' with no args).
//   2. A Telegram REPLY to the bot's own decision DM whose text quotes the
//      question — matched back to the open question; when exactly ONE question
//      is open for the user, a reply to any decision DM closes it.
// Anything that is not clearly an answer falls through to the chat pipeline
// (return false) — a false-positive here would swallow a normal chat message.

const ANSWER_COMMAND_RE = /^answer(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i;
/** The DM shapes a bare reply may target (see owner-questions notifyOwnerOfNewFlag / repush). */
const DECISION_DM_MARKER_RE = /(Digby needs your decision|Still awaiting you)/;

export async function tryAnswerOwnerQuestionFromTelegram(
  userId: string,
  chatId: string,
  text: string,
  message: any,
): Promise<boolean> {
  try {
    const { listOpenOwnerQuestionsForUser, answerOwnerQuestion, shortQuestionRef } = await import('../platform/owner-questions');

    // Shape 2 — a Telegram reply to the bot's decision DM.
    const repliedText: string = String(message?.reply_to_message?.text ?? '');
    const isDecisionReply = !!repliedText && DECISION_DM_MARKER_RE.test(repliedText);

    const cmd = ANSWER_COMMAND_RE.exec(text);
    const isAnswerCommand = !!cmd && /^answer\b/i.test(text);
    if (!isAnswerCommand && !isDecisionReply) return false;

    // Review 2026-09-13 issue 11: supervisor-first triage — the DEFAULT listing
    // hides rows still in the Fleet Supervisor's triage window (the owner was
    // never DM'd about them; they surface here only after the SLA).
    const open = await listOpenOwnerQuestionsForUser(userId);
    if (!open.length) {
      if (isAnswerCommand) await sendMessage(chatId, 'No open questions right now — nothing to answer.');
      return isAnswerCommand; // an 'answer' command is consumed either way; a bare reply falls through
    }

    let target: (typeof open)[number] | undefined;
    let answerText = '';

    if (isAnswerCommand) {
      const ref = String(cmd?.[1] ?? '').trim();
      answerText = String(cmd?.[2] ?? '').trim();
      if (!ref || !answerText) {
        const listing = open
          .map((q, i) => `${i + 1}. [${shortQuestionRef(q.id)}] ${q.question.slice(0, 120)}`)
          .join('\n');
        await sendMessage(chatId, `Usage: answer <number|ref> <your answer>\n\nOpen questions (newest first):\n${listing}`);
        return true;
      }
      if (/^\d{1,2}$/.test(ref)) {
        const n = parseInt(ref, 10);
        if (n >= 1 && n <= open.length) target = open[n - 1];
      }
      if (!target) {
        const norm = ref.toLowerCase().replace(/^oq_/, '');
        const matches = open.filter((q) => q.id.toLowerCase().replace(/^oq_/, '').startsWith(norm));
        if (matches.length === 1) target = matches[0];
        else if (matches.length > 1) {
          await sendMessage(chatId, `"${ref}" matches ${matches.length} open questions — use the full ref: ${matches.map((q) => shortQuestionRef(q.id)).join(', ')}.`);
          return true;
        }
      }
      if (!target) {
        await sendMessage(chatId, `No open question matches "${ref}". Send "answer" alone to list the open questions.`);
        return true;
      }
    } else {
      // Bare reply to a decision DM: match the quoted question text back to an
      // open row; a single open question accepts any decision-DM reply.
      answerText = text.trim();
      if (!answerText) return false;
      if (open.length === 1) {
        target = open[0];
      } else {
        const matches = open.filter((q) => repliedText.includes(q.question.slice(0, 120)));
        if (matches.length === 1) target = matches[0];
      }
      if (!target) {
        await sendMessage(chatId, `You have ${open.length} open questions — I couldn't tell which one this answers. Use: answer <number|ref> <your answer> (send "answer" alone to list them).`);
        return true;
      }
    }

    const r = await answerOwnerQuestion(target.id, userId, answerText.slice(0, 8000));
    if (r === 'ok') {
      await sendMessage(chatId, `✅ Answer recorded for [${shortQuestionRef(target.id)}] "${target.question.slice(0, 120)}" — the asking chat is being woken with it.`);
    } else if (r === 'reply_recorded') {
      // Todo 0dd7d3f2: a choice/yes_no gate got non-matching text — the reply
      // reached the asking chat as conversation; only the resolution is
      // refused. The old code lumped this into the credential message.
      // 2026-10-20: a credential gate answers the same code for WORDS (not the
      // key) — the asking lane is woken to answer; the key itself still has
      // to land through the card's key field, store_secret or the Account UI.
      const credentialGate = String((target as any).expectedAnswerType ?? '').startsWith('credential');
      await sendMessage(chatId, credentialGate
        ? `💬 Sent to the agent as a reply — it is being woken to answer you. That question still needs the KEY itself (the key field on the card in Management → Inbox, store_secret or Account → Coding credentials), so it stays open.`
        : `💬 Sent to the chat as a reply and the chat is being woken with it — act on any instruction in your words. The card still needs an option pick (or a yes/no ruling) to resolve, so it stays open. Reply "answer <number|ref> <option>" to resolve it.`);
    } else if (r === 'credential_pending') {
      // Todo 77c88942 item 2: a credential gate stays shut on text answers.
      // Ticket 238c9e2a: name ALL three lift channels (the card's key field,
      // store_secret, the Account UI) — the same list the Inbox card shows.
      await sendMessage(chatId, `🔒 Reply recorded, but that question needs a credential — the gate opens only when the key is stored (the key field on the card in Management → Inbox, store_secret or Account → Coding credentials), never from a chat answer. It stays open.`);
    } else if ((r as string) === 'payload_required') {
      // Ticket 60370488: the picked option is declared to need the owner's own
      // text as well, and the reply carried only the label. The card stays OPEN
      // — before this branch existed the reply fell through to the "no longer
      // open" message, which told the owner the OPPOSITE of the truth.
      await sendMessage(chatId, `✍️ Recorded, but that option needs your text too — it is only a prefix, so the question stays open. Reply "answer <number|ref> <the option> <your text>" (or just your text) so the chat gets the full answer.`);
    } else {
      await sendMessage(chatId, `That question is no longer open (already answered or dismissed on another surface).`);
    }
    return true;
  } catch (err: any) {
    logger.warn(`Telegram owner-question answer failed: ${err?.message ?? err}`);
    return false; // fall through to the chat pipeline — never swallow the message on an error
  }
}

export default new TelegramController();
