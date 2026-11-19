/**
 * ENG-5 — the Terminal-Bench 2.x (Harbor task format) adapter.
 *
 * TASK FORMAT (Harbor docs, docs.harborframework.com/tasks/overview +
 * /tasks/configuration + /tasks/verifier, checked 2026-11-19; the shape of the
 * terminal-bench-2 tasks matches it):
 *
 *   <task>/instruction.md          the prompt
 *   <task>/task.toml               schema_version, [task] name, [metadata],
 *                                  [agent] timeout_sec / user,
 *                                  [verifier] timeout_sec / env / user,
 *                                  [environment] docker_image, workdir, cpus,
 *                                  memory_mb (or the older memory = "2G"),
 *                                  network_mode / allow_internet, env, gpus …
 *   <task>/environment/Dockerfile  built when no prebuilt docker_image is named
 *   <task>/tests/test.sh           the verifier: uploaded to /tests AFTER the
 *                                  agent finishes, run in the task's working
 *                                  directory; writes /logs/verifier/reward.txt
 *                                  (a number) or reward.json (labelled numbers)
 *   <task>/solution/solve.sh       the oracle — NEVER copied anywhere here
 *
 * A task set is a directory of such task directories (or a `tasks/` folder of
 * them, or one task directory itself). Not supported (reported as skipped):
 * multi-container tasks (environment/docker-compose.yaml without a prebuilt
 * image), multi-step tasks (steps/), GPU / TPU tasks, Windows tasks.
 *
 * ANSWER KEYS: the agent's container never sees tests/ or solution/ while it
 * works (tests are uploaded only once the agent is done; the oracle never) —
 * the same discipline coding/answer-key-guard.ts enforces on the agent's web
 * tools.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseToml, tomlGet, type TomlTable } from './toml';
import { ensureImage, isSameOrAncestor, parseSetupMode, teardownWorkspace, workspaceSetupScript, type Sandbox } from './sandbox';
import { BenchLoadError, slugify, type BenchTask, type LoadedTasks, type PreparedWorkspace, type SuiteAdapter, type TaskContext, type VerifyOutcome } from './types';

export interface TerminalBenchTask extends BenchTask {
  suite: 'terminal-bench';
  /** Absolute task directory. */
  dir: string;
  /** `[task].name` when present, else the directory name. */
  name: string;
  instruction: string;
  dockerImage: string | null;
  /** environment/ when it holds a Dockerfile (built when no docker_image is named). */
  buildContext: string | null;
  workdir: string | null;
  cpus: number | null;
  memoryMb: number | null;
  network: 'bridge' | 'none';
  agentUser: string | null;
  verifierUser: string | null;
  env: Record<string, string>;
  verifierEnv: Record<string, string>;
  verifierTimeoutMs: number;
  buildTimeoutMs: number;
  testsDir: string;
  difficulty: string | null;
  category: string | null;
}

export interface TerminalBenchOptions {
  sandbox: Sandbox;
  /** Keep the worktree on disk after the task (debugging). */
  keepWorkspaces?: boolean;
  /** Session ids (test seam; default randomUUID — the container name is derived from its first 12 chars). */
  newSessionId?: () => string;
}

const DEFAULT_VERIFIER_TIMEOUT_SEC = 600;   // Harbor's [verifier].timeout_sec default
const DEFAULT_BUILD_TIMEOUT_SEC = 600;      // Harbor's [environment].build_timeout_sec default

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function userOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  return str(v);
}
function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
  }
  return out;
}

/** "2G" / "2048M" / "512Mi" / 2048 → MB. */
export function parseMemoryMb(v: unknown): number | null {
  if (typeof v === 'number' && v > 0) return v;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$/i.exec(String(v ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const mb = unit === 'g' ? n * 1024 : unit === 't' ? n * 1024 * 1024 : unit === 'k' ? n / 1024 : n;
  return mb > 0 ? Math.round(mb) : null;
}

function exists(p: string): boolean {
  try { fs.accessSync(p); return true; } catch { return false; }
}
function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** The task directories under `source` (one task dir, a set of them, or a set under tasks/). */
export function findTaskDirs(source: string): string[] {
  const abs = path.resolve(source);
  if (!isDir(abs)) throw new BenchLoadError(`Terminal-Bench task source ${abs} is not a directory`);
  if (exists(path.join(abs, 'task.toml'))) return [abs];
  const scan = (root: string) => fs.readdirSync(root)
    .map((n) => path.join(root, n))
    .filter((d) => isDir(d) && exists(path.join(d, 'task.toml')))
    .sort();
  const direct = scan(abs);
  if (direct.length) return direct;
  if (isDir(path.join(abs, 'tasks'))) return scan(path.join(abs, 'tasks'));
  return [];
}

type ParsedTask = { ok: true; task: TerminalBenchTask } | { ok: false; skip: true; id: string; reason: string } | { ok: false; skip: false; id: string; problem: string };

/** Parse + validate one task directory (pure apart from reading it). */
export function parseTaskDir(dir: string): ParsedTask {
  const id = path.basename(dir);
  const bad = (problem: string): ParsedTask => ({ ok: false, skip: false, id, problem: `${id}: ${problem}` });
  const skip = (reason: string): ParsedTask => ({ ok: false, skip: true, id, reason });
  let toml: TomlTable;
  try {
    toml = parseToml(fs.readFileSync(path.join(dir, 'task.toml'), 'utf8'));
  } catch (err: any) {
    return bad(`task.toml: ${String(err?.message ?? err)}`);
  }
  const instructionPath = path.join(dir, 'instruction.md');
  const instruction = exists(instructionPath) ? fs.readFileSync(instructionPath, 'utf8').trim() : '';
  if (isDir(path.join(dir, 'steps')) || Array.isArray(toml.steps)) return skip('multi-step task (steps/) — not supported by this runner');
  if (!instruction) return bad('instruction.md is missing or empty');
  const testsDir = path.join(dir, 'tests');
  if (!exists(path.join(testsDir, 'test.sh'))) return bad('tests/test.sh is missing');
  const env = (toml.environment && typeof toml.environment === 'object' && !Array.isArray(toml.environment)) ? toml.environment as TomlTable : {};
  if (str(env.os) && str(env.os) !== 'linux') return skip(`environment.os = ${String(env.os)} — only linux tasks are supported`);
  if ((num(env.gpus) ?? 0) > 0 || env.tpu) return skip('GPU / TPU task — not supported by this runner');
  const dockerImage = str(env.docker_image);
  const envDir = path.join(dir, 'environment');
  const buildContext = exists(path.join(envDir, 'Dockerfile')) ? envDir : null;
  const compose = ['docker-compose.yaml', 'docker-compose.yml', 'compose.yaml'].some((f) => exists(path.join(envDir, f)));
  if (!dockerImage && !buildContext) {
    return compose ? skip('multi-container task (environment/docker-compose.yaml) — not supported by this runner') : bad('no [environment].docker_image and no environment/Dockerfile');
  }
  const networkMode = str(env.network_mode);
  const offline = networkMode === 'no-network' || env.allow_internet === false;
  const agentTimeout = num(tomlGet(toml, 'agent.timeout_sec'));
  const verifierTimeout = num(tomlGet(toml, 'verifier.timeout_sec')) ?? DEFAULT_VERIFIER_TIMEOUT_SEC;
  return {
    ok: true,
    task: {
      id,
      suite: 'terminal-bench',
      dir,
      name: str(tomlGet(toml, 'task.name')) ?? id,
      instruction,
      dockerImage,
      buildContext,
      workdir: str(env.workdir),
      cpus: num(env.cpus),
      memoryMb: num(env.memory_mb) ?? parseMemoryMb(env.memory),
      network: offline ? 'none' : 'bridge',
      agentUser: userOf(tomlGet(toml, 'agent.user')),
      verifierUser: userOf(tomlGet(toml, 'verifier.user')),
      env: stringMap(env.env),
      verifierEnv: stringMap(tomlGet(toml, 'verifier.env')),
      ...(agentTimeout && agentTimeout > 0 ? { agentTimeoutMs: Math.round(agentTimeout * 1000) } : {}),
      verifierTimeoutMs: Math.round(verifierTimeout * 1000),
      buildTimeoutMs: Math.round((num(env.build_timeout_sec) ?? DEFAULT_BUILD_TIMEOUT_SEC) * 1000),
      testsDir,
      difficulty: str(tomlGet(toml, 'metadata.difficulty')),
      category: str(tomlGet(toml, 'metadata.category')),
    },
  };
}

/**
 * The reward the verifier wrote → a verdict. reward.json wins over reward.txt
 * (Harbor's rule). reward.json: its numeric `reward` key, else every numeric
 * value must be ≥ 1. Terminal-Bench scores are binary: pass iff reward ≥ 1.
 */
export function rewardVerdict(json: string | null, txt: string | null): { reward: number; passed: boolean } | { error: string } {
  if (json != null && json.trim()) {
    let v: unknown;
    try { v = JSON.parse(json); } catch { return { error: 'reward.json is not valid JSON' }; }
    if (typeof v === 'number' && Number.isFinite(v)) return { reward: v, passed: v >= 1 };
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.reward === 'number' && Number.isFinite(o.reward)) return { reward: o.reward, passed: o.reward >= 1 };
      const nums = Object.values(o).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
      if (nums.length) { const r = Math.min(...nums); return { reward: r, passed: r >= 1 }; }
    }
    return { error: 'reward.json holds no numeric reward' };
  }
  if (txt != null && txt.trim()) {
    const r = Number(txt.trim().split(/\s+/)[0]);
    if (Number.isFinite(r)) return { reward: r, passed: r >= 1 };
    return { error: `reward.txt is not a number (${JSON.stringify(txt.trim().slice(0, 40))})` };
  }
  return { error: 'the verifier wrote no /logs/verifier/reward.txt or reward.json' };
}

export class TerminalBenchAdapter implements SuiteAdapter<TerminalBenchTask> {
  readonly suite = 'terminal-bench' as const;

  constructor(private readonly o: TerminalBenchOptions) {}

  async loadTasks(source: string): Promise<LoadedTasks<TerminalBenchTask>> {
    const dirs = findTaskDirs(source);
    if (!dirs.length) throw new BenchLoadError(`no Terminal-Bench tasks (directories with a task.toml) under ${path.resolve(source)}`);
    const tasks: TerminalBenchTask[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const problems: string[] = [];
    for (const d of dirs) {
      const r = parseTaskDir(d);
      if (r.ok) tasks.push(r.task);
      else if (r.skip) skipped.push({ id: r.id, reason: r.reason });
      else problems.push(r.problem);
    }
    if (problems.length) throw new BenchLoadError(`${problems.length} malformed Terminal-Bench task(s)`, problems);
    return { tasks, skipped };
  }

  /** The image a task runs in: its prebuilt docker_image, else environment/ built under a content-hashed tag. */
  async imageFor(task: TerminalBenchTask, log: (l: string) => void): Promise<string> {
    if (task.dockerImage) {
      await ensureImage(this.o.sandbox, task.dockerImage, Math.max(task.buildTimeoutMs, 30 * 60_000), log);
      return task.dockerImage;
    }
    const dockerfile = fs.readFileSync(path.join(task.buildContext!, 'Dockerfile'));
    const tag = `digby-bench/tb-${slugify(task.id, 80)}:${crypto.createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`;
    if (!(await this.o.sandbox.imagePresent(tag))) {
      log(`building ${tag} from ${task.buildContext}`);
      await this.o.sandbox.buildImage(tag, task.buildContext!, task.buildTimeoutMs);
    }
    return tag;
  }

  async prepare(task: TerminalBenchTask, ctx: TaskContext): Promise<PreparedWorkspace> {
    const sb = this.o.sandbox;
    const image = await this.imageFor(task, ctx.log);
    const sessionId = (this.o.newSessionId ?? (() => crypto.randomUUID()))();
    const { worktree, mount } = await sb.createWorktree(sessionId);
    const container = sb.containerNameFor(sessionId);
    let started = false;
    try {
      await sb.startContainer({
        name: container,
        image,
        worktree,
        mount,
        cpus: task.cpus ?? 1,
        memoryMb: task.memoryMb ?? 2048,
        network: task.network,
        ...(task.agentUser ? { user: task.agentUser } : {}),
        env: task.env,
        labels: { 'digby.bench.suite': 'terminal-bench', 'digby.bench.task': slugify(task.id), 'digby.bench.run': slugify(ctx.runId) },
      });
      started = true;
      const workdir = task.workdir ?? (await sb.imageWorkdir(image)) ?? '/app';
      const forceShell = isSameOrAncestor(workdir, worktree);
      const setup = await sb.exec(container, workspaceSetupScript({
        worktree, workdir, owner: sb.hostOwner(), forceShell,
        openPerms: !!task.agentUser && task.agentUser !== 'root' && task.agentUser !== '0',
      }), { user: '0', timeoutMs: 10 * 60_000 });
      const mode = parseSetupMode(setup.stdout);
      if (setup.code !== 0 || !mode) throw new Error(`workspace setup failed in the task container (exit ${setup.code}): ${(setup.stderr || setup.stdout).trim().slice(-300)}`);
      const notes: string[] = [];
      if (forceShell) notes.push(`the task's working directory ${workdir} contains the coding-workspace root, so it cannot be linked to the worktree (run the bench with CODING_WORKSPACE_ROOT outside ${workdir} for link mode)`);
      else if (mode === 'shell') notes.push(`the task's working directory ${workdir} is a mount point or a symlink — left in place`);
      return { sessionId, worktree, container, image, taskWorkdir: workdir, workdirMode: mode, notes };
    } catch (err) {
      if (started) await teardownWorkspace(sb, container, worktree, !!this.o.keepWorkspaces);
      else if (!this.o.keepWorkspaces) await sb.removeWorktree(worktree).catch(() => {});
      throw err;
    }
  }

  buildPrompt(task: TerminalBenchTask, ws: PreparedWorkspace): string {
    const where = ws.workdirMode === 'link'
      ? `- Your shell (run_command) runs inside the task's own container. The task's working directory ${ws.taskWorkdir} is your worktree, so your file tools and the shell see the same files.`
      : `- Your shell (run_command) runs inside the task's own container. The task's working directory is ${ws.taskWorkdir}; your file tools (read_file / write_file / edit_file) only reach a scratch worktree, so read and change the task's files with run_command, using absolute paths under ${ws.taskWorkdir}.`;
    return [
      'You are being evaluated on a Terminal-Bench task. Complete it fully and autonomously: nobody will answer questions or approve anything during this run.',
      '',
      'Environment:',
      where,
      task.network === 'none' ? '- This task has no network access.' : '- The container has network access.',
      '- Your work is checked inside this same container after you finish.',
      '',
      'Task:',
      task.instruction,
    ].join('\n');
  }

  async verify(task: TerminalBenchTask, ws: PreparedWorkspace, ctx: TaskContext): Promise<VerifyOutcome> {
    const sb = this.o.sandbox;
    const started = Date.now();
    const out = (o: Omit<VerifyOutcome, 'kind' | 'canonical' | 'ms'>): VerifyOutcome => ({ kind: 'harbor-tests', canonical: true, ms: Date.now() - started, ...o });
    const prep = await sb.exec(ws.container, 'rm -rf /tests && mkdir -p /tests /logs/verifier && rm -f /logs/verifier/reward.txt /logs/verifier/reward.json', { user: '0', timeoutMs: 120_000 });
    if (prep.code !== 0) return out({ status: 'error', detail: `could not prepare /tests (exit ${prep.code}): ${prep.stderr.trim().slice(-200)}` });
    await sb.copyIn(ws.container, `${task.testsDir}${path.sep}.`, '/tests');
    const run = await sb.exec(ws.container, 'bash /tests/test.sh', {
      user: task.verifierUser ?? '0', cwd: ws.taskWorkdir, env: task.verifierEnv, timeoutMs: task.verifierTimeoutMs,
    });
    const json = await sb.readFile(ws.container, '/logs/verifier/reward.json');
    const txt = await sb.readFile(ws.container, '/logs/verifier/reward.txt');
    const v = rewardVerdict(json, txt);
    const tail = `${run.stdout}\n${run.stderr}`.trim().split('\n').slice(-5).join(' | ').slice(-400);
    if ('error' in v) {
      ctx.log(`${task.id}: verifier produced no verdict — ${v.error} (test.sh exit ${run.code})`);
      return out({ status: 'error', reward: null, detail: `${v.error}; test.sh exit ${run.code}${run.timedOut || run.code === 124 ? ' (timed out)' : ''}${tail ? `: ${tail}` : ''}` });
    }
    return out({ status: v.passed ? 'passed' : 'failed', reward: v.reward, detail: `test.sh exit ${run.code}` });
  }

  async cleanup(_task: TerminalBenchTask, ws: PreparedWorkspace): Promise<void> {
    await teardownWorkspace(this.o.sandbox, ws.container, ws.worktree, !!this.o.keepWorkspaces);
  }

  describe(): Record<string, unknown> {
    return {
      verifier: 'harbor-tests (tests/test.sh in the task container → /logs/verifier/reward.*) — canonical',
      environment: 'the task image (prebuilt docker_image, else environment/Dockerfile built locally)',
    };
  }
}
