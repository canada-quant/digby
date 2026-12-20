/**
 * SUP-6 team agents — what a team agent changes about a RUN.
 *
 * WHERE A COLLABORATOR TALKS TO IT. Each member (manager or collaborator) has
 * their OWN THREAD with the agent: an ordinary chat that the MEMBER owns,
 * carrying crossmodel_chats.namedAgentId (created on their first hand-off or
 * from "Open my conversation"). So a member's run is THAT MEMBER's run:
 *   - attribution  their messages, their chat, their history;
 *   - billing      their message allowance, spend cap and org meters (the
 *                  chat owner) — the run's spend stamp names them (billUserId);
 *   - approvals    their own SUP-1 rules plus the agent's tighten-only rules,
 *                  and cards land in THEIR inbox — except a write on an app the
 *                  owner lent ('owner' identity), which always goes to the
 *                  owner (team-identity.ts);
 *   - privacy      the owner's home conversation, memory and accounts are never
 *                  in it; nobody else reads the member's thread.
 * The agent applies through the same seams as SUP-2 (its responsibilities,
 * tool narrowing, admin-set model, rules), with three differences:
 *   - MEMORY       the APPROVED team learnings only. The agent's private memory
 *                  (written by the owner's runs), the owner's general memory
 *                  (readsUserMemory) and the member's own general memory are
 *                  never read; remember_fact PROPOSES a learning.
 *   - IDENTITY     the per-app identity policy rides the run (team-identity.ts),
 *                  enforced at the tool list and at execution.
 *   - HAND-OFF     no agent → agent hand-off tool (that is the owner's fleet).
 *
 * The access check is the SAME read-time check every route uses
 * (team-access.ts resolveTeamAccess): a removed member, a role change, an
 * unpublish or an archive stops the agent applying from the next run. A ghost
 * chat is never a team thread. Any failure ⇒ null: the member's chat runs as
 * their own plain chat (their own tools, nobody else's) — fail closed.
 */

import prisma from '../../../../config/database';
import { isAdminViewer } from '../../view/view-mode';
import { normalizeAssistantToolGroups } from '../../assistants/assistant-tools';
import { normalizeChannelBindings } from '../../channel-agents/channel-binding';
import { NAMED_AGENT_LIMITS, normalizeNamedAgentStatus } from '../named-agent-limits';
import { resolveTeamAccess, type TeamAccess } from './team-access';
import { effectiveModes, describeTeamIdentity, type TeamIdentityPolicy } from './team-identity';
import { approvedLearningLines, displayNames } from './team-learnings';
import type { TeamRole } from './team-limits';

const AGENT_SELECT = {
  id: true, ownerId: true, name: true, emoji: true, instructions: true, toolGroups: true, model: true, modelSetById: true,
  status: true, channelBindings: true, homeChatId: true, organizationId: true, archivedAt: true,
  owner: { select: { isChild: true } },
} as const;

export interface TeamMemberAgentRow {
  id: string; ownerId: string; name: string; emoji: string | null; instructions: string; toolGroups: unknown;
  model: string | null; modelSetById: string | null; status: string; channelBindings: unknown; homeChatId: string | null;
  organizationId: string | null; archivedAt: Date | null; owner?: { isChild: boolean } | null;
}

/**
 * The team agent a MEMBER's own thread belongs to, with their access — or
 * null (not a member thread, a ghost chat, the owner's own chat, no access).
 * Throws on a read error (callers fail closed).
 */
export async function teamAgentForMemberChat(chatId: string, userId: string): Promise<{ row: TeamMemberAgentRow; access: TeamAccess & { role: 'manager' | 'collaborator' }; ghost: boolean } | null> {
  if (!chatId || !userId) return null;
  const chat = await prisma.crossModelChat.findFirst({ where: { id: chatId, userId }, select: { id: true, namedAgentId: true, ghostMode: true } }) as { id: string; namedAgentId: string | null; ghostMode: boolean } | null;
  if (!chat?.namedAgentId) return null;
  const row = await prisma.namedAgent.findFirst({ where: { id: chat.namedAgentId, archivedAt: null }, select: AGENT_SELECT }) as TeamMemberAgentRow | null;
  if (!row || row.ownerId === userId || row.owner?.isChild) return null;
  const access = await resolveTeamAccess(row, userId);
  if (!access || (access.role !== 'manager' && access.role !== 'collaborator')) return null;
  return { row, access: access as TeamAccess & { role: 'manager' | 'collaborator' }, ghost: chat.ghostMode === true };
}

async function buildPolicy(row: TeamMemberAgentRow, requesterId: string): Promise<TeamIdentityPolicy> {
  const team = await prisma.namedAgentTeam.findUnique({ where: { agentId: row.id }, select: { appIdentities: true } }) as { appIdentities: unknown } | null;
  const names = await displayNames([row.ownerId, requesterId]);
  return {
    agentId: row.id,
    agentName: row.name,
    agentEmoji: row.emoji ?? null,
    ownerId: row.ownerId,
    ownerName: names.get(row.ownerId) ?? 'the owner',
    requesterId,
    requesterName: names.get(requesterId) ?? 'a teammate',
    homeChatId: row.homeChatId ?? null,
    modes: effectiveModes(team?.appIdentities ?? null, row.toolGroups),
    botSlackChannels: normalizeChannelBindings(row.channelBindings).filter((b) => b.provider === 'slack').map((b) => b.channelId),
  };
}

/** A member's identity policy for one agent (the held bot post's Confirm). null = no member access. */
export async function loadTeamIdentityPolicy(agentId: string, requesterId: string): Promise<TeamIdentityPolicy | null> {
  try {
    const row = await prisma.namedAgent.findFirst({ where: { id: agentId, archivedAt: null }, select: AGENT_SELECT }) as TeamMemberAgentRow | null;
    if (!row) return null;
    const access = await resolveTeamAccess(row, requesterId);
    if (!access || (access.role !== 'manager' && access.role !== 'collaborator')) return null;
    return buildPolicy(row, requesterId);
  } catch {
    return null;
  }
}

async function liveAdminModel(row: { model: string | null; modelSetById: string | null }): Promise<string | null> {
  if (!row.model || !row.modelSetById) return null;
  const setter = await prisma.user.findUnique({ where: { id: row.modelSetById }, select: { role: true, email: true, isChild: true, deletedAt: true } });
  return setter && !setter.isChild && !setter.deletedAt && isAdminViewer(setter as any) ? row.model : null;
}

/** What a run of a TEAM agent carries beyond the SUP-2 context. */
export interface TeamRunFacts {
  /** True for a member's own thread (not the owner). */
  member: boolean;
  role: TeamRole;
  /** The per-app identity policy (member runs only). */
  identity: TeamIdentityPolicy | null;
}

/**
 * Load a MEMBER's run in their own thread of a team agent (the SUP-2 loader
 * calls this when the chat is not one of the runner's own agents). Shaped like
 * NamedAgentRunContext. null = not a member thread / no access / any failure.
 */
export async function loadTeamMemberRun(chatId: string, userId: string): Promise<any | null> {
  try {
    const found = await teamAgentForMemberChat(chatId, userId);
    if (!found || found.ghost) return null;
    const { row, access } = found;
    const [policy, learnings, model] = await Promise.all([buildPolicy(row, userId), approvedLearningLines(row.id), liveAdminModel(row)]);
    const team: TeamRunFacts = { member: true, role: access.role, identity: policy };
    return {
      id: row.id,
      namedAgentId: row.id,
      name: row.name,
      emoji: row.emoji ?? null,
      instructions: String(row.instructions ?? '').slice(0, NAMED_AGENT_LIMITS.instructionsMax).trim(),
      knowledgeDocumentIds: [],
      ownerId: row.ownerId,
      toolGroups: normalizeAssistantToolGroups(row.toolGroups),
      model,
      viewerIsOwner: false,
      status: normalizeNamedAgentStatus(row.status),
      channel: null,
      team,
      agent: {
        // Never the agent's private memory, the owner's general memory or the member's own.
        memory: [],
        readsUserMemory: false,
        team: {
          role: access.role,
          orgName: access.organization?.name ?? 'the team',
          ownerName: policy.ownerName,
          requesterName: policy.requesterName,
          learnings,
          identity: describeTeamIdentity(policy),
        },
      },
    };
  } catch {
    return null;
  }
}

/** The owner's own run of a PUBLISHED agent: the approved learnings ride it too (prompt facts). */
export async function ownerTeamFacts(row: { id: string; ownerId: string; organizationId: string | null }): Promise<{ facts: any; team: TeamRunFacts } | null> {
  if (!row.organizationId) return null;
  try {
    const org = await prisma.organization.findUnique({ where: { id: row.organizationId }, select: { name: true, personal: true } }) as { name: string; personal: boolean } | null;
    if (!org || org.personal) return null;
    const [learnings, names] = await Promise.all([approvedLearningLines(row.id), displayNames([row.ownerId])]);
    const ownerName = names.get(row.ownerId) ?? 'you';
    return {
      facts: { role: 'owner', orgName: org.name, ownerName, requesterName: ownerName, learnings, identity: '' },
      team: { member: false, role: 'owner', identity: null },
    };
  } catch {
    return null;
  }
}

/** The agent's tighten-only rules for a MEMBER's run in their thread (null = not a member thread / no access). */
export async function teamRulesForMemberChat(chatId: string, userId: string): Promise<{ name: string; approvalRules: unknown } | null> {
  const found = await teamAgentForMemberChat(chatId, userId);
  if (!found) return null;
  const row = await prisma.namedAgent.findFirst({ where: { id: found.row.id }, select: { name: true, approvalRules: true } }) as { name: string; approvalRules: unknown } | null;
  return row;
}
