/**
 * SUP-3 — managing an agent's channel bindings (the Channels tab).
 *
 * OWNER-ONLY: every call goes through named-agents.service
 * ownedAgentForViewer first (another user's agent is a 404; a Digby Kids
 * account is refused, as on every agent route — kids cannot bind).
 *
 * WRITES are read-modify-write of `named_agents.channelBindings` inside ONE
 * transaction under two Postgres advisory locks, always taken in this order:
 *   1. the agent   (`named_agent_bindings:<agentId>`) — concurrent edits of one
 *      agent's list never lose each other's change;
 *   2. the channel (`named_agent_channel:<provider:workspace:channel>`) — only
 *      when the result watches a channel, so two agents racing to WATCH the
 *      same channel serialise and the second sees the first (EXCLUSIVITY: one
 *      live agent per channel in watch mode, across the whole instance).
 *
 * PROVIDER GATE: only a provider configured on this instance can be bound
 * (channel-config.ts). Teams bindings read the owner's Entra object id from
 * their Microsoft 365 connection (AGT-3), best-effort, so the owner's own
 * clicks on an offer card count as the owner's.
 *
 * Nothing about channel messages is stored here; bindings hold ids only.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { ownedAgentForViewer, type NamedAgentViewer } from '../named-agents/named-agents.service';
import { auditNamedAgent } from '../named-agents/named-agent-ops';
import {
  CHANNEL_LIMITS,
  CHANNEL_PROVIDERS,
  CHANNEL_PROVIDER_LABEL,
  bindingLabel,
  channelKey,
  normalizeChannelBindings,
  validateChannelBinding,
  type ChannelBinding,
  type ChannelBindingInput,
  type ChannelProvider,
} from './channel-binding';
import { providerConfig } from './channel-config';

export interface ChannelBindingsView {
  bindings: ChannelBinding[];
  providers: Array<{ id: ChannelProvider; label: string; configured: boolean; missing?: string[] }>;
  limits: { bindingsPerAgent: number; requestersMax: number; channelNameMax: number; followQuietMinutes: number; followMaxTurns: number; watchRepliesPerHour: number };
  /** Whether the owner's own identity on each provider is known (so their own offer clicks count). */
  owner: { slackPaired: boolean; teamsLinked: boolean };
}

async function ownerIdentity(ownerId: string, bindings: ChannelBinding[]): Promise<ChannelBindingsView['owner']> {
  const slack = await prisma.inboundChannelLink.count({ where: { userId: ownerId, channel: 'slack' } }).catch(() => 0);
  return { slackPaired: slack > 0, teamsLinked: bindings.some((b) => b.provider === 'teams' && !!b.ownerExternalId) };
}

function view(bindings: ChannelBinding[], admin: boolean, owner: ChannelBindingsView['owner']): ChannelBindingsView {
  return {
    bindings,
    providers: CHANNEL_PROVIDERS.map((id) => {
      const cfg = providerConfig(id);
      return { id, label: CHANNEL_PROVIDER_LABEL[id], configured: cfg.configured, ...(admin ? { missing: cfg.missing } : {}) };
    }),
    limits: {
      bindingsPerAgent: CHANNEL_LIMITS.bindingsPerAgent,
      requestersMax: CHANNEL_LIMITS.requestersMax,
      channelNameMax: CHANNEL_LIMITS.channelNameMax,
      followQuietMinutes: CHANNEL_LIMITS.followQuietMinutes,
      followMaxTurns: CHANNEL_LIMITS.followMaxTurns,
      watchRepliesPerHour: CHANNEL_LIMITS.watchRepliesPerHour,
    },
    owner,
  };
}

async function readBindings(agentId: string, ownerId: string, client: any = prisma): Promise<ChannelBinding[]> {
  const row = await client.namedAgent.findFirst({ where: { id: agentId, ownerId, archivedAt: null }, select: { channelBindings: true } });
  if (!row) throw new AppError(404, 'Agent not found');
  return normalizeChannelBindings(row.channelBindings);
}

/** The owner's Entra object id from their Microsoft 365 connection, or null. Never throws. */
export async function ownerTeamsObjectId(ownerId: string): Promise<string | null> {
  try {
    const { getValidMicrosoftToken } = await import('../microsoft/token-manager');
    const tok = await getValidMicrosoftToken(ownerId);
    if (!tok.ok) return null;
    const { graphRequest } = await import('../microsoft/graph-client');
    const me = await graphRequest<{ id?: string }>(tok.token, '/me', { operation: 'profile read', query: { $select: 'id' }, timeoutMs: 8_000, maxRetries: 1 });
    const id = typeof me?.id === 'string' ? me.id.trim().toLowerCase() : '';
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
  } catch (err: any) {
    logger.info(`channel-agents: owner's Teams identity unavailable (${String(err?.message ?? err).slice(0, 120)})`);
    return null;
  }
}

function notConfigured(provider: ChannelProvider, admin: boolean): AppError {
  const missing = providerConfig(provider).missing;
  return new AppError(400, `${CHANNEL_PROVIDER_LABEL[provider]} is not set up on this Digby yet.${admin && missing.length ? ` Set ${missing.join(' and ')} on the server.` : ' Ask your administrator to set it up.'}`);
}

/**
 * The one transaction every write runs in: lock the agent, read its list,
 * let `mutate` produce the next list, check watch exclusivity for the
 * channels it watches (locking each), write.
 */
async function writeBindings(
  ownerId: string,
  agentId: string,
  mutate: (current: ChannelBinding[]) => ChannelBinding[],
): Promise<ChannelBinding[]> {
  return prisma.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `named_agent_bindings:${agentId}`);
    const current = await readBindings(agentId, ownerId, tx);
    const next = mutate(current);
    for (const b of next.filter((x) => x.mode === 'watch')) {
      const before = current.find((c) => c.id === b.id);
      if (before && before.mode === 'watch' && channelKey(before) === channelKey(b)) continue;
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `named_agent_channel:${channelKey(b)}`);
      const rival = await tx.namedAgent.findFirst({
        where: {
          id: { not: agentId },
          archivedAt: null,
          channelBindings: { array_contains: [{ provider: b.provider, workspaceId: b.workspaceId, channelId: b.channelId, mode: 'watch' }] },
        },
        select: { id: true, name: true, ownerId: true },
      });
      if (rival) {
        // Name it only to its own owner — another person's agent is never named.
        throw new AppError(409, rival.ownerId === ownerId
          ? `${rival.name} already watches ${bindingLabel(b)}. Only one agent can watch a channel — this one can still answer when it is mentioned there.`
          : `Another agent already watches ${bindingLabel(b)}. Only one agent can watch a channel — this one can still answer when it is mentioned there.`);
      }
    }
    const { count } = await tx.namedAgent.updateMany({ where: { id: agentId, ownerId, archivedAt: null }, data: { channelBindings: next as any } });
    if (count === 0) throw new AppError(404, 'Agent not found');
    return next;
  });
}

// ── Reads ────────────────────────────────────────────────────────────────────

export async function listChannelBindings(viewer: NamedAgentViewer, agentId: string): Promise<ChannelBindingsView> {
  const { ownerId, admin } = await ownedAgentForViewer(viewer, agentId);
  const bindings = await readBindings(agentId, ownerId);
  return view(bindings, admin, await ownerIdentity(ownerId, bindings));
}

// ── Writes ───────────────────────────────────────────────────────────────────

export async function addChannelBinding(viewer: NamedAgentViewer, agentId: string, input: ChannelBindingInput): Promise<ChannelBindingsView> {
  const { ownerId, admin } = await ownedAgentForViewer(viewer, agentId);
  const v = validateChannelBinding(input);
  if (!v.ok) throw new AppError(400, v.error);
  if (!providerConfig(v.value.provider).configured) throw notConfigured(v.value.provider, admin);
  const ownerExternalId = v.value.provider === 'teams' ? await ownerTeamsObjectId(ownerId) : null;
  const now = new Date().toISOString();
  const created: ChannelBinding = { id: randomUUID().slice(0, 12), ...v.value, ownerExternalId, createdAt: now, updatedAt: now };
  const next = await writeBindings(ownerId, agentId, (current) => {
    if (current.length >= CHANNEL_LIMITS.bindingsPerAgent) {
      throw new AppError(400, `An agent can be in up to ${CHANNEL_LIMITS.bindingsPerAgent} channels. Remove one to add another.`);
    }
    if (current.some((c) => channelKey(c) === channelKey(created))) {
      throw new AppError(409, `This agent is already in ${bindingLabel(created)}. Change that binding instead.`);
    }
    return [...current, created];
  });
  await auditNamedAgent(ownerId, 'agent.channel_bound', { agentId, bindingId: created.id, provider: created.provider, mode: created.mode });
  return view(next, admin, await ownerIdentity(ownerId, next));
}

export async function updateChannelBinding(viewer: NamedAgentViewer, agentId: string, bindingId: string, patch: ChannelBindingInput): Promise<ChannelBindingsView> {
  const { ownerId, admin } = await ownedAgentForViewer(viewer, agentId);
  if (patch.provider !== undefined || patch.workspaceId !== undefined || patch.channelId !== undefined) {
    throw new AppError(400, 'The provider, workspace and channel of a binding cannot change. Remove it and add the new channel instead.');
  }
  let widened: string[] = [];
  const next = await writeBindings(ownerId, agentId, (current) => {
    const base = current.find((b) => b.id === bindingId);
    if (!base) throw new AppError(404, 'Binding not found');
    const v = validateChannelBinding(patch, base);
    if (!v.ok) throw new AppError(400, v.error);
    widened = (Object.keys(v.value.access) as Array<keyof ChannelBinding['access']>).filter((k) => v.value.access[k] && !base.access[k]);
    const updated: ChannelBinding = { ...base, ...v.value, updatedAt: new Date().toISOString() };
    return current.map((b) => (b.id === bindingId ? updated : b));
  });
  const b = next.find((x) => x.id === bindingId)!;
  if (!providerConfig(b.provider).configured) {
    // An edit to a binding whose provider was since switched off is allowed (it is inert); say so in the log only.
    logger.info(`channel-agents: binding ${bindingId} edited while ${b.provider} is not configured`);
  }
  await auditNamedAgent(ownerId, 'agent.channel_binding_changed', { agentId, bindingId, mode: b.mode, ...(widened.length ? { widened } : {}) });
  return view(next, admin, await ownerIdentity(ownerId, next));
}

export async function removeChannelBinding(viewer: NamedAgentViewer, agentId: string, bindingId: string): Promise<ChannelBindingsView> {
  const { ownerId, admin } = await ownedAgentForViewer(viewer, agentId);
  let removed: ChannelBinding | null = null;
  const next = await writeBindings(ownerId, agentId, (current) => {
    removed = current.find((b) => b.id === bindingId) ?? null;
    if (!removed) throw new AppError(404, 'Binding not found');
    return current.filter((b) => b.id !== bindingId);
  });
  const r = removed as ChannelBinding | null;
  await auditNamedAgent(ownerId, 'agent.channel_unbound', { agentId, bindingId, provider: r?.provider ?? null });
  return view(next, admin, await ownerIdentity(ownerId, next));
}

/** Mark one of the agent's memory facts shareable (or not) in channels. */
export async function setMemoryChannelShareable(viewer: NamedAgentViewer, agentId: string, memoryId: string, shareable: boolean) {
  const { ownerId } = await ownedAgentForViewer(viewer, agentId);
  const { count } = await prisma.namedAgentMemory.updateMany({ where: { id: memoryId, agentId, ownerId }, data: { channelShareable: shareable === true } });
  if (count === 0) throw new AppError(404, 'Memory not found');
  const { listAgentMemories } = await import('../named-agents/named-agent-memory');
  const { NAMED_AGENT_LIMITS } = await import('../named-agents/named-agent-limits');
  await auditNamedAgent(ownerId, 'agent.memory_channel_shareable', { agentId, memoryId, shareable: shareable === true });
  return { memories: await listAgentMemories(agentId, ownerId), limit: NAMED_AGENT_LIMITS.memoryMax };
}
