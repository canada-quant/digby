/**
 * Sidebar folder/project tree builder & recursive lineage grouping — pure, unit-tested.
 * Mirrors frontend/app/digby/page.tsx + frontend/lib/chat-lineage.ts + chat-recency.ts:
 *   - Excludes hidden personal User Space (`isUserSpace`), Framework (`isFrameworkProject`),
 *     archived projects, and fleet-dedicated project folders (`fleetHidden.projectIds`).
 *   - Stamps shared projects with `isSharedFolder: true` and dedupes against owned.
 *   - Hides ONLY platform Fleet Supervisor / framework chats (`fleetHidden.chatIds`,
 *     `isSupervisor`), archived chats, and chats inside hidden framework/fleet/archived
 *     projects — NEVER hiding user project supervisors (`isProjectSupervisor`) or
 *     user-project / spawned child sub-sessions (`parentChatId`).
 *   - Chats filed in the hidden personal User Space render in `ungroupedChats` (User Space P3 §5),
 *     unless their `parentChatId` lives in a visible folder (so un-filed sub-spawns stay attached
 *     to their spawning parent in that folder).
 *   - `buildSidebarChatTree` builds a recursive `parent → sub-session → sub-spawn` tree using
 *     `parentChatId` first and `displayParentChatId` as fallback (cycle-safe, flat fallback when
 *     parent is absent — nothing is ever hidden).
 *   - `groupChatTreesByDate` builds the lineage tree BEFORE bucketing by recency so a child
 *     spawned today under a parent from yesterday never detaches into a separate date bucket.
 */

import type { CrossModelChat, FleetHiddenIds, Project, SharedProject } from '@digby/api';
import { bucketForChat, type ChatDateBucket } from './chat-groups';

export interface FolderNode {
  project: Project;
  children: FolderNode[];
  chats: CrossModelChat[];
}

export interface FolderTreeResult {
  visibleProjects: Project[];
  tree: FolderNode[];
  ungroupedChats: CrossModelChat[];
}

export interface SidebarChatGroup<T extends CrossModelChat = CrossModelChat> {
  chat: T;
  children: T[];
}

export interface SidebarChatNode<T extends CrossModelChat = CrossModelChat> {
  chat: T;
  children: Array<SidebarChatNode<T>>;
  /** Total count of direct + deeper descendants under this node. */
  descendantCount: number;
  /** Newest activity timestamp (ms) across this node and all descendants. */
  latestActivityMs: number;
}

export interface SidebarDateSection<T extends CrossModelChat = CrossModelChat> {
  key: ChatDateBucket;
  roots: Array<SidebarChatNode<T>>;
}

function activityMs(chat: { lastMessageAt?: string | null; updatedAt?: string | null; createdAt?: string | null }): number {
  const raw = chat.lastMessageAt || chat.updatedAt || chat.createdAt;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

export function visibleProjectsFrom(
  owned: Project[],
  shared: SharedProject[],
  fleetHidden?: FleetHiddenIds | null
): Project[] {
  const hiddenProjectIds = new Set(fleetHidden?.projectIds ?? []);
  const ownVisible = owned.filter(
    (p) => !p.isUserSpace && !p.isFrameworkProject && !p.archivedAt && !hiddenProjectIds.has(p.id)
  );
  const ownIds = new Set(ownVisible.map((p) => p.id));
  const sharedVisible = shared
    .filter(
      (p) =>
        !p.archivedAt &&
        !p.isUserSpace &&
        !p.isFrameworkProject &&
        !hiddenProjectIds.has(p.id) &&
        !ownIds.has(p.id)
    )
    .map((p) => ({ ...p, isSharedFolder: true }));
  return [...ownVisible, ...sharedVisible];
}

export function buildFolderTree(
  owned: Project[],
  shared: SharedProject[],
  chats: CrossModelChat[],
  fleetHidden?: FleetHiddenIds | null
): FolderTreeResult {
  const hiddenChatIds = new Set(fleetHidden?.chatIds ?? []);
  const hiddenProjectIds = new Set(fleetHidden?.projectIds ?? []);
  const userSpaceIds = new Set(
    [...owned, ...shared].filter((p) => p.isUserSpace).map((p) => p.id)
  );
  const suppressedProjectIds = new Set(
    [...owned, ...shared]
      .filter((p) => !p.isUserSpace && (p.isFrameworkProject || p.archivedAt || hiddenProjectIds.has(p.id)))
      .map((p) => p.id)
  );
  for (const pid of hiddenProjectIds) suppressedProjectIds.add(pid);

  const visibleProjects = visibleProjectsFrom(owned, shared, fleetHidden);
  const byId = new Map<string, FolderNode>();
  for (const project of visibleProjects) {
    byId.set(project.id, { project, children: [], chats: [] });
  }

  const roots: FolderNode[] = [];
  for (const node of byId.values()) {
    const pid = node.project.parentId;
    const parent = pid && pid !== node.project.id ? byId.get(pid) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const sortNodes = (nodes: FolderNode[]) => {
    nodes.sort((a, b) => a.project.name.localeCompare(b.project.name));
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(roots);

  // Filter visible chats first so we can resolve parent-folder inheritance for
  // un-filed sub-spawns whose parent lives inside a visible folder.
  const visibleChats: CrossModelChat[] = [];
  for (const chat of chats) {
    if (chat.archivedAt) continue;
    // Hide ONLY the platform Fleet Supervisor (`isSupervisor`), backend-derived
    // fleet/framework chats (`fleetHidden.chatIds`), and chats inside hidden
    // framework/fleet/archived folders. User project supervisors (`isProjectSupervisor`)
    // and spawned child sub-sessions (`parentChatId`) stay visible in their folders!
    if (chat.isSupervisor) continue;
    if (hiddenChatIds.has(chat.id)) continue;
    if (chat.projectId && suppressedProjectIds.has(chat.projectId)) continue;
    visibleChats.push(chat);
  }

  const chatById = new Map<string, CrossModelChat>(visibleChats.map((c) => [c.id, c]));

  // If a sub-spawn has no explicit visible folder (null or userSpace), walk its
  // parentChatId chain to see if an ancestor lives in a visible folder so it
  // stays nested with its parent instead of drifting into ungrouped Chats.
  const resolveFolderNode = (chat: CrossModelChat): FolderNode | undefined => {
    if (chat.projectId && byId.has(chat.projectId)) return byId.get(chat.projectId);
    if (chat.projectId && !userSpaceIds.has(chat.projectId)) return undefined;
    let cur: CrossModelChat | undefined = chat;
    const seen = new Set<string>([chat.id]);
    while (cur?.parentChatId && !seen.has(cur.parentChatId)) {
      seen.add(cur.parentChatId);
      const parent = chatById.get(cur.parentChatId);
      if (!parent) break;
      if (parent.projectId && byId.has(parent.projectId)) return byId.get(parent.projectId);
      cur = parent;
    }
    return undefined;
  };

  const ungroupedChats: CrossModelChat[] = [];
  for (const chat of visibleChats) {
    const node = resolveFolderNode(chat);
    if (node) {
      node.chats.push(chat);
    } else if (!chat.projectId || userSpaceIds.has(chat.projectId)) {
      ungroupedChats.push(chat);
    }
  }

  const sortFolderChats = (nodes: FolderNode[]) => {
    for (const n of nodes) {
      n.chats.sort((a, b) => activityMs(b) - activityMs(a));
      sortFolderChats(n.children);
    }
  };
  sortFolderChats(roots);

  return { visibleProjects, tree: roots, ungroupedChats };
}

/**
 * Build a recursive `parent → sub-session → sub-spawn` tree from a chat list.
 * Direct `parentChatId` always wins when present in the list; `displayParentChatId`
 * is the fallback when `parentChatId` is absent or off-list. Cycle-safe: every
 * chat renders, none lost. Each level is ordered by newest recursive subtree activity.
 */
export function buildSidebarChatTree<T extends CrossModelChat>(chats: T[]): Array<SidebarChatNode<T>> {
  const byId = new Map<string, T>(chats.map((c) => [c.id, c]));

  const directParent = (chat: T): string | null => {
    const p = chat.parentChatId;
    if (p && p !== chat.id && byId.has(p)) return p;
    const d = chat.displayParentChatId;
    if (d && d !== chat.id && byId.has(d)) return d;
    return null;
  };

  // Cycle guard: compute effective parent id, dropping any back-edge that would
  // form a cycle so every node is reachable from a root.
  const parentOf = new Map<string, string | null>();
  for (const chat of chats) {
    const candidate = directParent(chat);
    if (!candidate) {
      parentOf.set(chat.id, null);
      continue;
    }
    let cur: string | null = candidate;
    const seen = new Set<string>([chat.id]);
    let cycles = false;
    while (cur) {
      if (seen.has(cur)) {
        cycles = true;
        break;
      }
      seen.add(cur);
      const nextChat = byId.get(cur);
      cur = nextChat ? directParent(nextChat) : null;
    }
    parentOf.set(chat.id, cycles ? null : candidate);
  }

  const nodeMap = new Map<string, SidebarChatNode<T>>();
  for (const chat of chats) {
    nodeMap.set(chat.id, {
      chat,
      children: [],
      descendantCount: 0,
      latestActivityMs: activityMs(chat),
    });
  }

  const roots: Array<SidebarChatNode<T>> = [];
  for (const chat of chats) {
    const node = nodeMap.get(chat.id)!;
    const pid = parentOf.get(chat.id);
    if (pid && nodeMap.has(pid)) {
      nodeMap.get(pid)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const finalize = (node: SidebarChatNode<T>): void => {
    let totalDesc = 0;
    let newest = activityMs(node.chat);
    for (const child of node.children) {
      finalize(child);
      totalDesc += 1 + child.descendantCount;
      if (child.latestActivityMs > newest) newest = child.latestActivityMs;
    }
    node.children.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
    node.descendantCount = totalDesc;
    node.latestActivityMs = newest;
  };

  for (const root of roots) finalize(root);
  roots.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
  return roots;
}

/**
 * Group ungrouped chats by parent lineage FIRST (`buildSidebarChatTree`), then
 * place each root+descendants subtree into its recency bucket (`Today`,
 * `Yesterday`, `Previous 7 days`, `Older`) based on the subtree's newest
 * activity — mirrors web `groupRowsByRecency(flattenChatGroups(groupChatsByParent(...)))`.
 * A child spawned today under a parent from yesterday stays nested under its parent!
 */
export function groupChatTreesByDate<T extends CrossModelChat>(
  chats: T[],
  now = new Date()
): Array<SidebarDateSection<T>> {
  const roots = buildSidebarChatTree(chats.filter((c) => !c.archivedAt));
  const buckets: Record<ChatDateBucket, Array<SidebarChatNode<T>>> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  };
  for (const root of roots) {
    const stamp = root.latestActivityMs > 0 ? new Date(root.latestActivityMs).toISOString() : root.chat.updatedAt;
    const bucket = bucketForChat({ updatedAt: stamp, createdAt: root.chat.createdAt }, now);
    buckets[bucket].push(root);
  }
  const order: ChatDateBucket[] = ['today', 'yesterday', 'week', 'older'];
  return order
    .filter((k) => buckets[k].length > 0)
    .map((key) => ({ key, roots: buckets[key] }));
}

/** Flat 1-level parent grouping (kept for compatibility; built over `buildSidebarChatTree`). */
export function groupSidebarChatsByParent<T extends CrossModelChat>(chats: T[]): Array<SidebarChatGroup<T>> {
  const flattenDescendants = (node: SidebarChatNode<T>): T[] => {
    const out: T[] = [];
    for (const c of node.children) {
      out.push(c.chat, ...flattenDescendants(c));
    }
    return out;
  };
  return buildSidebarChatTree(chats).map((root) => ({
    chat: root.chat,
    children: flattenDescendants(root),
  }));
}

/**
 * Merge chats returned by `GET /api/digby/projects/:id` into the sidebar's
 * global `chats` list without losing already-loaded flags (e.g. `running`) or
 * lineage fields (`parentChatId`, `displayParentChatId`) — matches web
 * `frontend/app/digby/page.tsx` folder expansion.
 */
export function mergeProjectChats(
  existing: CrossModelChat[],
  folderId: string,
  incoming: CrossModelChat[]
): CrossModelChat[] {
  if (!incoming.length) return existing;
  const byId = new Map<string, CrossModelChat>(existing.map((c) => [c.id, c]));
  let changed = false;
  for (const raw of incoming) {
    if (!raw?.id) continue;
    const stamped: CrossModelChat = { ...raw, projectId: raw.projectId ?? folderId };
    const prev = byId.get(raw.id);
    if (!prev) {
      byId.set(raw.id, stamped);
      changed = true;
    } else {
      byId.set(raw.id, {
        ...prev,
        ...stamped,
        // Preserve live flags and lineage from listChats when project detail omits them
        running: stamped.running ?? prev.running,
        awaitingInput: stamped.awaitingInput ?? prev.awaitingInput,
        hasActiveSchedule: stamped.hasActiveSchedule ?? prev.hasActiveSchedule,
        parentChatId: stamped.parentChatId ?? prev.parentChatId,
        displayParentChatId: stamped.displayParentChatId ?? prev.displayParentChatId,
        isProjectSupervisor: stamped.isProjectSupervisor ?? prev.isProjectSupervisor,
      });
      changed = true;
    }
  }
  return changed ? Array.from(byId.values()) : existing;
}

export function folderBreadcrumbs(projectId: string | null | undefined, visibleProjects: Project[]): Project[] {
  if (!projectId) return [];
  const byId = new Map(visibleProjects.map((p) => [p.id, p]));
  const chain: Project[] = [];
  const seen = new Set<string>();
  let cur = byId.get(projectId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain;
}
