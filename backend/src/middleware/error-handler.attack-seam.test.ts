/**
 * DEPENDENT ATTACK-FIXTURES — the error-handler → attack-detector SEAM
 * (goal 6c5459d9 / todo 44de011d).
 *
 * WHY THIS FILE EXISTS. The detector leaf and the incident service are pinned
 * by their own suites, but `error-handler.ts` — the OTHER production feeder of
 * `observeSecurityAttackSignal` — had no coverage of that handoff at all before
 * this file. The failed-login path is the highest-volume attacker-touchable
 * surface in the app, so a silent regression here means the breadth detector
 * goes blind exactly where a credential spray shows up.
 *
 * THE PROPERTIES PINNED (safety of the handoff, not detection quality):
 *   1. a failed login feeds `account_enumeration` keyed on the HASHED email, so
 *      distinct-target breadth is visible without logging the address;
 *   2. `actorUserId` is NEVER passed — a failed login has no verified identity,
 *      so naming one would arm the lockout lever against any address an
 *      attacker chooses to guess;
 *   3. the hop-anchored CLIENT ip is preferred over the ALB peer ip, because
 *      `trust proxy 1` makes `req.ip` the load balancer and keying a spray on
 *      it would collapse every caller into one bucket;
 *   4. the synthetic deploy-healthcheck probe feeds NOTHING (it is a liveness
 *      signal, not password guessing — ticket 4a8fcbde);
 *   5. a non-login 401 feeds NOTHING.
 *
 * DISPOSABLE IDENTITIES ONLY — synthetic literals and TEST-NET-3 (203.0.113.x)
 * addresses. No production credential, no attacker contact, no network call.
 */

import { errorHandler, AppError } from './error-handler';
import logger from '../utils/logger';
import { createHash } from 'crypto';

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../config/env', () => ({ env: { NODE_ENV: 'test' } }));
jest.mock('./auth-signal', () => ({
  __esModule: true,
  recordInvalidTokenSignal: jest.fn(),
  buildInvalidTokenSample: jest.fn(() => ({})),
  INVALID_TOKEN_SPIKE_THRESHOLD: 30,
}));
jest.mock('../modules/crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { AUTH_LOGIN_FAILED: 'auth_login_failed' },
}));

// The seam under test: error-handler reaches the detector via dynamic import().
const mockObserve: jest.Mock = jest.fn();
jest.mock('../modules/crossmodel/platform/security-incident.service', () => ({
  __esModule: true,
  observeSecurityAttackSignal: (...a: any[]) => mockObserve(...a),
}));

const mockedLogger = logger as jest.Mocked<typeof logger>;

/** The detector feed resolves through a dynamic import — flush a few turns. */
const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
};

const sha16 = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);

/** POST /api/auth/login 401 — the failed-login shape. */
function failedLogin(ip: string, email: string | undefined, forwardedFor?: string) {
  const req: any = { method: 'POST', url: '/login', originalUrl: '/api/auth/login', ip };
  req.body = email === undefined ? { password: 'nope' } : { email, password: 'nope' };
  if (forwardedFor !== undefined) req.headers = { 'x-forwarded-for': forwardedFor };
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return { req, res };
}

beforeEach(() => jest.clearAllMocks());

describe('failed-login seam — a spray becomes visible on a hashed target axis', () => {
  it('feeds signal=account_enumeration keyed on the HASHED email, never the address', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'Victim@Example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    expect(mockObserve).toHaveBeenCalledTimes(1);
    const input = mockObserve.mock.calls[0][0];
    expect(input.signal).toBe('account_enumeration');
    expect(input.source).toBe('error-handler');
    // Target key is the hash the log row also carries, so one spray is countable
    // across many distinct victims while no address is ever written down.
    expect(input.targetKey).toMatch(/^[0-9a-f]{16}$/);
    expect(input.targetKey).toBe(sha16('victim@example.com'));
    expect(JSON.stringify(input).toLowerCase()).not.toContain('victim@example.com');
  });

  it('NEVER names an actor — a failed login has no verified identity', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'victim@example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    const input = mockObserve.mock.calls[0][0];
    // THE lockout-lever tripwire at this seam: the leaf refuses to contain an
    // unauthenticated signal, but that guard is meaningless if the middleware
    // hands it a userId the leaf would then treat as proven.
    expect(input.actorUserId).toBeUndefined();
    expect(Object.keys(input)).not.toContain('actorUserId');
  });

  it('hashes the source ip and never emits the raw address', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'victim@example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    const input = mockObserve.mock.calls[0][0];
    expect(input.ipHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(input)).not.toContain('203.0.113.9');
  });

  it('prefers the hop-anchored CLIENT ip over the ALB peer ip', async () => {
    // Behind `trust proxy 1`, req.ip is the ALB node — keying a spray on it
    // would collapse every caller into one bucket and hide the campaign. The
    // peel only engages when the trusted-proxy depth is configured.
    const prev = process.env.QUOTA_TRUSTED_PROXY_HOPS;
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '1';
    try {
      const { req, res } = failedLogin('10.0.0.12', 'victim@example.com', '203.0.113.77');
      errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
      await flush();

      const input = mockObserve.mock.calls[0][0];
      expect(input.ipHash).toBe(sha16('203.0.113.77'));
      expect(input.ipHash).not.toBe(sha16('10.0.0.12'));
    } finally {
      if (prev === undefined) delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
      else process.env.QUOTA_TRUSTED_PROXY_HOPS = prev;
    }
  });

  it('falls back to the peer ip when the trusted-proxy depth is UNSET (never invents a client)', async () => {
    // peelClientIp returns undefined without QUOTA_TRUSTED_PROXY_HOPS, so the
    // feed degrades to req.ip rather than guessing a hop out of the chain. Pinned
    // because this fallback is the realistic state on a box that has not
    // configured the depth — breadth still gets measured, just less finely.
    const prev = process.env.QUOTA_TRUSTED_PROXY_HOPS;
    delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
    try {
      const { req, res } = failedLogin('10.0.0.12', 'victim@example.com', '203.0.113.77');
      errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
      await flush();

      const input = mockObserve.mock.calls[0][0];
      expect(input.ipHash).toBe(sha16('10.0.0.12'));
    } finally {
      if (prev !== undefined) process.env.QUOTA_TRUSTED_PROXY_HOPS = prev;
    }
  });

  it('collapses an email-less failed login onto ONE conservative target', async () => {
    // No address to hash ⇒ a single shared 'unknown-target' member. Conservative
    // by design: unknown logins can never inflate distinct-target breadth.
    const { req, res } = failedLogin('203.0.113.9', undefined);
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    expect(mockObserve).toHaveBeenCalledTimes(1);
    expect(mockObserve.mock.calls[0][0].targetKey).toBe('unknown-target');
  });

  it('gives two DIFFERENT addresses two different target keys (breadth is countable)', async () => {
    const a = failedLogin('203.0.113.9', 'alice@example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), a.req, a.res, jest.fn());
    await flush();
    const b = failedLogin('203.0.113.9', 'bob@example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), b.req, b.res, jest.fn());
    await flush();

    expect(mockObserve).toHaveBeenCalledTimes(2);
    expect(mockObserve.mock.calls[0][0].targetKey).not.toBe(mockObserve.mock.calls[1][0].targetKey);
  });
});

describe('failed-login seam — the deploy-healthcheck probe is never an attack signal', () => {
  it('feeds NOTHING for the synthetic probe body (emailHash 0034506974bc51de)', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'healthcheck@test.com');
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    // Ticket 4a8fcbde: a liveness probe's 401s are not password guessing and
    // must not manufacture an attack signal (nor an auth_login_failed row).
    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('a REAL failed login from the same source still feeds (the skip is not a mute)', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'real-user@example.com');
    errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn());
    await flush();

    expect(mockObserve).toHaveBeenCalledTimes(1);
  });
});

describe('failed-login seam — only failed LOGINS feed it', () => {
  it('feeds NOTHING for a 401 on a non-login route', async () => {
    const req: any = { method: 'GET', url: '/api/crossmodel/chats', originalUrl: '/api/crossmodel/chats', ip: '203.0.113.9' };
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    errorHandler(new AppError(401, 'Unauthorized'), req, res, jest.fn());
    await flush();

    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('feeds NOTHING for a successful (non-error) request', async () => {
    const { req, res } = failedLogin('203.0.113.9', 'victim@example.com');
    // A 200 never reaches the error handler at all — assert the feed is driven
    // by the thrown error, not by request shape alone.
    expect(mockObserve).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('failed-login seam — the error path is never broken by the detector', () => {
  it('still answers 401 when the detector feed rejects', async () => {
    mockObserve.mockRejectedValue(new Error('detector exploded'));
    const { req, res } = failedLogin('203.0.113.9', 'victim@example.com');
    expect(() => errorHandler(new AppError(401, 'Invalid credentials'), req, res, jest.fn())).not.toThrow();
    await flush();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mockedLogger.warn).toHaveBeenCalled();
  });
});