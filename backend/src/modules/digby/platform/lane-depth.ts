/**
 * Lane & preset helpers (pure, decision-free).
 *
 * Maps DepthPlan presets/lanes for TTFT telemetry, Standard-lane budget sizing,
 * checker-pool family selection, and checker-material readout labels.
 */

import logger from '../../../utils/logger';
import type { DepthPlan, DepthPreset, Lane } from '../chat-agent/depth-wiring';
import type { ModelCard } from '../model-endpoints/model-catalog';

const onFlag = (v: unknown): boolean => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on';
};

export const LANE_DEPTH_METRIC = 'lane_depth';
export const LANE_RESEARCH_METRIC = 'lane_research';

export function laneCheckerPoolDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return onFlag(env.LANE_CHECKER_POOL_DISABLED);
}

/** The preset a lane runs as (quick / standard → Level 1 shape, checked → Level 2, research → the council). Pure. */
export function laneToPreset(lane: Lane): DepthPreset {
  if (lane === 'research') return 'deep_research';
  if (lane === 'checked') return 'thinking';
  return 'single_thinking';
}

/**
 * Standard-lane thinking budget: a harness-set Standard lane keeps its Level 1 preset alias
 * (no checker, no synthesis) while using the 'thinking' step/timeout budget so longer turns
 * are not truncated. STANDARD_LANE_THINKING_BUDGET_DISABLED=1 restores the Level 1 budget. Pure.
 */
export function standardLaneThinkingBudgetDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return onFlag(env.STANDARD_LANE_THINKING_BUDGET_DISABLED);
}

export function standardLaneThinkingBudget(
  plan: { lane?: string | null; preset?: string | null } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !!plan && plan.lane === 'standard' && plan.preset === 'single_thinking' && !standardLaneThinkingBudgetDisabled(env);
}

/** The lane a plan RAN (its own lane when set, else the preset's alias). Pure. */
export function ranLaneOf(plan: Pick<DepthPlan, 'preset' | 'spawnChecker'> & { lane?: string | null }): Lane {
  if (plan.lane === 'quick' || plan.lane === 'standard' || plan.lane === 'checked' || plan.lane === 'research') return plan.lane;
  if (plan.preset === 'deep_research') return 'research';
  return plan.spawnChecker ? 'checked' : 'standard';
}

/**
 * The lane a human turn's `ux_ttft` row is keyed by (pure).
 */
export function uxTtftLaneDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.UX_TTFT_LANE_ALWAYS_DISABLED); }
export function ttftLaneStamp(
  plan: Pick<DepthPlan, 'preset' | 'spawnChecker'> & { lane?: string | null },
  _unused?: unknown,
): { lane?: Lane; ranLane: Lane; planLane?: Lane; laneSource: 'plan' | 'preset' } {
  const isLane = (v: unknown): v is Lane => v === 'quick' || v === 'standard' || v === 'checked' || v === 'research';
  const ranLane = ranLaneOf(plan);
  if (isLane(plan.lane)) return { lane: plan.lane, ranLane, laneSource: 'plan' };
  return { lane: ranLane, ranLane, laneSource: 'preset' };
}

function firstUsableFromPool(
  models: readonly string[],
  catalog: ReadonlyMap<string, ModelCard>,
  opts: { excludeFamily?: string; exclude?: readonly string[] } = {},
): string | null {
  const excluded = new Set(opts.exclude ?? []);
  const usable = (spec: string): boolean => {
    if (!spec || excluded.has(spec)) return false;
    const card = catalog.get(spec);
    if (card && (!card.servable || card.frontier)) return false;
    return true;
  };
  if (opts.excludeFamily) {
    const distinct = models.find((spec) => {
      if (!usable(spec)) return false;
      const fam = catalog.get(spec)?.family;
      return !fam || fam !== opts.excludeFamily;
    });
    if (distinct) return distinct;
  }
  return models.find(usable) ?? null;
}

/**
 * The checker model for a checked turn (pure over the pool + catalog): the first usable model of the checker pool
 * whose family differs from the lead's; a pool that follows its seat (source 'seats') or yields nothing keeps the seat.
 */
export function laneCheckerModel(i: {
  pool: { models: readonly string[]; source: string } | null | undefined;
  catalog: ReadonlyMap<string, ModelCard>;
  lead: string;
  seat: string;
  familyOf: (spec: string) => string;
}): { spec: string; why: string } {
  if (!i.pool || i.pool.source !== 'pool' || !i.pool.models.length) return { spec: i.seat, why: 'the checker pool follows the seat' };
  const leadFamily = i.catalog.get(i.lead)?.family ?? i.familyOf(i.lead);
  const pick = firstUsableFromPool(i.pool.models, i.catalog, { excludeFamily: leadFamily, exclude: [i.lead] });
  if (!pick) return { spec: i.seat, why: 'no usable checker in the pool — the seat' };
  const fam = i.catalog.get(pick)?.family ?? i.familyOf(pick);
  return { spec: pick, why: `checker pool: ${pick}${fam !== leadFamily ? ` (family ${fam} ≠ lead ${leadFamily})` : ' (no other family usable)'}` };
}

/** The live checker-pool pick (never throws; any error / LANE_CHECKER_POOL_DISABLED=1 ⇒ the seat). */
export async function laneCheckerModelFor(lead: string, seat: string): Promise<{ spec: string; why: string }> {
  if (laneCheckerPoolDisabled()) return { spec: seat, why: 'LANE_CHECKER_POOL_DISABLED' };
  try {
    const { resolveEffectivePools } = await import('../model-endpoints/auto-pools.service');
    const pools = await resolveEffectivePools();
    const pool = pools?.checker ?? null;
    if (!pool || pool.source !== 'pool') return { spec: seat, why: 'the checker pool follows the seat' };
    const { listChatModelCatalog, modelFamily } = await import('../model-endpoints/model-catalog');
    const catalog = new Map((await listChatModelCatalog()).map((c) => [c.spec, c] as const));
    return laneCheckerModel({ pool, catalog, lead, seat, familyOf: modelFamily });
  } catch (err: any) {
    logger.warn(`lane-depth: checker pool pick failed (${err?.message ?? err}) — the seat checks`);
    return { spec: seat, why: 'pool read failed — the seat' };
  }
}

export type CheckerMaterialLabel = 'material' | 'nothing_material';

/**
 * Did the Double Checker change anything MATERIAL on this answer row? Pure over persisted metadata.
 */
export function checkerMaterialLabel(
  metadata: unknown,
  content?: string | null,
  contradicts?: (prev: string, next: string) => boolean,
): CheckerMaterialLabel | null {
  const meta = metadata && typeof metadata === 'object' ? metadata as Record<string, any> : null;
  if (!meta) return null;
  const depth = meta.depth && typeof meta.depth === 'object' ? meta.depth : {};
  const ran = depth.facts && typeof depth.facts.checkerSpawned === 'boolean' ? depth.facts.checkerSpawned : depth.plan?.spawnChecker === true;
  if (!ran) return null;
  const check = meta.check && typeof meta.check === 'object' ? meta.check : null;
  const state = check?.state;
  if (state === 'checked') return 'nothing_material';
  if (state === 'disagreed') return 'material';
  if (state !== 'updated') return null;
  const v = check.verdict && typeof check.verdict === 'object' ? check.verdict : {};
  if (typeof v.contradicts === 'boolean') return v.contradicts ? 'material' : 'nothing_material';
  const prev = typeof meta.revision?.previousContent === 'string' ? meta.revision.previousContent : null;
  if (prev && typeof content === 'string' && content && contradicts) {
    try { return contradicts(prev, content) ? 'material' : 'nothing_material'; } catch { return null; }
  }
  return null;
}

export type { DepthPlan, DepthPreset, Lane };
