/**
 * SUP-6 team agents — the Team, Learnings and Analytics surfaces.
 *
 *   publish       the OWNER publishes their agent to a TEAM org they actively
 *                 belong to (never a personal org; never while its home
 *                 conversation is a ghost chat; Digby Kids accounts never).
 *                 Publishing to a different org clears the old grants.
 *   unpublish     the owner, or an admin of that org (org-access
 *                 `agents:manage`). Access ends at once for everyone else.
 *   members       explicit grants (manager / collaborator) — only people who
 *                 are active, adult members of the agent's org. Only the owner
 *                 grants or removes MANAGER, and only after acknowledging what
 *                 a manager can do (their edits steer the owner's runs too); a
 *                 manager manages collaborators. Plus the org-wide default.
 *   identity      per app: user (default) / owner / bot. Only the OWNER turns
 *                 on 'owner' for an app, and only with the warning
 *                 acknowledged; a manager may turn it back off.
 *   learnings     the review queue (team-learnings.ts).
 *   analytics     team-analytics.ts (collaborators: their own numbers only).
 *
 * Every entry point goes through named-agents.service accessRow — the same
 * read-time check as every other route (404 without access, 403 without the
 * capability). Nothing here logs content.
 */

import prisma from '../../../../config/database';
import { AppError } from '../../../../middleware/app-error';
import logger from '../../../../utils/logger';
import { resolveMembership } from '../../org/org-access';
import { accessRow, scopeFor, type NamedAgentViewer } from '../named-agents.service';
import { auditNamedAgent } from '../named-agent-ops';
import { accessCan, unpublishAgent, type TeamAccess } from './team-access';
import { identityModeOptions, identityView, type IdentityAppView } from './team-identity';
import {
  IDENTITY_APPS, TEAM_LIMITS, isIdentityApp, normalizeAppIdentities, normalizeDefaultRole,
  type DefaultRole, type GrantRole, type IdentityApp, type IdentityMode, type TeamRole,
} from './team-limits';
import { addApprovedLearning, deleteLearning, learningCounts, listLearnings, reviewLearning, type LearningDto, type LearningStatus } from './team-learnings';
import { agentAnalytics, type AgentAnalytics } from './team-analytics';

export interface TeamMemberDto {
  userId: string;
  name: string;
  email: string;
  role: GrantRole;
  addedAt: Date;
}

export interface TeamView {
  agentId: string;
  viewerRole: TeamRole;
  published: boolean;
  organization: { id: string; name: string } | null;
  /** Owner only: the team orgs they can publish to. */
  publishTargets: Array<{ id: string; name: string }>;
  /** Why publishing is refused right now (owner only), else null. */
  publishBlocked: 'ghost_home' | null;
  defaultRole: DefaultRole;
  members: TeamMemberDto[];
  identities: IdentityAppView[];
  canGrantManager: boolean;
  canUseOwnerAccounts: boolean;
  learningsWaiting: number;
  limits: { membersMax: number };
}

const NO_SUCH_MEMBER = 'No member of this team has that email or username.';
const childRefused = () => new AppError(403, 'This feature is not available on a child account.');

async function teamRow(agentId: string): Promise<{ defaultRole: string; appIdentities: unknown; firstPublishedAt: Date | null } | null> {
  return await prisma.namedAgentTeam.findUnique({ where: { agentId }, select: { defaultRole: true, appIdentities: true, firstPublishedAt: true } }) as any;
}

/** The team orgs a user can publish to: active memberships of NON-personal orgs that are not suspended. (Also read by chat-capabilities' "Share with my team".) */
export async function publishTargets(userId: string): Promise<Array<{ id: string; name: string }>> {
  const ms = await prisma.membership.findMany({ where: { userId, deactivatedAt: null }, select: { organizationId: true }, take: 100 }) as Array<{ organizationId: string }>;
  if (!ms.length) return [];
  // A suspended org is never offered: publishAgent refuses it.
  return await prisma.organization.findMany({ where: { id: { in: ms.map((m) => m.organizationId) }, personal: false, NOT: { suspended: true } }, select: { id: true, name: true }, orderBy: { name: 'asc' }, take: 100 }) as Array<{ id: string; name: string }>;
}

async function homeIsGhost(homeChatId: string | null): Promise<boolean> {
  if (!homeChatId) return false;
  const chat = await prisma.crossModelChat.findUnique({ where: { id: homeChatId }, select: { ghostMode: true } }) as { ghostMode: boolean } | null;
  return chat?.ghostMode === true;
}

async function membersOf(agentId: string): Promise<TeamMemberDto[]> {
  const grants = await prisma.namedAgentMember.findMany({ where: { agentId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { userId: true, role: true, createdAt: true }, take: TEAM_LIMITS.membersMax }) as Array<{ userId: string; role: string; createdAt: Date }>;
  if (!grants.length) return [];
  const users = await prisma.user.findMany({ where: { id: { in: grants.map((g) => g.userId) } }, select: { id: true, name: true, firstName: true, lastName: true, email: true } }) as any[];
  const byId = new Map(users.map((u) => [u.id, u]));
  const { displayNameOf } = await import('../../shared-chats/chat-members.service');
  return grants.flatMap((g) => {
    const u = byId.get(g.userId);
    if (!u || (g.role !== 'manager' && g.role !== 'collaborator')) return [];
    return [{ userId: g.userId, name: displayNameOf(u), email: String(u.email ?? ''), role: g.role as GrantRole, addedAt: g.createdAt }];
  });
}

async function buildView(row: { id: string; ownerId: string; homeChatId: string | null; toolGroups: unknown }, access: TeamAccess, viewerId: string): Promise<TeamView> {
  const isOwner = row.ownerId === viewerId;
  const [team, members, targets, ghost, counts] = await Promise.all([
    teamRow(row.id),
    membersOf(row.id),
    isOwner ? publishTargets(viewerId) : Promise.resolve([]),
    isOwner ? homeIsGhost(row.homeChatId) : Promise.resolve(false),
    learningCounts(row.id),
  ]);
  return {
    agentId: row.id,
    viewerRole: (access.role ?? 'collaborator') as TeamRole,
    published: access.published,
    organization: access.organization,
    publishTargets: targets,
    publishBlocked: ghost ? 'ghost_home' : null,
    defaultRole: normalizeDefaultRole(team?.defaultRole),
    members,
    identities: identityView(team?.appIdentities ?? null, row.toolGroups),
    canGrantManager: isOwner,
    canUseOwnerAccounts: isOwner,
    learningsWaiting: counts.proposed,
    limits: { membersMax: TEAM_LIMITS.membersMax },
  };
}

// ── Team view, publish, unpublish ────────────────────────────────────────────

export async function getTeam(viewer: NamedAgentViewer, id: string): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'members');
  return buildView(row, access, scope.userId);
}

export async function publishAgent(viewer: NamedAgentViewer, id: string, input: { organizationId: string }): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  if (viewer.isChild) throw childRefused();
  const { row } = await accessRow(scope, id, 'view');
  if (row.ownerId !== scope.userId) throw new AppError(403, 'Only the agent\'s owner can publish it.');
  const orgId = String(input.organizationId ?? '');
  const org = orgId ? await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, personal: true, suspended: true } }) as { id: string; name: string; personal: boolean; suspended?: boolean | null } | null : null;
  // Not a member of it (or no such org) answers like a missing org — no tenancy oracle.
  const membership = org ? await resolveMembership(scope.userId, org.id) : null;
  if (!org || !membership) throw new AppError(404, 'Team not found');
  if (org.personal) throw new AppError(400, 'An agent can be published to a team, not to your personal workspace.');
  // A suspended org takes no new team agents (the ones it has are held — team-access.ts publishState).
  if (org.suspended === true) throw new AppError(409, 'This team is suspended, so agents cannot be published to it right now.');
  if (await homeIsGhost(row.homeChatId)) throw new AppError(409, 'This agent\'s conversation is in ghost mode. Turn ghost mode off before publishing it to a team.');
  const previous = row.organizationId ?? null;
  const team = await teamRow(row.id);
  const now = new Date();
  if (previous !== org.id) {
    const last = await prisma.namedAgentTeam.findUnique({ where: { agentId: row.id }, select: { lastOrganizationId: true } }) as { lastOrganizationId: string | null } | null;
    // Grants name people of ONE org: publishing somewhere else starts the list afresh.
    if ((previous && previous !== org.id) || (last?.lastOrganizationId && last.lastOrganizationId !== org.id)) {
      await prisma.namedAgentMember.deleteMany({ where: { agentId: row.id } });
    }
  }
  const { count } = await prisma.namedAgent.updateMany({ where: { id: row.id, ownerId: scope.userId, archivedAt: null }, data: { organizationId: org.id } });
  if (count === 0) throw new AppError(404, 'Agent not found');
  await prisma.namedAgentTeam.upsert({
    where: { agentId: row.id },
    create: { agentId: row.id, ownerId: scope.userId, publishedAt: now, publishedById: scope.userId, firstPublishedAt: now, lastOrganizationId: org.id },
    update: { publishedAt: now, publishedById: scope.userId, unpublishedAt: null, unpublishReason: null, lastOrganizationId: org.id, ...(team?.firstPublishedAt ? {} : { firstPublishedAt: now }) },
  });
  await auditNamedAgent(scope.userId, 'agent.published', { agentId: row.id, organizationId: org.id });
  logger.info(`team-agents: ${scope.userId} published agent ${row.id} to org ${org.id}`);
  return getTeam(viewer, id);
}

export async function unpublishTeamAgent(viewer: NamedAgentViewer, id: string): Promise<{ unpublished: boolean }> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'unpublish');
  const done = await unpublishAgent(row.id, row.ownerId === scope.userId ? 'owner' : 'org_admin', scope.userId);
  return { unpublished: done };
}

// ── Default role + per-app identity ──────────────────────────────────────────

export interface TeamSettingsInput {
  defaultRole?: DefaultRole;
  identities?: Partial<Record<string, IdentityMode>>;
  /** The owner read and accepted the warning for turning on their own account for an app. */
  acknowledgeOwnerAccounts?: boolean;
}

export async function updateTeamSettings(viewer: NamedAgentViewer, id: string, input: TeamSettingsInput): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  const needs = input.identities !== undefined ? 'identity' : 'members';
  const { row, access } = await accessRow(scope, id, needs);
  if (input.defaultRole !== undefined && !accessCan(access, 'members')) throw new AppError(403, 'Only the agent\'s owner and managers can change who uses it.');
  const isOwner = row.ownerId === scope.userId;
  const team = await teamRow(row.id);
  const data: Record<string, unknown> = {};
  if (input.defaultRole !== undefined) data.defaultRole = normalizeDefaultRole(input.defaultRole);
  if (input.identities !== undefined) {
    const current = normalizeAppIdentities(team?.appIdentities ?? null);
    const next: Partial<Record<IdentityApp, IdentityMode>> = { ...current };
    for (const [app, mode] of Object.entries(input.identities)) {
      if (!isIdentityApp(app)) throw new AppError(400, `Unknown app: ${app}`);
      if (mode !== 'user' && mode !== 'owner' && mode !== 'bot') throw new AppError(400, 'Choose user, owner or bot.');
      const option = identityModeOptions(app, row.toolGroups).find((o) => o.mode === mode);
      if (!option?.available) throw new AppError(400, `That identity is not available for ${app.replace('connector_', '')}${option?.reason ? ` (${option.reason})` : ''}.`);
      if (mode === 'owner' && current[app] !== 'owner') {
        // NEVER widen what the owner's account does for others without the owner's warned opt-in.
        if (!isOwner) throw new AppError(403, 'Only the agent\'s owner can let teammates use the owner\'s own account.');
        if (input.acknowledgeOwnerAccounts !== true) throw new AppError(400, 'Confirm that teammates\' runs may read your account for this app, and that every change waits for your approval.');
      }
      if (mode === 'user') delete next[app];
      else next[app] = mode;
    }
    data.appIdentities = normalizeAppIdentities(next);
  }
  if (Object.keys(data).length) {
    await prisma.namedAgentTeam.upsert({ where: { agentId: row.id }, create: { agentId: row.id, ownerId: row.ownerId, ...data }, update: data });
    await auditNamedAgent(row.ownerId, 'agent.team_changed', { agentId: row.id, fields: Object.keys(data), ...(isOwner ? {} : { byUserId: scope.userId }) });
  }
  const fresh = await accessRow(scope, id, needs);
  return buildView(fresh.row, fresh.access, scope.userId);
}

// ── Members ──────────────────────────────────────────────────────────────────

export interface MemberInput {
  identifier?: string;
  role: GrantRole;
  /** The owner read and accepted what a manager can do. */
  acknowledgeManager?: boolean;
}

function requireManagerGrantRights(isOwner: boolean, role: GrantRole, acknowledged: boolean | undefined, current?: string | null) {
  const touchesManager = role === 'manager' || current === 'manager';
  if (touchesManager && !isOwner) throw new AppError(403, 'Only the agent\'s owner can add or remove managers.');
  if (role === 'manager' && current !== 'manager' && acknowledged !== true) {
    throw new AppError(400, 'Confirm what a manager can do: change its responsibilities, rules, tools and schedules — and your own runs of it follow those changes.');
  }
}

export async function addTeamMember(viewer: NamedAgentViewer, id: string, input: MemberInput): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'members');
  if (!access.published || !access.organization) throw new AppError(409, 'Publish the agent to a team first.');
  const isOwner = row.ownerId === scope.userId;
  const { findInvitee } = await import('../../shared-chats/chat-members.service');
  const person = await findInvitee(String(input.identifier ?? '')) as { id: string; isChild: boolean; isActive: boolean; deletedAt: Date | null } | null;
  // One answer for "no such account" and "not in this team": no roster oracle beyond the team itself.
  const membership = person && !person.isChild && person.isActive !== false && !person.deletedAt ? await resolveMembership(person.id, access.organization.id) : null;
  if (!person || !membership) throw new AppError(404, NO_SUCH_MEMBER);
  if (person.id === row.ownerId) throw new AppError(400, 'The owner already has every power on the agent.');
  const existing = await prisma.namedAgentMember.findUnique({ where: { agentId_userId: { agentId: row.id, userId: person.id } }, select: { role: true } }) as { role: string } | null;
  requireManagerGrantRights(isOwner, input.role, input.acknowledgeManager, existing?.role);
  if (!existing) {
    const n = await prisma.namedAgentMember.count({ where: { agentId: row.id } });
    if (n >= TEAM_LIMITS.membersMax) throw new AppError(400, `An agent can have up to ${TEAM_LIMITS.membersMax} people with a role. Use the team-wide setting to open it to everyone.`);
  }
  await prisma.namedAgentMember.upsert({
    where: { agentId_userId: { agentId: row.id, userId: person.id } },
    create: { agentId: row.id, userId: person.id, role: input.role, addedById: scope.userId },
    update: { role: input.role },
  });
  await auditNamedAgent(row.ownerId, 'agent.member_added', { agentId: row.id, userId: person.id, role: input.role, ...(isOwner ? {} : { byUserId: scope.userId }) });
  return buildView(row, access, scope.userId);
}

export async function updateTeamMember(viewer: NamedAgentViewer, id: string, userId: string, input: MemberInput): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'members');
  const isOwner = row.ownerId === scope.userId;
  const existing = await prisma.namedAgentMember.findUnique({ where: { agentId_userId: { agentId: row.id, userId } }, select: { role: true } }) as { role: string } | null;
  if (!existing) throw new AppError(404, 'Person not found');
  requireManagerGrantRights(isOwner, input.role, input.acknowledgeManager, existing.role);
  await prisma.namedAgentMember.updateMany({ where: { agentId: row.id, userId }, data: { role: input.role } });
  await auditNamedAgent(row.ownerId, 'agent.member_changed', { agentId: row.id, userId, role: input.role, ...(isOwner ? {} : { byUserId: scope.userId }) });
  return buildView(row, access, scope.userId);
}

export async function removeTeamMember(viewer: NamedAgentViewer, id: string, userId: string): Promise<TeamView> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'members');
  const isOwner = row.ownerId === scope.userId;
  const existing = await prisma.namedAgentMember.findUnique({ where: { agentId_userId: { agentId: row.id, userId } }, select: { role: true } }) as { role: string } | null;
  if (!existing) throw new AppError(404, 'Person not found');
  if (existing.role === 'manager' && !isOwner) throw new AppError(403, 'Only the agent\'s owner can add or remove managers.');
  await prisma.namedAgentMember.deleteMany({ where: { agentId: row.id, userId } });
  await auditNamedAgent(row.ownerId, 'agent.member_removed', { agentId: row.id, userId, ...(isOwner ? {} : { byUserId: scope.userId }) });
  return buildView(row, access, scope.userId);
}

// ── Learnings ────────────────────────────────────────────────────────────────

export async function getLearnings(viewer: NamedAgentViewer, id: string, opts: { status?: LearningStatus | 'all'; limit?: number }): Promise<{ learnings: LearningDto[]; reviewer: boolean; counts: { proposed: number; approved: number }; limits: { approvedMax: number; proposedMax: number; keyMax: number; valueMax: number } }> {
  const scope = await scopeFor(viewer);
  // A role holder (an org admin with no role sees no content).
  const { row, access } = await accessRow(scope, id, 'handoff');
  const reviewer = accessCan(access, 'learnings:review');
  const [learnings, counts] = await Promise.all([listLearnings(row.id, scope.userId, { reviewer, status: opts.status, limit: opts.limit }), learningCounts(row.id)]);
  return {
    learnings,
    reviewer,
    counts,
    limits: { approvedMax: TEAM_LIMITS.approvedMax, proposedMax: TEAM_LIMITS.proposedMax, keyMax: TEAM_LIMITS.learningKeyMax, valueMax: TEAM_LIMITS.learningValueMax },
  };
}

export async function addLearning(viewer: NamedAgentViewer, id: string, input: { key: string; value: string }): Promise<LearningDto> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'learnings:review');
  const r = await addApprovedLearning(row.id, scope.userId, input.key, input.value);
  if (!r.ok) throw new AppError(r.status, r.message);
  await auditNamedAgent(row.ownerId, 'agent.learning_added', { agentId: row.id, learningId: r.learning.id, ...(row.ownerId === scope.userId ? {} : { byUserId: scope.userId }) });
  return r.learning;
}

export async function reviewTeamLearning(viewer: NamedAgentViewer, id: string, learningId: string, input: { action: 'approve' | 'reject'; key?: string; value?: string }): Promise<LearningDto> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'learnings:review');
  const r = await reviewLearning(row.id, scope.userId, learningId, input);
  if (!r.ok) throw new AppError(r.status, r.message);
  await auditNamedAgent(row.ownerId, input.action === 'approve' ? 'agent.learning_approved' : 'agent.learning_rejected', { agentId: row.id, learningId, ...(row.ownerId === scope.userId ? {} : { byUserId: scope.userId }) });
  return r.learning;
}

export async function removeTeamLearning(viewer: NamedAgentViewer, id: string, learningId: string): Promise<{ deleted: true }> {
  const scope = await scopeFor(viewer);
  const { row } = await accessRow(scope, id, 'learnings:review');
  if (!(await deleteLearning(row.id, learningId))) throw new AppError(404, 'Learning not found');
  return { deleted: true };
}

// ── Analytics ────────────────────────────────────────────────────────────────

export async function getAnalytics(viewer: NamedAgentViewer, id: string, days: unknown): Promise<AgentAnalytics> {
  const scope = await scopeFor(viewer);
  const { row, access } = await accessRow(scope, id, 'handoff');
  return agentAnalytics({ id: row.id, ownerId: row.ownerId }, { id: scope.userId, team: accessCan(access, 'analytics:team') }, days);
}

/** For the Team tab's form: every app id (route schemas). */
export const TEAM_IDENTITY_APP_IDS = IDENTITY_APPS;
