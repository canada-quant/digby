/**
 * Pure UI organization helpers for Account → Admin → Endpoints:
 *  - Semantic grouping of active Model roles into 4 scannable sections
 *    (keeping `decision` in its own Advanced sub-tab and `deprecated` seats in
 *    their collapsed drawer, while preserving any unknown future role keys in
 *    an "Other seats" group so nothing is ever hidden).
 *  - Classification of Decision gate purposes into active vs inactive
 *    (retired / superseded / act-capped / machine-only) from live backend
 *    registry + mode metadata so admins can immediately tell what is live vs
 *    deprecated.
 *  - Compact summary stats for Provider API keys and Decision gate health.
 */

import type { DecisionModeView, DecisionRegistryRow, ProviderKeyStatus } from '@/lib/api/model-endpoints';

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
    description: 'Primary conversation lead, quick turns, and Digby Kids.',
    keys: ['chat_orchestrator', 'chat_quick', 'kids'],
  },
  {
    id: 'coding',
    title: 'Coding & Supervisors',
    description: 'Coding workspace defaults, fast helper tier, supervisors, and delegated specialists.',
    keys: ['coding_default', 'coding_helper', 'supervisor', 'project_supervisor', 'coding_reviewer', 'coding_architect', 'coding_explorer'],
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

export type DecisionPurposeLifecycleStatus = 'active' | 'retired' | 'superseded' | 'capped' | 'human_retired';

export interface DecisionPurposeStatusInfo {
  status: DecisionPurposeLifecycleStatus;
  /** True when the purpose is an active gate/evidence purpose shown by default. */
  active: boolean;
  /** Short badge label for inactive purposes (null for active). */
  badge: string | null;
  /** Tooltip / explanation for why this purpose is inactive. */
  reason: string | null;
}

type RegistryStatusLike = Pick<DecisionRegistryRow, 'actCap' | 'retired' | 'lifecycle' | 'retiredOnHumanTurns'>;
type ModeStatusLike = Pick<DecisionModeView, 'effectiveSource'>;

/**
 * Classify whether a Decision gate purpose is active or inactive (retired,
 * superseded, act-capped, or human-turn retired). Pure shadow evidence keys
 * (`lifecycle.decision === 'shadow'` / `task_kind`) stay active even when
 * act-capped, because they intentionally run in shadow to provide evidence.
 */
export function classifyDecisionPurposeStatus(
  purpose: string,
  registryRow?: RegistryStatusLike | null,
  modeRow?: ModeStatusLike | null,
): DecisionPurposeStatusInfo {
  if (
    registryRow?.retired?.active
    || registryRow?.lifecycle?.decision === 'retire'
    || modeRow?.effectiveSource === 'retired_default'
  ) {
    return {
      status: 'retired',
      active: false,
      badge: 'retired',
      reason: registryRow?.retired?.why ?? registryRow?.lifecycle?.why ?? 'Retired — no active consumer',
    };
  }

  const isShadowEvidenceKey = registryRow?.lifecycle?.decision === 'shadow' || purpose === 'task_kind';
  if (!isShadowEvidenceKey && registryRow?.actCap?.active) {
    const isSuperseded = /superseded/i.test(registryRow.actCap.why);
    return {
      status: isSuperseded ? 'superseded' : 'capped',
      active: false,
      badge: isSuperseded ? 'superseded' : 'act-capped',
      reason: registryRow.actCap.why,
    };
  }

  if (!registryRow && !isShadowEvidenceKey && modeRow?.effectiveSource === 'registry_cap') {
    return {
      status: 'capped',
      active: false,
      badge: 'act-capped',
      reason: 'Capped at shadow in code',
    };
  }

  if (registryRow?.retiredOnHumanTurns?.active) {
    return {
      status: 'human_retired',
      active: false,
      badge: 'machine only',
      reason: `Not asked on human turns — ${registryRow.retiredOnHumanTurns.why}`,
    };
  }

  return { status: 'active', active: true, badge: null, reason: null };
}

export interface PartitionedDecisionPurposes<T> {
  active: T[];
  inactive: Array<{ item: T; info: DecisionPurposeStatusInfo }>;
}

/** Split any purpose-keyed list into active vs retired/superseded/machine-only. */
export function partitionDecisionPurposes<T>(
  items: readonly T[],
  getPurpose: (item: T) => string,
  registryByPurpose?: Readonly<Record<string, RegistryStatusLike | undefined>>,
  modesByPurpose?: Readonly<Record<string, ModeStatusLike | undefined>>,
): PartitionedDecisionPurposes<T> {
  const active: T[] = [];
  const inactive: Array<{ item: T; info: DecisionPurposeStatusInfo }> = [];
  for (const item of items) {
    const purpose = getPurpose(item);
    const info = classifyDecisionPurposeStatus(purpose, registryByPurpose?.[purpose], modesByPurpose?.[purpose]);
    if (info.active) active.push(item);
    else inactive.push({ item, info });
  }
  return { active, inactive };
}

export function summarizeProviderKeys(keys: readonly Pick<ProviderKeyStatus, 'present'>[]): {
  total: number;
  present: number;
  missing: number;
} {
  const present = keys.filter(k => k.present).length;
  return { total: keys.length, present, missing: keys.length - present };
}
