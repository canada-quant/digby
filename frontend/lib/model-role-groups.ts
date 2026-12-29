/**
 * Pure UI organization helpers for Account → Admin → Endpoints:
 *  - Semantic grouping of active Model roles into 4 scannable sections
 *    (keeping `deprecated` seats in their collapsed drawer, while preserving
 *    any unknown future role keys in an "Other seats" group so nothing is ever
 *    hidden).
 *  - Compact summary stats for Provider API keys.
 */

import type { ProviderKeyStatus } from '@/lib/api/model-endpoints';

export type ModelRoleGroupId = 'chat' | 'coding' | 'media' | 'infra' | 'other';

export interface ModelRoleGroupDef {
  id: Exclude<ModelRoleGroupId, 'other'>;
  title: string;
  description: string;
  keys: readonly string[];
}

export const MODEL_ROLE_GROUPS: readonly ModelRoleGroupDef[] = [
  {
    id: 'chat',
    title: 'Chat & Assistants',
    description: 'Unified Digby primary lead (chats & coding workspaces), quick turns, and Digby Kids.',
    keys: ['chat_orchestrator', 'chat_quick', 'kids'],
  },
  {
    id: 'coding',
    title: 'Coding & Supervisors',
    description: 'Fast helper tier, supervisors, and delegated workspace specialists.',
    keys: ['coding_helper', 'supervisor', 'project_supervisor', 'coding_reviewer', 'coding_architect', 'coding_explorer'],
  },
  {
    id: 'media',
    title: 'Vision, Media & Speech',
    description: 'Image/PDF reading, browser & computer use, image/video generation, and voice.',
    keys: ['vision_describe', 'pdf_ocr', 'browser_agent', 'computer_vision', 'grounding', 'image_generate', 'video_generate', 'asr', 'tts'],
  },
  {
    id: 'infra',
    title: 'Background & Retrieval',
    description: 'Background utility summaries/titles, RAG embeddings, and reranking.',
    keys: ['utility', 'embeddings', 'rerank'],
  },
] as const;

export interface GroupedModelRoles<T> {
  id: ModelRoleGroupId;
  title: string;
  description: string;
  roles: T[];
}

/**
 * Group non-deprecated model roles into scannable categories, preserving the
 * configured ordering within each group and appending any unrecognized active
 * seat keys into an "Other seats" section so newly added backend seats are
 * always visible.
 */
export function groupModelRoles<T extends { key: string; deprecated?: boolean }>(
  roles: readonly T[],
  options?: { excludeKeys?: Iterable<string> },
): GroupedModelRoles<T>[] {
  const excluded = new Set(options?.excludeKeys ?? []);
  const byKey = new Map<string, T>();
  const active: T[] = [];
  for (const r of roles) {
    if (r.deprecated || excluded.has(r.key)) continue;
    byKey.set(r.key, r);
    active.push(r);
  }

  const assigned = new Set<string>();
  const groups: GroupedModelRoles<T>[] = [];
  for (const def of MODEL_ROLE_GROUPS) {
    const matched: T[] = [];
    for (const k of def.keys) {
      const role = byKey.get(k);
      if (role) {
        matched.push(role);
        assigned.add(k);
      }
    }
    if (matched.length > 0) {
      groups.push({ id: def.id, title: def.title, description: def.description, roles: matched });
    }
  }

  const leftovers = active.filter(r => !assigned.has(r.key));
  if (leftovers.length > 0) {
    groups.push({
      id: 'other',
      title: 'Other seats',
      description: 'Additional active model seats reported by the backend.',
      roles: leftovers,
    });
  }
  return groups;
}

export function summarizeProviderKeys(keys: readonly Pick<ProviderKeyStatus, 'present'>[]): {
  total: number;
  present: number;
  missing: number;
} {
  const present = keys.filter(k => k.present).length;
  return { total: keys.length, present, missing: keys.length - present };
}
