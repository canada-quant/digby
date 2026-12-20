/**
 * Post-deploy verifier persistence & commitSha fallback tests:
 *   1. Persists healed `acceptanceMetric` back to `context` ONCE so subsequent
 *      ticks do not re-emit `metric_healed` every 15 minutes.
 *   2. Preserves `context.verification.commitSha` as a fallback when
 *      `adminNote` was rewritten without the `[machine-close evidence: commit ...]`
 *      block.
 */

const mockUpdate: jest.Mock<any, any> = jest.fn(async () => ({}));
const mockUpdateMany: jest.Mock<any, any> = jest.fn(async () => ({ count: 1 }));
const mockResolveFixState: jest.Mock<any, any> = jest.fn();
const mockRecordLoopMetric: jest.Mock<any, any> = jest.fn();

jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userFeatureRequest: {
      update: (...a: any[]) => mockUpdate(...a),
      updateMany: (...a: any[]) => mockUpdateMany(...a),
      findMany: jest.fn(async () => []),
    },
    appErrorLog: { count: jest.fn(async () => 0) },
    loopMetric: { count: jest.fn(async () => 0) },
  },
}));
jest.mock('./fix-state', () => {
  const actual = jest.requireActual('./fix-state');
  return {
    ...actual,
    resolveFixStateFromEvidence: (...a: any[]) => mockResolveFixState(...a),
  };
});
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    TICKET_POSTDEPLOY_VERIFIER: 'ticket_postdeploy_verifier',
    ACCEPTANCE_METRIC_BASELINE: 'acceptance_metric_baseline',
  },
}));

import { verifyTicketRow } from './ticket-postdeploy-verifier.service';

const NOW = new Date('2026-11-23T20:00:00.000Z');

describe('ticket-postdeploy-verifier heal persistence & commitSha fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveFixState.mockResolvedValue({ fixLive: false, reason: 'waiting on wave' });
  });

  it('persists healed acceptanceMetric back to context on tick 1 so tick 2 emits zero metric_healed rows', async () => {
    const row: any = {
      id: '11111111-1111-4000-8000-000000000001',
      type: 'bug_report',
      status: 'awaiting_verification',
      priority: 2,
      title: 'log-signal: sample recurring warn',
      adminNote: '[machine-close evidence: commit aabbccdd11223344]',
      userId: 'u-1',
      createdAt: new Date('2026-11-20T00:00:00.000Z'),
      context: {
        acceptanceMetricSource: 'autofiler-default',
        acceptanceMetric: {
          probe: 'app_error_log_count',
          params: { messagePattern: 'sample recurring warn' },
          operator: '<=',
          target: 2,
          windowHours: 24,
        },
        verification: { queuedAt: '2026-11-20T01:00:00.000Z', lastVerdict: 'waiting' },
      },
    };

    const v1 = await verifyTicketRow(row, NOW);
    expect(v1).toBe('waiting');
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'ticket_postdeploy_verifier',
      meta: expect.objectContaining({ verdict: 'metric_healed' }),
    }));
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const persistedCtx = mockUpdateMany.mock.calls[0][0].data.context;
    expect(persistedCtx.acceptanceMetric.params.excludeLogClass).toBe('external');

    // Tick 2 with the persisted context: zero metric_healed rows and zero DB writes.
    mockRecordLoopMetric.mockClear();
    mockUpdateMany.mockClear();
    mockUpdate.mockClear();
    const v2 = await verifyTicketRow({ ...row, context: persistedCtx }, NOW);
    expect(v2).toBe('waiting');
    expect(mockRecordLoopMetric).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('falls back to context.verification.commitSha when adminNote was overwritten without the evidence block', async () => {
    const row: any = {
      id: '22222222-2222-4000-8000-000000000002',
      type: 'bug_report',
      status: 'awaiting_verification',
      priority: 2,
      title: 'Sample bug',
      adminNote: 'Plain prose note that dropped the evidence block',
      userId: 'u-1',
      createdAt: new Date('2026-11-20T00:00:00.000Z'),
      context: {
        acceptanceMetric: {
          probe: 'app_error_log_count',
          params: { messagePattern: 'sample bug pattern', excludeLogClass: 'external' },
          operator: '<=',
          target: 0,
          windowHours: 1,
        },
        verification: {
          queuedAt: '2026-11-20T01:00:00.000Z',
          commitSha: 'deadbeef1234567890abcdef1234567890abcdef',
          baseline: { baseline: 3, measurable: true, vacuous: false },
        },
      },
    };

    mockResolveFixState.mockResolvedValueOnce({ fixLive: true, reason: 'deployed on all boxes' });
    const verdict = await verifyTicketRow(row, NOW);
    expect(verdict).toBe('waiting');
    expect(mockResolveFixState).toHaveBeenCalledWith(
      { id: row.id, userId: 'u-1' },
      expect.objectContaining({ commitSha: 'deadbeef1234567890abcdef1234567890abcdef' }),
    );
  });

  it('uses status-guarded updateMany so a concurrent status transition (count: 0) is never clobbered', async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    const row: any = {
      id: '33333333-3333-4000-8000-000000000003',
      type: 'bug_report',
      status: 'awaiting_verification',
      priority: 2,
      title: 'log-signal: concurrent status change',
      adminNote: '[machine-close evidence: commit aabbccdd11223344]',
      userId: 'u-1',
      createdAt: new Date('2026-11-20T00:00:00.000Z'),
      context: {
        acceptanceMetricSource: 'autofiler-default',
        acceptanceMetric: {
          probe: 'app_error_log_count',
          params: { messagePattern: 'concurrent status change' },
          operator: '<=',
          target: 2,
          windowHours: 24,
        },
        verification: { queuedAt: '2026-11-20T01:00:00.000Z', lastVerdict: 'waiting' },
      },
    };
    const verdict = await verifyTicketRow(row, NOW);
    expect(verdict).toBe('waiting');
    expect(mockUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: row.id, status: 'awaiting_verification' },
    }));
  });
});
