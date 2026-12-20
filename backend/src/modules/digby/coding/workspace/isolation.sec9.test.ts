/**
 * SEC-9 — the pure policy: precedence, signatures, runtime parsing, the
 * agent's environment note, and the network-off package-manager guard (run in
 * a real bash with fake package managers).
 */

jest.mock('../../../../config/database', () => ({ __esModule: true, default: {} }));

import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  computeIsolationPolicy, DEFAULT_WORKSPACE_SETTINGS, isDefaultIsolation, isolationEnvironmentNote, isolationSignature,
  missingRuntimeMessage, networkOffShellPrefix, parseDockerRuntimes, type IsolationInputs,
} from './isolation';
import { parseWorkspaceAdminSettings, specFromResolution } from './policy';

const base = (over: Partial<IsolationInputs> = {}): IsolationInputs => ({
  session: null, project: null, target: null, admin: { ...DEFAULT_WORKSPACE_SETTINGS }, ...over,
});

describe('network precedence', () => {
  it('default: on, docker, no runtime — the byte-identical posture', () => {
    const p = computeIsolationPolicy(base());
    expect(p).toMatchObject({ network: 'on', networkSource: 'default', runtime: null, targetKind: 'docker', targetId: null });
    expect(isDefaultIsolation(p)).toBe(true);
  });
  it('session beats folder beats target-on beats the admin default', () => {
    const admin = { ...DEFAULT_WORKSPACE_SETTINGS, untrustedNetworkOff: true };
    const project = { networkMode: null, repoUrl: 'https://github.com/a/b.git', repoProvider: 'github' };
    expect(computeIsolationPolicy(base({ admin, project })).networkSource).toBe('admin_untrusted');
    expect(computeIsolationPolicy(base({ admin, project, target: { id: 't', type: 'docker', networkMode: 'on' } }))).toMatchObject({ network: 'on', networkSource: 'target' });
    expect(computeIsolationPolicy(base({ admin, project: { ...project, networkMode: 'on' } }))).toMatchObject({ network: 'on', networkSource: 'project' });
    expect(computeIsolationPolicy(base({ project: { ...project, networkMode: 'on' }, session: { networkMode: 'off' } }))).toMatchObject({ network: 'off', networkSource: 'session' });
  });
  it('a target set to off is a floor nobody lifts', () => {
    const p = computeIsolationPolicy(base({ session: { networkMode: 'on' }, project: { networkMode: 'on' }, target: { id: 't', type: 'kubernetes', networkMode: 'off' } }));
    expect(p).toMatchObject({ network: 'off', networkSource: 'target', networkLocked: true, targetKind: 'kubernetes' });
  });
  it('the admin default leaves blank / local projects alone', () => {
    const admin = { ...DEFAULT_WORKSPACE_SETTINGS, untrustedNetworkOff: true };
    expect(computeIsolationPolicy(base({ admin, project: { repoProvider: 'blank', repoUrl: null } })).network).toBe('on');
    expect(computeIsolationPolicy(base({ admin, project: { repoProvider: 'git', repoUrl: 'https://x/y.git' } })).network).toBe('off');
  });
  it('runtime: the target\'s own, else the admin docker runtime for docker targets only', () => {
    const admin = { ...DEFAULT_WORKSPACE_SETTINGS, dockerRuntime: 'runsc' };
    expect(computeIsolationPolicy(base({ admin })).runtime).toBe('runsc');
    expect(computeIsolationPolicy(base({ admin, target: { id: 'k', type: 'kubernetes' } })).runtime).toBeNull();
    expect(computeIsolationPolicy(base({ admin, target: { id: 'k', type: 'kubernetes', sandboxRuntime: 'gvisor' } }))).toMatchObject({ runtime: 'gvisor', runtimeSource: 'target' });
  });
  it('a disabled target is ignored by the policy (the resolver refuses it separately)', () => {
    expect(computeIsolationPolicy(base({ target: { id: 't', type: 'ssh', enabled: false } })).targetKind).toBe('docker');
  });
});

describe('signatures, runtimes, settings', () => {
  it('signs a posture', () => {
    expect(isolationSignature({ network: 'off', runtime: 'runsc' })).toBe('net=off;rt=runsc');
    expect(isolationSignature({ network: 'on', runtime: null })).toBe('net=on;rt=');
  });
  it('parses docker info runtimes and refuses junk', () => {
    expect(parseDockerRuntimes('{"runc":{"path":"runc"},"runsc":{"path":"/usr/bin/runsc"}}\n')).toEqual(['runc', 'runsc']);
    expect(parseDockerRuntimes('not json')).toEqual([]);
    expect(parseDockerRuntimes('[1,2]')).toEqual([]);
    expect(missingRuntimeMessage('kata-runtime', ['runc'])).toMatch(/"kata-runtime" \(Kata Containers\) is not installed on this Docker host \(available: runc\)/);
  });
  it('parses the stored admin settings defensively', () => {
    expect(parseWorkspaceAdminSettings(null)).toEqual({ defaultTargetId: null, untrustedNetworkOff: false, dockerRuntime: null });
    expect(parseWorkspaceAdminSettings('{bad')).toEqual({ defaultTargetId: null, untrustedNetworkOff: false, dockerRuntime: null });
    expect(parseWorkspaceAdminSettings(JSON.stringify({ defaultTargetId: 't1', untrustedNetworkOff: true, dockerRuntime: 'runsc; rm -rf /' })))
      .toEqual({ defaultTargetId: 't1', untrustedNetworkOff: true, dockerRuntime: null });
  });
  it('carries no spec for the default posture (the run stays byte-identical)', () => {
    const policy = computeIsolationPolicy(base());
    expect(specFromResolution({ policy, targetSource: 'builtin', targetProblem: null })).toBeNull();
    const off = computeIsolationPolicy(base({ session: { networkMode: 'off' } }));
    expect(specFromResolution({ policy: off, targetSource: 'builtin', targetProblem: null })).toMatchObject({ kind: 'docker', network: 'off', runtime: null });
  });
});

describe('the agent environment note', () => {
  const n = { kind: 'docker' as const, targetName: null, location: 'x', network: 'on' as const, runtime: null, synced: false, pathParity: true, interactive: true };
  it('is empty for the default docker target', () => expect(isolationEnvironmentNote(n)).toBe(''));
  it('tells the agent the network is off, why, and that installs fail fast', () => {
    const note = isolationEnvironmentNote({ ...n, network: 'off', networkSource: 'admin_untrusted' });
    expect(note).toContain('[WORKSPACE TARGET]');
    expect(note).toContain('NETWORK ACCESS IS OFF for this session (the admin default for imported repositories)');
    expect(note).toContain('Package installs (npm, pip, cargo, go, apt …) fail fast');
  });
  it('names the sandbox runtime and a remote target with its sync rules', () => {
    const note = isolationEnvironmentNote({ ...n, kind: 'ssh', targetName: 'B300', location: 'ssh digby@b300:22 → /srv', runtime: 'runsc', synced: true, syncMaxFileMb: 100, pathParity: false, remoteDir: '/srv/s1', interactive: false });
    expect(note).toContain('run on the workspace target "B300" (ssh: ssh digby@b300:22 → /srv), NOT on the Digby host');
    expect(note).toContain('files over 100 MB');
    expect(note).toContain('Commit with git_commit');
    expect(note).toContain('On the target the worktree lives at /srv/s1');
    expect(note).toContain('gVisor (runsc) sandbox runtime');
    expect(note).toContain('Language-server tools (lsp_*) are not available on this target.');
  });
});

describe('the network-off package-manager guard (real bash, fake managers)', () => {
  let bin: string;
  beforeAll(async () => {
    bin = await fs.mkdtemp(path.join(os.tmpdir(), 'sec9-bin-'));
    // a fake npm / pip that fail like a manager with no network, echoing the offline env they saw
    await fs.writeFile(path.join(bin, 'npm'), '#!/bin/sh\necho "npm offline=$npm_config_offline" >&2\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'pip'), '#!/bin/sh\necho "pip no-index=$PIP_NO_INDEX" >&2\nexit 1\n', { mode: 0o755 });
  });
  afterAll(async () => { await fs.rm(bin, { recursive: true, force: true }); });
  const run = (cmd: string) => {
    try {
      return { code: 0, out: execFileSync('bash', ['-c', networkOffShellPrefix() + cmd], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin }, stdio: ['ignore', 'pipe', 'pipe'] }).toString(), err: '' };
    } catch (e: any) { return { code: e.status, out: String(e.stdout), err: String(e.stderr) }; }
  };
  it('a failing install fails with the offline env and ONE clear line', () => {
    const r = run('npm install left-pad');
    expect(r.code).toBe(1);
    expect(r.err).toContain('npm offline=true');
    expect(r.err).toContain('[network-off] "npm install" needs the network, and this session runs with network access OFF (SEC-9)');
    const p = run('pip install requests');
    expect(p.err).toContain('pip no-index=1');
    expect(p.err).toContain('[network-off] "pip install"');
  });
  it('apt-get install is refused outright (exit 75) without touching the network', () => {
    const r = run('apt-get install -y curl');
    expect(r.code).toBe(75);
    expect(r.err).toContain('[network-off] "apt-get install" needs the network');
  });
  it('non-network commands pass through untouched', () => {
    expect(run('echo ok && npm --version 2>/dev/null; echo $DIGBY_NETWORK').out).toBe('ok\noff\n');
  });
});
