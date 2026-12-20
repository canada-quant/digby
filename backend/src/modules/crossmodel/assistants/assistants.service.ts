/**
 * Assistants (CHAT-11) — persistence and sharing.
 *
 * TENANCY. Every read and write is scoped by ownership or share INSIDE the
 * query (assistant-access.ts): an assistant the caller may not see is a 404
 * exactly like a missing id. Seeing an assistant is not editing it — a viewer
 * who may see but not edit gets a 403 on edit / share / delete.
 *
 * ADMIN-ONLY MODEL (owner decision 2026-11-19: model choice is admin-only in
 * every view). Only an admin may set `model`; a non-admin sending one is
 * refused (403). The field is ABSENT from every response a non-admin receives,
 * duplication strips it, and the run applies it only while its setter is still
 * an admin and the instance's model policy accepts it (assistant-runtime.ts).
 *
 * KNOWLEDGE. References to the OWNER's own knowledge-base documents (never
 * copies). Only the owner may change the list (an admin editing someone else's
 * assistant cannot point it at documents); only the owner sees the document
 * names — every other viewer sees a count and gets ranked passages at run time.
 * A duplicate made by someone else starts with no knowledge.
 *
 * BOUNDS. Field bounds are validated by the route schema; the 50-per-user cap
 * is enforced HERE under a per-user Postgres advisory lock (the
 * prompt-templates.service idiom), so racing creates cannot overshoot it.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import { ASSISTANT_LIMITS, normalizeStarters, normalizeVisibility, type AssistantVisibility } from './assistant-limits';
import { ASSISTANT_TOOL_GROUPS, normalizeAssistantToolGroups, type AssistantToolGroupId } from './assistant-tools';
import {
  editableAssistantWhere,
  galleryWhere,
  resolveAssistantScope,
  sharedWithViewerWhere,
  visibleAssistantWhere,
  type AssistantScope,
  type AssistantViewer,
} from './assistant-access';

export interface AssistantInput {
  name: string;
  description?: string;
  emoji?: string | null;
  instructions?: string;
  starters?: string[];
  knowledgeDocumentIds?: string[];
  toolGroups?: AssistantToolGroupId[] | null;
  model?: string | null;
  visibility?: AssistantVisibility;
  /** The workspace an 'org' assistant is published to (default: the owner's preferred workspace). */
  organizationId?: string | null;
}

export interface AssistantKnowledgeItem {
  id: string;
  name: string;
  mimeType: string;
  status: string;
}

/** The card shape (lists, the gallery). */
export interface AssistantSummaryDto {
  id: string;
  name: string;
  description: string;
  emoji: string | null;
  starters: string[];
  visibility: AssistantVisibility;
  knowledgeCount: number;
  toolGroups: AssistantToolGroupId[] | null;
  owner: { id: string; name: string };
  isOwner: boolean;
  canEdit: boolean;
  updatedAt: Date;
  /** Admins only — absent for everyone else. */
  model?: string | null;
}

/** The full shape (read, create, edit). */
export interface AssistantDetailDto extends AssistantSummaryDto {
  instructions: string;
  createdAt: Date;
  /** The owner only. */
  knowledge?: AssistantKnowledgeItem[];
  /** The owner and admins. */
  organizationId?: string | null;
}

const ROW_SELECT = {
  id: true, ownerId: true, name: true, description: true, emoji: true, instructions: true, starters: true,
  knowledgeDocumentIds: true, toolGroups: true, model: true, modelSetById: true, visibility: true,
  organizationId: true, createdAt: true, updatedAt: true,
  owner: { select: { id: true, name: true, firstName: true, lastName: true } },
} as const;

type Row = {
  id: string; ownerId: string; name: string; description: string; emoji: string | null; instructions: string;
  starters: string[]; knowledgeDocumentIds: string[]; toolGroups: unknown; model: string | null; modelSetById: string | null;
  visibility: string; organizationId: string | null; createdAt: Date; updatedAt: Date;
  owner?: { id: string; name: string | null; firstName: string | null; lastName: string | null } | null;
};

const notFound = () => new AppError(404, 'Assistant not found');
const cannotEdit = () => new AppError(403, 'Only the owner or an admin can change this assistant.');
const adminOnlyModel = () => new AppError(403, 'Only an admin can choose an assistant\'s model.');

function ownerName(o: Row['owner']): string {
  if (!o) return 'Someone';
  const full = (o.name || [o.firstName, o.lastName].filter(Boolean).join(' ')).trim();
  return full || 'Someone';
}

function toSummary(row: Row, scope: AssistantScope): AssistantSummaryDto {
  const isOwner = row.ownerId === scope.userId;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    emoji: row.emoji ?? null,
    starters: normalizeStarters(row.starters),
    visibility: normalizeVisibility(row.visibility),
    knowledgeCount: (row.knowledgeDocumentIds ?? []).length,
    toolGroups: normalizeAssistantToolGroups(row.toolGroups),
    owner: { id: row.ownerId, name: isOwner ? 'You' : ownerName(row.owner) },
    isOwner,
    canEdit: !scope.kid && (isOwner || scope.admin),
    updatedAt: row.updatedAt,
    ...(scope.admin ? { model: row.model ?? null } : {}),
  };
}

/** The owner's documents among `ids` (and how many exist), for the detail shape. */
async function ownedKnowledge(row: Row): Promise<AssistantKnowledgeItem[]> {
  const ids = (row.knowledgeDocumentIds ?? []).slice(0, ASSISTANT_LIMITS.knowledgeMax);
  if (!ids.length) return [];
  const docs = await prisma.projectDocument.findMany({
    where: { id: { in: ids }, userId: row.ownerId },
    select: { id: true, name: true, mimeType: true, status: true },
  });
  const byId = new Map(docs.map((d) => [d.id, d]));
  return ids.map((id) => byId.get(id)).filter((d): d is AssistantKnowledgeItem => !!d);
}

async function toDetail(row: Row, scope: AssistantScope): Promise<AssistantDetailDto> {
  const summary = toSummary(row, scope);
  const knowledge = await ownedKnowledge(row);
  return {
    ...summary,
    knowledgeCount: knowledge.length,
    instructions: row.instructions ?? '',
    createdAt: row.createdAt,
    ...(summary.isOwner ? { knowledge } : {}),
    ...(summary.isOwner || scope.admin ? { organizationId: row.organizationId ?? null } : {}),
  };
}

/** The scope, refusing a Digby Kids account for the write paths (the route's rejectChild is the first fence). */
async function adultScope(viewer: AssistantViewer): Promise<AssistantScope> {
  const scope = await resolveAssistantScope(viewer);
  if (scope.kid) throw new AppError(403, 'This feature is not available on a child account.');
  return scope;
}

/** Validate an admin's model pick against the instance's policy and the seat's pick set. */
async function validatedModel(model: string, userId: string): Promise<string> {
  const { validateChatLeadPick } = await import('../../digby/chat-agent/chat-lead-model');
  const verdict = await validateChatLeadPick(model, userId);
  if (!verdict.ok) {
    throw new AppError(400, verdict.message || `"${model}" is not a model this instance offers for chats. Pick one from the list, or clear it to use the instance default.`);
  }
  return verdict.spec;
}

/** Every listed id must be a knowledge-base document the OWNER owns. */
async function validatedKnowledge(ids: readonly string[], ownerId: string): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length > ASSISTANT_LIMITS.knowledgeMax) {
    throw new AppError(400, `An assistant can use up to ${ASSISTANT_LIMITS.knowledgeMax} knowledge items.`);
  }
  if (!unique.length) return [];
  const owned = await prisma.projectDocument.findMany({ where: { id: { in: unique }, userId: ownerId }, select: { id: true } });
  if (owned.length !== unique.length) {
    throw new AppError(400, 'Knowledge must be documents from your own knowledge base.');
  }
  return unique;
}

/** The workspaces a user is an ACTIVE member of, preferred first (a team workspace before the personal one). */
async function activeWorkspaces(userId: string): Promise<Array<{ id: string; name: string; personal: boolean }>> {
  const rows = await prisma.membership.findMany({
    where: { userId, deactivatedAt: null },
    select: { isDefault: true, organization: { select: { id: true, name: true, personal: true } } },
    take: 100,
  });
  return rows
    .filter((r) => r.organization)
    .sort((a, b) => Number(a.organization.personal) - Number(b.organization.personal) || Number(b.isDefault) - Number(a.isDefault))
    .map((r) => ({ id: r.organization.id, name: r.organization.name, personal: r.organization.personal }));
}

/** The workspace an 'org' assistant publishes to: the requested one (the OWNER must be active there) or the owner's preferred. */
async function resolvePublishOrg(ownerId: string, requested: string | null | undefined): Promise<string> {
  const workspaces = await activeWorkspaces(ownerId);
  if (requested) {
    if (!workspaces.some((w) => w.id === requested)) throw new AppError(400, 'The owner is not a member of that workspace.');
    return requested;
  }
  if (workspaces.length) return workspaces[0].id;
  const { ensurePersonalOrgForUser } = await import('../org/org.service');
  return (await ensurePersonalOrgForUser(ownerId)).id;
}

/** Visible-or-404, then editable-or-403. */
async function editableRow(scope: AssistantScope, id: string): Promise<Row> {
  const row = await prisma.assistant.findFirst({ where: { id, ...visibleAssistantWhere(scope) }, select: ROW_SELECT }) as Row | null;
  if (!row) throw notFound();
  if (scope.kid || !(row.ownerId === scope.userId || scope.admin)) throw cannotEdit();
  return row;
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** My assistants + shared with me. A kid has none of its own and sees only parent/admin shares. */
export async function listAssistants(viewer: AssistantViewer) {
  const scope = await resolveAssistantScope(viewer);
  const [mine, shared] = await Promise.all([
    scope.kid
      ? Promise.resolve([] as Row[])
      : prisma.assistant.findMany({ where: { ownerId: scope.userId }, orderBy: [{ updatedAt: 'desc' }], select: ROW_SELECT, take: ASSISTANT_LIMITS.maxPerUser }) as Promise<Row[]>,
    prisma.assistant.findMany({ where: sharedWithViewerWhere(scope), orderBy: [{ updatedAt: 'desc' }], select: ROW_SELECT, take: 100 }) as Promise<Row[]>,
  ]);
  return {
    mine: mine.map((r) => toSummary(r, scope)),
    shared: shared.map((r) => toSummary(r, scope)),
    limit: ASSISTANT_LIMITS.maxPerUser,
  };
}

/** The org gallery: 'org' assistants in the viewer's workspaces, searchable, paginated. */
export async function listGallery(viewer: AssistantViewer, opts: { q?: string; offset?: number; limit?: number }) {
  const scope = await adultScope(viewer);
  const limit = Math.min(Math.max(1, opts.limit ?? ASSISTANT_LIMITS.galleryPageDefault), ASSISTANT_LIMITS.galleryPageMax);
  const offset = Math.max(0, opts.offset ?? 0);
  const where = galleryWhere(scope, opts.q);
  const [rows, total] = await Promise.all([
    prisma.assistant.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: offset, take: limit, select: ROW_SELECT }) as Promise<Row[]>,
    prisma.assistant.count({ where }),
  ]);
  const next = offset + rows.length;
  return { items: rows.map((r) => toSummary(r, scope)), total, offset, limit, nextOffset: next < total ? next : null };
}

/** One assistant the viewer may see. */
export async function getAssistant(viewer: AssistantViewer, id: string): Promise<AssistantDetailDto> {
  const scope = await resolveAssistantScope(viewer);
  const row = await prisma.assistant.findFirst({ where: { id, ...visibleAssistantWhere(scope) }, select: ROW_SELECT }) as Row | null;
  if (!row) throw notFound();
  return toDetail(row, scope);
}

/** What the builder needs: bounds, tool groups, the caller's documents and workspaces — and, for an admin, the models. */
export async function builderMeta(viewer: AssistantViewer) {
  const scope = await adultScope(viewer);
  const [documents, workspaces, models] = await Promise.all([
    prisma.projectDocument.findMany({
      where: { userId: scope.userId },
      orderBy: [{ createdAt: 'desc' }],
      select: { id: true, name: true, mimeType: true, status: true },
      take: 300,
    }),
    activeWorkspaces(scope.userId),
    scope.admin
      ? import('../../digby/chat-agent/chat-lead-model').then((m) => m.listChatLeadOptions(scope.userId)).catch(() => [])
      : Promise.resolve(null),
  ]);
  return {
    limits: ASSISTANT_LIMITS,
    toolGroups: ASSISTANT_TOOL_GROUPS,
    isAdmin: scope.admin,
    documents,
    workspaces,
    ...(scope.admin ? { models: models ?? [] } : {}),
  };
}

// ── Writes ───────────────────────────────────────────────────────────────────

/** Create an assistant owned by the caller (400 at the 50 cap). */
export async function createAssistant(viewer: AssistantViewer, input: AssistantInput): Promise<AssistantDetailDto> {
  const scope = await adultScope(viewer);
  const wantsModel = typeof input.model === 'string' && input.model.trim() !== '';
  if (wantsModel && !scope.admin) throw adminOnlyModel();
  const knowledge = await validatedKnowledge(input.knowledgeDocumentIds ?? [], scope.userId);
  const model = wantsModel ? await validatedModel(input.model!.trim(), scope.userId) : null;
  const visibility = normalizeVisibility(input.visibility ?? 'private');
  const organizationId = visibility === 'org' ? await resolvePublishOrg(scope.userId, input.organizationId) : null;
  const toolGroups = normalizeAssistantToolGroups(input.toolGroups);
  const row = await prisma.$transaction(async (tx) => {
    // First statement, deliberately: the count below must be read under it.
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `assistants:${scope.userId}`);
    const count = await tx.assistant.count({ where: { ownerId: scope.userId } });
    if (count >= ASSISTANT_LIMITS.maxPerUser) {
      throw new AppError(400, `You can have up to ${ASSISTANT_LIMITS.maxPerUser} assistants. Delete one to add another.`);
    }
    return tx.assistant.create({
      data: {
        ownerId: scope.userId,
        name: input.name,
        description: input.description ?? '',
        emoji: input.emoji ?? null,
        instructions: input.instructions ?? '',
        starters: normalizeStarters(input.starters),
        knowledgeDocumentIds: knowledge,
        toolGroups: toolGroups === null ? undefined : (toolGroups as any),
        model,
        modelSetById: model ? scope.userId : null,
        visibility,
        organizationId,
      },
      select: ROW_SELECT,
    });
  }) as Row;
  logger.info(`assistants: ${scope.userId} created assistant ${row.id} (${visibility})`);
  return toDetail(row, scope);
}

/** Edit an assistant: the owner, or any admin. */
export async function updateAssistant(viewer: AssistantViewer, id: string, patch: Partial<AssistantInput>): Promise<AssistantDetailDto> {
  const scope = await adultScope(viewer);
  const row = await editableRow(scope, id);
  const data: Record<string, unknown> = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.emoji !== undefined) data.emoji = patch.emoji;
  if (patch.instructions !== undefined) data.instructions = patch.instructions;
  if (patch.starters !== undefined) data.starters = normalizeStarters(patch.starters);
  if (patch.toolGroups !== undefined) {
    const groups = normalizeAssistantToolGroups(patch.toolGroups);
    // Prisma's JSON null sentinel clears the narrowing (back to the default tool set).
    data.toolGroups = groups === null ? Prisma.DbNull : groups;
  }
  if (patch.knowledgeDocumentIds !== undefined) {
    if (row.ownerId !== scope.userId) throw new AppError(403, 'Only the owner can change an assistant\'s knowledge.');
    data.knowledgeDocumentIds = await validatedKnowledge(patch.knowledgeDocumentIds, row.ownerId);
  }
  if (patch.model !== undefined) {
    const wantsModel = typeof patch.model === 'string' && patch.model.trim() !== '';
    if (!scope.admin) {
      if (wantsModel) throw adminOnlyModel();
      // A non-admin's `model: null` is ignored: they can neither see nor clear an admin's choice.
    } else if (wantsModel) {
      data.model = await validatedModel(patch.model!.trim(), scope.userId);
      data.modelSetById = scope.userId;
    } else {
      data.model = null;
      data.modelSetById = null;
    }
  }
  if (patch.visibility !== undefined || patch.organizationId !== undefined) {
    const visibility = normalizeVisibility(patch.visibility ?? row.visibility);
    data.visibility = visibility;
    data.organizationId = visibility === 'org'
      ? await resolvePublishOrg(row.ownerId, patch.organizationId !== undefined ? patch.organizationId : row.organizationId)
      : null;
  }
  if (Object.keys(data).length === 0) return toDetail(row, scope);
  // Ownership is part of the write's own WHERE (an admin's scope is unrestricted).
  const { count } = await prisma.assistant.updateMany({ where: { id, ...editableAssistantWhere(scope) }, data: data as any });
  if (count === 0) throw notFound();
  const updated = await prisma.assistant.findFirst({ where: { id, ...visibleAssistantWhere(scope) }, select: ROW_SELECT }) as Row | null;
  if (!updated) throw notFound();
  return toDetail(updated, scope);
}

/** Delete an assistant (owner or admin). Its chats keep running as normal chats (FK SET NULL). */
export async function deleteAssistant(viewer: AssistantViewer, id: string): Promise<void> {
  const scope = await adultScope(viewer);
  const { count } = await prisma.assistant.deleteMany({ where: { id, ...editableAssistantWhere(scope) } });
  if (count > 0) {
    logger.info(`assistants: ${scope.userId} deleted assistant ${id}`);
    return;
  }
  const visible = await prisma.assistant.findFirst({ where: { id, ...visibleAssistantWhere(scope) }, select: { id: true } });
  throw visible ? cannotEdit() : notFound();
}

/**
 * Copy an assistant the caller can see into one they own: private, no
 * admin-only fields (the model is never copied), and no knowledge unless the
 * caller owns the original (knowledge is a reference to the owner's documents).
 */
export async function duplicateAssistant(viewer: AssistantViewer, id: string): Promise<AssistantDetailDto> {
  const scope = await adultScope(viewer);
  const src = await prisma.assistant.findFirst({ where: { id, ...visibleAssistantWhere(scope) }, select: ROW_SELECT }) as Row | null;
  if (!src) throw notFound();
  const name = `${src.name} (copy)`.slice(0, ASSISTANT_LIMITS.nameMax);
  const groups = normalizeAssistantToolGroups(src.toolGroups);
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `assistants:${scope.userId}`);
    const count = await tx.assistant.count({ where: { ownerId: scope.userId } });
    if (count >= ASSISTANT_LIMITS.maxPerUser) {
      throw new AppError(400, `You can have up to ${ASSISTANT_LIMITS.maxPerUser} assistants. Delete one to add another.`);
    }
    return tx.assistant.create({
      data: {
        ownerId: scope.userId,
        name,
        description: src.description ?? '',
        emoji: src.emoji ?? null,
        instructions: src.instructions ?? '',
        starters: normalizeStarters(src.starters),
        knowledgeDocumentIds: src.ownerId === scope.userId ? (src.knowledgeDocumentIds ?? []) : [],
        toolGroups: groups === null ? undefined : (groups as any),
        model: null,
        modelSetById: null,
        visibility: 'private',
        organizationId: null,
      },
      select: ROW_SELECT,
    });
  }) as Row;
  return toDetail(row, scope);
}

// ── Sharing ──────────────────────────────────────────────────────────────────

export interface AssistantShareDto {
  id: string;
  type: 'user' | 'group';
  user?: { id: string; name: string; email: string };
  group?: { id: string; name: string };
  createdAt: Date;
}

/**
 * The groups a user may share to: every SCIM group in a workspace where they
 * are OWNER or ADMIN, plus the groups that list them in their other
 * workspaces (a plain member never enumerates a workspace's groups).
 */
export async function listShareableGroups(viewer: AssistantViewer): Promise<Array<{ id: string; name: string; workspace: string; memberCount: number }>> {
  const scope = await adultScope(viewer);
  const memberships = await prisma.membership.findMany({
    where: { userId: scope.userId, deactivatedAt: null },
    select: { organizationId: true, role: true, organization: { select: { name: true } } },
    take: 100,
  });
  if (!memberships.length) return [];
  const senior = memberships.filter((m) => m.role === 'OWNER' || m.role === 'ADMIN').map((m) => m.organizationId);
  const others = memberships.filter((m) => !senior.includes(m.organizationId)).map((m) => m.organizationId);
  const or: any[] = [];
  if (senior.length) or.push({ organizationId: { in: senior } });
  if (others.length) or.push({ organizationId: { in: others }, members: { has: scope.userId } });
  const groups = await prisma.scimGroup.findMany({
    where: { OR: or },
    select: { id: true, displayName: true, organizationId: true, members: true },
    orderBy: [{ displayName: 'asc' }],
    take: 500,
  });
  const orgName = new Map(memberships.map((m) => [m.organizationId, m.organization?.name ?? 'Workspace']));
  return groups.map((g) => ({ id: g.id, name: g.displayName, workspace: orgName.get(g.organizationId) ?? 'Workspace', memberCount: (g.members ?? []).length }));
}

async function sharesFor(assistantId: string): Promise<AssistantShareDto[]> {
  const rows = await prisma.assistantShare.findMany({
    where: { assistantId },
    orderBy: [{ createdAt: 'asc' }],
    select: { id: true, userId: true, groupId: true, createdAt: true, user: { select: { id: true, name: true, firstName: true, lastName: true, email: true } } },
    take: ASSISTANT_LIMITS.sharesMax,
  });
  const groupIds = rows.map((r) => r.groupId).filter((g): g is string => !!g);
  const groups = groupIds.length ? await prisma.scimGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, displayName: true } }) : [];
  const groupName = new Map(groups.map((g) => [g.id, g.displayName]));
  return rows.map((r) => r.userId
    ? { id: r.id, type: 'user' as const, user: { id: r.userId, name: ownerName(r.user as any), email: r.user?.email ?? '' }, createdAt: r.createdAt }
    : { id: r.id, type: 'group' as const, group: { id: r.groupId!, name: groupName.get(r.groupId!) ?? 'Removed group' }, createdAt: r.createdAt });
}

/** The shares of an assistant (owner or admin). */
export async function listShares(viewer: AssistantViewer, id: string): Promise<AssistantShareDto[]> {
  const scope = await adultScope(viewer);
  await editableRow(scope, id);
  return sharesFor(id);
}

const NO_SUCH_ACCOUNT = 'No account found with that email that you can share with.';

/**
 * Share with a user (by email) or a group. A private assistant becomes
 * 'shared'. A Digby Kids account can receive a share only from its parent (who
 * owns the assistant) or an admin; any other attempt reads exactly like an
 * unknown address.
 */
export async function addShare(viewer: AssistantViewer, id: string, target: { email?: string; groupId?: string }) {
  const scope = await adultScope(viewer);
  const row = await editableRow(scope, id);
  const existingCount = await prisma.assistantShare.count({ where: { assistantId: id } });
  if (existingCount >= ASSISTANT_LIMITS.sharesMax) {
    throw new AppError(400, `An assistant can be shared with up to ${ASSISTANT_LIMITS.sharesMax} people and groups.`);
  }
  let data: { assistantId: string; userId?: string; groupId?: string; createdById: string };
  if (target.email) {
    const email = target.email.trim().toLowerCase();
    let invitee = await prisma.user.findUnique({ where: { email }, select: { id: true, isChild: true, parentId: true, isActive: true, deletedAt: true } });
    if (!invitee) {
      invitee = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, isChild: true, parentId: true, isActive: true, deletedAt: true } });
    }
    if (!invitee || invitee.isActive === false || invitee.deletedAt) throw new AppError(404, NO_SUCH_ACCOUNT);
    if (invitee.id === row.ownerId) throw new AppError(400, 'The owner already has this assistant.');
    if (invitee.isChild) {
      const parentOwner = invitee.parentId === scope.userId && row.ownerId === scope.userId;
      if (!parentOwner && !scope.admin) throw new AppError(404, NO_SUCH_ACCOUNT);
    }
    data = { assistantId: id, userId: invitee.id, createdById: scope.userId };
  } else if (target.groupId) {
    const allowed = await listShareableGroups(viewer);
    if (!allowed.some((g) => g.id === target.groupId)) throw new AppError(404, 'Group not found.');
    data = { assistantId: id, groupId: target.groupId, createdById: scope.userId };
  } else {
    throw new AppError(400, 'Give an email or a group to share with.');
  }
  const dup = await prisma.assistantShare.findFirst({
    where: { assistantId: id, ...(data.userId ? { userId: data.userId } : { groupId: data.groupId }) },
    select: { id: true },
  });
  if (!dup) {
    try {
      await prisma.assistantShare.create({ data });
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err; // a racing duplicate is the same outcome
    }
  }
  if (normalizeVisibility(row.visibility) === 'private') {
    await prisma.assistant.updateMany({ where: { id, ...editableAssistantWhere(scope) }, data: { visibility: 'shared' } });
  }
  return { shares: await sharesFor(id), visibility: normalizeVisibility(row.visibility) === 'private' ? 'shared' : normalizeVisibility(row.visibility) };
}

/** Remove one share (owner or admin). */
export async function removeShare(viewer: AssistantViewer, id: string, shareId: string) {
  const scope = await adultScope(viewer);
  await editableRow(scope, id);
  const { count } = await prisma.assistantShare.deleteMany({ where: { id: shareId, assistantId: id } });
  if (count === 0) throw new AppError(404, 'Share not found');
  return { shares: await sharesFor(id) };
}

// ── Using an assistant ───────────────────────────────────────────────────────

/**
 * "Start chat with <assistant>": a new chat (filed like any new chat) carrying
 * the assistant. Kids may start one with an assistant their parent or an admin
 * shared with them.
 */
export async function startAssistantChat(viewer: AssistantViewer, id: string) {
  const scope = await resolveAssistantScope(viewer);
  const row = await prisma.assistant.findFirst({
    where: { id, ...visibleAssistantWhere(scope) },
    select: { id: true, name: true, emoji: true, description: true, starters: true },
  });
  if (!row) throw notFound();
  const crossModelService = (await import('../crossmodel.service')).default;
  const chat = await crossModelService.createChat(scope.userId, 'New chat', 'auto', null, false, { assistantId: row.id });
  return {
    chat: { ...chat, assistantId: row.id },
    assistant: { id: row.id, name: row.name, emoji: row.emoji ?? null, description: row.description ?? '', starters: normalizeStarters(row.starters) },
  };
}
