/**
 * THE PRODUCTION FEEDER for `authenticated_burst` — reachability + lockout-lever
 * tripwires (goal 6c5459d9 / todo 44de011d).
 *
 * WHY THIS FILE EXISTS. The detector leaf, the incident service and their
 * fixtures all shipped green while the arm was DORMANT: both self-containment
 * predicates accept only `authenticated_burst`, and until now NO production path
 * emitted it. Every existing test proved the machinery works GIVEN a signal; none
 * proved a signal ever arrives. This suite closes that gap by exercising the real
 * feeder (`reportAuthzDenial`) against the REAL incident service and its REAL
 * policy leaf, mocking only the outer seams (Redis, logger, the revocation
 * primitive) — so the reachability claim is end-to-end rather than a re-assert of
 * a constant.
 *
 * THE PROPERTIES UNDER TEST:
 *   1. REACHABILITY — a verified session denied on a real chat it has no
 *      relationship to eventually CONTAINS that identity (revoke + cancel). This
 *      is the receipt the arm is armed at all.
 *   2. NO LOCKOUT LEVER — the actor is always the CALLER (`req.user.id`), never
 *      anything named by the request. A request that names a victim's chat cannot
 *      cause the victim to be contained; only the caller can be.
 *   3. THE GATE IS STRUCTURAL — with no verified session (`req.user` absent)
 *      nothing is emitted at all. That is what keeps an in-loop agent tool call
 *      (which carries the owner's user id through the same services) from ever
 *      feeding this arm.
 *   4. THE NARROW SHAPE — only `exists && access === 'none'` is marked upstream;
 *      the guest arm is deliberately never wired.
 *
 * DISPOSABLE IDENTITIES ONLY — synthetic literals (`actor-1`, `victim-user`,
 * `chat-a`). No production credential, no real host, no network.
 */

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// config/env runs its zod parse AT MODULE LOAD and process.exit(1)s without the
// full production env — the normal state in a hermetic jest worker. error-handler
// imports it for the client-IP hops, so it must be mocked here (the same pair of
// mocks error-handler.test.ts already installs).
jest.mock('../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('./auth-signal', () => ({
  __esModule: true,
  recordInvalidTokenSignal: jest.fn(),
  buildInvalidTokenSample: jest.fn(() => ({})),
  INVALID_TOKEN_SPIKE_THRESHOLD: 30,
}));

// The incident service's own seams. Typed as plain jest.Mock so each test can
// install its own return shape without the narrow-tuple inference problem.
const redisMock: Record<string, jest.Mock> = {
  sAdd: jest.fn(async () => 1),
  expire: jest.fn(async () => 1),
  sCard: jest.fn(async () => 0),
  sMembers: jest.fn(async () => ['chat-a', 'chat-b']),
  set: jest.fn(async () => 'OK'),
};
jest.mock('../config/redis', () => ({ __esModule: true, default: redisMock }));

const recordLoopMetricMock: jest.Mock = jest.fn();
jest.mock('../modules/crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => recordLoopMetricMock(...a),
  LOOP_METRIC_KINDS: { SECURITY_ATTACK_OBSERVE: 'security_attack_observe' },
}));

// The revocation primitive — the thing that ACTUALLY contains an account. If this
// is not called, containment did not happen, whatever the log line says.
const revokeAllUserAccessMock: jest.Mock = jest.fn(async () => ({
  refreshTokensRevoked: 2, accessTokensCutOff: true, runsCancelled: 1,
}));
jest.mock('../modules/auth/account-security.service', () => ({
  __esModule: true,
  revokeAllUserAccess: (...a: any[]) => revokeAllUserAccessMock(...a),
}));

jest.mock('../modules/crossmodel/chat-agent/guest-session-run', () => ({
  __esModule: true,
  chatSessionRunKey: (sid: string) => `chat:session:${sid}`,
  isGuestSessionRunActive: jest.fn(async () => false),
}));
jest.mock('../modules/crossmodel/coding/live-runs', () => ({
  __esModule: true, cancelRun: jest.fn(),
}));
jest.mock('../modules/crossmodel/coding/session-run-lock', () => ({
  __esModule: true, requestRunCancel: jest.fn(async () => undefined),
}));

import type { Request } from 'express';
import { reportAuthzDenial } from './authz-denial-signal';
import { AppError } from './app-error';
import { errorHandler } from './error-handler';

/**
 * The feeder fans out through a dynamic import() and the service is itself
 * fire-and-forget (`void async`), so a single microtask drain is not enough —
 * the import resolution, then the async body, then the awaited containment all
 * have to settle. This drains generously rather than pinning an implementation
 * detail of the promise scheduler.
 */
const settle = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};

/** A minimal Express request carrying a signature-verified session. */
const reqWithSession = (userId: string) => ({ user: { id: userId } } as unknown as Request);
/** A request with NO session — the shape an in-loop tool leg would have. */
const reqAnon = () => ({} as unknown as Request);

beforeEach(() => {
  jest.clearAllMocks();
  redisMock.sAdd.mockResolvedValue(1);
  redisMock.expire.mockResolvedValue(1);
  redisMock.sCard.mockResolvedValue(0);
  redisMock.sMembers.mockResolvedValue(['chat-a', 'chat-b']);
  redisMock.set.mockResolvedValue('OK');
  revokeAllUserAccessMock.mockResolvedValue({ refreshTokensRevoked: 2, accessTokensCutOff: true, runsCancelled: 1 });
  delete process.env.SECURITY_AUTO_CONTAINMENT_DISABLED;
});

describe('reportAuthzDenial — REACHABILITY: the arm is armed from a real production path', () => {
  it('contains the acting identity once breadth crosses the cap', async () => {
    // 13 distinct targets > the default cap of 12 (security-attack-detector).
    redisMock.sCard.mockResolvedValue(13);

    const actor = 'actor-disposable-1';
    reportAuthzDenial(reqWithSession(actor), { kind: 'chat', id: 'chat-victim-1' });
    await settle();

    // The receipt that matters: the revocation primitive ran for the CALLER.
    expect(revokeAllUserAccessMock).toHaveBeenCalledWith(actor);
    // And the hit was fed as authenticated_burst, with the actor proven.
    expect(redisMock.sAdd).toHaveBeenCalled();
    const winKeyArg = redisMock.sAdd.mock.calls[0][0] as string;
    expect(winKeyArg).toContain('secatk:win:authenticated_burst:user:actor-disposable-1');
  });

  it('does NOT contain below the cap (breadth is a threshold, not a tripwire)', async () => {
    redisMock.sCard.mockResolvedValue(12); // exactly cap → not tripped (strict >)

    reportAuthzDenial(reqWithSession('actor-disposable-2'), { kind: 'chat', id: 'chat-x' });
    await settle();

    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
  });

  it('records telemetry for the tripped window (detection survives kill switch)', async () => {
    redisMock.sCard.mockResolvedValue(13);
    reportAuthzDenial(reqWithSession('actor-disposable-3'), { kind: 'chat', id: 'chat-y' });
    await settle();
    expect(recordLoopMetricMock).toHaveBeenCalled();
  });

  it('the kill switch stops the ACTION but keeps detection', async () => {
    process.env.SECURITY_AUTO_CONTAINMENT_DISABLED = '1';
    redisMock.sCard.mockResolvedValue(13);

    reportAuthzDenial(reqWithSession('actor-disposable-4'), { kind: 'chat', id: 'chat-z' });
    await settle();

    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock).toHaveBeenCalled();
  });
});

describe('reportAuthzDenial — NO VICTIM-LOCKOUT LEVER', () => {
  it('never contains the chat the request named — only the caller', async () => {
    redisMock.sCard.mockResolvedValue(13);

    // An attacker driving a real request naming a VICTIM's chat id.
    reportAuthzDenial(reqWithSession('attacker-disposable'), { kind: 'chat', id: 'victim-chat-1' });
    await settle();

    // The only identity ever handed to the revocation primitive is the attacker.
    expect(revokeAllUserAccessMock).toHaveBeenCalledTimes(1);
    expect(revokeAllUserAccessMock).toHaveBeenCalledWith('attacker-disposable');
    for (const call of revokeAllUserAccessMock.mock.calls) {
      expect(String(call[0])).not.toContain('victim');
    }
  });

  it('emits NOTHING when the request carries no verified session (the structural gate)', async () => {
    redisMock.sCard.mockResolvedValue(13);

    // This is the shape an in-loop agent tool call would have: same services,
    // same owner id threaded through — but NO Express session. If this emitted,
    // a supervisor dispatching its roster could contain the fleet owner.
    reportAuthzDenial(reqAnon(), { kind: 'chat', id: 'chat-owner-owned' });
    await settle();

    expect(redisMock.sAdd).not.toHaveBeenCalled();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
    expect(recordLoopMetricMock).not.toHaveBeenCalled();
  });

  it('emits nothing for an empty/absent resource marker', async () => {
    reportAuthzDenial(reqWithSession('actor-disposable-5'), null);
    reportAuthzDenial(reqWithSession('actor-disposable-5'), { kind: 'chat', id: '' });
    await settle();
    expect(redisMock.sAdd).not.toHaveBeenCalled();
  });

  it('NEVER wires the guest arm — the source key is USER-keyed, never guest-keyed', async () => {
    redisMock.sCard.mockResolvedValue(13);
    reportAuthzDenial(reqWithSession('actor-disposable-6'), { kind: 'chat', id: 'chat-g' });
    await settle();

    // Behavioral proof rather than a source grep: securityAttackSourceKey()
    // returns `guest:<id>` the moment a guestSessionId is supplied, and
    // `user:<id>` otherwise. The window key therefore states which arm fed it.
    const winKey = redisMock.sAdd.mock.calls[0][0] as string;
    expect(winKey).toContain('authenticated_burst:user:actor-disposable-6');
    expect(winKey).not.toContain('guest:');
  });
});

describe('AppError.deniedResource — only the probe shape is marked', () => {
  it('defaults to null so every unrelated AppError is inert', () => {
    expect(new AppError(404, 'nope').deniedResource).toBeNull();
    expect(new AppError(500, 'boom', false).deniedResource).toBeNull();
  });

  it('carries the opaque id when a denial names a real resource', () => {
    const err = new AppError(404, 'Chat not found', true, { kind: 'chat', id: 'chat-a' });
    expect(err.deniedResource).toEqual({ kind: 'chat', id: 'chat-a' });
    expect(err instanceof Error).toBe(true);
  });
});

describe('error-handler → feeder wiring', () => {
  /** Minimal res double; error-handler writes a status + json body. */
  const resDouble = () => {
    const res: any = {
      headersSent: false,
      statusCode: 0,
      body: undefined,
      status(code: number) { res.statusCode = code; return res; },
      json(payload: unknown) { res.body = payload; return res; },
    };
    return res;
  };

  it('feeds the detector when a marked AppError reaches the middleware', async () => {
    redisMock.sCard.mockResolvedValue(13);
    const res = resDouble();
    const next = jest.fn();

    errorHandler(
      new AppError(404, 'Chat not found', true, { kind: 'chat', id: 'chat-h' }),
      reqWithSession('actor-disposable-7'), res, next,
    );
    await settle();

    expect(res.statusCode).toBe(404);
    expect(revokeAllUserAccessMock).toHaveBeenCalledWith('actor-disposable-7');
  });

  it('does NOT feed for an unmarked AppError (member overreach / ordinary 403)', async () => {
    const res = resDouble();
    errorHandler(new AppError(403, 'Insufficient permissions for this chat'), reqWithSession('member-1'), res, jest.fn());
    await settle();
    expect(redisMock.sAdd).not.toHaveBeenCalled();
    expect(revokeAllUserAccessMock).not.toHaveBeenCalled();
  });
});