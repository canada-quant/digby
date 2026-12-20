/**
 * ENG-13 — how a server process starts (lsp/transport.ts): the start script
 * (sandbox PATH, binary check → exit 127 + marker, in-sandbox pid marker,
 * exec), the local transport end to end (a real `bash -c` start script running
 * the fake server, killed by process group), the container transport's docker
 * exec argv, and the fail-closed refusal when container mode has no container.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createLspSpawner, lspStartScript, lspKillInsideScript, lspHostEnv } from './transport';
import { LspSession, __resetLspSessionsForTests } from './session';
import { FAKE_LSP_SERVER } from './__fixtures__/fake-lsp';

let WT = '';
beforeEach(async () => {
  WT = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-lsp-transport-'));
  await fs.writeFile(path.join(WT, 'a.ts'), 'export function greet() {}\ngreet();\n', 'utf8');
});
afterEach(async () => {
  await __resetLspSessionsForTests();
  await fs.rm(WT, { recursive: true, force: true });
});

describe('lspStartScript', () => {
  it('puts the session user-bin dirs on PATH, checks the binary, prints the pid, then execs (every word quoted)', () => {
    expect(lspStartScript('typescript-language-server', ['--stdio'])).toBe(
      'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH"; '
      + "command -v 'typescript-language-server' >/dev/null 2>&1 || { echo __DIGBY_LSP_MISSING__ >&2; exit 127; }; "
      + 'echo "__DIGBY_LSP_PID__ $$" >&2; '
      + "exec 'typescript-language-server' '--stdio'",
    );
    expect(lspStartScript("we'ird", [])).toContain("'we'\\''ird'");
  });
  it('the in-sandbox kill script only ever targets a real pid', () => {
    expect(lspKillInsideScript(4242)).toBe('pkill -TERM -P 4242 2>/dev/null; kill -TERM 4242 2>/dev/null; sleep 1; pkill -KILL -P 4242 2>/dev/null; kill -KILL 4242 2>/dev/null; true');
    expect(lspKillInsideScript(1)).toBe('true');
    expect(lspKillInsideScript(Number.NaN)).toBe('true');
  });
  it('the host env carries no secrets and keeps caches out of the worktree', () => {
    const env = lspHostEnv();
    expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'NODE_ENV', 'PATH']);
    expect(env.HOME).toBe(path.join(os.tmpdir(), 'digby-lsp-home'));
  });
});

describe('local transport (bash on the host)', () => {
  const local = () => createLspSpawner({ useContainer: () => false, containerMode: () => false, interactiveExecArgv: () => { throw new Error('not in local mode'); } });

  it('runs the real start script: the server answers, and a missing binary reads as "not installed"', async () => {
    const spawn = local();
    // A spawner wrapper that swaps the spec for `node <fake server>` but keeps the REAL start script + local transport.
    const s = new LspSession({ sessionId: 'transport-1', worktree: WT, spawn: (req) => spawn({ ...req, spec: { ...req.spec, command: process.execPath, args: [FAKE_LSP_SERVER] } }) });
    const r = await s.ensure('typescript', { allowRepoCode: true });
    expect(r.ok).toBe(true);
    const missing = new LspSession({ sessionId: 'transport-2', worktree: WT, spawn: (req) => spawn({ ...req, spec: { ...req.spec, command: 'digby-no-such-language-server' } }) });
    expect(await missing.ensure('python', { allowRepoCode: true })).toEqual({ ok: false, reason: "language server not available for python (pyright-langserver is not installed in this session's sandbox) — continue with grep / read_file / verify." });
    await s.close();
  });

  it('a server that ignores shutdown is killed with its whole process group', async () => {
    const spawn = local();
    let child: any;
    const s = new LspSession({
      sessionId: 'transport-3', worktree: WT,
      spawn: async (req) => {
        const res = await spawn({ ...req, spec: { ...req.spec, command: process.execPath, args: [FAKE_LSP_SERVER] } });
        if (res.ok) child = res.proc;
        return res;
      },
    });
    const r = await s.ensure('typescript', { allowRepoCode: true });
    expect(r.ok).toBe(true);
    expect(typeof child.pid).toBe('number');
    if (r.ok) r.server.killNow();
    await new Promise<void>((res) => child.on('exit', () => res()));
    expect(() => process.kill(-child.pid, 0)).toThrow(); // the group is gone
  });
});

describe('container transport', () => {
  it('spawns `docker` with the exec argv for the session target', async () => {
    const calls: any[] = [];
    const spawnImpl: any = (cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, opts });
      return { stdin: null, stdout: null, stderr: null, kill: () => true, on: () => undefined };
    };
    const spawner = createLspSpawner({
      useContainer: () => true,
      containerMode: () => true,
      interactiveExecArgv: (sid, cwd, argv) => ['exec', '-i', '-w', cwd, `digby-code-${sid}`, ...argv],
      spawnImpl,
    });
    const res = await spawner({ sessionId: 's1', worktree: '/wt', spec: { language: 'python', command: 'pyright-langserver', args: ['--stdio'] } });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe('docker');
    expect(calls[0].args.slice(0, 7)).toEqual(['exec', '-i', '-w', '/wt', 'digby-code-s1', 'bash', '-c']);
    expect(calls[0].args[7]).toBe(lspStartScript('pyright-langserver', ['--stdio']));
    expect(calls[0].opts.env).toBeUndefined(); // no host env (and no credentials) crosses into the container
  });

  it('container mode with no container refuses instead of running on the backend host', async () => {
    const spawnImpl = jest.fn();
    const spawner = createLspSpawner({ useContainer: () => false, containerMode: () => true, interactiveExecArgv: () => [], spawnImpl: spawnImpl as any });
    const res = await spawner({ sessionId: 's1', worktree: '/wt', spec: { language: 'typescript', command: 'typescript-language-server', args: ['--stdio'] } });
    expect(res).toEqual({ ok: false, reason: 'the session container is unavailable, and language servers never run on the backend host in container mode' });
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});
