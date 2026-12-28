/**
 * Account preferences, personal memory, and saved slash-prompts APIs —
 * mirrors frontend/lib/api/digby.ts (preferencesApi, memoryApi) and prompts.ts.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';
import type {
  SelfImprovementActionKind,
  SelfImprovementActionReceipt,
  SelfImprovementReviewEntry,
  SkillRollbackMode,
  SkillRollbackResult,
} from './types';

export interface UserPreferences {
  displayName?: string;
  followUpSuggestionsEnabled?: boolean;
  homeTaskBoardVisible?: boolean;
  homeLivePanelsVisible?: boolean;
  codingModel?: string;
  codingPermissionMode?: 'auto' | 'plan' | 'ask';
  devContainerEnabled?: boolean;
  [key: string]: unknown;
}

export interface SavedPrompt {
  id: string;
  name: string;
  command: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedPromptList {
  prompts: SavedPrompt[];
  limit: number;
}

export interface SavedPromptInput {
  name: string;
  command: string;
  body: string;
}

export type StudioGraphScopeType = 'project' | 'user';

export interface StudioGraphEntity {
  id: string;
  canonicalName: string;
  entityType: string;
  scopeType: StudioGraphScopeType;
  scopeId: string;
  aliases: string[];
  summary: string | null;
  updatedAt: string;
  activeEdgeCount: number;
}

export interface StudioGraphEdge {
  id: string;
  subjectId: string;
  subjectName: string;
  subjectType: string;
  predicate: string;
  objectId: string | null;
  objectName: string;
  factText: string;
  confidence: number;
  validFrom: string;
  validUntil: string | null;
  scopeType: StudioGraphScopeType;
  scopeId: string;
  sourceChatId: string | null;
}

export interface StudioKnowledgeGraphData {
  entities: StudioGraphEntity[];
  edges: StudioGraphEdge[];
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
  rawStatus: 'proposed' | 'approved' | 'rejected' | 'superseded';
  confidence: number;
  source: 'user' | 'correction_auto' | 'cross_project_promotion' | 'tool';
  hitCount: number;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
}

export interface StudioLearningsData {
  items: StudioProceduralLearning[];
  counts: {
    proposed: number;
    active: number;
    archived: number;
  };
}

export interface PatchStudioLearningBody {
  status?: 'active' | 'archived';
  rule?: string;
  trigger?: string;
  scopeType?: 'user' | 'project';
  scopeId?: string;
}

export type WritingStyleTone = 'direct' | 'warm' | 'formal';
export type WritingStyleConciseness = 'concise' | 'balanced' | 'detailed';
export type WritingStyleSignalKind = 'greeting' | 'sign_off' | 'conciseness' | 'register' | 'structure';

export interface WritingStyleSignal {
  id: string;
  kind: WritingStyleSignalKind;
  hint: string;
  suggestedValue?: string;
  confidence: number;
  observedCount: number;
  lastObservedAt?: string;
}

export interface WritingStyleProfile {
  tone: WritingStyleTone | null;
  signOff: string;
  conciseness: WritingStyleConciseness | null;
  customNotes: string;
  learnedSignals: WritingStyleSignal[];
  updatedAt: string | null;
}

export interface SaveWritingStyleBody {
  tone?: WritingStyleTone | null;
  signOff?: string;
  conciseness?: WritingStyleConciseness | null;
  customNotes?: string;
  dismissSignalIds?: string[];
  promoteSignalId?: string;
}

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

export interface StudioFactHistoryData {
  key: string | null;
  versions: StudioFactVersion[];
}

export function fetchPreferences(client: DigbyApiClient) {
  return {
    async get(): Promise<UserPreferences> {
      const res = await client.request<ApiEnvelope<UserPreferences>>('/api/digby/preferences');
      return res.data ?? {};
    },

    async update(patch: Partial<UserPreferences>): Promise<UserPreferences> {
      const res = await client.request<ApiEnvelope<UserPreferences>>('/api/digby/preferences', {
        method: 'PUT',
        body: patch,
      });
      return res.data ?? {};
    },
  };
}

export function fetchMemory(client: DigbyApiClient) {
  return {
    async get(): Promise<Record<string, string>> {
      const res = await client.request<ApiEnvelope<{ facts?: Record<string, string> }>>('/api/digby/memory');
      return res.data?.facts ?? {};
    },

    async putFact(key: string, value: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>('/api/digby/memory', {
        method: 'PUT',
        body: { key, value },
      });
    },

    async deleteFact(key: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/memory?key=${encodeURIComponent(key)}`,
        { method: 'DELETE' }
      );
    },

    async clear(): Promise<void> {
      await client.request<ApiEnvelope<unknown>>('/api/digby/memory', { method: 'DELETE' });
    },

    async rebuild(): Promise<{ started: boolean; total?: number; message?: string }> {
      const res = await client.request<ApiEnvelope<{ started: boolean; total?: number }> & { message?: string }>(
        '/api/digby/memory/rebuild',
        { method: 'POST' }
      );
      return { started: !!res.data?.started, total: res.data?.total, message: res.message };
    },

    async getFactHistory(opts?: { key?: string; limit?: number }): Promise<StudioFactHistoryData> {
      const params: string[] = [];
      if (opts?.key && opts.key.trim()) params.push(`key=${encodeURIComponent(opts.key.trim())}`);
      if (opts?.limit) params.push(`limit=${encodeURIComponent(String(opts.limit))}`);
      const suffix = params.length ? `?${params.join('&')}` : '';
      const res = await client.request<ApiEnvelope<StudioFactHistoryData>>(
        `/api/digby/memory-studio/facts/history${suffix}`
      );
      return res.data ?? { key: opts?.key ?? null, versions: [] };
    },

    async getKnowledgeGraph(opts?: { q?: string; includeExpired?: boolean; limit?: number }): Promise<StudioKnowledgeGraphData> {
      const params: string[] = [];
      if (opts?.q && opts.q.trim()) params.push(`q=${encodeURIComponent(opts.q.trim())}`);
      if (opts?.includeExpired) params.push('includeExpired=true');
      if (opts?.limit) params.push(`limit=${encodeURIComponent(String(opts.limit))}`);
      const suffix = params.length ? `?${params.join('&')}` : '';
      const res = await client.request<ApiEnvelope<StudioKnowledgeGraphData>>(
        `/api/digby/memory-studio/knowledge-graph${suffix}`
      );
      return res.data ?? { entities: [], edges: [] };
    },

    async expireKnowledgeGraphEdge(edgeId: string): Promise<{ edgeId: string; validUntil: string }> {
      const res = await client.request<ApiEnvelope<{ edgeId: string; validUntil: string }>>(
        `/api/digby/memory-studio/knowledge-graph/edges/${encodeURIComponent(edgeId)}`,
        { method: 'DELETE' }
      );
      return res.data;
    },

    async listLearnings(status?: StudioLearningStatus | 'all'): Promise<StudioLearningsData> {
      const suffix = status ? `?status=${encodeURIComponent(status)}` : '';
      const res = await client.request<ApiEnvelope<StudioLearningsData>>(
        `/api/digby/memory-studio/learnings${suffix}`
      );
      return res.data ?? { items: [], counts: { proposed: 0, active: 0, archived: 0 } };
    },

    async patchLearning(
      id: string,
      body: PatchStudioLearningBody
    ): Promise<{ learning: StudioProceduralLearning; supersededId?: string }> {
      const res = await client.request<ApiEnvelope<{ learning: StudioProceduralLearning; supersededId?: string }>>(
        `/api/digby/memory-studio/learnings/${encodeURIComponent(id)}`,
        { method: 'PATCH', body }
      );
      return res.data;
    },

    async getWritingStyle(): Promise<WritingStyleProfile> {
      const res = await client.request<ApiEnvelope<WritingStyleProfile>>('/api/digby/memory-studio/style');
      return res.data ?? {
        tone: null,
        signOff: '',
        conciseness: null,
        customNotes: '',
        learnedSignals: [],
        updatedAt: null,
      };
    },

    async saveWritingStyle(body: SaveWritingStyleBody): Promise<WritingStyleProfile> {
      const res = await client.request<ApiEnvelope<WritingStyleProfile>>('/api/digby/memory-studio/style', {
        method: 'PUT',
        body,
      });
      return res.data;
    },
  };
}

export function fetchPrompts(client: DigbyApiClient) {
  return {
    async list(): Promise<SavedPromptList> {
      const res = await client.request<ApiEnvelope<SavedPromptList>>('/api/digby/prompts');
      return res.data ?? { prompts: [], limit: 200 };
    },

    async create(input: SavedPromptInput): Promise<SavedPrompt> {
      const res = await client.request<ApiEnvelope<SavedPrompt>>('/api/digby/prompts', {
        method: 'POST',
        body: input,
      });
      return res.data;
    },

    async update(id: string, patch: Partial<SavedPromptInput>): Promise<SavedPrompt> {
      const res = await client.request<ApiEnvelope<SavedPrompt>>(
        `/api/digby/prompts/${encodeURIComponent(id)}`,
        { method: 'PATCH', body: patch }
      );
      return res.data;
    },

    async remove(id: string): Promise<void> {
      await client.request<ApiEnvelope<unknown>>(
        `/api/digby/prompts/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
    },
  };
}

/** Verify a parent PIN (callable from a parent or child session to unlock leaving Digby Kids). */
export function fetchChildren(client: DigbyApiClient) {
  return {
    async verifyParentPin(pin: string): Promise<boolean> {
      const res = await client.request<ApiEnvelope<{ valid?: boolean }>>(
        '/api/digby/children/verify-parent-pin',
        { method: 'POST', body: { pin } },
      );
      return Boolean(res.data?.valid);
    },
  };
}

const VALID_SELF_IMPROVEMENT_KINDS: ReadonlySet<string> = new Set<SelfImprovementActionKind>([
  'user_profile',
  'memory',
  'procedural_learning',
  'skill_created',
  'skill_patched',
  'skill_reference_patched',
]);

/**
 * Defensive parser for persisted `metadata.selfImprovementReviews` (or a raw
 * review array). Silently ignores malformed entries and actions.
 */
export function parseSelfImprovementReviews(meta: unknown): SelfImprovementReviewEntry[] {
  const rawList = Array.isArray(meta)
    ? meta
    : meta && typeof meta === 'object'
      ? (meta as Record<string, unknown>).selfImprovementReviews
      : null;
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const out: SelfImprovementReviewEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const at = typeof rec.at === 'string' ? rec.at.trim() : '';
    if (!id || !at || !Array.isArray(rec.actions) || rec.actions.length === 0) continue;

    const actions: SelfImprovementActionReceipt[] = [];
    for (const rawAction of rec.actions) {
      if (!rawAction || typeof rawAction !== 'object') continue;
      const a = rawAction as Record<string, unknown>;
      const kind = typeof a.kind === 'string' ? a.kind : '';
      const label = typeof a.label === 'string' ? a.label.trim() : '';
      if (!VALID_SELF_IMPROVEMENT_KINDS.has(kind) || !label) continue;

      const receipt: SelfImprovementActionReceipt = {
        kind: kind as SelfImprovementActionKind,
        label,
      };
      if (typeof a.skillName === 'string' && a.skillName.trim()) receipt.skillName = a.skillName.trim();
      if (typeof a.skillId === 'string' && a.skillId.trim()) receipt.skillId = a.skillId.trim();
      if (typeof a.referencePath === 'string' && a.referencePath.trim()) receipt.referencePath = a.referencePath.trim();
      if (typeof a.revId === 'string' && a.revId.trim()) receipt.revId = a.revId.trim();
      if (typeof a.reason === 'string' && a.reason.trim()) receipt.reason = a.reason.trim();
      actions.push(receipt);
    }

    if (actions.length > 0) {
      out.push({ id, at, actions });
    }
  }
  return out;
}

/** POST /api/digby/skills/revisions/:revId/rollback — atomically revert a skill revision. */
export async function rollbackSkillRevision(
  client: DigbyApiClient,
  revId: string,
  mode?: SkillRollbackMode,
): Promise<SkillRollbackResult> {
  const res = await client.request<ApiEnvelope<SkillRollbackResult>>(
    `/api/digby/skills/revisions/${encodeURIComponent(revId)}/rollback`,
    { method: 'POST', body: mode ? { mode } : {} },
  );
  return res.data;
}
