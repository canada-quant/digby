/**
 * REPLAY — ticket 147b0052 (2026-11-12): "Queued-never-claimed coding run holds
 * a lane 'running' 2h+; stop_run says stopping:true but never finalises; steers
 * queue behind it".
 *
 * THE SHAPE, from the fleet supervisor's own receipts:
 *  - chat c2daf73a run c4394dce: created 21:05:45Z, startedAt 23:17:07Z — the
 *    row sat `queued` with attempts 0 for 2 h 11 min while get_chat_status
 *    reported running:true (chatUsd 0.00 — no token was ever spent).
 *  - chat 395f0a74 run 41472550: created 23:17:16Z, startedAt 00:02:47Z —
 *    45 min 31 s in the same state. A third row (17557157) lost 8 min 56 s the
 *    same way. Three sightings, one shape.
 *  - stop_run was issued TWICE against the first row; both answered
 *    `{stopping:true}` and the row was still `queued`.
 *
 * THE DEFECT THIS PINS (why a stop could not land):
 *   getActiveRunForSession (run-state.ts) returns a `queued` row as the active
 *   run, and `isStopOrphan` (orphan-stop.ts) deliberately answers false for
 *   status !== 'running' — its 5c45b384 contract is about a row whose LEASE
 *   lapsed. So a queued row fell through to the COOPERATIVE path in
 *   control-tools.ts, which writes one Redis cancel key
 *   (`coding:session:cancel:<id>`, EX 600) and promises "finalizes at its next
 *   cancel poll". But the ONLY consumer of that key is a LIVE executor's 2 s
 *   poll (run-executor.ts cancelPoll) — and a never-claimed row has no
 *   executor at all. Nothing consumes it, it expires after 10 minutes, and the
 *   row stays `queued` (still busy: chat-busy.ts hasActiveAgentRun counts
 *   `queued`, so every surface keeps reading running:true). A worker that
 *   claims the row MORE than 600 s later never sees the request at all.
 *
 * THE FIX ASSERTED HERE: a queued row has no executor by definition, so a stop
 * writes the DURABLE row directly (guarded `status:'queued'`) instead of
 * leaving a key nothing will read — and does NOT leave the cancel key behind,
 * because a stale key would cancel an innocent FUTURE run of the session when
 * a worker finally claims it. A row a worker claimed in the same instant is
 * never clobbered (guarded update returns count 0).
 *
 * What proves it right: the queued row becomes terminal with finishedAt
 * stamped, the session heals to 'ready' when nothing else of it is claimable,
 * a stranded steer is recovered rather than swallowed, a row claimed
 * concurrently is left alone, and the LONG-standing 5c45b384 behaviour
 * (lease-lapsed `running` rows) is unchanged.
 */

const mockPrisma: any = {
  agentRun: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
    count: jest.fn(async () => 0),
  },
  chatCodingState: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async (): Promise<any> => ({ status: 'running' })),
  },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockAppendEvent = jest.fn(async () => {});
jest.mock('./run-state', () => ({
  __esModule: true,
  trimTerminalCheckpoint: () => ({ version: 1, terminal: true, status: 'cancelled', step: 3 }),
  appendAgentEvent: (...a: any[]) => (mockAppendEvent as any)(...a),
  getMaxAgentEventSeq: jest.fn(async () => 7),
}));

const mockMetric = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockMetric(...a),
  LOOP_METRIC_KINDS: {
    STOP_ORPHAN_FINALIZED: 'stop_orphan_finalized',
    STOP_QUEUED_FINALIZED: 'stop_queued_finalized',
  },
}));

const mockDrainSteers = jest.fn(async (..._a: any[]): Promise<any> => null);
jest.mock('./session-run-lock', () => ({
  __esModule: true,
  drainSteerMessages: (...a: any[]) => mockDrainSteers(...a),
  // The stuck-session heal takes the run lock before flipping the flag (a
  // dispatch committing ready→running between the count and the write must not
  // get stomped). Default: unlocked, so the heal is reachable in tests.
  isSessionRunLockedStrict: jest.fn(async () => false),
}));

// steer-recovery.ts queues a NEW follow-up run from drained steers — the exact
// behaviour a STOP must not trigger. Mocked so the test can prove it is never
// reached (the real module would queue a run and resurrect the stopped lane).
const mockRecoverSteers = jest.fn(async (..._a: any[]) => true);
jest.mock('./steer-recovery', () => ({
  __esModule: true,
  recoverStrandedSteers: (...a: any[]) => mockRecoverSteers(...a),
}));

import {
  isStopOrphan,
  isUnclaimedQueued,
  finalizeStoppedOrphan,
  finalizeUnclaimedStop,
  healStuckSessionState,
  queuedUnclaimedMs,
  NEVER_CLAIMED_MIN_MS,
  StopTargetRow,
} from './orphan-stop';

const RUN = 'c4394dce-87dd-4fb6-90c0-f0f01bed6203';
const SESSION = 'c2daf73a-a5f0-491c-a3d2-f3948ee5c503';
const MIN = 60_000;

const row = (over: Partial<StopTargetRow> = {}): StopTargetRow => ({
  id: RUN, status: 'queued', startedAt: null, attempts: 0, ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('isUnclaimedQueued — a queued row has no executor to hear a stop (ticket 147b0052)', () => {
  it('a never-claimed queued row (startedAt null) is unclaimed', () => {
    expect(isUnclaimedQueued(row())).toBe(true);
  });

  it('a queued row that already ran before (startedAt set) is NOT "never claimed"', () => {
    // A requeued row (cold retry / lock-contention backoff) has an executor
    // history; the age surface must not call it never-claimed.
    expect(isUnclaimedQueued(row({ startedAt: new Date(Date.now() - 5 * MIN) }))).toBe(false);
  });

  it('a running / terminal / missing row is not a queued stop target', () => {
    expect(isUnclaimedQueued(row({ status: 'running' }))).toBe(false);
    expect(isUnclaimedQueued(row({ status: 'completed' }))).toBe(false);
    expect(isUnclaimedQueued(null)).toBe(false);
  });

  it('the 5c45b384 contract is untouched: a queued row is still not a LEASE orphan', () => {
    // A queued row is claimed, not polled — the lease tier must not convict it.
    expect(isStopOrphan(row())).toBe(false);
  });
});

describe('queuedUnclaimedMs — the "queued, never claimed, age > N min" lane state (ask b)', () => {
  it('measures createdAt → now for a never-claimed row', () => {
    const createdAt = new Date(Date.now() - 2 * 60 * MIN); // the 2 h 11 min sighting
    expect(queuedUnclaimedMs(row({ createdAt }))).toBeGreaterThan(119 * MIN);
  });

  it('is null for anything that is not a never-claimed queued row', () => {
    expect(queuedUnclaimedMs(row({ startedAt: new Date() }))).toBeNull();
    expect(queuedUnclaimedMs(row({ status: 'running' }))).toBeNull();
    expect(queuedUnclaimedMs(null)).toBeNull();
  });

  it('the standing threshold is a positive, human-scale number of minutes', () => {
    expect(NEVER_CLAIMED_MIN_MS).toBeGreaterThan(0);
    expect(NEVER_CLAIMED_MIN_MS).toBeLessThanOrEqual(5 * MIN);
  });
});

describe('finalizeUnclaimedStop — the stop lands durably with no executor (ticket 147b0052)', () => {
  it('cancels the queued row directly, with finishedAt stamped, on the queued predicate', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    const out = await finalizeUnclaimedStop(SESSION, RUN, { requestedBy: 'sup-1', reason: 'lane stuck', seam: 'stop_run' });

    expect(out.finalized).toBe(true);
    const [args] = mockPrisma.agentRun.updateMany.mock.calls[0];
    // The guard is the queued status ITSELF — a worker that claimed the row in
    // the same instant wins the race and this write matches nothing.
    expect(args.where).toEqual({ id: RUN, status: 'queued' });
    expect(args.data.status).toBe('cancelled');
    expect(args.data.finishedAt).toBeInstanceOf(Date);
    // The reason names the mechanism so a later reader can tell a direct stop
    // on an unclaimed row from a cooperative poll-driven cancel.
    expect(args.data.error).toContain('never claimed by any worker');
    expect(args.data.error).toContain('sup-1');
    expect(args.data.workerId).toBeNull();
  });

  it('does NOT leave a cancel key behind — the caller must skip requestRunCancel', async () => {
    // The writer cannot write Redis itself; what it must do is REPORT that the
    // row is terminal so the stop path never reaches the cooperative branch
    // (a surviving key would cancel an innocent FUTURE run at claim time).
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(out.finalized).toBe(true);
    expect(out.cancelKeyNeeded).toBe(false);
  });

  it('drains a stranded steer and SURFACES it instead of swallowing it (ask c)', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
    // Three supervisor steers were silently swallowed in the sighting.
    mockDrainSteers.mockResolvedValueOnce({ text: 'steer one\n\nsteer two', entries: [{ text: 'steer one' }, { text: 'steer two' }] });

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(mockDrainSteers).toHaveBeenCalledWith(SESSION);
    // Surfaced on the envelope so the caller can report it — never dropped.
    expect(out.strandedSteers).toEqual({ count: 2, text: 'steer one\n\nsteer two' });
  });

  it('does NOT re-queue a follow-up run from the drained steer — stop means stop', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
    mockDrainSteers.mockResolvedValueOnce({ text: 'a steer', entries: [{ text: 'a steer' }] });
    // steer-recovery.ts would queue a NEW run, resurrecting the lane the caller
    // just stopped. The drain path must not reach for it.

    await finalizeUnclaimedStop(SESSION, RUN);

    expect(mockRecoverSteers).not.toHaveBeenCalled();
  });

  it('no stranded steer → the field is null (nothing invented)', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
    mockDrainSteers.mockResolvedValueOnce(null);

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(out.strandedSteers).toBeNull();
  });

  it('a row a worker CLAIMED concurrently is never clobbered (count 0 → not finalized)', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 0 });

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(out.finalized).toBe(false);
    // The caller then owns the cooperative path for the now-live run.
    expect(out.cancelKeyNeeded).toBe(true);
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('a row that is no longer queued on the fresh read is left alone', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() + 5 * MIN), startedAt: new Date() });

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(out.finalized).toBe(false);
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('heals the session to ready once nothing else of it is claimable', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    await finalizeUnclaimedStop(SESSION, RUN);

    const [heal] = mockPrisma.chatCodingState.updateMany.mock.calls[0];
    expect(heal.where).toEqual({ id: SESSION, status: 'running' });
    expect(heal.data).toEqual({ status: 'ready', errorMessage: null });
  });

  it('writes a transcript note naming the mechanism', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    await finalizeUnclaimedStop(SESSION, RUN);

    expect(mockAppendEvent).toHaveBeenCalledWith(RUN, 8, 'error', expect.objectContaining({ message: expect.stringContaining('never claimed') }));
  });

  it('records the drained steer IN THE TRANSCRIPT, not only the envelope (ask c)', async () => {
    // The REST Stop button's client reads only `{stopping}` and the controller
    // writes no note, so an envelope-only field is drained and discarded. The
    // steer must land somewhere DURABLE or it is the silent swallow ask (c)
    // exists to prevent. Without this the message would never contain "steer".
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
    mockDrainSteers.mockResolvedValueOnce({ text: 'please also fix the flaky test', entries: [{ text: 'please also fix the flaky test' }] });

    await finalizeUnclaimedStop(SESSION, RUN);

    expect(mockAppendEvent).toHaveBeenCalledWith(
      RUN, 8, 'error',
      expect.objectContaining({ message: expect.stringContaining('please also fix the flaky test') }),
    );
  });

  it('emits its own metric kind, distinct from the lease-orphan one', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    await finalizeUnclaimedStop(SESSION, RUN, { seam: 'stop_run' });

    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'stop_queued_finalized', sessionId: SESSION, runId: RUN,
      meta: expect.objectContaining({ seam: 'stop_run' }),
    }));
  });

  it('never throws: a DB failure is reported, not propagated into the stop tool', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'queued', checkpoint: null, leaseExpiresAt: null, startedAt: null });
    mockPrisma.agentRun.updateMany.mockRejectedValue(new Error('connection reset'));

    const out = await finalizeUnclaimedStop(SESSION, RUN);

    expect(out.finalized).toBe(false);
    expect(out.error).toContain('connection reset');
  });
});

describe('healStuckSessionState — the flag can lie with NO run row (ticket 147b0052)', () => {
  const { isSessionRunLockedStrict } = jest.requireMock('./session-run-lock') as any;

  it('heals a stuck running flag to ready when nothing is claimable', async () => {
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'running' });
    mockPrisma.agentRun.count.mockResolvedValue(0);
    isSessionRunLockedStrict.mockResolvedValue(false);
    mockPrisma.chatCodingState.updateMany.mockResolvedValue({ count: 1 });

    const out = await healStuckSessionState(SESSION);

    expect(out?.healed).toBe(true);
    const [args] = mockPrisma.chatCodingState.updateMany.mock.calls[0];
    expect(args.where).toEqual({ id: SESSION, status: 'running' });
    expect(args.data).toEqual({ status: 'ready', errorMessage: null });
  });

  it('does nothing when the flag is not running', async () => {
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'ready' });

    expect(await healStuckSessionState(SESSION)).toBeNull();
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('does NOT heal while a claimable row exists — and counts `interrupted` (claimable unconditionally)', async () => {
    // claimNextRun's predicate is `queued OR interrupted OR running(stale lease)`,
    // so a resumable interrupted row is work the fleet still owes. Counting only
    // queued/running here would flip the flag and answer "it is idle" beside it.
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'running' });
    mockPrisma.agentRun.count.mockResolvedValue(1);
    isSessionRunLockedStrict.mockResolvedValue(false);

    expect(await healStuckSessionState(SESSION)).toBeNull();
    // The guard's own where-clause is the assertion that pins `interrupted`.
    const [args] = mockPrisma.agentRun.count.mock.calls[0];
    expect(args.where.status.in).toEqual(['queued', 'running', 'interrupted']);
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('does NOT heal while an instance holds the run lock (a dispatch is mid-flight)', async () => {
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'running' });
    mockPrisma.agentRun.count.mockResolvedValue(0);
    isSessionRunLockedStrict.mockResolvedValue(true);

    expect(await healStuckSessionState(SESSION)).toBeNull();
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('fails CLOSED: a Redis error on the lock read declines the heal instead of stomping a live run', async () => {
    mockPrisma.chatCodingState.findUnique.mockResolvedValue({ status: 'running' });
    mockPrisma.agentRun.count.mockResolvedValue(0);
    isSessionRunLockedStrict.mockRejectedValue(new Error('redis down'));

    expect(await healStuckSessionState(SESSION)).toBeNull();
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('never throws into the stop tool: a DB failure returns null', async () => {
    mockPrisma.chatCodingState.findUnique.mockRejectedValue(new Error('connection reset'));

    expect(await healStuckSessionState(SESSION)).toBeNull();
  });
});

describe('the 5c45b384 lease-orphan contract still holds beside the queued tier', () => {
  it('a running row with a lapsed lease is still finalized cancelled, unchanged', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() - MIN) });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    const out = await finalizeStoppedOrphan(SESSION, RUN, { seam: 'stop_run' });

    expect(out.finalized).toBe(true);
    expect(out.cancelKeyNeeded).toBe(false);
    const [args] = mockPrisma.agentRun.updateMany.mock.calls[0];
    expect(args.where).toEqual({ id: RUN, status: 'running', leaseExpiresAt: { lt: expect.any(Date) } });
  });
});