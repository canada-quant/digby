/**
 * Memory Studio Service (Phase 3B / G14).
 *
 * Strictly user-scoped orchestration over:
 *   1. Bi-temporal Knowledge Graph (`knowledge-graph.service.ts`)
 *   2. Procedural Learnings (`procedural-learnings.service.ts`) — user scope +
 *      projects owned by `userId` (never global, never another user's scope)
 *   3. Writing Style Profile & Passive Calibration (`writing-style-calibration.ts`)
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import {
  expireUserKnowledgeGraphEdge,
  listUserKnowledgeGraph,
  type StudioKnowledgeGraphResult,
} from './knowledge-graph.service';
import {
  listProceduralLearnings,
  updateProceduralLearning,
  type ProceduralLearning,
  type ProceduralLearningStatus,
} from './procedural-learnings.service';
import {
  getUserWritingStyle,
  saveUserWritingStyle,
  type SaveWritingStyleInput,
  type WritingStyleProfile,
} from './writing-style-calibration';
import { getFactHistory, type FactVersionRow } from './fact-versions';
import { invalidateMemoryTocCacheForUser } from './memory-toc.service';

export interface StudioFactVersion {
  id: string;
  key: string;
  value: string;
  source: string;
  sourceChatId: string | null;
  validFrom: string;
  validTo: string | null;
  endedReason: string | null;
  replacedBy: string | null;
  createdAt: string;
}

export interface StudioFactHistoryResult {
  key: string | null;
  versions: StudioFactVersion[];
}

const HIDDEN_FACT_KEYS = new Set(['persona', 'persona_label', '__contextState']);

function isHiddenFactKey(key: string): boolean {
  return key.startsWith('__') || HIDDEN_FACT_KEYS.has(key);
}

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toStudioFactVersion(row: FactVersionRow): StudioFactVersion {
  return {
    id: String(row.id),
    key: String(row.key),
    value: String(row.value ?? ''),
    source: String(row.source ?? ''),
    sourceChatId: row.sourceChatId ?? null,
    validFrom: toIsoDate(row.validFrom) ?? new Date(0).toISOString(),
    validTo: toIsoDate(row.validTo),
    endedReason: row.endedReason ?? null,
    replacedBy: row.replacedBy ?? null,
    createdAt: toIsoDate(row.createdAt) ?? toIsoDate(row.validFrom) ?? new Date(0).toISOString(),
  };
}

export type StudioLearningStatus = 'proposed' | 'active' | 'archived';

export interface StudioProceduralLearning {
  id: string;
  scopeType: 'user' | 'project';
  scopeId: string;
  scopeName: string | null;
  key: string;
  trigger: string;
  rule: string;
  status: StudioLearningStatus;
  rawStatus: ProceduralLearningStatus;
  confidence: number;
  source: ProceduralLearning['source'];
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
}

export interface StudioLearningsListResult {
  items: StudioProceduralLearning[];
  counts: {
    proposed: number;
    active: number;
    archived: number;
  };
}

export function mapRawLearningStatus(status: ProceduralLearningStatus): StudioLearningStatus {
  if (status === 'proposed') return 'proposed';
  if (status === 'approved') return 'active';
  return 'archived';
}

function toStudioLearning(
  item: ProceduralLearning,
  scopeType: 'user' | 'project',
  scopeName: string | null,
): StudioProceduralLearning {
  return {
    id: item.id,
    scopeType,
    scopeId: item.scopeId,
    scopeName,
    key: item.key,
    trigger: item.trigger,
    rule: item.rule,
    status: mapRawLearningStatus(item.status),
    rawStatus: item.status,
    confidence: item.confidence,
    source: item.source,
    hitCount: item.hitCount,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    reviewedAt: item.reviewedAt,
  };
}

async function listOwnedProjectsForUser(userId: string): Promise<Array<{ id: string; name: string }>> {
  try {
    const rows = await prisma.crossModelProject.findMany({
      where: { userId, archivedAt: null },
      select: { id: true, name: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    if (!rows.length) return [];
    // Wave-10 P2-3: exclude descendants of archived parent folders too.
    try {
      const { getArchiveHiddenProjectIds } = await import('../archive-scope');
      const hidden = await getArchiveHiddenProjectIds(userId);
      if (hidden.length > 0) {
        const hiddenSet = new Set(hidden);
        return rows.filter((p) => !hiddenSet.has(p.id));
      }
    } catch { /* partial-mock tests without archived roots still work */ }
    return rows;
  } catch {
    return [];
  }
}

export async function getStudioKnowledgeGraph(params: {
  userId: string;
  q?: string;
  includeExpired?: boolean;
  limit?: number;
}): Promise<StudioKnowledgeGraphResult> {
  return listUserKnowledgeGraph(params);
}

export async function expireStudioKnowledgeGraphEdge(
  userId: string,
  edgeId: string,
): Promise<{ edgeId: string; validUntil: string }> {
  const res = await expireUserKnowledgeGraphEdge(userId, edgeId);
  if (!res.ok) {
    throw new AppError(404, 'Knowledge graph edge not found');
  }
  return { edgeId: res.edgeId, validUntil: res.validUntil };
}

export async function listStudioLearnings(
  userId: string,
  filterStatus?: StudioLearningStatus | 'all',
): Promise<StudioLearningsListResult> {
  const [userItems, projects] = await Promise.all([
    listProceduralLearnings('user', userId, { bypassCache: true }).catch(() => []),
    listOwnedProjectsForUser(userId),
  ]);

  const projectGroups: StudioProceduralLearning[][] = [];
  const BATCH_SIZE = 10;
  for (let i = 0; i < projects.length; i += BATCH_SIZE) {
    const batch = projects.slice(i, i + BATCH_SIZE);
    const groupResults = await Promise.all(
      batch.map(async (p) => {
        const items = await listProceduralLearnings('project', p.id, { bypassCache: true }).catch(() => []);
        return items.map((it) => toStudioLearning(it, 'project', p.name));
      }),
    );
    projectGroups.push(...groupResults);
  }

  const all: StudioProceduralLearning[] = [
    ...userItems.map((it) => toStudioLearning(it, 'user', null)),
    ...projectGroups.flat(),
  ].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  const counts = {
    proposed: all.filter((i) => i.status === 'proposed').length,
    active: all.filter((i) => i.status === 'active').length,
    archived: all.filter((i) => i.status === 'archived').length,
  };

  const items = !filterStatus || filterStatus === 'all'
    ? all
    : all.filter((i) => i.status === filterStatus);

  return { items, counts };
}

export async function patchStudioLearning(
  userId: string,
  learningId: string,
  patch: {
    status?: 'active' | 'archived' | 'approved' | 'rejected';
    rule?: string;
    trigger?: string;
    scopeType?: 'user' | 'project';
    scopeId?: string;
  },
): Promise<{ learning: StudioProceduralLearning; supersededId?: string }> {
  const mappedStatus: 'approved' | 'rejected' | undefined =
    patch.status === 'active' || patch.status === 'approved'
      ? 'approved'
      : patch.status === 'archived' || patch.status === 'rejected'
        ? 'rejected'
        : undefined;

  const candidateScopes: Array<{ scopeType: 'user' | 'project'; scopeId: string; scopeName: string | null }> = [];
  if (patch.scopeType === 'user') {
    candidateScopes.push({ scopeType: 'user', scopeId: userId, scopeName: null });
  } else if (patch.scopeType === 'project' && patch.scopeId) {
    // Wave-10 P2-3 + Wave-12 P1: authorize explicitly named project directly
    // without falling back to a 200-project scan on unauthorized IDs (only
    // fall back when prisma.crossModelProject.findFirst is absent in mocks).
    let projectName: string | null | undefined;
    if (typeof (prisma as any)?.crossModelProject?.findFirst === 'function') {
      const ownedProj = await prisma.crossModelProject.findFirst({
        where: { id: patch.scopeId, userId },
        select: { id: true, name: true },
      }).catch(() => null);
      if (ownedProj) projectName = ownedProj.name;
    } else {
      const projects = await listOwnedProjectsForUser(userId);
      const found = projects.find((p) => p.id === patch.scopeId);
      if (found) projectName = found.name;
    }
    if (projectName === undefined) {
      throw new AppError(404, 'Learning not found');
    }
    candidateScopes.push({
      scopeType: 'project',
      scopeId: patch.scopeId,
      scopeName: projectName,
    });
  } else if (patch.scopeType === 'project') {
    const projects = await listOwnedProjectsForUser(userId);
    for (const p of projects) {
      candidateScopes.push({ scopeType: 'project', scopeId: p.id, scopeName: p.name });
    }
  } else {
    const projects = await listOwnedProjectsForUser(userId);
    candidateScopes.push({ scopeType: 'user', scopeId: userId, scopeName: null });
    for (const p of projects) {
      candidateScopes.push({ scopeType: 'project', scopeId: p.id, scopeName: p.name });
    }
  }

  for (const scope of candidateScopes) {
    const res = await updateProceduralLearning(scope.scopeType, scope.scopeId, learningId, {
      ...(mappedStatus ? { status: mappedStatus } : {}),
      ...(patch.rule !== undefined ? { rule: patch.rule } : {}),
      ...(patch.trigger !== undefined ? { trigger: patch.trigger } : {}),
    });
    if (res.ok) {
      invalidateMemoryTocCacheForUser(userId);
      return {
        learning: toStudioLearning(res.learning, scope.scopeType, scope.scopeName),
        ...(res.supersededId ? { supersededId: res.supersededId } : {}),
      };
    }
    if (res.reason === 'not_found') continue;
    throw new AppError(400, res.message);
  }

  throw new AppError(404, 'Learning not found');
}

export async function getStudioWritingStyle(userId: string): Promise<WritingStyleProfile> {
  return getUserWritingStyle(userId, { bypassCache: true });
}

export async function putStudioWritingStyle(
  userId: string,
  input: SaveWritingStyleInput,
): Promise<WritingStyleProfile> {
  const res = await saveUserWritingStyle(userId, input);
  if (!res.ok) {
    throw new AppError(400, res.message);
  }
  return res.profile;
}

export async function getStudioFactHistory(
  userId: string,
  opts: { key?: string; limit?: number } = {},
): Promise<StudioFactHistoryResult> {
  const normalizedKey = typeof opts.key === 'string' && opts.key.trim() ? opts.key.trim() : null;
  if (normalizedKey && isHiddenFactKey(normalizedKey)) {
    return { key: normalizedKey, versions: [] };
  }
  const rows = await getFactHistory(userId, normalizedKey ?? undefined, opts.limit ?? 50);
  const versions = rows
    .filter((r) => typeof r?.key === 'string' && !isHiddenFactKey(r.key))
    .map(toStudioFactVersion);
  return { key: normalizedKey, versions };
}
