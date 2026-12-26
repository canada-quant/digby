/**
 * Progressive-Disclosure Tier-0 Memory & Knowledge Manifest (Memory & Context Upgrade — Phase 3).
 *
 * Rather than dumping every project document, entity, or sibling workspace into
 * the system prompt, injects a compact (~150–350 token), 60s-cached, KV-cache-stable
 * Table of Contents into Tier-0 `cacheStableContext` so the model KNOWS WHAT IT KNOWS
 * and pulls details on demand via:
 *   - `get_document_outline` (hierarchical TOC of any Knowledge Base doc)
 *   - `query_knowledge_graph` (1-hop/2-hop + historical entity facts)
 *   - `list_learnings` / `manage_learning` (review pending proposed procedural learnings)
 *   - `recall_past_chats` (hybrid episodic recall across sibling projects/chats)
 *
 * Strictly enforces `sharedRestricted` (CHAT-14) and `projectMemoryIsolated` (User Space)
 * boundaries. Best-effort fail-open: never throws, never blocks a turn.
 */

import prisma from '../../../config/database';
import { listTopScopeEntities } from './knowledge-graph.service';
import { listProceduralLearnings } from './procedural-learnings.service';
import { filterCrossProjectEnabledIds } from './memory-access';
import { excludeUserSpaceWhere } from '../platform/user-space-policy';
import { stripPgUnsafe } from './text-utils';
import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';

const TOC_CACHE_TTL_MS = 60_000;
const TOC_CACHE_MAX_ENTRIES = 500;
const tocCache = new Map<string, { at: number; block: string }>();
const userEpochs = new Map<string, number>();

function setTocCache(key: string, entry: { at: number; block: string }): void {
  if (tocCache.has(key)) tocCache.delete(key);
  tocCache.set(key, entry);
  while (tocCache.size > TOC_CACHE_MAX_ENTRIES) {
    const oldest = tocCache.keys().next().value;
    if (oldest === undefined) break;
    tocCache.delete(oldest);
  }
}

function bumpUserEpoch(userId: string): void {
  const next = (userEpochs.get(userId) ?? 0) + 1;
  userEpochs.delete(userId);
  userEpochs.set(userId, next);
  while (userEpochs.size > TOC_CACHE_MAX_ENTRIES * 2) {
    const oldest = userEpochs.keys().next().value;
    if (oldest === undefined) break;
    userEpochs.delete(oldest);
  }
}

export function __clearMemoryTocCacheForTests(): void {
  tocCache.clear();
  userEpochs.clear();
}

function invalidateLocalTocForUser(userId: string): void {
  if (!userId) return;
  bumpUserEpoch(userId);
  const prefix = `${userId}:`;
  for (const key of tocCache.keys()) {
    if (key.startsWith(prefix)) tocCache.delete(key);
  }
}

registerMemoryCacheInvalidationListener('toc', invalidateLocalTocForUser);

/** Invalidate all cached Tier-0 Memory TOC entries for one user (after fact/KG forget or Studio edits). */
export function invalidateMemoryTocCacheForUser(userId: string): void {
  if (!userId) return;
  invalidateLocalTocForUser(userId);
  broadcastMemoryCacheInvalidation('toc', userId);
}

function sanitizeManifestLabel(raw: string, fallback = 'Untitled', maxChars = 120): string {
  const cleaned = stripPgUnsafe(String(raw ?? ''))
    .replace(/\[\/?MEMORY\s*&\s*KNOWLEDGE\s*MANIFEST[^\]]*\]/gi, '')
    .replace(/```+/g, "'")
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const bounded = stripPgUnsafe(cleaned.slice(0, maxChars)).trim();
  return bounded || fallback;
}

export interface MemoryTocInput {
  userId: string | null;
  projectId: string | null;
  projectChainIds?: string[];
  projectMemoryIsolated?: boolean;
  /** When false (project opted out of cross-project memory), omit sibling projects. */
  crossProjectMemory?: boolean;
  sharedRestricted?: boolean;
  /** Ghost mode chats never read or surface user memory/projects. */
  ghostMode?: boolean;
}

export interface MemoryTocData {
  kbDocs: Array<{ id: string; name: string; chunkCount: number }>;
  entities: Array<{ name: string; type: string }>;
  pendingLearningsCount: number;
  siblingProjects: Array<{ id: string; name: string }>;
}

/**
 * Pure renderer for the Tier-0 Memory & Knowledge Manifest. Exported for unit tests.
 */
export function formatMemoryTocBlock(data: MemoryTocData): string {
  const lines: string[] = [];

  if (data.kbDocs.length > 0) {
    const items = data.kbDocs
      .slice(0, 10)
      .map((d) => `"${sanitizeManifestLabel(d.name, 'Untitled')}" (id:${sanitizeManifestLabel(d.id, 'doc', 64)}, ${d.chunkCount} chunks)`)
      .join('; ');
    lines.push(`• Project KB documents (${data.kbDocs.length}): ${items} — call get_document_outline({ documentId }) to browse headings/sections.`);
  }

  if (data.entities.length > 0) {
    const items = data.entities
      .slice(0, 10)
      .map((e) => `${sanitizeManifestLabel(e.name, 'Entity')} (${sanitizeManifestLabel(e.type, 'entity', 40)})`)
      .join(', ');
    lines.push(`• Active knowledge-graph entities: ${items} — call query_knowledge_graph({ query }) for relationships or history.`);
  }

  if (data.pendingLearningsCount > 0) {
    lines.push(`• Pending workflow learnings awaiting review: ${data.pendingLearningsCount} — call list_learnings({ status: "proposed" }) if the user asks to review them.`);
  }

  if (data.siblingProjects.length > 0) {
    const items = data.siblingProjects
      .slice(0, 8)
      .map((p) => `"${sanitizeManifestLabel(p.name, 'Project')}"`)
      .join(', ');
    lines.push(`• User's other active projects: ${items} — call recall_past_chats or list_projects when cross-project context helps.`);
  }

  if (!lines.length) return '';

  return [
    '[MEMORY & KNOWLEDGE MANIFEST — PULL ON DEMAND]',
    ...lines,
    '[/MEMORY & KNOWLEDGE MANIFEST]',
  ].join('\n');
}

/**
 * Load and format the compact Tier-0 Memory TOC (60s-cached, bounded parallel queries).
 */
export async function buildMemoryTocBlock(input: MemoryTocInput): Promise<string> {
  if (!input.userId || input.sharedRestricted || input.ghostMode) return '';

  const effectiveProjectIds = input.projectMemoryIsolated
    ? []
    : Array.from(new Set([...(input.projectChainIds || []), ...(input.projectId ? [input.projectId] : [])].filter(Boolean)));
  const leafProjectId = input.projectMemoryIsolated ? null : (input.projectId || effectiveProjectIds[effectiveProjectIds.length - 1] || null);
  // Sibling owned projects and user-scope KG entities are listed whenever cross-project
  // memory is enabled (including on projectless and User Space chats), while User Space's
  // own hidden KB docs stay isolated and `sharedRestricted` returns empty above.
  const allowSiblings = input.crossProjectMemory !== false;
  const allowUserEntities = input.projectMemoryIsolated
    ? input.crossProjectMemory === true
    : input.crossProjectMemory !== false;

  const cacheKey = `${input.userId}:${effectiveProjectIds.join(',')}:${leafProjectId ?? ''}:${input.projectMemoryIsolated ? 'iso' : 'std'}:${allowSiblings ? 'sib' : 'nosib'}:${allowUserEntities ? 'ue' : 'noue'}`;
  const now = Date.now();
  const cached = tocCache.get(cacheKey);
  if (cached) {
    if (now - cached.at < TOC_CACHE_TTL_MS) return cached.block;
    tocCache.delete(cacheKey);
  }

  const epochBefore = userEpochs.get(input.userId) ?? 0;
  let anyFailed = false;
  try {
    const [kbDocsRaw, entities, pendingUser, pendingProj, siblingRaw] = await Promise.all([
      effectiveProjectIds.length > 0
        ? (prisma as any).projectDocument
            ?.findMany?.({
              where: { projectId: { in: effectiveProjectIds }, status: 'ready' },
              orderBy: { createdAt: 'desc' },
              take: 10,
              select: { id: true, name: true, chunkCount: true },
            })
            .catch(() => { anyFailed = true; return []; })
        : Promise.resolve([]),
      (!input.projectMemoryIsolated && effectiveProjectIds.length > 0) || allowUserEntities
        ? listTopScopeEntities({
            userId: input.userId,
            projectIds: effectiveProjectIds,
            limit: 10,
            projectOnly: !allowUserEntities,
          }).catch(() => { anyFailed = true; return []; })
        : Promise.resolve([]),
      listProceduralLearnings('user', input.userId, { status: 'proposed' }).catch(() => { anyFailed = true; return []; }),
      leafProjectId
        ? listProceduralLearnings('project', leafProjectId, { status: 'proposed' }).catch(() => { anyFailed = true; return []; })
        : Promise.resolve([]),
      allowSiblings
        ? (prisma as any).crossModelProject
            ?.findMany?.({
              where: {
                userId: input.userId,
                archivedAt: null,
                ...excludeUserSpaceWhere(),
                ...(effectiveProjectIds.length ? { id: { notIn: effectiveProjectIds } } : {}),
              },
              orderBy: { updatedAt: 'desc' },
              take: 24,
              select: { id: true, name: true },
            })
            .catch(() => { anyFailed = true; return []; })
        : Promise.resolve([]),
    ]);

    const kbDocs = Array.isArray(kbDocsRaw)
      ? kbDocsRaw.map((d: any) => ({
          id: String(d.id),
          name: String(d.name || 'Untitled'),
          chunkCount: Number(d.chunkCount || 0),
        }))
      : [];

    const candidateSiblings = Array.isArray(siblingRaw)
      ? siblingRaw
          .filter((p: any) => p && typeof p.name === 'string' && !p.name.startsWith('__'))
          .map((p: any) => ({ id: String(p.id), name: String(p.name) }))
      : [];
    const enabledSiblingSet = candidateSiblings.length > 0
      ? new Set(await filterCrossProjectEnabledIds(candidateSiblings.map((p) => p.id)))
      : new Set<string>();
    const siblingProjects = candidateSiblings.filter((p) => enabledSiblingSet.has(p.id)).slice(0, 8);

    const block = formatMemoryTocBlock({
      kbDocs,
      entities,
      pendingLearningsCount: (Array.isArray(pendingUser) ? pendingUser.length : 0) + (Array.isArray(pendingProj) ? pendingProj.length : 0),
      siblingProjects,
    });

    if (!anyFailed && (userEpochs.get(input.userId) ?? 0) === epochBefore) {
      setTocCache(cacheKey, { at: Date.now(), block });
    }
    return block;
  } catch {
    return '';
  }
}
