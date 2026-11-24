/**
 * Reaper rule (a1) — head-of-line reconciliation.
 *
 * The defect: a run whose executor died leaves its agent_runs row at
 * status='running'. Nothing moves it: the row changes state only on a claim or
 * a stop. claimNextRun's durable session mutex refuses every other row of the
 * session while that row holds a live lease, so a queued successor waits with
 * attempts=0 / startedAt=null and no detector sees it, while the busy surfaces
 * report running:true.
 *
 * The fix: when a session has a waiting row AND a 'running' row whose lease
 * lapsed past HEAD_OF_LINE_GRACE_MS AND no Redis run-lock is held, the wedged
 * row is finalized 'interrupted' (resumable checkpoint kept) or 'failed' (no
 * checkpoint). Both are claimable, so the successor starts within one pass.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  agentRun: {
    findMany: jest.fn(async () => []),
    findFirst: jest.fn(async () => null),
    updateMany: jest.fn(async () => ({ count: 0 })),
  },
  chatCodingState: { updateMany: jest.fn(async () => ({ count: 0 })), findMany: jest.fn(async () => []) },
  agentEvent: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  runToolReceipt: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 0 })) },
  hookEvent: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 0 })) },
  crossModelChat: { findMany: jest.fn(async () => []) },
  $queryRaw: jest.fn(async () => []),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./coding-data.service', () => ({ sweepOrphanedRunningSessions: jest.fn(async () => 0) }));
jest.mock('./worktree-snapshot.service', () => ({
  __esModule: true,
  sweepSnapshotHygiene: jest.fn(async () => null),
  sweepSnapshotLockLitter: jest.fn(async () => null),
}));

const mockLocked: jest.Mock = jest.fn(async () => false);
jest.mock('./session-run-lock', () => ({
  isSessionRunLockedStrict: (...a: any[]) => mockLocked(...(a as [])),
}));

const mockMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: (...a: any[]) => mockMetric(...a),
  sweepLoopMetrics: jest.fn(async () => ({ deleted: 0 })),
  LOOP_METRIC_KINDS: { RUN_STUCK_HEAD_RECONCILED: 'run_stuck_head_reconciled' },
}));

import * as reaperModule from './run-reaper';

// Read through `any` so this suite compiles against a reaper without the rule
// and fails on behaviour, not on a missing export.
const reaper: any = reaperModule;

const SESSION = 'sess-wedged';
const HEAD_RUN = 'run-head';
const HOUR = 60 * 60 * 1000;

const CP = {
  version: 1,
  messages: [{ role: 'system', content: 'sys' }],
  step: 1, stepBudget: 200, phase: 'preModel',
  compactionCount: 0, modelErrored: false, modelErrorRecoveries: 0, repetitionRetries: 0,
  leakRetries: 0, autoContinueRounds: 0, autoVerifyIters: 0, lastPlanSig: '',
  lastContinueDiffHash: '', continueStalls: 0, selfAudited: false, lastToolSig: '',
  repeatCount: 0, runStartedAt: 1700000000000, deadlineOffsetMs: 0,
  recentDiffHashes: [], failureSigCounts: {}, usageRunId: 'rABC',
};

type Head = { id: string; sessionId: string; leaseExpiresAt: Date | null; checkpoint?: unknown };

/** Route agentRun.findMany by query shape: the waiting-session page carries
 *  `distinct`, the head read carries `status: 'running'`. Everything else
 *  (the GC walks) reads empty. */
function wire(heads: Head[], waiting: Array<{ sessionId: string }> = [{ sessionId: SESSION }]) {
  mockPrisma.agentRun.findMany.mockImplementation(async (a: any) => {
    if (a?.distinct) return waiting;
    if (a?.where?.status === 'running') return heads;
    return [];
  });
}

function finalize(now?: number): Promise<number> {
  const fn = reaper.finalizeStuckHeadOfLineRuns;
  expect(typeof fn).toBe('function');
  return fn(now);
}

function headWrites(): any[] {
  return mockPrisma.agentRun.updateMany.mock.calls
    .map((c: any[]) => c[0])
    .filter((a: any) => a?.where?.id === HEAD_RUN);
}

beforeEach(() => {
  jest.clearAllMocks();
  reaper.__resetReaperCursorsForTests();
  mockLocked.mockResolvedValue(false);
  mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.agentRun.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw.mockResolvedValue([]);
});

describe('runAgentRunReaper — a wedged head-of-line run is reconciled in one pass', () => {
  it('a running row whose lease lapsed an hour ago, with no run-lock and a queued successor → finalized interrupted (resumable)', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - HOUR), checkpoint: CP }]);
    mockPrisma.agentRun.updateMany.mockImplementation(async (a: any) => ({ count: a?.where?.id === HEAD_RUN ? 1 : 0 }));

    await reaper.runAgentRunReaper();

    const writes = headWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0].data.status).toBe('interrupted');
    expect(writes[0].data.leaseExpiresAt).toBeNull();
    expect(writes[0].data.workerId).toBeNull();
    expect(mockLocked).toHaveBeenCalledWith(SESSION);
  });

  it('a running row with a LIVE lease is left alone by the pass', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() + 3 * 60_000), checkpoint: CP }]);
    await reaper.runAgentRunReaper();
    expect(headWrites()).toHaveLength(0);
  });
});

describe('finalizeStuckHeadOfLineRuns', () => {
  it('reads waiting sessions first, then their wedged running rows, and writes a guarded update', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - HOUR), checkpoint: CP }]);

    await expect(finalize()).resolves.toBe(1);

    const [pageArgs] = mockPrisma.agentRun.findMany.mock.calls[0];
    expect(pageArgs.where.status).toEqual({ in: ['queued', 'interrupted'] });
    expect(pageArgs.distinct).toEqual(['sessionId']);
    expect(pageArgs.orderBy).toEqual({ sessionId: 'asc' });
    const [headArgs] = mockPrisma.agentRun.findMany.mock.calls[1];
    expect(headArgs.where.sessionId).toEqual({ in: [SESSION] });
    expect(headArgs.where.status).toBe('running');
    expect(headArgs.where.leaseExpiresAt.lt).toBeInstanceOf(Date);

    const [args] = mockPrisma.agentRun.updateMany.mock.calls[0];
    // Guarded on the same predicate: a claim that re-stamps the lease makes it a no-op.
    expect(args.where).toEqual({ id: HEAD_RUN, status: 'running', leaseExpiresAt: { lt: expect.any(Date) } });
    expect(args.data.status).toBe('interrupted');
    expect(args.data.error).toContain('head-of-line lease lapse');
    expect(args.data.finishedAt).toBeUndefined(); // still resumable — not a terminal finalize

    await new Promise((r) => setImmediate(r));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'run_stuck_head_reconciled',
      sessionId: SESSION,
      runId: HEAD_RUN,
      meta: expect.objectContaining({ outcome: 'interrupted' }),
    }));
  });

  it('no resumable checkpoint → failed (terminal, claimable rows behind it start)', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - 30 * 60_000), checkpoint: null }]);
    await expect(finalize()).resolves.toBe(1);
    const data = mockPrisma.agentRun.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe('failed');
    expect(data.finishedAt).toBeInstanceOf(Date);
    expect(data.leaseExpiresAt).toBeNull();
  });

  it('a lease that lapsed INSIDE the grace window is not convicted yet', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - 10_000), checkpoint: CP }]);
    await expect(finalize()).resolves.toBe(0);
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
    expect(reaper.HEAD_OF_LINE_GRACE_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('a held run-lock protects the row even with a lapsed lease (an executor is alive somewhere)', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - HOUR), checkpoint: CP }]);
    mockLocked.mockResolvedValue(true);
    await expect(finalize()).resolves.toBe(0);
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('fails closed: a lock read error aborts the pass and writes nothing', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - HOUR), checkpoint: CP }]);
    mockLocked.mockRejectedValue(new Error('redis down'));
    await expect(finalize()).resolves.toBe(0);
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('fails closed: a row with no lease at all is not convicted on absence of proof', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: null, checkpoint: CP }]);
    await expect(finalize()).resolves.toBe(0);
    expect(mockLocked).not.toHaveBeenCalled();
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('fails closed: a candidate read error writes nothing and never throws', async () => {
    mockPrisma.agentRun.findMany.mockRejectedValue(new Error('db down'));
    await expect(finalize()).resolves.toBe(0);
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('an UPDATE that matches 0 rows (a live claim won the race) is not counted', async () => {
    wire([{ id: HEAD_RUN, sessionId: SESSION, leaseExpiresAt: new Date(Date.now() - HOUR), checkpoint: CP }]);
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 0 });
    await expect(finalize()).resolves.toBe(0);
    await new Promise((r) => setImmediate(r));
    expect(mockMetric).not.toHaveBeenCalled();
  });

  it('no session has work waiting → leases are never read', async () => {
    wire([], []);
    await expect(finalize()).resolves.toBe(0);
    expect(mockPrisma.agentRun.findMany).toHaveBeenCalledTimes(1);
  });

  it('the waiting-session page rotates past the cap so a wedged session beyond it is reached', async () => {
    const cap = reaper.HEAD_OF_LINE_SCAN_CAP;
    const fullPage = Array.from({ length: cap }, (_, i) => ({ sessionId: `s-${String(i).padStart(3, '0')}` }));
    wire([], fullPage);
    await finalize();
    wire([], [{ sessionId: 's-zzz' }]);
    await finalize();
    const second = mockPrisma.agentRun.findMany.mock.calls.filter((c: any[]) => c[0]?.distinct)[1][0];
    expect(second.where.sessionId).toEqual({ gt: fullPage[cap - 1].sessionId });
    // A short page resets the cursor back to the start.
    wire([], [{ sessionId: 's-zzz' }]);
    await finalize();
    const third = mockPrisma.agentRun.findMany.mock.calls.filter((c: any[]) => c[0]?.distinct)[2][0];
    expect(third.where.sessionId).toBeUndefined();
  });
});
