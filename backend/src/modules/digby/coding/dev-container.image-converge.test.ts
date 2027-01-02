/**
 * INIT-5 1C structural (todo 205e2e5a) — convergeDevContainerImage():
 * the quiet-window sweep that auto-recreates an IDLE shared dev container
 * whose running image lags the pinned runner image.
 *
 * Pins the safety contract: never touch a container with an active or queued
 * run — checked at entry AND re-checked immediately before rm -f (M1: a run
 * that starts during the pull defers the recreate); same image is a silent
 * no-op; stale + idle pulls the target FIRST and only then recreates; pull
 * failure leaves the running container untouched (fail-open); recreate
 * failure is recorded and never throws; the ops kill switch disables the
 * sweep. Docker + prisma mocked.
 */
const path = require('path');
const os = require('os');

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = {
  userPreferences: { findUnique: jest.fn(async () => ({ devContainerEnabled: true })) },
  user: { findUnique: jest.fn(async () => ({ role: 'ADMIN' })) },
  chatCodingState: { findMany: jest.fn(async () => [{ id: 's1', status: 'ready' }]) },
  agentRun: { count: jest.fn(async () => 0) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1) } }));
jest.mock('./container.service', () => ({
  __esModule: true,
  isDockerAvailable: jest.fn(async () => true),
  SANDBOX_HOMES_ROOT: path.join(os.tmpdir(), 'img-conv-sandbox'),
  containerMountDestinations: jest.fn(async () => null),
}));
jest.mock('./workspace.service', () => ({ __esModule: true, CODING_WORKSPACE_ROOT: path.join(os.tmpdir(), 'img-conv-root') }));
jest.mock('./credentials.service', () => ({ __esModule: true, getCredentialValueDecrypted: jest.fn(async () => null) }));
const mockRecord = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({ __esModule: true, recordLoopMetric: (...a: any[]) => mockRecord(...a), LOOP_METRIC_KINDS: { WORKSPACE_ISOLATION: 'workspace_isolation' } }));

const calls: string[][] = [];
let labelPs = '';
let images: Record<string, string> = {};
let psRunning = false;
let psExists = false;
let pullFails = false;
let runFails = false;

jest.mock('child_process', () => ({
  __esModule: true,
  execFile: (_cmd: string, args: string[], _opts: any, cb: any) => {
    calls.push(args);
    let stdout = '';
    let err: any = null;
    const nameFilter = args.find((a) => a.startsWith('name=^'));
    const want = nameFilter ? nameFilter.replace(/^name=\^/, '').replace(/\$$/, '') : '';
    if (args[0] === 'ps' && args.includes('-a')) stdout = psExists ? want : '';
    else if (args[0] === 'ps' && args.some((a) => a.startsWith('label='))) stdout = labelPs;
    else if (args[0] === 'ps') stdout = psRunning ? want : '';
    else if (args[0] === 'inspect' && args.includes('{{.Config.Image}}')) stdout = images[args[args.length - 1]] || '';
    else if (args[0] === 'inspect' && args.includes('{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}')) stdout = '12884901888 -1';
    else if (args[0] === 'inspect' && args.includes('{{.Created}}')) stdout = '2027-01-01T00:00:00Z';
    else if (args[0] === 'pull') {
      if (pullFails) err = Object.assign(new Error('pull failed'), { stderr: 'Error response from daemon: manifest unknown' });
    } else if (args[0] === 'run') {
      if (runFails) err = Object.assign(new Error('run failed'), { stderr: 'Error response from daemon: run boom' });
      else {
        const name = args[args.indexOf('--name') + 1];
        const bashAt = args.indexOf('bash');
        const image = bashAt > 0 ? args[bashAt - 1] : '';
        psRunning = true;
        psExists = true;
        images[name] = image;
      }
    } else if (args[0] === 'rm' || args[0] === 'rm') {
      if (err === null) {
        const name = args[args.length - 1];
        if (name) { delete images[name]; psRunning = false; psExists = false; }
      }
    } else if (args[0] === 'exec' && args.includes('status')) stdout = JSON.stringify({ BackendState: 'Running' });
    const child: any = { stdin: { write: () => {}, end: () => {} } };
    process.nextTick(() => (err ? cb(err, '', String(err.stderr || err.message)) : cb(null, stdout, '')));
    return child;
  },
}));

import { convergeDevContainerImage, devContainerName, devContainerImageConvergeDisabled } from './dev-container.service';

const OWNER = '11111111-2222-3333-4444-555555555555';
const NAME = devContainerName(OWNER);
const OLD = 'ghcr.io/canada-quant/digby-coding-runner:node24.22.3-r2';
const TARGET = 'ghcr.io/canada-quant/digby-coding-runner:node24.22.3-r6';
const flush = () => new Promise((r) => setTimeout(r, 0));

const pulled = () => calls.some((a) => a[0] === 'pull');
const removed = () => calls.some((a) => a[0] === 'rm');
const ran = () => calls.some((a) => a[0] === 'run');
const devImageRows = () => mockRecord.mock.calls.map((c) => c[0]).filter((m: any) => m?.meta?.phase === 'dev_image');

beforeEach(() => {
  calls.length = 0;
  labelPs = `${NAME}\t${OWNER}`;
  images = { [NAME]: OLD };
  psRunning = true;
  psExists = true;
  pullFails = false;
  runFails = false;
  mockRecord.mockClear();
  mockPrisma.agentRun.count.mockResolvedValue(0);
  process.env.CODING_RUNNER_IMAGE = TARGET;
  delete process.env.DEV_CONTAINER_IMAGE_CONVERGE_DISABLED;
});
afterAll(() => { delete process.env.CODING_RUNNER_IMAGE; });

describe('convergeDevContainerImage — idle vs active/queued', () => {
  it('stale image + ZERO in-flight runs → pulls the target FIRST, then recreates, metric outcome recreated', async () => {
    await convergeDevContainerImage();
    await flush();
    expect(pulled()).toBe(true);
    expect(calls.find((a) => a[0] === 'pull')![1]).toBe(TARGET);
    const rmAt = calls.findIndex((a) => a[0] === 'rm');
    const pullAt = calls.findIndex((a) => a[0] === 'pull');
    expect(rmAt).toBeGreaterThan(pullAt); // pull BEFORE touching the container
    expect(ran()).toBe(true);
    expect(images[NAME]).toBe(TARGET);
    const rows = devImageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ phase: 'dev_image', container: NAME, oldImage: OLD, targetImage: TARGET, idle: true, outcome: 'recreated' });
  });

  it('stale image + an ACTIVE/QUEUED run (agentRun.count > 0) → never interrupts: no pull, no rm, no run; outcome deferred_in_flight', async () => {
    mockPrisma.agentRun.count.mockResolvedValue(1);
    await convergeDevContainerImage();
    await flush();
    expect(pulled()).toBe(false);
    expect(removed()).toBe(false);
    expect(ran()).toBe(false);
    expect(images[NAME]).toBe(OLD);
    const rows = devImageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ phase: 'dev_image', container: NAME, oldImage: OLD, targetImage: TARGET, idle: false, outcome: 'deferred_in_flight' });
  });

  it('run starts DURING the pull (idle at entry, busy at the pre-rm re-check) → no rm, no run, container untouched; deferred_in_flight (M1)', async () => {
    // First userHasInFlightRun read: 0 (idle) → the sweep starts the pull.
    // The re-check immediately before rm -f: 1 (a run was queued/started while
    // the pull ran) → the recreate is deferred and the container is untouched.
    mockPrisma.agentRun.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await convergeDevContainerImage();
    await flush();
    expect(pulled()).toBe(true);
    expect(calls.find((a) => a[0] === 'pull')![1]).toBe(TARGET);
    expect(removed()).toBe(false);
    expect(ran()).toBe(false);
    expect(images[NAME]).toBe(OLD);
    const rows = devImageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ phase: 'dev_image', container: NAME, oldImage: OLD, targetImage: TARGET, idle: false, outcome: 'deferred_in_flight' });
  });

  it('same image → silent no-op (no pull, no rm, no metric row)', async () => {
    images[NAME] = TARGET;
    await convergeDevContainerImage();
    await flush();
    expect(pulled()).toBe(false);
    expect(removed()).toBe(false);
    expect(ran()).toBe(false);
    expect(devImageRows()).toHaveLength(0);
  });
});

describe('convergeDevContainerImage — fail-open', () => {
  it('pull failure → the running container is left untouched, outcome pull_failed, never throws', async () => {
    pullFails = true;
    await expect(convergeDevContainerImage()).resolves.toBeUndefined();
    await flush();
    expect(pulled()).toBe(true);
    expect(removed()).toBe(false);
    expect(ran()).toBe(false);
    expect(images[NAME]).toBe(OLD);
    const rows = devImageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ idle: true, outcome: 'pull_failed' });
  });

  it('recreate failure (docker run fails) → metric outcome recreate_failed, never throws', async () => {
    runFails = true;
    await expect(convergeDevContainerImage()).resolves.toBeUndefined();
    await flush();
    expect(pulled()).toBe(true);
    expect(removed()).toBe(true);
    expect(ran()).toBe(true);
    const rows = devImageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ idle: true, outcome: 'recreate_failed' });
    expect(rows[0].meta.oldImage).toBe(OLD);
    expect(rows[0].meta.targetImage).toBe(TARGET);
  });

  it('the ops kill switch disables the whole sweep', async () => {
    process.env.DEV_CONTAINER_IMAGE_CONVERGE_DISABLED = '1';
    expect(devContainerImageConvergeDisabled()).toBe(true);
    await convergeDevContainerImage();
    await flush();
    expect(calls).toHaveLength(0);
    expect(devImageRows()).toHaveLength(0);
  });
});
