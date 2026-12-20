/**
 * ENG-5 — the Terminal-Bench 2.x and SWE-bench Verified adapters and the
 * sandbox plumbing, offline (fixtures + a fake sandbox; no Docker, no network).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeSandbox, sequentialSessionIds } from './bench-fakes.testkit';
import {
  containerExecArgs, containerRunArgs, DockerSandbox, isSameOrAncestor, parseSetupMode, shq, workspaceSetupScript, type CommandRunner,
} from './sandbox';
import { findTaskDirs, parseMemoryMb, rewardVerdict, TerminalBenchAdapter, type TerminalBenchTask } from './terminal-bench';
import {
  diffFiles, fillTemplate, harnessVerdict, parseSweInstances, sweInstanceImage, SweBenchAdapter, upsertPrediction, type SweBenchTask,
} from './swe-bench';
import { BenchLoadError, type TaskContext } from './types';

const FIX = path.join(__dirname, '__fixtures__');
const TB_DIR = path.join(FIX, 'terminal-bench');
const SWE_FILE = path.join(FIX, 'swe-bench-verified.jsonl');

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-adapters-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function ctx(over: Partial<TaskContext> = {}): TaskContext {
  return { model: 'glm-5.3', modelSlug: 'glm-5.3', runId: 'run-fixture', outDir: tmp, log: () => {}, ...over };
}

// ── sandbox plumbing ─────────────────────────────────────────────────────────

describe('sandbox — the task container rides the session-container plumbing', () => {
  it('docker run: the session container name, worktree mounted at its own path, hardened, NOT labelled digby.code.session', () => {
    const args = containerRunArgs({
      name: 'digby-code-00000001-000', image: 'img:1', worktree: '/srv/ws/worktrees/s1',
      mount: { kind: 'volume', volume: 'vol', subpath: 'worktrees/s1' }, cpus: 2, memoryMb: 1024, network: 'none', user: 'agent',
      env: { A: '1' }, labels: { 'digby.bench.task': 't' },
    });
    expect(args.slice(0, 4)).toEqual(['run', '-d', '--name', 'digby-code-00000001-000']);
    expect(args).toContain('--init');
    expect(args.join(' ')).toContain('--label digby.bench=1');
    expect(args.join(' ')).not.toContain('digby.code.session');
    expect(args.join(' ')).toContain('--mount type=volume,source=vol,target=/srv/ws/worktrees/s1,volume-subpath=worktrees/s1');
    expect(args.join(' ')).toContain('--memory 1024m --cpus 2 --pids-limit 4096 --security-opt no-new-privileges --network none --user agent -e A=1');
    expect(args.slice(-6)).toEqual(['-w', '/srv/ws/worktrees/s1', '--entrypoint', 'sleep', 'img:1', 'infinity']);
    const bind = containerRunArgs({ name: 'n', image: 'i', worktree: '/w', mount: { kind: 'bind' }, network: 'bridge' });
    expect(bind.join(' ')).toContain('-v /w:/w');
  });

  it('docker exec: user / cwd / env, and the timeout is enforced inside the container too', () => {
    expect(containerExecArgs('c', 'echo hi', { user: '0', cwd: '/app', env: { K: 'v' }, timeoutMs: 1500 }))
      .toEqual(['exec', '-u', '0', '-w', '/app', '-e', 'K=v', 'c', 'timeout', '-k', '10s', '2s', 'bash', '-lc', 'echo hi']);
    expect(containerExecArgs('c', 'x')).toEqual(['exec', 'c', 'bash', '-lc', 'x']);
  });

  it('the setup script links the workdir to the worktree, or leaves it alone in shell mode', () => {
    const link = workspaceSetupScript({ worktree: '/w/s1', workdir: '/app', owner: '1001:1001', profileLines: ['conda activate testbed'] });
    expect(link).toContain(`cp -a "$SRC"/. "$WT"/`);
    expect(link).toContain('ln -s "$WT" "$SRC"');
    expect(link).toContain(`chown -R '1001:1001' "$WT"`);
    expect(link).toContain('umask 0000');
    expect(link).toContain(`printf '%s\\n' 'conda activate testbed'`);
    expect(link).not.toContain('chmod -R a+rwX');
    const shell = workspaceSetupScript({ worktree: '/app/ws/s1', workdir: '/app', owner: '1:1', forceShell: true, openPerms: true });
    expect(shell).not.toContain('ln -s');
    expect(shell).toContain('chmod -R a+rwX');
    expect(parseSetupMode('noise\nDIGBY_BENCH_MODE=link\n')).toBe('link');
    expect(parseSetupMode('DIGBY_BENCH_MODE=shell')).toBe('shell');
    expect(parseSetupMode('cp: failed')).toBeNull();
    expect(isSameOrAncestor('/app', '/app/coding-workspaces/worktrees/x')).toBe(true);
    expect(isSameOrAncestor('/app', '/app')).toBe(true);
    expect(isSameOrAncestor('/', '/anything')).toBe(true);
    expect(isSameOrAncestor('/app', '/application/x')).toBe(false);
    expect(isSameOrAncestor('/testbed', '/srv/ws/worktrees/x')).toBe(false);
    expect(shq("it's")).toBe(`'it'\\''s'`);
  });

  it('DockerSandbox: worktrees are volume subpaths of the coding-workspace root; outside it they need bind mode', async () => {
    const calls: Array<[string, string[]]> = [];
    const run: CommandRunner = async (cmd, args) => { calls.push([cmd, args]); return { code: 0, stdout: '/app\n', stderr: '' }; };
    const root = path.join(tmp, 'ws');
    const sb = new DockerSandbox({ run, workspaceRoot: root, worktreePathFor: (s) => path.join(root, 'worktrees', s), containerName: (s) => `digby-code-${s.slice(0, 12)}`, mountMode: 'volume', volumeName: 'vol' });
    const w = await sb.createWorktree('sess-1');
    expect(w).toEqual({ worktree: path.join(root, 'worktrees', 'sess-1'), mount: { kind: 'volume', volume: 'vol', subpath: 'worktrees/sess-1' } });
    expect(fs.existsSync(w.worktree)).toBe(true);
    const outside = new DockerSandbox({ run, workspaceRoot: root, worktreePathFor: (s) => path.join(tmp, 'elsewhere', s), containerName: (s) => s, mountMode: 'volume', volumeName: 'vol' });
    await expect(outside.createWorktree('s')).rejects.toThrow(/--mount-mode bind/);
    const bind = new DockerSandbox({ run, workspaceRoot: root, worktreePathFor: (s) => path.join(tmp, 'elsewhere', s), containerName: (s) => s, mountMode: 'bind', volumeName: 'vol' });
    expect((await bind.createWorktree('s')).mount).toEqual({ kind: 'bind' });
    expect(await sb.imageWorkdir('img')).toBe('/app');
    await sb.exec('c', 'ls', { user: '0', timeoutMs: 5000 });
    expect(calls[calls.length - 1]).toEqual(['docker', ['exec', '-u', '0', 'c', 'timeout', '-k', '10s', '5s', 'bash', '-lc', 'ls']]);
    const failing = new DockerSandbox({ run: async () => ({ code: 1, stdout: '', stderr: 'pull access denied' }), workspaceRoot: root, worktreePathFor: (s) => s, containerName: (s) => s, mountMode: 'bind', volumeName: 'v' });
    await expect(failing.pullImage('nope', 1000)).rejects.toThrow(/docker pull nope failed \(exit 1\): pull access denied/);
  });
});

// ── Terminal-Bench 2.x ──────────────────────────────────────────────────────

async function loadTb(sb = new FakeSandbox()) {
  const adapter = new TerminalBenchAdapter({ sandbox: sb, newSessionId: sequentialSessionIds() });
  const loaded = await adapter.loadTasks(TB_DIR);
  const byId = Object.fromEntries(loaded.tasks.map((t) => [t.id, t])) as Record<string, TerminalBenchTask>;
  return { sb, adapter, loaded, byId };
}

describe('Terminal-Bench 2.x adapter — loading', () => {
  it('loads a task set: runnable tasks parsed from task.toml, multi-container tasks reported as unsupported', async () => {
    const { loaded, byId } = await loadTb();
    expect(loaded.tasks.map((t) => t.id)).toEqual(['hello-file', 'offline-build']);
    expect(loaded.skipped).toEqual([{ id: 'multi-container', reason: expect.stringMatching(/multi-container/) }]);
    expect(byId['hello-file']).toMatchObject({
      name: 'example/hello-file', dockerImage: 'example.invalid/bench-fixture:hello-file', cpus: 1, memoryMb: 2048, network: 'bridge',
      agentTimeoutMs: 300_000, verifierTimeoutMs: 120_000, buildTimeoutMs: 600_000, env: { FIXTURE_MODE: 'on' }, workdir: null,
      agentUser: null, difficulty: 'easy', category: 'fixture',
    });
    expect(byId['hello-file'].instruction).toContain('/app/hello.txt');
    expect(byId['offline-build']).toMatchObject({
      dockerImage: null, buildContext: path.join(TB_DIR, 'offline-build', 'environment'), memoryMb: 1024, cpus: 2, network: 'none',
      workdir: '/workspace', agentUser: 'agent', verifierUser: 'root', verifierEnv: { FIXTURE_VERIFIER: 'yes' }, agentTimeoutMs: 90_000, verifierTimeoutMs: 60_000,
    });
  });

  it('accepts one task directory or a tasks/ folder; rejects malformed tasks with every problem listed', async () => {
    expect(findTaskDirs(path.join(TB_DIR, 'hello-file'))).toEqual([path.join(TB_DIR, 'hello-file')]);
    const nested = path.join(tmp, 'set');
    fs.mkdirSync(path.join(nested, 'tasks'), { recursive: true });
    fs.cpSync(path.join(TB_DIR, 'hello-file'), path.join(nested, 'tasks', 'hello-file'), { recursive: true });
    expect(findTaskDirs(nested)).toEqual([path.join(nested, 'tasks', 'hello-file')]);

    const bad = path.join(tmp, 'bad');
    const mk = (name: string, files: Record<string, string>) => {
      for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(bad, name, f)), { recursive: true }); fs.writeFileSync(path.join(bad, name, f), c); }
    };
    mk('no-instruction', { 'task.toml': '[environment]\ndocker_image = "x"\n', 'tests/test.sh': 'true' });
    mk('no-tests', { 'task.toml': '[environment]\ndocker_image = "x"\n', 'instruction.md': 'do it' });
    mk('no-image', { 'task.toml': 'version = "1.0"\n', 'instruction.md': 'do it', 'tests/test.sh': 'true' });
    mk('bad-toml', { 'task.toml': 'a = = 1\n', 'instruction.md': 'do it', 'tests/test.sh': 'true' });
    mk('gpu', { 'task.toml': '[environment]\ndocker_image = "x"\ngpus = 1\n', 'instruction.md': 'do it', 'tests/test.sh': 'true' });
    const adapter = new TerminalBenchAdapter({ sandbox: new FakeSandbox() });
    const err = await adapter.loadTasks(bad).catch((e) => e);
    expect(err).toBeInstanceOf(BenchLoadError);
    expect(err.problems).toEqual([
      expect.stringMatching(/^bad-toml: task\.toml: TOML line 1/),
      'no-image: no [environment].docker_image and no environment/Dockerfile',
      'no-instruction: instruction.md is missing or empty',
      'no-tests: tests/test.sh is missing',
    ]);
    await expect(adapter.loadTasks(path.join(tmp, 'missing'))).rejects.toThrow(/not a directory/);
    fs.mkdirSync(path.join(tmp, 'empty'));
    await expect(adapter.loadTasks(path.join(tmp, 'empty'))).rejects.toThrow(/no Terminal-Bench tasks/);
  });

  it('parses memory spellings', () => {
    expect(parseMemoryMb('2G')).toBe(2048);
    expect(parseMemoryMb('512M')).toBe(512);
    expect(parseMemoryMb('4Gi')).toBe(4096);
    expect(parseMemoryMb(3000)).toBe(3000);
    expect(parseMemoryMb('lots')).toBeNull();
  });
});

describe('Terminal-Bench 2.x adapter — workspace, prompt, verifier', () => {
  it('prepare: pulls the prebuilt image, starts it as the session container, links the workdir; tests and the oracle stay out', async () => {
    const { sb, adapter, byId } = await loadTb();
    sb.imageWorkdirs.set('example.invalid/bench-fixture:hello-file', '/app');
    const ws = await adapter.prepare(byId['hello-file'], ctx());
    expect(sb.ops().slice(0, 5)).toEqual(['imagePresent', 'pullImage', 'createWorktree', 'startContainer', 'imageWorkdir']);
    expect(ws).toEqual({
      sessionId: '00000001-0000-4000-8000-000000000000',
      worktree: '/srv/coding-workspaces/worktrees/00000001-0000-4000-8000-000000000000',
      container: 'digby-code-00000001-000',
      image: 'example.invalid/bench-fixture:hello-file',
      taskWorkdir: '/app',
      workdirMode: 'link',
      notes: [],
    });
    expect(sb.started[0]).toMatchObject({ name: 'digby-code-00000001-000', network: 'bridge', cpus: 1, memoryMb: 2048, env: { FIXTURE_MODE: 'on' } });
    expect(sb.started[0].user).toBeUndefined();
    const setup = sb.execs()[0];
    expect(setup.opts.user).toBe('0');
    expect(setup.command).toContain(`SRC='/app'`);
    expect(setup.command).toContain('ln -s');
    expect(sb.ops()).not.toContain('copyIn');
    const prompt = adapter.buildPrompt(byId['hello-file'], ws);
    expect(prompt).toContain('Create the file `/app/hello.txt`');
    expect(prompt).toContain('is your worktree');
    expect(prompt).not.toMatch(/FIXTURE-TEST-MARKER|FIXTURE-SOLUTION-MARKER|test\.sh|solution/);
  });

  it('prepare: builds an image from environment/ (content-hashed tag) and falls back to shell mode when the workdir holds the workspace root', async () => {
    const { sb, adapter, byId } = await loadTb();
    sb.workspaceRoot = '/workspace/coding';
    const ws = await adapter.prepare(byId['offline-build'], ctx());
    const build = sb.calls.find((c) => c.op === 'buildImage')!;
    expect(build.args[0]).toMatch(/^digby-bench\/tb-offline-build:[0-9a-f]{12}$/);
    expect(build.args[1]).toBe(path.join(TB_DIR, 'offline-build', 'environment'));
    expect(sb.started[0]).toMatchObject({ network: 'none', user: 'agent', cpus: 2, memoryMb: 1024 });
    expect(ws.workdirMode).toBe('shell');
    expect(ws.notes[0]).toMatch(/contains the coding-workspace root/);
    expect(sb.execs()[0].command).not.toContain('ln -s');
    expect(sb.execs()[0].command).toContain('chmod -R a+rwX'); // non-root agent user
    const prompt = adapter.buildPrompt(byId['offline-build'], ws);
    expect(prompt).toContain('with run_command, using absolute paths under /workspace');
    expect(prompt).toContain('no network access');
    // A second prepare reuses the built image.
    await adapter.prepare(byId['offline-build'], ctx());
    expect(sb.calls.filter((c) => c.op === 'buildImage')).toHaveLength(1);
  });

  it('prepare: a failed setup tears the container down and throws', async () => {
    const { sb, adapter, byId } = await loadTb();
    sb.present.add('example.invalid/bench-fixture:hello-file');
    sb.execHook = (_c, cmd) => (cmd.includes('DIGBY_BENCH_MODE') ? { code: 3, stdout: '', stderr: 'cp: no space' } : undefined);
    await expect(adapter.prepare(byId['hello-file'], ctx())).rejects.toThrow(/workspace setup failed .*exit 3.*cp: no space/);
    expect(sb.removed).toEqual(['digby-code-00000001-000']);
    expect(sb.ops()).not.toContain('pullImage');
  });

  it('verify: uploads tests/ to /tests after the agent, runs test.sh as the verifier in the workdir, maps the reward', async () => {
    const { sb, adapter, byId } = await loadTb();
    const task = byId['hello-file'];
    const ws = await adapter.prepare(task, ctx());
    const v = await adapter.verify(task, ws, ctx());
    expect(v).toMatchObject({ kind: 'harbor-tests', canonical: true, status: 'passed', reward: 1 });
    const copy = sb.calls.find((c) => c.op === 'copyIn')!;
    expect(copy.args).toEqual([ws.container, `${path.join(TB_DIR, 'hello-file', 'tests')}${path.sep}.`, '/tests']);
    const run = sb.execs().find((e) => e.command === 'bash /tests/test.sh')!;
    expect(run.opts).toMatchObject({ user: '0', cwd: '/app', timeoutMs: 120_000 });
    sb.verifierWrites = () => ({ file: '/logs/verifier/reward.txt', content: '0' });
    expect(await adapter.verify(task, ws, ctx())).toMatchObject({ status: 'failed', reward: 0 });
    sb.verifierWrites = () => null;
    const none = await adapter.verify(task, ws, ctx());
    expect(none).toMatchObject({ status: 'error', reward: null });
    expect(none.detail).toMatch(/wrote no \/logs\/verifier\/reward\.txt or reward\.json/);
    const off = byId['offline-build'];
    const ws2 = await adapter.prepare(off, ctx());
    sb.verifierWrites = () => ({ file: '/logs/verifier/reward.json', content: '{"reward": 1}' });
    expect(await adapter.verify(off, ws2, ctx())).toMatchObject({ status: 'passed', reward: 1 });
    expect(sb.execs().filter((e) => e.command === 'bash /tests/test.sh').pop()!.opts).toMatchObject({ user: 'root', cwd: '/workspace', env: { FIXTURE_VERIFIER: 'yes' } });
    await adapter.cleanup(off, ws2);
    expect(sb.removed).toContain(ws2.container);
    expect(sb.removedWorktrees).toContain(ws2.worktree);
  });

  it('rewardVerdict: reward.json wins; binary pass at ≥ 1', () => {
    expect(rewardVerdict('{"reward": 1.0}', '0')).toEqual({ reward: 1, passed: true });
    expect(rewardVerdict('{"tests": 1, "lint": 0}', null)).toEqual({ reward: 0, passed: false });
    expect(rewardVerdict('0.5', null)).toEqual({ reward: 0.5, passed: false });
    expect(rewardVerdict(null, '1\n')).toEqual({ reward: 1, passed: true });
    expect(rewardVerdict('{"label": "x"}', null)).toEqual({ error: 'reward.json holds no numeric reward' });
    expect(rewardVerdict('{bad', null)).toEqual({ error: 'reward.json is not valid JSON' });
    expect(rewardVerdict(null, 'PASS')).toMatchObject({ error: expect.stringMatching(/not a number/) });
  });
});

// ── SWE-bench Verified ──────────────────────────────────────────────────────

function sweAdapter(over: Partial<ConstructorParameters<typeof SweBenchAdapter>[0]> = {}) {
  const sb = new FakeSandbox();
  const hostCalls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
  const hostRun: CommandRunner = async (cmd, args, opts) => { hostCalls.push({ cmd, args, cwd: opts?.cwd }); return { code: 0, stdout: '', stderr: '' }; };
  const adapter = new SweBenchAdapter({ sandbox: sb, hostRun, env: 'image', verifier: 'predictions', newSessionId: sequentialSessionIds(), ...over });
  return { sb, adapter, hostCalls };
}

describe('SWE-bench Verified adapter — loading', () => {
  it('loads instances: FAIL_TO_PASS / PASS_TO_PASS as JSON strings or lists', async () => {
    const { adapter } = sweAdapter();
    const { tasks, skipped } = await adapter.loadTasks(SWE_FILE);
    expect(skipped).toEqual([]);
    expect(tasks.map((t) => t.id)).toEqual(['example-org__toy-lib-1', 'example-org__toy-lib-2']);
    expect(tasks[0]).toMatchObject({ repo: 'example-org/toy-lib', baseCommit: '1'.repeat(40), failToPass: ['tests/test_add.py::test_add'], passToPass: ['tests/test_add.py::test_existing'], version: '1.0' });
    expect(tasks[1]).toMatchObject({ failToPass: ['tests/test_sub.py::test_sub'], passToPass: [], version: '1.1' });
    await expect(adapter.loadTasks(path.join(tmp, 'nope.jsonl'))).rejects.toThrow(/not found/);
  });

  it('rejects malformed instances with every problem listed', () => {
    const lines = [
      JSON.stringify({ instance_id: 'a__b-1', repo: 'a/b', base_commit: 'abc1234', problem_statement: 'p', FAIL_TO_PASS: '["t"]', PASS_TO_PASS: '[]' }),
      JSON.stringify({ instance_id: 'a__b-1', repo: 'a/b', base_commit: 'abc1234', problem_statement: 'p', FAIL_TO_PASS: '["t"]', PASS_TO_PASS: '[]' }),
      JSON.stringify({ instance_id: 'a__b-2', repo: 'nope', base_commit: 'xyz', problem_statement: '', FAIL_TO_PASS: '[]', PASS_TO_PASS: 'not json' }),
      '[1, 2]',
    ].join('\n');
    let err: any;
    try { parseSweInstances(lines, 'x.jsonl'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(BenchLoadError);
    expect(err.problems).toEqual([
      'line 2 (a__b-1): duplicate instance_id',
      expect.stringMatching(/^line 3 \(a__b-2\): repo must be "owner\/name"; base_commit must be a commit sha; problem_statement missing; FAIL_TO_PASS is empty; PASS_TO_PASS must be/),
      'line 4: not a JSON object',
    ]);
    expect(() => parseSweInstances('{"a": ', 'y.jsonl')).toThrow(/y\.jsonl line 1: not valid JSON/);
  });

  it('names the official instance image', () => {
    expect(sweInstanceImage('django__django-11099')).toBe('swebench/sweb.eval.x86_64.django_1776_django-11099:latest');
    expect(sweInstanceImage('Org__Repo-1', 'mirror.invalid/ns')).toBe('mirror.invalid/ns/sweb.eval.x86_64.org_1776_repo-1:latest');
  });
});

describe('SWE-bench Verified adapter — workspace, prompt, diff, verifiers', () => {
  async function prepared(over: Partial<ConstructorParameters<typeof SweBenchAdapter>[0]> = {}) {
    const s = sweAdapter(over);
    const { tasks } = await s.adapter.loadTasks(SWE_FILE);
    const task = tasks[0] as SweBenchTask;
    s.sb.headFor = () => task.baseCommit;
    const ws = await s.adapter.prepare(task, ctx());
    return { ...s, task, tasks, ws };
  }

  it('prepare (image env): pulls the instance image, links /testbed, activates the conda env, checks base_commit', async () => {
    const { sb, ws, task } = await prepared();
    expect(sb.calls[0]).toEqual({ op: 'imagePresent', args: ['swebench/sweb.eval.x86_64.example-org_1776_toy-lib-1:latest'] });
    expect(sb.ops()).toContain('pullImage');
    expect(ws).toMatchObject({ image: 'swebench/sweb.eval.x86_64.example-org_1776_toy-lib-1:latest', taskWorkdir: '/testbed', workdirMode: 'link', notes: [] });
    const setup = sb.execs()[0].command;
    expect(setup).toContain(`SRC='/testbed'`);
    expect(setup).toContain('conda activate testbed');
    expect(sb.execs()[1].command).toContain(`-C '${ws.worktree}' rev-parse HEAD`);
    expect(sb.execs().some((e) => e.command.includes('checkout'))).toBe(false);
    expect(task.testPatch).toContain('TEST-PATCH-MARKER');
    expect(sb.ops()).not.toContain('copyIn'); // nothing of the instance's tests reaches the container before verification
  });

  it('prepare: an image at another commit is checked out at base_commit', async () => {
    const s = sweAdapter();
    const { tasks } = await s.adapter.loadTasks(SWE_FILE);
    s.sb.headFor = () => 'f'.repeat(40);
    const ws = await s.adapter.prepare(tasks[0], ctx());
    expect(s.sb.execs().some((e) => e.command.includes(`checkout --quiet --detach '${'1'.repeat(40)}'`))).toBe(true);
    expect(ws.notes).toEqual([expect.stringMatching(/checked out base_commit/)]);
  });

  it('prepare (clone env): clones at base_commit on the host into the worktree; labelled non-canonical', async () => {
    const s = sweAdapter({ env: 'clone', cloneImage: 'python:3.11-fixture' });
    const { tasks } = await s.adapter.loadTasks(SWE_FILE);
    s.sb.headFor = () => tasks[0].baseCommit;
    const ws = await s.adapter.prepare(tasks[0], ctx());
    expect(s.hostCalls.map((c) => [c.cmd, ...c.args])).toEqual([
      ['git', 'clone', '--quiet', 'https://github.com/example-org/toy-lib.git', ws.worktree],
      ['git', '-C', ws.worktree, 'checkout', '--quiet', '--detach', '1'.repeat(40)],
    ]);
    expect(ws).toMatchObject({ image: 'python:3.11-fixture', taskWorkdir: ws.worktree, workdirMode: 'link' });
    expect(ws.notes[0]).toMatch(/non-canonical environment/);
    expect(s.adapter.describe().environment).toMatch(/NON-CANONICAL/);
    expect(s.adapter.buildPrompt(tasks[0], ws)).toContain('dependencies are NOT installed');
  });

  it('the prompt carries the problem statement only — never hints, test_patch or the gold patch', async () => {
    const { adapter, task, ws } = await prepared();
    const p = adapter.buildPrompt(task, ws);
    expect(p).toContain('`toy_lib.add(2, 2)` returns 5 instead of 4.');
    expect(p).toContain('example-org/toy-lib');
    expect(p).toContain('conda env "testbed"');
    expect(p).not.toMatch(/HINTS-MARKER|TEST-PATCH-MARKER|GOLD-PATCH-MARKER|FAIL_TO_PASS|test_add/);
  });

  it('collect: the working-tree diff against base_commit (untracked included, .digby excluded) → patch file + predictions (deduped on retry)', async () => {
    const { sb, adapter, task, ws } = await prepared();
    sb.diffFor = () => 'diff --git a/toy_lib.py b/toy_lib.py\n-    return a + b + 1\n+    return a + b\n';
    const c = await adapter.collect(task, ws, ctx());
    const cmd = sb.execs().pop()!.command;
    expect(cmd).toContain('add -A -N');
    expect(cmd).toContain(`diff --binary --no-color --no-ext-diff '${task.baseCommit}' -- . ':(exclude).digby'`);
    expect(c).toMatchObject({ patchBytes: Buffer.byteLength(sb.diffFor('')), patchFile: path.join('patches', 'glm-5.3', 'example-org__toy-lib-1.diff'), predictions: 'predictions-glm-5.3.jsonl' });
    await adapter.collect(task, ws, ctx());
    const preds = fs.readFileSync(path.join(tmp, 'predictions-glm-5.3.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(preds).toEqual([{ instance_id: task.id, model_name_or_path: 'digby-glm-5.3', model_patch: sb.diffFor('') }]);
    upsertPrediction(path.join(tmp, 'predictions-glm-5.3.jsonl'), { instance_id: 'other', model_name_or_path: 'digby-glm-5.3', model_patch: 'x' });
    expect(fs.readFileSync(path.join(tmp, 'predictions-glm-5.3.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('verify (predictions, default): pending for the official harness; an empty patch fails at once', async () => {
    const { adapter, task, ws } = await prepared();
    expect(await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n', predictions: 'predictions-glm-5.3.jsonl' }))
      .toMatchObject({ kind: 'swebench-predictions', status: 'pending', canonical: true });
    expect(await adapter.verify(task, ws, ctx(), { patch: '  \n' })).toMatchObject({ status: 'failed', detail: expect.stringMatching(/empty patch/) });
  });

  it('verify (harness): runs the official harness command per instance and reads its report.json', async () => {
    const { adapter, task, ws, hostCalls } = await prepared({ verifier: 'harness', harnessCmd: 'swebench-fixture {dataset} {predictions} {instance_id} {run_id} {model}' });
    const runDir = path.join(tmp, 'harness', 'logs', 'run_evaluation', 'digby-run-fixture-glm-5.3', 'digby-glm-5.3', task.id);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify({ [task.id]: { resolved: true, patch_successfully_applied: true } }));
    const v = await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n' });
    expect(v).toMatchObject({ kind: 'swebench-harness', status: 'passed', canonical: true });
    expect(hostCalls[0].cmd).toBe('bash');
    expect(hostCalls[0].args[1]).toBe(`swebench-fixture 'princeton-nlp/SWE-bench_Verified' '${path.join(tmp, 'harness', `${task.id}.glm-5.3.jsonl`)}' '${task.id}' 'digby-run-fixture-glm-5.3' 'digby-glm-5.3'`);
    expect(hostCalls[0].cwd).toBe(path.join(tmp, 'harness'));
    fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify({ [task.id]: { resolved: false } }));
    expect(await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n' })).toMatchObject({ status: 'failed' });
    fs.rmSync(path.join(runDir, 'report.json'));
    expect(await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n' })).toMatchObject({ status: 'error', detail: expect.stringMatching(/wrote no report/) });
  });

  it('verify (local): NON-CANONICAL — resets the test files, applies test_patch, runs FAIL_TO_PASS then PASS_TO_PASS', async () => {
    const { sb, adapter, task, ws } = await prepared({ verifier: 'local' });
    const v = await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n' });
    expect(v).toMatchObject({ kind: 'swebench-local-noncanonical', canonical: false, status: 'passed' });
    expect(v.detail).toMatch(/NON-CANONICAL/);
    expect(sb.calls.find((c) => c.op === 'copyIn')!.args[2]).toBe('/tmp/digby-test.patch');
    const cmds = sb.execs().map((e) => e.command);
    expect(cmds.some((c) => c.includes(`checkout --quiet '${task.baseCommit}' -- 'tests/test_add.py'`) && c.includes('apply --whitespace=nowarn /tmp/digby-test.patch'))).toBe(true);
    expect(cmds.some((c) => c.endsWith(`python -m pytest -rA 'tests/test_add.py::test_add'`))).toBe(true);
    expect(cmds.some((c) => c.endsWith(`python -m pytest -rA 'tests/test_add.py::test_existing'`))).toBe(true);
    sb.execHook = (_c, cmd) => (cmd.includes("'tests/test_add.py::test_add'") ? { code: 1, stdout: '', stderr: 'assert 5 == 4' } : undefined);
    expect(await adapter.verify(task, ws, ctx(), { patch: 'diff --git a/x b/x\n' })).toMatchObject({ status: 'failed', detail: expect.stringMatching(/FAIL_TO_PASS exit 1/) });
    expect(fs.existsSync(path.join(tmp, 'tmp', `${task.id}.glm-5.3.test.patch`))).toBe(false); // the host copy is removed
  });

  it('helpers: diff file list, template filling, harness verdicts', () => {
    expect(diffFiles('diff --git a/a.py b/a.py\n+x\ndiff --git a/t/b.py b/t/b.py\n')).toEqual(['a.py', 't/b.py']);
    expect(fillTemplate('run {a} {b}', { a: "'x'", b: 'y' })).toBe("run 'x' y");
    expect(() => fillTemplate('run {nope}', {})).toThrow(/unknown placeholder \{nope\}/);
    const summary = { resolved_ids: ['r'], unresolved_ids: ['u'], empty_patch_ids: ['e'], error_ids: ['x'] };
    expect(['r', 'u', 'e', 'x', 'missing'].map((id) => harnessVerdict(summary, id))).toEqual(['passed', 'failed', 'failed', 'error', null]);
    expect(harnessVerdict({ i: { resolved: false } }, 'i')).toBe('failed');
  });
});
