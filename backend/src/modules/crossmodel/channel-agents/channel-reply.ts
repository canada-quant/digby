/**
 * SUP-3 — a teammate run's answer goes back to its channel thread.
 *
 * inbound-reply.ts (AGT-2) claims the run's ledger row exactly as for any
 * inbound message (queued → replying, scoped to the run's own chat and user)
 * and, when the row's reply target is a TeammateReplyTarget, hands it here.
 * In order:
 *
 *   1. GHOST     a chat that became ghost keeps its answer (nothing leaves).
 *   2. STILL     the agent must still be live and still bound to the channel;
 *      BOUND     a removed binding or a deleted agent keeps the answer in
 *                Digby.
 *   3. QUIET     a watch / follow-up run that answered NO_REPLY (or nothing)
 *                posts nothing — the agent decided it had nothing to add.
 *   4. SUP-1     EVERY public reply is judged as slack_post_message /
 *                teams_post_channel_message (category public_post: the
 *                content check — secret scan, personal-data patterns, the
 *                publish judge — plus the owner's rules and the agent's own
 *                tighten-only rules), as a MACHINE run (nobody is at the
 *                keyboard). Anything but `allow` holds the answer: it becomes
 *                an approval card in the owner's inbox (Confirm posts exactly
 *                that text, through the bot) and the thread gets one fixed
 *                "waiting for review" line.
 *   5. POST      in the thread, signed with the agent's name; the claim is
 *                marked replied (follow-ups are now taken, and the quiet
 *                period restarts); the activity feed records it.
 *
 * Nothing about the text is logged; the ledger keeps the outcome only.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { auditNamedAgent } from '../named-agents/named-agent-ops';
import { CHANNEL_PROVIDER_LABEL, normalizeChannelBindings, bindingLabel } from './channel-binding';
import { isNoReply, type ChannelReplyRoute, type TeammateReplyTarget } from './channel-events';
import { markThreadReplied } from './channel-claims';
import { postInThread } from './channel-post';

export type TeammateReplyOutcome = 'sent' | 'held' | 'quiet' | 'failed';

/** The tool a confirmed held reply executes (confirmations.controller → postHeldChannelReply). */
export const HELD_REPLY_TOOL = 'channel_agent.post_reply';

export const HELD_NOTICE = 'I drafted an answer, but it needs my owner\'s review before I post it here.';
export const NO_ANSWER_NOTICE = 'Sorry — I could not put an answer together just now.';

/** The SUP-1 tool + args a public reply is judged as. Pure. */
export function teammateReplyGate(route: ChannelReplyRoute, text: string): { tool: string; args: Record<string, unknown> } {
  if (route.provider === 'slack') {
    return { tool: 'slack_post_message', args: { channel: route.channelId, text, thread_ts: route.threadTs } };
  }
  return { tool: 'teams_post_channel_message', args: { channelId: route.channelId, text, replyToMessageId: route.replyToId } };
}

async function finishLedger(ref: string, status: 'replied' | 'held' | 'failed' | 'ignored'): Promise<void> {
  await prisma.inboundMessage
    .update({ where: { id: ref }, data: { status, ...(status === 'replied' ? { repliedAt: new Date() } : {}) } })
    .catch(() => undefined);
}

/** Is the agent still live and still bound to the route's channel? */
async function stillBound(target: TeammateReplyTarget): Promise<{ name: string; place: string } | null> {
  const row: any = await prisma.namedAgent.findFirst({
    where: { id: target.teammate.agentId, ownerId: target.teammate.ownerId, archivedAt: null },
    select: { name: true, channelBindings: true },
  });
  if (!row) return null;
  const r = target.route;
  const workspaceId = r.provider === 'slack' ? r.teamId : r.tenantId;
  const b = normalizeChannelBindings(row.channelBindings).find((x) => x.provider === r.provider && x.workspaceId === workspaceId && x.channelId === r.channelId);
  return b ? { name: row.name, place: bindingLabel(b) } : null;
}

export async function deliverTeammateReply(args: {
  ref: string;
  chatId: string;
  userId: string;
  finalText: string;
  target: TeammateReplyTarget;
}): Promise<TeammateReplyOutcome> {
  const { ref, chatId, target } = args;
  const t = target.teammate;
  // The ledger row is the OWNER's (inbound-reply claimed it with this run's user); belt and braces.
  if (args.userId !== t.ownerId) {
    await finishLedger(ref, 'failed');
    return 'failed';
  }
  try {
    const chat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { ghostMode: true, namedAgentId: true } });
    if (!chat || chat.ghostMode || chat.namedAgentId !== t.agentId) {
      await finishLedger(ref, 'held');
      return 'held';
    }
    const bound = await stillBound(target);
    if (!bound) {
      await finishLedger(ref, 'held');
      return 'held';
    }
    const raw = String(args.finalText ?? '').trim();
    if (isNoReply(raw)) {
      if (t.silentOk) {
        await finishLedger(ref, 'ignored');
        return 'quiet';
      }
    }
    const text = isNoReply(raw) ? NO_ANSWER_NOTICE : raw;
    const gate = teammateReplyGate(target.route, text);
    const { evaluateActionRules } = await import('../action-rules/action-gate');
    const evaluation = await evaluateActionRules({ userId: t.ownerId, sessionId: chatId, machineTriggered: true }, gate.tool, gate.args, 'allow');
    if (evaluation.decision !== 'allow') {
      await stageHeldReply({ ownerId: t.ownerId, chatId, target, text, triggeredBy: evaluation.triggeredBy ?? evaluation.findings?.join('; ') ?? undefined, place: bound.place, agentName: bound.name });
      await postInThread(target.route, HELD_NOTICE, t.persona).catch(() => null);
      await finishLedger(ref, 'held');
      await auditNamedAgent(t.ownerId, 'agent.channel_reply_held', { agentId: t.agentId, chatId, provider: target.route.provider, kind: t.kind });
      return 'held';
    }
    const posted = await postInThread(target.route, text, t.persona);
    if (posted === null) {
      await finishLedger(ref, 'failed');
      return 'failed';
    }
    await finishLedger(ref, 'replied');
    await markThreadReplied(t.claimKey, t.agentId);
    await auditNamedAgent(t.ownerId, 'agent.channel_replied', { agentId: t.agentId, chatId, provider: target.route.provider, kind: t.kind, place: bound.place });
    return 'sent';
  } catch (err: any) {
    logger.warn(`channel-agents: reply for chat ${chatId.slice(0, 8)} failed: ${err?.message ?? err}`);
    await finishLedger(ref, 'failed');
    return 'failed';
  }
}

/**
 * Stage a held reply as an approval card in the owner's inbox. Its args are
 * the route (ids only) and the exact text; Confirm posts THAT text through the
 * bot (postHeldChannelReply), never anything the model writes later.
 */
async function stageHeldReply(input: { ownerId: string; chatId: string; target: TeammateReplyTarget; text: string; triggeredBy?: string; place: string; agentName: string }): Promise<void> {
  try {
    const { registerPendingConfirmation } = await import('../../digby/platform/pending-confirmations');
    const preview = input.text.replace(/\s+/g, ' ').slice(0, 600);
    await registerPendingConfirmation({
      sessionId: input.chatId,
      userId: input.ownerId,
      tool: HELD_REPLY_TOOL,
      args: { route: input.target.route, teammate: input.target.teammate, text: input.text.slice(0, 8_000) },
      summary: `Post ${input.agentName}'s reply in ${input.place} (in the thread): ${preview}${input.text.length > 600 ? '…' : ''}`,
      origin: 'machine',
      ...(input.triggeredBy ? { triggeredBy: input.triggeredBy.slice(0, 300) } : {}),
    });
  } catch (err: any) {
    logger.warn(`channel-agents: could not stage the held reply for chat ${input.chatId.slice(0, 8)}: ${err?.message ?? err}`);
  }
}

/**
 * The owner confirmed a held reply in their inbox: post the STAGED text in the
 * staged thread — provided the agent is still live and still bound there.
 * Called by confirmations.controller with the consumed row's stored args.
 */
export async function postHeldChannelReply(ownerId: string, args: any): Promise<string> {
  const target: TeammateReplyTarget | null = args?.route && args?.teammate ? { channel: args.route.provider, route: args.route, teammate: args.teammate } : null;
  if (!target || target.teammate.ownerId !== ownerId) throw new Error('This approval does not belong to one of your agents.');
  const bound = await stillBound(target);
  if (!bound) throw new Error('That agent is no longer in the channel, so the reply was not posted.');
  const text = String(args?.text ?? '').trim();
  if (!text) throw new Error('Nothing to post.');
  const posted = await postInThread(target.route, text, target.teammate.persona);
  if (posted === null) throw new Error(`${CHANNEL_PROVIDER_LABEL[target.route.provider]} did not accept the reply. Try again later.`);
  await markThreadReplied(target.teammate.claimKey, target.teammate.agentId);
  await auditNamedAgent(ownerId, 'agent.channel_replied', { agentId: target.teammate.agentId, provider: target.route.provider, kind: target.teammate.kind, place: bound.place, approved: true });
  return `Posted ${bound.name}'s reply in ${bound.place}.`;
}
