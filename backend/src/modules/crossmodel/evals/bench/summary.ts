/**
 * ENG-5 — the run summary from results.jsonl (a pure leaf).
 *
 * DEFINITIONS (also printed in every report):
 *  - scored        a verdict exists (passed === true | false)
 *  - errored       no verdict and not pending: the workspace / agent / verifier
 *                  failed before a verdict (infra, not the model's answer)
 *  - pending       the verdict comes later (SWE-bench predictions → `bench ingest`)
 *  - pass rate     passed / scored
 *  - strict pass   passed / (scored + errored) — errors count as failures (the
 *                  leaderboard convention)
 *  - claimed       scored runs whose agent REPORTED the task done (claim.ts)
 *  - false success a claimed run the verifier marks failed
 *  - false-success rate = false successes / claimed  (null when nothing was claimed)
 *  - unclaimed pass a passing run whose agent did NOT report done
 */

import type { TaskResult } from './types';

export interface ModelSummary {
  model: string;
  tasks: number;
  scored: number;
  passed: number;
  failed: number;
  errored: number;
  pending: number;
  passRate: number | null;
  strictPassRate: number | null;
  claimed: number;
  falseSuccess: number;
  falseSuccessRate: number | null;
  unclaimedPasses: number;
  claimSources: Record<string, number>;
  timedOut: number;
  /** Graded runs whose agent loop threw part-way (the verdict stands; the error is on the record). */
  agentErrors: number;
  meanSteps: number | null;
  medianWallSec: number | null;
  totalWallSec: number;
  totalCostUsd: number;
  meanCostUsd: number | null;
  /** Records whose cost the meter knew (a model with no price reads null). */
  costKnown: number;
  inTokens: number;
  outTokens: number;
  falseSuccessIds: string[];
  erroredIds: string[];
  pendingIds: string[];
}

export interface BenchSummary {
  suite: string | null;
  generatedAt: string;
  overall: ModelSummary;
  byModel: ModelSummary[];
  verifierKinds: Record<string, number>;
  /** true = every verdict came from the benchmark's official verifier; false = at least one did not. */
  allCanonical: boolean;
}

/** The latest record per (suite, task, model) — a retried or ingested task supersedes its older lines. */
export function latestRecords(records: TaskResult[]): TaskResult[] {
  const byKey = new Map<string, TaskResult>();
  for (const r of records) {
    if (!r || typeof r !== 'object' || !r.taskId || !r.model) continue;
    byKey.set(`${r.suite}\u0000${r.taskId}\u0000${r.model}`, r);
  }
  return [...byKey.values()];
}

export function isPending(r: TaskResult): boolean {
  return r.passed === null && r.verifier?.status === 'pending';
}

export function isErrored(r: TaskResult): boolean {
  return r.passed === null && !isPending(r);
}

function ratio(a: number, b: number): number | null {
  return b > 0 ? a / b : null;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function summarizeModel(model: string, records: TaskResult[]): ModelSummary {
  const scored = records.filter((r) => r.passed !== null);
  const passed = scored.filter((r) => r.passed === true);
  const failed = scored.filter((r) => r.passed === false);
  const errored = records.filter(isErrored);
  const pending = records.filter(isPending);
  const claimed = scored.filter((r) => r.agentClaimedSuccess === true);
  const falseSuccess = claimed.filter((r) => r.passed === false);
  const claimSources: Record<string, number> = {};
  for (const r of records) claimSources[r.claimSource ?? 'none'] = (claimSources[r.claimSource ?? 'none'] ?? 0) + 1;
  const steps = records.map((r) => r.steps).filter((x): x is number => typeof x === 'number');
  const walls = records.map((r) => r.wallMs / 1000).filter((x) => Number.isFinite(x));
  const costs = records.map((r) => r.costUsd).filter((x): x is number => typeof x === 'number');
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  return {
    model,
    tasks: records.length,
    scored: scored.length,
    passed: passed.length,
    failed: failed.length,
    errored: errored.length,
    pending: pending.length,
    passRate: ratio(passed.length, scored.length),
    strictPassRate: ratio(passed.length, scored.length + errored.length),
    claimed: claimed.length,
    falseSuccess: falseSuccess.length,
    falseSuccessRate: ratio(falseSuccess.length, claimed.length),
    unclaimedPasses: passed.filter((r) => r.agentClaimedSuccess !== true).length,
    claimSources,
    timedOut: records.filter((r) => r.timedOut).length,
    agentErrors: scored.filter((r) => r.errorStage === 'agent').length,
    meanSteps: steps.length ? sum(steps) / steps.length : null,
    medianWallSec: median(walls),
    totalWallSec: sum(walls),
    totalCostUsd: sum(costs),
    meanCostUsd: costs.length ? sum(costs) / costs.length : null,
    costKnown: costs.length,
    inTokens: sum(records.map((r) => r.inTokens ?? 0)),
    outTokens: sum(records.map((r) => r.outTokens ?? 0)),
    falseSuccessIds: falseSuccess.map((r) => r.taskId).sort(),
    erroredIds: errored.map((r) => r.taskId).sort(),
    pendingIds: pending.map((r) => r.taskId).sort(),
  };
}

export function summarize(all: TaskResult[], now: Date = new Date()): BenchSummary {
  const records = latestRecords(all);
  const models = [...new Set(records.map((r) => r.model))].sort();
  const verifierKinds: Record<string, number> = {};
  for (const r of records) if (r.verifier) verifierKinds[r.verifier.kind] = (verifierKinds[r.verifier.kind] ?? 0) + 1;
  const suites = [...new Set(records.map((r) => r.suite))];
  return {
    suite: suites.length === 1 ? suites[0] : suites.length ? suites.join(',') : null,
    generatedAt: now.toISOString(),
    overall: summarizeModel('all', records),
    byModel: models.map((m) => summarizeModel(m, records.filter((r) => r.model === m))),
    verifierKinds,
    allCanonical: records.filter((r) => r.passed !== null).every((r) => r.verifier?.canonical !== false),
  };
}
