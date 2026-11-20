/**
 * ENG-11 docker parity + SEC-9 container isolation.
 *
 * PARITY: __fixtures__/docker-parity.snapshot.json holds every docker call the
 * PRE-ENG-11 container.service (origin/main 4b16f54) made for four scenarios —
 * a fresh scoped-mount create, a per-session exec with credentials, the
 * interactive (LSP) argv, and the whole-volume fallback — captured under these
 * exact mocks. The current container.service AND the docker Workspace on top
 * of it must reproduce them byte-for-byte: an existing deployment (no target,
 * no network-off, no runtime) behaves identically.
 *
 * SEC-9: a network-off / sandboxed session gets `--network none`, `--runtime`,
 * the hardened flags and a posture label; a missing runtime REFUSES (no
 * `docker run`); an existing container with another posture is replaced; the
 * shared dev container and the whole-volume fallback are never used.
 */

process.env.CODING_CONTAINER_MODE = '1';
jest.mock('../../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockFind = jest.fn();
const mockSettings = jest.fn();
jest.mock('../../../../config/database', () => ({
  __esModule: true,
  default: {
    chatCodingState: { findMany: jest.fn(async () => []), findUnique: (...a: any[]) => mockFind(...a) },
    agentRun: { count: jest.fn(async () => 0) },
    systemSetting: { findUnique: (...a: any[]) => mockSettings(...a) },
    workspaceTarget: { findUnique: jest.fn(async () => null) },
  },
}));
const fsAccessMock = jest.fn();
jest.mock('fs/promises', () => ({
  __esModule: true, ...jest.requireActual('fs/promises'),
  access: (...a: any[]) => fsAccessMock(...a),
  statfs: async () => ({ blocks: 100, bavail: 50 }),
  rm: async () => undefined, mkdir: async () => undefined,
}));
const calls: any[] = [];
let route: (args: string[]) => string = () => '';
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: (cmd: string, args: string[], opts: any, cb: any) => {
    calls.push([cmd, args, opts?.timeout]);
    try { cb(null, { stdout: route(args), stderr: '' }); } catch (e: any) { cb(Object.assign(new Error(e.message), { stderr: e.message, code: 1 }), { stdout: '', stderr: e.message }); }
  },
}));

import SNAPSHOT from './__fixtures__/docker-parity.snapshot.json';

const defaultRoute = (args: string[]) => (args[0] === 'info' ? 'ok' : args[0] === 'exec' ? 'HEAD' : args[0] === 'inspect' ? 'sha256:abc' : '');
const SID = 'aaaabbbb-cccc-4ddd-8eee-ffff00001111';
const WT = `/app/coding-workspaces/worktrees/${SID}`;

function fresh(): { mod: typeof import('../container.service'); DockerWorkspace: typeof import('./docker').DockerWorkspace } {
  let mod: any; let DockerWorkspace: any;
  jest.isolateModules(() => {
    mod = require('../container.service');
    DockerWorkspace = require('./docker').DockerWorkspace;
    require('./policy').__resetWorkspaceSettingsCacheForTest();
  });
  // container.service reads the policy through a dynamic import, which resolves in the main registry.
  require('./policy').__resetWorkspaceSettingsCacheForTest();
  return { mod, DockerWorkspace };
}
const take = () => { const c = JSON.parse(JSON.stringify(calls)); calls.length = 0; return c; };

beforeEach(() => {
  calls.length = 0;
  route = defaultRoute;
  mockSettings.mockResolvedValue(null);
  mockFind.mockResolvedValue({ userId: null, projectId: 'proj-1' });
  fsAccessMock.mockResolvedValue(undefined);
});

describe('docker parity with the pre-ENG-11 container layer (snapshot)', () => {
  it('container.service reproduces every snapshotted docker call', async () => {
    const { mod } = fresh();
    expect(await mod.ensureSessionContainer(SID)).toBe(SNAPSHOT.ensure_scoped[0]);
    expect(take()).toEqual(SNAPSHOT.ensure_scoped[1]);
    expect(await mod.execInContainer(SID, 'echo hi', WT, 120000, { GITHUB_TOKEN: 'tok' })).toEqual(SNAPSHOT.exec[0]);
    expect(take()).toEqual(SNAPSHOT.exec[1]);
    expect(mod.interactiveExecArgv(SID, '/w', ['bash', '-c', 'x'])).toEqual(SNAPSHOT.interactive[0]);
    const { mod: m2 } = fresh();
    fsAccessMock.mockRejectedValue(new Error('ENOENT'));
    expect(await m2.ensureSessionContainer('bbbbcccc-dddd-4eee-8fff-000011112222')).toBe(SNAPSHOT.ensure_fallback[0]);
    expect(take()).toEqual(SNAPSHOT.ensure_fallback[1]);
  });

  it('the docker Workspace (the default target) makes exactly the same calls', async () => {
    const { DockerWorkspace } = fresh();
    const ws = new DockerWorkspace({ sessionId: SID, worktree: WT });
    expect(await ws.ensure()).toBe(true);
    expect(take()).toEqual(SNAPSHOT.ensure_scoped[1]);
    expect(await ws.exec('echo hi', { cwd: WT, timeoutMs: 120000, env: { GITHUB_TOKEN: 'tok' } })).toEqual(SNAPSHOT.exec[0]);
    expect(take()).toEqual(SNAPSHOT.exec[1]);
    expect(ws.shellPrefix()).toBe('');
    expect(ws.environmentNote()).toBe('');
    expect(ws.unavailableReason()).toBeNull();
    expect(ws.capabilities()).toMatchObject({ network: 'on', runtime: null, networkOff: 'enforced' });
  });

  it('the default create args with no policy, the default policy, or a null one are identical', () => {
    const { mod } = fresh();
    const { DEFAULT_ISOLATION } = require('./isolation');
    const a = mod.sessionCreateArgsForTest(SID, '/h', null);
    expect(mod.sessionCreateArgsForTest(SID, '/h', DEFAULT_ISOLATION)).toEqual(a);
    expect(a.slice(a.indexOf('--network'), a.indexOf('--network') + 2)).toEqual(['--network', 'bridge']);
    expect(a).not.toContain('--runtime');
    expect(a.join(' ')).not.toContain('digby.code.isolation');
  });
});

describe('SEC-9 — network-off and sandbox runtime in the container layer', () => {
  const runArgs = () => calls.filter((c) => c[1][0] === 'run').map((c) => c[1] as string[]);

  it('network-off: --network none + hardened flags + posture label; the shared dev container is skipped', async () => {
    mockFind.mockResolvedValue({ userId: 'u1', projectId: 'proj-1', networkMode: 'off', project: { networkMode: null, repoUrl: null } });
    const { mod } = fresh();
    expect(await mod.ensureSessionContainer(SID)).toBe(true);
    const run = runArgs();
    expect(run).toHaveLength(1);
    const a = run[0];
    expect(a.slice(a.indexOf('--network'), a.indexOf('--network') + 2)).toEqual(['--network', 'none']);
    expect(a).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '4096']));
    expect(a).toContain('digby.code.isolation=net=off;rt=');
    expect(a).not.toContain('--runtime');
    // the posture of an absent container was checked first (inspect), never the dev-container chain
    expect(calls.some((c) => c[1][0] === 'inspect' && String(c[1][2]).includes('digby.code.isolation'))).toBe(true);
    expect(mod.sessionIsolationPolicy(SID)).toMatchObject({ network: 'off', networkSource: 'session' });
  });

  it('the admin default turns network off for an IMPORTED repo only', async () => {
    mockSettings.mockResolvedValue({ value: JSON.stringify({ untrustedNetworkOff: true }) });
    mockFind.mockResolvedValue({ userId: null, projectId: 'proj-1', networkMode: null, project: { networkMode: null, repoUrl: 'https://github.com/x/y.git', repoProvider: 'github' } });
    const { mod } = fresh();
    await mod.ensureSessionContainer(SID);
    expect(runArgs()[0]).toEqual(expect.arrayContaining(['--network', 'none']));
    expect(mod.sessionIsolationPolicy(SID).networkSource).toBe('admin_untrusted');
    calls.length = 0;
    mockFind.mockResolvedValue({ userId: null, projectId: 'proj-2', networkMode: null, project: { networkMode: null, repoUrl: null, repoProvider: 'blank' } });
    const { mod: m2 } = fresh();
    await m2.ensureSessionContainer('cccccccc-dddd-4eee-8fff-000011112222');
    expect(runArgs()[0]).toEqual(expect.arrayContaining(['--network', 'bridge']));
  });

  it('a configured runtime that the daemon does not offer REFUSES — no docker run, a clear reason', async () => {
    mockSettings.mockResolvedValue({ value: JSON.stringify({ dockerRuntime: 'runsc' }) });
    route = (args) => (args[0] === 'info' && args[2] === '{{json .Runtimes}}' ? '{"runc":{"path":"runc"},"io.containerd.runc.v2":{}}' : defaultRoute(args));
    const { mod, DockerWorkspace } = fresh();
    const ws = new DockerWorkspace({ sessionId: SID, worktree: WT });
    expect(await ws.ensure()).toBe(false);
    expect(runArgs()).toHaveLength(0);
    const why = ws.unavailableReason()!;
    expect(why).toMatch(/sandbox runtime "runsc" \(gVisor \(runsc\)\) is not installed on this Docker host/);
    expect(why).toMatch(/available: io\.containerd\.runc\.v2, runc/);
    expect(why).toMatch(/rather than fall back to the default runtime \(runc\)/);
    expect(mod.isolationRefusalReason(SID)).toBe(why);
    const r = await ws.exec('echo hi', { cwd: WT });
    expect(r.stderr).toMatch(/Isolated execution is unavailable: the sandbox runtime "runsc"/);
  });

  it('a runtime the daemon offers lands as --runtime; an existing container with another posture is replaced', async () => {
    mockSettings.mockResolvedValue({ value: JSON.stringify({ dockerRuntime: 'runsc' }) });
    const removed: string[] = [];
    route = (args) => {
      if (args[0] === 'info' && args[2] === '{{json .Runtimes}}') return '{"runc":{},"runsc":{"path":"/usr/local/bin/runsc"}}';
      if (args[0] === 'inspect' && String(args[2]).includes('digby.code.isolation')) return '\n'; // exists, no label = a default container
      if (args[0] === 'rm') { removed.push(args[args.length - 1]); return ''; }
      return defaultRoute(args);
    };
    const { mod } = fresh();
    expect(await mod.ensureSessionContainer(SID)).toBe(true);
    expect(removed).toContain(mod.containerName(SID));
    const a = runArgs()[0];
    expect(a).toEqual(expect.arrayContaining(['--runtime', 'runsc', '--network', 'bridge']));
    expect(a).toContain('digby.code.isolation=net=on;rt=runsc');
  });

  it('an isolated session never gets the whole-volume fallback', async () => {
    mockFind.mockResolvedValue({ userId: null, projectId: 'proj-1', networkMode: 'off', project: null });
    fsAccessMock.mockRejectedValue(new Error('ENOENT')); // scoped mounts impossible
    const { mod } = fresh();
    expect(await mod.ensureSessionContainer(SID)).toBe(false);
    expect(runArgs()).toHaveLength(0);
    expect(mod.isolationRefusalReason(SID)).toMatch(/never falls back to the whole-volume mount/);
  });

  it('a session whose target is not docker gets no local container', async () => {
    mockFind.mockResolvedValue({ userId: null, projectId: 'proj-1', networkMode: null, workspaceTargetId: 't-ssh', project: null });
    const db = require('../../../../config/database').default;
    db.workspaceTarget.findUnique.mockResolvedValueOnce({ id: 't-ssh', type: 'ssh', name: 'Spark', enabled: true, networkMode: null, sandboxRuntime: null });
    const { mod } = fresh();
    expect(await mod.ensureSessionContainer(SID)).toBe(false);
    expect(runArgs()).toHaveLength(0);
    expect(mod.isolationRefusalReason(SID)).toMatch(/runs on the workspace target "Spark" \(ssh\)/);
  });

  it('the CHAT-10 python sandbox keeps the hardened flags it reuses', () => {
    const { mod } = fresh();
    expect(mod.HARDENED_CREATE_ARGS).toEqual(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '4096']);
  });
});
