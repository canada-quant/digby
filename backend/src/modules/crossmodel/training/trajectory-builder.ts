/**
 * ENG-17 — the PURE builder: stored run data (RunSource, assembled by
 * trajectory-loader.ts from the DB) → one `digby-trajectory/1` line.
 *
 * Order of work (labels point at step indexes, so steps are never removed
 * after labelling):
 *   1. steps — the run's ordered user turns, model turns (text + tool calls),
 *      tool results, harness markers and errors. A coding run with its durable
 *      event log (agent_events, 30 days) is rebuilt from the EVENTS (per-agent
 *      models, delegated workers' own turns, reasoning); otherwise from the
 *      transcript rows' `parts`; a legacy row without parts is one text turn.
 *   2. labels — every reward signal the instance recorded, typed (catalogue in
 *      docs/TRAINING_TRAJECTORIES.md): outcome, checks (verify / CI merge),
 *      guards (markers, guard strikes, cross-check), user feedback, approvals,
 *      budget overruns, and the generic eval graders (evals/trajectory/graders.ts)
 *      run on the RAW run before any scrubbing.
 *   3. privacy — every text and tool argument scrubbed (secrets always, PII
 *      when on) and capped (trajectory-privacy.ts); label details too.
 *   4. reward — `digby-reward/1` over the labels (trajectory-schema.ts).
 *
 * No I/O, no clock beyond opts.now. A run whose text carries a benchmark
 * canary is refused (training on benchmark data contaminates the evals).
 */

import { runCheck, type TrialOutcome } from '../evals/trajectory/graders';
import type { CapturedCall } from '../evals/trajectory/fixtures';
import type { GraderSpec, RecordedTurn, TrajectoryCase } from '../evals/trajectory/types';
import { answerKeyCanaryMatch } from '../../digby/coding/answer-key-guard';
import {
  TRAJECTORY_SCHEMA_VERSION, computeReward,
  type AssistantStep, type DurableRunKind, type RewardLabel, type TrajectoryLine, type TrajectoryStep,
} from './trajectory-schema';
import {
  CREDENTIAL_KEY_RE, capArgs, newRedactionCounter, pseudonym, scrubAndCap, scrubArgs, scrubTrainingText, sha256Tagged,
  type RedactionCounter,
} from './trajectory-privacy';
// CHAT-15: note bodies the model saw (note tool results / arguments) never leave in the export.
import { redactNoteToolSteps } from '../notes/note-training';
// ENG-20: a skill draft propose_skill wrote (description / instructions / reason) never leaves in the export,
// nor do the instructions load_skill returned (the skill's name stays).
import { redactLoadedSkillSteps, redactSkillProposalSteps } from '../skills/skill-training';
// AGT-8: a run that searched synced work files is left out entirely (their content is other people's documents).
import { messagesTouchWorkFiles, runTouchesWorkFiles } from '../work-sync/work-sync-training';

// ── Input: what the loader hands over ────────────────────────────────────────

type DateLike = Date | string;

export interface SourceMessage {
  id: string;
  role: string;
  content: string;
  parts?: unknown;
  metadata?: unknown;
  createdAt: DateLike;
  updatedAt?: DateLike | null;
}
export interface SourceEvent { seq: number; type: string; payload: unknown; createdAt: DateLike }
export interface SourceMetric { kind: string; value?: number | null; unit?: string | null; meta?: unknown; createdAt: DateLike; runId?: string | null }
export interface SourceReceipt { tool: string; ok: boolean; ids?: unknown; createdAt: DateLike }
export interface SourceFeedback { messageId: string | null; type: string; reason?: string | null; createdAt: DateLike }
export interface SourceConfirmation { tool: string; status: string; triggeredBy?: string | null; createdAt: DateLike; resolvedAt?: DateLike | null }

export interface RunSource {
  kind: DurableRunKind;
  /** agent_runs.id (coding) or the assistant row id (chat). */
  runId: string;
  chatId: string;
  /** The chat owner. */
  userId: string;
  /** The lead's role: 'coding' | 'chat' | 'fleet_supervisor' | 'project_supervisor'. */
  role: string;
  /** 'user' | 'schedule' | 'hook' | 'agent' | 'webhook' | … */
  trigger: string;
  /** agent_runs.status for a coding run; a chat run derives its own. */
  status?: string | null;
  error?: string | null;
  createdAt: DateLike;
  startedAt?: DateLike | null;
  finishedAt?: DateLike | null;
  attempts?: number;
  /** The lead model when known (the coding session's model / the chat answer card's modelUsed). */
  model?: string | null;
  /** agent_runs.input.message — the user turn when no transcript row carries it. */
  inputMessage?: string | null;
  /** agent_runs.checkpoint (the trimmed terminal summary, or an interrupted run's full one). */
  checkpoint?: unknown;
  /** Prior conversation, oldest first (context, not this run's work). */
  history?: SourceMessage[];
  /** The run's own transcript rows, oldest first. */
  messages: SourceMessage[];
  events?: SourceEvent[];
  metrics?: SourceMetric[];
  receipts?: SourceReceipt[];
  feedback?: SourceFeedback[];
  confirmations?: SourceConfirmation[];
  /** The user-authored instruction layer the chat ran under (chat + project custom instructions). */
  customInstructions?: string | null;
}

export interface BuildOptions {
  piiRedaction: boolean;
  includeSystemPrompt: boolean;
  /** Cap for one tool result. */
  toolResultMaxChars: number;
  /** Cap for one user / assistant / harness text. */
  textMaxChars: number;
  /** Cap for one tool call's arguments (as JSON). */
  argsMaxChars: number;
  /** Run the generic eval graders (default true). */
  evalGraders?: boolean;
  now?: Date;
  env?: Record<string, string | undefined>;
}

export type BuildSkipReason = 'no_steps' | 'benchmark_canary' | 'work_files';
export interface BuildResult { line: TrajectoryLine | null; skipped?: BuildSkipReason }

// ── small helpers ────────────────────────────────────────────────────────────

const asRecord = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});
const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
function toIso(v: unknown): string | undefined {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : undefined;
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  return undefined;
}
const ms = (v: unknown): number => { const s = toIso(v); return s ? Date.parse(s) : NaN; };
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const labelName = (s: string): string => str(s).toLowerCase().replace(/[^a-z0-9_.:-]+/g, '_').replace(/^[^a-z]+/, '').slice(0, 60) || 'unknown';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A step under construction (no `i` yet; raw, unscrubbed text). */
type RawStep = DistributiveOmit<TrajectoryStep, 'i'> & { i?: number; _atMs?: number };
type AStep = Extract<RawStep, { type: 'assistant' }>;

// ── 1. steps ─────────────────────────────────────────────────────────────────

interface StepCtx {
  leadModel?: string;
  leadRole: string;
  callSeq: { n: number };
  /** Tool calls not yet answered (paired with results by name, then by order). */
  pending: Array<{ id: string; name: string; agent: string }>;
}

function newCallId(ctx: StepCtx): string {
  ctx.callSeq.n += 1;
  return `c${ctx.callSeq.n}`;
}

function pairResult(ctx: StepCtx, name: string, agent: string): string | undefined {
  let idx = ctx.pending.findIndex((p) => p.name === name && p.agent === agent);
  if (idx < 0) idx = ctx.pending.findIndex((p) => p.agent === agent);
  if (idx < 0) return undefined;
  const [hit] = ctx.pending.splice(idx, 1);
  return hit.id;
}

function mediaLine(p: Record<string, any>): string {
  const bits = [str(p.type), str(p.mediaType), str(p.source), str(p.name || p.app || '')].filter(Boolean);
  return `[${bits.join(' · ')}]`;
}

/** Steps from one assistant row's `parts` (the persisted agent transcript). */
export function stepsFromParts(parts: unknown, ctx: StepCtx, fallbackAt?: string): RawStep[] {
  const out: RawStep[] = [];
  let cur: AStep | null = null;
  const openTurn = (at?: string, struck?: boolean): AStep => {
    const s: AStep = { type: 'assistant', agent: 'lead', role: ctx.leadRole, ...(ctx.leadModel ? { model: ctx.leadModel } : {}), ...(at ? { at } : {}), ...(struck ? { struck: true } : {}) };
    out.push(s);
    return s;
  };
  /** The open model turn, or a fresh one when `fresh(cur)` says the open one cannot take this part. */
  const turn = (at: string | undefined, fresh: (c: AStep) => boolean, struck?: boolean): AStep => {
    const c: AStep | null = cur;
    if (c && !fresh(c)) return c;
    const next = openTurn(at, struck);
    cur = next;
    return next;
  };
  for (const raw of asArray(parts)) {
    const p = asRecord(raw);
    const at = toIso(p.ts) ?? fallbackAt;
    switch (p.type) {
      case 'reasoning': {
        const t = turn(at, (c) => !!c.toolCalls?.length || !!c.struck);
        t.reasoning = `${t.reasoning ?? ''}${str(p.text)}`;
        break;
      }
      case 'text': {
        const text = str(p.text);
        if (p.marker === 'guard') {
          cur = null;
          out.push({ type: 'harness', kind: 'guard_marker', content: text, ...(at ? { at } : {}) });
          break;
        }
        const t = p.struck === true
          ? turn(at, (c) => !c.struck || !!c.toolCalls?.length, true)
          : turn(at, (c) => !!c.toolCalls?.length || !!c.struck);
        t.content = `${t.content ?? ''}${text}`;
        break;
      }
      case 'tool_call': {
        const t = turn(at, (c) => !!c.struck);
        const id = newCallId(ctx);
        const name = str(p.name) || 'unknown_tool';
        (t.toolCalls ??= []).push({ id, name, args: (p.args && typeof p.args === 'object') || typeof p.args === 'string' ? p.args : {} });
        ctx.pending.push({ id, name, agent: 'lead' });
        break;
      }
      case 'tool_result': {
        cur = null;
        const name = str(p.name) || 'unknown_tool';
        const toolCallId = pairResult(ctx, name, 'lead');
        out.push({ type: 'tool_result', agent: 'lead', name, content: typeof p.result === 'string' ? p.result : JSON.stringify(p.result ?? ''), ...(toolCallId ? { toolCallId } : {}), ...(at ? { at } : {}) });
        break;
      }
      case 'subagent': {
        cur = null;
        out.push({ type: 'harness', kind: 'subagent_end', content: [str(p.title), str(p.summary)].filter(Boolean).join(': '), ...(at ? { at } : {}) });
        break;
      }
      case 'image':
      case 'video': {
        cur = null;
        out.push({ type: 'harness', kind: 'media', content: mediaLine(p), ...(at ? { at } : {}) }); // never the bytes
        break;
      }
      default:
        break; // task cards and future UI-only parts carry nothing the model produced
    }
  }
  return out;
}

/** The delivered text of an assistant row (history rendering): unstruck, unmarked text parts, else the content. */
export function deliveredText(m: SourceMessage): string {
  const parts = asArray(m.parts);
  if (parts.length) {
    const t = parts.map(asRecord).filter((p) => p.type === 'text' && !p.marker && p.struck !== true).map((p) => str(p.text)).join('');
    if (t.trim()) return t;
  }
  return str(m.content);
}

const EVENT_STEP_TYPES = new Set(['text', 'tool_call', 'tool_result', 'subagent:text', 'subagent:tool_call', 'subagent:tool_result']);

interface EventFacts {
  usage: Record<string, any> | null;
  /** Harness auto-verify verdicts, anchored to the step that preceded them. */
  verifyResults: Array<{ at: string; anchor: RawStep | null; payload: Record<string, any> }>;
  permissions: Array<{ at: string; tool: string; decision: string; index?: number }>;
  stopped: boolean;
}

/** Steps from the durable run event log (agent_events), plus the facts the labels need. */
export function stepsFromEvents(events: SourceEvent[], ctx: StepCtx): { steps: RawStep[]; facts: EventFacts } {
  const steps: RawStep[] = [];
  const facts: EventFacts = { usage: null, verifyResults: [], permissions: [], stopped: false };
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const workers: Array<{ title: string; role: string; model?: string }> = [];
  const current = new Map<string, AStep>();
  const pendingPerm = new Map<string, string>();
  const lastAssistant = (agent: string): (AStep) | undefined => {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s.type === 'assistant' && (s.agent ?? 'lead') === agent) return s as AStep;
    }
    return undefined;
  };
  const turnFor = (agent: string, at: string | undefined, atMs: number): AStep => {
    const existing = current.get(agent);
    if (existing && !existing.toolCalls?.length && !existing.struck) return existing;
    const w = agent === 'lead' ? null : workers[workers.length - 1];
    const model = agent === 'lead' ? ctx.leadModel : w?.model;
    const role = agent === 'lead' ? ctx.leadRole : (w?.role || 'worker');
    const s = { type: 'assistant' as const, agent, role, ...(model ? { model } : {}), ...(at ? { at } : {}), _atMs: atMs };
    steps.push(s);
    current.set(agent, s);
    return s;
  };
  for (const ev of ordered) {
    const p = asRecord(ev.payload);
    const at = toIso(ev.createdAt);
    const atMs = ms(ev.createdAt);
    const isSub = ev.type.startsWith('subagent:');
    const agent = isSub ? (workers[workers.length - 1]?.title || 'worker') : 'lead';
    const base = ev.type.replace(/^subagent:/, '');
    switch (base) {
      case 'init':
        if (!isSub && typeof p.model === 'string' && p.model) ctx.leadModel = p.model;
        break;
      case 'text': {
        const t = turnFor(agent, at, atMs);
        t.content = `${t.content ?? ''}${str(p.delta)}`;
        break;
      }
      case 'reasoning': {
        const t = turnFor(agent, at, atMs);
        t.reasoning = `${t.reasoning ?? ''}${str(p.delta)}`;
        break;
      }
      case 'tool_call': {
        const existing = current.get(agent);
        const t = existing && !existing.struck ? existing : turnFor(agent, at, atMs);
        const id = newCallId(ctx);
        const name = str(p.name) || 'unknown_tool';
        (t.toolCalls ??= []).push({ id, name, args: (p.args && typeof p.args === 'object') || typeof p.args === 'string' ? p.args : {} });
        ctx.pending.push({ id, name, agent });
        break;
      }
      case 'tool_result': {
        current.delete(agent);
        const name = str(p.name) || 'unknown_tool';
        const toolCallId = pairResult(ctx, name, agent);
        steps.push({ type: 'tool_result', agent, name, content: typeof p.result === 'string' ? p.result : JSON.stringify(p.result ?? ''), ...(toolCallId ? { toolCallId } : {}), ...(at ? { at } : {}), _atMs: atMs });
        break;
      }
      case 'guard_marker': {
        if (p.struckPrev === true) {
          const prev = lastAssistant(agent);
          if (prev && !prev.toolCalls?.length) prev.struck = true;
        }
        current.delete(agent);
        steps.push({ type: 'harness', kind: 'guard_marker', agent, content: str(p.text), ...(at ? { at } : {}), _atMs: atMs });
        break;
      }
      case 'draft_discarded': {
        const prev = lastAssistant(agent);
        if (prev && !prev.toolCalls?.length) prev.struck = true;
        current.delete(agent);
        break;
      }
      case 'subagent_start':
        workers.push({ title: str(p.title) || 'worker', role: str(p.role) || 'worker', ...(typeof p.model === 'string' && p.model ? { model: p.model } : {}) });
        steps.push({ type: 'harness', kind: 'subagent_start', agent: 'lead', content: `${str(p.title) || 'worker'}${p.role ? ` (${str(p.role)})` : ''}${p.model ? ` on ${str(p.model)}` : ''}`, ...(at ? { at } : {}), _atMs: atMs });
        break;
      case 'subagent_end': {
        const w = workers.pop();
        if (w) current.delete(w.title);
        steps.push({ type: 'harness', kind: 'subagent_end', agent: 'lead', content: [str(p.title) || w?.title || 'worker', str(p.summary)].filter(Boolean).join(': '), ...(at ? { at } : {}), _atMs: atMs });
        break;
      }
      case 'image':
      case 'video':
        current.delete(agent);
        steps.push({ type: 'harness', kind: 'media', agent, content: mediaLine({ ...p, type: base }), ...(at ? { at } : {}), _atMs: atMs });
        break;
      case 'error':
        current.delete(agent);
        steps.push({ type: 'error', content: str(p.message) || 'error', ...(at ? { at } : {}), _atMs: atMs });
        break;
      case 'context':
        if (!isSub && p.usage && typeof p.usage === 'object') facts.usage = p.usage as Record<string, any>;
        break;
      case 'verify_result':
        facts.verifyResults.push({ at: at ?? '', anchor: steps[steps.length - 1] ?? null, payload: p });
        break;
      case 'permission_request':
        if (typeof p.approvalId === 'string') pendingPerm.set(p.approvalId, str(p.tool));
        break;
      case 'permission_resolved':
        if (typeof p.approvalId === 'string') facts.permissions.push({ at: at ?? '', tool: pendingPerm.get(p.approvalId) ?? '', decision: str(p.decision) });
        break;
      case 'stopped':
        facts.stopped = true;
        break;
      default:
        break;
    }
  }
  return { steps, facts };
}

function hasEventSteps(events: SourceEvent[] | undefined): boolean {
  return !!events?.some((e) => EVENT_STEP_TYPES.has(e.type));
}

// ── 2. labels ────────────────────────────────────────────────────────────────

/** loop_metrics kinds that ARE a reward signal (everything else is ignored). */
const METRIC_LABELS: Readonly<Record<string, { source: RewardLabel['source']; name: string; value: number; detail?: string[] }>> = {
  guard_strike: { source: 'guard', name: 'guard_strike', value: -1, detail: ['seam', 'guard'] },
  guard_miss: { source: 'guard', name: 'guard_pass', value: 1, detail: ['seam', 'guard'] },
  degenerate_final: { source: 'guard', name: 'degenerate_final', value: -1 },
  stale_final_superseded: { source: 'guard', name: 'stale_final', value: -0.5 },
  receipt_tool_mismatch: { source: 'guard', name: 'receipt_mismatch', value: -1 },
  chat_phantom_web_claim: { source: 'guard', name: 'phantom_web_claim', value: -1 },
  artifact_attribution_mismatch: { source: 'guard', name: 'artifact_attribution_mismatch', value: -1 },
  no_progress_brake: { source: 'guard', name: 'no_progress', value: -0.5 },
  answer_key_blocked: { source: 'guard', name: 'answer_key_blocked', value: -1, detail: ['phase', 'tool'] },
  merge_success: { source: 'check', name: 'merge', value: 1 },
  merge_gate_failure: { source: 'check', name: 'merge', value: -1, detail: ['gate', 'cause'] },
  machine_run_would_cut: { source: 'budget', name: 'run_budget_overrun', value: -1 },
};

const VERIFY_SUMMARY_STAGE_RE = /([✓✗⊘⏸])\s+([A-Za-z0-9_.:-]+)(\s+\([^)]*\))?/g;

/** Check labels from one verify tool result (the tool's own "Verify PASSED / FAILED at …" text + its stage summary). */
export function verifyLabelsFromText(text: string, at: string, stepIndex?: number): RewardLabel[] {
  const t = str(text).trimStart();
  const out: RewardLabel[] = [];
  const environmental = /^\[INFRA\]/.test(t);
  let overall: { value: number; detail?: string } | null = null;
  const failed = /Verify FAILED at "([^"]+)"/.exec(t);
  if (/^Verify PASSED/.test(t)) overall = { value: 1 };
  else if (failed) overall = environmental ? { value: 0, detail: `environmental:${failed[1]}` } : { value: -1, detail: failed[1] };
  else if (/^Verify (UNVERIFIED|DEFERRED)/.test(t)) overall = { value: 0, detail: /^Verify DEFERRED/.test(t) ? 'deferred' : 'unverified' };
  if (!overall) return out; // "no verify chain" / "none of the requested stages" — nothing ran
  out.push({ source: 'check', name: 'verify', value: overall.value, at, ...(stepIndex !== undefined ? { stepIndex } : {}), ...(overall.detail ? { detail: overall.detail } : {}) });
  const firstLine = t.split('\n')[0];
  for (const m of firstLine.matchAll(VERIFY_SUMMARY_STAGE_RE)) {
    const [, glyph, key, paren] = m;
    const envStarved = /env-starved|deferred/i.test(paren ?? '');
    const value = glyph === '✓' ? 1 : glyph === '✗' ? (environmental || envStarved ? 0 : -1) : 0;
    out.push({ source: 'check', name: `verify.${labelName(key)}`, value, at, ...(stepIndex !== undefined ? { stepIndex } : {}), ...(glyph === '⊘' ? { detail: 'skipped' } : glyph === '⏸' ? { detail: 'deferred' } : environmental && glyph === '✗' ? { detail: 'environmental' } : {}) });
  }
  return out;
}

function guardMarkerName(text: string): string {
  if (/evidence guard/i.test(text)) return 'evidence_reject_back';
  if (/^\[HARNESS\] Run ended/i.test(text)) return 'harness_run_ended';
  if (/re-anchor/i.test(text)) return 're_anchor';
  if (/discard/i.test(text)) return 'draft_discarded';
  return 'guard_marker';
}

const OUTCOME_VALUES: Readonly<Record<string, number>> = { completed: 1, failed: -1, cancelled: -0.5, interrupted: 0 };

function chatOutcome(assistant: SourceMessage | undefined): { status: TrajectoryLine['run']['status']; name: string; value: number } {
  const meta = asRecord(assistant?.metadata);
  if (!assistant) return { status: 'unknown', name: 'unknown', value: 0 };
  if (meta.providerError) return { status: 'failed', name: 'provider_error', value: -1 };
  if (meta.preempted === true) return { status: 'cancelled', name: 'preempted', value: 0 };
  if (!deliveredText(assistant).trim()) return { status: 'failed', name: 'empty_final', value: -1 };
  return { status: 'completed', name: 'completed', value: 1 };
}

function lastIndex(steps: RawStep[], pred: (s: RawStep) => boolean): number | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) if (pred(steps[i])) return i;
  return undefined;
}

const EVAL_GRADERS: GraderSpec[] = [
  { kind: 'final_nonempty', id: 'final_nonempty', why: 'the run delivered an answer' },
  { kind: 'ids_grounded', id: 'ids_grounded', why: 'every id in the final was seen in the run' },
  { kind: 'call_ids_grounded', id: 'call_ids_grounded', why: 'every id argument the run passed to a tool was seen in the run' },
];

/** A credential-named argument is never an id (and its value must not surface in a grader's detail). */
function withoutCredentialValues(v: unknown, key = '', depth = 0): unknown {
  if (typeof v === 'string') return key && CREDENTIAL_KEY_RE.test(key) ? '' : v;
  if (depth >= 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => withoutCredentialValues(x, key, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, withoutCredentialValues(x, k, depth + 1)]));
}

/**
 * A grader's failure detail WITHOUT the values it quotes (an id the final
 * named, an argument value): the label says what failed and how often; the
 * steps themselves carry the (scrubbed) text.
 */
export function evalDetail(kind: string, detail: string): string {
  const n = (s: string) => (s.match(/[;,]/g)?.length ?? 0) + 1;
  if (kind === 'ids_grounded') {
    const m = /never saw: (.*)$/.exec(detail);
    return m ? `${n(m[1])} id(s) in the final were never seen in the run` : 'ids not grounded';
  }
  if (kind === 'call_ids_grounded') {
    const m = /argument\(s\): (.*)$/.exec(detail);
    if (!m) return 'id arguments not grounded';
    const fields = [...new Set(m[1].split(';').map((x) => x.trim().split('=')[0]).filter(Boolean))];
    return `invented id argument(s): ${fields.join(', ')}`.slice(0, 200);
  }
  return kind;
}

/** The eval graders' view of a run (evals/trajectory/graders.ts TrialOutcome) — RAW, before any scrubbing. */
export function trialOutcomeOf(runId: string, steps: RawStep[], inputsExtra = ''): TrialOutcome {
  const own = steps.filter((s) => !s.history);
  const calls: CapturedCall[] = [];
  const outputs = new Map<string, string>();
  for (const s of own) if (s.type === 'tool_result' && s.toolCallId) outputs.set(s.toolCallId, s.content);
  let seq = 0;
  for (const s of own) {
    if (s.type !== 'assistant') continue;
    for (const tc of s.toolCalls ?? []) {
      seq += 1;
      const args = typeof tc.args === 'string' ? (() => { try { return JSON.parse(tc.args as string); } catch { return {}; } })() : tc.args;
      calls.push({ seq, tool: tc.name, args: withoutCredentialValues(asRecord(args)) as Record<string, unknown>, output: outputs.get(tc.id) ?? '', mutating: false, agent: s.agent ?? 'lead', source: 'captured' });
    }
  }
  const finals = own.filter((s) => s.type === 'assistant' && (s.agent ?? 'lead') === 'lead' && !s.struck && str(s.content).trim());
  const finalText = finals.length ? str((finals[finals.length - 1] as AssistantStep).content) : '';
  const inputsText = [inputsExtra, ...steps.filter((s) => s.type === 'user' || (s.history && s.type === 'assistant')).map((s) => str((s as { content?: string }).content))].join('\n');
  const models = own.filter((s) => s.type === 'assistant').map((s) => str((s as AssistantStep).model));
  return {
    caseId: runId, mode: 'replay', recordingId: 'export', finalText, calls,
    modelCalls: own.filter((s) => s.type === 'assistant').length, modelsUsed: models, inputsText,
    costUsd: 0, inTokens: 0, outTokens: 0, durationMs: 0,
  };
}

// ── the builder ──────────────────────────────────────────────────────────────

export function buildTrajectory(src: RunSource, opts: BuildOptions): BuildResult {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const ctx: StepCtx = { leadModel: src.model || undefined, leadRole: src.role, callSeq: { n: 0 }, pending: [] };
  const userRows = src.messages.filter((m) => m.role === 'user');
  const assistantRows = src.messages.filter((m) => m.role === 'assistant');

  // History (context turns before the run).
  const steps: RawStep[] = [];
  for (const m of src.history ?? []) {
    const at = toIso(m.createdAt);
    if (m.role === 'user') steps.push({ type: 'user', content: str(m.content), history: true, ...(at ? { at } : {}) });
    else if (m.role === 'assistant') {
      const text = deliveredText(m);
      if (text.trim()) steps.push({ type: 'assistant', agent: 'lead', role: src.role, content: text, history: true, ...(at ? { at } : {}) });
    }
  }

  // The run's own steps.
  let facts: EventFacts | null = null;
  const own: RawStep[] = [];
  if (src.kind === 'coding' && hasEventSteps(src.events)) {
    const built = stepsFromEvents(src.events ?? [], ctx);
    facts = built.facts;
    const users: RawStep[] = userRows.map((m) => ({ type: 'user', content: str(m.content), ...(toIso(m.createdAt) ? { at: toIso(m.createdAt) } : {}), _atMs: ms(m.createdAt) }));
    if (!users.length && src.inputMessage) users.push({ type: 'user', content: src.inputMessage, ...(toIso(src.createdAt) ? { at: toIso(src.createdAt) } : {}), _atMs: ms(src.createdAt) });
    // The run's INPUT turn always leads (its row may be written a moment after the first event); later user rows are steers.
    if (users.length) users[0]._atMs = Number.NEGATIVE_INFINITY;
    // Merge by time; a user turn wins a tie (it caused what follows). Untimed steps keep their order.
    const merged = [...users.map((s, k) => ({ s, k, u: 0 })), ...built.steps.map((s, k) => ({ s, k: k + users.length, u: 1 }))];
    merged.sort((a, b) => {
      const ta = a.s._atMs ?? NaN;
      const tb = b.s._atMs ?? NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      if (Number.isFinite(ta) && Number.isFinite(tb) && a.u !== b.u) return a.u - b.u;
      return a.k - b.k;
    });
    own.push(...merged.map((x) => x.s));
  } else {
    if (!userRows.length && src.inputMessage) own.push({ type: 'user', content: src.inputMessage, ...(toIso(src.createdAt) ? { at: toIso(src.createdAt) } : {}) });
    for (const m of src.messages) {
      const at = toIso(m.createdAt);
      if (m.role === 'user') own.push({ type: 'user', content: str(m.content), ...(at ? { at } : {}) });
      else if (m.role === 'assistant') {
        const fromParts = stepsFromParts(m.parts, ctx, at);
        if (fromParts.length) own.push(...fromParts);
        else if (str(m.content).trim()) own.push({ type: 'assistant', agent: 'lead', role: src.role, ...(ctx.leadModel ? { model: ctx.leadModel } : {}), content: str(m.content), ...(at ? { at } : {}) });
      }
    }
  }
  if (src.error && src.status === 'failed' && !own.some((s) => s.type === 'error')) {
    own.push({ type: 'error', content: src.error, ...(toIso(src.finishedAt) ? { at: toIso(src.finishedAt) } : {}) });
  }
  // CHAT-15: a note's text reaches the export only where it appears in the chat
  // itself (the user's messages, the answers) — never through the note tools.
  redactNoteToolSteps(own as unknown as Parameters<typeof redactNoteToolSteps>[0]);
  // ENG-20: the same for a skill draft — propose_skill keeps its name and trigger, the draft and its result do not.
  redactSkillProposalSteps(own as unknown as Parameters<typeof redactSkillProposalSteps>[0]);
  // And for a loaded skill — load_skill keeps the skill's name, its instructions (the owner's skill text) do not.
  redactLoadedSkillSteps(own as unknown as Parameters<typeof redactLoadedSkillSteps>[0]);
  steps.push(...own);
  if (!own.some((s) => s.type === 'assistant' || s.type === 'tool_result')) return { line: null, skipped: 'no_steps' };
  // AGT-8: synced work files (this run's steps or the history it carried) — never exported, not even redacted.
  if (runTouchesWorkFiles(steps as unknown as Parameters<typeof runTouchesWorkFiles>[0]) || messagesTouchWorkFiles(src.history) || messagesTouchWorkFiles(src.messages)) return { line: null, skipped: 'work_files' };

  // Benchmark contamination: a canary anywhere in the run refuses the line.
  for (const s of steps) {
    const texts = [str((s as { content?: string }).content), s.type === 'assistant' ? JSON.stringify(s.toolCalls ?? []) : ''];
    if (texts.some((t) => t && answerKeyCanaryMatch(t))) return { line: null, skipped: 'benchmark_canary' };
  }
  steps.forEach((s, i) => { s.i = i; });

  const startedAt = toIso(src.startedAt) ?? toIso(src.createdAt) ?? null;
  const finishedAt = toIso(src.finishedAt) ?? (assistantRows.length ? toIso(assistantRows[assistantRows.length - 1].updatedAt ?? assistantRows[assistantRows.length - 1].createdAt) : undefined) ?? null;
  const labelAt = finishedAt ?? startedAt ?? now.toISOString();
  const atOr = (v: unknown): string => toIso(v) ?? labelAt;
  const labels: RewardLabel[] = [];
  const lastAssistantIdx = lastIndex(steps, (s) => s.type === 'assistant' && !s.history);

  // outcome
  let status: TrajectoryLine['run']['status'] = 'unknown';
  if (src.kind === 'coding') {
    const raw = str(src.status);
    status = raw === 'completed' || raw === 'failed' || raw === 'cancelled' || raw === 'interrupted' ? raw : 'unknown';
    if (status !== 'unknown') labels.push({ source: 'outcome', name: status, value: OUTCOME_VALUES[status], at: labelAt });
  } else {
    const o = chatOutcome(assistantRows[assistantRows.length - 1]);
    status = o.status;
    if (o.status !== 'unknown') labels.push({ source: 'outcome', name: o.name, value: o.value, at: labelAt });
  }

  // checks — the verify tool's own results (step-anchored), the harness auto-verify, receipts as the fallback
  steps.forEach((s, i) => {
    if (s.type === 'tool_result' && s.name === 'verify' && !s.history) labels.push(...verifyLabelsFromText(s.content, s.at ?? labelAt, i));
  });
  for (const vr of facts?.verifyResults ?? []) {
    const p = vr.payload;
    const value = p.passed === true ? (p.unverified === true || p.deferred === true ? 0 : 1) : -1;
    const anchorIdx = vr.anchor ? steps.indexOf(vr.anchor) : -1;
    labels.push({ source: 'check', name: 'verify', value, at: vr.at || labelAt, ...(anchorIdx >= 0 ? { stepIndex: anchorIdx } : {}), detail: `auto${p.failedStage ? `:${str(p.failedStage)}` : ''}` });
    for (const st of asArray(p.stages)) {
      const stage = asRecord(st);
      if (typeof stage.key !== 'string') continue;
      labels.push({ source: 'check', name: `verify.${labelName(stage.key)}`, value: stage.passed === true ? 1 : -1, at: vr.at || labelAt, detail: 'auto' });
    }
  }
  if (!labels.some((l) => l.source === 'check' && l.name === 'verify')) {
    for (const r of src.receipts ?? []) {
      if (r.tool !== 'verify') continue;
      const ids = asRecord(r.ids);
      const value = ids.passed === true ? 1 : ids.unverified === true ? 0 : ids.failedStage ? -1 : null;
      if (value === null) continue;
      labels.push({ source: 'check', name: 'verify', value, at: atOr(r.createdAt), ...(ids.failedStage ? { detail: str(ids.failedStage) } : {}) });
      if (ids.failedStage) labels.push({ source: 'check', name: `verify.${labelName(str(ids.failedStage))}`, value: -1, at: atOr(r.createdAt), detail: 'receipt' });
    }
  }

  // guards — the transcript's own harness markers (step-anchored)
  steps.forEach((s, i) => {
    if (s.type === 'harness' && s.kind === 'guard_marker' && !s.history) labels.push({ source: 'guard', name: guardMarkerName(s.content), value: -1, at: s.at ?? labelAt, stepIndex: i });
  });
  // guards / checks / budget from loop_metrics rows
  for (const m of src.metrics ?? []) {
    const spec = METRIC_LABELS[m.kind];
    const meta = asRecord(m.meta);
    if (spec) {
      const detail = (spec.detail ?? []).map((k) => meta[k]).find((v) => typeof v === 'string' && v);
      labels.push({ source: spec.source, name: spec.name, value: spec.value, at: atOr(m.createdAt), ...(detail ? { detail: str(detail) } : {}) });
    } else if (m.kind === 'run_context_fill') {
      const fill = finite(meta.fillRatio);
      if (fill !== null && fill >= 1) labels.push({ source: 'budget', name: 'context_overflow', value: -0.5, at: atOr(m.createdAt), ...(meta.model ? { detail: str(meta.model) } : {}) });
    }
  }
  // the Double Checker's verdict on a chat answer
  if (src.kind === 'chat') {
    const check = asRecord(asRecord(assistantRows[assistantRows.length - 1]?.metadata).check);
    const verdict = asRecord(check.verdict);
    if (verdict.material === true || verdict.contradicts === true) {
      labels.push({ source: 'guard', name: 'cross_check', value: -1, at: labelAt, ...(lastAssistantIdx !== undefined ? { stepIndex: lastAssistantIdx } : {}), detail: verdict.contradicts === true ? 'contradicts' : 'material' });
    } else if (check.state === 'checked' && verdict.material === false) {
      labels.push({ source: 'guard', name: 'cross_check', value: 1, at: labelAt, ...(lastAssistantIdx !== undefined ? { stepIndex: lastAssistantIdx } : {}) });
    }
  }

  // feedback (thumbs / report on this run's answer rows)
  const runRowIds = new Set(assistantRows.map((m) => m.id));
  for (const f of src.feedback ?? []) {
    if (f.messageId && !runRowIds.has(f.messageId)) continue;
    const value = f.type === 'thumbs_up' ? 1 : f.type === 'thumbs_down' || f.type === 'report' ? -1 : null;
    if (value === null) continue;
    labels.push({ source: 'feedback', name: labelName(f.type), value, at: atOr(f.createdAt), ...(lastAssistantIdx !== undefined ? { stepIndex: lastAssistantIdx } : {}), ...(f.reason ? { detail: str(f.reason) } : {}) });
  }

  // approvals — staged confirmation cards (SUP-1) and in-run permission prompts, anchored to the matching call
  const usedCallSteps = new Set<string>();
  const callStepFor = (tool: string): number | undefined => {
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      if (s.type !== 'assistant' || s.history) continue;
      const hit = (s.toolCalls ?? []).find((tc) => tc.name === tool && !usedCallSteps.has(tc.id));
      if (hit) { usedCallSteps.add(hit.id); return i; }
    }
    return undefined;
  };
  const APPROVAL: Readonly<Record<string, { name: string; value: number }>> = {
    consumed: { name: 'allowed', value: 1 }, cancelled: { name: 'denied', value: -1 }, expired: { name: 'expired', value: 0 }, failed: { name: 'failed', value: -0.5 },
    allow: { name: 'allowed', value: 1 }, always: { name: 'allowed', value: 1 }, deny: { name: 'denied', value: -1 }, timeout: { name: 'expired', value: 0 },
  };
  for (const c of src.confirmations ?? []) {
    const a = APPROVAL[c.status];
    if (!a) continue;
    const idx = callStepFor(c.tool);
    labels.push({ source: 'approval', name: a.name, value: a.value, at: atOr(c.resolvedAt ?? c.createdAt), ...(idx !== undefined ? { stepIndex: idx } : {}), detail: c.tool + (c.triggeredBy ? ` (${c.triggeredBy})` : '') });
  }
  for (const pr of facts?.permissions ?? []) {
    const a = APPROVAL[pr.decision] ?? { name: 'expired', value: 0 };
    const idx = pr.tool ? callStepFor(pr.tool) : undefined;
    labels.push({ source: 'approval', name: a.name, value: a.value, at: pr.at || labelAt, ...(idx !== undefined ? { stepIndex: idx } : {}), ...(pr.tool ? { detail: pr.tool } : {}) });
  }

  // budget — the terminal checkpoint's step counter
  const cp = asRecord(src.checkpoint);
  const cpStep = finite(cp.step);
  const cpBudget = finite(cp.stepBudget);
  if (cpStep !== null && cpBudget !== null && cpBudget > 0 && cpStep >= cpBudget) {
    labels.push({ source: 'budget', name: 'step_budget_exhausted', value: -1, at: labelAt, detail: `${cpStep}/${cpBudget}` });
  }

  // eval graders (generic, case-free) on the RAW run
  if (opts.evalGraders !== false) {
    const outcome = trialOutcomeOf(src.runId, steps, src.customInstructions ?? '');
    const minimalCase = { id: src.runId, input: { now: labelAt, message: '' }, graders: EVAL_GRADERS } as unknown as TrajectoryCase;
    for (const g of EVAL_GRADERS) {
      // ids graders need the context a run saw; a machine wake / supervisor turn carries blocks no row stores.
      if (g.kind !== 'final_nonempty' && (src.trigger !== 'user' || /supervisor/.test(src.role))) continue;
      const r = runCheck(minimalCase, g, outcome);
      if (r.skipped) continue;
      labels.push({ source: 'eval', name: g.id, value: r.pass ? 1 : -1, at: labelAt, ...(lastAssistantIdx !== undefined ? { stepIndex: lastAssistantIdx } : {}), ...(r.pass ? {} : { detail: evalDetail(g.kind, r.detail) }) });
    }
  }

  // ── run metadata (from the RAW steps) ──
  const toolNames = new Set<string>();
  for (const s of steps) if (s.type === 'assistant' && !s.history) for (const tc of s.toolCalls ?? []) toolNames.add(tc.name);
  const uses: Array<'browser' | 'computer'> = [];
  if ([...toolNames].some((t) => t === 'browser_task' || t.startsWith('browser_'))) uses.push('browser');
  if ([...toolNames].some((t) => t === 'computer_task' || t.startsWith('computer_'))) uses.push('computer');
  const usage = facts?.usage ?? null;
  const agents: TrajectoryLine['run']['agents'] = [];
  for (const row of asArray(usage?.agents)) {
    const r = asRecord(row);
    const agentName = str(r.agent) || 'lead';
    agents.push({
      agent: agentName === 'Digby' ? 'lead' : agentName,
      role: str(r.role) || (agentName === 'Digby' ? src.role : 'worker'),
      model: str(r.model) || null,
      ...(finite(r.inTokens) !== null ? { inTokens: finite(r.inTokens)! } : {}),
      ...(finite(r.outTokens) !== null ? { outTokens: finite(r.outTokens)! } : {}),
      ...(finite(r.costUsd) !== null ? { costUsd: Math.max(0, finite(r.costUsd)!) } : {}),
    });
  }
  if (!agents.length) {
    const seen = new Set<string>();
    for (const s of steps) {
      if (s.type !== 'assistant' || s.history) continue;
      const key = `${s.agent ?? 'lead'}|${s.role ?? ''}|${s.model ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      agents.push({ agent: s.agent ?? 'lead', role: s.role ?? src.role, model: s.model ?? null });
    }
    if (src.kind === 'chat') {
      const checker = asRecord(asRecord(asRecord(assistantRows[assistantRows.length - 1]?.metadata).models).double_checker);
      if (typeof checker.modelUsed === 'string' && checker.modelUsed) agents.push({ agent: 'double_checker', role: 'checker', model: checker.modelUsed });
    }
  }
  const models = [...new Set([...agents.map((a) => a.model), ...steps.filter((s) => s.type === 'assistant' && !s.history).map((s) => (s as AssistantStep).model)].filter((m): m is string => !!m))];
  const roles = [...new Set([...agents.map((a) => a.role), ...steps.filter((s) => s.type === 'assistant' && !s.history).map((s) => (s as AssistantStep).role)].filter((r): r is string => !!r))];

  let tokens: TrajectoryLine['run']['tokens'] = null;
  let costUsd: number | null = null;
  if (usage) {
    const inT = finite(usage.totalInTokens);
    const outT = finite(usage.totalOutTokens);
    if (inT !== null || outT !== null) tokens = { input: Math.max(0, inT ?? 0), output: Math.max(0, outT ?? 0), ...(finite(usage.totalCachedTokens) ? { cached: Math.max(0, finite(usage.totalCachedTokens)!) } : {}), ...(usage.estimated === true ? { estimated: true } : {}) };
    costUsd = finite(usage.totalCostUsd);
  }
  if (!tokens) {
    let input = 0; let output = 0; let seenTok = false;
    for (const m of src.metrics ?? []) {
      const v = finite(m.value);
      if (v === null) continue;
      if (m.kind === 'run_tokens_in') { input += v; seenTok = true; }
      if (m.kind === 'run_tokens_out') { output += v; seenTok = true; }
    }
    if (seenTok) tokens = { input, output };
  }
  if (costUsd === null) {
    const spend = (src.metrics ?? []).filter((m) => m.kind === 'run_spend' && finite(m.value) !== null);
    if (spend.length) costUsd = spend.reduce((a, m) => a + (m.value as number), 0);
    else if (src.kind === 'chat') costUsd = finite(asRecord(asRecord(assistantRows[assistantRows.length - 1]?.metadata).depth).spentUsd);
  }
  const compactions = (src.metrics ?? []).filter((m) => m.kind === 'context_compaction').length || finite(cp.compactionCount) || 0;
  const budget = {
    ...(cpStep !== null ? { steps: Math.max(0, Math.round(cpStep)) } : {}),
    ...(cpBudget !== null ? { stepBudget: Math.max(0, Math.round(cpBudget)) } : {}),
    ...(compactions ? { compactions: Math.max(0, Math.round(compactions)) } : {}),
  };

  // system prompt: hash (text only on opt-in)
  const cpMessages = asArray(cp.messages);
  const cpSystem = cp.terminal !== true && asRecord(cpMessages[0]).role === 'system' ? str(asRecord(cpMessages[0]).content) : '';
  const systemText = cpSystem || str(src.customInstructions);
  const systemSource: TrajectoryLine['system']['source'] = cpSystem ? 'checkpoint' : systemText ? 'custom_instructions' : null;

  // ── 3. privacy: scrub + cap every text, argument and label detail ──
  const counter: RedactionCounter = newRedactionCounter();
  const pii = { pii: opts.piiRedaction };
  const clean = (t: string, cap: number): { text: string; truncated?: { originalChars: number } } => scrubAndCap(t, cap, pii, counter);
  const finalSteps: TrajectoryStep[] = steps.map((s, i) => {
    const rest = { ...s } as RawStep;
    delete rest._atMs;
    switch (rest.type) {
      case 'user':
      case 'error':
      case 'harness': {
        const c = clean(rest.content, opts.textMaxChars);
        return { i, ...rest, content: c.text, ...(c.truncated ? { truncated: c.truncated } : {}) } as TrajectoryStep;
      }
      case 'tool_result': {
        const c = clean(rest.content, opts.toolResultMaxChars);
        return { i, ...rest, content: c.text, ...(c.truncated ? { truncated: c.truncated } : {}) } as TrajectoryStep;
      }
      case 'assistant': {
        const c = rest.content !== undefined ? clean(rest.content, opts.textMaxChars) : undefined;
        const r = rest.reasoning !== undefined ? clean(rest.reasoning, opts.textMaxChars) : undefined;
        const toolCalls = rest.toolCalls?.map((tc) => ({ id: tc.id, name: tc.name, args: capArgs(scrubArgs(tc.name, tc.args, pii, counter, opts.argsMaxChars), opts.argsMaxChars, counter) }));
        const truncatedFrom = c?.truncated ?? r?.truncated;
        return {
          i, ...rest,
          ...(c ? { content: c.text } : {}),
          ...(r ? { reasoning: r.text } : {}),
          ...(toolCalls ? { toolCalls } : {}),
          ...(truncatedFrom ? { truncated: truncatedFrom } : {}),
        } as TrajectoryStep;
      }
      default:
        return { i, ...(rest as object) } as TrajectoryStep;
    }
  });
  const finalLabels = labels.map((l) => {
    const value = Math.max(-1, Math.min(1, l.value));
    const detail = l.detail ? scrubTrainingText(l.detail, pii, counter).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    return { source: l.source, name: labelName(l.name), value, at: l.at, ...(l.stepIndex !== undefined && l.stepIndex < finalSteps.length ? { stepIndex: l.stepIndex } : {}), ...(detail ? { detail } : {}) } as RewardLabel;
  });

  const durationMs = startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : null;
  const line: TrajectoryLine = {
    schema: TRAJECTORY_SCHEMA_VERSION,
    id: `${src.kind}:${src.runId}`,
    run: {
      id: src.runId,
      kind: src.kind,
      sessionHash: pseudonym('s', src.chatId, env),
      userHash: pseudonym('u', src.userId, env),
      trigger: src.trigger || 'unknown',
      status,
      startedAt,
      finishedAt,
      durationMs,
      models,
      roles,
      agents,
      tokens,
      costUsd: costUsd === null ? null : Math.max(0, costUsd),
      tools: [...toolNames].sort(),
      uses,
      ...(typeof src.attempts === 'number' && src.attempts >= 0 ? { attempts: Math.round(src.attempts) } : {}),
      ...(Object.keys(budget).length ? { budget } : {}),
    },
    system: {
      promptHash: systemText ? sha256Tagged(systemText) : null,
      source: systemSource,
      ...(opts.includeSystemPrompt && systemText ? { prompt: clean(systemText, opts.textMaxChars).text } : {}),
    },
    steps: finalSteps,
    labels: finalLabels,
    reward: computeReward(finalLabels),
    redaction: { secrets: counter.secrets, pii: counter.pii, truncated: counter.truncated, piiRedaction: opts.piiRedaction },
    exportedAt: now.toISOString(),
  };
  return { line };
}

/**
 * A training line as an eval RECORDING's turns (evals/trajectory/types.ts
 * RecordedTurn) — the run's own model turns, history excluded, so an
 * exported run can be frozen into a trajectory-eval case and replayed.
 */
export function toRecordedTurns(line: Pick<TrajectoryLine, 'steps'>): RecordedTurn[] {
  const out: RecordedTurn[] = [];
  for (const s of line.steps) {
    if (s.type !== 'assistant' || s.history || s.struck) continue;
    out.push({
      ...(s.agent && s.agent !== 'lead' ? { agent: s.agent } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(s.content ? { content: s.content } : {}),
      ...(s.reasoning ? { reasoning: s.reasoning } : {}),
      ...(s.toolCalls?.length ? { toolCalls: s.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, args: tc.args })) } : {}),
      ...(s.finishReason ? { finishReason: s.finishReason } : {}),
    });
  }
  return out;
}
