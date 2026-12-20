/**
 * SUP-6 team agents — WHO may use a team agent, evaluated at READ TIME.
 *
 * Every route and the run loader ask here; nothing caches a decision. A person
 * other than the owner reaches a team agent only when ALL of these hold right
 * now (one miss ⇒ no access ⇒ the caller answers 404, exactly like a missing
 * id — an id in a URL never confirms an agent exists):
 *
 *   1. the agent is live (not archived) and published (organizationId set);
 *   2. its org is a TEAM org (never a personal one), still exists and is not
 *      suspended (a suspended org's agents are held, not unpublished);
 *   3. its OWNER is still an active member of that org — when the owner has
 *      left (or was deprovisioned) the publish is void for everyone at once,
 *      and the agent is unpublished for good (autoUnpublishOwnerLeft — the
 *      managers get a notice; re-publishing is an explicit act);
 *   4. the person is an active, adult account and an ACTIVE member of that org
 *      (org-access resolveMembership: a deprovisioned membership is absent);
 *   5. they hold a grant (manager / collaborator), or the org-wide default
 *      opens it to every member (collaborator), or they are an org admin
 *      (org-access `agents:manage` — see, and unpublish; no role).
 *
 * FAIL CLOSED: any read error ⇒ null (no access). The OWNER always has the
 * owner role on their own live agent, published or not — that is SUP-2.
 * Digby Kids accounts never get access (they own no agents and cannot join).
 * Role semantics live in team-limits.ts; org-role semantics stay in
 * org-access.ts (no role literal is interpreted here).
 */

import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import { resolveMembership, roleCan } from '../../org/org-access';
import { isGrantRole, normalizeDefaultRole, teamCapabilitiesOf, teamRoleCan, type TeamCapability, type TeamRole } from './team-limits';

export interface TeamAgentRef {
  id: string;
  ownerId: string;
  organizationId: string | null;
  archivedAt: Date | null;
}

export interface TeamAccess {
  /** The viewer's role; null = an org admin with no grant (see + unpublish only). */
  role: TeamRole | null;
  orgAdmin: boolean;
  /** How the role was reached. */
  via: 'owner' | 'grant' | 'default' | 'org_admin';
  /** The agent is published and the publish is live (its owner still belongs to the org). */
  published: boolean;
  organization: { id: string; name: string } | null;
}

type PublishState =
  | { live: true; org: { id: string; name: string } }
  | { live: false; reason: 'unpublished' | 'no_org' | 'personal_org' | 'owner_left' | 'suspended' };

/**
 * Is the agent's publish live? Throws on a read error (callers fail closed).
 *
 * A SUSPENDED org (Organization.suspended — the operator's per-tenant stop
 * that org-quota.service already applies to sends) holds its team agents:
 * nobody but the owner reaches one while the suspension lasts. It is not an
 * unpublish — reinstating the org restores access exactly as it was.
 */
export async function publishState(agent: TeamAgentRef): Promise<PublishState> {
  if (!agent.organizationId) return { live: false, reason: 'unpublished' };
  const org = await prisma.organization.findUnique({ where: { id: agent.organizationId }, select: { id: true, name: true, personal: true, suspended: true } }) as { id: string; name: string; personal: boolean; suspended?: boolean | null } | null;
  if (!org) return { live: false, reason: 'no_org' };
  if (org.personal) return { live: false, reason: 'personal_org' };
  if (org.suspended === true) return { live: false, reason: 'suspended' };
  const ownerMembership = await resolveMembership(agent.ownerId, org.id);
  if (!ownerMembership) return { live: false, reason: 'owner_left' };
  return { live: true, org: { id: org.id, name: org.name } };
}

/** An active, adult account (a Digby Kids account never joins a team agent). */
async function adultActive(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true, isActive: true, deletedAt: true } }) as { isChild: boolean; isActive: boolean; deletedAt: Date | null } | null;
  return !!u && u.isChild !== true && u.isActive !== false && !u.deletedAt;
}

/**
 * The viewer's access to one agent, or null (no access — answer 404). Never
 * throws: any failure is no access.
 */
export async function resolveTeamAccess(agent: TeamAgentRef | null, viewerId: string): Promise<TeamAccess | null> {
  if (!agent || !viewerId || agent.archivedAt) return null;
  try {
    if (agent.ownerId === viewerId) {
      let state: PublishState;
      try { state = await publishState(agent); } catch { state = { live: false, reason: 'unpublished' }; }
      if (!state.live && state.reason === 'owner_left') void autoUnpublishOwnerLeft(agent.id, agent.organizationId);
      return { role: 'owner', orgAdmin: false, via: 'owner', published: state.live, organization: state.live ? state.org : null };
    }
    const state = await publishState(agent);
    if (!state.live) {
      if (state.reason === 'owner_left') void autoUnpublishOwnerLeft(agent.id, agent.organizationId);
      return null;
    }
    if (!(await adultActive(viewerId))) return null;
    const membership = await resolveMembership(viewerId, state.org.id);
    if (!membership) return null;
    const orgAdmin = roleCan(membership.role, 'agents:manage');
    const grant = await prisma.namedAgentMember.findUnique({ where: { agentId_userId: { agentId: agent.id, userId: viewerId } }, select: { role: true } }) as { role: string } | null;
    if (grant && isGrantRole(grant.role)) {
      return { role: grant.role, orgAdmin, via: 'grant', published: true, organization: state.org };
    }
    const team = await prisma.namedAgentTeam.findUnique({ where: { agentId: agent.id }, select: { defaultRole: true } }) as { defaultRole: string } | null;
    if (normalizeDefaultRole(team?.defaultRole) === 'collaborator') {
      return { role: 'collaborator', orgAdmin, via: 'default', published: true, organization: state.org };
    }
    if (orgAdmin) return { role: null, orgAdmin: true, via: 'org_admin', published: true, organization: state.org };
    return null;
  } catch (err: any) {
    logger.warn(`team-agents: access lookup failed for agent ${agent.id} (${err?.name ?? 'error'}) — no access`);
    return null;
  }
}

export function accessCan(access: TeamAccess | null, cap: TeamCapability): boolean {
  return !!access && teamRoleCan(access.role, access.orgAdmin, cap);
}

export function accessCapabilities(access: TeamAccess): TeamCapability[] {
  return teamCapabilitiesOf(access.role, access.orgAdmin);
}

/** A live agent row by id (no owner filter — the access check above decides). */
export async function liveAgentRef(id: string): Promise<TeamAgentRef | null> {
  return await prisma.namedAgent.findFirst({
    where: { id, archivedAt: null },
    select: { id: true, ownerId: true, organizationId: true, archivedAt: true },
  }) as TeamAgentRef | null;
}

/**
 * The team agents a viewer can see (not their own): every live agent
 * published to a team org they actively belong to, kept only when
 * resolveTeamAccess grants them a role or the org-admin view. Bounded.
 */
export async function teamAgentIdsForViewer(viewerId: string): Promise<Array<{ id: string; access: TeamAccess }>> {
  try {
    const memberships = await prisma.membership.findMany({ where: { userId: viewerId, deactivatedAt: null }, select: { organizationId: true }, take: 100 }) as Array<{ organizationId: string }>;
    const orgIds = [...new Set(memberships.map((m) => m.organizationId))];
    if (!orgIds.length) return [];
    const teamOrgs = await prisma.organization.findMany({ where: { id: { in: orgIds }, personal: false }, select: { id: true }, take: 100 }) as Array<{ id: string }>;
    if (!teamOrgs.length) return [];
    const rows = await prisma.namedAgent.findMany({
      where: { organizationId: { in: teamOrgs.map((o) => o.id) }, archivedAt: null, NOT: { ownerId: viewerId } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      select: { id: true, ownerId: true, organizationId: true, archivedAt: true },
      take: 200,
    }) as TeamAgentRef[];
    const out: Array<{ id: string; access: TeamAccess }> = [];
    for (const r of rows) {
      const access = await resolveTeamAccess(r, viewerId);
      if (access) out.push({ id: r.id, access });
    }
    return out;
  } catch (err: any) {
    logger.warn(`team-agents: team list unavailable for ${viewerId} (${err?.name ?? 'error'})`);
    return [];
  }
}

// ── Unpublish (owner, org admin, the owner leaving, archive) ───────────────

export type UnpublishReason = 'owner' | 'org_admin' | 'owner_left' | 'archived';

/**
 * Unpublish an agent: organizationId → NULL (access is cut for everyone but
 * the owner from this instant), the team row stamped with why. Grants are
 * kept (re-publishing to the same org restores them; publishing elsewhere
 * clears them). Returns false when it was not published (or not to `orgId`).
 */
export async function unpublishAgent(agentId: string, reason: UnpublishReason, actorId: string | null, orgId?: string | null): Promise<boolean> {
  const row = await prisma.namedAgent.findFirst({ where: { id: agentId }, select: { id: true, ownerId: true, organizationId: true } }) as { id: string; ownerId: string; organizationId: string | null } | null;
  if (!row?.organizationId || (orgId && row.organizationId !== orgId)) return false;
  const { count } = await prisma.namedAgent.updateMany({ where: { id: agentId, organizationId: row.organizationId }, data: { organizationId: null } });
  if (count === 0) return false;
  const now = new Date();
  await prisma.namedAgentTeam.upsert({
    where: { agentId },
    create: { agentId, ownerId: row.ownerId, unpublishedAt: now, unpublishReason: reason, lastOrganizationId: row.organizationId },
    update: { unpublishedAt: now, unpublishReason: reason, lastOrganizationId: row.organizationId },
  });
  try {
    const { auditNamedAgent } = await import('../named-agent-ops');
    await auditNamedAgent(row.ownerId, 'agent.unpublished', { agentId, reason, ...(actorId && actorId !== row.ownerId ? { byUserId: actorId } : {}) });
  } catch { /* audit is best-effort */ }
  logger.info(`team-agents: agent ${agentId} unpublished (${reason})`);
  return true;
}

/**
 * The owner left the org (or was deprovisioned): unpublish, fail closed. The
 * managers' notice is the team row's `unpublishReason: owner_left` (listed in
 * their Agents page for TEAM_LIMITS.noticeDays). Idempotent; never throws.
 */
export async function autoUnpublishOwnerLeft(agentId: string, orgId: string | null): Promise<void> {
  try {
    await unpublishAgent(agentId, 'owner_left', null, orgId);
  } catch (err: any) {
    logger.warn(`team-agents: auto-unpublish of ${agentId} failed (${err?.name ?? 'error'}) — access stays cut by the read-time check`);
  }
}

/**
 * Org membership ended (org-members DELETE, a SCIM deprovision, or a role
 * change): unpublish every
 * agent this person OWNS in that org when they are no longer an active member.
 * Grants need no write — access is evaluated at read time. Never throws.
 */
export async function onOrgMembershipChanged(orgId: string, userId: string): Promise<number> {
  try {
    const still = await resolveMembership(userId, orgId);
    if (still) return 0;
    const owned = await prisma.namedAgent.findMany({ where: { ownerId: userId, organizationId: orgId }, select: { id: true }, take: 100 }) as Array<{ id: string }>;
    let n = 0;
    for (const a of owned) if (await unpublishAgent(a.id, 'owner_left', null, orgId).catch(() => false)) n += 1;
    return n;
  } catch (err: any) {
    logger.warn(`team-agents: membership hook failed for org ${orgId} (${err?.name ?? 'error'})`);
    return 0;
  }
}
