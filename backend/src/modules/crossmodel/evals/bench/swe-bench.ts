/**
 * ENG-5 — the SWE-bench Verified adapter.
 *
 * INSTANCES: a local JSONL file, one SWE-bench instance per line — the shape
 * of princeton-nlp/SWE-bench_Verified exported with `datasets` (`to_json`):
 * instance_id, repo ("owner/name"), base_commit, problem_statement,
 * FAIL_TO_PASS / PASS_TO_PASS (JSON-encoded string lists, or real lists),
 * test_patch, version, environment_setup_commit, hints_text, patch (gold).
 * The agent sees the problem statement ONLY — never hints_text, test_patch or
 * the gold patch.
 *
 * WORKSPACE (--swe-env):
 *  - image (default, canonical environment): the instance's official SWE-bench
 *    evaluation image (`<namespace>/sweb.eval.x86_64.<id with __ → _1776_>`),
 *    whose /testbed is the repo at base_commit with its conda env "testbed"
 *    installed; /testbed is linked to the worktree (sandbox.ts).
 *  - clone (non-canonical environment): the repo is cloned at base_commit into
 *    the worktree and the agent works in a generic image; it must install the
 *    project's dependencies itself.
 *
 * RESULT: the diff of the working tree against base_commit (untracked files
 * included, the harness's own .digby/ excluded) → patches/<model>/<id>.diff and
 * one line of predictions-<model>.jsonl ({instance_id, model_name_or_path,
 * model_patch} — the official harness's input format).
 *
 * VERIFIER (--swe-verifier):
 *  - predictions (default): canonical, deferred. The official harness runs the
 *    predictions file on any Docker host; `npm run bench -- ingest` reads its
 *    report back. An empty patch is failed at once (the harness counts it
 *    unresolved).
 *  - harness: canonical, inline — runs the harness command template
 *    (python -m swebench.harness.run_evaluation …) per instance and reads its
 *    report.json. Needs python + swebench + Docker where the bench runs.
 *  - local: NON-CANONICAL fallback — in the agent's container, reset the files
 *    test_patch touches, apply test_patch, run FAIL_TO_PASS then PASS_TO_PASS
 *    with --swe-local-test-cmd (default pytest; django / sympy need their own
 *    runner). Labelled non-canonical everywhere it is reported.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseJsonl } from './jsonl';
import { ensureImage, parseSetupMode, shq, teardownWorkspace, workspaceSetupScript, type CommandRunner, type Sandbox } from './sandbox';
import { BenchLoadError, slugify, type BenchTask, type LoadedTasks, type PreparedWorkspace, type SuiteAdapter, type TaskContext, type VerifyOutcome } from './types';

export interface SweBenchTask extends BenchTask {
  suite: 'swe-bench-verified';
  repo: string;
  baseCommit: string;
  problemStatement: string;
  failToPass: string[];
  passToPass: string[];
  /** Used by the NON-CANONICAL local verifier only; never shown to the agent. */
  testPatch: string | null;
  version: string | null;
}

export type SweEnvMode = 'image' | 'clone';
export type SweVerifierMode = 'predictions' | 'harness' | 'local';

export const DEFAULT_SWE_HARNESS_CMD = 'python -m swebench.harness.run_evaluation --dataset_name {dataset} --predictions_path {predictions} --instance_ids {instance_id} --max_workers 1 --run_id {run_id}';
export const DEFAULT_SWE_LOCAL_TEST_CMD = 'python -m pytest -rA {tests}';
export const DEFAULT_SWE_DATASET = 'princeton-nlp/SWE-bench_Verified';
export const DEFAULT_SWE_IMAGE_NAMESPACE = 'swebench';
export const DEFAULT_SWE_CLONE_IMAGE = 'python:3.11';
const TESTBED = '/testbed';
const CONDA_PROFILE_LINE = '[ -f /opt/miniconda3/etc/profile.d/conda.sh ] && . /opt/miniconda3/etc/profile.d/conda.sh && conda activate testbed >/dev/null 2>&1 || true';
const GIT = "git -c safe.directory='*'";

export interface SweBenchOptions {
  sandbox: Sandbox;
  /** Runs host-side commands (git clone for --swe-env clone; the harness command). */
  hostRun: CommandRunner;
  env: SweEnvMode;
  verifier: SweVerifierMode;
  imageNamespace?: string;
  cloneImage?: string;
  cloneUrl?: (repo: string) => string;
  harnessCmd?: string;
  harnessTimeoutMs?: number;
  dataset?: string;
  localTestCmd?: string;
  keepWorkspaces?: boolean;
  newSessionId?: () => string;
}

/** The official per-instance evaluation image name (SWE-bench ≥ 3: `__` → `_1776_`, lower-cased). */
export function sweInstanceImage(instanceId: string, namespace = DEFAULT_SWE_IMAGE_NAMESPACE): string {
  return `${namespace}/sweb.eval.x86_64.${instanceId.replace(/__/g, '_1776_').toLowerCase()}:latest`;
}

function stringList(v: unknown): string[] | null {
  if (Array.isArray(v)) return v.every((x) => typeof x === 'string') ? (v as string[]) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return [];
    try { const p = JSON.parse(s); return Array.isArray(p) && p.every((x) => typeof x === 'string') ? p : null; } catch { return null; }
  }
  if (v == null) return [];
  return null;
}

/** Parse + validate a SWE-bench instances JSONL (text). */
export function parseSweInstances(text: string, source = 'instances'): SweBenchTask[] {
  const problems: string[] = [];
  const tasks: SweBenchTask[] = [];
  const seen = new Set<string>();
  let lines;
  try { lines = parseJsonl<Record<string, unknown>>(text, { source }); } catch (err: any) { throw new BenchLoadError(String(err?.message ?? err)); }
  for (const { line, value: o } of lines) {
    const where = `line ${line}`;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { problems.push(`${where}: not a JSON object`); continue; }
    const id = typeof o.instance_id === 'string' ? o.instance_id.trim() : '';
    const tag = id ? `${where} (${id})` : where;
    const errs: string[] = [];
    if (!id) errs.push('instance_id missing');
    else if (seen.has(id)) errs.push('duplicate instance_id');
    const repo = typeof o.repo === 'string' ? o.repo.trim() : '';
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) errs.push('repo must be "owner/name"');
    const base = typeof o.base_commit === 'string' ? o.base_commit.trim() : '';
    if (!/^[0-9a-f]{7,40}$/i.test(base)) errs.push('base_commit must be a commit sha');
    const problem = typeof o.problem_statement === 'string' ? o.problem_statement.trim() : '';
    if (!problem) errs.push('problem_statement missing');
    const f2p = stringList(o.FAIL_TO_PASS);
    const p2p = stringList(o.PASS_TO_PASS);
    if (!f2p) errs.push('FAIL_TO_PASS must be a list of test ids (or its JSON encoding)');
    else if (!f2p.length) errs.push('FAIL_TO_PASS is empty');
    if (!p2p) errs.push('PASS_TO_PASS must be a list of test ids (or its JSON encoding)');
    if (errs.length) { problems.push(`${tag}: ${errs.join('; ')}`); continue; }
    seen.add(id);
    tasks.push({
      id,
      suite: 'swe-bench-verified',
      repo,
      baseCommit: base,
      problemStatement: problem,
      failToPass: f2p!,
      passToPass: p2p!,
      testPatch: typeof o.test_patch === 'string' && o.test_patch.trim() ? o.test_patch : null,
      version: typeof o.version === 'string' ? o.version : (typeof o.version === 'number' ? String(o.version) : null),
    });
  }
  if (problems.length) throw new BenchLoadError(`${problems.length} malformed SWE-bench instance(s) in ${source}`, problems);
  if (!tasks.length) throw new BenchLoadError(`no SWE-bench instances in ${source}`);
  return tasks;
}

/** Files a unified diff touches (its `diff --git a/X b/X` headers). */
export function diffFiles(patch: string): string[] {
  const out = new Set<string>();
  for (const m of String(patch ?? '').matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) out.add(m[2]);
  return [...out];
}

/** Fill a command template's {placeholders} with shell-quoted values. Unknown placeholders are an error. */
export function fillTemplate(tpl: string, values: Record<string, string>): string {
  return tpl.replace(/\{([a-z_]+)\}/g, (_m, k: string) => {
    if (!(k in values)) throw new Error(`unknown placeholder {${k}} in command template`);
    return values[k];
  });
}

/**
 * The verdict for one instance from the official harness's output: a run
 * summary (`<model>.<run_id>.json` with resolved_ids / unresolved_ids /
 * empty_patch_ids / error_ids) or a per-instance report.json
 * (`{ "<id>": { "resolved": bool, … } }`). Returns null when the instance is
 * not in it.
 */
export function harnessVerdict(report: unknown, instanceId: string): 'passed' | 'failed' | 'error' | null {
  if (!report || typeof report !== 'object') return null;
  const r = report as Record<string, unknown>;
  const has = (k: string) => Array.isArray(r[k]) && (r[k] as unknown[]).includes(instanceId);
  if (has('resolved_ids')) return 'passed';
  if (has('unresolved_ids') || has('empty_patch_ids')) return 'failed';
  if (has('error_ids')) return 'error';
  const inst = r[instanceId];
  if (inst && typeof inst === 'object' && typeof (inst as any).resolved === 'boolean') return (inst as any).resolved ? 'passed' : 'failed';
  return null;
}

/** Every `<instanceId>/report.json` under a harness log directory (logs/run_evaluation/<run_id>/…). */
export function findInstanceReports(root: string, maxDepth = 6): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === 'report.json') out.set(path.basename(dir), p);
    }
  };
  walk(root, 0);
  return out;
}

export function modelNameOrPath(modelSlug: string): string {
  return `digby-${modelSlug}`;
}

/**
 * Write one prediction into a predictions JSONL, replacing an earlier line for
 * the same instance (a retried task must not leave two). Synchronous on
 * purpose: concurrent tasks in this process cannot interleave the rewrite.
 */
export function upsertPrediction(file: string, p: { instance_id: string; model_name_or_path: string; model_patch: string }): void {
  const kept: string[] = [];
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { if (JSON.parse(line)?.instance_id === p.instance_id) continue; } catch { /* keep an unreadable line as is */ }
      kept.push(line);
    }
  }
  kept.push(JSON.stringify(p));
  fs.writeFileSync(file, `${kept.join('\n')}\n`);
}

export class SweBenchAdapter implements SuiteAdapter<SweBenchTask> {
  readonly suite = 'swe-bench-verified' as const;

  constructor(private readonly o: SweBenchOptions) {}

  async loadTasks(source: string): Promise<LoadedTasks<SweBenchTask>> {
    const file = path.resolve(source);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new BenchLoadError(`SWE-bench instances file ${file} not found (expected a .jsonl file)`);
    return { tasks: parseSweInstances(fs.readFileSync(file, 'utf8'), path.basename(file)), skipped: [] };
  }

  private repoDir(ws: PreparedWorkspace): string {
    return ws.workdirMode === 'link' ? ws.worktree : ws.taskWorkdir;
  }

  async prepare(task: SweBenchTask, ctx: TaskContext): Promise<PreparedWorkspace> {
    const sb = this.o.sandbox;
    const image = this.o.env === 'image'
      ? sweInstanceImage(task.id, this.o.imageNamespace)
      : (this.o.cloneImage || DEFAULT_SWE_CLONE_IMAGE);
    await ensureImage(sb, image, 30 * 60_000, ctx.log);
    const sessionId = (this.o.newSessionId ?? (() => crypto.randomUUID()))();
    const { worktree, mount } = await sb.createWorktree(sessionId);
    const container = sb.containerNameFor(sessionId);
    let started = false;
    try {
      if (this.o.env === 'clone') {
        const url = (this.o.cloneUrl ?? ((r: string) => `https://github.com/${r}.git`))(task.repo);
        const clone = await this.o.hostRun('git', ['clone', '--quiet', url, worktree], { timeoutMs: 30 * 60_000 });
        if (clone.code !== 0) throw new Error(`git clone ${task.repo} failed: ${clone.stderr.trim().slice(-300)}`);
        const co = await this.o.hostRun('git', ['-C', worktree, 'checkout', '--quiet', '--detach', task.baseCommit], { timeoutMs: 5 * 60_000 });
        if (co.code !== 0) throw new Error(`git checkout ${task.baseCommit} failed: ${co.stderr.trim().slice(-300)}`);
      }
      await sb.startContainer({
        name: container, image, worktree, mount, cpus: 2, memoryMb: 4096, network: 'bridge',
        labels: { 'digby.bench.suite': 'swe-bench-verified', 'digby.bench.task': slugify(task.id), 'digby.bench.run': slugify(ctx.runId) },
      });
      started = true;
      const notes: string[] = [];
      let mode: 'link' | 'shell';
      let taskWorkdir: string;
      if (this.o.env === 'image') {
        const setup = await sb.exec(container, workspaceSetupScript({
          worktree, workdir: TESTBED, owner: sb.hostOwner(), profileLines: [CONDA_PROFILE_LINE],
        }), { user: '0', timeoutMs: 15 * 60_000 });
        const m = parseSetupMode(setup.stdout);
        if (setup.code !== 0 || !m) throw new Error(`workspace setup failed in the instance container (exit ${setup.code}): ${(setup.stderr || setup.stdout).trim().slice(-300)}`);
        mode = m;
        taskWorkdir = TESTBED;
        if (mode === 'shell') notes.push(`${TESTBED} is a mount point or a symlink — left in place; the repository is at ${TESTBED}`);
      } else {
        const setup = await sb.exec(container, `mkdir -p /logs/agent /logs/verifier; chown -R ${shq(sb.hostOwner())} ${shq(worktree)} 2>/dev/null; echo 'umask 0000' > /etc/profile.d/zz-digby-bench.sh; true`, { user: '0', timeoutMs: 10 * 60_000 });
        if (setup.code !== 0) throw new Error(`workspace setup failed in the clone container (exit ${setup.code})`);
        mode = 'link';
        taskWorkdir = worktree;
        notes.push('non-canonical environment: the repository was cloned into a generic image; its dependencies are not installed');
      }
      const ws: PreparedWorkspace = { sessionId, worktree, container, image, taskWorkdir, workdirMode: mode, notes };
      const head = await sb.exec(container, `${GIT} -C ${shq(this.repoDir(ws))} rev-parse HEAD`, { user: '0', timeoutMs: 60_000 });
      const sha = head.stdout.trim();
      if (head.code !== 0 || !sha) throw new Error(`the repository in the container is not a git checkout: ${head.stderr.trim().slice(-200)}`);
      if (!sha.startsWith(task.baseCommit) && !task.baseCommit.startsWith(sha)) {
        const co = await sb.exec(container, `${GIT} -C ${shq(this.repoDir(ws))} checkout --quiet --detach ${shq(task.baseCommit)}`, { user: '0', timeoutMs: 5 * 60_000 });
        if (co.code !== 0) throw new Error(`the repository is at ${sha.slice(0, 12)}, not base_commit ${task.baseCommit.slice(0, 12)}, and checking it out failed`);
        notes.push(`checked out base_commit (the image was at ${sha.slice(0, 12)})`);
      }
      return ws;
    } catch (err) {
      if (started) await teardownWorkspace(sb, container, worktree, !!this.o.keepWorkspaces);
      else if (!this.o.keepWorkspaces) await sb.removeWorktree(worktree).catch(() => {});
      throw err;
    }
  }

  buildPrompt(task: SweBenchTask, ws: PreparedWorkspace): string {
    const repoAt = ws.workdirMode === 'link'
      ? `The repository ${task.repo} is checked out in your worktree at base commit ${task.baseCommit.slice(0, 12)}.`
      : `The repository ${task.repo} is checked out at ${ws.taskWorkdir} inside your container (base commit ${task.baseCommit.slice(0, 12)}); your file tools only reach a scratch worktree, so change it with run_command using absolute paths.`;
    return [
      'You are being evaluated on a SWE-bench Verified instance. Resolve the issue below autonomously: nobody will answer questions or approve anything during this run.',
      '',
      repoAt,
      this.o.env === 'image'
        ? '- The project\'s Python environment is already installed (conda env "testbed", active in your shell).'
        : '- The project\'s dependencies are NOT installed; install what you need to run its tests.',
      '- Fix the issue in the repository\'s source code. Your result is the diff of the working tree against the base commit: do not create branches, push, or open pull requests.',
      '',
      'Issue:',
      task.problemStatement,
    ].join('\n');
  }

  async collect(task: SweBenchTask, ws: PreparedWorkspace, ctx: TaskContext): Promise<Record<string, unknown>> {
    const repo = shq(this.repoDir(ws));
    const cmd = `cd ${repo} && ${GIT} add -A -N -- . ':(exclude).digby' >/dev/null 2>&1; ${GIT} diff --binary --no-color --no-ext-diff ${shq(task.baseCommit)} -- . ':(exclude).digby'`;
    const r = await this.o.sandbox.exec(ws.container, cmd, { user: '0', timeoutMs: 5 * 60_000 });
    if (r.code !== 0) throw new Error(`collecting the diff failed (exit ${r.code}): ${r.stderr.trim().slice(-300)}`);
    const patch = r.stdout;
    const patchDir = path.join(ctx.outDir, 'patches', ctx.modelSlug);
    fs.mkdirSync(patchDir, { recursive: true });
    const patchFile = path.join(patchDir, `${slugify(task.id, 120)}.diff`);
    fs.writeFileSync(patchFile, patch);
    const predictions = path.join(ctx.outDir, `predictions-${ctx.modelSlug}.jsonl`);
    upsertPrediction(predictions, { instance_id: task.id, model_name_or_path: modelNameOrPath(ctx.modelSlug), model_patch: patch });
    return { patch, patchBytes: Buffer.byteLength(patch), patchFile: path.relative(ctx.outDir, patchFile), predictions: path.relative(ctx.outDir, predictions) };
  }

  async verify(task: SweBenchTask, ws: PreparedWorkspace, ctx: TaskContext, collected: Record<string, unknown>): Promise<VerifyOutcome> {
    const started = Date.now();
    const patch = String(collected.patch ?? '');
    const canonical = this.o.verifier !== 'local';
    const kind = this.o.verifier === 'local' ? 'swebench-local-noncanonical' : this.o.verifier === 'harness' ? 'swebench-harness' : 'swebench-predictions';
    const out = (o: Omit<VerifyOutcome, 'kind' | 'canonical' | 'ms'>): VerifyOutcome => ({ kind, canonical, ms: Date.now() - started, ...o });
    if (!patch.trim()) return out({ status: 'failed', detail: 'empty patch (the harness counts it unresolved)' });
    if (this.o.verifier === 'predictions') {
      return out({ status: 'pending', detail: `run the official harness on ${String(collected.predictions)}, then \`npm run bench -- ingest\`` });
    }
    if (this.o.verifier === 'harness') return this.verifyHarness(task, ctx, collected, out);
    return this.verifyLocal(task, ws, ctx, out);
  }

  private async verifyHarness(task: SweBenchTask, ctx: TaskContext, collected: Record<string, unknown>, out: (o: Omit<VerifyOutcome, 'kind' | 'canonical' | 'ms'>) => VerifyOutcome): Promise<VerifyOutcome> {
    const harnessDir = path.join(ctx.outDir, 'harness');
    fs.mkdirSync(harnessDir, { recursive: true });
    const one = path.join(harnessDir, `${slugify(task.id, 120)}.${ctx.modelSlug}.jsonl`);
    fs.writeFileSync(one, `${JSON.stringify({ instance_id: task.id, model_name_or_path: modelNameOrPath(ctx.modelSlug), model_patch: String(collected.patch ?? '') })}\n`);
    const runId = `digby-${slugify(ctx.runId)}-${ctx.modelSlug}`;
    const cmd = fillTemplate(this.o.harnessCmd || DEFAULT_SWE_HARNESS_CMD, {
      dataset: shq(this.o.dataset || DEFAULT_SWE_DATASET),
      predictions: shq(one),
      instance_id: shq(task.id),
      run_id: shq(runId),
      model: shq(modelNameOrPath(ctx.modelSlug)),
    });
    const r = await this.o.hostRun('bash', ['-lc', cmd], { cwd: harnessDir, timeoutMs: this.o.harnessTimeoutMs ?? 60 * 60_000 });
    const reports = findInstanceReports(path.join(harnessDir, 'logs', 'run_evaluation', runId));
    const reportFile = reports.get(task.id);
    if (!reportFile) {
      return out({ status: 'error', detail: `the harness wrote no report for ${task.id} (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-300)}` });
    }
    let report: unknown;
    try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch { return out({ status: 'error', detail: `unreadable harness report ${reportFile}` }); }
    const v = harnessVerdict(report, task.id);
    if (!v || v === 'error') return out({ status: 'error', detail: `harness report has no verdict for ${task.id}` });
    return out({ status: v, detail: `official harness (${path.relative(ctx.outDir, reportFile)})` });
  }

  private async verifyLocal(task: SweBenchTask, ws: PreparedWorkspace, ctx: TaskContext, out: (o: Omit<VerifyOutcome, 'kind' | 'canonical' | 'ms'>) => VerifyOutcome): Promise<VerifyOutcome> {
    const sb = this.o.sandbox;
    if (!task.testPatch) return out({ status: 'error', detail: 'the instance carries no test_patch — the local verifier cannot run' });
    const tmpDir = path.join(ctx.outDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const hostPatch = path.join(tmpDir, `${slugify(task.id, 120)}.${ctx.modelSlug}.test.patch`);
    fs.writeFileSync(hostPatch, task.testPatch);
    try {
      await sb.copyIn(ws.container, hostPatch, '/tmp/digby-test.patch');
    } finally {
      fs.rmSync(hostPatch, { force: true });
    }
    const repo = shq(this.repoDir(ws));
    const resets = diffFiles(task.testPatch).map((f) => `${GIT} checkout --quiet ${shq(task.baseCommit)} -- ${shq(f)} 2>/dev/null || rm -f -- ${shq(f)}`).join('; ');
    const apply = await sb.exec(ws.container, `cd ${repo} && { ${resets || 'true'}; } && ${GIT} apply --whitespace=nowarn /tmp/digby-test.patch`, { user: '0', timeoutMs: 5 * 60_000 });
    if (apply.code !== 0) return out({ status: 'error', detail: `test_patch did not apply: ${apply.stderr.trim().slice(-300)}` });
    const tpl = this.o.localTestCmd || DEFAULT_SWE_LOCAL_TEST_CMD;
    const runGroup = async (tests: string[]) => {
      if (!tests.length) return { code: 0, skipped: true };
      const cmd = fillTemplate(tpl, { tests: tests.map(shq).join(' ') });
      const r = await sb.exec(ws.container, `cd ${repo} && ${cmd}`, { user: '0', timeoutMs: 30 * 60_000 });
      return { code: r.code, skipped: false };
    };
    const f2p = await runGroup(task.failToPass);
    const p2p = await runGroup(task.passToPass);
    const passed = f2p.code === 0 && p2p.code === 0;
    return out({ status: passed ? 'passed' : 'failed', detail: `NON-CANONICAL local run: FAIL_TO_PASS exit ${f2p.code}, PASS_TO_PASS ${p2p.skipped ? 'none' : `exit ${p2p.code}`}` });
  }

  async cleanup(_task: SweBenchTask, ws: PreparedWorkspace): Promise<void> {
    await teardownWorkspace(this.o.sandbox, ws.container, ws.worktree, !!this.o.keepWorkspaces);
  }

  describe(): Record<string, unknown> {
    return {
      environment: this.o.env === 'image'
        ? `official SWE-bench instance images (${this.o.imageNamespace || DEFAULT_SWE_IMAGE_NAMESPACE}/sweb.eval.x86_64.*) — canonical`
        : `repo cloned at base_commit into ${this.o.cloneImage || DEFAULT_SWE_CLONE_IMAGE} — NON-CANONICAL environment`,
      verifier: this.o.verifier === 'local'
        ? 'local FAIL_TO_PASS / PASS_TO_PASS run in the agent container — NON-CANONICAL'
        : this.o.verifier === 'harness'
          ? 'official SWE-bench harness, inline per instance — canonical'
          : 'predictions file for the official SWE-bench harness; verdicts via `bench ingest` — canonical (deferred)',
      dataset: this.o.dataset || DEFAULT_SWE_DATASET,
    };
  }
}
