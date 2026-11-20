/**
 * SUP-3 — what a run in one of an agent's CHANNEL thread chats is allowed.
 *
 * A chat is a channel chat when its owner has an inbound_threads row keyed
 * `agent:<thisAgentId>:…` pointing at it (channel-thread.ts). Every run in such
 * a chat — whoever started it: a mention, a follow-up, a watched message, an
 * accepted offer, a hand-off, or the owner typing into it in Digby — is
 * CHANNEL-SAFE, because its history is shared-channel content and its answer
 * goes back to the channel:
 *
 *   tools   web search only, plus what the binding's access switches add back,
 *           intersected with the agent's own tool groups
 *           (channel-binding.ts channelRunToolGroups — the always-on base is
 *           narrowed too);
 *   memory  only the agent's facts the owner marked shareable in channels; the
 *           owner's general memory only when the agent reads it AND the
 *           binding's ownerMemory switch is on; the agent never writes memory
 *           from a channel;
 *   prompt  the CHANNEL paragraph (assistant-prompt.ts).
 *
 * FAIL-CLOSED: a read error answers "a channel chat with no access" — never
 * "a normal chat" — so an outage can only narrow a run, never widen it.
 */

import prisma from '../../../config/database';
import { NO_CHANNEL_ACCESS, bindingLabel, isChannelProvider, normalizeChannelBindings, type ChannelAccess, type ChannelBinding, type ChannelProvider } from './channel-binding';
import { AGENT_THREAD_PREFIX, parseAgentThreadKey } from './channel-thread';

export interface ChannelRunContext {
  /** null only when the read failed (fail-closed). */
  provider: ChannelProvider | null;
  workspaceId: string;
  channelId: string;
  threadKey: string;
  /** The binding that still covers this channel (null = removed since, or unreadable ⇒ no access). */
  binding: ChannelBinding | null;
  access: ChannelAccess;
  /** "Slack #general" (copy only). */
  place: string;
}

export const FAIL_CLOSED_CHANNEL: Readonly<ChannelRunContext> = Object.freeze({
  provider: null, workspaceId: '', channelId: '', threadKey: '', binding: null, access: NO_CHANNEL_ACCESS, place: '',
});

/**
 * The channel thread this chat is (for agent `agent`), or null when the chat
 * is not one of its channel threads (its home conversation, say). THROWS on a
 * read error — callers fail closed (FAIL_CLOSED_CHANNEL).
 */
export async function channelContextForChat(
  chatId: string,
  agent: { id: string; ownerId: string; channelBindings?: unknown },
): Promise<ChannelRunContext | null> {
  const row = await prisma.inboundThread.findFirst({
    where: { userId: agent.ownerId, chatId, externalThreadId: { startsWith: `${AGENT_THREAD_PREFIX}${agent.id}:` } },
    select: { channel: true, externalThreadId: true },
  });
  if (!row) return null;
  const ref = parseAgentThreadKey(row.externalThreadId);
  const provider = isChannelProvider(row.channel) ? row.channel : null;
  if (!ref || !provider) return { ...FAIL_CLOSED_CHANNEL };
  const binding = normalizeChannelBindings(agent.channelBindings).find(
    (b) => b.provider === provider && b.workspaceId === ref.workspaceId && b.channelId === ref.channelId,
  ) ?? null;
  return {
    provider,
    workspaceId: ref.workspaceId,
    channelId: ref.channelId,
    threadKey: ref.threadKey,
    binding,
    access: binding ? { ...binding.access } : { ...NO_CHANNEL_ACCESS },
    place: bindingLabel(binding ?? { provider, channelId: ref.channelId, channelName: null }),
  };
}

/** Is this chat one of the agent's channel threads? Fail-closed (true) on a read error. */
export async function isAgentChannelChat(chatId: string, agentId: string, ownerId: string): Promise<boolean> {
  try {
    const n = await prisma.inboundThread.count({
      where: { userId: ownerId, chatId, externalThreadId: { startsWith: `${AGENT_THREAD_PREFIX}${agentId}:` } },
    });
    return n > 0;
  } catch {
    return true;
  }
}
