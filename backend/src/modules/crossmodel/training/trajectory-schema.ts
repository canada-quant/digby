/**
 * ENG-17 — the TRAINING TRAJECTORY format `digby-trajectory/1` (one JSONL line
 * per run) and the scalar reward formula `digby-reward/1`.
 *
 * Every finished run on the instance — a coding run (agent_runs) or a chat
 * turn (one assistant row of a plain / supervisor chat) — can be exported as
 * ONE line: run metadata, the ordered steps the model saw and produced, and
 * every reward signal the instance already records as a TYPED label. ENG-19
 * (RL / fine-tuning of open-weight models per role) reads these lines; it can
 * re-weight from the raw labels — the scalar `reward` is a documented default,
 * never the only signal.
 *
 * The assistant step deliberately carries the eval recording's turn fields
 * (evals/trajectory/types.ts RecordedTurn: agent, model, content, reasoning,
 * toolCalls[{ id, name, args }], finishReason) so a training line converts to
 * a replayable eval recording without a second shape (trajectory-builder.ts
 * toRecordedTurns), and the eval graders run on exported runs.
 *
 * Documented in docs/TRAINING_TRAJECTORIES.md (mirrored to /help/training-trajectories).
 * Pure leaf: zod only.
 */

import { z } from 'zod';

export const TRAJECTORY_SCHEMA_VERSION = 'digby-trajectory/1' as const;
export const REWARD_FORMULA_VERSION = 'digby-reward/1' as const;

/** What kind of run a line came from. `browser` / `computer` exist for forward compatibility (see RUN_KIND_NOTES). */
export const RUN_KINDS = ['coding', 'chat', 'computer', 'browser'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** Run kinds that are durably stored today (each has a loader). */
export const DURABLE_RUN_KINDS = ['coding', 'chat'] as const;
export type DurableRunKind = (typeof DURABLE_RUN_KINDS)[number];

/**
 * Why browser / computer runs are not standalone lines: both agents run INSIDE
 * a chat or coding run (the browser_task / computer_task tools), their
 * per-step loop (screenshots, clicks, keystrokes) lives in Redis / process
 * memory and is deleted when the run ends. What IS durable — the tool call,
 * its arguments and the final result — is a step of the parent trajectory,
 * and the parent's `run.uses` names the agent so a `kind: browser` filter
 * selects it.
 */
export const RUN_KIND_NOTES: Record<RunKind, string> = {
  coding: 'agent_runs + agent_events (30-day log) + the transcript rows of the coding session',
  chat: 'one assistant row of a plain or supervisor chat + the user turn(s) before it',
  browser: 'not durable on its own: exported as the browser_task step of its parent run (run.uses includes "browser")',
  computer: 'not durable on its own: exported as the computer_task step of its parent run (run.uses includes "computer")',
};

/** Where a reward label came from. */
export const LABEL_SOURCES = ['outcome', 'check', 'guard', 'feedback', 'approval', 'budget', 'eval'] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

/**
 * Every label the builder emits today, per source, with what its value means.
 * `verify.<stage>` stands for one label per verify stage key (typecheck, lint,
 * test, …). docs/TRAINING_TRAJECTORIES.md documents each one (a test keeps the
 * two in step); ENG-19 may add names — the schema only pins their format.
 */
export const LABEL_CATALOGUE: Readonly<Record<LabelSource, Readonly<Record<string, string>>>> = {
  outcome: {
    completed: '+1 the run finished', failed: '-1 the run failed', cancelled: '-0.5 stopped before finishing', interrupted: '0 infrastructure stop (deploy / crash)',
    provider_error: '-1 the model provider gave up (chat)', preempted: '0 a machine wake pre-empted by the person (chat)', empty_final: '-1 no answer text (chat)',
  },
  check: {
    verify: '+1 verify passed, -1 failed, 0 unverified / deferred / environmental',
    'verify.<stage>': '+1 / -1 per stage (typecheck, lint, test …), 0 skipped or environmental',
    merge: '+1 a PR merged, -1 a merge gate refused it (latest wins)',
  },
  guard: {
    evidence_reject_back: '-1 the evidence guard rejected a final draft (anchored)',
    harness_run_ended: '-1 the harness ended a looping run (anchored)',
    re_anchor: '-1 a wrong-tool derail was intercepted (anchored)',
    draft_discarded: '-1 the zero-tool gate discarded a draft (anchored)',
    guard_marker: '-1 any other harness guard marker (anchored)',
    guard_strike: '-1 a loop guard struck (guard_strike row)',
    guard_pass: '+1 a guard evaluated the final and let it through (guard_miss row)',
    degenerate_final: '-1 a degenerate final was caught',
    stale_final: '-0.5 a stale final was superseded by the run’s own receipts',
    receipt_mismatch: '-1 a claim named the wrong tool receipt',
    phantom_web_claim: '-1 a web claim with no web tool call',
    artifact_attribution_mismatch: '-1 a claimed artifact belongs to another work item',
    no_progress: '-0.5 the no-progress brake fired',
    answer_key_blocked: '-1 a benchmark answer-key fetch was refused',
    cross_check: '+1 the Double Checker found nothing material, -1 it found a material issue',
  },
  feedback: { thumbs_up: '+1', thumbs_down: '-1 (detail: the reason)', report: '-1 (detail: the reason)' },
  approval: { allowed: '+1 the person allowed the action', denied: '-1 the person denied it', expired: '0 nobody answered', failed: '-0.5 allowed but failed on execution' },
  budget: { step_budget_exhausted: '-1 the run used its whole step budget', run_budget_overrun: '-1 an unattended run outlived the run budget', context_overflow: '-0.5 the prompt outgrew the model\'s context window' },
  eval: { final_nonempty: '+1 / -1', ids_grounded: '+1 / -1 every id in the final was seen (human turns only)', call_ids_grounded: '+1 / -1 every id argument was seen (human turns only)' },
};

/** Is `name` a catalogued label of `source` (verify.<stage> matches any stage)? */
export function isCataloguedLabel(source: LabelSource, name: string): boolean {
  const names = LABEL_CATALOGUE[source];
  if (name in names) return true;
  return source === 'check' && /^verify\.[a-z][a-z0-9_.:-]*$/.test(name);
}

/** Appended to any text cut at the size cap. The step also carries `truncated: { originalChars }`. */
export const TRUNCATION_MARKER_PREFIX = '…[digby:truncated';
export function truncationMarker(removedChars: number): string {
  return `\n${TRUNCATION_MARKER_PREFIX} ${removedChars} chars]`;
}

// ── zod schema (the CONTRACT: every exported line validates) ─────────────────

const iso = z.string().refine((s) => Number.isFinite(Date.parse(s)), 'must be an ISO timestamp');
const truncated = z.object({ originalChars: z.number().int().nonnegative() }).strict();

const toolCall = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  args: z.union([z.record(z.string(), z.unknown()), z.string()]),
}).strict();

const stepBase = {
  /** Position in `steps` (0-based, contiguous). */
  i: z.number().int().nonnegative(),
  at: iso.optional(),
  /** A context turn from BEFORE the run (prior conversation), not produced by this run. */
  history: z.boolean().optional(),
};

export const USER_STEP = z.object({
  ...stepBase,
  type: z.literal('user'),
  content: z.string(),
  truncated: truncated.optional(),
}).strict();

export const ASSISTANT_STEP = z.object({
  ...stepBase,
  type: z.literal('assistant'),
  /** 'lead' or the worker label (a delegated sub-agent). */
  agent: z.string().optional(),
  model: z.string().optional(),
  role: z.string().optional(),
  content: z.string().optional(),
  reasoning: z.string().optional(),
  toolCalls: z.array(toolCall).optional(),
  /** A draft the harness REJECTED before delivery (zero-tool gate / evidence guard) — kept as a negative example. */
  struck: z.boolean().optional(),
  finishReason: z.string().optional(),
  truncated: truncated.optional(),
}).strict();

export const TOOL_RESULT_STEP = z.object({
  ...stepBase,
  type: z.literal('tool_result'),
  agent: z.string().optional(),
  /** The id of the assistant step's tool call this answers (paired by order when the store kept no ids). */
  toolCallId: z.string().optional(),
  name: z.string().min(1),
  content: z.string(),
  truncated: truncated.optional(),
}).strict();

export const HARNESS_STEP_KINDS = ['guard_marker', 'subagent_start', 'subagent_end', 'media', 'note'] as const;
export const HARNESS_STEP = z.object({
  ...stepBase,
  type: z.literal('harness'),
  kind: z.enum(HARNESS_STEP_KINDS),
  agent: z.string().optional(),
  content: z.string(),
  truncated: truncated.optional(),
}).strict();

export const ERROR_STEP = z.object({
  ...stepBase,
  type: z.literal('error'),
  content: z.string(),
  truncated: truncated.optional(),
}).strict();

export const TRAJECTORY_STEP = z.discriminatedUnion('type', [USER_STEP, ASSISTANT_STEP, TOOL_RESULT_STEP, HARNESS_STEP, ERROR_STEP]);

export const REWARD_LABEL = z.object({
  source: z.enum(LABEL_SOURCES),
  /** Stable signal name within its source (catalogue in docs/TRAINING_TRAJECTORIES.md). */
  name: z.string().regex(/^[a-z][a-z0-9_.:-]*$/),
  /** In [-1, 1]: +1 good, -1 bad, 0 recorded but neutral. */
  value: z.number().min(-1).max(1),
  at: iso,
  /** The step the signal is about, when it is about one step. */
  stepIndex: z.number().int().nonnegative().optional(),
  /** Short, scrubbed context (a verify stage, a guard seam, a feedback reason, a tool name). */
  detail: z.string().max(200).optional(),
}).strict();

const component = z.number().min(-1).max(1).nullable();

export const REWARD = z.object({
  formula: z.literal(REWARD_FORMULA_VERSION),
  /** The weighted mean of the present components, in [-1, 1]; null when no label exists at all. */
  value: z.number().min(-1).max(1).nullable(),
  components: z.object({
    outcome: component, check: component, guard: component, feedback: component,
    approval: component, budget: component, eval: component,
  }).strict(),
}).strict();

const agentRow = z.object({
  agent: z.string(),
  role: z.string(),
  model: z.string().nullable(),
  inTokens: z.number().nonnegative().optional(),
  outTokens: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
}).strict();

export const TRAJECTORY_LINE_SCHEMA = z.object({
  schema: z.literal(TRAJECTORY_SCHEMA_VERSION),
  /** `${kind}:${runId}` — stable across exports (dedupe key for the rolling dataset). */
  id: z.string().min(3),
  run: z.object({
    id: z.string().min(1),
    kind: z.enum(RUN_KINDS),
    /** Pseudonymous, stable per instance: HMAC of the chat id / owner id (never the raw id). */
    sessionHash: z.string().regex(/^s_[0-9a-f]{24}$/),
    userHash: z.string().regex(/^u_[0-9a-f]{24}$/),
    trigger: z.string(),
    status: z.enum(['completed', 'failed', 'cancelled', 'interrupted', 'unknown']),
    startedAt: iso.nullable(),
    finishedAt: iso.nullable(),
    durationMs: z.number().nonnegative().nullable(),
    /** Distinct models / roles that produced steps (also on each assistant step). */
    models: z.array(z.string()),
    roles: z.array(z.string()),
    agents: z.array(agentRow),
    tokens: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative(), cached: z.number().nonnegative().optional(), estimated: z.boolean().optional() }).strict().nullable(),
    costUsd: z.number().nonnegative().nullable(),
    tools: z.array(z.string()),
    /** Sub-agents the run drove through a tool (browser_task / computer_task). */
    uses: z.array(z.enum(['browser', 'computer'])),
    attempts: z.number().int().nonnegative().optional(),
    budget: z.object({
      steps: z.number().int().nonnegative().optional(),
      stepBudget: z.number().int().nonnegative().optional(),
      compactions: z.number().int().nonnegative().optional(),
    }).strict().optional(),
  }).strict(),
  system: z.object({
    /** sha256 of the known system text (see `source`); null when none is stored. */
    promptHash: z.string().regex(/^sha256:[0-9a-f]{64}$/).nullable(),
    source: z.enum(['checkpoint', 'custom_instructions']).nullable(),
    /** Only when the admin opted in (scrubbed + capped like every other text). */
    prompt: z.string().optional(),
  }).strict(),
  steps: z.array(TRAJECTORY_STEP),
  labels: z.array(REWARD_LABEL),
  reward: REWARD,
  redaction: z.object({
    secrets: z.number().int().nonnegative(),
    pii: z.number().int().nonnegative(),
    truncated: z.number().int().nonnegative(),
    piiRedaction: z.boolean(),
  }).strict(),
  exportedAt: iso,
}).strict().superRefine((line, ctx) => {
  line.steps.forEach((s, idx) => {
    if (s.i !== idx) ctx.addIssue({ code: 'custom', path: ['steps', idx, 'i'], message: `step index ${s.i} is not its position ${idx}` });
  });
  line.labels.forEach((l, idx) => {
    if (l.stepIndex !== undefined && l.stepIndex >= line.steps.length) {
      ctx.addIssue({ code: 'custom', path: ['labels', idx, 'stepIndex'], message: `stepIndex ${l.stepIndex} is past the last step` });
    }
  });
  if (line.id !== `${line.run.kind}:${line.run.id}`) ctx.addIssue({ code: 'custom', path: ['id'], message: 'id must be <run.kind>:<run.id>' });
});

export type TrajectoryStep = z.infer<typeof TRAJECTORY_STEP>;
export type UserStep = z.infer<typeof USER_STEP>;
export type AssistantStep = z.infer<typeof ASSISTANT_STEP>;
export type ToolResultStep = z.infer<typeof TOOL_RESULT_STEP>;
export type HarnessStep = z.infer<typeof HARNESS_STEP>;
export type RewardLabel = z.infer<typeof REWARD_LABEL>;
export type Reward = z.infer<typeof REWARD>;
export type TrajectoryLine = z.infer<typeof TRAJECTORY_LINE_SCHEMA>;

/** Validate one parsed line; returns the issues (empty = valid). */
export function validateTrajectoryLine(json: unknown): string[] {
  const r = TRAJECTORY_LINE_SCHEMA.safeParse(json);
  return r.success ? [] : r.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}

// ── The reward formula `digby-reward/1` ──────────────────────────────────────

/**
 * Default weights. Human feedback weighs most (it is the only direct human
 * judgement), deterministic checks next (typecheck / lint / test / CI), then
 * the harness guards (claims proven against receipts), then the run outcome.
 * Approvals, budget and the generic eval graders are weak, sparse signals.
 */
export const REWARD_WEIGHTS: Readonly<Record<LabelSource, number>> = {
  feedback: 0.30,
  check: 0.25,
  guard: 0.20,
  outcome: 0.15,
  approval: 0.05,
  budget: 0.03,
  eval: 0.02,
};

/**
 * `digby-reward/1`:
 *   - check: per check NAME only the LATEST label counts (a red typecheck the
 *     run then fixed is a green typecheck); the component is the mean of those.
 *   - outcome: the latest outcome label.
 *   - every other source: the mean of its labels.
 *   - reward = Σ w_s · c_s / Σ w_s over the sources that HAVE a component
 *     (a missing source neither helps nor hurts), clamped to [-1, 1];
 *     null when the run carries no label at all.
 * Rounded to 4 decimals so the value is stable across platforms.
 */
export function computeReward(labels: ReadonlyArray<Pick<RewardLabel, 'source' | 'name' | 'value' | 'at'>>, weights: Readonly<Record<LabelSource, number>> = REWARD_WEIGHTS): Reward {
  const bySource = new Map<LabelSource, Array<Pick<RewardLabel, 'source' | 'name' | 'value' | 'at'>>>();
  for (const l of labels) {
    if (!Number.isFinite(l.value)) continue;
    const arr = bySource.get(l.source) ?? [];
    arr.push(l);
    bySource.set(l.source, arr);
  }
  const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const latest = <T extends { at: string }>(xs: T[]): T[] => [...xs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const components = {} as Record<LabelSource, number | null>;
  for (const source of LABEL_SOURCES) {
    const ls = bySource.get(source) ?? [];
    if (!ls.length) { components[source] = null; continue; }
    if (source === 'check') {
      const lastByName = new Map<string, number>();
      for (const l of latest(ls)) lastByName.set(l.name, l.value);
      components[source] = mean([...lastByName.values()]);
    } else if (source === 'outcome') {
      const ordered = latest(ls);
      components[source] = ordered[ordered.length - 1].value;
    } else {
      components[source] = mean(ls.map((l) => l.value));
    }
  }
  let num = 0;
  let den = 0;
  for (const source of LABEL_SOURCES) {
    const c = components[source];
    const w = weights[source] ?? 0;
    if (c === null || w <= 0) continue;
    num += w * c;
    den += w;
  }
  const round = (x: number) => Math.round(x * 10_000) / 10_000;
  const value = den > 0 ? round(Math.max(-1, Math.min(1, num / den))) : null;
  const rounded = Object.fromEntries(LABEL_SOURCES.map((s) => [s, components[s] === null ? null : round(components[s] as number)])) as Reward['components'];
  return { formula: REWARD_FORMULA_VERSION, value, components: rounded };
}
