/**
 * Regression pin: zombie (>24 h) not-yet-concluded Actions runs must not
 * poison `deployWaveStamp` or the repo-scoped deploy view as `inFlight: true`.
 * Orphaned runs are reported in `staleRuns` and spelled out in the reading;
 * genuinely fresh runs and unknown-age runs remain in-flight (fail-closed).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
const mockPrisma: any = {
  loopMetric: { findMany: jest.fn(async () => []) },
  pendingConfirmation: { findMany: jest.fn(async () => []) },
  crossModelChat: { findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/loop-metrics.service'),
  queryLoopMetrics: jest.fn(async () => []),
  summarizeLoopMetrics: jest.fn(async () => []),
  recordLoopMetric: jest.fn(),
}));

import {
  deployWaveStamp,
  fleetTelemetry,
  readRepoDeployPicture,
  DEPLOY_WAVE_STALE_RUN_MS,
  type DeployRunView,
} from './fleet-telemetry';

const NOW = new Date('2026-12-22T16:49:16.000Z');
const REPO = 'example-org/digby';
const HEAD_SHA = 'bca4ae7400000000000000000000000000000000';

const makeRun = (over: Partial<DeployRunView> & { id: number }): DeployRunView => ({
  sha: 'bca4ae74',
  status: 'completed',
  conclusion: 'success',
  title: 'CI',
  workflow: 'ci.yml',
  createdAt: '2026-12-22T16:35:35.000Z',
  updatedAt: '2026-12-22T16:41:07.000Z',
  url: 'https://example.invalid/actions/runs/0',
  ...over,
});

describe('deployWaveStamp & repo deploy view — zombie (>24 h) in-flight runs', () => {
  it('ignores orphaned >24 h queued/in_progress runs for inFlight and names them in staleRuns', () => {
    const runs: DeployRunView[] = [
      makeRun({ id: 1001, status: 'completed', conclusion: 'success', createdAt: '2026-12-22T16:35:35.000Z' }),
      makeRun({ id: 9001, sha: '9b692b15', status: 'queued', conclusion: null, workflow: 'maintainer-gate.yml', createdAt: '2026-12-07T18:00:00.000Z' }),
      makeRun({ id: 9002, sha: '78029d94', status: 'in_progress', conclusion: null, workflow: 'maintainer-gate.yml', createdAt: '2026-12-07T17:55:00.000Z' }),
    ];
    const stamp = deployWaveStamp(runs, 'read', NOW);
    expect(stamp.inFlight).toBe(false);
    expect(stamp.runs).toEqual([]);
    expect(stamp.staleRuns).toHaveLength(2);
    expect(stamp.staleRuns?.map((r) => r.id)).toEqual([9001, 9002]);
    expect(stamp.newest?.id).toBe(1001);
    expect(stamp.lastCompleted?.id).toBe(1001);

    const reading = readRepoDeployPicture(REPO, 'main', { sha: HEAD_SHA }, runs, null, stamp);
    expect(reading).toContain('2 zombie run(s) IGNORED for inFlight');
    expect(reading).not.toContain('Actions run(s) in flight');
  });

  it('enforces the exact 24 h boundary (<= 24 h stays live; > 24 h is stale)', () => {
    const exact24h = new Date(NOW.getTime() - DEPLOY_WAVE_STALE_RUN_MS).toISOString();
    const past24h = new Date(NOW.getTime() - DEPLOY_WAVE_STALE_RUN_MS - 1_000).toISOString();
    const live = deployWaveStamp([makeRun({ id: 1, status: 'in_progress', conclusion: null, createdAt: exact24h })], 'read', NOW);
    expect(live.inFlight).toBe(true);
    expect(live.runs).toHaveLength(1);
    expect(live.staleRuns).toEqual([]);

    const stale = deployWaveStamp([makeRun({ id: 2, status: 'in_progress', conclusion: null, createdAt: past24h })], 'read', NOW);
    expect(stale.inFlight).toBe(false);
    expect(stale.runs).toEqual([]);
    expect(stale.staleRuns).toHaveLength(1);
  });

  it('fails closed when createdAt is missing or unparseable (unknown age stays inFlight)', () => {
    const stamp = deployWaveStamp([
      makeRun({ id: 3, status: 'queued', conclusion: null, createdAt: '' }),
      makeRun({ id: 4, status: 'in_progress', conclusion: null, createdAt: 'not-a-date' }),
    ], 'read', NOW);
    expect(stamp.inFlight).toBe(true);
    expect(stamp.runs.map((r) => r.id)).toEqual([3, 4]);
    expect(stamp.staleRuns).toEqual([]);
  });

  it('keeps fresh in-flight runs active alongside zombies in mixed sets', () => {
    const runs: DeployRunView[] = [
      makeRun({ id: 50, status: 'in_progress', conclusion: null, createdAt: '2026-12-22T16:40:00.000Z' }),
      makeRun({ id: 90, sha: '11111111', status: 'queued', conclusion: null, createdAt: '2026-12-01T00:00:00.000Z' }),
    ];
    const stamp = deployWaveStamp(runs, 'read', NOW);
    expect(stamp.inFlight).toBe(true);
    expect(stamp.runs.map((r) => r.id)).toEqual([50]);
    expect(stamp.staleRuns?.map((r) => r.id)).toEqual([90]);
  });

  it('fleetTelemetry repo deploy view reports inFlight:false when only zombie runs are un-concluded', async () => {
    const out = await fleetTelemetry(
      { view: 'deploy', repo: REPO, ref: 'main' },
      {
        userId: 'u1',
        now: NOW,
        getGithubToken: async () => 'ghs_test_token',
        fetchRepoHead: async () => ({ sha: HEAD_SHA, committedAt: '2026-12-22T16:35:31Z', title: 'release' }),
        fetchRepoRuns: async () => ({
          ok: true,
          runs: [
            { id: 1001, head_sha: HEAD_SHA, status: 'completed', conclusion: 'success', display_title: 'CI', created_at: '2026-12-22T16:35:35Z', updated_at: '2026-12-22T16:41:07Z', html_url: 'https://example.invalid/1001', path: '.github/workflows/ci.yml', name: 'CI' },
            { id: 9001, head_sha: '9b692b1500000000000000000000000000000000', status: 'queued', conclusion: null, display_title: 'Gate', created_at: '2026-12-07T18:00:00Z', updated_at: '2026-12-07T18:00:00Z', html_url: 'https://example.invalid/9001', path: '.github/workflows/maintainer-gate.yml', name: 'Gate' },
          ],
        }),
      },
    );
    expect(out.ok).toBe(true);
    expect(out.inFlight).toBe(false);
    expect(out.staleRuns).toHaveLength(1);
    expect(out.reading).toContain('1 zombie run(s) IGNORED for inFlight');
  });
});
