/**
 * DEPENDENT ATTACK-FIXTURES — the auth-signal → attack-detector SEAM
 * (goal 6c5459d9 / todo 44de011d).
 *
 * WHY THIS FILE EXISTS. `security-attack-detector.ts` (pure leaf) and
 * `security-incident.service.ts` are both densely pinned by their own suites —
 * windows, keys, the cap, the lockout-lever tripwire, the kill switch, the
 * guest arm. But the code that actually FEEDS them from the request path had
 * NO coverage at all: before this file, `auth-signal.test.ts` did not contain a
 * single reference to `observeSecurityAttackSignal`. That is the gap this
 * suite closes, and it is the one that matters operationally: the leaf can be
 * perfect and the arm still never fires if the middleware stops handing it a
 * subject, hands it a raw email instead of a hash, or starts naming an ACTOR
 * on an unverifiable signal.
 *
 * THE PROPERTY UNDER TEST is therefore not detection quality (the leaf owns
 * that) but the SAFETY OF THE HANDOFF:
 *   1. a decodable subject is fed as `forged_token` so breadth becomes visible;
 *   2. `actorUserId` is NEVER passed — the subject of a token whose signature we
 *      just REJECTED is attacker-typed, so naming it an actor would hand any
 *      attacker a lockout lever against any user they can name;
 *   3. the IP is fed HASHED, never raw (these are error-path rows);
 *   4. nothing is fed when there is no subject to count.
 *
 * DISPOSABLE IDENTITIES ONLY — every value below is a synthetic literal
 * (`victim-user`, TEST-NET-3 203.0.113.x). No production credential, no
 * attacker contact, no network call to any real host.
 */

const mockIncr: jest.Mock = jest.fn();
const mockExpire: jest.Mock = jest.fn(async () => 1);
const mockSet: jest.Mock = jest.fn(async () => 'OK');
const mockGet: jest.Mock = jest.fn(async () => null);

// The seam under test. The middleware reaches this through a dynamic import()
// (deliberately, to keep the auth path import-light), so the mock has to be
// registered for the same module specifier the middleware uses.
const mockObserve: jest.Mock = jest.fn();
jest.mock('../modules/crossmodel/platform/security-incident.service', () => ({
  __esModule: true,
  observeSecurityAttackSignal: (...a: any[]) => mockObserve(...a),
}));

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../config/redis', () => ({
  __esModule: true,
  default: {
    incr: (...a: any[]) => mockIncr(...a),
    expire: (...a: any[]) => mockExpire(...a),
    set: (...a: any[]) => mockSet(...a),
    get: (...a: any[]) => mockGet(...a),
  },
}));

import { recordInvalidTokenSignal } from './auth-signal';

/** recordInvalidTokenSignal is fire-and-forget; flush its async work (the
 *  detector feed resolves through a dynamic import, so allow it a couple of
 *  turns of the event loop before asserting). */
const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
};

beforeEach(() => {
  jest.clearAllMocks();
  mockIncr.mockResolvedValue(1);
});

describe('forged-token seam — a decodable subject reaches the breadth detector', () => {
  it('feeds signal=forged_token with the subject as BOTH subjectId and targetKey', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user' });
    await flush();

    expect(mockObserve).toHaveBeenCalledTimes(1);
    const input = mockObserve.mock.calls[0][0];
    expect(input.signal).toBe('forged_token');
    expect(input.subjectId).toBe('victim-user');
    // The distinct-set member IS the subject: a campaign counting distinct
    // subjects is what turns "one forged token" into visible breadth.
    expect(input.targetKey).toBe('victim-user');
    expect(input.source).toBe('auth-signal');
  });

  it('NEVER names an actor — the subject of a rejected signature is attacker-typed', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user' });
    await flush();

    const input = mockObserve.mock.calls[0][0];
    // This single assertion is the lockout-lever tripwire at the SEAM: the leaf
    // already refuses to contain a forged_token, but that refusal is worthless
    // if the middleware manufactures an actor the leaf would then trust.
    expect(input.actorUserId).toBeUndefined();
    expect(Object.keys(input)).not.toContain('actorUserId');
  });

  it('feeds the source IP HASHED (16 hex), never the raw address', async () => {
    // The hop-anchored client IP lives on the SAMPLE (the peer `ip` argument is
    // the ALB node behind `trust proxy 1`), so a realistic feed sets clientIp.
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user', clientIp: '203.0.113.9' });
    await flush();

    const input = mockObserve.mock.calls[0][0];
    expect(input.ipHash).toMatch(/^[0-9a-f]{16}$/);
    expect(input.ipHash).not.toBe('203.0.113.9');
    // Belt and braces: no field of the whole payload may carry the literal IP.
    expect(JSON.stringify(input)).not.toContain('203.0.113.9');
  });

  it('caps an over-long subject at 64 chars so one giant claim cannot bloat the key', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'a'.repeat(500) });
    await flush();

    const input = mockObserve.mock.calls[0][0];
    expect(input.targetKey).toHaveLength(64);
    expect(input.targetKey).toBe('a'.repeat(64));
  });

  it('trims a padded subject rather than counting whitespace as identity', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: '  victim-user  ' });
    await flush();

    expect(mockObserve.mock.calls[0][0].subjectId).toBe('victim-user');
  });
});

describe('forged-token seam — nothing is fed when there is nothing to count', () => {
  it('feeds NOTHING when no sample was supplied at all', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate');
    await flush();

    expect(mockObserve).not.toHaveBeenCalled();
    // The per-IP volume counter still ran — the seam must not disturb it.
    expect(mockIncr).toHaveBeenCalledTimes(1);
  });

  it('feeds NOTHING when the sample carries no subject (an undecodable token)', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', method: 'GET' });
    await flush();

    expect(mockObserve).not.toHaveBeenCalled();
  });

  it('feeds NOTHING for a whitespace-only subject', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: '   ' });
    await flush();

    expect(mockObserve).not.toHaveBeenCalled();
  });
});

describe('forged-token seam — the 401 path is never broken by the detector', () => {
  it('survives a detector feed that rejects (must never throw into auth)', async () => {
    mockObserve.mockRejectedValue(new Error('detector exploded'));
    expect(() => recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user' }))
      .not.toThrow();
    await flush();
    // It was attempted, and the counter still advanced.
    expect(mockIncr).toHaveBeenCalledTimes(1);
  });

  it('survives a detector feed that throws synchronously', async () => {
    mockObserve.mockImplementation(() => {
      throw new Error('sync boom');
    });
    expect(() => recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user' }))
      .not.toThrow();
    await flush();
    expect(mockIncr).toHaveBeenCalledTimes(1);
  });

  it('omits ipHash (rather than inventing one) when the sample has no client IP', async () => {
    recordInvalidTokenSignal('203.0.113.9', 'authenticate', { path: '/api/x', subject: 'victim-user' });
    await flush();

    // No sample.clientIp ⇒ null, never a hash of the peer/server IP.
    expect(mockObserve.mock.calls[0][0].ipHash).toBeNull();
  });
});