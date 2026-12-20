/**
 * ENG-5 — the bench RUNNER: tasks × models through one adapter and one agent
 * runner, N at a time, resumable, written as it goes.
 *
 * Output directory (all private to the instance; nothing is uploaded):
 *   results.jsonl   one TaskResult per finished (task, model) attempt — the
 *                   source of truth; a later line for the same key supersedes
 *                   an earlier one (retries, `bench ingest`)
 *   summary.json    summary.ts over the latest records
 *   report.md       report.ts — the private baseline record
 *   run.json        the configuration of each invocation (appended runs)
 *   patches/, predictions-<model>.jsonl   (SWE-bench)
 *
 * RESUME: a (task, model) with a record in results.jsonl is not run again —
 * re-running the same command continues where a crashed / stopped run left
 * off. --retry-errors re-runs the attempts that ended without a verdict
 * (infra errors), never ones with a pass / fail. A task interrupted by a stop
 * (SIGINT, the cost cap) writes NO record, so the next run picks it up.
 *
 * Concurrency is a fixed worker pool (the trajectory live runner's pattern,
 * evals/trajectory/runner.testkit.ts runLiveSuite). The cost cap stops
 * STARTING tasks once reached; tasks in flight finish.
 */

import * as fs from 'fs';
import * as path from 'path';
import { JsonlAppender, readJsonlFile } from './jsonl';
import { renderReport, type ReportMeta } from './report';
import { isErrored, latestRecords, summarize, type BenchSummary } from './summary';
import { modelSlugOf, type AgentOutcome, type AgentRunner, type BenchTask, type PreparedWorkspace, type SuiteAdapter, type TaskContext, type TaskResult, type VerifyOutcome } from './types';

export interface BenchModel {
  /** As given on the command line (`glm-5.3`, `seat:coding_default`, `gw:kimi-k3`). */
  label: string;
  /** What the agent loop runs (a seat resolved to its model). */
  spec: string;
}

export interface RunBenchOptions<T extends BenchTask> {
  adapter: SuiteAdapter<T>;
  agent: AgentRunner;
  tasksSource: string;
  models: BenchModel[];
  outDir: string;
  concurrency: number;
  /** Run at most this many tasks (the first K in id order — stable, so a resumed run completes the same K). */
  limit?: number;
  /** Only these task ids. */
  taskIds?: string[];
  retryErrors?: boolean;
  /** Agent timeout for tasks that name none. */
  defaultTimeoutMs: number;
  timeoutMultiplier?: number;
  /** Extra wall time past the agent timeout before the attempt is abandoned (the loop cancels cooperatively first). */
  hardTimeoutGraceMs?: number;
  /** Stop starting tasks once the recorded spend of THIS invocation reaches it. */
  maxUsd?: number;
  runId?: string;
  revision?: string | null;
  flags?: Record<string, unknown>;
  stopRequested?: () => boolean;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface RunBenchResult {
  runId: string;
  planned: number;
  ran: number;
  skippedDone: number;
  stopped: number;
  costUsd: number;
  skippedUnsupported: Array<{ id: string; reason: string }>;
  results: TaskResult[];
  summary: BenchSummary;
  files: { results: string; summary: string; report: string; run: string };
}

export const RESULTS_FILE = 'results.jsonl';
export const SUMMARY_FILE = 'summary.json';
export const REPORT_FILE = 'report.md';
export const RUN_FILE = 'run.json';

export function benchFiles(outDir: string) {
  return {
    results: path.join(outDir, RESULTS_FILE),
    summary: path.join(outDir, SUMMARY_FILE),
    report: path.join(outDir, REPORT_FILE),
    run: path.join(outDir, RUN_FILE),
  };
}

export function readResults(outDir: string): TaskResult[] {
  return readJsonlFile<TaskResult>(benchFiles(outDir).results, { tolerateTruncatedTail: true }).map((l) => l.value);
}

function readRunLog(file: string): any[] {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** Rewrite summary.json + report.md from results.jsonl (also `bench report` / after `bench ingest`). */
export function writeSummaryAndReport(outDir: string, now: Date = new Date()): BenchSummary {
  const files = benchFiles(outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const summary = summarize(readResults(outDir), now);
  const runs = readRunLog(files.run);
  const last = runs[runs.length - 1] ?? {};
  const meta: ReportMeta = {
    runIds: runs.map((r) => String(r.runId)).filter(Boolean),
    tasksSource: last.tasksSource ?? null,
    revision: last.revision ?? null,
    adapter: last.adapter ?? {},
    flags: last.flags ?? {},
    skipped: last.skipped ?? [],
  };
  fs.writeFileSync(files.summary, `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(files.report, renderReport(summary, meta));
  return summary;
}

/** The patch itself (it lives in patches/ and the predictions file) and long values stay out of results.jsonl; short facts go in. */
function pickArtifacts(collected: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(collected)) {
    if (k === 'patch') continue;
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 300)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

class HardTimeout extends Error {}

async function withHardTimeout<R>(p: Promise<R>, ms: number): Promise<R> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HardTimeout(`agent did not stop within ${Math.round(ms / 1000)} s`)), ms); });
  try {
    return await Promise.race([p, t]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runBench<T extends BenchTask>(opts: RunBenchOptions<T>): Promise<RunBenchResult> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const runId = opts.runId ?? `${now().toISOString().replace(/[:.]/g, '-')}`;
  if (!opts.models.length) throw new Error('no models to run');
  const concurrency = Math.max(1, Math.floor(opts.concurrency || 1));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const files = benchFiles(opts.outDir);

  const loaded = await opts.adapter.loadTasks(opts.tasksSource);
  let tasks = [...loaded.tasks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (opts.taskIds?.length) {
    const want = new Set(opts.taskIds);
    const unknown = opts.taskIds.filter((id) => !tasks.some((t) => t.id === id));
    if (unknown.length) throw new Error(`unknown task id(s): ${unknown.join(', ')}`);
    tasks = tasks.filter((t) => want.has(t.id));
  }
  if (opts.limit && opts.limit > 0) tasks = tasks.slice(0, opts.limit);

  const existing = new Map<string, TaskResult>();
  for (const r of latestRecords(readResults(opts.outDir))) existing.set(`${r.taskId}\u0000${r.model}`, r);
  const jobs: Array<{ task: T; model: BenchModel }> = [];
  let skippedDone = 0;
  for (const task of tasks) {
    for (const model of opts.models) {
      const prior = existing.get(`${task.id}\u0000${model.label}`);
      if (prior && !(opts.retryErrors && isErrored(prior))) { skippedDone += 1; continue; }
      jobs.push({ task, model });
    }
  }

  const runEntry = {
    runId,
    startedAt: now().toISOString(),
    suite: opts.adapter.suite,
    tasksSource: path.resolve(opts.tasksSource),
    models: opts.models,
    concurrency,
    limit: opts.limit ?? null,
    taskIds: opts.taskIds ?? null,
    revision: opts.revision ?? null,
    adapter: opts.adapter.describe(),
    flags: opts.flags ?? {},
    skipped: loaded.skipped,
    planned: jobs.length,
    alreadyDone: skippedDone,
  };
  fs.writeFileSync(files.run, `${JSON.stringify([...readRunLog(files.run), runEntry], null, 2)}\n`);
  log(`[bench] ${opts.adapter.suite}: ${tasks.length} task(s) × ${opts.models.length} model(s) — ${jobs.length} to run, ${skippedDone} already recorded, ${loaded.skipped.length} unsupported; concurrency ${concurrency}`);

  const appender = new JsonlAppender(files.results);
  const results: TaskResult[] = [];
  let spent = 0;
  let stopped = 0;
  const capped = () => opts.maxUsd != null && opts.maxUsd > 0 && spent >= opts.maxUsd;
  const halted = () => opts.stopRequested?.() === true;

  const runOne = async (task: T, model: BenchModel): Promise<TaskResult | null> => {
    const startedAt = now();
    const t0 = Date.now();
    const modelSlug = modelSlugOf(model.label);
    const ctx: TaskContext = { model: model.label, modelSlug, runId, outDir: opts.outDir, log: (l) => log(`[bench] ${task.id} · ${model.label}: ${l}`) };
    const base = (): Omit<TaskResult, 'passed' | 'reward' | 'verifier' | 'agentClaimedSuccess' | 'claimSource' | 'finishStatus' | 'finishUnverifiedClaims' | 'steps' | 'inTokens' | 'outTokens' | 'costUsd' | 'timedOut' | 'agentMs' | 'verifyMs' | 'workdirMode' | 'error' | 'errorStage' | 'modelsUsed'> => ({
      schema: 1, suite: opts.adapter.suite, taskId: task.id, model: model.label, modelSpec: model.spec,
      wallMs: Date.now() - t0, startedAt: startedAt.toISOString(), finishedAt: now().toISOString(),
    });
    let ws: PreparedWorkspace | null = null;
    try {
      ws = await opts.adapter.prepare(task, ctx);
    } catch (err: any) {
      return {
        ...base(), modelsUsed: [], passed: null, reward: null, verifier: null, agentClaimedSuccess: null, claimSource: 'none',
        finishStatus: null, finishUnverifiedClaims: null, steps: null, inTokens: null, outTokens: null, costUsd: null,
        timedOut: false, agentMs: null, verifyMs: null, workdirMode: null,
        error: String(err?.message ?? err).slice(0, 600), errorStage: 'prepare',
      };
    }
    let outcome: AgentOutcome | null = null;
    let verify: VerifyOutcome | null = null;
    let error: string | null = null;
    let errorStage: TaskResult['errorStage'] = null;
    let agentMs: number | null = null;
    let hardTimedOut = false;
    let artifacts: Record<string, unknown> | undefined;
    try {
      const prompt = opts.adapter.buildPrompt(task, ws);
      const timeoutMs = Math.round((task.agentTimeoutMs ?? opts.defaultTimeoutMs) * (opts.timeoutMultiplier ?? 1));
      const a0 = Date.now();
      // The agent never got going (the runner refused / threw): no verdict — grading an untouched workspace would
      // book an infra problem as the model's failure. A loop that RAN and then threw, or overran its timeout, is
      // still graded (its work so far is what it delivered), with the error kept on the record.
      let agentStarted = true;
      try {
        outcome = await withHardTimeout(opts.agent.run({ task, workspace: ws, prompt, model: model.spec, timeoutMs, stopRequested: halted }), timeoutMs + (opts.hardTimeoutGraceMs ?? 5 * 60_000));
        if (outcome.error) { error = outcome.error; errorStage = 'agent'; }
      } catch (err: any) {
        error = String(err?.message ?? err).slice(0, 600);
        errorStage = 'agent';
        if (err instanceof HardTimeout) hardTimedOut = true;
        else agentStarted = false;
      }
      agentMs = Date.now() - a0;
      if (halted()) return null; // interrupted: no record — the next run picks this task up
      if (agentStarted) {
        let collected: Record<string, unknown> = {};
        let collectedOk = true;
        if (opts.adapter.collect) {
          try {
            collected = await opts.adapter.collect(task, ws, ctx);
            artifacts = pickArtifacts(collected);
          } catch (err: any) {
            collectedOk = false;
            error = String(err?.message ?? err).slice(0, 600);
            errorStage = 'collect';
          }
        }
        if (collectedOk) {
          try {
            verify = await opts.adapter.verify(task, ws, ctx, collected);
          } catch (err: any) {
            verify = null;
            error = String(err?.message ?? err).slice(0, 600);
            errorStage = 'verify';
          }
        }
      }
    } finally {
      await opts.adapter.cleanup(task, ws, ctx).catch(() => {});
    }
    const passed = verify?.status === 'passed' ? true : verify?.status === 'failed' ? false : null;
    if (verify?.status === 'error' && !error) { error = verify.detail ?? 'verifier produced no verdict'; errorStage = 'verify'; }
    return {
      ...base(),
      modelsUsed: outcome?.modelsUsed ?? [],
      passed,
      reward: verify?.reward ?? (passed === null ? null : passed ? 1 : 0),
      verifier: verify,
      agentClaimedSuccess: outcome ? outcome.claimedSuccess : null,
      claimSource: outcome?.claimSource ?? 'none',
      finishStatus: outcome?.finishStatus ?? null,
      finishUnverifiedClaims: outcome?.finishUnverifiedClaims ?? null,
      steps: outcome?.steps ?? null,
      inTokens: outcome?.inTokens ?? null,
      outTokens: outcome?.outTokens ?? null,
      costUsd: outcome?.costUsd ?? null,
      timedOut: hardTimedOut || outcome?.timedOut === true,
      agentMs,
      verifyMs: verify?.ms ?? null,
      workdirMode: ws.workdirMode,
      error,
      errorStage,
      ...(artifacts ? { artifacts } : {}),
    };
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const job = jobs[next++];
      if (halted() || capped()) { stopped += 1; continue; }
      const r = await runOne(job.task, job.model);
      if (!r) { stopped += 1; log(`[bench] ${job.task.id} · ${job.model.label}: interrupted — no record written (re-run to resume)`); continue; }
      spent += r.costUsd ?? 0;
      results.push(r);
      await appender.append(r);
      const verdict = r.passed === true ? 'PASS' : r.passed === false ? 'FAIL' : r.verifier?.status === 'pending' ? 'PENDING' : 'ERROR';
      log(`[bench] ${r.taskId} · ${r.model}: ${verdict}${r.agentClaimedSuccess === true && r.passed === false ? ' (FALSE SUCCESS — agent said done)' : ''}${r.error ? ` [${r.errorStage}: ${r.error.slice(0, 160)}]` : ''} · ${r.steps ?? '?'} steps · ${r.costUsd == null ? '$?' : `$${r.costUsd.toFixed(3)}`} · ${Math.round(r.wallMs / 1000)}s · spent $${spent.toFixed(2)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, jobs.length)) }, () => worker()));
  await appender.flush();
  if (capped()) log(`[bench] cost cap $${opts.maxUsd} reached — ${stopped} attempt(s) not started; re-run to continue`);

  const summary = writeSummaryAndReport(opts.outDir, now());
  return { runId, planned: jobs.length, ran: results.length, skippedDone, stopped, costUsd: spent, skippedUnsupported: loaded.skipped, results, summary, files };
}
