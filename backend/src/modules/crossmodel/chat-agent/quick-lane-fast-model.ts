/**
 * THE QUICK LANE ANSWERS WITHOUT THINKING FIRST (2026-11-24, owner: "go after first-word time … a faster model
 * for the opening words").
 *
 * WHAT WAS MEASURED (production, the test account, eight trivial questions — "capital of France?", "what is
 * 12 times 12"): the first word arrived 9.7–13.5 s after the send, on a turn the Quick lane had taken. The
 * stream itself opened in ~0.5 s and the harness spent ~0.6 s before the model call; the rest was the model.
 * The Quick answers seat holds a model that REASONS BEFORE EVERY ANSWER and cannot be told not to (the fast-seat
 * shape leaves its thinking on — coding-model.ts fastSeatProvider), so a one-line fact waits 8–11 s for
 * reasoning nobody reads. The lane was designed the other way round (dynamic roster, 2026-10-03: "the Quick
 * lane on thinking OFF").
 *
 * WHAT THIS DOES. When the Quick lane's model belongs to a family that always thinks, the lane runs the turn on
 * the first model of a short list that CAN answer with thinking off and is servable on this instance. Nothing
 * else changes: the same lane brief, tools, step and web budgets, and the same fallback if that model fails.
 * A seat whose model already runs with thinking off — or a custom endpoint this module knows nothing about —
 * is left exactly as the admin set it.
 *
 * It is never silent: the row's model card names the model that answered, a `quick_lane_no_think` loop metric
 * records every swap, and Account → Admin → Endpoints → Model roles says on the Quick answers seat which model
 * quick turns are answering on and why (model-roles.service quickAnswersOn).
 *
 * Kill switch QUICK_LANE_NO_THINK_DISABLED=1 — the seat's model answers, as before.
 * QUICK_LANE_NO_THINK_MODELS (comma list of model specs) replaces the candidate list.
 */
import type { ProviderConfig } from '../coding/coding-model';

export const QUICK_LANE_NO_THINK_DISABLED_ENV = 'QUICK_LANE_NO_THINK_DISABLED';
export const QUICK_LANE_NO_THINK_MODELS_ENV = 'QUICK_LANE_NO_THINK_MODELS';
/** Built-ins whose fast-seat shape switches thinking off (coding-model.ts fastSeatProvider), in preference order. */
export const QUICK_LANE_NO_THINK_MODELS_DEFAULT: readonly string[] = ['deepseek-flash', 'qwen3.6-flash'];
export const QUICK_LANE_NO_THINK_MAX_CANDIDATES = 6;

export function quickLaneNoThinkDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env[QUICK_LANE_NO_THINK_DISABLED_ENV] ?? '').trim() === '1';
}

/** The candidate list: the env list when it names anything, else the default. Deduped, bounded. */
export function quickLaneNoThinkModels(env: Record<string, string | undefined> = process.env): string[] {
  const raw = String(env[QUICK_LANE_NO_THINK_MODELS_ENV] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const list = raw.length ? raw : [...QUICK_LANE_NO_THINK_MODELS_DEFAULT];
  return [...new Set(list)].slice(0, QUICK_LANE_NO_THINK_MAX_CANDIDATES);
}

type ProviderShape = Pick<ProviderConfig, 'model' | 'extra'> & Partial<Pick<ProviderConfig, 'spec' | 'servingPlanOrig'>>;

/**
 * True when `p` really is the provider of `spec`. Provider resolution never fails — a spec that does not resolve
 * (an endpoint renamed or disabled, an unknown id) comes back as the DEFAULT built-in, and judging that one would
 * swap a model this rule knows nothing about. A registry spec must come back carrying itself; a built-in's model
 * id is its spec (or was, before a serving-plan leg replaced it).
 */
export function isProviderOf(spec: string, p: ProviderShape | null | undefined): boolean {
  if (!p || !spec) return false;
  if (spec.includes(':')) return p.spec === spec;
  return p.model === spec || p.servingPlanOrig?.model === spec;
}

/**
 * True when this provider's payload says thinking is OFF — read from the FAST-SEAT shape the Quick lane sends
 * (the DeepSeek switch, the DashScope Qwen3 switch, or the no-think flag of a registry model). Pure.
 */
export function runsWithThinkingOff(p: ProviderShape | null | undefined): boolean {
  const ex = (p?.extra ?? {}) as Record<string, any>;
  if (ex.thinking && typeof ex.thinking === 'object' && ex.thinking.type === 'disabled') return true;
  if (ex.enable_thinking === false) return true;
  if (ex.chat_template_kwargs && typeof ex.chat_template_kwargs === 'object' && ex.chat_template_kwargs.enable_thinking === false) return true;
  return false;
}

/**
 * Model families that reason before every answer and reject (or ignore) a request to stop: GLM-5.x and Kimi K3.
 * Matched on the model id, so a gateway or plan endpoint serving one of them is recognised too.
 */
const ALWAYS_THINKS_RE = /(^|[^a-z0-9])(glm-5(\.\d+)?(-[a-z]+)?|kimi-k3|k3\.\d+(-[a-z]+)?)($|[^a-z0-9.])/i;

/** True when the model is known to think before every answer AND its payload does not switch thinking off. Pure. */
export function alwaysThinksBeforeAnswering(p: ProviderShape | null | undefined): boolean {
  if (!p || runsWithThinkingOff(p)) return false;
  return ALWAYS_THINKS_RE.test(String(p.model ?? ''));
}

export interface QuickLaneNoThinkSwap {
  /** The model quick turns answer on. */
  model: string;
  /** The model the lane had (the seat / the pool pick). */
  from: string;
  reason: 'always_thinks';
}

export interface QuickLaneNoThinkDeps {
  /** The FAST-SEAT provider of a spec (resolveProviderForRun(spec, userId, { fastSeat: true })). */
  resolve: (spec: string) => Promise<ProviderShape>;
  /** null when the spec can be served on this instance, else why not (seatUnservableReason). */
  unservable: (spec: string) => Promise<string | null>;
  env?: Record<string, string | undefined>;
}

/**
 * The model a Quick turn should answer on instead of `quickModel`, or null to leave it alone.
 * Null when: the switch is set, the model is not a known always-thinking family, or no candidate both runs
 * with thinking off and is servable. Never throws — any failure leaves the lane as it was.
 */
export async function quickLaneNoThinkModel(quickModel: string, deps: QuickLaneNoThinkDeps): Promise<QuickLaneNoThinkSwap | null> {
  const env = deps.env ?? process.env;
  if (!quickModel || quickLaneNoThinkDisabled(env)) return null;
  try {
    const current = await deps.resolve(quickModel);
    if (!isProviderOf(quickModel, current) || !alwaysThinksBeforeAnswering(current)) return null;
  } catch { return null; }
  for (const cand of quickLaneNoThinkModels(env)) {
    if (cand === quickModel) continue;
    try {
      const p = await deps.resolve(cand);
      if (!isProviderOf(cand, p) || !runsWithThinkingOff(p)) continue;
      if (await deps.unservable(cand)) continue;
      return { model: cand, from: quickModel, reason: 'always_thinks' };
    } catch { /* this candidate cannot be judged — try the next */ }
  }
  return null;
}

// ── A short memo: the answer for one (model, user) is the same for every quick turn of the next minute ──────
const MEMO_TTL_MS = 60_000;
const MEMO_MAX = 500;
const memo = new Map<string, { at: number; swap: QuickLaneNoThinkSwap | null }>();

/** `quickLaneNoThinkModel` behind a 60 s per-(model, user) memo — the lane is on every quick turn's hot path. */
export async function quickLaneNoThinkModelCached(quickModel: string, userId: string | null | undefined, deps: QuickLaneNoThinkDeps, now: () => number = Date.now): Promise<QuickLaneNoThinkSwap | null> {
  const env = deps.env ?? process.env;
  if (!quickModel || quickLaneNoThinkDisabled(env)) return null;
  const key = `${quickModel}|${userId ?? ''}|${String(env[QUICK_LANE_NO_THINK_MODELS_ENV] ?? '')}`;
  const hit = memo.get(key);
  if (hit && now() - hit.at < MEMO_TTL_MS) return hit.swap;
  const swap = await quickLaneNoThinkModel(quickModel, deps);
  if (memo.size >= MEMO_MAX) memo.clear();
  memo.set(key, { at: now(), swap });
  return swap;
}

export function __resetQuickLaneNoThinkMemoForTests(): void { memo.clear(); }
