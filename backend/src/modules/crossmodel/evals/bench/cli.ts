/**
 * ENG-5 — `npm run bench`: Terminal-Bench 2.x and SWE-bench Verified on
 * Digby's real coding agent. Full guide: docs/BENCHMARKS.md.
 *
 *   npm run bench -- --suite terminal-bench --tasks ./terminal-bench-2 --model glm-5.3 --model kimi-k3 --concurrency 4 --out ./bench-out/tb2
 *   npm run bench -- --suite swe-bench-verified --tasks ./swe-bench-verified.jsonl --model glm-5.3 --limit 50 --out ./bench-out/swe
 *   npm run bench -- validate --suite terminal-bench --tasks ./terminal-bench-2   (offline: load + check the task set)
 *   npm run bench -- report --out ./bench-out/tb2                                  (rewrite summary.json + report.md)
 *   npm run bench -- ingest --out ./bench-out/swe --swe-report <harness summary .json | logs/run_evaluation/<run_id>>
 *
 * `run` needs the coding plane: CODING_CONTAINER_MODE=1, a reachable Docker
 * daemon, the coding-workspace volume, the database and the model keys — i.e.
 * run it inside the worker container (docs/BENCHMARKS.md). It refuses to start
 * otherwise: the agent never runs on the host.
 */

import * as path from 'path';
import { BenchLoadError, SUITE_IDS, type SuiteAdapter, type SuiteId } from './types';
import { DEFAULT_SWE_CLONE_IMAGE, DEFAULT_SWE_DATASET, DEFAULT_SWE_HARNESS_CMD, DEFAULT_SWE_IMAGE_NAMESPACE, DEFAULT_SWE_LOCAL_TEST_CMD, SweBenchAdapter, type SweEnvMode, type SweVerifierMode } from './swe-bench';
import { TerminalBenchAdapter } from './terminal-bench';
import type { CommandRunner, Sandbox } from './sandbox';
import type { BenchModel } from './runner';

export const USAGE = `Usage:
  npm run bench -- [run] --suite terminal-bench|swe-bench-verified --tasks <path> --model <m> [--model <m> …] [options]
  npm run bench -- validate --suite <suite> --tasks <path>
  npm run bench -- report --out <dir>
  npm run bench -- ingest --out <dir> --swe-report <file|dir> [--model <label>]

Models: a built-in id (glm-5.3, kimi-k3), a gateway / custom-endpoint spec (<label>:<model>),
or seat:<role> (the model an admin seat currently runs, e.g. seat:coding_default). Repeat
--model (or comma-separate) to run every task on each model.

Run options:
  --out <dir>                 output directory (default ./bench-out/<suite>)
  --concurrency <n>           tasks in parallel (default 2)
  --limit <k>                 the first k tasks (id order; stable across resumes)
  --task <id>[,<id>]          only these tasks
  --retry-errors              re-run attempts that ended without a verdict
  --max-usd <x>               stop STARTING tasks once this invocation spent x (default: no cap)
  --task-timeout-min <m>      agent timeout for tasks that name none (default 60)
  --timeout-multiplier <f>    scale every agent timeout (default 1)
  --effort-cap low|medium|high  lower the lead seat's reasoning effort (default: the product's own)
  --max-steps <n>             cap the agent's tool rounds (default: the coding profile's)
  --no-web                    strip the agent's web tools
  --allow-seat-fallback       let the lead seat fail over to another model (default: off — one model per baseline)
  --user-id <uuid>            run as this user (resolves user-scoped endpoints; injects that user's
                              connected-integration credentials into task containers). Default: a synthetic id.
  --keep-workspaces           keep each task's worktree after it finishes
  --mount-mode volume|bind    how worktrees reach task containers (default volume; bind = dev box, local daemon)
SWE-bench options:
  --swe-env image|clone       official instance images (default) | clone into --swe-clone-image (non-canonical)
  --swe-image-namespace <ns>  default ${DEFAULT_SWE_IMAGE_NAMESPACE}
  --swe-clone-image <image>   default ${DEFAULT_SWE_CLONE_IMAGE}
  --swe-verifier predictions|harness|local
                              predictions (default): write predictions for the official harness, verdicts via ingest
                              harness: run the official harness per instance (needs python + swebench here)
                              local: NON-CANONICAL FAIL_TO_PASS/PASS_TO_PASS run in the agent container
  --swe-harness-cmd "<tpl>"   default: ${DEFAULT_SWE_HARNESS_CMD}
  --swe-dataset <name>        default ${DEFAULT_SWE_DATASET}
  --swe-local-test-cmd "<tpl>"  default: ${DEFAULT_SWE_LOCAL_TEST_CMD}
`;

export type CliCommand = 'run' | 'validate' | 'report' | 'ingest' | 'help';

export interface ParsedCli {
  command: CliCommand;
  values: Map<string, string[]>;
  flags: Set<string>;
  errors: string[];
}

const VALUE_OPTS = new Set([
  'suite', 'tasks', 'model', 'out', 'concurrency', 'limit', 'task', 'max-usd', 'task-timeout-min', 'timeout-multiplier',
  'effort-cap', 'max-steps', 'user-id', 'mount-mode', 'swe-env', 'swe-image-namespace', 'swe-clone-image', 'swe-verifier',
  'swe-harness-cmd', 'swe-dataset', 'swe-local-test-cmd', 'swe-report', 'run-id',
]);
const FLAG_OPTS = new Set(['retry-errors', 'no-web', 'allow-seat-fallback', 'keep-workspaces', 'help']);

export function parseCliArgs(argv: string[]): ParsedCli {
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  const errors: string[] = [];
  let command: CliCommand = 'run';
  let i = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    const c = argv[0];
    if (c === 'run' || c === 'validate' || c === 'report' || c === 'ingest' || c === 'help') command = c;
    else errors.push(`unknown command "${c}"`);
    i = 1;
  }
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    const m = /^--([a-z0-9-]+)(?:=(.*))?$/s.exec(a);
    if (!m) { errors.push(`unexpected argument "${a}"`); continue; }
    const [, key, inline] = m;
    if (FLAG_OPTS.has(key)) {
      if (inline !== undefined) errors.push(`--${key} takes no value`);
      flags.add(key);
      continue;
    }
    if (!VALUE_OPTS.has(key)) { errors.push(`unknown option --${key}`); continue; }
    const v = inline !== undefined ? inline : argv[i + 1];
    if (inline === undefined) i += 1;
    if (v === undefined || (inline === undefined && v.startsWith('--'))) { errors.push(`--${key} needs a value`); continue; }
    values.set(key, [...(values.get(key) ?? []), v]);
  }
  if (flags.has('help')) command = 'help';
  return { command, values, flags, errors };
}

/** Repeated and comma-separated values, trimmed, de-duplicated, in order. */
export function listOpt(p: ParsedCli, key: string): string[] {
  const out: string[] = [];
  for (const v of p.values.get(key) ?? []) for (const part of v.split(',')) { const s = part.trim(); if (s && !out.includes(s)) out.push(s); }
  return out;
}

function lastOpt(p: ParsedCli, key: string): string | undefined {
  const vs = p.values.get(key);
  return vs?.length ? vs[vs.length - 1] : undefined;
}

export interface RunConfig {
  suite: SuiteId;
  tasks: string;
  models: string[];
  out: string;
  concurrency: number;
  limit?: number;
  taskIds?: string[];
  retryErrors: boolean;
  maxUsd?: number;
  defaultTimeoutMs: number;
  timeoutMultiplier: number;
  effortCap?: 'low' | 'medium' | 'high';
  maxSteps?: number;
  noWeb: boolean;
  allowSeatFallback: boolean;
  userId?: string;
  keepWorkspaces: boolean;
  mountMode: 'volume' | 'bind';
  sweEnv: SweEnvMode;
  sweImageNamespace: string;
  sweCloneImage: string;
  sweVerifier: SweVerifierMode;
  sweHarnessCmd: string;
  sweDataset: string;
  sweLocalTestCmd: string;
  runId?: string;
}

function numOpt(p: ParsedCli, key: string, errors: string[], o: { min: number; max: number; int?: boolean }): number | undefined {
  const raw = lastOpt(p, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < o.min || n > o.max || (o.int && !Number.isInteger(n))) {
    errors.push(`--${key} must be ${o.int ? 'an integer' : 'a number'} in [${o.min}, ${o.max}] (got ${raw})`);
    return undefined;
  }
  return n;
}

function enumOpt<T extends string>(p: ParsedCli, key: string, allowed: readonly T[], dflt: T, errors: string[]): T {
  const raw = lastOpt(p, key);
  if (raw === undefined) return dflt;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  errors.push(`--${key} must be one of ${allowed.join(' | ')} (got ${raw})`);
  return dflt;
}

/** Validate the options of `run` / `validate` (pure). */
export function buildRunConfig(p: ParsedCli, opts: { requireModels: boolean } = { requireModels: true }): { config: RunConfig | null; errors: string[] } {
  const errors = [...p.errors];
  const suite = lastOpt(p, 'suite');
  if (!suite) errors.push('--suite is required (terminal-bench | swe-bench-verified)');
  else if (!(SUITE_IDS as readonly string[]).includes(suite)) errors.push(`--suite must be one of ${SUITE_IDS.join(' | ')} (got ${suite})`);
  const tasks = lastOpt(p, 'tasks');
  if (!tasks) errors.push('--tasks is required (a Terminal-Bench task directory or a SWE-bench .jsonl)');
  const models = listOpt(p, 'model');
  if (opts.requireModels && !models.length) errors.push('--model is required (e.g. --model glm-5.3 --model kimi-k3)');
  for (const m of models) if (/^seat:$/.test(m) || /\s/.test(m)) errors.push(`--model "${m}" is not a model spec`);
  const concurrency = numOpt(p, 'concurrency', errors, { min: 1, max: 64, int: true }) ?? 2;
  const limit = numOpt(p, 'limit', errors, { min: 1, max: 100_000, int: true });
  const maxUsd = numOpt(p, 'max-usd', errors, { min: 0.01, max: 1_000_000 });
  const timeoutMin = numOpt(p, 'task-timeout-min', errors, { min: 1, max: 24 * 60 }) ?? 60;
  const timeoutMultiplier = numOpt(p, 'timeout-multiplier', errors, { min: 0.1, max: 20 }) ?? 1;
  const maxSteps = numOpt(p, 'max-steps', errors, { min: 1, max: 10_000, int: true });
  const effortRaw = lastOpt(p, 'effort-cap');
  let effortCap: RunConfig['effortCap'];
  if (effortRaw !== undefined) {
    if (effortRaw === 'low' || effortRaw === 'medium' || effortRaw === 'high') effortCap = effortRaw;
    else errors.push(`--effort-cap must be low | medium | high (got ${effortRaw})`);
  }
  const userId = lastOpt(p, 'user-id');
  if (userId !== undefined && !/^[0-9a-f-]{8,64}$/i.test(userId)) errors.push('--user-id must be a user id (uuid)');
  const mountMode = enumOpt(p, 'mount-mode', ['volume', 'bind'] as const, 'volume', errors);
  const sweEnv = enumOpt(p, 'swe-env', ['image', 'clone'] as const, 'image', errors);
  const sweVerifier = enumOpt(p, 'swe-verifier', ['predictions', 'harness', 'local'] as const, 'predictions', errors);
  if (errors.length) return { config: null, errors };
  return {
    errors: [],
    config: {
      suite: suite as SuiteId,
      tasks: tasks!,
      models,
      out: lastOpt(p, 'out') ?? path.join('bench-out', suite!),
      concurrency,
      ...(limit ? { limit } : {}),
      ...(listOpt(p, 'task').length ? { taskIds: listOpt(p, 'task') } : {}),
      retryErrors: p.flags.has('retry-errors'),
      ...(maxUsd ? { maxUsd } : {}),
      defaultTimeoutMs: Math.round(timeoutMin * 60_000),
      timeoutMultiplier,
      ...(effortCap ? { effortCap } : {}),
      ...(maxSteps ? { maxSteps } : {}),
      noWeb: p.flags.has('no-web'),
      allowSeatFallback: p.flags.has('allow-seat-fallback'),
      ...(userId ? { userId } : {}),
      keepWorkspaces: p.flags.has('keep-workspaces'),
      mountMode,
      sweEnv,
      sweImageNamespace: lastOpt(p, 'swe-image-namespace') ?? DEFAULT_SWE_IMAGE_NAMESPACE,
      sweCloneImage: lastOpt(p, 'swe-clone-image') ?? DEFAULT_SWE_CLONE_IMAGE,
      sweVerifier,
      sweHarnessCmd: lastOpt(p, 'swe-harness-cmd') ?? DEFAULT_SWE_HARNESS_CMD,
      sweDataset: lastOpt(p, 'swe-dataset') ?? DEFAULT_SWE_DATASET,
      sweLocalTestCmd: lastOpt(p, 'swe-local-test-cmd') ?? DEFAULT_SWE_LOCAL_TEST_CMD,
      ...(lastOpt(p, 'run-id') ? { runId: lastOpt(p, 'run-id') } : {}),
    },
  };
}

/** The adapter for a suite (the sandbox / host runner are injected — tests pass fakes). */
export function makeAdapter(cfg: RunConfig, sandbox: Sandbox, hostRun: CommandRunner): SuiteAdapter<any> {
  if (cfg.suite === 'terminal-bench') return new TerminalBenchAdapter({ sandbox, keepWorkspaces: cfg.keepWorkspaces });
  return new SweBenchAdapter({
    sandbox, hostRun, env: cfg.sweEnv, verifier: cfg.sweVerifier, imageNamespace: cfg.sweImageNamespace,
    cloneImage: cfg.sweCloneImage, harnessCmd: cfg.sweHarnessCmd, dataset: cfg.sweDataset,
    localTestCmd: cfg.sweLocalTestCmd, keepWorkspaces: cfg.keepWorkspaces,
  });
}

/** A sandbox for offline commands (validate): loading tasks never touches Docker. */
export const OFFLINE_SANDBOX: Sandbox = new Proxy({} as Sandbox, {
  get: (_t, prop) => (prop === 'then' ? undefined : () => { throw new Error(`offline: the sandbox is not available (${String(prop)})`); }),
});

/** seat:<role> → the seat's model (resolver injected; production reads the admin's model roles). */
export async function resolveModels(labels: string[], resolveSeat: (role: string) => Promise<string>): Promise<BenchModel[]> {
  const out: BenchModel[] = [];
  for (const label of labels) {
    if (label.startsWith('seat:')) {
      const spec = (await resolveSeat(label.slice('seat:'.length))).trim();
      if (!spec) throw new Error(`${label}: the seat resolved to no model`);
      out.push({ label, spec });
    } else {
      out.push({ label, spec: label });
    }
  }
  return out;
}

function say(line: string): void {
  console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
}

async function cmdValidate(p: ParsedCli): Promise<number> {
  const { config, errors } = buildRunConfig(p, { requireModels: false });
  if (!config) { errors.forEach((e) => say(`error: ${e}`)); return 2; }
  const adapter = makeAdapter(config, OFFLINE_SANDBOX, async () => ({ code: 127, stdout: '', stderr: 'offline' }));
  try {
    const { tasks, skipped } = await adapter.loadTasks(config.tasks);
    say(`${config.suite}: ${tasks.length} runnable task(s), ${skipped.length} unsupported`);
    for (const s of skipped) say(`  skipped ${s.id}: ${s.reason}`);
    return 0;
  } catch (err: any) {
    say(err instanceof BenchLoadError ? err.message : `error: ${String(err?.message ?? err)}`);
    return 1;
  }
}

async function cmdReport(p: ParsedCli): Promise<number> {
  const out = lastOpt(p, 'out');
  if (!out) { say('error: --out is required'); return 2; }
  const { writeSummaryAndReport, benchFiles } = await import('./runner');
  writeSummaryAndReport(out);
  say(`wrote ${benchFiles(out).summary} and ${benchFiles(out).report}`);
  return 0;
}

async function cmdIngest(p: ParsedCli): Promise<number> {
  const out = lastOpt(p, 'out');
  const report = lastOpt(p, 'swe-report');
  if (!out || !report) { say('error: --out and --swe-report are required'); return 2; }
  const { ingestSweHarness } = await import('./ingest');
  const r = await ingestSweHarness(out, report, { ...(lastOpt(p, 'model') ? { model: lastOpt(p, 'model') } : {}) });
  say(`ingested ${r.updated} verdict(s) (${r.errors} harness error(s)); ${r.stillPending} still pending`);
  return 0;
}

async function cmdRun(p: ParsedCli): Promise<number> {
  const { config: cfg, errors } = buildRunConfig(p);
  if (!cfg) { errors.forEach((e) => say(`error: ${e}`)); say(USAGE); return 2; }
  const noContainerMode = 'error: CODING_CONTAINER_MODE=1 is required — the bench runs the agent only inside task containers (never on the host). Run it in the worker container (docs/BENCHMARKS.md).';
  // Checked before the backend boots (its env validation exits on an incomplete env) so a wrong box says why.
  if (process.env.CODING_CONTAINER_MODE !== '1') { say(noContainerMode); return 2; }
  // Boot order of every backend entrypoint: the model profile strips vendor keys before any module reads them.
  await import('../../../../config/model-profile-boot');
  await import('../../../../config/env');
  const containers = await import('../../../digby/coding/container.service');
  if (!containers.isContainerMode()) { say(noContainerMode); return 2; }
  if (!(await containers.isDockerAvailable())) {
    say('error: no reachable Docker daemon from this process (DOCKER_HOST / CODING_WORKER_CONCURRENCY=0 / CODING_CONTAINER_PROBE_DISABLED=1?). Run it in the worker container.');
    return 2;
  }
  if (!cfg.allowSeatFallback) process.env.LEAD_SEAT_FALLBACK_DISABLED = '1'; // one model per baseline row
  try { const redis = await import('../../../../config/redis'); await redis.connectRedis(); } catch { /* best effort — the loop degrades without Redis */ }
  const roles = await import('../../model-endpoints/model-roles.service');
  let models: BenchModel[];
  try {
    models = await resolveModels(cfg.models, async (role) => {
      const key = roles.normalizeRoleKey(role);
      if (!key) throw new Error(`seat:${role} is not a model seat`);
      return roles.resolveRoleModel(key);
    });
  } catch (err: any) { say(`error: ${String(err?.message ?? err)}`); return 2; }
  const ws = await import('../../../digby/coding/workspace.service');
  const { DockerSandbox, execFileRunner } = await import('./sandbox');
  const run = execFileRunner();
  const sandbox = new DockerSandbox({
    run, workspaceRoot: ws.CODING_WORKSPACE_ROOT, worktreePathFor: ws.worktreePath, containerName: containers.containerName,
    mountMode: cfg.mountMode, volumeName: containers.codingWorkspaceVolumeName(),
  });
  if (cfg.suite === 'terminal-bench' && ws.CODING_WORKSPACE_ROOT.startsWith('/app/')) {
    say(`note: CODING_WORKSPACE_ROOT (${ws.CODING_WORKSPACE_ROOT}) is under /app — Terminal-Bench tasks whose working directory is /app run in shell mode (the agent's file tools cannot reach /app). See docs/BENCHMARKS.md for link mode.`);
  }
  const adapter = makeAdapter(cfg, sandbox, run);
  const { createDigbyAgentRunner } = await import('./digby-agent');
  const agent = createDigbyAgentRunner({
    ...(cfg.userId ? { userId: cfg.userId } : {}),
    ...(cfg.effortCap ? { effortCap: cfg.effortCap } : {}),
    ...(cfg.maxSteps ? { maxSteps: cfg.maxSteps } : {}),
    noWebTools: cfg.noWeb,
  });
  let stop = false;
  process.on('SIGINT', () => {
    if (stop) process.exit(130);
    stop = true;
    say('SIGINT — stopping: in-flight agents are cancelled and write no record (re-run the same command to resume). Ctrl-C again to exit now.');
  });
  let revision: string | null = null;
  try { revision = (await import('../../../digby/platform/build-revision')).buildRevision(); } catch { /* unknown */ }
  const { runBench } = await import('./runner');
  try {
    const r = await runBench({
      adapter, agent, tasksSource: cfg.tasks, models, outDir: cfg.out, concurrency: cfg.concurrency,
      ...(cfg.limit ? { limit: cfg.limit } : {}), ...(cfg.taskIds ? { taskIds: cfg.taskIds } : {}),
      retryErrors: cfg.retryErrors, defaultTimeoutMs: cfg.defaultTimeoutMs, timeoutMultiplier: cfg.timeoutMultiplier,
      ...(cfg.maxUsd ? { maxUsd: cfg.maxUsd } : {}), ...(cfg.runId ? { runId: cfg.runId } : {}), revision,
      flags: {
        models: models.map((m) => (m.label === m.spec ? m.label : `${m.label} → ${m.spec}`)).join(', '),
        effortCap: cfg.effortCap ?? 'product default', webTools: cfg.noWeb ? 'off' : 'on', maxSteps: cfg.maxSteps ?? 'profile default',
        leadSeatFallback: cfg.allowSeatFallback ? 'allowed' : 'off', timeoutMultiplier: cfg.timeoutMultiplier,
        user: cfg.userId ? 'explicit --user-id' : 'synthetic', mountMode: cfg.mountMode,
        ...(cfg.suite === 'swe-bench-verified' ? { sweEnv: cfg.sweEnv, sweVerifier: cfg.sweVerifier } : {}),
      },
      stopRequested: () => stop,
      log: say,
    });
    for (const m of r.summary.byModel) {
      say(`${m.model}: pass ${m.passed}/${m.scored} (${m.passRate == null ? '—' : (m.passRate * 100).toFixed(1) + '%'}), false-success ${m.falseSuccess}/${m.claimed} (${m.falseSuccessRate == null ? '—' : (m.falseSuccessRate * 100).toFixed(1) + '%'}), errors ${m.errored}, pending ${m.pending}, cost $${m.totalCostUsd.toFixed(2)}`);
    }
    say(`results: ${r.files.results} · report: ${r.files.report}`);
    return 0;
  } catch (err: any) {
    say(err instanceof BenchLoadError ? err.message : `error: ${String(err?.message ?? err)}`);
    return 1;
  }
}

export async function main(argv: string[]): Promise<number> {
  const p = parseCliArgs(argv);
  switch (p.command) {
    case 'help': say(USAGE); return 0;
    case 'validate': return cmdValidate(p);
    case 'report': return cmdReport(p);
    case 'ingest': return cmdIngest(p);
    default: return cmdRun(p);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err);
    process.exit(1);
  });
}
