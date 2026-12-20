/**
 * REPLAY — ticket 5c45b384 (2026-11-09): "stop_run does not finalize a stuck
 * coding continuation".
 *
 * THE MISHAP, verbatim from the ticket: Schooltime lane fa1ba237 finished its
 * deliverable but continuation run 80356cb0 stayed `running`. A stop at 21:43Z,
 * then a fresh stop_run at ~22:00Z, again answered `{stopping:true}` promising
 * finalization "at the next cancel poll (≤2s)". Two bounded waits (30 s + 60 s)
 * and fresh get_chat_status / get_run_receipts reads still showed `running`,
 * currentStep 3, `finishedAt:null`, with the newest receipt from 21:37Z. The
 * session could not be archived (archive_chat 409s on a 'running' satellite).
 *
 * THE MECHANISM THIS PINS: the stop path wrote ONLY a Redis key
 * (`coding:session:cancel:<id>`), whose sole consumer is the LIVE executor's 2 s
 * poll — and the only writer of `status:'cancelled'` for a running row is that
 * executor's `finally`. With the executor gone (SIGKILL / container replaced by
 * a deploy / OOM) nothing consumes the key, it expires (EX 600), and the row
 * reads `running` forever. A stop promise that no process can keep is a
 * dishonest envelope; these tests assert it is now either FINALIZED directly or
 * reported honestly.
 *
 * What proves it right: with a LAPSED lease the row is finalized 'cancelled'
 * (finishedAt stamped) and no cancel key is left behind; with a LIVE lease a
 * live executor exists and gets the cooperative key exactly as before; with an
 * unknown lease nothing is finalized (uncertainty never ends a run); and a row
 * a live claim re-acquired during the write is never clobbered.
 */

const mockPrisma: any = {
  agentRun: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
    count: jest.fn(async () => 0),
  },
  chatCodingState: { updateMany: jest.fn(async () => ({ count: 1 })) },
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
  LOOP_METRIC_KINDS: { STOP_ORPHAN_FINALIZED: 'stop_orphan_finalized' },
}));

import { isStopOrphan, finalizeStoppedOrphan, StopTargetRow } from './orphan-stop';

const RUN = '80356cb0-48e1-4785-ae34-660469886f15';
const SESSION = 'fa1ba237-8283-4ba4-b4ae-6bf70caf1c00';

const row = (over: Partial<StopTargetRow> = {}): StopTargetRow => ({
  id: RUN, status: 'running', leaseExpiresAt: new Date(Date.now() - 60_000), ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('isStopOrphan — who can still hear a stop (ticket 5c45b384)', () => {
  it('a running row with a LAPSED lease has no executor left → orphan', () => {
    expect(isStopOrphan(row())).toBe(true);
  });

  it('a running row with a LIVE lease is polled by its executor → NOT an orphan', () => {
    // The 2.5-min heartbeat pushes leaseExpiresAt 6 min out; a live run's lease
    // is always in the future, which is exactly what makes lapse == no executor.
    expect(isStopOrphan(row({ leaseExpiresAt: new Date(Date.now() + 5 * 60_000) }))).toBe(false);
  });

  it('a queued row is claimed, not polled — never an orphan (the claim-time guards own it)', () => {
    expect(isStopOrphan(row({ status: 'queued' }))).toBe(false);
  });

  it('FAIL CLOSED: a row with no lease at all is NOT convicted on absence of proof', () => {
    expect(isStopOrphan(row({ leaseExpiresAt: null }))).toBe(false);
    expect(isStopOrphan(row({ leaseExpiresAt: undefined }))).toBe(false);
  });

  it('accepts a serialized lease (a JSON/date-string boundary must not disable the fallback)', () => {
    expect(isStopOrphan(row({ leaseExpiresAt: new Date(Date.now() - 1000).toISOString() as any }))).toBe(true);
  });

  it('no row → nothing to finalize', () => {
    expect(isStopOrphan(null)).toBe(false);
  });
});

describe('finalizeStoppedOrphan — the stop lands even with no executor (ticket 5c45b384)', () => {
  it('finalizes the orphaned continuation row cancelled, with finishedAt stamped', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: { messages: [] }, leaseExpiresAt: new Date(Date.now() - 60_000) });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    const out = await finalizeStoppedOrphan(SESSION, RUN, { requestedBy: 'sup-1', reason: 'lane finished', seam: 'stop_run' });

    expect(out.finalized).toBe(true);
    const [args] = mockPrisma.agentRun.updateMany.mock.calls[0];
    expect(args.where).toEqual({ id: RUN, status: 'running', leaseExpiresAt: { lt: expect.any(Date) } });
    expect(args.data.status).toBe('cancelled');
    expect(args.data.finishedAt).toBeInstanceOf(Date);
    // The reason is recorded and names the mechanism, so a later reader can tell
    // a direct stop from a cooperative one.
    expect(args.data.error).toContain('no executor was running this row');
    expect(args.data.error).toContain('sup-1');
    // A dead row is not claimable: the lease/worker stamps are cleared.
    expect(args.data.leaseExpiresAt).toBeNull();
    expect(args.data.workerId).toBeNull();
  });

  it('the guarded update cannot clobber a run a live claim re-acquired (count 0 → not finalized)', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() - 60_000) });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 0 }); // a live executor/claim won the race

    const out = await finalizeStoppedOrphan(SESSION, RUN);

    expect(out.finalized).toBe(false);
    // The row was NOT marked stopped, and no follow-through ran on a live row.
    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
    expect(mockMetric).not.toHaveBeenCalled();
  });

  it('a row that is no longer running (already finalized) is left alone', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'completed', checkpoint: null, leaseExpiresAt: null });

    expect(await finalizeStoppedOrphan(SESSION, RUN)).toEqual({ finalized: false });
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('a row re-claimed with a FRESH lease between decision and write is left alone', async () => {
    // The pure check saw a lapsed lease; by the time we read, a worker claimed it.
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() + 5 * 60_000) });

    expect(await finalizeStoppedOrphan(SESSION, RUN)).toEqual({ finalized: false });
    expect(mockPrisma.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it('heals the session to ready and writes a transcript note (the archive_chat unblock)', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() - 60_000) });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });

    await finalizeStoppedOrphan(SESSION, RUN, { seam: 'stop' });

    const [heal] = mockPrisma.chatCodingState.updateMany.mock.calls[0];
    expect(heal.where).toEqual({ id: SESSION, status: 'running' });
    expect(heal.data).toEqual({ status: 'ready', errorMessage: null });
    expect(mockAppendEvent).toHaveBeenCalledWith(RUN, 8, 'error', expect.objectContaining({ message: expect.stringContaining("finalized 'cancelled'") }));
    expect(mockMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stop_orphan_finalized', sessionId: SESSION, runId: RUN, meta: expect.objectContaining({ seam: 'stop' }) }));
  });

  it('does NOT flip the session ready while another row of it is still claimable', async () => {
    // A queued follow-up legitimately keeps the satellite 'running'; flipping it
    // to 'ready' would lie to every status reader.
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() - 60_000) });
    mockPrisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.agentRun.count.mockResolvedValue(1);

    await finalizeStoppedOrphan(SESSION, RUN);

    expect(mockPrisma.chatCodingState.updateMany).not.toHaveBeenCalled();
  });

  it('never throws: a DB failure is reported, not propagated into the stop tool', async () => {
    mockPrisma.agentRun.findUnique.mockResolvedValue({ status: 'running', checkpoint: null, leaseExpiresAt: new Date(Date.now() - 60_000) });
    mockPrisma.agentRun.updateMany.mockRejectedValue(new Error('connection reset'));

    const out = await finalizeStoppedOrphan(SESSION, RUN);

    expect(out.finalized).toBe(false);
    expect(out.error).toContain('connection reset');
  });
});