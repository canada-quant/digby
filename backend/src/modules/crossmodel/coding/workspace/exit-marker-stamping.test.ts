/**
 * The exit marker every exec backend stamps on a command that did not exit 0
 * (see ../exit-marker.ts). A command the harness killed at its timeout must be
 * stamped with a NUMERIC code (124, " — timed out" after it) — a non-numeric
 * placeholder used to slip past run_command's numeric parse and read as OK —
 * and a command whose exit code was lost must never be stamped 0.
 *
 * Covers the host backend (execOnHost + its streamed twin, real bash), the
 * shared remote base (ssh / kubernetes / remote runner) through a fake
 * transport, and the local-checkout client.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { execOnHost, execOnHostStreamed } from './local';
import { SyncedRemoteWorkspace, type RemoteRunResult, type RemoteTransport } from './remote-base';
import { forgetTreeSyncState } from './tree-sync';
import { ClientWorkspace } from '../client-workspace';

const TAIL = (s: string) => s.trimEnd().split('\n').pop();

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'exit-stamp-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('host backend (workspace/local.ts)', () => {
  it('execOnHost: a command killed at the timeout is stamped [exit: 124 — timed out]', async () => {
    const r = await execOnHost('echo started >&2; sleep 5', dir, 300);
    expect(r.stderr).toContain('started');
    expect(TAIL(r.stderr)).toBe('[exit: 124 — timed out]');
  });

  it('execOnHostStreamed: the same timeout kill is stamped [exit: 124 — timed out]', async () => {
    const r = await execOnHostStreamed('sleep 5', dir, 300, undefined, undefined, { onStdout: () => {} });
    expect(TAIL(r.stderr)).toBe('[exit: 124 — timed out]');
  });

  it('controls: exit 0 stamps nothing; a real non-zero exit stamps its own code', async () => {
    expect((await execOnHost('echo ok', dir, 10_000)).stderr).toBe('');
    expect(TAIL((await execOnHost('exit 3', dir, 10_000)).stderr)).toBe('[exit: 3]');
    expect(TAIL((await execOnHostStreamed('exit 4', dir, 10_000, undefined, undefined, { onStdout: () => {} })).stderr)).toBe('[exit: 4]');
  });
});

/** A remote target whose transport is a canned answer: exec runs its real sync + stamping code around it. */
class FakeRemote extends SyncedRemoteWorkspace {
  readonly kind = 'ssh' as const;
  constructor(worktree: string, private readonly answer: (script: string) => Promise<RemoteRunResult>, opts: { hasTimeout?: boolean } = {}) {
    super({ sessionId: 'exit-stamp-session', worktree, spec: { kind: 'ssh', targetId: 't-exit', network: 'on', runtime: null }, location: 'fake' });
    this.bound = true;
    this.hasTimeout = !!opts.hasTimeout;
  }
  protected transport(): RemoteTransport { return { run: (script) => this.answer(script) }; }
  protected remoteDir(): string { return '/remote/checkout'; }
  protected commandDir(): string { return this.worktree; }
  protected async connect(): Promise<string | null> { return null; }
  protected networkOffSupport(): 'enforced' | 'unsupported' { return 'unsupported'; }
  protected interactiveSupported(): boolean { return false; }
  protected syncKey(): string { return `exit-stamp:${this.worktree}`; }
}

/** The run's trailer marker, read out of the script the way the target would print it. */
const markerOf = (script: string) => /'(__DIGBY_[0-9a-f]{24}__)'/.exec(script)![1];
const result = (over: Partial<RemoteRunResult>): RemoteRunResult => ({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, ...over });

describe('remote targets (workspace/remote-base.ts — ssh / kubernetes / remote runner)', () => {
  afterEach(() => forgetTreeSyncState(`exit-stamp:${dir}`));

  it('no trailer and the transport timed out: stamped [exit: 124 — timed out]', async () => {
    const ws = new FakeRemote(dir, async () => result({ code: null, stdout: Buffer.from('partial'), timedOut: true }));
    const r = await ws.exec('sleep 999', { timeoutMs: 1_000 });
    expect(r.stderr).toContain('its result is unknown');
    expect(TAIL(r.stderr)).toBe('[exit: 124 — timed out]');
  });

  it('no trailer but the transport exited 0: the lost code is never stamped 0', async () => {
    const ws = new FakeRemote(dir, async () => result({ code: 0, stdout: Buffer.from('cut off before the trailer') }));
    const r = await ws.exec('make', { timeoutMs: 10_000 });
    expect(r.stderr).toContain('its result is unknown');
    expect(r.stderr).not.toContain('[exit: 0]');
    expect(TAIL(r.stderr)).toBe('[exit: error]');
  });

  it('no trailer with a non-zero transport code keeps that code', async () => {
    const ws = new FakeRemote(dir, async () => result({ code: 255, transportError: 'connection reset' }));
    expect(TAIL((await ws.exec('make', { timeoutMs: 10_000 })).stderr)).toBe('[exit: 255]');
  });

  it("the target's own timeout (rc 124 at the deadline): stamped [exit: 124 — timed out]", async () => {
    const ws = new FakeRemote(dir, async (script) => {
      await new Promise((r) => setTimeout(r, 30));
      return result({ stdout: Buffer.from(`partial\n${markerOf(script)} 124 0 -\n`) });
    }, { hasTimeout: true });
    const r = await ws.exec('sleep 999', { timeoutMs: 10 });
    expect(TAIL(r.stderr)).toBe('[exit: 124 — timed out]');
  });

  it('controls: rc 0 stamps nothing; rc 3 stamps [exit: 3]', async () => {
    const ok = new FakeRemote(dir, async (script) => result({ stdout: Buffer.from(`fine\n${markerOf(script)} 0 0 -\n`) }));
    const okRun = await ok.exec('true', { timeoutMs: 10_000 });
    expect(okRun.stdout).toBe('fine');
    expect(okRun.stderr).not.toContain('[exit:');
    forgetTreeSyncState(`exit-stamp:${dir}`);
    const bad = new FakeRemote(dir, async (script) => result({ stdout: Buffer.from(`\n${markerOf(script)} 3 0 -\n`) }));
    expect(TAIL((await bad.exec('false', { timeoutMs: 10_000 })).stderr)).toBe('[exit: 3]');
  });
});

describe('local checkout (client-workspace.ts)', () => {
  it('a timed-out local command is stamped with the numeric 124; a lost code is never 0', async () => {
    const ws = new ClientWorkspace({ binding: { name: 'checkout', root: dir, platform: 'linux' } as any, sessionId: 'exit-stamp-session', worktree: dir, emit: () => {} });
    (ws as any).exec = async () => ({ stdout: '', stderr: 'partial', exitCode: null, timedOut: true });
    expect(TAIL((await ws.execShell('sleep 999')).stderr)).toBe('[exit: 124]');
    (ws as any).exec = async () => ({ stdout: '', stderr: '', exitCode: null, timedOut: false });
    expect(TAIL((await ws.execShell('x')).stderr)).toBe('[exit: error]');
  });
});
