/**
 * Security-incident SERVICE tests (goal 6c5459d9, todo d40084f6).
 *
 * The pure leaf pins the POLICY (who may be contained). This file pins the
 * BEHAVIOUR against the seams the service actually talks to, using the
 * 19322520 fixture shapes: MANY distinct targets from one source inside one
 * window, replayed through a fake Redis.
 *
 * What each group tripwires:
 *   - BREADTH, not volume: 20 hits on ONE target writes no row (a user
 *     re-entering their own password is not a sweep), while 20 DIFFERENT targets
 *     writes exactly one — the counter is a SET, not an INCR.
 *   - exactly ONE incident per window: a 20-target sweep must not emit 20 rows
 *     (the NX trip marker), or the signal drowns in its own reporting.
 *   - containment targets the PROVEN ACTOR only, and only when policy allows; an
 *     anonymous sweep contains NOBODY (revoking victims is the lockout lever).
 *   - the kill switch suppresses the automatic action but still records + alerts.
 *   - no failure path may throw: every caller is an auth error path where a
 *     detector defect must not turn a 401 into a 500.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// Typed as plain jest.Mock so each test may install its own return shape: jest
// otherwise infers a narrow tuple/return type from the FIRST mockImplementation
// and rejects the next one (a test-file typing artefact, not a behaviour claim).
const redisMock: Record<string, jest.Mock> = {
  sAdd: jest.fn(async () => 1),
  expire: jest.fn(async () => 1),
  sCard: jest.fn(async () => 0),
  sMembers: jest.fn(async () => []),
  set: jest.fn(async () => 'OK'),
};
jest.mock('../../../config/redis', () => ({ __esModule: true, default: redisMock }));

const recordLoopMetricMock: jest.Mock = jest.fn();
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...args: any[]) => recordLoopMetricMock(...args),
  LOOP_METRIC_KINDS: { SECURITY_ATTACK_OBSERVE: 'security_attack_observe' },
}));

const revokeAllUserAccessMock: jest.Mock = jest.fn(async () => ({ refreshTokensRevoked: 3, accessTokensCutOff: true, runsCancelled: 2 }));
jest.mock('../../auth/account-security.service', () => ({
  __esModule: true,
  revokeAllUserAccess: (...args: any[]) => revokeAllUserAccessMock(...args),
}));

// ── The GUEST arm's seams ──────────────────────────────────────────────────
// A guest has no credential rows, so its containment is the run cancel. These
// mocks pin that the guest path reaches the cancel primitives and NOT the
// credential primitive.
const guestRunActiveMock: jest.Mock = jest.fn(async () => true);
jest.mock('../chat-agent/guest-session-run', () => ({
  __esModule: true,
  chatSessionRunKey: (sid: string) => `chat:session:${sid}`,
  isGuestSessionRunActive: (...args: any[]) => guestRunActiveMock(...args),
}));

const cancelRunMock: jest.Mock = jest.fn();
jest.mock('../coding/live-runs', () => ({
  __esModule: true,
  cancelRun: (...args: any[]) => cancelRunMock(...args),
}));

const requestRunCancelMock: jest.Mock = jest.fn(async () => undefined);
jest.mock('../coding/session-run-lock', () => ({
  __esModule: true,
  requestRunCancel: (...args: any[]) => requestRunCancelMock(...args),
}));

import logger from '../../../utils/logger';
import { observeSecurityAttackSignal } from './security-incident.service';

/** The service is fire-and-forget (`void async`), so settle its microtasks. */
const settle = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
};

describe('observeSecurityAttackSignal — breadth, not volume', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '';
    redisMock.sAdd.mockImplementation(async () => 1);
    redisMock.expire.mockImplementation(async () => 1);
    redisMock.sCard.mockImplementation(async () => 0);
    redisMock.sMembers.mockImplementation(async () => []);
    redisMock.set.mockImplementation(async () => 'OK');
  });

  afterAll(() => { delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED; });

  it('records NOTHING while the distinct count is under the cap', async () => {
    redisMock.sCard.mockImplementation(async () => 3); // 3 distinct accounts, cap 12
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'hash-a', ipHash: 'iphash1', source: 'test' });
    await settle();
    expect(recordLoopMetricMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('records exactly ONE row once the count crosses the cap', async () => {
    redisMock.sCard.mockImplementation(async () => 13);
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'hash-a', ipHash: 'iphash1', source: 'test' });
    await settle();
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    const row = recordLoopMetricMock.mock.calls[0][0];
    expect(row.kind).toBe('security_attack_observe');
    expect(row.value).toBe(13);
    expect(row.meta.signal).toBe('account_enumeration');
    expect(row.meta.distinctTargets).toBe(13);
  });

  it('sends the SAME target key into the set every time (a set, so repeats cannot inflate the count)', async () => {
    // The INCR-vs-SET distinction is the whole reason this detector distinguishes a
    // confused user from a spray; the service must always write the TARGET, never a
    // per-request unique value that would make every retry look like a new victim.
    redisMock.sCard.mockImplementation(async () => 2);
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'same-hash', ipHash: 'iphash1', source: 'test' });
    await settle();
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'same-hash', ipHash: 'iphash1', source: 'test' });
    await settle();
    const written = redisMock.sAdd.mock.calls.map((c) => c[1]);
    expect(written).toEqual(['same-hash', 'same-hash']);
  });

  it('claims the NX trip marker so ONE window yields ONE incident, not one per request', async () => {
    redisMock.sCard.mockImplementation(async () => 99);
    redisMock.set.mockImplementation(async () => null); // someone already claimed this window
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'hash-a', ipHash: 'iphash1', source: 'test' });
    await settle();
    expect(recordLoopMetricMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('observeSecurityAttackSignal — the lockout-lever guard at the SERVICE layer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '';
    redisMock.sCard.mockImplementation(async () => 50);
    redisMock.set.mockImplementation(async () => 'OK');
    redisMock.sMembers.mockImplementation(async () => ['h1', 'h2']);
  });

  afterAll(() => { delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED; });

  it('contains NOBODY for an anonymous enumeration — the targets are victims', async () => {
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'victim-hash', ipHash: 'iphash1', source: 'test' });
    await settle();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    // …but it must still be RECORDED and ALERTED: silence would be worse than inaction.
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual([]);
  });

  it('contains NOBODY for a forged token — the subject is attacker-typed', async () => {
    observeSecurityAttackSignal({ signal: 'forged_token', targetKey: 't1', subjectId: 'victim-user', source: 'test' });
    await settle();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
  });

  it('CONTAINS the proven actor on an authenticated sweep — revokes sessions and kills runs', async () => {
    observeSecurityAttackSignal({
      signal: 'authenticated_burst',
      targetKey: 'chat-1',
      actorUserId: 'actor-user-1234',
      source: 'test',
    });
    await settle();
    expect(revokeAllUserAccessMock).toHaveBeenCalledTimes(1);
    expect(revokeAllUserAccessMock).toHaveBeenCalledWith('actor-user-1234');
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual(['revoke_sessions', 'cancel_runs']);
    // the containment outcome is logged so an operator can see what actually happened
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('CONTAINED'),
      expect.anything(),
    );
  });

  it('NEVER deactivates an account — the service has no such call to make', async () => {
    // Structural assertion: revocation is the ONLY credential-touching seam this
    // module is given, and it only revokes. Account deactivation would have to
    // appear here to be reachable, which is the tripwire.
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'chat-1', actorUserId: 'actor-2', source: 'test' });
    await settle();
    const accountSecurity = jest.requireMock('../../auth/account-security.service');
    expect(accountSecurity).not.toHaveProperty('deactivateUser');
    expect(accountSecurity).not.toHaveProperty('reactivateUser');
    expect(accountSecurity).toHaveProperty('revokeAllUserAccess');
  });
});

describe('observeSecurityAttackSignal — kill switch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    redisMock.sCard.mockImplementation(async () => 50);
    redisMock.set.mockImplementation(async () => 'OK');
    redisMock.sMembers.mockImplementation(async () => ['h1']);
  });

  afterAll(() => { delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED; });

  it('stops the AUTOMATIC action but still records and alerts', async () => {
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '1';
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'chat-1', actorUserId: 'actor-3', source: 'test' });
    await settle();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.autoDisabled).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);
    // an operator must be able to see WHY nothing was contained
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('DISABLED'),
      expect.anything(),
    );
  });
});

describe('observeSecurityAttackSignal — best-effort on every failure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED;
    // clearAllMocks resets CALLS, not IMPLEMENTATIONS — a throwing mock installed
    // by one test would otherwise leak into the next and silently disable it.
    redisMock.sAdd.mockImplementation(async () => 1);
    redisMock.expire.mockImplementation(async () => 1);
    redisMock.sCard.mockImplementation(async () => 0);
    redisMock.sMembers.mockImplementation(async () => []);
    redisMock.set.mockImplementation(async () => 'OK');
    revokeAllUserAccessMock.mockImplementation(async () => ({ refreshTokensRevoked: 3, accessTokensCutOff: true, runsCancelled: 2 }));
  });

  it('swallows a Redis outage (a detector defect must never break the auth path)', async () => {
    redisMock.sAdd.mockImplementation(async () => { throw new Error('redis down'); });
    expect(() => observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'h', ipHash: 'i', source: 'test' })).not.toThrow();
    await settle();
    expect(recordLoopMetricMock).not.toHaveBeenCalled();
  });

  it('ignores an unknown signal string instead of measuring it', async () => {
    observeSecurityAttackSignal({ signal: 'not_a_signal' as any, targetKey: 'h', ipHash: 'i', source: 'test' });
    await settle();
    expect(redisMock.sAdd).not.toHaveBeenCalled();
  });

  it('ignores a blank target key (nothing to count)', async () => {
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: '   ', ipHash: 'i', source: 'test' });
    await settle();
    expect(redisMock.sAdd).not.toHaveBeenCalled();
  });

  it('survives a containment failure without claiming the actor was contained', async () => {
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '';
    redisMock.sCard.mockImplementation(async () => 50);
    redisMock.set.mockImplementation(async () => 'OK');
    revokeAllUserAccessMock.mockImplementationOnce(async () => { throw new Error('db gone'); });
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'c', actorUserId: 'actor-4', source: 'test' });
    await settle();
    // the incident is still recorded, but nothing may claim containment happened
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual([]);
  });
});
describe('observeSecurityAttackSignal — the GUEST containment arm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '';
    redisMock.sAdd.mockImplementation(async () => 1);
    redisMock.expire.mockImplementation(async () => 1);
    redisMock.sCard.mockImplementation(async () => 50);
    redisMock.set.mockImplementation(async () => 'OK');
    redisMock.sMembers.mockImplementation(async () => ['h1']);
    guestRunActiveMock.mockImplementation(async () => true);
    requestRunCancelMock.mockImplementation(async () => undefined);
    revokeAllUserAccessMock.mockImplementation(async () => ({ refreshTokensRevoked: 3, accessTokensCutOff: true, runsCancelled: 2 }));
  });

  afterAll(() => { delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED; });

  it('cancels a PROVEN guest run, in-process AND cross-process, and never touches credentials', async () => {
    observeSecurityAttackSignal({
      signal: 'authenticated_burst',
      targetKey: 'chat-1',
      guestSessionId: 'guest-sess-aaaa',
      source: 'test',
    });
    await settle();
    // The run is stopped on THIS box and, via the Redis request, on the other colour.
    expect(cancelRunMock).toHaveBeenCalledWith('chat:session:guest-sess-aaaa');
    expect(requestRunCancelMock).toHaveBeenCalledWith('chat:session:guest-sess-aaaa', expect.anything());
    // THE POINT OF THE SEPARATE SET: a guest has no refresh rows, so asking the
    // credential primitive would delete nothing and falsely report containment.
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual(['cancel_runs']);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.guest).toBe(true);
  });

  it('keys the window on the GUEST SESSION, not the shared IP', async () => {
    observeSecurityAttackSignal({
      signal: 'authenticated_burst',
      targetKey: 'chat-1',
      guestSessionId: 'guest-sess-bbbb',
      ipHash: 'shared-nat-hash',
      source: 'test',
    });
    await settle();
    const winKey = redisMock.sAdd.mock.calls[0][0];
    expect(winKey).toContain('guest:guest-sess-bbbb');
    expect(winKey).not.toContain('shared-nat-hash');
  });

  it('contains NOBODY when no proven guest session is supplied', async () => {
    observeSecurityAttackSignal({
      signal: 'authenticated_burst',
      targetKey: 'chat-1',
      ipHash: 'iphash9',
      source: 'test',
    });
    await settle();
    expect(cancelRunMock).not.toHaveBeenCalled();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual([]);
  });

  it('never contains a guest on an enumeration or a forged token', async () => {
    observeSecurityAttackSignal({ signal: 'account_enumeration', targetKey: 'v1', guestSessionId: 'g-1', ipHash: 'i1', source: 'test' });
    await settle();
    observeSecurityAttackSignal({ signal: 'forged_token', targetKey: 't1', guestSessionId: 'g-1', subjectId: 's1', source: 'test' });
    await settle();
    expect(cancelRunMock).not.toHaveBeenCalled();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
  });

  it('the kill switch stops the guest cancel but still records and alerts', async () => {
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '1';
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'chat-1', guestSessionId: 'g-2', source: 'test' });
    await settle();
    expect(cancelRunMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.autoDisabled).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('DISABLED'), expect.anything());
  });

  it('reports runsCancelled: 0 honestly when no run was live — containment is not overstated', async () => {
    guestRunActiveMock.mockImplementation(async () => false);
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'chat-1', guestSessionId: 'g-3', source: 'test' });
    await settle();
    // The cancel is still issued (idempotent), but the row must not claim a run died.
    expect(cancelRunMock).toHaveBeenCalled();
    expect(recordLoopMetricMock.mock.calls[0][0].meta.runsCancelled).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('runsCancelled=0'), expect.anything());
  });

  it('survives a guest containment failure without claiming the run was cancelled', async () => {
    guestRunActiveMock.mockImplementation(async () => { throw new Error('redis gone'); });
    observeSecurityAttackSignal({ signal: 'authenticated_burst', targetKey: 'chat-1', guestSessionId: 'g-4', source: 'test' });
    await settle();
    expect(recordLoopMetricMock).toHaveBeenCalledTimes(1);
    expect(recordLoopMetricMock.mock.calls[0][0].meta.contained).toEqual([]);
  });
});
