/**
 * Phase 3B (G14) — Memory, Knowledge Graph & Style Studio API client.
 *
 * Kept in its own module so `frontend/lib/api/digby.ts` stays untouched.
 *
 *   GET    /digby/memory-studio/knowledge-graph
 *   DELETE /digby/memory-studio/knowledge-graph/edges/:edgeId
 *   GET    /digby/memory-studio/learnings
 *   PATCH  /digby/memory-studio/learnings/:id
 *   GET    /digby/memory-studio/style
 *   PUT    /digby/memory-studio/style
 *   GET    /digby/memory-studio/facts/history
 */

import apiClient from '../api-client';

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

export const memoryStudioApi = {
  getKnowledgeGraph: async (opts?: {
    q?: string;
    includeExpired?: boolean;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<StudioKnowledgeGraphData> => {
    const params: Record<string, string | number | boolean> = {};
    if (opts?.q && opts.q.trim()) params.q = opts.q.trim();
    if (opts?.includeExpired) params.includeExpired = true;
    if (opts?.limit) params.limit = opts.limit;
    const res = await apiClient.get('/digby/memory-studio/knowledge-graph', {
      params,
      signal: opts?.signal,
    });
    return res.data.data;
  },

  expireKnowledgeGraphEdge: async (edgeId: string): Promise<{ edgeId: string; validUntil: string }> => {
    const res = await apiClient.delete(
      `/digby/memory-studio/knowledge-graph/edges/${encodeURIComponent(edgeId)}`,
    );
    return res.data.data;
  },

  listLearnings: async (opts?: {
    status?: StudioLearningStatus | 'all';
    signal?: AbortSignal;
  }): Promise<StudioLearningsData> => {
    const params: Record<string, string> = {};
    if (opts?.status) params.status = opts.status;
    const res = await apiClient.get('/digby/memory-studio/learnings', {
      params,
      signal: opts?.signal,
    });
    return res.data.data;
  },

  patchLearning: async (
    id: string,
    body: PatchStudioLearningBody,
  ): Promise<{ learning: StudioProceduralLearning; supersededId?: string }> => {
    const res = await apiClient.patch(
      `/digby/memory-studio/learnings/${encodeURIComponent(id)}`,
      body,
    );
    return res.data.data;
  },

  getWritingStyle: async (opts?: { signal?: AbortSignal }): Promise<WritingStyleProfile> => {
    const res = await apiClient.get('/digby/memory-studio/style', {
      signal: opts?.signal,
    });
    return res.data.data;
  },

  saveWritingStyle: async (body: SaveWritingStyleBody): Promise<WritingStyleProfile> => {
    const res = await apiClient.put('/digby/memory-studio/style', body);
    return res.data.data;
  },

  getFactHistory: async (opts?: {
    key?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<StudioFactHistoryData> => {
    const params: Record<string, string | number> = {};
    if (opts?.key && opts.key.trim()) params.key = opts.key.trim();
    if (opts?.limit) params.limit = opts.limit;
    const res = await apiClient.get('/digby/memory-studio/facts/history', {
      params,
      signal: opts?.signal,
    });
    return res.data.data;
  },
};
