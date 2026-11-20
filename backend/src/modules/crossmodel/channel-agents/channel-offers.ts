/**
 * SUP-3 — "I can take this": a watching agent offers to take a task, and the
 * owner (or someone they chose) accepts with one click.
 *
 * POST: triage (channel-triage.ts) said a watched message is a task squarely
 * within the agent's responsibilities and the binding allows offers. The
 * offer line ("I can take this — <triage's one-line summary>") is model
 * written, so it goes through SUP-1 public_post FIRST (the content check plus
 * the owner's and the agent's rules); anything but `allow` means no offer is
 * posted. The offer carries Take it / Not now buttons (Slack Block Kit,
 * Teams Adaptive Card). Its record (chagent:offer:<id>, 72 h) keeps ids only;
 * the offered text rides in the button payload.
 *
 * CLICK: the provider request is verified first (Slack signature / Bot
 * Framework JWT — the controllers). Then:
 *   - the offer must exist, match the channel it was clicked in, and its agent
 *     must still be live and still bound there;
 *   - ONLY the owner or one of the binding's allowedRequesters may decide —
 *     anyone else is told so (privately on Slack) and the offer stays open;
 *   - ONE decision per offer (SET NX); later clicks are told it was answered;
 *   - ACCEPT = a SUP-2 hand-off into the agent's THREAD chat for that thread
 *     (channel-safe, like every channel run; framed untrusted — the click is
 *     who asked, not what the run may do), the thread is claimed for the
 *     agent, the offer message is replaced with "<agent> is on it", and the
 *     work links back to the thread; the answer is posted in the thread
 *     (through SUP-1 again).
 *   - A click never confirms a pending approval: it only starts a run.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { auditNamedAgent } from '../named-agents/named-agent-ops';
import { bindingLabel, CHANNEL_LIMITS, type ChannelProvider } from './channel-binding';
import { claimThread, decideOffer, loadOffer, storeOffer } from './channel-claims';
import type { ChannelEvent } from './channel-events';
import { dispatchToAgent, loadBoundAgents, setLedger, type BoundAgent } from './channel-dispatch';
import { isAgentOwner, isOwnerOrAllowed } from './channel-identity';
import { postOffer } from './channel-post';
import { slackMessageLink } from './slack-teammate';
import { threadClaimKey } from './channel-thread';

export function offerLine(summary: string): string {
  const s = String(summary ?? '').replace(/\s+/g, ' ').trim().slice(0, CHANNEL_LIMITS.offerSummaryMax).replace(/[.\s]+$/, '');
  return s ? `I can take this — ${s}.` : 'I can take this — it looks like something I handle.';
}

export type OfferPostResult = { status: 'offered'; offerId: string } | { status: 'held' } | { status: 'failed' };

/** Post an offer for a watched message (the router already spent the channel's watch budget). */
export async function offerToTakeWork(input: { agent: BoundAgent; ev: ChannelEvent; summary: string; inboundId: string }): Promise<OfferPostResult> {
  const { agent, ev } = input;
  const line = offerLine(input.summary);
  // SUP-1 public_post on the model-written line. The agent's home chat carries its own rules.
  const tool = ev.provider === 'slack' ? 'slack_post_message' : 'teams_post_channel_message';
  const args = ev.provider === 'slack' ? { channel: ev.channelId, text: line, thread_ts: ev.threadKey } : { channelId: ev.channelId, text: line, replyToMessageId: ev.messageId };
  const { evaluateActionRules } = await import('../action-rules/action-gate');
  const evaluation = await evaluateActionRules({ userId: agent.ownerId, sessionId: agent.homeChatId ?? '', machineTriggered: true }, tool, args, 'allow');
  if (evaluation.decision !== 'allow') {
    await setLedger(input.inboundId, { status: 'held', userId: agent.ownerId });
    await auditNamedAgent(agent.ownerId, 'agent.offer_held', { agentId: agent.id, provider: ev.provider, place: bindingLabel(agent.binding) });
    return { status: 'held' };
  }
  const offerId = randomUUID();
  const stored = await storeOffer({
    id: offerId, agentId: agent.id, ownerId: agent.ownerId, bindingId: agent.binding.id, provider: ev.provider,
    workspaceId: ev.workspaceId, channelId: ev.channelId, threadKey: ev.threadKey, messageId: ev.messageId,
    route: ev.reply, createdAt: new Date().toISOString(),
  });
  if (!stored) {
    await setLedger(input.inboundId, { status: 'failed', userId: agent.ownerId });
    return { status: 'failed' };
  }
  const posted = await postOffer(ev.reply, { offerId, line, task: ev.text, persona: { name: agent.name, emoji: agent.emoji } });
  if (posted === null) {
    await setLedger(input.inboundId, { status: 'failed', userId: agent.ownerId });
    return { status: 'failed' };
  }
  await setLedger(input.inboundId, { status: 'replied', userId: agent.ownerId, repliedAt: new Date() });
  await auditNamedAgent(agent.ownerId, 'agent.offer_posted', { agentId: agent.id, provider: ev.provider, place: bindingLabel(agent.binding), offerId });
  return { status: 'offered', offerId };
}

export interface OfferClick {
  provider: ChannelProvider;
  offerId: string;
  decision: 'accept' | 'decline';
  /** The offered text from the button payload (untrusted). */
  task: string;
  workspaceId: string;
  channelId: string;
  /** The clicker: Slack member id / Teams Entra object id. */
  userId: string;
  userLabel: string;
}

export type OfferClickOutcome =
  | { status: 'accepted'; agentId: string; chatId: string; message: string }
  | { status: 'declined'; agentId: string; message: string }
  | { status: 'refused'; message: string }
  | { status: 'expired'; message: string }
  | { status: 'failed'; message: string };

/**
 * Decide an offer. The returned `message` is what the provider shows: for
 * accepted / declined it REPLACES the offer; for refused / expired / failed it
 * is told to the clicker only (where the provider can).
 */
export async function handleOfferClick(click: OfferClick): Promise<OfferClickOutcome> {
  const offer = await loadOffer(click.offerId);
  if (!offer || offer.provider !== click.provider || offer.workspaceId !== click.workspaceId || offer.channelId !== click.channelId) {
    return { status: 'expired', message: 'This offer has expired. Mention the agent to ask it again.' };
  }
  const agent = (await loadBoundAgents(offer.provider, offer.workspaceId, offer.channelId)).find((a) => a.id === offer.agentId) ?? null;
  if (!agent) return { status: 'expired', message: 'That agent is no longer in this channel.' };
  if (!(await isOwnerOrAllowed(agent, click.provider, click.workspaceId, click.userId))) {
    return { status: 'refused', message: `Only ${agent.name}'s owner, or people they chose, can hand it work here.` };
  }
  if (!(await decideOffer(offer.id, click.decision === 'accept' ? 'accepted' : 'declined'))) {
    return { status: 'expired', message: 'Someone already answered this offer.' };
  }
  const label = String(click.userLabel ?? '').replace(/\s+/g, ' ').slice(0, 80) || 'a teammate';
  if (click.decision === 'decline') {
    await auditNamedAgent(agent.ownerId, 'agent.offer_declined', { agentId: agent.id, provider: offer.provider, place: bindingLabel(agent.binding), offerId: offer.id });
    return { status: 'declined', agentId: agent.id, message: `${agent.name} will leave this one — not now, said ${label}.` };
  }
  const byOwner = await isAgentOwner(agent, click.provider, click.workspaceId, click.userId);
  await claimThread(threadClaimKey(offer.provider, offer.workspaceId, offer.channelId, offer.threadKey), agent.id);
  const result = await dispatchToAgent({
    agent,
    thread: { provider: offer.provider, workspaceId: offer.workspaceId, channelId: offer.channelId, threadKey: offer.threadKey },
    route: offer.route,
    place: bindingLabel(agent.binding),
    kind: 'offer',
    text: click.task || '(The offered message was not carried with the click — ask in the thread what is needed.)',
    senderDescription: `the channel message ${agent.name} offered to take; accepted by ${label} (${byOwner ? "the agent's owner" : 'someone the owner allowed to hand it work'})`,
    receivedAt: new Date(),
    providerMessageId: `offer:${offer.id}`,
    threadLink: offer.provider === 'slack' ? slackMessageLink(offer.channelId, offer.messageId) : null,
  });
  if (result.status !== 'queued') {
    logger.warn(`channel-agents: accepted offer ${offer.id.slice(0, 8)} could not be handed off (${result.status})`);
    return { status: 'failed', message: `${agent.name} could not start on this just now. Mention it in the thread to try again.` };
  }
  await prisma.namedAgent.updateMany({ where: { id: agent.id, ownerId: agent.ownerId }, data: { lastHandoffAt: new Date() } }).catch(() => undefined);
  await auditNamedAgent(agent.ownerId, 'agent.offer_accepted', { agentId: agent.id, chatId: result.chatId, provider: offer.provider, place: bindingLabel(agent.binding), offerId: offer.id, byOwner });
  return {
    status: 'accepted',
    agentId: agent.id,
    chatId: result.chatId,
    message: `${agent.name} is on it — accepted by ${label}. ${agent.status === 'active' ? 'It will reply in this thread.' : 'It is paused right now and will start when its owner resumes it.'}`,
  };
}
