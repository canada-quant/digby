/**
 * ENG-11 — the `remote` target and the digby-runner/1 protocol.
 *  1. the client against a FAKE runner (bearer, protocol check, NDJSON exec
 *     stream, 409 refusals, the framed exec body);
 *  2. end to end against the REFERENCE runner (scripts/digby-runner/digby-runner.mjs),
 *     started on loopback: workspace open, sync, commands, files endpoints,
 *     network-off through an unprivileged network namespace (when this kernel
 *     allows one), auth refusal.
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { ndjsonDecoder, RemoteRunnerWorkspace, runnerInfo, validateRunnerConfig, RUNNER_EXEC_CONTENT_TYPE } from './remote-runner';
import { forgetTreeSyncState } from './tree-sync';

const SID = 'r1r2r3r4-0000-4000-8000-000000000001';
const TOKEN = 'runner-token-for-tests-0123456789abcdef';
const RUNNER = path.resolve(__dirname, '../../../../../../scripts/digby-runner/digby-runner.mjs');

describe('protocol client', () => {
  it('validates the URL (https, or http on loopback only, no userinfo)', () => {
    expect(validateRunnerConfig({ url: 'https://b300.corp:8443' })).toEqual([]);
    expect(validateRunnerConfig({ url: 'http://127.0.0.1:8443' })).toEqual([]);
    expect(validateRunnerConfig({ url: 'http://b300.corp:8443' }).join()).toMatch(/https/);
    expect(validateRunnerConfig({ url: 'https://u:p@b300:8443' }).join()).toMatch(/credentials/);
  });

  it('parses NDJSON split across chunks', () => {
    const got: any[] = [];
    const d = ndjsonDecoder((o) => got.push(o));
    d(Buffer.from('{"t":"o","d":"aGk="}\n{"t":"x",'));
    d(Buffer.from('"code":0,"timedOut":false}\n'));
    expect(got).toEqual([{ t: 'o', d: 'aGk=' }, { t: 'x', code: 0, timedOut: false }]);
  });

  it('speaks to a fake runner: bearer on every call, the framed exec body, posture in the query', async () => {
    const seen: Array<{ method: string; url: string; auth?: string; type?: string; body: Buffer }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, type: req.headers['content-type'], body });
        if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); res.end('{"error":"unauthorized"}'); return; }
        if (req.url === '/v1/info') { res.end(JSON.stringify({ protocol: 'digby-runner/1', name: 'fake', version: '0', capabilities: { networkOff: false, runtimes: [], persistentDisk: true } })); return; }
        res.writeHead(404); res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const info = await runnerInfo({ url }, TOKEN);
    expect(info.capabilities).toEqual({ networkOff: false, runtimes: [], persistentDisk: true, interactive: false });
    await expect(runnerInfo({ url }, 'wrong')).rejects.toThrow(/refused the token/);
    // a network-off session refuses on a runner that cannot enforce it — before any exec
    const ws = new RemoteRunnerWorkspace({ sessionId: SID, worktree: '/nonexistent', targetId: 'r1', config: { url }, secrets: { token: TOKEN }, spec: { kind: 'remote', targetId: 'r1', network: 'off', runtime: null } });
    expect(await ws.ensure()).toBe(false);
    expect(ws.unavailableReason()).toMatch(/cannot enforce network-off/);
    expect(seen.every((s) => s.url === '/v1/info')).toBe(true);
    // the exec body framing the client sends
    const wsOn = new RemoteRunnerWorkspace({ sessionId: SID, worktree: '/nonexistent', targetId: 'r1', config: { url }, secrets: { token: TOKEN }, spec: { kind: 'remote', targetId: 'r1', network: 'on', runtime: null } });
    await wsOn.ensure(); // POST /v1/workspaces/:id → 404 here
    expect(wsOn.unavailableReason()).toMatch(/could not open the session checkout \(HTTP 404\)/);
    const t = (wsOn as any).transport();
    await t.run('echo hi', Buffer.from('DATA'), { timeoutMs: 5000 });
    const exec = seen[seen.length - 1];
    expect(exec.method).toBe('POST');
    expect(exec.url).toBe(`/v1/workspaces/${SID}/exec?timeoutMs=5000&network=on`);
    expect(exec.type).toBe(RUNNER_EXEC_CONTENT_TYPE);
    expect(exec.body.toString()).toBe('0000000007echo hiDATA');
    expect(seen.every((s) => s.auth === `Bearer ${TOKEN}` || s.auth === 'Bearer wrong')).toBe(true);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe('the reference runner (scripts/digby-runner/digby-runner.mjs)', () => {
  let tmp: string; let worktree: string; let root: string; let child: ChildProcess; let url: string;
  const canUnshare = spawnSync('unshare', ['--net', '--map-root-user', '--', 'true']).status === 0;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-runner-'));
    root = path.join(tmp, 'root');
    child = spawn(process.execPath, [RUNNER], {
      env: { PATH: process.env.PATH, DIGBY_RUNNER_TOKEN: TOKEN, DIGBY_RUNNER_ROOT: root, DIGBY_RUNNER_HOST: '127.0.0.1', DIGBY_RUNNER_PORT: '0', DIGBY_RUNNER_NAME: 'test-runner' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    url = await new Promise<string>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`runner did not start: ${out}`)), 10_000);
      child.stdout!.on('data', (b) => { out += b.toString(); const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.once('exit', (c) => { clearTimeout(timer); reject(new Error(`runner exited ${c}`)); });
    });
  });
  afterAll(async () => {
    const gone = new Promise((r) => child.once('close', r));
    child.kill('SIGKILL');
    await gone;
    await fs.rm(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    worktree = path.join(tmp, `wt-${Date.now()}`);
    await fs.mkdir(worktree);
    await fs.writeFile(path.join(worktree, 'train.py'), 'print("epoch 1")\n');
    forgetTreeSyncState(`remote:r1:${SID}`);
  });

  const make = (network: 'on' | 'off' = 'on', runtime: string | null = null) => new RemoteRunnerWorkspace({
    sessionId: SID, worktree, targetId: 'r1', config: { url }, secrets: { token: TOKEN },
    spec: { kind: 'remote', targetId: 'r1', targetName: 'B300', network, runtime },
  });

  it('refuses a bad token and a missing runtime', async () => {
    const bad = new RemoteRunnerWorkspace({ sessionId: SID, worktree, targetId: 'r1', config: { url }, secrets: { token: 'nope-nope-nope-nope-nope-nope-nope' }, spec: { kind: 'remote', targetId: 'r1', network: 'on', runtime: null } });
    expect(await bad.ensure()).toBe(false);
    expect(bad.unavailableReason()).toMatch(/refused the token/);
    const rt = make('on', 'runsc');
    expect(await rt.ensure()).toBe(false);
    expect(rt.unavailableReason()).toMatch(/does not offer the sandbox runtime "runsc"/);
  });

  it('opens the checkout, syncs, runs commands, syncs back, translates paths', async () => {
    const ws = make();
    const ok = await ws.ensure();
    expect(ws.unavailableReason()).toBeNull();
    expect(ok).toBe(true);
    const remoteDir = path.join(root, 'workspaces', SID);
    expect(await fs.readFile(path.join(remoteDir, 'train.py'), 'utf8')).toBe('print("epoch 1")\n');
    const r = await ws.exec('python3 train.py > log.txt; cat log.txt; pwd');
    expect(r.stdout).toBe(`epoch 1\n${worktree}\n`);
    expect(await fs.readFile(path.join(worktree, 'log.txt'), 'utf8')).toBe('epoch 1\n');
    expect((await ws.exec('exit 9')).stderr).toBe('\n[exit: 9]');
    // files endpoints
    expect((await ws.readRemoteFile('log.txt'))?.toString()).toBe('epoch 1\n');
    expect(await ws.writeRemoteFile('notes/a.txt', Buffer.from('x'))).toBe(true);
    expect(await ws.readRemoteFile('../../etc/passwd')).toBeNull();
    await ws.release();
  });

  (canUnshare ? it : it.skip)('network-off runs the command in a network namespace with only loopback', async () => {
    const ws = make('off');
    const ok = await ws.ensure();
    expect(ws.unavailableReason()).toBeNull();
    expect(ok).toBe(true);
    const r = await ws.exec("awk -F: 'NR>2 {gsub(/ /, \"\", $1); print $1}' /proc/net/dev");
    expect(r.stdout.trim()).toBe('lo');
    expect(ws.shellPrefix()).toContain('DIGBY_NETWORK=off');
  });
});
