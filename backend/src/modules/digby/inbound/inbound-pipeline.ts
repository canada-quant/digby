/**
 * AGT-2 — THE inbound pipeline. Every channel adapter hands it one
 * InboundMessage; it answers what happened plus an optional fixed notice the
 * adapter delivers on its own send path (pairing confirmations, refusals,
 * limits — never a model answer).
 *
 * Order (each step can only stop the message, never widen where it goes):
 *
 *   1. DEDUPE        insert inbound_messages (channel, providerMessageId) —
 *                    a provider retry hits the unique index and is a no-op.
 *   2. SENDER        iMessage: the paired Mac's owner + the owner's contact
 *                    allowlist (groups refused unless opted in). Others: a
 *                    `pair <code>` command pairs; otherwise the
 *                    inbound_channel_links row names the ONE Digby user. An
 *                    unknown sender is never routed anywhere — it gets a
 *                    pairing instruction or silence, per channel.
 *   3. CHANNEL OFF   the user's per-channel switch (inbound_channel_settings).
 *   4. KIDS          the Telegram kid guard verbatim (linkedUserKind —
 *                    fail-CLOSED: only an adult row runs the agent).
 *   5. RATE LIMIT    per sender per channel (rate-limit.ts).
 *   6. THREAD→CHAT   one Digby chat per (user, channel, external thread).
 *                    A deleted / archived / foreign chat is replaced by a new
 *                    one; a GHOST chat refuses (inbound never writes into a
 *                    ghost chat, and the new chats it creates are never ghost).
 *   7. QUEUE         the text is framed as UNTRUSTED (frame.ts) and handed to
 *                    platform.service sendChatMessage with origin 'webhook' —
 *                    THE existing message queue: an idle chat starts a run, a
 *                    busy chat persists to pending_chat_messages and the
 *                    finishing run drains it FIFO. The run's answer comes
 *                    back through inbound-reply.ts (the chat-agent finalize
 *                    calls it for runs whose message carries the frame's ref).
 *
 * No inbound text is stored by this module — the framed message lives only in
 * the chat (where every message lives) and the ledger keeps ids.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { linkedUserKind } from '../telegram/telegram.controller';
import { instancePublicUrl } from '../platform/instance-setup';
import { frameInboundMessage } from './frame';
import { evaluateGroupParticipation, isGroupPrivacyChannel } from './group-privacy';
import { CHANNEL_LABEL, type InboundMessage, type InboundOutcome } from './inbound.types';
import { notices } from './notices';
import {
  isPrivateInboundOwnerMessage,
  PARENT_JOB_STEERING_WINDOW_MS,
  resolveOwnerSteeringTarget,
  tryHandleOwnerConfirmationSteering,
} from './owner-steering';
import { consumePairCode, findLinkedUser, hintOnce, linkIdentity, parsePairCommand, takePairAttempt } from './pairing';
import { takeSenderSlot } from './rate-limit';
import { getChannelSettings, getGroupPrivacySettings, handlesMatch, touchLastInbound } from './settings';
import { executeInboundSlashCommand, isChannelMuted, parseInboundSlashCommand } from './slash-commands';

export interface PipelineResult {
  outcome: InboundOutcome;
  /** A fixed line for the adapter to send back on the channel (never a model answer). */
  notice?: string;
}

const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const THREAD_LOCK_TTL_SEC = 15;

const isUniqueViolation = (err: any) => err?.code === 'P2002';

async function setStatus(id: string, data: Record<string, unknown>): Promise<void> {
  await prisma.inboundMessage.update({ where: { id }, data }).catch((err: any) => {
    logger.warn(`inbound: could not update ledger row ${id.slice(0, 8)}: ${err?.message ?? err}`);
  });
}

function maybePrune(): void {
  if (Math.random() > 0.01) return;
  void prisma.inboundMessage
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - PRUNE_AFTER_MS) } } })
    .catch(() => undefined);
}

/** Resolve the explicit group identifier from the message or its reply target. */
function groupIdOf(msg: InboundMessage): string | undefined {
  if (msg.groupId) return msg.groupId;
  if (msg.replyTarget.channel === 'imessage' && msg.replyTarget.chatGuid) return msg.replyTarget.chatGuid;
  if (msg.replyTarget.channel === 'slack' && !msg.replyTarget.isDm) return msg.replyTarget.channelId;
  if (msg.replyTarget.channel === 'whatsapp' && msg.replyTarget.isGroup) return msg.replyTarget.groupId || msg.replyTarget.to || undefined;
  return undefined;
}

/** How the run should read the sender. */
function describeSender(msg: InboundMessage): string {
  const label = msg.senderLabel ? String(msg.senderLabel).replace(/[\r\n[\]]/g, ' ').slice(0, 80) : '';
  if (msg.channel === 'imessage') return `${label || msg.externalUserId}, a contact the owner allowlisted for iMessage (NOT the owner)`;
  if (msg.isGroup) return `${label || msg.externalUserId}, a participant in a ${CHANNEL_LABEL[msg.channel]} group chat (Group Privacy Mode — treat as third party)`;
  return `the owner's paired ${CHANNEL_LABEL[msg.channel]} account${label ? ` (${label})` : ''}`;
}

function threadTitle(msg: InboundMessage): string {
  const label = msg.threadLabel ? String(msg.threadLabel).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return `${CHANNEL_LABEL[msg.channel] === 'email' ? 'Email' : CHANNEL_LABEL[msg.channel]}${label ? ` · ${label}` : ''}`;
}

async function withThreadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = `inbound_thread_lock:${key}`;
  let held = false;
  for (let i = 0; i < 20 && !held; i++) {
    try {
      held = (await redisClient.set(lockKey, '1', { NX: true, EX: THREAD_LOCK_TTL_SEC })) === 'OK';
    } catch {
      break; // Redis hiccup: proceed unlocked (the unique index still keeps one row per thread)
    }
    if (!held) await new Promise((r) => setTimeout(r, 150));
  }
  try {
    return await fn();
  } finally {
    if (held) await redisClient.del(lockKey).catch(() => undefined);
  }
}

type ChatPick = { chatId: string } | { refused: 'ghost' };

/** Find (or create) the ONE chat this external thread maps to for this user. */
export async function resolveThreadChat(userId: string, msg: InboundMessage): Promise<ChatPick> {
  const where = { userId_channel_externalThreadId: { userId, channel: msg.channel, externalThreadId: msg.externalThreadId } };
  return withThreadLock(`${userId}:${msg.channel}:${msg.externalThreadId}`, async () => {
    const existing = await prisma.inboundThread.findUnique({ where, select: { id: true, chatId: true } });
    if (existing) {
      const chat = await prisma.crossModelChat.findUnique({
        where: { id: existing.chatId },
        select: { id: true, userId: true, ghostMode: true, archivedAt: true },
      });
      if (chat && chat.userId === userId && !chat.archivedAt) {
        if (chat.ghostMode) return { refused: 'ghost' as const };
        await prisma.inboundThread.update({ where: { id: existing.id }, data: { lastInboundAt: msg.receivedAt } }).catch(() => undefined);
        return { chatId: chat.id };
      }
    }
    // A new chat: never ghost (createChat's default), filed like any chat the user creates.
    const { createChat } = await import('../platform/platform.service');
    const chat = await createChat({ userId, title: threadTitle(msg) });
    await prisma.inboundThread.upsert({
      where,
      create: { userId, channel: msg.channel, externalThreadId: msg.externalThreadId, chatId: chat.id, lastInboundAt: msg.receivedAt },
      update: { chatId: chat.id, lastInboundAt: msg.receivedAt },
    });
    return { chatId: chat.id };
  });
}

function unknownSenderNotice(msg: InboundMessage): Promise<string | undefined> {
  const policy = msg.unknownSenderPolicy ?? 'ignore';
  if (policy === 'ignore') return Promise.resolve(undefined);
  if (policy === 'always') return Promise.resolve(notices.pairingInstruction(msg.channel));
  return hintOnce(msg.channel, msg.externalUserId).then((first) => (first ? notices.pairingInstruction(msg.channel) : undefined));
}

/** Resolve who the message belongs to (or why nobody). */
async function resolveSender(
  msg: InboundMessage,
  inboundId: string,
): Promise<{ userId: string; verifiedOwner: boolean } | PipelineResult> {
  if (msg.channel === 'imessage') {
    const owner = msg.ownerUserId;
    if (!owner) return { outcome: { status: 'refused', reason: 'not_allowlisted' } };
    const settings = await getChannelSettings(owner, 'imessage');
    if (!settings.enabled) return { outcome: { status: 'disabled' } };
    if (!settings.allowlist.some((e) => handlesMatch(e.handle, msg.externalUserId))) {
      return { outcome: { status: 'refused', reason: 'not_allowlisted' } };
    }
    // iMessage inbound contacts are third-party allowlisted senders, NEVER the verified owner.
    return { userId: owner, verifiedOwner: false };
  }

  const code = parsePairCommand(msg.text);
  if (code) {
    if (!(await takePairAttempt(msg.channel, msg.externalUserId))) {
      await setStatus(inboundId, { status: 'refused' });
      return { outcome: { status: 'pairing_failed' }, notice: notices.pairThrottled() };
    }
    const userId = await consumePairCode(msg.channel, code);
    if (!userId) {
      await setStatus(inboundId, { status: 'refused' });
      return { outcome: { status: 'pairing_failed' }, notice: notices.pairFailed(msg.channel) };
    }
    // A child account cannot mint a code (the mint route rejects children); re-check anyway.
    const kind = await linkedUserKind(userId);
    if (kind !== 'adult') {
      await setStatus(inboundId, { status: 'refused', userId });
      return { outcome: { status: 'refused', reason: kind === 'child' ? 'child' : kind }, notice: kind === 'child' ? notices.kid(msg.channel) : notices.unavailable(msg.channel) };
    }
    await linkIdentity({ channel: msg.channel, userId, externalUserId: msg.externalUserId, displayName: msg.senderLabel });
    await setStatus(inboundId, { status: 'paired', userId });
    void import('../langgraph/integration-status-cache')
      .then((m) => m.invalidateIntegrationStatusCache(userId))
      .catch(() => undefined);
    logger.info(`inbound: paired ${msg.channel} identity to userId=${userId}`);
    return { outcome: { status: 'paired', userId }, notice: notices.paired(msg.channel) };
  }

  const link = await findLinkedUser(msg.channel, msg.externalUserId);
  if (!link) {
    await setStatus(inboundId, { status: 'ignored' });
    const notice = await unknownSenderNotice(msg);
    return { outcome: { status: 'unknown_sender', hinted: !!notice }, ...(notice ? { notice } : {}) };
  }
  const settings = await getChannelSettings(link.userId, msg.channel);
  if (!settings.enabled) {
    await setStatus(inboundId, { status: 'ignored', userId: link.userId });
    const first = await hintOnce(msg.channel, `disabled:${msg.externalUserId}`);
    return { outcome: { status: 'disabled' }, ...(first ? { notice: notices.disabled(msg.channel) } : {}) };
  }
  void prisma.inboundChannelLink.update({ where: { id: link.linkId }, data: { lastInboundAt: msg.receivedAt } }).catch(() => undefined);
  return { userId: link.userId, verifiedOwner: true };
}

export async function processInbound(msg: InboundMessage): Promise<PipelineResult> {
  // 1. Dedupe — the ledger row doubles as the reply route.
  let inboundId: string;
  try {
    const row = await prisma.inboundMessage.create({
      data: {
        channel: msg.channel,
        providerMessageId: String(msg.providerMessageId).slice(0, 300),
        status: 'received',
        receivedAt: msg.receivedAt,
        replyTarget: msg.replyTarget as any,
      },
      select: { id: true },
    });
    inboundId = row.id;
  } catch (err: any) {
    if (isUniqueViolation(err)) return { outcome: { status: 'duplicate' } };
    logger.warn(`inbound: ledger insert failed for ${msg.channel}: ${err?.message ?? err}`);
    return { outcome: { status: 'failed', error: 'ledger' }, notice: notices.failed() };
  }
  maybePrune();

  // 2–3. Sender → user (or why not).
  const sender = await resolveSender(msg, inboundId);
  if (!('userId' in sender)) {
    if (sender.outcome.status === 'refused' || sender.outcome.status === 'disabled') {
      await setStatus(inboundId, { status: sender.outcome.status === 'disabled' ? 'ignored' : 'refused' });
    }
    return sender;
  }
  const { userId, verifiedOwner } = sender;

  // 4. Kids — the Telegram guard, fail-closed.
  const kind = await linkedUserKind(userId);
  if (kind !== 'adult') {
    await setStatus(inboundId, { status: 'refused', userId });
    logger.info(`inbound: not running the agent for ${msg.channel} (userId=${userId}, ${kind})`);
    const notice = msg.channel === 'imessage' || msg.channel === 'email' || msg.isGroup
      ? undefined // never answer a third party / mail sender / group chat with account state
      : kind === 'child' ? notices.kid(msg.channel) : kind === 'missing' ? notices.unlinked(msg.channel) : notices.unavailable(msg.channel);
    return { outcome: { status: 'refused', reason: kind }, ...(notice ? { notice } : {}) };
  }

  // 4b. G19 — Strict Group Privacy Mode gate (fail-closed across all channels).
  // Default OFF; explicit allowlist required for iMessage/WhatsApp (and enforced
  // whenever non-empty on Slack/Telegram); explicit mention / wake-word locked ON.
  const isGroup = msg.isGroup === true;
  const resolvedGroupId = isGroup ? groupIdOf(msg) : undefined;
  if (isGroup) {
    const groupSettings = await getGroupPrivacySettings(userId);
    const channelGroupCfg = isGroupPrivacyChannel(msg.channel) ? groupSettings[msg.channel] : null;
    const decision = evaluateGroupParticipation({
      channel: msg.channel,
      isGroup: true,
      groupId: resolvedGroupId,
      text: msg.text,
      isPlatformMention: msg.platformMentioned === true,
      isChild: kind !== 'adult',
      settings: channelGroupCfg,
    });
    if (!decision.allowed) {
      await setStatus(inboundId, { status: 'refused', userId });
      const reason =
        decision.reason === 'child_account'
          ? 'child'
          : decision.reason === 'group_not_allowlisted'
            ? 'group_not_allowlisted'
            : decision.reason === 'mention_required'
              ? 'group_no_mention'
              : 'group';
      return { outcome: { status: 'refused', reason } };
    }
  }

  // 5. Per-sender rate limit.
  const slot = await takeSenderSlot(msg.channel, msg.externalUserId);
  if (!slot.ok) {
    await setStatus(inboundId, { status: 'rate_limited', userId });
    return { outcome: { status: 'rate_limited' }, ...(slot.notify && msg.channel !== 'imessage' ? { notice: notices.rateLimited() } : {}) };
  }

  if (!msg.text.trim() && !(msg.attachments?.length)) {
    await setStatus(inboundId, { status: 'ignored', userId });
    return { outcome: { status: 'empty' } };
  }

  // 5a. Cross-channel slash commands (/resume, /branch, /stop, /mute, /model, /sethome, /status)
  //     and zero-token harness-level mute drop for verified owners.
  //     Slash commands always pierce an active mute so /mute off and /status keep working.
  if (verifiedOwner && !isGroup) {
    const threadKeyForCmd = msg.externalThreadId;
    const slashCmd = msg.text.trim() ? parseInboundSlashCommand(msg.text) : null;
    if (slashCmd) {
      const cmdRes = await executeInboundSlashCommand(
        {
          userId,
          channel: msg.channel,
          externalThreadId: threadKeyForCmd,
          threadLabel: msg.threadLabel,
          replyTarget: msg.replyTarget,
          nowMs: msg.receivedAt.getTime(),
        },
        slashCmd,
      );
      await setStatus(inboundId, {
        status: 'replied',
        userId,
        ...(cmdRes.chatId ? { chatId: cmdRes.chatId } : {}),
        repliedAt: new Date(),
      });
      void touchLastInbound(userId, msg.channel, msg.receivedAt);
      return {
        outcome: { status: 'command', command: slashCmd.name, ...(cmdRes.chatId ? { chatId: cmdRes.chatId } : {}) },
        notice: cmdRes.reply,
      };
    }
    if (await isChannelMuted(userId, msg.channel, threadKeyForCmd, msg.receivedAt.getTime())) {
      await setStatus(inboundId, { status: 'ignored', userId });
      return { outcome: { status: 'muted' } };
    }
  }

  // 5b. Phase 2D (G13) — Verified-owner private DM steering (pending approvals & parent job steering).
  // Strict privacy fence: ONLY verified paired owners on a private 1:1 DM or private direct email.
  // Never fires on Slack channels, Discord guilds, group chats, or third-party iMessage contacts,
  // and never bypasses a ghost-chat refusal on an existing mapped thread.
  const privateOwnerDm = isPrivateInboundOwnerMessage(msg, verifiedOwner);
  let steeredChat: { chatId: string; title: string } | null = null;
  if (privateOwnerDm && msg.text.trim()) {
    const existingThread = await prisma.inboundThread
      .findUnique({
        where: { userId_channel_externalThreadId: { userId, channel: msg.channel, externalThreadId: msg.externalThreadId } },
        select: { chatId: true, lastInboundAt: true },
      })
      .catch(() => null);
    let currentThreadChatId: string | null = null;
    let currentThreadHasActiveContext = false;
    if (existingThread) {
      const mappedChat = await prisma.crossModelChat
        .findUnique({
          where: { id: existingThread.chatId },
          select: { id: true, userId: true, ghostMode: true, archivedAt: true },
        })
        .catch(() => null);
      if (mappedChat && mappedChat.userId === userId && !mappedChat.archivedAt) {
        if (mappedChat.ghostMode) {
          await setStatus(inboundId, { status: 'refused', userId });
          return { outcome: { status: 'refused', reason: 'ghost' }, notice: notices.ghost(msg.channel) };
        }
        currentThreadChatId = mappedChat.id;
        currentThreadHasActiveContext =
          !!existingThread.lastInboundAt &&
          Date.now() - existingThread.lastInboundAt.getTime() <= PARENT_JOB_STEERING_WINDOW_MS;
      }
    }

    const steeringCtx = {
      userId,
      channel: msg.channel,
      verifiedOwner: true,
      isPrivateDm: true,
      isPublic: msg.isPublic,
      isGroup: msg.isGroup,
    };

    if (!(msg.attachments?.length)) {
      const confSteer = await tryHandleOwnerConfirmationSteering({
        ctx: steeringCtx,
        text: msg.text,
      }).catch((err: any) => {
        logger.warn(`inbound: owner confirmation steering failed for ${msg.channel} userId=${userId}: ${err?.message ?? err}`);
        return { handled: false as const };
      });
      if (confSteer.handled) {
        await setStatus(inboundId, {
          status: 'replied',
          userId,
          ...(confSteer.chatId ? { chatId: confSteer.chatId } : {}),
          repliedAt: new Date(),
        });
        void touchLastInbound(userId, msg.channel, msg.receivedAt);
        return {
          outcome: {
            status: 'steered',
            action: confSteer.action,
            ...(confSteer.confirmationId ? { confirmationId: confSteer.confirmationId } : {}),
            ...(confSteer.chatId ? { chatId: confSteer.chatId } : {}),
          },
          notice: confSteer.reply,
        };
      }
    }

    const parentTarget = await resolveOwnerSteeringTarget({
      ctx: steeringCtx,
      text: msg.text,
      currentThreadChatId,
      currentThreadHasActiveContext,
    }).catch((err: any) => {
      logger.warn(`inbound: owner parent steering failed for ${msg.channel} userId=${userId}: ${err?.message ?? err}`);
      return null;
    });
    if (parentTarget) {
      steeredChat = { chatId: parentTarget.chatId, title: parentTarget.title };
    }
  }

  // 6. Thread → chat (or steered parent chat).
  let chatId: string;
  if (steeredChat) {
    chatId = steeredChat.chatId;
  } else {
    let pick: ChatPick;
    try {
      pick = await resolveThreadChat(userId, msg);
    } catch (err: any) {
      logger.warn(`inbound: thread→chat failed for ${msg.channel} userId=${userId}: ${err?.message ?? err}`);
      await setStatus(inboundId, { status: 'failed', userId });
      return { outcome: { status: 'failed', error: 'chat' }, notice: notices.failed() };
    }
    if ('refused' in pick) {
      await setStatus(inboundId, { status: 'refused', userId });
      return { outcome: { status: 'refused', reason: 'ghost' }, ...(msg.channel === 'imessage' ? {} : { notice: notices.ghost(msg.channel) }) };
    }
    chatId = pick.chatId;
  }

  // 7. Frame + the existing queue.
  const content = frameInboundMessage({
    inboundId,
    channel: msg.channel,
    text: msg.text,
    senderDescription: describeSender(msg),
    attachments: msg.attachments,
    ...(msg.forwardedHint ? { forwardedHint: msg.forwardedHint } : {}),
    isPublic: isGroup ? true : msg.isPublic,
    isGroup,
    ...(resolvedGroupId ? { groupId: resolvedGroupId } : {}),
    fromThirdParty: isGroup || msg.channel === 'imessage',
    ...(steeredChat && !isGroup ? { steeredChatTitle: steeredChat.title } : {}),
  });
  // The ledger row must say 'queued' BEFORE the run can finish (a fast run's
  // finalize claims the reply off status 'queued').
  await setStatus(inboundId, { status: 'queued', userId, chatId });
  let delivery: 'started' | 'queued' | 'coding' = 'started';
  try {
    const { sendChatMessage } = await import('../platform/platform.service');
    const result: any = await sendChatMessage({ userId, chatId, content, origin: { kind: 'webhook' } });
    delivery = result?.profile === 'coding' || result?.delivery === 'steer' ? 'coding' : typeof result?.position === 'number' ? 'queued' : 'started';
  } catch (err: any) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    await setStatus(inboundId, { status: 'failed' });
    logger.warn(`inbound: queue refused ${msg.channel} message for chat ${chatId.slice(0, 8)} (${status}): ${err?.message ?? err}`);
    return { outcome: { status: 'failed', error: String(status) }, notice: status === 409 ? notices.busy() : notices.failed() };
  }
  void touchLastInbound(userId, msg.channel, msg.receivedAt);
  if (delivery === 'coding') {
    // The coding harness has its own finalize (no inbound reply hook) — point the sender at the session instead.
    await setStatus(inboundId, { status: 'replied', repliedAt: new Date() });
    // Clean URLs only (2026-10-14): the chat lives at `/?chatId=` — never a /crossmodel page link.
    const base = instancePublicUrl();
    return { outcome: { status: 'queued', inboundId, chatId, delivery, ...(steeredChat ? { steeredTitle: steeredChat.title } : {}) }, notice: notices.coding(base ? `${base}/?chatId=${encodeURIComponent(chatId)}` : `chat ${chatId.slice(0, 8)}`) };
  }
  return { outcome: { status: 'queued', inboundId, chatId, delivery, ...(steeredChat ? { steeredTitle: steeredChat.title } : {}) } };
}

