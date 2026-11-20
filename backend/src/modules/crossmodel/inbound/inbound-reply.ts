/**
 * AGT-2 — the run's answer goes back on the channel the message came from.
 *
 * Called by the chat-agent finalize (chat-agent.service, next to the
 * run_completed hook emission) for every finished, non-cancelled webhook-origin
 * run on a chat. It acts only when the run's message carries the inbound
 * frame's `[INBOUND ref=<id>]` marker (frame.ts) — any other run is a no-op.
 *
 * Safety, in order:
 *   1. CLAIM: one atomic status flip queued → replying on the ledger row,
 *      scoped to the run's OWN chat and user. A rerun, a duplicate finalize or
 *      a forged ref in another chat claims nothing, so nobody is answered
 *      twice and no answer can be routed to another account's thread.
 *   2. GHOST: a chat that became a ghost chat after the message arrived keeps
 *      its answer — ghost content never leaves for an external platform.
 *   3. SUP-1: a reply into a PUBLIC Slack channel / Discord server channel
 *      runs evaluateActionRules as slack_post_message / discord_send_message
 *      (category public_post: the content check — secret scan, PII, the
 *      publish judge — plus the user's own rules). An iMessage reply goes out
 *      AS the owner to a third party, so it is gated as imessage_send
 *      (category messages). Anything but `allow` holds the answer in Digby
 *      and the channel gets a fixed "needs your review" line instead.
 *   4. SEND through the channel's own path; the ledger records replied /
 *      held / failed, and the Discord interaction token is scrubbed.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { emailReply } from './channels/email';
import { discordReply } from './channels/discord';
import { slackPostMessage } from './channels/slack';
import { whatsappSend } from './channels/whatsapp';
import { inboundRefOf } from './frame';
import type { ReplyTarget } from './inbound.types';
import { notices } from './notices';

export type ReplyOutcome = 'skipped' | 'sent' | 'held' | 'failed';

/** The SUP-1 tool + args a reply is judged as, or null when it needs no gate (a DM back to the owner). */
export function replyGate(target: ReplyTarget, text: string): { tool: string; args: Record<string, unknown> } | null {
  if (target.channel === 'slack' && !target.isDm) {
    return { tool: 'slack_post_message', args: { channel: target.channelId, text, ...(target.threadTs ? { thread_ts: target.threadTs } : {}) } };
  }
  if (target.channel === 'discord' && target.isGuild) {
    return { tool: 'discord_send_message', args: { channelId: target.channelId, text } };
  }
  if (target.channel === 'imessage') return { tool: 'imessage_send', args: { to: target.to, text } };
  return null;
}

async function sendOnChannel(target: ReplyTarget, text: string, chatId: string): Promise<boolean> {
  switch (target.channel) {
    case 'slack':
      return slackPostMessage({ channelId: target.channelId, threadTs: target.threadTs || undefined }, text);
    case 'discord':
      return discordReply(target, text);
    case 'whatsapp':
      return whatsappSend(target, text);
    case 'email':
      return emailReply(target, text, chatId);
    case 'imessage': {
      if (!target.to) return false; // group chats are forwarded, never answered
      const { agentBroker } = await import('../imessage/agent-link');
      await agentBroker.dispatch(target.agentId, 'send_message', { to: target.to, text: text.slice(0, 8000) }, 20_000, { capability: 'imessage' });
      return true;
    }
    default:
      return false;
  }
}

/** Send a fixed notice on a reply target (pairing / refusal lines from the pipeline). Never throws. */
export async function sendNotice(target: ReplyTarget, text: string): Promise<boolean> {
  try {
    if (target.channel === 'imessage') return false; // never message a third party with account state
    return await sendOnChannel(target, text, '');
  } catch (err: any) {
    logger.warn(`inbound: notice on ${target.channel} failed: ${err?.message ?? err}`);
    return false;
  }
}

function scrubbed(target: ReplyTarget): ReplyTarget {
  return target.channel === 'discord' ? { ...target, interactionToken: '' } : target;
}

export async function deliverInboundReplyForRun(args: {
  chatId: string;
  userId: string | null;
  message: string;
  finalText: string;
}): Promise<ReplyOutcome> {
  const ref = inboundRefOf(args.message);
  if (!ref || !args.userId) return 'skipped';
  const claimed = await prisma.inboundMessage.updateMany({
    where: { id: ref, chatId: args.chatId, userId: args.userId, status: 'queued' },
    data: { status: 'replying' },
  });
  if (claimed.count !== 1) return 'skipped';
  const row = await prisma.inboundMessage.findUnique({ where: { id: ref }, select: { replyTarget: true } });
  // SUP-3: an agent working as a teammate in a Slack / Teams channel — its
  // row carries a TeammateReplyTarget; channel-reply.ts posts in the thread
  // (quiet / SUP-1 gate / held → inbox) and finishes the ledger row itself.
  if (row?.replyTarget && typeof row.replyTarget === 'object' && 'teammate' in (row.replyTarget as object)) {
    const { isTeammateTarget } = await import('../channel-agents/channel-events');
    if (isTeammateTarget(row.replyTarget)) {
      const { deliverTeammateReply } = await import('../channel-agents/channel-reply');
      const r = await deliverTeammateReply({ ref, chatId: args.chatId, userId: args.userId, finalText: args.finalText, target: row.replyTarget });
      return r === 'quiet' ? 'skipped' : r;
    }
  }
  const target = row?.replyTarget as ReplyTarget | null | undefined;
  if (!target || typeof target !== 'object' || !('channel' in target)) {
    await prisma.inboundMessage.update({ where: { id: ref }, data: { status: 'failed' } }).catch(() => undefined);
    return 'failed';
  }
  const finish = (status: 'replied' | 'held' | 'failed') => prisma.inboundMessage
    .update({ where: { id: ref }, data: { status, ...(status === 'replied' ? { repliedAt: new Date() } : {}), replyTarget: scrubbed(target) as any } })
    .catch(() => undefined);

  try {
    const chat = await prisma.crossModelChat.findUnique({ where: { id: args.chatId }, select: { ghostMode: true } });
    if (!chat || chat.ghostMode) {
      await finish('held');
      return 'held';
    }
    const text = String(args.finalText ?? '').trim() || notices.noAnswer();
    const gate = replyGate(target, text);
    if (gate) {
      const { evaluateActionRules } = await import('../action-rules/action-gate');
      const evaluation = await evaluateActionRules(
        { userId: args.userId, sessionId: args.chatId, machineTriggered: true },
        gate.tool,
        gate.args,
        'allow',
      );
      if (evaluation.decision !== 'allow') {
        logger.info(`inbound: ${target.channel} reply held for review in chat ${args.chatId.slice(0, 8)} (${evaluation.source}: ${(evaluation.triggeredBy ?? '').slice(0, 160)})`);
        if (target.channel !== 'imessage') await sendOnChannel(target, notices.held(), args.chatId).catch(() => false);
        await finish('held');
        return 'held';
      }
    }
    const ok = await sendOnChannel(target, text, args.chatId);
    await finish(ok ? 'replied' : 'failed');
    return ok ? 'sent' : 'failed';
  } catch (err: any) {
    logger.warn(`inbound: reply on ${target.channel} for chat ${args.chatId.slice(0, 8)} failed: ${err?.message ?? err}`);
    await finish('failed');
    return 'failed';
  }
}
