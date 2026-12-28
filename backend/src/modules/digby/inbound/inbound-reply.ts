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
 *      (category public_post: the user's own rules, the admin's floors, and —
 *      when the admin's policy turns it on — the content check with the
 *      publish judge). An iMessage reply goes out AS the owner to a third
 *      party, so it is gated as imessage_send (category messages). Anything
 *      but `allow` holds the answer in Digby and the channel gets a fixed
 *      "needs your review" line instead.
 *   3b. PRIVATE PORT (B1, tighten-only): production keeps the SUP-1 content
 *      check OFF by default (action-gate.ts — "a post with no rule behaves as
 *      today"), but an inbound public reply has no "today": it is model
 *      output a bot posts in a shared channel. So the DETERMINISTIC half of
 *      the content check (content-check.ts scanPublicContent — the shared
 *      secret scanner plus payment card / SSN / IBAN / phone patterns; no
 *      model call, zero latency) ALWAYS runs on a public reply and any
 *      finding holds it. It can only hold, never send what the rules held.
 *   4. SEND through the channel's own path — the text through the OUTBOUND
 *      credential scrub first (every channel, DMs included), and an iMessage
 *      against the owner's daily iMessage send cap; the ledger records
 *      replied / held / failed, and the Discord interaction token is scrubbed.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { redactOutboundSecrets } from '../platform/secret-scan';
import { emailReply } from './channels/email';
import { discordReply } from './channels/discord';
import { homeassistantReply } from './channels/homeassistant';
import { matrixSendMessage } from './channels/matrix';
import { signalSendMessage } from './channels/signal';
import { slackPostMessage } from './channels/slack';
import { whatsappSend } from './channels/whatsapp';
import { inboundRefOf, steeredTitleOf } from './frame';
import type { ReplyTarget } from './inbound.types';
import { notices } from './notices';
import {
  classifyDeadDeliveryError,
  clearDeadTarget,
  deadTargetIdOfReplyTarget,
  isDeadTarget,
  peekDeadTarget,
  markDeadTarget,
} from './slash-commands';

export type ReplyOutcome = 'skipped' | 'sent' | 'held' | 'failed';

/** The SUP-1 tool + args a reply is judged as, or null when it needs no gate (a DM back to the owner). */
export function replyGate(target: ReplyTarget, text: string): { tool: string; args: Record<string, unknown> } | null {
  if (target.channel === 'slack' && !target.isDm) {
    return { tool: 'slack_post_message', args: { channel: target.channelId, text, ...(target.threadTs ? { thread_ts: target.threadTs } : {}) } };
  }
  if (target.channel === 'discord' && target.isGuild) {
    return { tool: 'discord_send_message', args: { channelId: target.channelId, text } };
  }
  if (target.channel === 'signal' && target.groupId) {
    return { tool: 'signal_post_group_message', args: { groupId: target.groupId, text } };
  }
  if (target.channel === 'matrix' && target.isPublic) {
    return { tool: 'matrix_post_room_message', args: { roomId: target.roomId, text } };
  }
  if (target.channel === 'imessage') {
    return {
      tool: 'imessage_send',
      args: {
        to: target.to || target.chatGuid || '',
        ...(target.chatGuid ? { chatGuid: target.chatGuid } : {}),
        text,
      },
    };
  }
  return null;
}

/** A place where everyone in it reads the answer: a Slack channel (not a DM), Discord server channel, or any group chat. */
export function isPublicReplyTarget(target: ReplyTarget): boolean {
  return (
    (target.channel === 'slack' && !target.isDm) ||
    (target.channel === 'discord' && target.isGuild) ||
    (target.channel === 'signal' && Boolean(target.groupId)) ||
    (target.channel === 'matrix' && target.isPublic) ||
    (target.channel === 'imessage' && (target.isGroup === true || !!target.chatGuid)) ||
    (target.channel === 'whatsapp' && target.isGroup === true)
  );
}

async function sendOnChannel(target: ReplyTarget, text: string, chatId: string, userId: string | null): Promise<boolean> {
  switch (target.channel) {
    case 'slack':
      return slackPostMessage({ channelId: target.channelId, threadTs: target.threadTs || undefined }, text);
    case 'discord':
      return discordReply(target, text);
    case 'whatsapp':
      return whatsappSend(target, text);
    case 'email':
      return emailReply(target, text, chatId);
    case 'signal':
      return signalSendMessage(target, text);
    case 'matrix':
      return matrixSendMessage(target, text);
    case 'homeassistant':
      return homeassistantReply(target, text);
    case 'imessage': {
      const chatGuid = typeof target.chatGuid === 'string' ? target.chatGuid.trim() : '';
      if ((!target.to && !chatGuid) || !userId) return false;
      if (target.isGroup && !chatGuid) return false; // fail-closed: group reply must target an explicit chatGuid
      // Private port (B1): an iMessage reply goes out AS the owner, so it
      // shares the owner's daily iMessage send budget with the imessage_send
      // tool (IMESSAGE_SEND_DAILY_CAP) — tighten-only.
      const { imessageSendSlot } = await import('../imessage/imessage-send-cap');
      if (!(await imessageSendSlot(userId)).ok) {
        logger.info(`inbound: iMessage reply for chat ${chatId.slice(0, 8)} not sent — the owner's daily iMessage send cap is reached`);
        return false;
      }
      const { agentBroker } = await import('../imessage/agent-link');
      const payload = chatGuid
        ? { chatGuid, text: text.slice(0, 8000) }
        : { to: target.to, text: text.slice(0, 8000) };
      await agentBroker.dispatch(target.agentId, 'send_message', payload, 20_000, { capability: 'imessage' });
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
    return await sendOnChannel(target, text, '', null);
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
  // SUP-3 (port wave C, public 9aa3dcf / #121): an agent working as a
  // teammate in a Slack / Teams channel — its row carries a
  // TeammateReplyTarget; channel-reply.ts posts in the thread (quiet / the
  // approval rules + public-post content scan / held → an inbox card) and
  // finishes the ledger row itself. The claim above already ran.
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
    const rawAnswer = String(args.finalText ?? '').trim() || notices.noAnswer();
    const steeredTitle = steeredTitleOf(args.message);
    const text = steeredTitle && !rawAnswer.toLowerCase().includes(steeredTitle.toLowerCase())
      ? `Steered "${steeredTitle}":\n${rawAnswer}`
      : rawAnswer;
    let heldBy: string | null = null;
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
        heldBy = `${evaluation.source}: ${(evaluation.triggeredBy ?? '').slice(0, 160)}`;
      }
    }
    // 3b (tighten-only): the deterministic content scan ALWAYS runs on every
    // public / group reply, whatever the admin's content-check policy says.
    if (!heldBy && isPublicReplyTarget(target)) {
      const { scanPublicContent } = await import('../action-rules/content-check');
      const findings = scanPublicContent(text);
      if (findings.length) heldBy = `content_scan: ${findings.join('; ').slice(0, 160)}`;
    }
    if (heldBy) {
      logger.info(`inbound: ${target.channel} reply held for review in chat ${args.chatId.slice(0, 8)} (${heldBy})`);
      if (target.channel !== 'imessage') await sendOnChannel(target, notices.held(), args.chatId, args.userId).catch(() => false);
      await finish('held');
      return 'held';
    }
    // The OUTBOUND scrub (platform/secret-scan.ts redactOutboundSecrets — the
    // notify_user / send_chat_message rule): an answer leaving for an external
    // platform never carries a credential-shaped value, even to the owner's
    // own DM. Never throws; OUTBOUND_SECRET_REDACT_DISABLED=1 is its switch.
    let outbound = redactOutboundSecrets(text).text;
    // Org DLP egress enforcement on outbound channel replies (fail-closed when active).
    try {
      const { resolveUserOrgDlpPolicy, applyDlpEgress } = await import('../platform/dlp-egress');
      const { orgId, policy } = await resolveUserOrgDlpPolicy(args.userId);
      if (orgId && policy.mode !== 'off') {
        const dlpRes = applyDlpEgress(outbound, policy);
        if (dlpRes.hits.length) {
          logger.info(`inbound: org DLP (${policy.mode}) matched ${dlpRes.hits.map((h) => `${h.category}:${h.count}`).join(', ')} on ${target.channel} reply`, { source: 'dlp' });
        }
        if (dlpRes.action === 'blocked') {
          logger.info(`inbound: ${target.channel} reply held by org DLP in chat ${args.chatId.slice(0, 8)}`);
          if (target.channel !== 'imessage') await sendOnChannel(target, notices.held(), args.chatId, args.userId).catch(() => false);
          await finish('held');
          return 'held';
        }
        if (dlpRes.action === 'redacted') outbound = dlpRes.text;
      }
    } catch (dlpErr: any) {
      logger.warn(`inbound: org DLP check failed for chat ${args.chatId.slice(0, 8)}, holding reply: ${dlpErr?.message ?? dlpErr}`, { source: 'dlp' });
      await finish('held');
      return 'held';
    }
    const deadId = deadTargetIdOfReplyTarget(target);
    // A dead mark only skips sends while it is fresh (DEAD_TARGET_SKIP_WINDOW_MS).
    // Once the window expires isDeadTarget purges the mark and we probe a real
    // send below: success clears the record, failure re-marks it fresh.
    const priorDead = deadId ? peekDeadTarget(target.channel, deadId) : null;
    if (deadId && isDeadTarget(target.channel, deadId)) {
      logger.info(`inbound: skipping ${target.channel} reply to confirmed-dead target ${deadId.slice(0, 24)} for chat ${args.chatId.slice(0, 8)}`);
      await finish('failed');
      return 'failed';
    }
    const wasDeadProbe = Boolean(deadId && priorDead);
    const ok = await sendOnChannel(target, outbound, args.chatId, args.userId);
    if (ok && deadId) clearDeadTarget(target.channel, deadId);
    else if (!ok && deadId && wasDeadProbe) {
      // The probe after an expired mark failed again — re-arm the skip window
      // so the next reply does not hammer the still-dead target.
      markDeadTarget(target.channel, deadId, `probe delivery failed after skip window (${priorDead!.kind})`, priorDead!.kind);
    }
    await finish(ok ? 'replied' : 'failed');
    return ok ? 'sent' : 'failed';
  } catch (err: any) {
    const deadKind = classifyDeadDeliveryError(err);
    const deadId = deadTargetIdOfReplyTarget(target);
    if (deadKind && deadId) {
      markDeadTarget(target.channel, deadId, err?.message ?? String(err), deadKind);
    }
    logger.warn(`inbound: reply on ${target.channel} for chat ${args.chatId.slice(0, 8)} failed: ${err?.message ?? err}`);
    await finish('failed');
    return 'failed';
  }
}
