/**
 * ZERO-TOOL SCHEDULE-FIRING GUARD (2027-01-01) — unit tests for
 * the deterministic claim detector and the consecutive-strike alert/reset.
 *
 * REPLAY: a self-hosted deployment's schedule-firing pattern — a schedule firing answered turn 1
 * with ZERO evidence-bearing tool calls from stale context (stale SHA, a
 * deploy/PR claim, a clock stamp) while its run state read `currentStep 0`.
 * The detector must flag it; a genuine quiet "Nothing new." must NOT be flagged
 * (a false positive would bounce healthy quiet firings into retries).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    incr: jest.fn(async () => 1), expire: jest.fn(async () => 1),
    set: jest.fn(async () => 'OK'), del: jest.fn(async () => 1),
  },
}));
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => {}),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { GUARD_STRIKE: 'guard_strike' },
}));

import redisClient from '../../../config/redis';
import { emitHookEventSafe } from '../platform/hooks.service';
import {
  detectZeroToolClaimReply,
  recordZeroToolScheduleStrike,
  resetZeroToolScheduleStrikes,
  zeroToolStrikeKey,
  zeroToolStrikeAlertKey,
  ZERO_TOOL_GUARD_ALERT_THRESHOLD,
} from './zero-tool-schedule-guard';

const redis = redisClient as unknown as {
  incr: jest.Mock; expire: jest.Mock; set: jest.Mock; del: jest.Mock;
};
const emit = emitHookEventSafe as unknown as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('detectZeroToolClaimReply — deterministic, false-positive-safe claim detection', () => {
  it('REPLAY self-host pattern (stale SHA + fabricated probe/completion claims + currentStep 0) is claim-bearing', () => {
    const reply = [
      'Checked the self-host box (currentStep 0): main is at 9f3a1c2 and deploy 12345678901 is live — PR #1234 merged,',
      'the hourly bucket shows 2 rows at 15:41Z, everything green and healthy.',
    ].join(' ');
    const det = detectZeroToolClaimReply(reply);
    expect(det.claimBearing).toBe(true);
    expect(det.signals).toEqual(expect.arrayContaining(['token:sha', 'token:run_ref', 'token:pr_ref', 'token:clock', 'token:count']));
    expect(det.signals.some((s) => s.startsWith('verb:'))).toBe(true);
  });

  it('an evidence-shaped token alone is claim-bearing (a SHA / UUID / PR ref cannot be known without a probe)', () => {
    expect(detectZeroToolClaimReply('main is at b90f7d9').claimBearing).toBe(true);
    expect(detectZeroToolClaimReply('ticket abc12345 is done').claimBearing).toBe(true);
    expect(detectZeroToolClaimReply('see #1234 for details').claimBearing).toBe(true);
  });

  it('a completion/probe verb alone is claim-bearing', () => {
    expect(detectZeroToolClaimReply('I verified everything and it is healthy.').claimBearing).toBe(true);
    expect(detectZeroToolClaimReply('Deployed and merged — all green.').claimBearing).toBe(true);
  });

  it('NEGATIVE CONTROL: a genuine quiet result is never claim-bearing (no retry)', () => {
    for (const quiet of [
      'Nothing new.',
      'Nothing new',
      'No change.',
      'Quiet hour.',
      'No updates.',
      'Nothing to report this firing.',
      'No new findings.',
      '',
      '   ',
    ]) {
      const det = detectZeroToolClaimReply(quiet);
      expect({ text: quiet, claimBearing: det.claimBearing }).toEqual({ text: quiet, claimBearing: false });
      expect(det.signals).toEqual([]);
    }
  });
});

describe('recordZeroToolScheduleStrike / resetZeroToolScheduleStrikes — consecutive-strike alerting', () => {
  it('one strike: counter incremented, NO alert yet', async () => {
    redis.incr.mockResolvedValueOnce(1);
    const r = await recordZeroToolScheduleStrike({ scheduleId: 'sched-1', sessionId: 'sess-1', runId: 'run-1', signals: ['token:sha'] });
    expect(r.strikes).toBe(1);
    expect(r.alerted).toBe(false);
    expect(redis.incr).toHaveBeenCalledWith(zeroToolStrikeKey('sched-1'));
    expect(redis.expire).toHaveBeenCalledWith(zeroToolStrikeKey('sched-1'), expect.any(Number));
    expect(emit).not.toHaveBeenCalled();
  });

  it(`>= ${ZERO_TOOL_GUARD_ALERT_THRESHOLD} consecutive strikes: one attention_needed alert WITH a reset hint`, async () => {
    redis.incr.mockResolvedValueOnce(ZERO_TOOL_GUARD_ALERT_THRESHOLD);
    redis.set.mockResolvedValueOnce('OK');
    const r = await recordZeroToolScheduleStrike({ scheduleId: 'sched-2', sessionId: 'sess-2', runId: 'run-2', signals: ['token:sha', 'verb:checked'] });
    expect(r.strikes).toBe(ZERO_TOOL_GUARD_ALERT_THRESHOLD);
    expect(r.alerted).toBe(true);
    expect(redis.set).toHaveBeenCalledWith(zeroToolStrikeAlertKey('sched-2'), String(ZERO_TOOL_GUARD_ALERT_THRESHOLD), expect.objectContaining({ NX: true }));
    expect(emit).toHaveBeenCalledTimes(1);
    const [chatId, eventType, message, extra] = emit.mock.calls[0];
    expect(chatId).toBe('sess-2');
    expect(eventType).toBe('attention_needed');
    expect(message).toContain('ZERO-TOOL GUARD');
    expect(message).toContain(`${ZERO_TOOL_GUARD_ALERT_THRESHOLD} consecutive`);
    expect(message).toContain('Reset hint');
    expect(extra).toMatchObject({ scheduleId: 'sched-2', consecutiveStrikes: ZERO_TOOL_GUARD_ALERT_THRESHOLD, runId: 'run-2' });
    expect(typeof extra.resetHint).toBe('string');
    expect(extra.resetHint).toContain(zeroToolStrikeKey('sched-2'));
  });

  it('the alert gate is one-shot per crossing (NX miss: no duplicate alert), strikes keep counting', async () => {
    redis.incr.mockResolvedValueOnce(3);
    redis.set.mockResolvedValueOnce(null); // NX lost — an alert was already emitted for this crossing
    const r = await recordZeroToolScheduleStrike({ scheduleId: 'sched-2', sessionId: 'sess-2' });
    expect(r.strikes).toBe(3);
    expect(r.alerted).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it('reset clears the counter and the alert gate so a later crossing re-alerts', async () => {
    await resetZeroToolScheduleStrikes('sched-3');
    expect(redis.del).toHaveBeenCalledWith(zeroToolStrikeKey('sched-3'));
    expect(redis.del).toHaveBeenCalledWith(zeroToolStrikeAlertKey('sched-3'));
  });

  it('fail-open: a redis error never throws into the finish path', async () => {
    redis.incr.mockRejectedValueOnce(new Error('redis down'));
    const r = await recordZeroToolScheduleStrike({ scheduleId: 'sched-4', sessionId: 'sess-4' });
    expect(r).toMatchObject({ strikes: 0, alerted: false });
    expect(emit).not.toHaveBeenCalled();
  });
});
