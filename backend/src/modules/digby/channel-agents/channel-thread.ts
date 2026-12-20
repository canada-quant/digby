/**
 * SUP-3 — the key an agent's channel THREAD chat is filed under.
 *
 * Agent threads reuse AGT-2's inbound_threads table ("one Digby chat per
 * external thread"): the row belongs to the AGENT'S OWNER, `channel` is the
 * provider ('slack' | 'teams') and `externalThreadId` is
 *
 *     agent:<agentId>:<workspaceId>:<channelId>:<threadKey>
 *
 * so each agent has its OWN chat per thread (two agents in one thread never
 * share a chat or a history), and the AGT-2 keys (`T…:C…:ts`, never starting
 * with `agent:`) cannot collide with it. A chat with such a row is a CHANNEL
 * chat: every run in it is channel-safe (named-agent-runtime.ts).
 *
 * Teams channel ids contain ':' (19:…@thread.tacv2) — the agent id, the
 * workspace id and the thread key never do, so the parse takes the first two
 * fields and the last one and leaves the channel id in the middle.
 *
 * Pure leaf.
 */

import type { ChannelProvider } from './channel-binding';

export const AGENT_THREAD_PREFIX = 'agent:';

export interface AgentThreadRef {
  agentId: string;
  workspaceId: string;
  channelId: string;
  /** Slack: the thread root's ts. Teams: the root message id. */
  threadKey: string;
}

export function agentThreadKey(t: AgentThreadRef): string {
  return `${AGENT_THREAD_PREFIX}${t.agentId}:${t.workspaceId}:${t.channelId}:${t.threadKey}`;
}

export function parseAgentThreadKey(raw: unknown): AgentThreadRef | null {
  const s = typeof raw === 'string' ? raw : '';
  if (!s.startsWith(AGENT_THREAD_PREFIX)) return null;
  const rest = s.slice(AGENT_THREAD_PREFIX.length);
  const a = rest.indexOf(':');
  if (a <= 0) return null;
  const b = rest.indexOf(':', a + 1);
  const z = rest.lastIndexOf(':');
  if (b <= a + 1 || z <= b + 1 || z === rest.length - 1) return null;
  return { agentId: rest.slice(0, a), workspaceId: rest.slice(a + 1, b), channelId: rest.slice(b + 1, z), threadKey: rest.slice(z + 1) };
}

/** The claim key of one external thread (shared by every agent bound to the channel). */
export function threadClaimKey(provider: ChannelProvider, workspaceId: string, channelId: string, threadKey: string): string {
  return `${provider}:${workspaceId}:${channelId}:${threadKey}`;
}
