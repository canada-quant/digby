/**
 * Assistants (CHAT-11) — WHO may see, use and edit an assistant.
 *
 * Every read is a Prisma WHERE built here, so the ownership / share test is
 * part of the query itself: an assistant the caller may not see behaves exactly
 * like one that does not exist (404, no existence leak, no second "is it
 * yours?" read). The matrix:
 *
 *   viewer                         see / use / start a chat   edit / share / delete
 *   ─────────────────────────────  ─────────────────────────  ─────────────────────
 *   owner                          yes                        yes
 *   instance admin                 yes (any assistant)        yes (any assistant)
 *   user share (adult)             yes, unless private        no (403)
 *   group share (SCIM group)       yes, unless private        no (403)
 *   workspace member, 'org'        yes (the org gallery)      no (403)
 *   anyone else                    no (404)                   no (404)
 *   Digby Kids account             only a user share made     never (rejectChild)
 *                                  by its parent or an admin
 *   guest (no account)             never (401 at the guard)   never
 *
 * WORKSPACES AND GROUPS. "Org" means a workspace (an Organization) the viewer
 * is an ACTIVE member of (a SCIM-deprovisioned membership counts as absent, the
 * org-access.ts rule). An 'org' assistant is visible only while its owner is
 * still an active member of the workspace it was published to. A group share
 * matches a SCIM group (scim_groups.members holds user ids) in one of the
 * viewer's active workspaces. Kids never match a group or the gallery.
 *
 * The scope is resolved from the DATABASE (role, isChild, parentId,
 * memberships) — never from claims in the token.
 */

import prisma from '../../../config/database';
import { isAdminViewer } from '../view/view-mode';

export interface AssistantViewer {
  id: string;
  role?: string | null;
  email?: string | null;
  isChild?: boolean | null;
}

/** Everything the access WHERE clauses need about the viewer. */
export interface AssistantScope {
  userId: string;
  admin: boolean;
  kid: boolean;
  /** Workspaces the viewer is an ACTIVE member of (adults only). */
  orgIds: string[];
  /** SCIM groups in those workspaces that list the viewer (adults only). */
  groupIds: string[];
  /** Kids only: the users whose shares count — the parent and every admin. */
  kidSharerIds: string[];
}

/** A scope that can see nothing (an unknown or deleted account). */
export function emptyScope(userId: string): AssistantScope {
  return { userId, admin: false, kid: false, orgIds: [], groupIds: [], kidSharerIds: [] };
}

/**
 * Resolve the viewer's scope from the database. A missing account resolves to
 * the empty scope (sees nothing). A kid is never an admin and never carries a
 * workspace or group scope.
 */
export async function resolveAssistantScope(viewer: AssistantViewer): Promise<AssistantScope> {
  const row = await prisma.user.findUnique({
    where: { id: viewer.id },
    select: { id: true, role: true, email: true, isChild: true, parentId: true, isActive: true, deletedAt: true },
  });
  if (!row || row.isActive === false || row.deletedAt) return emptyScope(viewer.id);
  if (row.isChild || viewer.isChild) {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isChild: false }, select: { id: true }, take: 200 });
    const sharers = [...new Set([...(row.parentId ? [row.parentId] : []), ...admins.map((a) => a.id)])];
    return { userId: row.id, admin: false, kid: true, orgIds: [], groupIds: [], kidSharerIds: sharers };
  }
  const memberships = await prisma.membership.findMany({
    where: { userId: row.id, deactivatedAt: null },
    select: { organizationId: true },
    take: 100,
  });
  const orgIds = [...new Set(memberships.map((m) => m.organizationId))];
  const groups = orgIds.length
    ? await prisma.scimGroup.findMany({ where: { organizationId: { in: orgIds }, members: { has: row.id } }, select: { id: true }, take: 500 })
    : [];
  return {
    userId: row.id,
    admin: isAdminViewer({ role: row.role, email: row.email } as any),
    kid: false,
    orgIds,
    groupIds: groups.map((g) => g.id),
    kidSharerIds: [],
  };
}

/** Shares count only while the assistant is not private. */
const SHARED_VISIBILITIES = { in: ['shared', 'org'] };

/** The org-gallery arm: published to one of the viewer's workspaces, owner still active there. */
function orgArms(orgIds: readonly string[]): any[] {
  return orgIds.map((orgId) => ({
    visibility: 'org',
    organizationId: orgId,
    owner: { memberships: { some: { organizationId: orgId, deactivatedAt: null } } },
  }));
}

/** The share arm for an adult: a user share to the viewer or a group share to one of their groups. */
function shareArm(scope: AssistantScope): any {
  const matches: any[] = [{ userId: scope.userId }];
  if (scope.groupIds.length) matches.push({ groupId: { in: scope.groupIds } });
  return { visibility: SHARED_VISIBILITIES, shares: { some: { OR: matches } } };
}

/** The kid arm: a user share to the kid, made by its parent or an admin. */
function kidArm(scope: AssistantScope): any {
  return {
    visibility: SHARED_VISIBILITIES,
    shares: { some: { userId: scope.userId, createdById: { in: scope.kidSharerIds } } },
  };
}

/**
 * Assistants the viewer may SEE and USE (read, start a chat, duplicate). An
 * admin sees every assistant; an adult the matrix above; a kid only what its
 * parent or an admin shared with it.
 */
export function visibleAssistantWhere(scope: AssistantScope): any {
  if (scope.admin) return {};
  if (scope.kid) return kidArm(scope);
  return { OR: [{ ownerId: scope.userId }, shareArm(scope), ...orgArms(scope.orgIds)] };
}

/** "Shared with me": visible through a share or the gallery, not owned by the viewer. */
export function sharedWithViewerWhere(scope: AssistantScope): any {
  if (scope.kid) return kidArm(scope);
  return { ownerId: { not: scope.userId }, ...shareArm(scope) };
}

/** The org gallery: 'org' assistants published to one of the viewer's workspaces. */
export function galleryWhere(scope: AssistantScope, q?: string | null): any {
  if (scope.kid || scope.orgIds.length === 0) return { id: { in: [] as string[] } };
  const search = (q ?? '').trim();
  return {
    OR: orgArms(scope.orgIds),
    ...(search
      ? { AND: [{ OR: [{ name: { contains: search, mode: 'insensitive' } }, { description: { contains: search, mode: 'insensitive' } }] }] }
      : {}),
  };
}

/** Assistants the viewer may EDIT, SHARE or DELETE: their own, or any for an admin. Never a kid. */
export function editableAssistantWhere(scope: AssistantScope): any {
  if (scope.kid) return { id: { in: [] as string[] } };
  if (scope.admin) return {};
  return { ownerId: scope.userId };
}
