/**
 * Unit tests for Fleet Evolution & Daily Meta-Synthesis (`fleet-evolution.service.ts`).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockRedis: any = { set: jest.fn(async () => 'OK'), get: jest.fn(async () => null) };
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));
const mockPrisma: any = {
  userFeatureRequest: { findMany: jest.fn(async () => []) },
  loopMetric: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
  $queryRawUnsafe: jest.fn(async () => []),
  supervisorState: { findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
}));
jest.mock('../platform/supervisor-switch', () => ({
  __esModule: true,
  getFleetSupervisorEnabled: jest.fn(async () => true),
  recordSupervisorSwitchSkip: jest.fn(),
}));
const mockDeliver: jest.Mock = jest.fn(async () => 1);
jest.mock('./infra-watch.service', () => ({
  __esModule: true,
  DEPLOY_REPO: 'example-org/digby-fork',
  adminFleetSupervisors: jest.fn(async () => [{ id: 'sup-1', userId: 'u-admin' }]),
  deliver: (...a: any[]) => mockDeliver(...a),
}));

import {
  clusterRepeatTickets,
  computeAutonomyScore,
  detectDirectivePressure,
  detectOrphanBatchTrains,
  detectRunawayMetrics,
  detectSparseHarnessTelemetryRegressions,
  subtractRecoveredQuickLaneDeadEnds,
  detectStuckReviewRequired,
  detectSustainedAuditRegressions,
  detectSwitchExpiryCliff,
  detectUnhealthyCrons,
  openDirectiveCount,
  renderEvolutionBrief,
  sweepFleetEvolution,
} from './fleet-evolution.service';

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ATTENTION_WATCHDOG_DISABLED;
  mockRedis.set.mockResolvedValue('OK');
  mockPrisma.userFeatureRequest.findMany.mockResolvedValue([]);
  mockPrisma.loopMetric.groupBy.mockResolvedValue([]);
  mockPrisma.loopMetric.findMany.mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
  mockPrisma.supervisorState.findMany.mockResolvedValue([]);
});

describe('fleet-evolution.service', () => {
  it('clusters live repeat tickets, skips dispositioned ones, and flags runaway + sparse telemetry spikes', () => {
    const repeats = clusterRepeatTickets([
      { id: '1111aaaa-0000', title: 'Tool timeout on search engine queries', status: 'open' },
      { id: '2222bbbb-0000', title: 'Tool timeout on search engine queries', status: 'in_progress' },
      { id: '3333cccc-0000', title: 'Tool timeout on search engine queries', status: 'reopened' },
      { id: '4444dddd-0000', title: 'Tool timeout on search engine queries', status: 'done' },
    ]);
    expect(repeats).toHaveLength(1);
    expect(repeats[0].summary).toContain('3 tickets in 7d');

    expect(detectRunawayMetrics([
      { kind: 'ux_ttft', count: 900 },
      { kind: 'sampled_loop', count: 400, sampledEvery: 10 },
      { kind: 'rogue_loop', count: 350 },
    ])).toHaveLength(1);

    const sparse = detectSparseHarnessTelemetryRegressions([
      { kind: 'plain_tool_failure', count: 12 },
      { kind: 'schedule_delivery_outcome', count: 3 },
      { kind: 'quick_lane_dead_end', count: 5 },
      { kind: 'chat_intent_miss', count: 10 },
    ]);
    expect(sparse).toHaveLength(4);
    expect(sparse[0].priority).toBe(1);
    expect(sparse[0].summary).toContain('schedule_delivery_outcome');
  });

  // DETECTOR-RECALL REPLAY (ticket 281b771c): escalation-RECOVERED quick_lane_dead_end rows
  // (meta.escalated === true) are subtracted from the 24h spike count, while PRIOR true
  // positives (unresolved dead-ends still over the >=5 bar) keep firing.
  it('subtractRecoveredQuickLaneDeadEnds removes escalation-recovered Quick-lane rows but unresolved spikes still fire', async () => {
    const base = [
      { kind: 'plain_tool_failure', count: 4 },
      { kind: 'quick_lane_dead_end', count: 9 },
    ];
    // 6 recovered of 9 -> 3 unresolved -> below the >=5 spike bar; other kinds untouched.
    const adjusted = subtractRecoveredQuickLaneDeadEnds(base, [{ kind: 'quick_lane_dead_end', _count: { _all: 6 } }]);
    expect(adjusted.find((k) => k.kind === 'quick_lane_dead_end')?.count).toBe(3);
    expect(adjusted.find((k) => k.kind === 'plain_tool_failure')?.count).toBe(4);
    expect(detectSparseHarnessTelemetryRegressions(adjusted)).toEqual([]);
    // Prior true positive still fires: 8 unresolved of 13 (>=5) still spikes.
    const stillSpikes = subtractRecoveredQuickLaneDeadEnds(
      [{ kind: 'quick_lane_dead_end', count: 13 }],
      [{ kind: 'quick_lane_dead_end', _count: { _all: 5 } }],
    );
    expect(detectSparseHarnessTelemetryRegressions(stillSpikes).some((h) => h.summary.includes('quick_lane_dead_end'))).toBe(true);
    // No recovered rows -> counts untouched; underflow clamps at 0; extra kinds ignored.
    expect(subtractRecoveredQuickLaneDeadEnds(base, [])).toEqual(base);
    expect(subtractRecoveredQuickLaneDeadEnds(base, [{ kind: 'other_kind', _count: { _all: 99 } }])).toEqual(base);
    expect(subtractRecoveredQuickLaneDeadEnds([{ kind: 'quick_lane_dead_end', count: 2 }], [{ kind: 'quick_lane_dead_end', _count: { _all: 5 } }])[0].count).toBe(0);
    // sweepFleetEvolution requests the recovered rows with the escalated===true filter and subtracts them.
    mockPrisma.loopMetric.groupBy.mockImplementation(async (args: any) => (
      args?.where?.kind === 'quick_lane_dead_end'
        ? [{ kind: 'quick_lane_dead_end', _count: { _all: 6 } }]
        : [{ kind: 'quick_lane_dead_end', _count: { _all: 9 } }]
    ));
    await sweepFleetEvolution({
      now: new Date('2026-12-31T08:00:00Z'),
      bypassLock: true,
      switches: [],
      getGithubToken: async () => null,
      scanUxFriction: async () => ({
        windowHours: 72,
        activeHumanChats: 0,
        counts: { raw_html_leak: 0, language_mismatch: 0, thumbs_down: 0, user_repair_friction: 0, empty_spillover_storm: 0, slow_user_coding: 0, slow_user_chat: 0, conversation_thrash: 0, reply_clutter_drift: 0 },
        findings: [],
      }),
      enqueueDirectWake: jest.fn(),
    });
    const recoveredCall = mockPrisma.loopMetric.groupBy.mock.calls.find(([args]: any[]) => args?.where?.kind === 'quick_lane_dead_end');
    expect(recoveredCall?.[0]?.where?.meta).toEqual({ path: ['escalated'], equals: true });
  });

  it('detects sustained nightly audit streaks, open directive pressure, orphan trains, and computes autonomy score', () => {
    const auditRows = Array.from({ length: 4 }, (_, i) => ({
      createdAt: new Date(Date.now() - i * 86_400_000),
      meta: { regressions: ['answer_quality'], briefing: 'answer quality 3.4/5' },
    }));
    const sustained = detectSustainedAuditRegressions(auditRows, [
      { id: 'old-1', title: '[live-chat audit] answer quality below the bar', status: 'done', context: { signal: 'answer_quality' } },
    ]);
    expect(sustained).toHaveLength(1);
    expect(sustained[0].priority).toBe(1);

    expect(openDirectiveCount([
      { status: 'open' },
      { status: 'done' },
      { status: 'answered', kind: 'ask' },
    ])).toBe(1);
    expect(detectDirectivePressure([{ chatId: 'sup-11112222', liveDirectives: 45 }])).toHaveLength(1);
    expect(detectSwitchExpiryCliff([], new Date('2026-12-26T00:00:00Z'))).toEqual([]);
    expect(detectOrphanBatchTrains([], new Date('2026-12-26T00:00:00Z'))).toEqual([]);
    expect(detectUnhealthyCrons({ stalled: [], failing: [{ id: 'c1', lastStatus: 'error' }] })).toHaveLength(1);
    expect(detectStuckReviewRequired([], new Date('2026-12-26T00:00:00Z'))).toEqual([]);

    const score = computeAutonomyScore({
      stalledCrons: 0, failingCrons: 0, runawayMetrics: 1, repeatClusters: 0,
      stuckReviewRequired: 0, directivePressure: 0, switchCliff: 0, orphanTrains: 0, uxFriction: 2,
    });
    expect(score.score).toBe(85);
    expect(renderEvolutionBrief(sustained, new Date('2026-12-26T12:00:00Z'))).toContain('[FRAMEWORK EVOLUTION — DAILY SYNTHESIS]');
  });

  it('wakes Fleet Supervisor end-to-end when sparse harness telemetry spikes in 24h', async () => {
    mockPrisma.loopMetric.groupBy.mockResolvedValue([
      { kind: 'schedule_delivery_outcome', _count: { _all: 4 } },
    ]);
    const res = await sweepFleetEvolution({
      now: new Date('2026-12-26T12:00:00Z'),
      bypassLock: true,
      switches: [],
      getGithubToken: async () => null,
      scanUxFriction: async () => ({
        windowHours: 72,
        activeHumanChats: 0,
        counts: { raw_html_leak: 0, language_mismatch: 0, thumbs_down: 0, user_repair_friction: 0, empty_spillover_storm: 0, slow_user_coding: 0, slow_user_chat: 0, conversation_thrash: 0, reply_clutter_drift: 0 },
        findings: [],
      }),
      enqueueDirectWake: jest.fn(),
    });
    expect(res.findings).toBe(1);
    expect(res.woke).toBe(1);
    expect(mockDeliver.mock.calls[0][3]).toContain('schedule_delivery_outcome');
  });
});
