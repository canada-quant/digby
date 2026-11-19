/**
 * ENG-13 — the per-session server lifecycle (lsp/session.ts) against the fake
 * server: one server per (session, language) even under concurrent calls,
 * clean "not available" degradation (binary missing, spawn refused, startup
 * timeout, switched off) without re-spawning, idle shutdown, release at run
 * end, the process-wide cap, restart after a crash, the plan-mode pin of the
 * bundled TypeScript, and the post-edit "new errors" pass (only when a server
 * already runs; capped; bounded wait).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { acquireLspSession, lspSessionFor, runningLspServerCount, __resetLspSessionsForTests, LspSession, type LspEnvironment } from './session';
import { fakeSpawner, exited, type FakeLspEnv } from './__fixtures__/fake-lsp';

let WT = '';
let logFile = '';
const readLog = async () => (await fs.readFile(logFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const until = async (cond: () => Promise<boolean> | boolean, ms = 3_000) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeEach(async () => {
  delete process.env.LSP_DISABLED;
  delete process.env.LSP_MAX_SERVERS;
  WT = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-lsp-session-'));
  logFile = `${WT}.log`;
  await fs.writeFile(path.join(WT, 'a.ts'), 'export function greet() {\n  return 1;\n}\n', 'utf8');
  await fs.writeFile(path.join(WT, 'b.py'), 'def greet():\n    return 1\n', 'utf8');
});
afterEach(async () => {
  await __resetLspSessionsForTests();
  delete process.env.LSP_DISABLED;
  delete process.env.LSP_MAX_SERVERS;
  await fs.rm(WT, { recursive: true, force: true });
  await fs.rm(logFile, { force: true });
});

function envWith(spawn: LspEnvironment['spawn'], over: Partial<LspEnvironment> = {}): LspEnvironment {
  return { sessionId: `s-${path.basename(WT)}`, worktree: WT, spawn, ...over };
}
const fake = (env: FakeLspEnv = {}) => fakeSpawner({ FAKE_LSP_LOG: logFile, ...env });

describe('starting servers', () => {
  it('concurrent first calls start ONE server per language; initialize carries the worktree root', async () => {
    const spawn = fake();
    const s = new LspSession(envWith(spawn));
    const [a, b] = await Promise.all([s.ensure('typescript', { allowRepoCode: true }), s.ensure('typescript', { allowRepoCode: true })]);
    expect(a.ok && b.ok && a.server === b.server).toBe(true);
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0].spec).toMatchObject({ command: 'typescript-language-server', args: ['--stdio'] });
    expect(spawn.calls[0].spec.initializationOptions).toMatchObject({ disableAutomaticTypingAcquisition: true });
    const py = await s.ensure('python', { allowRepoCode: true });
    expect(py.ok).toBe(true);
    expect(spawn.calls.map((c) => c.spec.command)).toEqual(['typescript-language-server', 'pyright-langserver']);
    expect(s.servers()).toHaveLength(2);
    expect((await readLog()).filter((l) => l === 'initialize')).toHaveLength(2);
    expect(await readLog()).toContain('init-processId null'); // across a container boundary our pid means nothing
    await s.close();
  });

  it('a missing binary answers "language server not available for <lang>" and is not re-spawned on the next call', async () => {
    const spawn = fake({ FAKE_LSP_BEHAVIOR: 'exit-127' });
    const s = new LspSession(envWith(spawn));
    const r1 = await s.ensure('typescript', { allowRepoCode: true });
    expect(r1).toEqual({ ok: false, reason: 'language server not available for typescript (typescript-language-server is not installed in this session\'s sandbox) — continue with grep / read_file / verify.' });
    const r2 = await s.ensure('typescript', { allowRepoCode: true });
    expect(r2).toEqual(r1);
    expect(spawn.calls).toHaveLength(1);
  });

  it('a missing binary reads as "not installed" even when the initialize write hits EPIPE before the exit lands', async () => {
    const { EventEmitter } = require('events');
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => true;
    proc.stdin = Object.assign(new EventEmitter(), {
      write: (_b: Buffer, cb?: (e?: Error | null) => void) => {
        setImmediate(() => cb?.(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
        setTimeout(() => proc.emit('exit', 127, null), 40);
        return false;
      },
      end: () => undefined,
    });
    const s = new LspSession(envWith(async () => ({ ok: true as const, proc })));
    expect(await s.ensure('python', { allowRepoCode: true })).toEqual({ ok: false, reason: 'language server not available for python (pyright-langserver is not installed in this session\'s sandbox) — continue with grep / read_file / verify.' });
  });

  it('a refused spawn and LSP_DISABLED both degrade to the same sentence', async () => {
    const refused = new LspSession(envWith(async () => ({ ok: false as const, reason: 'the session container is unavailable' })));
    expect(await refused.ensure('python', { allowRepoCode: true })).toEqual({ ok: false, reason: 'language server not available for python (the session container is unavailable) — continue with grep / read_file / verify.' });
    process.env.LSP_DISABLED = '1';
    const spawn = fake();
    const off = new LspSession(envWith(spawn));
    expect(await off.ensure('typescript', { allowRepoCode: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/^language server not available for typescript \(language servers are switched off/) });
    expect(spawn.calls).toHaveLength(0);
  });

  it('a server that never answers initialize hits the startup timeout and is killed', async () => {
    const spawn = fake({ FAKE_LSP_BEHAVIOR: 'hang-initialize' });
    const s = new LspSession(envWith(spawn), { startupTimeoutMs: 300 });
    const t0 = Date.now();
    const r = await s.ensure('typescript', { allowRepoCode: true });
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/^language server not available for typescript \(typescript language server did not answer initialize within 0\.3s/);
    await exited(spawn.procs[0]);
  });

  it('a crashed server is forgotten and the next call starts a fresh one', async () => {
    const spawn = fake();
    const s = new LspSession(envWith(spawn));
    const r = await s.ensure('typescript', { allowRepoCode: true });
    expect(r.ok).toBe(true);
    spawn.procs[0].kill('SIGKILL');
    await exited(spawn.procs[0]);
    await until(() => s.running('typescript') === null);
    const again = await s.ensure('typescript', { allowRepoCode: true });
    expect(again.ok).toBe(true);
    expect(spawn.calls).toHaveLength(2);
    await s.close();
  });
});

describe('lifecycle', () => {
  it('an idle server shuts itself down (shutdown → exit)', async () => {
    const spawn = fake();
    const s = new LspSession(envWith(spawn), { idleMs: 150 });
    expect((await s.ensure('typescript', { allowRepoCode: true })).ok).toBe(true);
    await exited(spawn.procs[0]);
    expect(spawn.procs[0].exitCode).toBe(0); // the graceful path, not a kill
    expect(s.running('typescript')).toBeNull();
    const log = await readLog();
    expect(log).toContain('shutdown');
    expect(log).toContain('exit');
  });

  it('the run\'s hold: workers share the session; the LAST release shuts every server down', async () => {
    const spawn = fake();
    const env = envWith(spawn);
    const top = acquireLspSession(env);
    const worker = acquireLspSession(env);
    expect(worker.session).toBe(top.session);
    expect((await top.session.ensure('typescript', { allowRepoCode: true })).ok).toBe(true);
    await worker.release();
    expect(top.session.running('typescript')).not.toBeNull();
    await worker.release(); // idempotent
    expect(lspSessionFor(env.sessionId)).toBe(top.session);
    await top.release();
    await exited(spawn.procs[0]);
    expect(lspSessionFor(env.sessionId)).toBeUndefined();
    expect(runningLspServerCount()).toBe(0);
    // a new run gets a fresh session
    const next = acquireLspSession(env);
    expect(next.session).not.toBe(top.session);
    await next.release();
  });

  it('the process-wide cap stops the least recently used server first', async () => {
    process.env.LSP_MAX_SERVERS = '1';
    const spawnA = fake();
    const spawnB = fake();
    const a = acquireLspSession({ sessionId: 'cap-a', worktree: WT, spawn: spawnA });
    const b = acquireLspSession({ sessionId: 'cap-b', worktree: WT, spawn: spawnB });
    expect((await a.session.ensure('typescript', { allowRepoCode: true })).ok).toBe(true);
    expect((await b.session.ensure('typescript', { allowRepoCode: true })).ok).toBe(true);
    await exited(spawnA.procs[0]);
    expect(a.session.running('typescript')).toBeNull();
    expect(runningLspServerCount()).toBe(1);
    await a.release();
    await b.release();
  });

  it('plan mode never runs the repository\'s own TypeScript: a server using it restarts on the bundled one', async () => {
    await fs.mkdir(path.join(WT, 'node_modules/typescript/lib'), { recursive: true });
    const repoTs = path.join(WT, 'node_modules/typescript/lib/tsserver.js');
    await fs.writeFile(repoTs, '// repo tsserver', 'utf8');
    const spawn = fake();
    const s = new LspSession(envWith(spawn, { bundledTsserverPath: '/opt/digby-lsp/node_modules/typescript/lib/tsserver.js' }));
    const auto = await s.ensure('typescript', { allowRepoCode: true });
    expect(auto.ok && auto.server.usesRepoTypescript).toBe(true);
    expect(spawn.calls[0].spec.tsserverPath).toBe(repoTs);
    const plan = await s.ensure('typescript', { allowRepoCode: false });
    expect(plan.ok && plan.server.usesRepoTypescript).toBe(false);
    expect(spawn.calls).toHaveLength(2);
    expect(spawn.calls[1].spec.initializationOptions).toMatchObject({ tsserver: { path: '/opt/digby-lsp/node_modules/typescript/lib/tsserver.js' } });
    await exited(spawn.procs[0]);
    // the bundled server is fine for a later auto run too (no restart churn)
    const later = await s.ensure('typescript', { allowRepoCode: true });
    expect(later.ok && later.server).toBe(plan.ok && plan.server);
    expect(spawn.calls).toHaveLength(2);
    // no bundled TypeScript known → plan mode refuses rather than run repo code
    const s2 = new LspSession(envWith(fake()));
    expect(await s2.ensure('typescript', { allowRepoCode: false })).toMatchObject({ ok: false, reason: expect.stringMatching(/plan mode: the repository's own TypeScript would run/) });
    await s.close();
  });
});

describe('documents and the post-edit pass', () => {
  it('noteRead opens a file only on a RUNNING server; afterEdits with no server answers \'\' and starts nothing', async () => {
    const spawn = fake();
    const s = new LspSession(envWith(spawn));
    s.noteRead('a.ts', 'x');
    expect(await s.afterEdits(['a.ts'])).toBe('');
    expect(spawn.calls).toHaveLength(0);
    await s.ensure('typescript', { allowRepoCode: true });
    s.noteRead('a.ts', await fs.readFile(path.join(WT, 'a.ts'), 'utf8'));
    s.noteRead('b.py', 'def x(): pass\n'); // no python server running — ignored
    await until(async () => (await readLog()).some((l) => l.startsWith('textDocument/didOpen') && l.includes('a.ts')));
    expect((await readLog()).some((l) => l.includes('b.py'))).toBe(false);
    await s.close();
  });

  it('afterEdits reports only NEW errors (not warnings, not ones the file already had), capped', async () => {
    const spawn = fake();
    const s = new LspSession(envWith(spawn));
    await s.ensure('typescript', { allowRepoCode: true });
    const file = path.join(WT, 'a.ts');
    await fs.writeFile(file, 'const a = 1; // ERROR_HERE:old\n', 'utf8');
    // first edit: the file was never open — every error counts as new
    expect(await s.afterEdits(['a.ts'])).toBe('[language server] 1 new error after this edit:\n  a.ts:1:17 error fake error: old [fake E1]');
    // add a warning and a different error: only the new error is reported
    await fs.writeFile(file, 'const a = 1; // ERROR_HERE:old\nWARN_HERE\nconst 😀 = 2; ERROR_HERE:fresh\n', 'utf8');
    expect(await s.afterEdits(['a.ts'])).toBe('[language server] 1 new error after this edit:\n  a.ts:3:14 error fake error: fresh [fake E1]'); // column 14: the emoji is one character (two UTF-16 units)
    // seven new errors: five shown + the rest counted
    await fs.writeFile(file, ['ERROR_HERE:old', ...Array.from({ length: 7 }, (_, i) => `ERROR_HERE:n${i}`)].join('\n'), 'utf8');
    const capped = await s.afterEdits(['a.ts']);
    expect(capped.split('\n')[0]).toBe('[language server] 7 new errors after this edit:');
    expect(capped.split('\n')).toHaveLength(1 + 5 + 1);
    expect(capped).toContain('… (+2 more — lsp_diagnostics lists them)');
    // fixing errors produces no note
    await fs.writeFile(file, 'const a = 1;\n', 'utf8');
    expect(await s.afterEdits(['a.ts'])).toBe('');
    expect(s.touchedFiles()).toEqual([]); // afterEdits does not track — noteEdit does
    s.noteEdit('a.ts');
    s.noteEdit('README.md');
    expect(s.touchedFiles()).toEqual(['a.ts']);
    await s.close();
  });

  it('never waits much past the bound when the server sends nothing', async () => {
    const spawn = fake({ FAKE_LSP_BEHAVIOR: 'no-diagnostics' });
    const s = new LspSession(envWith(spawn));
    await s.ensure('typescript', { allowRepoCode: true });
    await fs.writeFile(path.join(WT, 'a.ts'), 'ERROR_HERE\n', 'utf8');
    const t0 = Date.now();
    expect(await s.afterEdits(['a.ts'], 300)).toBe('');
    const ms = Date.now() - t0;
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(1_500);
    await s.close();
  });
});
