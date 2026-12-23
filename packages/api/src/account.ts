/**
 * Account & self-improvement skill revision helpers (@digby/api).
 *
 * Pure TypeScript (no React, no platform APIs). Targets the canonical
 * `/api/digby/skills/...` surface.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';
import type {
  SelfImprovementActionKind,
  SelfImprovementActionReceipt,
  SelfImprovementReviewEntry,
  SkillRollbackMode,
  SkillRollbackResult,
} from './types';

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
