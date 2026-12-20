/**
 * SUP-3 — who (if anyone) acts on a channel message. ONE place decides, so
 * only one agent ever answers a given message.
 *
 *   No agent bound to the channel → FALLBACK: the AGT-2 path decides (a paired
 *   person's own Digby answers their @Digby; plain messages are ignored).
 *
 *   MENTION (the message names the bot):
 *     1. a NAMED mention ("@Digby Ana: …", "@Ana …") picks that agent;
 *     2. else the thread's current claimant continues;
 *     3. else one bound agent, or the best-matching one by responsibilities
 *        (one utility-model call), or the channel's watch agent, or the
 *        oldest binding.
 *     The thread is claimed for that agent (a named mention takes the claim
 *     over). Other agents stay quiet.
 *
 *   THREAD REPLY without a mention → FOLLOW-UP, only when the thread's
 *     claimant has already replied there, within the quiet period (the claim's
 *     TTL, refreshed by each reply), under the per-thread turn cap, and the
 *     message is not addressed to someone else (it names another person).
 *     The run may still answer NO_REPLY.
 *
 *   TOP-LEVEL message without a mention → WATCH, only when one agent watches
 *     the channel: triage (rate-limited per channel) decides reply / offer /
 *     none; a reply or an offer spends the channel's hourly watch budget. The
 *     run may still answer NO_REPLY. Thread replies in threads nobody claimed
 *     are never watched.
 *
 * Requesters: when a binding lists allowedRequesters, only they and the owner
 * can mention the agent or continue its threads (identity.mayRequest). Every
 * acting path inserts the ledger row FIRST (dedupe), so a provider retry — or
 * a Slack mention delivered twice — never spends triage or a turn twice.
 */

import logger from '../../../utils/logger';
import type { UtilityChatFn } from '../action-rules/content-check';
import { bindingLabel, channelKey, CHANNEL_LIMITS } from './channel-binding';
import { claimThread, countFollowTurn, getThreadClaim, takeChannelSenderSlot, takeTriageSlot, takeWatchSlot } from './channel-claims';
import type { ChannelEvent, TeammateKind } from './channel-events';
import { dispatchToAgent, insertLedgerRow, loadBoundAgents, setLedger, type BoundAgent } from './channel-dispatch';
import { describeSender, mayRequest } from './channel-identity';
import { offerToTakeWork } from './channel-offers';
import { postInThread } from './channel-post';
import { matchNamedAgent, pickAgentForMention, triageWatched } from './channel-triage';
import { threadClaimKey } from './channel-thread';

export type RouteOutcome =
  | { status: 'fallback' }
  | { status: 'ignored'; why: string }
  | { status: 'duplicate' }
  | { status: 'dispatched'; agentId: string; kind: TeammateKind; chatId?: string }
  | { status: 'offered'; agentId: string }
  | { status: 'quiet'; agentId: string; why: string }
  | { status: 'failed'; why: string };

export interface RouterDeps {
  utilityChat?: UtilityChatFn;
}
let injected: RouterDeps = {};
/** Tests only. */
export function __setChannelRouterDepsForTests(d: RouterDeps | null): void {
  injected = d ?? {};
}

/** The ledger key for a channel message: the AGT-2 Slack key (`T:C:ts`), so both paths dedupe each other. */
export function providerMessageIdFor(ev: Pick<ChannelEvent, 'provider' | 'workspaceId' | 'channelId' | 'messageId'>): string {
  return ev.provider === 'slack' ? `${ev.workspaceId}:${ev.channelId}:${ev.messageId}` : `${ev.channelId}:${ev.messageId}`;
}

function placeOf(agent: BoundAgent, ev: ChannelEvent): string {
  return agent.binding.channelName ? bindingLabel(agent.binding) : ev.channelLabel ? `${ev.provider === 'slack' ? 'Slack' : 'Microsoft Teams'} ${ev.channelLabel}` : bindingLabel(agent.binding);
}

async function dispatch(agent: BoundAgent, ev: ChannelEvent, kind: TeammateKind, inboundId: string): Promise<RouteOutcome> {
  const r = await dispatchToAgent({
    agent,
    thread: { provider: ev.provider, workspaceId: ev.workspaceId, channelId: ev.channelId, threadKey: ev.threadKey },
    route: ev.reply,
    place: placeOf(agent, ev),
    kind,
    text: ev.text,
    senderDescription: await describeSender(agent, ev.provider, ev.workspaceId, ev.senderId, ev.senderLabel),
    receivedAt: ev.receivedAt,
    attachments: ev.attachments,
    inboundId,
  });
  if (r.status === 'queued') return { status: 'dispatched', agentId: agent.id, kind, chatId: r.chatId };
  if (r.status === 'duplicate') return { status: 'duplicate' };
  return { status: 'failed', why: r.status === 'refused' ? `refused:${r.reason}` : r.reason };
}

export async function routeChannelEvent(ev: ChannelEvent): Promise<RouteOutcome> {
  let agents: BoundAgent[];
  try {
    agents = await loadBoundAgents(ev.provider, ev.workspaceId, ev.channelId);
  } catch (err: any) {
    // Bindings unreadable: behave as before SUP-3 (AGT-2 answers a paired person's own @Digby; nothing else acts).
    logger.warn(`channel-agents: could not read bindings for a ${ev.provider} channel: ${err?.message ?? err}`);
    return { status: 'fallback' };
  }
  if (!agents.length) return { status: 'fallback' };
  const claimKey = threadClaimKey(ev.provider, ev.workspaceId, ev.channelId, ev.threadKey);
  const watcher = agents.find((a) => a.binding.mode === 'watch') ?? null;

  // ── Mentions ──
  if (ev.mentionsBot) {
    const claim = await getThreadClaim(claimKey);
    let agent: BoundAgent | null = matchNamedAgent(ev.text, agents);
    if (!agent && claim) agent = agents.find((a) => a.id === claim.agentId) ?? null;
    if (!agent) {
      const picked = await pickAgentForMention(agents, ev.text, injected.utilityChat ? { utilityChat: injected.utilityChat } : {});
      agent = agents.find((a) => a.id === picked) ?? watcher ?? agents[0];
    }
    if (!(await mayRequest(agent, ev.provider, ev.workspaceId, ev.senderId))) return { status: 'ignored', why: 'requester not allowed' };
    if (!(await takeChannelSenderSlot(ev.provider, ev.workspaceId, ev.senderId))) return { status: 'ignored', why: 'sender rate limit' };
    const inboundId = await insertLedgerRow(ev.provider, providerMessageIdFor(ev), ev.receivedAt);
    if (inboundId === 'duplicate') return { status: 'duplicate' };
    if (!inboundId) return { status: 'failed', why: 'ledger' };
    await claimThread(claimKey, agent.id);
    const out = await dispatch(agent, ev, 'mention', inboundId);
    if (out.status === 'dispatched' && agent.status !== 'active') {
      // Fixed copy — no model text: say why nothing comes back yet.
      await postInThread(ev.reply, `${agent.name} is paused right now. It will pick this up when its owner resumes it.`).catch(() => null);
    }
    return out;
  }

  // ── Follow-ups in a claimed thread ──
  if (ev.isThreadReply) {
    const claim = await getThreadClaim(claimKey);
    if (!claim || !claim.replied) return { status: 'ignored', why: 'thread not followed' };
    const agent = agents.find((a) => a.id === claim.agentId);
    if (!agent) return { status: 'ignored', why: 'claimant no longer bound' };
    if (ev.mentionsOthers) return { status: 'ignored', why: 'addressed to someone else' };
    if (claim.followTurns >= CHANNEL_LIMITS.followMaxTurns) return { status: 'ignored', why: 'follow-up cap reached' };
    if (!ev.text.trim() && !ev.attachments?.length) return { status: 'ignored', why: 'empty' };
    if (!(await mayRequest(agent, ev.provider, ev.workspaceId, ev.senderId))) return { status: 'ignored', why: 'requester not allowed' };
    if (!(await takeChannelSenderSlot(ev.provider, ev.workspaceId, ev.senderId))) return { status: 'ignored', why: 'sender rate limit' };
    const inboundId = await insertLedgerRow(ev.provider, providerMessageIdFor(ev), ev.receivedAt);
    if (inboundId === 'duplicate') return { status: 'duplicate' };
    if (!inboundId) return { status: 'failed', why: 'ledger' };
    await countFollowTurn(claimKey, claim);
    return dispatch(agent, ev, 'follow', inboundId);
  }

  // ── Watch ──
  if (!watcher) return { status: 'ignored', why: 'nobody watches this channel' };
  if (!ev.text.trim()) return { status: 'ignored', why: 'empty' };
  const inboundId = await insertLedgerRow(ev.provider, providerMessageIdFor(ev), ev.receivedAt);
  if (inboundId === 'duplicate') return { status: 'duplicate' };
  if (!inboundId) return { status: 'failed', why: 'ledger' };
  const chKey = channelKey(watcher.binding);
  if (!(await takeTriageSlot(chKey))) {
    await setLedger(inboundId, { status: 'ignored' });
    return { status: 'quiet', agentId: watcher.id, why: 'triage budget spent' };
  }
  const verdict = await triageWatched(
    { agent: watcher, text: ev.text, offerWork: watcher.binding.offerWork },
    injected.utilityChat ? { utilityChat: injected.utilityChat } : {},
  );
  if (verdict.action === 'none') {
    await setLedger(inboundId, { status: 'ignored' });
    return { status: 'quiet', agentId: watcher.id, why: verdict.judged ? 'not relevant' : 'triage unavailable' };
  }
  if (!(await takeWatchSlot(chKey))) {
    await setLedger(inboundId, { status: 'rate_limited' });
    return { status: 'quiet', agentId: watcher.id, why: 'watch budget spent' };
  }
  if (verdict.action === 'offer') {
    const r = await offerToTakeWork({ agent: watcher, ev, summary: verdict.summary, inboundId });
    if (r.status === 'offered') return { status: 'offered', agentId: watcher.id };
    return { status: 'quiet', agentId: watcher.id, why: `offer ${r.status}` };
  }
  await claimThread(claimKey, watcher.id);
  return dispatch(watcher, ev, 'watch', inboundId);
}

/** routeChannelEvent, never throwing (webhook handlers call it after their ACK). */
export async function routeChannelEventSafe(ev: ChannelEvent): Promise<RouteOutcome> {
  try {
    return await routeChannelEvent(ev);
  } catch (err: any) {
    logger.warn(`channel-agents: routing a ${ev.provider} message failed: ${err?.message ?? err}`);
    return { status: 'failed', why: 'error' };
  }
}

