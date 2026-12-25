/**
 * MEMORY ACCESS GATES (owner 2026-09-14: "make sure per user gates so one user
 * can never access memory or knowledge about another user or another user's
 * projects").
 *
 * Every memory read — the unified digby_memory store, the project knowledge
 * base (project_chunks), the code index, learnings, decisions — is scoped by
 * PROJECT ID. These helpers decide which project scopes a caller may read:
 *
 *   - OWNED: crossmodel_projects.userId === userId;
 *   - MEMBER: a project_members row for the user on the project OR on any
 *     ANCESTOR folder (P2 folder-tree inheritance — access flows down);
 *   - a scope the user can neither own nor reach through membership is
 *     DROPPED from the query, never widened, never errored into a fallback.
 *
 * Cross-project blending ("owned-project blend") is deliberately narrower
 * than access: it spans only projects the caller OWNS — never member-shared
 * projects (a teammate's other work is not the caller's memory), never another
 * user's projects. Session ('session'/'chat' scope = a chat id) and 'user'
 * scopes are the caller's own by construction; callers pass their own ids.
 *
 * Pure prisma + logger (no platform import chain) so both runners can import it.
 * Fail CLOSED: a lookup error yields no authorized scopes.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { excludeUserSpaceWhere } from '../platform/user-space-policy';

const MAX_ANCESTOR_DEPTH = 12;

interface ProjectRow { id: string; userId: string; parentId: string | null; archivedAt?: Date | string | null }

/**
 * Load the candidate projects plus their whole ancestor chains (one query per
 * level, bounded). Returns id → row for every folder touched.
 */
async function loadWithAncestors(projectIds: string[]): Promise<Map<string, ProjectRow>> {
  const byId = new Map<string, ProjectRow>();
  let frontier = [...new Set(projectIds.filter((x) => typeof x === 'string' && x.length > 0))];
  for (let depth = 0; frontier.length && depth < MAX_ANCESTOR_DEPTH; depth++) {
    const rows = (await prisma.crossModelProject.findMany({
      where: { id: { in: frontier } },
      select: { id: true, userId: true, parentId: true, archivedAt: true },
    })) as ProjectRow[];
    const next: string[] = [];
    for (const r of rows) {
      byId.set(r.id, r);
      if (r.parentId && !byId.has(r.parentId)) next.push(r.parentId);
    }
    frontier = [...new Set(next)];
  }
  return byId;
}

/** Ancestor chain (self first) for a project, from a loaded map; stops at the map's edge. */
function chainOf(id: string, byId: Map<string, ProjectRow>): string[] {
  const out: string[] = [];
  let cur: string | null = id;
  const seen = new Set<string>();
  while (cur && !seen.has(cur) && out.length <= MAX_ANCESTOR_DEPTH) {
    seen.add(cur);
    out.push(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  return out;
}

/**
 * The subset of `projectIds` the user may READ memory for (owned, or a member
 * of the project or any ancestor folder). Order preserved; unknown ids dropped.
 * Fail closed on error.
 */
export async function authorizedProjectScopeIds(userId: string, projectIds: string[]): Promise<string[]> {
  if (!userId || !projectIds?.length) return [];
  try {
    const byId = await loadWithAncestors(projectIds);
    const allIds = [...byId.keys()];
    const memberRows = allIds.length
      ? await prisma.projectMember.findMany({ where: { userId, projectId: { in: allIds } }, select: { projectId: true } })
      : [];
    const memberOf = new Set(memberRows.map((m) => m.projectId));
    const out: string[] = [];
    for (const id of projectIds) {
      if (!byId.has(id)) continue; // unknown / deleted — never a scope
      const chain = chainOf(id, byId);
      const ok = chain.some((cid) => byId.get(cid)?.userId === userId || memberOf.has(cid));
      if (ok && !out.includes(id)) out.push(id);
    }
    return out;
  } catch (err: any) {
    logger.warn(`memory-access: authorization lookup failed for user ${String(userId).slice(0, 8)} — no scopes granted: ${err?.message ?? err}`);
    return [];
  }
}

/** True when the user may read memory for ONE project (owner or inherited member). */
export async function canReadProjectMemory(userId: string, projectId: string): Promise<boolean> {
  const ok = await authorizedProjectScopeIds(userId, [projectId]);
  return ok.length === 1;
}

/**
 * True when the user OWNS every one of `projectIds` (EOD review 2026-09-14):
 * cross-project blending pulls the CALLER's other owned projects into a
 * project's context — so it may only happen when the caller owns the project
 * being read. A MEMBER reading a shared project must never have their private
 * projects blended into a context the owner and other members also read.
 * Fail closed.
 */
export async function ownsAllProjects(userId: string, projectIds: string[]): Promise<boolean> {
  if (!userId || !projectIds?.length) return false;
  try {
    const ids = [...new Set(projectIds.filter((x) => typeof x === 'string' && x.length > 0))];
    const owned = await prisma.crossModelProject.count({ where: { id: { in: ids }, userId } });
    return owned === ids.length;
  } catch (err: any) {
    logger.warn(`memory-access: ownership lookup failed for user ${String(userId).slice(0, 8)} — no blend: ${err?.message ?? err}`);
    return false;
  }
}

/**
 * Filter a list of candidate project IDs to ONLY those whose effective
 * `crossProjectMemory` setting is enabled (default-on: unset -> true; explicit
 * `false` on the project OR inherited from any ancestor folder -> excluded) AND
 * (unless `opts.includeArchived`) neither the project nor any ancestor folder
 * is archived (`archivedAt != null`).
 *
 * Uses one ancestor walk + one batched `context_store` read over the touched
 * folders. Safe for partial-mock unit tests that do not stub `contextStoreEntry`.
 * Fail-closed on live DB errors.
 */
export async function filterCrossProjectEnabledIds(
  projectIds: string[],
  opts?: { includeArchived?: boolean },
): Promise<string[]> {
  const unique = [...new Set((projectIds || []).filter((x) => typeof x === 'string' && x.length > 0))];
  if (!unique.length) return [];
  const storeDelegate = (prisma as any)?.contextStoreEntry;
  if (!storeDelegate || typeof storeDelegate.findMany !== 'function') {
    return unique;
  }
  try {
    const byId = await loadWithAncestors(unique);
    const allIds = [...new Set([...unique, ...byId.keys()])];
    const nsPaths = allIds.map((id) => `${id}:settings`);
    const rows = (await storeDelegate.findMany({
      where: { namespacePath: { in: nsPaths }, key: 'state' },
      select: { namespacePath: true, value: true },
    })) as Array<{ namespacePath: string; value: any }>;

    const explicitByFolder = new Map<string, boolean>();
    for (const r of rows || []) {
      const folderId = typeof r?.namespacePath === 'string' ? r.namespacePath.replace(/:settings$/, '') : '';
      if (!folderId) continue;
      const val = r?.value;
      if (val && typeof val === 'object' && typeof val.crossProjectMemory === 'boolean') {
        explicitByFolder.set(folderId, val.crossProjectMemory);
      }
    }

    const out: string[] = [];
    for (const id of unique) {
      const chain = byId.has(id) ? chainOf(id, byId) : [id]; // leaf first -> root
      // Wave-9 F1: archiving a folder stamps only the root row; exclude both
      // archived folders and every descendant under an archived ancestor.
      if (!opts?.includeArchived && chain.some((cid) => byId.get(cid)?.archivedAt != null)) {
        continue;
      }
      let enabled = true;
      for (const cid of chain) {
        if (explicitByFolder.has(cid)) {
          enabled = explicitByFolder.get(cid)!;
          break; // nearest explicit value wins
        }
      }
      if (enabled) out.push(id);
    }
    return out;
  } catch (err: any) {
    logger.warn(`memory-access: crossProjectMemory filter failed — failing closed: ${err?.message ?? err}`);
    return [];
  }
}

/**
 * Projects the user OWNS (never member-shared) — the only set cross-project
 * blending may span. Excludes archived folders (plus their descendant subtrees)
 * and `crossProjectMemory: false` source projects by default so confidential or
 * archived folders never leak OUT. Fail closed.
 */
export async function ownedProjectIds(
  userId: string,
  opts?: {
    exclude?: string[];
    limit?: number;
    excludeUserSpace?: boolean;
    includeArchived?: boolean;
    includeIsolated?: boolean;
  },
): Promise<string[]> {
  if (!userId) return [];
  try {
    const rows = await prisma.crossModelProject.findMany({
      where: {
        userId,
        ...(opts?.includeArchived ? {} : { archivedAt: null }),
        ...(opts?.exclude?.length ? { id: { notIn: opts.exclude } } : {}),
        ...(opts?.excludeUserSpace ? excludeUserSpaceWhere() : {}),
      },
      select: { id: true },
      take: Math.min(500, Math.max(1, opts?.limit ?? 200)),
    });
    const ids = rows.map((r) => r.id);
    if (!ids.length) return [];
    if (opts?.includeIsolated) {
      if (opts?.includeArchived) return ids;
      const byId = await loadWithAncestors(ids);
      return ids.filter((id) => {
        const chain = byId.has(id) ? chainOf(id, byId) : [id];
        return !chain.some((cid) => byId.get(cid)?.archivedAt != null);
      });
    }
    return await filterCrossProjectEnabledIds(ids, { includeArchived: opts?.includeArchived });
  } catch (err: any) {
    logger.warn(`memory-access: owned-project lookup failed for user ${String(userId).slice(0, 8)}: ${err?.message ?? err}`);
    return [];
  }
}
