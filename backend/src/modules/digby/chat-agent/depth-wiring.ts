/**
 * Depth UX & answer-first harness wiring — pure, decision-free leaf.
 *
 * Owns:
 *   - DepthPlan / DepthPreset / DepthLane / ComputeSegment types & preset builders
 *   - Progress keys & server-side status lines (`PROGRESS_KEYS`, `keyedProgress`)
 *   - Check-state vocabulary & late-crosscheck mapping (`CHECK_STATES`, `checkStateForLateOutcome`)
 *   - Lead [PARALLEL CROSS-CHECK] doctrine notes (`parallelCrossCheckNote`)
 *   - Injector / finalize / trivial-answer wait rules & same-model checker guard
 *   - Dig-deeper rungs, chips, ETA text, escalation plans & metadata builders
 *   - Deterministic material-revision diff (`revisionMaterialDeterministic`, `revisionContradictsPrevious`)
 *   - Non-decision turn depth/TTFT telemetry (`recordComputePolicyTelemetry`)
 */

import { depthBudgetFor, type DepthBudget } from '../platform/depth-budget';
import type { MetricStamp } from '../platform/loop-metrics.service';
import { researchNoWallClockDisabled } from './council-dispatch';

const onFlag = (v: unknown): boolean => {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on';
};

/** ANSWER_FIRST_DISABLED=1 — restores the 300 s injector gate + inline reconcile wait. */
export function answerFirstDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.ANSWER_FIRST_DISABLED); }
/** DIG_DEEPER_DISABLED=1 — no escalate chip; an escalationOf request is refused gracefully. */
export function digDeeperDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.DIG_DEEPER_DISABLED); }
/** UX_BEACON_DISABLED=1 — the beacon endpoint records nothing (204). */
export function uxBeaconDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.UX_BEACON_DISABLED); }
/** GUEST_CHECKER_GATE_BOUND_DISABLED=1 — guest runs use the full gate instead of the 75 s bound. */
export function guestCheckerGateBoundDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.GUEST_CHECKER_GATE_BOUND_DISABLED); }
/** STAKES_FINALIZE_WAIT_DISABLED=1 — finalize uses the 10 s late-wait instead of stakes wait. */
export function stakesFinalizeWaitDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.STAKES_FINALIZE_WAIT_DISABLED); }
/** SUPERVISOR_CHECKER_SKIP_DISABLED=1 — restores Double Checker on human supervisor L2 turns. */
export function supervisorCheckerSkipDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.SUPERVISOR_CHECKER_SKIP_DISABLED); }
/** REVISION_DIFF_STAMP_NOISE_DISABLED=1 — disables stamp/UUID noise stripping in deterministic revision diff. */
export function revisionDiffStampNoiseDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.REVISION_DIFF_STAMP_NOISE_DISABLED); }
/** REVISION_MATERIAL_CONTRADICTS_ONLY_DISABLED=1 — treats any deterministic diff entry as material. */
export function revisionContradictsOnlyDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.REVISION_MATERIAL_CONTRADICTS_ONLY_DISABLED); }

// ── Plan & Preset Types ──────────────────────────────────────────────────────

export type DepthPreset = 'single_thinking' | 'thinking' | 'deep_research';
export const DEPTH_PRESETS: readonly DepthPreset[] = ['single_thinking', 'thinking', 'deep_research'];

export type DepthLane = 'quick' | 'standard' | 'checked' | 'research';
export type Lane = DepthLane;
export const LANES: readonly Lane[] = ['quick', 'standard', 'checked', 'research'];

export type DepthPlanSource = 'preset' | 'escalation';
export type NextRung = 'verify' | 'research';
export type LeadEffortSent = 'low' | 'medium' | 'high' | 'max';

export type ComputeSegment = 'user' | 'guest' | 'supervisor' | 'machine' | 'telegram';
export const COMPUTE_SEGMENTS: readonly ComputeSegment[] = ['user', 'guest', 'supervisor', 'machine', 'telegram'];

export interface DepthPlan {
  preset: DepthPreset;
  spawnChecker: boolean;
  /** 0, or <= STAKES_WAIT_MS on an explicit verify rung. */
  checkerWaitMs: number;
  leadEffort: 'high' | 'max';
  /** 'background' on a Dig-deeper research escalation; 'none' otherwise. */
  council: 'none' | 'background';
  /** Code-composed audit string (never shown to users). */
  reason: string;
  source: DepthPlanSource;
  segment?: ComputeSegment;
  rung?: NextRung | null;
  lane?: DepthLane;
}

export const STAKES_WAIT_MS_DEFAULT = 90_000;
export const STAKES_WAIT_MS_MAX = 300_000;

/** The stakes wait bound (STAKES_WAIT_MS; default 90 000; clamped 0..300 000). */
export function stakesWaitMs(): number {
  const raw = process.env.STAKES_WAIT_MS;
  if (raw === undefined || String(raw).trim() === '') return STAKES_WAIT_MS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return STAKES_WAIT_MS_DEFAULT;
  return Math.min(STAKES_WAIT_MS_MAX, Math.max(0, Math.floor(n)));
}

/** The requested mode → a preset (legacy ids alias forward; unknown / 'auto' ⇒ L2). */
export function normalizeDepthPreset(mode: unknown): DepthPreset {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'single' || m === 'fast' || m === 'single_thinking') return 'single_thinking';
  if (m === 'deep_research' || m === 'deep_research_all') return 'deep_research';
  return 'thinking';
}

/** Default tuple for a preset: L1 no checker; L2 one checker, answer-first (wait 0); L3 inline council. */
export function presetPlan(preset: DepthPreset, reason = `preset ${preset}`): DepthPlan {
  return {
    preset,
    spawnChecker: preset === 'thinking',
    checkerWaitMs: 0,
    leadEffort: 'high',
    council: 'none',
    reason,
    source: 'preset',
  };
}

/** The segment for one turn (pure): explicit `segment` wins; else machine ⇒ 'machine'; else guest / user. */
export function computeSegmentOf(input: { guest: boolean; machine?: boolean; segment?: ComputeSegment }): ComputeSegment {
  if (input.segment && (COMPUTE_SEGMENTS as readonly string[]).includes(input.segment)) return input.segment;
  if (input.machine) return 'machine';
  return input.guest ? 'guest' : 'user';
}

/** The plan a machine-triggered run executes (lead max, no checker, no wait, no council). Pure. */
export function machinePresetPlan(preset: DepthPreset, reason = `machine preset ${preset} (lead max, no checker, no wait, no council)`): DepthPlan {
  return { preset, spawnChecker: false, checkerWaitMs: 0, leadEffort: 'max', council: 'none', reason, source: 'preset' };
}

/** A plan for a human turn on a supervisor-class chat: no Double Checker, no checker wait (pure). */
export function withoutSupervisorChecker(plan: DepthPlan, env: NodeJS.ProcessEnv = process.env): DepthPlan {
  if (supervisorCheckerSkipDisabled(env)) return plan;
  if (!plan.spawnChecker && !plan.checkerWaitMs) return plan;
  return { ...plan, spawnChecker: false, checkerWaitMs: 0, reason: `${plan.reason} [supervisor chat: no Double Checker]` };
}

// ── Telemetry ────────────────────────────────────────────────────────────────

export interface EnforcementStampInput {
  machine: boolean;
  supervisor: boolean;
  council: boolean;
  leadEffortSent: LeadEffortSent;
}

export interface EnforcementStamp {
  leadEffortSent?: LeadEffortSent;
}

export function computePolicyEnforcementStamp(i: EnforcementStampInput, _env: NodeJS.ProcessEnv = process.env): EnforcementStamp {
  return {
    ...(i.machine ? { leadEffortSent: i.leadEffortSent } : {}),
  };
}

/**
 * ONE loop_metrics row per human turn (kind 'compute_policy'): the plan + budget
 * + latency the turn ran under. Fire-and-forget; never throws.
 */
export function recordComputePolicyTelemetry(
  plan: DepthPlan,
  opts: {
    sessionId?: string;
    ttftMs?: number;
    completionMs?: number;
    budget?: DepthBudget;
    stamp?: MetricStamp;
    extra?: Record<string, unknown>;
    interimMs?: number;
    supersededAtMs?: number;
    perceivedTtftMs?: number;
  } = {},
): void {
  try {
    const budget = opts.budget ?? depthBudgetFor(plan);
    const ttft = typeof opts.ttftMs === 'number' && Number.isFinite(opts.ttftMs) ? Math.round(opts.ttftMs) : undefined;
    const interim = typeof opts.interimMs === 'number' && Number.isFinite(opts.interimMs) ? Math.round(opts.interimMs) : undefined;
    const supersededAt = typeof opts.supersededAtMs === 'number' && Number.isFinite(opts.supersededAtMs) ? Math.round(opts.supersededAtMs) : undefined;
    const perceivedTtft = typeof opts.perceivedTtftMs === 'number' && Number.isFinite(opts.perceivedTtftMs) ? Math.round(opts.perceivedTtftMs) : undefined;
    // Lazy require so pure keyless callers/tests importing depth-wiring never pull config/database → config/env at module load.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { LOOP_METRIC_KINDS, recordLoopMetric } = require('../platform/loop-metrics.service') as typeof import('../platform/loop-metrics.service');
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.COMPUTE_POLICY,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.stamp ? { stamp: opts.stamp } : {}),
      ...(ttft !== undefined ? { value: ttft, unit: 'ms' } : {}),
      meta: {
        ...(opts.extra ?? {}),
        planSource: plan.source,
        preset: plan.preset,
        spawnChecker: plan.spawnChecker,
        checkerWaitMs: plan.checkerWaitMs,
        council: plan.council,
        leadEffort: plan.leadEffort,
        ...(ttft !== undefined ? { ttftMs: ttft } : {}),
        ...(interim !== undefined ? { interimMs: interim } : {}),
        ...(supersededAt !== undefined ? { supersededAtMs: supersededAt } : {}),
        ...(perceivedTtft !== undefined ? { perceivedTtftMs: perceivedTtft } : {}),
        ...(typeof opts.completionMs === 'number' && Number.isFinite(opts.completionMs) ? { completionMs: Math.round(opts.completionMs) } : {}),
        budget: { checker: budget.checker, checkerEffort: budget.checkerEffort, council: budget.council, maxBackgroundMs: budget.maxBackgroundMs },
      },
    });
  } catch { /* telemetry never throws */ }
}

// ── Progress keys (FIXED set; message text from this table, never a model) ──

export const PROGRESS_KEYS = ['planning', 'checking_web', 'second_opinion', 'double_checking_stakes', 'deeper_findings_started', 'deeper_findings_ready'] as const;
export type ProgressKey = typeof PROGRESS_KEYS[number];

export const PROGRESS_LINES: Record<ProgressKey, string> = {
  planning: 'Planning the best approach…',
  checking_web: 'Searching the web…',
  second_opinion: 'A second opinion is running alongside — this answer updates if it finds something.',
  double_checking_stakes: 'Double-checking details before answering…',
  deeper_findings_started: 'Starting deep research — “Deeper findings” will post here as a new message when ready…',
  deeper_findings_ready: 'Deeper findings are ready.',
};

export function isProgressKey(k: unknown): k is ProgressKey {
  return typeof k === 'string' && (PROGRESS_KEYS as readonly string[]).includes(k);
}

/** The SSE 'progress' payload for a keyed status line (pure). */
export function keyedProgress(key: ProgressKey, extra: Record<string, unknown> = {}): { message: string; stage: string; key: ProgressKey } & Record<string, unknown> {
  const stage = key === 'deeper_findings_started' || key === 'deeper_findings_ready' ? 'synthesis' : key === 'checking_web' ? 'model-searching' : 'query';
  return { message: PROGRESS_LINES[key], stage, key, ...extra };
}

// ── check_state ──────────────────────────────────────────────────────────────

export const CHECK_STATES = ['checking', 'checked', 'consulted', 'updated', 'interrupted', 'skipped'] as const;
export type CheckState = typeof CHECK_STATES[number];

export interface CheckStatePayload { state: CheckState; changed?: string[]; revisionId?: string }

export function checkStateForLateOutcome(
  outcome: 'revised' | 'unchanged' | 'no_draft' | 'conversation_moved' | 'reconcile_failed' | 'timeout' | 'interrupted' | 'addendum',
  changed: string[] = [],
  opts: { movedCheckCompleted?: boolean } = {},
): CheckStatePayload {
  switch (outcome) {
    case 'revised':
    case 'addendum':
      return { state: 'updated', changed };
    case 'unchanged':
      return { state: 'checked' };
    case 'conversation_moved':
      return opts.movedCheckCompleted ? { state: 'checked' } : { state: 'interrupted' };
    default:
      return { state: 'interrupted' };
  }
}

// ── The lead's [PARALLEL CROSS-CHECK] doctrine paragraph ─────────────────────

export const PARALLEL_CROSS_CHECK_NOTE_BLOCKING = '\n[PARALLEL CROSS-CHECK IN PROGRESS] The Double Checker (an independent model with its OWN live web tools) is researching and answering this same question right now. Its draft will be INJECTED into this conversation as a system message — use your early rounds for your own research (web_pipe / search / connectors), and do NOT write your final answer before the draft arrives and you have reconciled with it. EXCEPTION: if a system message tells you the Double Checker is STILL researching past its window, stop waiting — write your final answer from your own research; the harness reconciles the late draft into your delivered answer afterwards and updates the message.\n';
export const PARALLEL_CROSS_CHECK_NOTE_ANSWER_FIRST = '\n[PARALLEL CROSS-CHECK IN PROGRESS] The Double Checker (an independent model with its OWN live web tools) is researching and answering this same question right now, in parallel. Do NOT wait for it and do not narrate waiting: use your tool rounds for your own research (web_pipe / search / connectors) and write your final answer as soon as YOUR research is done. If its draft is injected into this conversation as a system message before you finish, reconcile with it before writing; if it is not, answer from your own research — the harness reconciles the late draft into your delivered answer afterwards and updates the message.\n';
export const PARALLEL_CROSS_CHECK_NOTE_VERDICT_ONLY = '\n[PARALLEL CROSS-CHECK IN PROGRESS] The Double Checker (an independent model with its OWN live web tools) is researching and answering this same question right now, in parallel. Its output will NOT enter this conversation: no draft will be injected and your delivered answer will not be revised from it. Do NOT wait for it and do not narrate waiting: use your tool rounds for your own research (web_pipe / search / connectors) and write your final answer as soon as YOUR research is done, fully from what you verified yourself.\n';

export function parallelCrossCheckNote(i: { answerFirst: boolean; verdictOnly?: boolean; webSearchConfigured?: boolean }): string {
  const note = i.verdictOnly ? PARALLEL_CROSS_CHECK_NOTE_VERDICT_ONLY : i.answerFirst ? PARALLEL_CROSS_CHECK_NOTE_ANSWER_FIRST : PARALLEL_CROSS_CHECK_NOTE_BLOCKING;
  if (i.webSearchConfigured === false) {
    return note
      .replace('(an independent model with its OWN live web tools)', '(an independent model answering from its own knowledge — this instance has no live web search)')
      .replace('(web_pipe / search / connectors)', '(connectors, files, memory)');
  }
  return note;
}

// ── Injector wait / checker spawn ────────────────────────────────────────────

export interface InjectorWaitInput {
  answerFirst: boolean;
  plan: Pick<DepthPlan, 'checkerWaitMs'>;
  elapsedMs: number;
  stakesElapsedMs?: number;
  gateMs: number;
  stakesBoundMs: number;
}

export function injectorWaitMs(i: InjectorWaitInput): number {
  if (!i.answerFirst) return Math.max(0, i.gateMs - i.elapsedMs);
  const wait = Math.min(Math.max(0, Number(i.plan.checkerWaitMs) || 0), i.stakesBoundMs);
  return wait > 0 ? Math.max(0, wait - (i.stakesElapsedMs ?? i.elapsedMs)) : 0;
}

export const GUEST_CHECKER_GATE_MS = 75_000;

export function blockingCheckerGateMs(i: { hasChatRow: boolean; gateMs: number }, env: NodeJS.ProcessEnv = process.env): number {
  if (i.hasChatRow || guestCheckerGateBoundDisabled(env)) return i.gateMs;
  return Math.min(i.gateMs, GUEST_CHECKER_GATE_MS);
}

export function finalizeDraftWaitMs(i: { answerFirst: boolean; plan: Pick<DepthPlan, 'checkerWaitMs'>; injectorWaited: boolean; lateWaitMs: number; stakesBoundMs: number }, env: NodeJS.ProcessEnv = process.env): number {
  if (!i.answerFirst || i.injectorWaited || stakesFinalizeWaitDisabled(env)) return i.lateWaitMs;
  const stakes = Math.min(Math.max(0, Number(i.plan.checkerWaitMs) || 0), i.stakesBoundMs);
  return Math.max(i.lateWaitMs, stakes);
}

export const TRIVIAL_ANSWER_MAX_CHARS = 320;
export function isTrivialAnswer(text: string, max = TRIVIAL_ANSWER_MAX_CHARS): boolean {
  const t = (text || '').trim();
  if (!t || t.length > max) return false;
  if (/```/.test(t)) return false;
  const lines = t.split('\n').filter(l => l.trim());
  if (lines.length > 6) return false;
  return true;
}

export function trivialAnswerFinalizeWaitMs(i: { baseWaitMs: number; lateWaitMs: number; answerFirst: boolean; machine: boolean; answerText: string }): number {
  if (!i.answerFirst || i.machine) return i.baseWaitMs;
  if (i.baseWaitMs > i.lateWaitMs) return i.baseWaitMs;
  return isTrivialAnswer(i.answerText) ? 0 : i.baseWaitMs;
}

export interface SpawnCheckerInput {
  plan: Pick<DepthPlan, 'spawnChecker' | 'preset'>;
  machineTurnSkipsChecker: boolean;
  checkerSeatProblem: string | null;
  isCouncil: boolean;
  ghost?: boolean;
  checkerSameModel?: boolean;
}

export function shouldSpawnChecker(i: SpawnCheckerInput): boolean {
  if (i.ghost || i.isCouncil || i.machineTurnSkipsChecker || i.checkerSeatProblem || i.checkerSameModel) return false;
  return i.plan.spawnChecker === true;
}

export function checkerSameModelAsLead(leadSpec: string | null | undefined, checkerSpec: string | null | undefined): boolean {
  const id = (spec: string | null | undefined): string => {
    const s = String(spec ?? '').trim();
    if (!s) return '';
    const i = s.indexOf(':');
    return (i >= 0 ? s.slice(i + 1) : s).trim().toLowerCase();
  };
  const a = id(leadSpec);
  const b = id(checkerSpec);
  return !!a && a === b;
}

// ── Dig deeper: rungs, chips, ETA ────────────────────────────────────────────

export const ETA_TEXT: Record<NextRung, string> = {
  verify: 'a couple of minutes',
  research: 'as long as it needs — I\u2019ll post it here when it\u2019s ready',
};

export const RESEARCH_ETA_TEXT_CLOCKED = 'about 20 minutes — I\u2019ll tell you when it\u2019s ready';

export function etaTextFor(rung: NextRung): string {
  return rung === 'research' && researchNoWallClockDisabled() ? RESEARCH_ETA_TEXT_CLOCKED : ETA_TEXT[rung];
}

export const DEEPER_FINDINGS_KIND = 'deeper_findings';
export const DEEPER_FINDINGS_TITLE = 'Deeper findings';
export const CHECK_ADDENDUM_KIND = 'check_addendum';
export const COUNCIL_ADDENDUM_KIND = 'council_addendum';

export interface DepthTurnFacts {
  leadToolCalls: number;
  webToolCalls: number;
  finalChars: number;
  checkerSpawned: boolean;
  checkerMerged: boolean;
  checkerEffortSent?: 'high' | 'max';
  backgroundDeadlineHit?: boolean;
}

export interface DepthMetadata {
  plan: { preset: DepthPreset; spawnChecker: boolean; checkerWaitMs: number; council: DepthPlan['council']; source: DepthPlan['source']; lane?: DepthLane };
  budget: DepthBudget;
  spentUsd?: number;
  escalations?: Array<{ rung: NextRung; at: string; messageId?: string; status?: 'running' | 'done' | 'interrupted'; spentUsd?: number }>;
  facts?: DepthTurnFacts;
}

export function depthMetadataFor(plan: DepthPlan, budget: DepthBudget, spentUsd?: number, facts?: DepthTurnFacts | null): DepthMetadata {
  return {
    plan: { preset: plan.preset, spawnChecker: plan.spawnChecker, checkerWaitMs: plan.checkerWaitMs, council: plan.council, source: plan.source, ...(plan.lane ? { lane: plan.lane } : {}) },
    budget,
    ...(typeof spentUsd === 'number' && Number.isFinite(spentUsd) ? { spentUsd } : {}),
    ...(facts ? { facts } : {}),
  };
}

export function laneRungsDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.LANE_RUNGS_DISABLED); }

export function planLane(plan: { preset?: unknown; spawnChecker?: unknown; lane?: unknown } | null | undefined): DepthLane {
  const l = plan?.lane;
  if (l === 'quick' || l === 'standard' || l === 'checked' || l === 'research') return l;
  if (plan?.preset === 'deep_research' || plan?.preset === 'deep_research_all') return 'research';
  return plan?.spawnChecker === true ? 'checked' : 'standard';
}

export function nextLaneRung(lane: DepthLane): NextRung | null {
  if (lane === 'research') return null;
  return 'research';
}

export function nextRungForMessage(metadata: unknown): NextRung | null {
  const meta = (metadata && typeof metadata === 'object') ? metadata as Record<string, any> : {};
  const depth = (meta.depth && typeof meta.depth === 'object') ? meta.depth as Partial<DepthMetadata> : undefined;
  const escalations = Array.isArray(depth?.escalations) ? depth!.escalations! : [];
  if (meta.kind === DEEPER_FINDINGS_KIND) return null;
  if (meta.kind === CHECK_ADDENDUM_KIND) return null;
  if (meta.kind === COUNCIL_ADDENDUM_KIND) return null;
  if (escalations.some(e => e?.status === 'running')) return null;
  const spent = (rung: NextRung) => escalations.some(e => e?.rung === rung && e?.status !== 'interrupted');
  if (spent('research')) return null;
  if (!laneRungsDisabled()) {
    const lane = depth?.plan ? planLane(depth.plan) : planLane({ preset: String(meta.mode ?? 'single_thinking'), spawnChecker: meta.mode === 'thinking' });
    return nextLaneRung(lane);
  }
  const preset: string = depth?.plan?.preset ?? String(meta.mode ?? 'single_thinking');
  if (preset === 'deep_research' || preset === 'deep_research_all') return null;
  return 'research';
}

export function nextRungForPlan(plan: Pick<DepthPlan, 'preset' | 'spawnChecker' | 'source' | 'council'> & { lane?: DepthPlan['lane'] }, escalationRung?: NextRung): NextRung | null {
  if (escalationRung === 'research') return null;
  if (!laneRungsDisabled()) return nextLaneRung(planLane(plan));
  if (plan.preset === 'deep_research') return null;
  return 'research';
}

export function messageSpentUsd(metadata: unknown): number {
  const meta = (metadata && typeof metadata === 'object') ? metadata as Record<string, any> : {};
  const depth = (meta.depth && typeof meta.depth === 'object') ? meta.depth as Partial<DepthMetadata> : undefined;
  let total = Number(depth?.spentUsd);
  if (!Number.isFinite(total)) total = 0;
  for (const e of (Array.isArray(depth?.escalations) ? depth!.escalations! : [])) {
    const v = Number(e?.spentUsd);
    if (Number.isFinite(v) && v > 0) total += v;
  }
  return total;
}

export type DepthChip =
  | { kind: 'escalate'; label: 'Dig deeper'; escalationOf: string; nextRung: NextRung; etaText: string }
  | { kind: 'signin_deeper'; label: 'Sign in for a deeper look' };

export interface ChipInput {
  guest: boolean;
  machine: boolean;
  messageId: string | null;
  nextRung: NextRung | null;
  disabled?: boolean;
}

export function depthChipFor(i: ChipInput): DepthChip | null {
  if (i.disabled || i.machine) return null;
  if (i.guest) return { kind: 'signin_deeper', label: 'Sign in for a deeper look' };
  if (!i.messageId || !i.nextRung) return null;
  return { kind: 'escalate', label: 'Dig deeper', escalationOf: i.messageId, nextRung: i.nextRung, etaText: etaTextFor(i.nextRung) };
}

export function attachGuestStateChips<M extends { role: string; content: string }>(messages: M[], opts: { disabled?: boolean } = {}): Array<M & { chips?: DepthChip[] }> {
  const chip = depthChipFor({ guest: true, machine: false, messageId: null, nextRung: null, disabled: opts.disabled ?? digDeeperDisabled() });
  if (!chip) return messages;
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') { last = i; break; }
  if (last < 0) return messages;
  return messages.map((m, i) => (i === last ? { ...m, chips: [chip] } : m));
}

export function escalationPlan(rung: NextRung, stakesBoundMs: number): DepthPlan {
  const lane = (l: DepthLane) => (laneRungsDisabled() ? {} : { lane: l });
  return rung === 'research'
    ? { preset: 'deep_research', spawnChecker: false, checkerWaitMs: 0, leadEffort: 'max', council: 'background', reason: 'Dig deeper: research rung', source: 'escalation', rung, ...lane('research') }
    : { preset: 'thinking', spawnChecker: true, checkerWaitMs: stakesBoundMs, leadEffort: 'max', council: 'none', reason: 'Dig deeper: verify rung', source: 'escalation', rung, ...lane('checked') };
}

export function escalationUserNote(rung: NextRung): string {
  return rung === 'research'
    ? '[DIG DEEPER — the user asked for full multi-model autonomous research on this question. All configured independent models are running in parallel with full conversation context and full read/web/Python/file/connector tools right now. Conduct your own independent research, collect all teammates\' reports via collect_research_reports, verify key claims against primary sources, challenge underlying assumptions, correct what was wrong, and synthesize "Deeper findings" as a complete stand-alone answer. Match depth and tool calls to the actual question: if the last message was a short aside or account-status check inside a broader thread, answer that aside concisely from live status tools without crawling GitHub repos or listing unrelated stored credentials, and deepen the thread\'s main subject if it was left incomplete.]'
    : '[DIG DEEPER — the user asked for a deeper second look at your earlier answer to this question. Re-verify its key claims with live evidence and independent checker models, correct what was wrong, add what was missing. Write "Deeper findings" as a complete stand-alone answer.]';
}

export function stampEscalation(
  escalations: unknown,
  entry: { rung: NextRung; at: string; status: 'running' | 'done' | 'interrupted'; messageId?: string; spentUsd?: number },
): NonNullable<DepthMetadata['escalations']> {
  const list = (Array.isArray(escalations) ? escalations : []).filter((e): e is NonNullable<DepthMetadata['escalations']>[number] => !!e && typeof e === 'object' && typeof (e as any).rung === 'string');
  const idx = list.findIndex(e => e.rung === entry.rung && e.status !== 'done');
  const next = { rung: entry.rung, at: entry.at, status: entry.status, ...(entry.messageId ? { messageId: entry.messageId } : {}), ...(typeof entry.spentUsd === 'number' && Number.isFinite(entry.spentUsd) ? { spentUsd: Number(entry.spentUsd.toFixed(4)) } : {}) };
  if (idx >= 0) { const out = [...list]; out[idx] = { ...list[idx], ...next }; return out; }
  return [...list, next];
}

export const RESEARCH_RUNG_DEADLINE_FLOOR_MS = 60_000;
export function researchRungDeadlineMs(
  backstopMs: number,
  budget: Pick<DepthBudget, 'maxBackgroundMs'>,
  elapsedMs = 0,
  disabled = false,
): number {
  if (disabled) return backstopMs;
  const max = Number(budget.maxBackgroundMs);
  if (!Number.isFinite(max) || max <= 0) return backstopMs;
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  return Math.min(backstopMs, Math.max(RESEARCH_RUNG_DEADLINE_FLOOR_MS, Math.floor(max - elapsed)));
}

// ── Deterministic material-revision diff ─────────────────────────────────────

export const REVISION_CHANGED_MAX = 12;
export const REVISION_CHANGED_ENTRY_CHARS = 80;

const MONTHS = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const NUMBER_RE = /(?<![\w.])[$€£¥]?\d[\d,]*(?:\.\d+)?(?:[a-z%]{1,4}|\s?(?:%|percent|k|m|bn|million|billion|thousand))?(?![\w])/gi;
const NUMBER_DENOISED_RE = /(?<![\w.])(?:[$€£¥]\d{1,3}(?:[,\u00a0 ]\d{3})+|[$€£¥]?(?:\d{1,3}(?:,\d{3})+|\d+))(?:\.\d+)?(?:[a-z%]{1,4}|\s?(?:%|percent|k|m|bn|million|billion|thousand))?(?![\w])/gi;
const TIME_RE = /(?<![\w:])(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s?([ap])\.?m\.?(?![\w])|(?<![\w:])(\d{1,2}):(\d{2})(?::\d{2})?(?![\w:])/gi;
const TIME_STAMP_RE = /(?<![\w:])(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s?([ap])\.?m\.?(?![\w])|(?<![\w:])(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(\s?(?:z|utc|gmt))?(?![\w:])/gi;
const ISO_TIMESTAMP_RE = /\b(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2})(?::\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?(?![\w:])/gi;
const UUID_RE = /(?<![0-9a-z])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-z])/gi;
const HEX_ID_RE = /(?<![0-9a-z])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-z])/gi;
const PRONOUN_CONTRACTION_RE = /^(?:i|it|you|we|they|he|she|that|there|here|what|who|let)'(?:m|s|ll|ve|d|re)$/;
const POLARITY_RE = /\b(?:yes|no|true|false|safe|unsafe|legal|illegal|correct|incorrect|valid|invalid|allowed|prohibited|possible|impossible)\b/gi;
const DATE_RES: RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
  new RegExp(`\\b${MONTHS}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, 'gi'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTHS}(?:\\s+\\d{4})?\\b`, 'gi'),
  new RegExp(`\\b${MONTHS}\\s+\\d{4}\\b`, 'gi'),
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|tonight)\b/gi,
];
const ENTITY_STOPWORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'it', 'its', 'i', 'we', 'you', 'he', 'she', 'they', 'in', 'on', 'at', 'for', 'to', 'of', 'by',
  'if', 'so', 'but', 'and', 'or', 'nor', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'may', 'might', 'must', 'here', 'there', 'then', 'now', 'also', 'however', 'therefore', 'note', 'yes', 'no', 'not', 'first', 'second', 'third',
  'next', 'finally', 'overall', 'summary', 'answer', 'short', 'long', 'quick', 'key', 'why', 'what', 'when', 'where', 'how', 'who', 'which',
  'with', 'without', 'from', 'into', 'about', 'after', 'before', 'while', 'because', 'since', 'although', 'though', 'yet', 'still', 'both',
  'each', 'every', 'some', 'any', 'all', 'most', 'many', 'much', 'more', 'less', 'other', 'another', 'such', 'one', 'two', 'three', 'ok', 'okay',
  'thanks', 'thank', 'sure', 'yeah', 'good', 'great', 'important', 'update', 'updated', 'correction', 'corrections', 'checked', 'edit',
  'example', 'examples', 'step', 'steps', 'option', 'options', 'tip', 'tips', 'bottom', 'line', 'tl', 'dr', 'tldr', 'in', 'my', 'your', 'our', 'their',
]);
const NEGATION_RE = /\b(?:not|no|never|none|neither|nor|cannot|without|n't)\b/gi;
const RECOMMEND_RE = /\b(?:should|shouldn't|must|mustn't|recommend|recommended|avoid|prefer|suggest|advise|advised|consider|need to|needs to|don't|do not|never|always|safe|unsafe|legal|illegal)\b/gi;

function stripStampNoise(s: string): string {
  return s
    .replace(ISO_TIMESTAMP_RE, (_m, date: string, hm: string, tz?: string) => `${date} ${hm}${tz && tz.toLowerCase() === 'z' ? 'Z' : ''}`)
    .replace(/(?<![\w:])(\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s?(?:UTC|GMT)(?![\w:])/gi, '$1Z')
    .replace(UUID_RE, ' ')
    .replace(HEX_ID_RE, ' ');
}

function stripMarkdownStructure(s: string): string {
  return s
    .replace(/^[ \t]*(?:\d{1,3}[.)]|[-*+•])[ \t]+/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^(?=.*-)[ \t|:-]+$/gm, '');
}

function prepareText(s: string, denoise: boolean): string {
  const t = String(s || '')
    .replace(/\r/g, '')
    .replace(/(\w)n['’]t\b/gi, '$1 not')
    .replace(/[’‘]/g, "'");
  return denoise ? stripMarkdownStructure(t) : t;
}

function collapseWhitespace(s: string): string { return s.replace(/\s+/g, ' ').trim(); }
function normalizeText(s: string): string { return collapseWhitespace(prepareText(s, false)); }

function countMap(items: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) m.set(it, (m.get(it) ?? 0) + 1);
  return m;
}

function multisetDiff(prev: string[], next: string[]): string[] {
  const a = countMap(prev);
  const b = countMap(next);
  const out: string[] = [];
  for (const [k, n] of a) { const m = b.get(k) ?? 0; if (m < n) out.push(`-${k}`); }
  for (const [k, n] of b) { const m = a.get(k) ?? 0; if (m < n) out.push(`+${k}`); }
  return out;
}

function matches(re: RegExp, text: string): string[] {
  re.lastIndex = 0;
  return (text.match(re) ?? []).map((m) => m.trim().toLowerCase().replace(/,/g, ''));
}

function numbersOf(text: string, denoise = false, stampAware = false): string[] {
  let t = text;
  for (const re of DATE_RES) t = t.replace(re, ' ');
  if (denoise) t = t.replace(stampAware ? TIME_STAMP_RE : TIME_RE, ' ');
  return matches(denoise ? NUMBER_DENOISED_RE : NUMBER_RE, t).map((n) => n.replace(/\s+/g, ''));
}

interface TimeToken { token: string; utc: boolean }

function timeTokensOf(text: string, re: RegExp): TimeToken[] {
  const out: TimeToken[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const meridiem = m[3] ? m[3].toLowerCase() : null;
    let h = Number(meridiem ? m[1] : m[4]);
    const mm = Number((meridiem ? m[2] : m[5]) ?? '0');
    if (!Number.isFinite(h) || !Number.isFinite(mm) || mm > 59 || h > 24 || (meridiem && h > 12)) continue;
    if (meridiem === 'p' && h < 12) h += 12;
    if (meridiem === 'a' && h === 12) h = 0;
    out.push({ token: `${h}:${String(mm).padStart(2, '0')}`, utc: !meridiem && !!m[6] });
  }
  return out;
}

function timesOf(text: string): string[] { return timeTokensOf(text, TIME_RE).map((t) => t.token); }

function datesOf(text: string): string[] {
  const out: string[] = [];
  for (const re of DATE_RES) out.push(...matches(re, text).map((d) => d.replace(/\s+/g, ' ')));
  return out;
}

function polarityOf(text: string): string[] { return matches(POLARITY_RE, text); }

function isSentenceInitial(text: string, idx: number): boolean {
  for (let i = idx - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '\n') return true;
    if (/[ \t#*_>|"“”‘'(\[\-–—•]/.test(ch)) continue;
    if (ch === ')') {
      let j = i - 1;
      while (j >= 0 && /\d/.test(text[j])) j--;
      if (j < i - 1 && (j < 0 || text[j] === '\n')) return true;
      return false;
    }
    return /[.!?:;]/.test(ch);
  }
  return true;
}

interface EntityTokens { full: string[]; initial: string[] }

function entityTokensOf(text: string, classifyInitial: boolean, skipContractions = false): EntityTokens {
  const full: string[] = [];
  const initial: string[] = [];
  const re = /(?<![\w'])([A-Z][A-Za-z0-9'&.-]*[A-Za-z0-9]|[A-Z]{2,})(?![\w])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tok = m[1].replace(/\.$/, '');
    if (tok.length < 2) continue;
    const low = tok.toLowerCase();
    if (ENTITY_STOPWORDS.has(low)) continue;
    if (skipContractions && PRONOUN_CONTRACTION_RE.test(low)) continue;
    const acronym = tok === tok.toUpperCase();
    if (classifyInitial && !acronym && isSentenceInitial(text, m.index)) initial.push(low);
    else full.push(low);
  }
  return { full: [...new Set(full)], initial: [...new Set(initial)] };
}

function entitiesOf(text: string): string[] { return entityTokensOf(text, false).full; }

function lowercaseWordsOf(text: string): Set<string> {
  const out = new Set<string>();
  const re = /(?<![\w'])([a-z][A-Za-z0-9'&.-]*[a-z0-9]|[a-z])(?![\w])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.add(m[1].replace(/\.$/, '').toLowerCase());
  return out;
}

function entityDiffDenoised(a: string, b: string, skipContractions = false): string[] {
  const ta = entityTokensOf(a, true, skipContractions);
  const tb = entityTokensOf(b, true, skipContractions);
  const midCaps = new Set([...ta.full, ...tb.full]);
  const lower = lowercaseWordsOf(`${a}\n${b}`);
  const resolve = (t: EntityTokens): EntityTokens => {
    const full = [...t.full];
    const initial: string[] = [];
    for (const w of t.initial) {
      if (midCaps.has(w)) full.push(w);
      else if (!lower.has(w)) initial.push(w);
    }
    return { full: [...new Set(full)], initial };
  };
  const ra = resolve(ta);
  const rb = resolve(tb);
  const out = multisetDiff(ra.full, rb.full);
  const initialDiff = multisetDiff(ra.initial, rb.initial);
  if (initialDiff.some((e) => e.startsWith('-')) && initialDiff.some((e) => e.startsWith('+'))) out.push(...initialDiff);
  return out;
}

function negationsOf(text: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`${NEGATION_RE.source}\\s+([a-z0-9'-]+)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(`${m[0].split(/\s+/)[0].toLowerCase()} ${m[1].toLowerCase()}`);
  return [...new Set(out)];
}

function recommendationsOf(text: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`${RECOMMEND_RE.source}\\s+([a-z0-9'-]+)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(`${m[0].replace(/\s+[a-z0-9'-]+$/i, '').toLowerCase()} ${m[1].toLowerCase()}`);
  return [...new Set(out)];
}

export interface RevisionDiff { material: boolean; changed: string[] }
export interface RevisionDiffEntry {
  kind: 'number' | 'time' | 'date' | 'entity' | 'polarity' | 'negation' | 'recommendation';
  sign: '+' | '-';
  token: string;
  stamp?: true;
}

const FLIP_KINDS: ReadonlySet<RevisionDiffEntry['kind']> = new Set(['polarity', 'negation', 'recommendation']);

export function revisionDiffEntries(prev: string, next: string, opts: { denoise?: boolean } = {}): RevisionDiffEntry[] {
  const denoise = opts.denoise ?? true;
  let a = denoise ? prepareText(prev, true) : normalizeText(prev);
  let b = denoise ? prepareText(next, true) : normalizeText(next);
  if (collapseWhitespace(a) === collapseWhitespace(b)) return [];
  const stampAware = denoise && !revisionDiffStampNoiseDisabled();
  if (stampAware) { a = stripStampNoise(a); b = stripStampNoise(b); }
  const out: RevisionDiffEntry[] = [];
  const push = (kind: RevisionDiffEntry['kind'], entries: string[], stamps?: ReadonlySet<string>) => {
    for (const e of entries) {
      const token = e.slice(1);
      out.push({ kind, sign: e.startsWith('-') ? '-' : '+', token, ...(stamps?.has(token) ? { stamp: true as const } : {}) });
    }
  };
  push('number', multisetDiff(numbersOf(a, denoise, stampAware), numbersOf(b, denoise, stampAware)));
  if (stampAware) {
    const ta = timeTokensOf(a, TIME_STAMP_RE);
    const tb = timeTokensOf(b, TIME_STAMP_RE);
    const stamps = new Set([...ta, ...tb].filter((t) => t.utc).map((t) => t.token));
    push('time', multisetDiff(ta.map((t) => t.token), tb.map((t) => t.token)), stamps);
  } else if (denoise) push('time', multisetDiff(timesOf(a), timesOf(b)));
  push('date', multisetDiff(datesOf(a), datesOf(b)));
  push('entity', denoise ? entityDiffDenoised(a, b, stampAware) : multisetDiff(entitiesOf(a), entitiesOf(b)));
  push('polarity', multisetDiff(polarityOf(a), polarityOf(b)));
  push('negation', multisetDiff(negationsOf(a), negationsOf(b)));
  push('recommendation', multisetDiff(recommendationsOf(a), recommendationsOf(b)));
  return out;
}

export function revisionMaterialDeterministic(prev: string, next: string, opts: { denoise?: boolean } = {}): RevisionDiff {
  const entries = revisionDiffEntries(prev, next, opts);
  const changed = entries.map((e) => `${e.kind}: ${e.sign}${e.token}`.slice(0, REVISION_CHANGED_ENTRY_CHARS));
  return { material: changed.length > 0, changed: changed.slice(0, REVISION_CHANGED_MAX) };
}

export function revisionContradictsPrevious(prev: string, next: string): boolean {
  return entriesContradict(revisionDiffEntries(prev, next));
}

function entriesContradict(entries: RevisionDiffEntry[]): boolean {
  return entries.some((e) => (e.sign === '-' && !e.stamp) || FLIP_KINDS.has(e.kind));
}

export interface RevisionMaterialVerdict {
  material: boolean;
  changed: string[];
  source: 'diff' | 'fallback';
  contradicts?: boolean;
}

/** Deterministic material-change verdict for a reconciled answer (pure, no external model calls). */
export function evaluateRevisionMaterial(prev: string, next: string): RevisionMaterialVerdict {
  const entries = revisionDiffEntries(prev, next);
  const changed = entries.map((e) => `${e.kind}: ${e.sign}${e.token}`.slice(0, REVISION_CHANGED_ENTRY_CHARS)).slice(0, REVISION_CHANGED_MAX);
  if (entries.length > 0) {
    const contradicts = entriesContradict(entries);
    const material = contradicts || revisionContradictsOnlyDisabled();
    return { material, changed, source: 'diff', contradicts };
  }
  return { material: true, changed: [], source: 'fallback' };
}

export type { DepthBudget };
