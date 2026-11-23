/**
 * Claim-stall alert (reaper rule (k)).
 *
 * The failure it exists for: the only coding executor stops, every coding run
 * sits at status='queued' / attempts=0 / startedAt=NULL, and since a claim that
 * never runs cannot fail, no error row is written anywhere — the fleet reads as
 * healthy until the executor returns and claims the whole backlog in one burst.
 *
 * Pins:
 *   - that shape (old claimable backlog, no run_queue_wait row in the window)
 *     convicts, and a reaper pass reports it (error log + one metric row);
 *   - every healthy state acquits: idle fleet, busy fleet, young backlog, the
 *     exact boundary, a requeue that keeps claiming;
 *   - the guard reads the claim loop's OWN predicate (claimableRowsSql + the
 *     session mutex), so the watched population cannot drift from the
 *     consumed one.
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
  $queryRaw: jest.fn(async () => []),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('./coding-data.service', () => ({ sweepOrphanedRunningSessions: jest.fn(async () => 0) }));
jest.mock('./worktree-snapshot.service', () => ({
  __esModule: true,
  sweepSnapshotHygiene: jest.fn(async () => null),
  sweepSnapshotLockLitter: jest.fn(async () => null),
}));
const mockMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  sweepLoopMetrics: jest.fn(async () => ({ deleted: 0 })),
  recordLoopMetric: (...a: any[]) => mockMetric(...a),
  LOOP_METRIC_KINDS: { RUN_CLAIM_STALL: 'run_claim_stall', RUN_QUEUE_WAIT: 'run_queue_wait' },
}));

import logger from '../../../utils/logger';
import { runAgentRunReaper } from './run-reaper';

const NOW = new Date('2026-01-10T20:00:00.000Z');
const MIN = 60 * 1000;

/** Render one tagged-template call ((strings, ...values)) to text, Prisma.Sql values included. */
function renderCall(args: unknown[]): string {
  const [head, ...values] = args;
  const strings = Array.isArray(head) ? (head as readonly string[]) : [String(head ?? '')];
  const render = (v: unknown): string => {
    if (v && typeof v === 'object' && 'sql' in (v as object)) return String((v as { sql: string }).sql);
    if (v && typeof v === 'object' && 'strings' in (v as object)) return (v as { strings: string[] }).strings.join('');
    if (v instanceof Date) return v.toISOString();
    return String(v ?? '');
  };
  return strings.join('?') + (values.length ? ' ' + values.map(render).join(' ') : '');
}

/** $queryRaw double routed by SQL text; records every query it saw. */
function rawDb(opts: { oldest?: { id: string; sessionId: string; createdAt: Date; claimableSince?: Date } | null; recentClaim?: boolean; claimable?: number }) {
  const seen: string[] = [];
  const $queryRaw = jest.fn(async (...args: unknown[]) => {
    const text = renderCall(args);
    seen.push(text);
    if (text.includes('FROM "loop_metrics"')) return opts.recentClaim ? [{ id: 'lm-1' }] : [];
    if (text.includes('COUNT(*)')) return [{ n: opts.claimable ?? 0 }];
    if (text.includes('FROM "agent_runs"')) return opts.oldest ? [opts.oldest] : [];
    return [];
  });
  return { db: { $queryRaw } as any, seen };
}

/** Loaded lazily so a missing module fails these cases, not the whole file. */
async function stallModule(): Promise<any> {
  return import('./run-claim-stall');
}

const backlog = (ageMs: number) => ({ id: 'run-oldest', sessionId: 'sess-oldest', createdAt: new Date(NOW.getTime() - ageMs) });

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$queryRaw.mockResolvedValue([]);
});

describe('reaper pass — a claim stall is reported', () => {
  it('an old claimable backlog with no claim in the window → error log + one run_claim_stall metric row', async () => {
    const { db } = rawDb({ oldest: backlog(7 * 60 * MIN), recentClaim: false, claimable: 16 });
    // The GC walk also reads agent_events through $queryRaw; route every query.
    mockPrisma.$queryRaw.mockImplementation(db.$queryRaw);

    await runAgentRunReaper();

    const errors = (logger.error as jest.Mock).mock.calls.map((c) => String(c[0]));
    expect(errors.some((m) => m.includes('CLAIM STALL') && m.includes('run-oldest') && m.includes('16 claimable'))).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'run_claim_stall',
      sessionId: 'sess-oldest',
      unit: 'ms',
      meta: expect.objectContaining({ oldestRunId: 'run-oldest', claimable: 16 }),
    }));
  });

  it('a healthy pass (a claim landed) logs no stall and records nothing', async () => {
    const { db } = rawDb({ oldest: backlog(40 * MIN), recentClaim: true, claimable: 1 });
    mockPrisma.$queryRaw.mockImplementation(db.$queryRaw);
    await runAgentRunReaper();
    expect((logger.error as jest.Mock).mock.calls.some((c) => String(c[0]).includes('CLAIM STALL'))).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(mockMetric).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'run_claim_stall' }));
  });

  it('a failing check never throws out of the pass', async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error('db down'));
    await expect(runAgentRunReaper()).resolves.toBeUndefined();
  });
});

describe('detectClaimStall — convicts the stall shape', () => {
  it('the oldest claimable row waited hours and no claim landed → stall with its id, session, age and count', async () => {
    const { detectClaimStall } = await stallModule();
    const { db } = rawDb({ oldest: backlog(7 * 60 * MIN), recentClaim: false, claimable: 16 });
    const out = await detectClaimStall({ now: NOW }, db);
    expect(out).toEqual({ oldestRunId: 'run-oldest', oldestSessionId: 'sess-oldest', oldestAgeMs: 7 * 60 * MIN, claimable: 16 });
  });

  it('the same backlog acquits the moment a claim lands', async () => {
    const { detectClaimStall } = await stallModule();
    expect(await detectClaimStall({ now: NOW }, rawDb({ oldest: backlog(6 * 60 * MIN), recentClaim: false, claimable: 5 }).db)).not.toBeNull();
    expect(await detectClaimStall({ now: NOW }, rawDb({ oldest: backlog(6 * 60 * MIN), recentClaim: true, claimable: 5 }).db)).toBeNull();
  });
});

describe('detectClaimStall — acquits every healthy state', () => {
  it('an idle fleet: no claimable row → null, and the metric table is never read', async () => {
    const { detectClaimStall } = await stallModule();
    const { db, seen } = rawDb({ oldest: null });
    expect(await detectClaimStall({ now: NOW }, db)).toBeNull();
    expect(seen.some((t) => t.includes('loop_metrics'))).toBe(false);
  });

  it('a busy fleet: a claim landed inside the window → null', async () => {
    const { detectClaimStall } = await stallModule();
    expect(await detectClaimStall({ now: NOW }, rawDb({ oldest: backlog(4 * 60 * MIN), recentClaim: true, claimable: 9 }).db)).toBeNull();
  });

  it('a backlog younger than the ceiling → null', async () => {
    const { detectClaimStall } = await stallModule();
    expect(await detectClaimStall({ now: NOW }, rawDb({ oldest: backlog(5 * MIN), recentClaim: false, claimable: 3 }).db)).toBeNull();
  });

  it('a row exactly at the ceiling is not yet a stall (the boundary is exclusive)', async () => {
    const { detectClaimStall, CLAIM_STALL_CEILING_MS } = await stallModule();
    expect(await detectClaimStall({ now: NOW }, rawDb({ oldest: backlog(CLAIM_STALL_CEILING_MS), recentClaim: false, claimable: 1 }).db)).toBeNull();
  });

  it('a malformed createdAt never convicts', async () => {
    const { detectClaimStall } = await stallModule();
    const { db } = rawDb({ oldest: { id: 'r', sessionId: 's', createdAt: new Date('not a date') }, recentClaim: false, claimable: 1 });
    expect(await detectClaimStall({ now: NOW }, db)).toBeNull();
  });
});

describe('detectClaimStall — measures the current WAIT, not the row\'s age', () => {
  // A RE-claim of an interrupted / stale-running row writes no run_queue_wait
  // row, so a long run a worker restart just interrupted (created hours ago)
  // used to read as a stall on the next pass.
  const interrupted = (createdAgoMs: number, claimableAgoMs: number) => ({
    id: 'run-interrupted',
    sessionId: 'sess-long',
    createdAt: new Date(NOW.getTime() - createdAgoMs),
    claimableSince: new Date(NOW.getTime() - claimableAgoMs),
  });

  it('a long run interrupted moments ago (created hours ago) is NOT a stall', async () => {
    const { detectClaimStall } = await stallModule();
    const { db } = rawDb({ oldest: interrupted(6 * 60 * MIN, 2 * MIN), recentClaim: false, claimable: 1 });
    expect(await detectClaimStall({ now: NOW }, db)).toBeNull();
  });

  it('the same row still unclaimed past the ceiling IS a stall, aged from when its wait began', async () => {
    const { detectClaimStall } = await stallModule();
    const { db } = rawDb({ oldest: interrupted(6 * 60 * MIN, 20 * MIN), recentClaim: false, claimable: 1 });
    expect(await detectClaimStall({ now: NOW }, db)).toEqual({
      oldestRunId: 'run-interrupted', oldestSessionId: 'sess-long', oldestAgeMs: 20 * MIN, claimable: 1,
    });
  });

  it('the oldest-row query selects AND orders by the claimable-since expression', async () => {
    const { detectClaimStall, claimableSinceSql } = await stallModule();
    const { db, seen } = rawDb({ oldest: backlog(60 * MIN), recentClaim: false, claimable: 2 });
    await detectClaimStall({ now: NOW }, db);
    const oldestQuery = seen.find((t) => t.includes('FROM "agent_runs"') && t.includes('LIMIT 1'))!;
    expect(oldestQuery).toBeDefined();
    expect(oldestQuery).toMatch(/AS "claimableSince"/);
    expect(oldestQuery).toMatch(/ORDER BY \? ASC/); // the ordered expression is a fragment, not "createdAt"
    expect(oldestQuery).not.toMatch(/ORDER BY "createdAt"/);
    const expr = claimableSinceSql().sql as string;
    // Queued rows: creation or a lapsed requeue backoff — never updatedAt.
    expect(expr).toMatch(/WHEN status = 'queued'\s+THEN GREATEST\("createdAt", "leaseExpiresAt"\)/);
    // Interrupted / stale running: the last transition (updatedAt) or the lapsed lease.
    expect(expr).toMatch(/ELSE GREATEST\("createdAt", "updatedAt", "leaseExpiresAt"\)/);
    expect(oldestQuery.split(expr).length - 1).toBe(2); // selected + ordered
  });
});

describe('detectClaimStall — reads the claim loop\'s own predicate', () => {
  it('both agent_runs queries embed the claimable predicate AND the session mutex', async () => {
    const { detectClaimStall } = await stallModule();
    const { db, seen } = rawDb({ oldest: backlog(60 * MIN), recentClaim: false, claimable: 2 });
    await detectClaimStall({ now: NOW }, db);
    const agentRunsQueries = seen.filter((t) => t.includes('FROM "agent_runs"') && !t.includes('loop_metrics'));
    expect(agentRunsQueries.length).toBe(2); // oldest-row SELECT + COUNT
    for (const text of agentRunsQueries) {
      expect(text).toMatch(/status = 'queued' AND \("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now\(\)\)/);
      expect(text).toMatch(/OR status = 'interrupted'/);
      expect(text).toMatch(/status = 'running' AND "leaseExpiresAt" < now\(\)/);
      expect(text).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM "agent_runs" r2/);
      expect(text).toMatch(/r2\."leaseExpiresAt" > now\(\)/);
    }
  });

  it('the claim loop and the guard share ONE fragment definition', async () => {
    const claim = await import('./run-claim');
    expect(typeof (claim as any).claimableRowsSql).toBe('function');
    expect(typeof (claim as any).sessionMutexSql).toBe('function');
  });

  it('the recent-claim probe reads run_queue_wait by kind inside the window', async () => {
    const { detectClaimStall } = await stallModule();
    const { db, seen } = rawDb({ oldest: backlog(60 * MIN), recentClaim: false, claimable: 2 });
    await detectClaimStall({ now: NOW }, db);
    const metricQuery = seen.find((t) => t.includes('FROM "loop_metrics"'));
    expect(metricQuery).toMatch(/"kind" = 'run_queue_wait'/);
    expect(metricQuery).toMatch(/"createdAt" >= /);
    expect(metricQuery).toContain(new Date(NOW.getTime() - 15 * MIN).toISOString());
  });
});
