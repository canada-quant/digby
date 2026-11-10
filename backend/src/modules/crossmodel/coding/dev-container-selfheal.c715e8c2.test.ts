/**
 * Ticket c715e8c2 — the SHARED dev-container half of the self-heal fix.
 *
 * The per-session path is covered by container-selfheal.c715e8c2.test.ts. This
 * file pins the OTHER lifecycle path — `ensureUserDevContainer` — because that
 * is the one that actually wedged a real user's container for hours in
 * production:
 *
 *   dev-container: ensure failed for 83e4fbf9 (falling back to per-session):
 *     Error response from daemon: container is marked for removal and cannot be
 *     started / failed to start containers: digby-dev-83e4fbf9-e18
 *   — 2026-11-09T19:58Z, 21:00Z and 23:26Z (23 rows, app_error_logs).
 *
 * Before the fix that message was TERMINAL: the outer catch logged it and
 * returned null, leaving the condemned object in place, so every later resolve
 * re-entered the SAME dead name. The fix removes the condemned object and
 * re-provisions; any OTHER start error still propagates untouched (a daemon
 * blip must never destroy a container that may still be good).
 */
process.env.DEV_JOIN_VERIFY_TIMEOUT_MS = '150';
process.env.DEV_JOIN_VERIFY_POLL_MS = '20';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  userPreferences: { findUnique: jest.fn(async () => ({ devContainerEnabled: true })) },
  user: { findUnique: jest.fn(async () => ({ role: 'ADMIN' })) },
  chatCodingState: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
  agentRun: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1) },
}));

jest.mock('fs/promises', () => ({
  __esModule: true,
  mkdir: jest.fn(async () => undefined),
}));

// The two predicates under test are the REAL implementations — they decide
// whether a DESTRUCTIVE rm happens, so they must not be stubbed here.
jest.mock('./container.service', () => {
  const actual = jest.requireActual('./container.service');
  return {
    __esModule: true,
    isDockerAvailable: jest.fn(async () => true),
    SANDBOX_HOMES_ROOT: '/tmp/digby-sandbox-homes',
    containerMountDestinations: jest.fn(async () => null),
    isUnstartableContainerError: actual.isUnstartableContainerError,
    dockerFailureReason: actual.dockerFailureReason,
  };
});
jest.mock('./workspace.service', () => ({ __esModule: true, CODING_WORKSPACE_ROOT: '/app/coding-workspaces' }));
jest.mock('./workspace-layout', () => ({
  __esModule: true,
  ...jest.requireActual('./workspace-layout'),
  listSubtreeKeysSync: () => [], // empty-volume premise: isoInPlay() stays off
}));
jest.mock('./credentials.service', () => ({
  __esModule: true,
  getCredentialValueDecrypted: jest.fn(async () => 'tskey-auth-abc123'),
}));

// Scriptable docker mock — records every call so the test can assert on rm/run.
const dockerCalls: string[][] = [];
let psRunning = false;
let psExists = false;
let startError: string | null = null;
let runError: string | null = null;
let tailnetJoins = true;

jest.mock('child_process', () => ({
  __esModule: true,
  execFile: (_cmd: string, args: string[], _opts: any, cb: any) => {
    dockerCalls.push(args);
    const nameFilter = args.find((a: string) => a.startsWith('name=^'));
    const wantName = nameFilter ? nameFilter.replace(/^name=\^/, '').replace(/\$$/, '') : '';
    let stdout = '';
    let err: any = null;
    if (args[0] === 'info') stdout = '';
    else if (args[0] === 'ps' && args.includes('-a')) stdout = psExists ? wantName : '';
    else if (args[0] === 'ps' && args.some((a: string) => a.startsWith('label='))) stdout = '';
    else if (args[0] === 'ps') stdout = psRunning ? wantName : '';
    else if (args[0] === 'inspect') stdout = '';
    else if (args[0] === 'start' && startError) {
      err = Object.assign(new Error('Command failed: docker start'), { code: 1, stderr: startError });
    } else if (args[0] === 'run' && runError) {
      err = Object.assign(new Error('Command failed: docker run -d --name ' + wantName), { code: 1, stderr: runError });
    } else if (args[0] === 'exec' && args.includes('status')) {
      if (tailnetJoins) stdout = JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['100.1.2.3'], HostName: 'digby-dev' } });
      else err = Object.assign(new Error('not running'), { stderr: 'no status' });
    }
    const child: any = { stdin: { write: () => {}, end: () => {} } };
    process.nextTick(() => cb(err, stdout, err ? String(err.stderr) : ''));
    return child;
  },
}));

import { ensureUserDevContainer, devContainerName } from './dev-container.service';

const logger = require('../../../utils/logger').default;
const MARKED_FOR_REMOVAL = 'Error response from daemon: container is marked for removal and cannot be started';

let uidCounter = 0;
const freshUid = () => `user-${String(uidCounter++).padStart(4, '0')}-xxxx`;

beforeEach(() => {
  jest.clearAllMocks();
  dockerCalls.length = 0;
  psRunning = false; psExists = false; startError = null; runError = null; tailnetJoins = true;
});

describe('ensureUserDevContainer self-heals a condemned container (c715e8c2)', () => {
  test('"marked for removal" → the dead object is REMOVED and a fresh container created', async () => {
    const uid = freshUid();
    const name = devContainerName(uid);
    psExists = true;                       // the ghost is still listed by `ps -a`
    startError = MARKED_FOR_REMOVAL;       // …but docker will never start it

    const result = await ensureUserDevContainer(uid);

    // RED before the fix: the error escaped to the outer catch → null, ghost kept.
    expect(result).toBe(name);
    const rmCalls = dockerCalls.filter((a) => a[0] === 'rm');
    expect(rmCalls.some((a) => a.includes(name))).toBe(true);
    expect(dockerCalls.some((a) => a[0] === 'run' && a.includes(name))).toBe(true);
  });

  test('a transient daemon failure is NOT treated as a dead container (no destructive rm)', async () => {
    const uid = freshUid();
    psExists = true;
    startError = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock';

    const result = await ensureUserDevContainer(uid);

    expect(result).toBeNull();                        // honest fallback, unchanged
    expect(dockerCalls.filter((a) => a[0] === 'rm')).toHaveLength(0);
  });

  test('the self-heal is logged with the daemon reason, not the command line', async () => {
    const uid = freshUid();
    psExists = true;
    startError = MARKED_FOR_REMOVAL;

    await ensureUserDevContainer(uid);

    const logged = (logger.warn as jest.Mock).mock.calls.map((c: any[]) => String(c[0])).join('\n');
    expect(logged).toContain('un-startable');
    expect(logged).toContain('marked for removal');
  });
});