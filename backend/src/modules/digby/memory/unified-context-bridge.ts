/**
 * Unified Chat ↔ Coding Context Bridge (Memory & Context Upgrade — Phase 2).
 *
 * Bridges Digby's two historically separate memory worlds so Chat and Coding
 * share ONE coherent brain per user and per project:
 *   - Chat reads Coding's `UserCodingMemory` (cross-project developer/workflow
 *     preferences) and `ProjectCodingMemory` (codebase overview, commands, notes),
 *     plus approved Procedural Learnings (`Global → User → Folder Chain`), all
 *     formatted into compact, 60s-cached, KV-cache-stable blocks.
 *   - Coding reads Chat's `ProjectContextState` (recent decisions, key entities,
 *     open items) and `ProjectBriefExtras` (environments, budget, KPIs), plus
 *     approved Procedural Learnings — so decisions made in plain Chat immediately
 *     ground Coding sessions on the same project.
 *
 * Strict isolation: respects `projectMemoryIsolated` (User Space) and
 * `sharedRestricted` (CHAT-14 participants). Fail-open on every read.
 */

import { storeGet } from './context-store';
import { getMergedProjectStoreState } from '../platform/folder-inheritance';
import { loadActiveProceduralBlock } from './procedural-learnings.service';
import { clearWritingStyleCache, loadWritingStyleBlockForChat } from './writing-style-calibration';
import {
  clearCommitmentsCache,
  getCachedCommitmentsBlock,
  invalidateCommitmentsCacheForUser,
  setCachedCommitmentsBlock,
} from './commitments-cache';
import {
  broadcastMemoryCacheInvalidation,
  registerMemoryCacheInvalidationListener,
} from './memory-cache-sync';
import type { UserCodingMemory, ProjectCodingMemory } from '../coding/coding-memory.service';
import type { ProjectContextState } from '../langgraph/types';

const CACHE_TTL_MS = 60_000;
const BRIDGE_CACHE_MAX_ENTRIES = 500;
const userPrefCache = new Map<string, { at: number; prefs: string[]; notes: string[] }>();
const projectCodingCache = new Map<string, { at: number; block: string }>();

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > BRIDGE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function clearUnifiedBridgeCache(): void {
  userPrefCache.clear();
  projectCodingCache.clear();
  clearCommitmentsCache();
  clearWritingStyleCache();
}

registerMemoryCacheInvalidationListener('bridge_user', (userId) => {
  userPrefCache.delete(userId);
});
registerMemoryCacheInvalidationListener('bridge_project', (projectId) => {
  projectCodingCache.delete(projectId);
});

export function invalidateUnifiedBridgeCacheForUser(userId: string): void {
  if (!userId) return;
  userPrefCache.delete(userId);
  broadcastMemoryCacheInvalidation('bridge_user', userId);
  invalidateCommitmentsCacheForUser(userId);
}

export function invalidateUnifiedBridgeCacheForProject(projectId: string): void {
  if (!projectId) return;
  projectCodingCache.delete(projectId);
  broadcastMemoryCacheInvalidation('bridge_project', projectId);
}

/**
 * Meta-chatter or non-coding filler notes occasionally written into
 * `coding-user` memory from casual chats (e.g. "No specific tooling; latest
 * exchange involved drafting casual messaging..."). Filtering these prevents
 * stale personal chatter from riding into Tier-0 on every chat turn. Pure.
 */
const META_CHATTER_CODING_NOTE_RE = /\b(no specific tooling|no coding tooling|not coding tooling|no software|no technical tooling|latest exchange involved|derived from messaging tone|non-coding|casual messaging|not a coding session|no repository|no codebase)\b/i;

export function isMetaChatterCodingNote(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean) return true;
  return META_CHATTER_CODING_NOTE_RE.test(clean);
}

/**
 * Compact, KV-cache-stable developer/workflow preferences from Coding User Memory,
 * surfaced into Chat turns inside real project folders so preferences learned in
 * Coding carry into project chats.
 *
 * 2026 Regex-Free Pull-on-Demand Hygiene:
 *   - Strips meta-chatter / non-coding filler notes from `coding-user` memory.
 *   - In isolated plain / User Space / projectless live chats (`opts.isolated`
 *     with an active `opts.query`), developer coding preferences are NEVER forced
 *     into Tier-0 via brittle keyword regexes — the model pulls them on demand
 *     via `search_memory` whenever the conversation actually needs them.
 */
export async function loadCodingUserPreferencesForChat(
  userId: string,
  opts?: { query?: string; isolated?: boolean; allowPersonal?: boolean },
): Promise<string> {
  if (!userId) return '';
  // Pure scope-based isolation (zero keyword/regex triggers): live plain / User Space /
  // projectless chats keep Tier-0 clean unless the caller explicitly opts in for personal
  // unified workflow preferences (`allowPersonal: true`, gated off on restricted/shared turns).
  if (opts?.isolated && !opts?.allowPersonal && opts.query && opts.query.trim()) {
    return '';
  }

  const now = Date.now();
  let cached = userPrefCache.get(userId);
  if (!cached || now - cached.at >= CACHE_TTL_MS) {
    try {
      const mem = await storeGet<UserCodingMemory>([userId, 'coding-user'], 'memory');
      const prefs = Array.isArray(mem?.preferences)
        ? mem!.preferences.filter((s) => typeof s === 'string' && s.trim() && !isMetaChatterCodingNote(s)).slice(0, 10)
        : [];
      const notes = Array.isArray(mem?.notes)
        ? mem!.notes.filter((s) => typeof s === 'string' && s.trim() && !isMetaChatterCodingNote(s)).slice(0, 6)
        : [];
      cached = { at: now, prefs, notes };
      setBounded(userPrefCache, userId, cached);
    } catch {
      return '';
    }
  }
  const { prefs, notes } = cached;
  if (!prefs.length && !notes.length) return '';

  const lines = ['[SHARED WORKFLOW & CODING PREFERENCES — learned across your projects]'];
  for (const p of prefs) lines.push(`- ${p.trim().slice(0, 200)}`);
  for (const n of notes) lines.push(`- ${n.trim().slice(0, 200)}`);
  return lines.join('\n');
}

/**
 * Compact, KV-cache-stable codebase overview/commands/notes from Coding Project
 * Memory, surfaced into Chat turns inside the same project folder.
 */
export async function loadCodingProjectContextForChat(projectId: string): Promise<string> {
  if (!projectId || projectId === 'chat') return '';
  const now = Date.now();
  const cached = projectCodingCache.get(projectId);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.block;
  try {
    const mem = await storeGet<ProjectCodingMemory>([projectId, 'coding-project'], 'memory');
    const overview = typeof mem?.overview === 'string' ? mem.overview.trim().slice(0, 500) : '';
    const commands = Array.isArray(mem?.commands) ? mem!.commands.filter((s) => typeof s === 'string' && s.trim()).slice(0, 6) : [];
    const notes = Array.isArray(mem?.notes) ? mem!.notes.filter((s) => typeof s === 'string' && s.trim()).slice(0, 8) : [];
    let block = '';
    if (overview || commands.length || notes.length) {
      const lines = ['[PROJECT WORKSPACE MEMORY — shared from coding sessions in this folder]'];
      if (overview) lines.push(`Overview: ${overview}`);
      if (commands.length) lines.push(`Key commands: ${commands.map((c) => c.trim().slice(0, 120)).join(' · ')}`);
      for (const n of notes) lines.push(`- ${n.trim().slice(0, 200)}`);
      block = lines.join('\n');
    }
    setBounded(projectCodingCache, projectId, { at: now, block });
    return block;
  } catch {
    return '';
  }
}

/**
 * Compact, 60s-cached summary of the owner's top open "Waiting on you"
 * commitments (deadlines, open loops, decisions, meetings) so every chat and
 * session shares live ambient awareness of what is currently waiting on them.
 * Never carries mail bodies or raw UUIDs; strictly owner-scoped and fail-open.
 */
export async function loadActiveCommitmentsForChat(userId: string): Promise<string> {
  if (!userId) return '';
  const now = Date.now();
  const cached = getCachedCommitmentsBlock(userId, now);
  if (cached !== undefined) return cached;
  try {
    const prisma = (await import('../../../config/database')).default;
    const model: any = (prisma as any)?.namedAgentFinding;
    if (!model || typeof model.findMany !== 'function') return '';
    const rows: any[] = await model.findMany({
      where: { ownerId: userId, status: 'open', agent: { archivedAt: null } },
      orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
      take: 10,
      select: { key: true, kind: true, source: true, title: true, dueAt: true },
    });
    const seen = new Set<string>();
    const items: string[] = [];
    for (const r of rows) {
      const dedupe = typeof r?.key === 'string' && r.key.trim() ? r.key.trim() : null;
      if (dedupe) {
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
      }
      const title = String(r?.title ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 120);
      if (!title) continue;
      const kind = String(r?.kind ?? 'open_loop').replace(/_/g, ' ');
      const src = String(r?.source ?? '').replace(/_/g, ' ');
      const due = r?.dueAt instanceof Date
        ? ` · due ${r.dueAt.toISOString().slice(0, 10)}`
        : typeof r?.dueAt === 'string' && r.dueAt
          ? ` · due ${r.dueAt.slice(0, 10)}`
          : '';
      items.push(`- [${kind}${src ? ` · ${src}` : ''}${due}] ${title}`);
      if (items.length >= 5) break;
    }
    const block = items.length
      ? [
          '[ACTIVE "WAITING ON YOU" COMMITMENTS — use list_waiting_items / resolve_waiting_item for details or updates]',
          ...items,
        ].join('\n')
      : '';
    setCachedCommitmentsBlock(userId, block, now);
    return block;
  } catch {
    return '';
  }
}

/**
 * Assemble the unified cache-stable bridge block for Chat turns:
 *   1. Approved Procedural Learnings (Global → User → Folder Chain)
 *   2. Shared Writing Style Profile
 *   3. Shared Coding User Preferences (when userId is present)
 *   4. Shared Coding Project Workspace Memory (when in a non-isolated project)
 *   5. Active Open Commitments (cross-chat ambient awareness)
 */
export async function buildUnifiedChatBridgeBlock(opts: {
  userId?: string | null;
  projectId?: string | null;
  projectChainIds?: string[];
  projectMemoryIsolated?: boolean;
  sharedRestricted?: boolean;
  allowPersonalCodingPrefs?: boolean;
  query?: string;
}): Promise<string> {
  if (opts.sharedRestricted) return '';
  const effectiveProjectId = opts.projectMemoryIsolated ? null : (opts.projectId && opts.projectId !== 'chat' ? opts.projectId : null);
  const chainIds = effectiveProjectId
    ? (opts.projectChainIds?.length ? opts.projectChainIds : [effectiveProjectId])
    : [];
  const [procedural, writingStyle, codingUser, codingProject, commitments] = await Promise.all([
    loadActiveProceduralBlock({ userId: opts.userId, projectChainIds: chainIds }),
    opts.userId ? loadWritingStyleBlockForChat(opts.userId) : Promise.resolve(''),
    opts.userId
      ? loadCodingUserPreferencesForChat(opts.userId, {
          query: opts.query,
          isolated: opts.projectMemoryIsolated || !effectiveProjectId,
          allowPersonal: opts.allowPersonalCodingPrefs === true,
        })
      : Promise.resolve(''),
    effectiveProjectId ? loadCodingProjectContextForChat(effectiveProjectId) : Promise.resolve(''),
    opts.userId ? loadActiveCommitmentsForChat(opts.userId) : Promise.resolve(''),
  ]);
  return [procedural, writingStyle, codingUser, codingProject, commitments].filter(Boolean).join('\n\n');
}

/**
 * Assemble the unified chat-decisions + procedural-learnings block for Coding
 * sessions so decisions made in plain Chat immediately inform Coding workers.
 */
export async function buildChatDecisionsBridgeForCoding(opts: {
  userId?: string | null;
  projectId?: string | null;
  projectChainIds?: string[];
  projectMemoryIsolated?: boolean;
  sharedRestricted?: boolean;
}): Promise<string> {
  if (opts.sharedRestricted) return '';
  const pid = opts.projectMemoryIsolated ? null : (opts.projectId && opts.projectId !== 'chat' ? opts.projectId : null);
  const chainIds = pid ? (opts.projectChainIds?.length ? opts.projectChainIds : [pid]) : [];
  const [procedural, chatProjectState] = await Promise.all([
    loadActiveProceduralBlock({ userId: opts.userId, projectChainIds: chainIds }),
    pid
      ? getMergedProjectStoreState<ProjectContextState>(pid, 'context').catch(() => null)
      : Promise.resolve(null),
  ]);

  const parts: string[] = [];
  if (procedural) parts.push(procedural);
  if (chatProjectState) {
    const lines: string[] = [];
    if (typeof chatProjectState.summary === 'string' && chatProjectState.summary.trim()) {
      lines.push(`Summary: ${chatProjectState.summary.trim().slice(0, 400)}`);
    }
    if (Array.isArray(chatProjectState.recentDecisions) && chatProjectState.recentDecisions.length > 0) {
      lines.push('Recent chat decisions:');
      for (const d of chatProjectState.recentDecisions.slice(0, 8)) {
        if (typeof d === 'string' && d.trim()) lines.push(`  - ${d.trim().slice(0, 220)}`);
      }
    }
    if (Array.isArray(chatProjectState.openItems) && chatProjectState.openItems.length > 0) {
      lines.push('Open items:');
      for (const o of chatProjectState.openItems.slice(0, 5)) {
        if (typeof o === 'string' && o.trim()) lines.push(`  - ${o.trim().slice(0, 200)}`);
      }
    }
    if (lines.length) {
      parts.push(`[PROJECT CHAT CONTEXT — decisions & open items from chats in this folder]\n${lines.join('\n')}`);
    }
  }
  return parts.join('\n\n');
}
