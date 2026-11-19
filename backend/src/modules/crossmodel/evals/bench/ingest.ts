/**
 * ENG-5 — `bench ingest`: read the OFFICIAL SWE-bench harness's verdicts back
 * into results.jsonl (the canonical, deferred verifier path).
 *
 * The bench writes predictions-<model>.jsonl; the owner runs
 *   python -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Verified \
 *     --predictions_path predictions-<model>.jsonl --max_workers 8 --run_id <id>
 * on any Docker host, then points ingest at either the run summary it prints
 * (`<model_name_or_path>.<run_id>.json` — resolved_ids / unresolved_ids /
 * empty_patch_ids / error_ids) or its log directory (logs/run_evaluation/<run_id>,
 * walked for <model>/<instance_id>/report.json). Every pending SWE-bench record
 * with a verdict gets a superseding line (verifier swebench-harness, canonical);
 * summary.json and report.md are rewritten.
 */

import * as fs from 'fs';
import * as path from 'path';
import { JsonlAppender } from './jsonl';
import { benchFiles, readResults, writeSummaryAndReport } from './runner';
import { findInstanceReports, harnessVerdict, modelNameOrPath } from './swe-bench';
import { isPending, latestRecords } from './summary';
import { modelSlugOf, type TaskResult } from './types';

type Verdict = 'passed' | 'failed' | 'error';
const ANY_MODEL = '*';

/** (model_name_or_path | '*') + instance id → verdict, from a harness summary file or a log directory. */
export function loadHarnessVerdicts(reportPath: string, knownModels: string[] = []): Map<string, Verdict> {
  const out = new Map<string, Verdict>();
  const key = (model: string, id: string) => `${model}\u0000${id}`;
  const abs = path.resolve(reportPath);
  if (!fs.existsSync(abs)) throw new Error(`harness report ${abs} not found`);
  if (fs.statSync(abs).isDirectory()) {
    for (const [id, file] of findInstanceReports(abs)) {
      let report: unknown;
      try { report = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      const v = harnessVerdict(report, id);
      if (v) out.set(key(path.basename(path.dirname(path.dirname(file))), id), v);
    }
    return out;
  }
  let report: any;
  try { report = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { throw new Error(`harness report ${abs} is not JSON`); }
  // A run summary is named <model_name_or_path>.<run_id>.json (a model name may itself contain dots: match known names).
  const base = path.basename(abs);
  const model = [...knownModels].sort((a, b) => b.length - a.length).find((m) => base.startsWith(`${m}.`)) ?? ANY_MODEL;
  const ids = new Set<string>();
  for (const k of ['resolved_ids', 'unresolved_ids', 'empty_patch_ids', 'error_ids']) for (const id of Array.isArray(report?.[k]) ? report[k] : []) ids.add(String(id));
  if (!ids.size && report && typeof report === 'object') for (const k of Object.keys(report)) ids.add(k);
  for (const id of ids) {
    const v = harnessVerdict(report, id);
    if (v) out.set(key(model, id), v);
  }
  return out;
}

export interface IngestResult { updated: number; stillPending: number; errors: number }

export async function ingestSweHarness(outDir: string, reportPath: string, opts: { model?: string; now?: () => Date } = {}): Promise<IngestResult> {
  const now = opts.now ?? (() => new Date());
  const pending = latestRecords(readResults(outDir)).filter((r) => r.suite === 'swe-bench-verified' && isPending(r) && (!opts.model || r.model === opts.model));
  const pendingModels = new Set(pending.map((r) => r.model));
  const verdicts = loadHarnessVerdicts(reportPath, [...pendingModels].map((m) => modelNameOrPath(modelSlugOf(m))));
  const anyModelOk = (r: TaskResult) => opts.model === r.model || pendingModels.size === 1;
  const appender = new JsonlAppender(benchFiles(outDir).results);
  let updated = 0;
  let errors = 0;
  for (const r of pending) {
    const own = verdicts.get(`${modelNameOrPath(modelSlugOf(r.model))}\u0000${r.taskId}`);
    const v = own ?? (anyModelOk(r) ? verdicts.get(`${ANY_MODEL}\u0000${r.taskId}`) : undefined);
    if (!v) continue;
    const next: TaskResult = {
      ...r,
      passed: v === 'passed' ? true : v === 'failed' ? false : null,
      reward: v === 'passed' ? 1 : v === 'failed' ? 0 : null,
      verifier: { kind: 'swebench-harness', status: v, canonical: true, detail: `ingested from ${path.basename(path.resolve(reportPath))}` },
      ...(v === 'error' ? { error: 'the official harness reported an error for this instance', errorStage: 'verify' as const } : {}),
      ingestedAt: now().toISOString(),
    };
    await appender.append(next);
    updated += 1;
    if (v === 'error') errors += 1;
  }
  await appender.flush();
  writeSummaryAndReport(outDir, now());
  return { updated, stillPending: pending.length - updated, errors };
}
