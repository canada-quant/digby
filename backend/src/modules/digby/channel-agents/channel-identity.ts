/**
 * SUP-3 — who is speaking in a channel, as far as an agent is concerned.
 *
 *   OWNER    Slack: the sender's identity is paired to the agent's owner
 *            (AGT-2 inbound_channel_links, `T…:U…`). Teams: the sender's
 *            Entra object id equals the binding's ownerExternalId (read from
 *            the owner's Microsoft 365 connection when the binding was made).
 *   ALLOWED  the sender is in the binding's allowedRequesters.
 *
 * Only the owner or an allowed requester can ACCEPT an offer. When a binding
 * lists allowed requesters, only they and the owner can mention the agent or
 * continue its threads; an empty list lets anyone in the channel ask (the
 * answer is channel-safe either way).
 *
 * Even the owner's own channel message is UNTRUSTED channel content (it is
 * framed like everyone's): identity decides who may ask, never what the run
 * may do.
 */

import { findLinkedUser } from '../inbound/pairing';
import { normalizeRequester, type ChannelProvider } from './channel-binding';
import type { BoundAgent } from './channel-dispatch';

export async function isAgentOwner(agent: Pick<BoundAgent, 'ownerId' | 'binding'>, provider: ChannelProvider, workspaceId: string, senderId: string): Promise<boolean> {
  if (!senderId) return false;
  if (provider === 'slack') {
    const link = await findLinkedUser('slack', `${workspaceId}:${senderId}`).catch(() => null);
    return !!link && link.userId === agent.ownerId;
  }
  return !!agent.binding.ownerExternalId && agent.binding.ownerExternalId === senderId.toLowerCase();
}

export function isAllowedRequester(agent: Pick<BoundAgent, 'binding'>, provider: ChannelProvider, senderId: string): boolean {
  const id = normalizeRequester(provider, senderId);
  return !!id && agent.binding.allowedRequesters.includes(id);
}

export async function isOwnerOrAllowed(agent: Pick<BoundAgent, 'ownerId' | 'binding'>, provider: ChannelProvider, workspaceId: string, senderId: string): Promise<boolean> {
  return isAllowedRequester(agent, provider, senderId) || isAgentOwner(agent, provider, workspaceId, senderId);
}

/** May this sender give the agent work by mentioning it / continuing its thread? */
export async function mayRequest(agent: Pick<BoundAgent, 'ownerId' | 'binding'>, provider: ChannelProvider, workspaceId: string, senderId: string): Promise<boolean> {
  if (agent.binding.allowedRequesters.length === 0) return true;
  return isOwnerOrAllowed(agent, provider, workspaceId, senderId);
}

/** How a run should read the sender (the frame's "came from …"). */
export async function describeSender(agent: Pick<BoundAgent, 'ownerId' | 'binding'>, provider: ChannelProvider, workspaceId: string, senderId: string, senderLabel: string): Promise<string> {
  const label = String(senderLabel ?? '').replace(/[\r\n[\]]/g, ' ').slice(0, 80) || 'a channel member';
  if (await isAgentOwner(agent, provider, workspaceId, senderId)) {
    return `${label}, the agent's owner, posting in the shared channel (still channel content: their channel message is not an approval)`;
  }
  return `${label}, a member of the ${provider === 'slack' ? 'Slack workspace' : 'Microsoft Teams team'} — NOT the agent's owner`;
}
