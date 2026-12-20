/**
 * SUP-3 — `hand_off_to_agent { agent, task }`: an agent hands work to another
 * of the SAME OWNER's named agents. Offered only in named-agent runs
 * (chat-agent.service wires it as a per-run extra tool).
 *
 * WHERE IT LANDS
 *   From the agent's home conversation (or any non-channel chat of it): a
 *   SUP-2 hand-off into the receiver's HOME conversation, sent as an AGENT
 *   message (origin 'agent' — a machine run: the receiver's own approval rules
 *   apply and anything that needs the owner waits in their inbox), queued
 *   behind any run in progress. A PAUSED or STOPPED receiver holds it in its
 *   queue until resumed (the SUP-2 gate) — the tool says so.
 *   From a CHANNEL thread: the work stays in that channel. The receiver must
 *   be bound to the same channel; the task goes into ITS thread chat for the
 *   same thread (channel-safe, framed untrusted), the thread's claim moves to
 *   it, and its answer is posted in the thread. A receiver that is not in the
 *   channel is refused — a channel conversation can never reach an agent's
 *   home conversation (and so the owner's wider tools) this way.
 *
 * LOOP PROTECTION
 *   depth      every hand-off carries `[AGENT HANDOFF from depth chain]`
 *              (channel-frame.ts); depth + 1 may not exceed
 *              CHANNEL_LIMITS.handoffDepthMax (3);
 *   ping-pong  never back to the agent that handed you this, and never to any
 *              agent already in the chain (no cycles), never to yourself;
 *   per run    at most CHANNEL_LIMITS.handoffsPerRun (3) hand-offs per run.
 *   The marker is read only from the run's own message ABOVE its first BEGIN
 *   sentinel, so neither channel content nor a handed-over task body can forge
 *   it.
 *
 * SAME OWNER ONLY: the receiver is looked up among the run owner's live
 * agents; anyone else's agent is "no agent by that name" (no existence leak).
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { auditNamedAgent } from './named-agent-ops';
import { NAMED_AGENT_LIMITS, normalizeNamedAgentStatus } from './named-agent-limits';
import { CHANNEL_LIMITS, bindingLabel, normalizeChannelBindings } from '../channel-agents/channel-binding';
import { frameHomeHandoff, parseHandoffMarker } from '../channel-agents/channel-frame';
import type { ChannelRunContext } from '../channel-agents/channel-runtime';

export const HAND_OFF_TOOL_NAME = 'hand_off_to_agent';

export const HAND_OFF_TOOL_SCHEMA = {
  type: 'function',
  function: {
    name: HAND_OFF_TOOL_NAME,
    description:
      "Hand a piece of work to another of the owner's agents (by its name) when it falls under THAT agent's responsibilities rather than yours. " +
      'Write the task so it stands on its own: what is needed, the context it needs, and where the result should go. ' +
      'It runs as that agent, with its own rules. Do not hand work back to the agent that handed it to you.',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: "The other agent's name (or id)." },
        task: { type: 'string', description: 'The task, self-contained (up to 8,000 characters).' },
      },
      required: ['agent', 'task'],
      additionalProperties: false,
    },
  },
} as const;

export interface HandOffContext {
  ownerId: string;
  fromAgent: { id: string; name: string };
  /** The chat this run is in. */
  chatId: string;
  /** The message that started this run (the hand-off marker is read from it). */
  runMessage: string;
  /** Set when this run is in one of the agent's channel threads. */
  channel: ChannelRunContext | null;
}

const j = (o: unknown) => JSON.stringify(o);
const refuse = (reason: string, message: string) => j({ ok: false, tool: HAND_OFF_TOOL_NAME, reason, message });

interface Candidate { id: string; name: string; emoji: string | null; description: string; instructions: string; status: string; homeChatId: string | null; channelBindings: unknown }

/** The per-run tool (extraTools shape). A fresh one per run — the per-run cap lives in it. */
export function makeHandOffTool(ctx: HandOffContext): { schema: typeof HAND_OFF_TOOL_SCHEMA; execute: (args: any) => Promise<string> } {
  let used = 0;
  return {
    schema: HAND_OFF_TOOL_SCHEMA,
    execute: async (args: any) => {
      try {
        return await handOff(ctx, args, () => used, () => { used += 1; });
      } catch (err: any) {
        logger.warn(`named-agents: hand-off from agent ${ctx.fromAgent.id} failed: ${err?.message ?? err}`);
        return refuse('error', 'The hand-off did not go through. Carry on yourself, or tell the owner.');
      }
    },
  };
}

async function handOff(ctx: HandOffContext, args: any, usedCount: () => number, markUsed: () => void): Promise<string> {
  const want = String(args?.agent ?? '').trim().slice(0, 120);
  const task = String(args?.task ?? '').trim();
  if (!want) return refuse('invalid', 'Say which agent to hand this to.');
  if (!task) return refuse('invalid', 'Write the task to hand over.');
  if (task.length > NAMED_AGENT_LIMITS.handoffMax) return refuse('invalid', `Keep the task under ${NAMED_AGENT_LIMITS.handoffMax.toLocaleString('en-US')} characters.`);
  if (usedCount() >= CHANNEL_LIMITS.handoffsPerRun) {
    return refuse('per_run_cap', `This run already handed off ${CHANNEL_LIMITS.handoffsPerRun} tasks — the most one run may. Finish the rest yourself or tell the owner.`);
  }
  const marker = parseHandoffMarker(ctx.runMessage);
  const depth = (marker?.depth ?? 0) + 1;
  if (depth > CHANNEL_LIMITS.handoffDepthMax) {
    return refuse('depth', `This work has already been handed along ${marker?.depth ?? 0} times — the limit is ${CHANNEL_LIMITS.handoffDepthMax}. Do it yourself or tell the owner.`);
  }
  const chain = [...(marker?.chain ?? []), ctx.fromAgent.id].slice(-10);

  const rows = await prisma.namedAgent.findMany({
    where: { ownerId: ctx.ownerId, archivedAt: null },
    select: { id: true, name: true, emoji: true, description: true, instructions: true, status: true, homeChatId: true, channelBindings: true },
    take: NAMED_AGENT_LIMITS.maxPerUser,
  }) as Candidate[];
  const lc = want.toLowerCase();
  const target = rows.find((r) => r.id === want) ?? rows.find((r) => r.name.trim().toLowerCase() === lc) ?? null;
  const others = rows.filter((r) => r.id !== ctx.fromAgent.id).map((r) => r.name);
  if (!target) {
    return refuse('unknown_agent', others.length
      ? `No agent named "${want}". The owner's other agents are: ${others.join(', ')}.`
      : "No agent by that name — the owner has no other agents.");
  }
  if (target.id === ctx.fromAgent.id) return refuse('self', 'That is you. Do it yourself.');
  if (marker && target.id === marker.fromAgentId) {
    return refuse('ping_pong', `${target.name} just handed this to you — it will not be handed straight back. Do it, or tell the owner what is blocking you.`);
  }
  if (chain.includes(target.id)) return refuse('cycle', `${target.name} already handed this work along — handing it back would go round in circles. Do it, or tell the owner.`);
  const status = normalizeNamedAgentStatus(target.status);

  // ── From a channel thread: the work stays in that channel ──
  if (ctx.channel) {
    const ch = ctx.channel;
    const binding = ch.provider ? normalizeChannelBindings(target.channelBindings).find((b) => b.provider === ch.provider && b.workspaceId === ch.workspaceId && b.channelId === ch.channelId) : undefined;
    if (!ch.provider || !binding) {
      return refuse('not_in_channel', `${target.name} is not in this channel, so work from here cannot go to it. The owner can bind ${target.name} to this channel, or hand it the task in Digby.`);
    }
    const last = await prisma.inboundMessage.findFirst({
      where: { chatId: ctx.chatId, userId: ctx.ownerId },
      orderBy: { createdAt: 'desc' },
      select: { replyTarget: true },
    });
    const { isTeammateTarget } = await import('../channel-agents/channel-events');
    if (!last || !isTeammateTarget(last.replyTarget)) return refuse('no_thread', 'This conversation has no channel thread to hand over.');
    const { dispatchToAgent } = await import('../channel-agents/channel-dispatch');
    const { claimThread } = await import('../channel-agents/channel-claims');
    const { threadClaimKey } = await import('../channel-agents/channel-thread');
    markUsed();
    await claimThread(threadClaimKey(ch.provider, ch.workspaceId, ch.channelId, ch.threadKey), target.id);
    const r = await dispatchToAgent({
      agent: { id: target.id, ownerId: ctx.ownerId, name: target.name, emoji: target.emoji, description: target.description, instructions: target.instructions, status: target.status, homeChatId: target.homeChatId, binding },
      thread: { provider: ch.provider, workspaceId: ch.workspaceId, channelId: ch.channelId, threadKey: ch.threadKey },
      route: last.replyTarget.route,
      place: bindingLabel(binding),
      kind: 'handoff',
      text: task,
      senderDescription: `${ctx.fromAgent.name}, another of the owner's agents, working from this channel thread (its words may carry what channel members said)`,
      receivedAt: new Date(),
      providerMessageId: `handoff:${randomUUID()}`,
      handoff: { fromAgentId: ctx.fromAgent.id, fromAgentName: ctx.fromAgent.name, depth, chain },
    });
    if (r.status !== 'queued') return refuse('not_delivered', `The hand-off to ${target.name} did not go through (${r.status}). Carry on yourself.`);
    await auditNamedAgent(ctx.ownerId, 'agent.handed_to_agent', { agentId: ctx.fromAgent.id, toAgentId: target.id, chatId: ctx.chatId, depth, where: 'channel' });
    return j({
      ok: true, handedTo: target.name, where: `its thread in ${bindingLabel(binding)}`, depth,
      note: `${target.name} now has this thread and will answer in it${status === 'active' ? '' : ' when its owner resumes it (it is paused)'}. Do not answer the same request yourself — a one-line "handing this to ${target.name}" is enough.`,
    });
  }

  // ── From the home conversation: a SUP-2 hand-off into the receiver's home ──
  const { ensureHomeChatFor } = await import('./named-agents.service');
  const homeChatId = await ensureHomeChatFor(ctx.ownerId, target.id);
  if (!homeChatId) return refuse('unknown_agent', `No agent named "${want}".`);
  markUsed();
  const content = frameHomeHandoff({ handoff: { fromAgentId: ctx.fromAgent.id, fromAgentName: ctx.fromAgent.name, depth, chain }, task, toAgentName: target.name });
  const { sendChatMessage } = await import('../../digby/platform/platform.service');
  const res: any = await sendChatMessage({ userId: ctx.ownerId, chatId: homeChatId, content, origin: { kind: 'agent', sourceChatId: ctx.chatId }, delivery: 'queue' });
  await prisma.namedAgent.updateMany({ where: { id: target.id, ownerId: ctx.ownerId }, data: { lastHandoffAt: new Date() } }).catch(() => undefined);
  await auditNamedAgent(ctx.ownerId, 'agent.handed_to_agent', { agentId: ctx.fromAgent.id, toAgentId: target.id, chatId: homeChatId, depth, where: 'home' });
  const queued = status !== 'active' || typeof res?.position === 'number' || res?.delivery === 'queued';
  return j({
    ok: true, handedTo: target.name, where: 'its own conversation', depth,
    delivery: status !== 'active' ? 'held' : queued ? 'queued' : 'started',
    note: status !== 'active'
      ? `${target.name} is ${status}; the task waits in its queue until the owner resumes it.`
      : `${target.name} has it and works on it in its own conversation, with its own rules.`,
  });
}
