/**
 * Security denylist — deterministic regression tests
 * (goal 6c5459d9, todo 055b00d4, 2026-11-09).
 *
 * These are TRIPWIRES, not descriptions. Each one is written so that removing
 * the guard it names makes the test FAIL rather than quietly pass:
 *
 *  1. FORGED-HOP IMMUNITY (the review-critical one). The ban is on the address
 *     the trusted proxies APPENDED; the same request carries a client-forged
 *     first hop. Two-sided assertion: the real client is refused and the forged
 *     address is NOT matched — a `parts[0]` regression fails the second half,
 *     and a bisect-the-wrong-way regression fails the first.
 *  2. CIDR BOUNDARIES. Host bits are masked off on write; .0 and .255 of a /24
 *     are inside it; the adjacent network is not; /32 and /0 are the two ends.
 *  3. PERMANENT IS AN EXPLICIT FLAG. A temporary ban with no date is REFUSED —
 *     the shape that reads as "short" and behaves as "forever".
 *  4. ONE ACTIVE BAN PER SUBJECT. The unique-violation loser must report
 *     "already_banned", not write a second live row.
 *  5. REVOKE IS SOFT AND IDEMPOTENT. The row survives (it is the history); a
 *     second revoke says already_revoked rather than moving the timestamp.
 *  6. FAIL-OPEN KEEPS THE LAST GOOD SNAPSHOT. A load error must not empty the
 *     denylist (a DB blip is not an amnesty), and must not throw into the
 *     request path.
 *  7. INTERNAL PATHS AND PRIVATE ADDRESSES ARE NEVER SUBJECTS. The health probe
 *     keeps working and an in-VPC caller is unbannable, so a bad ban cannot
 *     drain the box behind the ALB.
 *
 * Every identity here is DISPOSABLE (RFC 5737 documentation ranges, example
 * domains, random uuids) — nothing points at a real account or address.
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    securityDenylist: {
      findMany: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
// The metric is emitted lazily from a failure path; keep the graph out of the test.
jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { SECURITY_DENYLIST_LOOKUP_FAILED: 'security_denylist_lookup_failed' },
  recordLoopMetric: jest.fn(),
}));

import prisma from '../../config/database';
import logger from '../../utils/logger';
import {
  parseIpv4,
  parseCidr,
  ipInCidr,
  normalizeSubject,
  assertExpiryContract,
  buildSnapshot,
  matchProbe,
  isDenied,
  createBan,
  revokeBan,
  clearDenylistCache,
  SNAPSHOT_TTL_MS,
  type DenylistEntry,
} from './security-denylist.service';
import { denylistIpGuard, denylistIdentityGuard, isInternalPath } from '../../middleware/security-denylist';

const db = prisma as any;

/** A disposable entry factory — every field explicit, nothing borrowed from prod. */
function entry(over: Partial<DenylistEntry> & Pick<DenylistEntry, 'subjectType' | 'subjectValue'>): DenylistEntry {
  return {
    id: over.id ?? `ban-${Math.random().toString(16).slice(2, 10)}`,
    reason: over.reason ?? 'test fixture',
    source: over.source ?? 'admin',
    permanent: over.permanent ?? true,
    expiresAt: over.expiresAt ?? null,
    createdBy: over.createdBy ?? 'admin-fixture',
    createdAt: over.createdAt ?? new Date(0),
    // A LIVE ban by default; a revoke fixture passes these in through `over`.
    revokedAt: over.revokedAt ?? null,
    revokedBy: over.revokedBy ?? null,
    revokeReason: over.revokeReason ?? null,
    ...over,
  } as DenylistEntry;
}

function mockReq(over: any = {}) {
  return {
    method: 'GET',
    path: '/chats',
    originalUrl: '/api/crossmodel/chats',
    headers: {},
    socket: {},
    ...over,
  } as any;
}

function mockRes() {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  clearDenylistCache();
  delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
});

// ── 1. Attribution: the forged hop cannot move the subject ───────────────────

describe('trusted-proxy attribution — the ban follows the APPENDED hop, never the forged one', () => {
  /**
   * The real chain behind ALB → nginx → Express with QUOTA_TRUSTED_PROXY_HOPS=2:
   *   "1.2.3.4, 203.0.113.9, 10.0.0.12"
   *   ^forged    ^real client   ^last trusted proxy (nginx)
   * `peelClientIp` counts 2 from the RIGHT → 203.0.113.9.
   */
  const FORGED = '1.2.3.4';
  const REAL = '203.0.113.9';
  const CHAIN = `${FORGED}, ${REAL}, 10.0.0.12`;

  it('REFUSES the real client even though a forged hop is prepended', async () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: REAL, reason: 'confirmed attack' }),
    ]);
    const req = mockReq({ headers: { 'x-forwarded-for': CHAIN } });
    const res = mockRes();
    const next = jest.fn();

    await denylistIpGuard(req, res, next);

    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('ACCESS_DENIED');
    // No detail leaks in the refusal body.
    expect(JSON.stringify(res.body)).not.toContain(REAL);
    expect(next).not.toHaveBeenCalled();
  });

  it('does NOT refuse when only the FORGED hop is banned (the parts[0] regression)', async () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: FORGED, reason: 'ban on the wrong address' }),
    ]);
    const req = mockReq({ headers: { 'x-forwarded-for': CHAIN } });
    const res = mockRes();
    const next = jest.fn();

    await denylistIpGuard(req, res, next);

    // A bisect-the-wrong-way regression would deny here and silently ban an
    // innocent address the attacker chose.
    expect(res.statusCode).toBe(0);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('checks nothing when the hop count is unset — never guesses a subject', async () => {
    const req = mockReq({ headers: { 'x-forwarded-for': CHAIN } });
    const res = mockRes();
    const next = jest.fn();

    await denylistIpGuard(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(db.securityDenylist.findMany).not.toHaveBeenCalled();
  });
});

// ── 2. CIDR matching and its boundaries ─────────────────────────────────────

describe('CIDR', () => {
  it('masks host bits on write so a pasted address bans its NETWORK', () => {
    expect(parseCidr('203.0.113.42/24')).toEqual({ network: parseIpv4('203.0.113.0')!, bits: 24 });
    // The bug this prevents: storing .42/24 and matching only .42.
    expect(normalizeSubject('cidr', '203.0.113.42/24')).toBe('203.0.113.0/24');
  });

  it('matches .0 and .255 of a /24, and NOT the adjacent networks', () => {
    const cidr = parseCidr('203.0.113.0/24')!;
    expect(ipInCidr('203.0.113.0', cidr)).toBe(true);   // network address
    expect(ipInCidr('203.0.113.255', cidr)).toBe(true); // broadcast
    expect(ipInCidr('203.0.113.128', cidr)).toBe(true);
    expect(ipInCidr('203.0.114.0', cidr)).toBe(false);  // next network up
    expect(ipInCidr('203.0.112.255', cidr)).toBe(false); // previous network
  });

  it('handles the two ends: /32 is one address, /0 is everything', () => {
    const host = parseCidr('198.51.100.7/32')!;
    expect(ipInCidr('198.51.100.7', host)).toBe(true);
    expect(ipInCidr('198.51.100.8', host)).toBe(false);

    const all = parseCidr('0.0.0.0/0')!;
    expect(ipInCidr('8.8.8.8', all)).toBe(true);
    expect(ipInCidr('203.0.113.9', all)).toBe(true);
  });

  it('refuses unparseable networks rather than approximating them', () => {
    expect(parseCidr('203.0.113.0/33')).toBeNull();
    expect(parseCidr('203.0.113.0/-1')).toBeNull();
    expect(parseCidr('999.0.0.0/24')).toBeNull();
    expect(parseCidr('203.0.113.0')).toBeNull();
    expect(parseCidr('203.0.113.0/24/8')).toBeNull();
  });

  it('a CIDR entry refuses a member address through the matcher', () => {
    const snap = buildSnapshot([entry({ subjectType: 'cidr', subjectValue: '203.0.113.0/24' })]);
    const hit = matchProbe(snap, { ip: '203.0.113.77' });
    expect(hit.denied).toBe(true);
    expect(hit.matchedOn).toBe('cidr');
  });
});

// ── 3. The expiry contract ──────────────────────────────────────────────────

describe('expiry contract — "permanent" is stated, never inferred from a missing date', () => {
  it('REFUSES a temporary ban with no expiry (the reads-short/behaves-forever shape)', () => {
    expect(assertExpiryContract(false, null)).toMatch(/needs an expiry date/);
  });

  it('REFUSES a permanent ban that carries a date (a contradiction the UI would misrender)', () => {
    expect(assertExpiryContract(true, new Date(Date.now() + 60_000))).toMatch(/must not carry an expiry/);
  });

  it('REFUSES a past expiry', () => {
    expect(assertExpiryContract(false, new Date(Date.now() - 60_000))).toMatch(/in the past/);
  });

  it('accepts both well-formed shapes', () => {
    expect(assertExpiryContract(true, null)).toBeNull();
    expect(assertExpiryContract(false, new Date(Date.now() + 60_000))).toBeNull();
  });

  it('createBan refuses the bad shape BEFORE it reaches the database', async () => {
    const out = await createBan({ subjectType: 'ip', subjectValue: '203.0.113.9', reason: 'x', permanent: false });
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe('invalid_expiry');
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });
});

// ── 4. One active ban per subject ───────────────────────────────────────────

describe('one ACTIVE ban per subject', () => {
  it('a unique-violation loser reports already_banned instead of a raw error', async () => {
    db.securityDenylist.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    const out = await createBan({ subjectType: 'email', subjectValue: 'Attacker@Example.COM', reason: 'spray', permanent: true });
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe('already_banned');
  });

  it('normalizes the email so one subject cannot occupy two rows', async () => {
    db.securityDenylist.create.mockImplementation(async ({ data }: any) => ({ id: 'ban-1', createdAt: new Date(), ...data }));
    await createBan({ subjectType: 'email', subjectValue: '  Attacker@Example.COM  ', reason: 'spray', permanent: true });
    expect(db.securityDenylist.create.mock.calls[0][0].data.subjectValue).toBe('attacker@example.com');
  });

  it('stores the normalized CIDR, so the ban matches the input that created it', async () => {
    db.securityDenylist.create.mockImplementation(async ({ data }: any) => ({ id: 'ban-2', createdAt: new Date(), ...data }));
    await createBan({ subjectType: 'cidr', subjectValue: '203.0.113.42/24', reason: 'net', permanent: true });
    expect(db.securityDenylist.create.mock.calls[0][0].data.subjectValue).toBe('203.0.113.0/24');
  });

  it('refuses a subject it cannot normalize', async () => {
    const out = await createBan({ subjectType: 'ip', subjectValue: 'not-an-ip', reason: 'x', permanent: true });
    expect(out.outcome).toBe('invalid_subject');
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });
});

// ── 5. Revoke is soft, idempotent, attributed ───────────────────────────────

describe('unban', () => {
  it('soft-revokes: the row SURVIVES as history, with actor and reason', async () => {
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-9', subjectType: 'ip', subjectValue: '203.0.113.9', revokedAt: null });
    db.securityDenylist.update.mockResolvedValue({
      id: 'ban-9', subjectType: 'ip', subjectValue: '203.0.113.9', reason: 'r', source: 'admin',
      permanent: true, expiresAt: null, createdBy: 'a', createdAt: new Date(), revokedAt: new Date(), revokedBy: 'admin-7',
    });
    const out = await revokeBan({ id: 'ban-9', revokedBy: 'admin-7', reason: 'false positive' });
    expect(out.ok).toBe(true);
    const data = db.securityDenylist.update.mock.calls[0][0].data;
    expect(data.revokedBy).toBe('admin-7');
    expect(data.revokeReason).toBe('false positive');
    expect(data.revokedAt).toBeInstanceOf(Date);
    // Never a DELETE — an attacker's unblock must leave a row behind.
    expect(db.securityDenylist.update).toHaveBeenCalledTimes(1);
  });

  it('the revoked ENTRY carries the revoke metadata, so a lifted ban can report who/when/why', async () => {
    // The projection is the whole point: the row always stored these, but until
    // `toEntry` carried them a lifted ban answered "revoked" with no actor, no
    // timestamp and no reason — which is the one question `includeRevoked`
    // exists to answer.
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-13', subjectType: 'ip', subjectValue: '203.0.113.21', revokedAt: null });
    const liftedAt = new Date('2026-11-09T02:10:00Z');
    db.securityDenylist.update.mockResolvedValue({
      id: 'ban-13', subjectType: 'ip', subjectValue: '203.0.113.21', reason: 'brute force',
      source: 'admin', permanent: true, expiresAt: null, createdBy: 'a', createdAt: new Date(0),
      revokedAt: liftedAt, revokedBy: 'admin-7', revokeReason: 'false positive',
    });

    const out = await revokeBan({ id: 'ban-13', revokedBy: 'admin-7', reason: 'false positive' });

    expect(out.ok).toBe(true);
    expect(out.entry!.revokedAt).toEqual(liftedAt);
    expect(out.entry!.revokedBy).toBe('admin-7');
    expect(out.entry!.revokeReason).toBe('false positive');
    // The ban's ORIGINAL reason is a different fact and must not be overwritten.
    expect(out.entry!.reason).toBe('brute force');
  });

  it('a LIVE ban reports null revoke metadata (absent, not undefined)', async () => {
    db.securityDenylist.findMany.mockResolvedValue([]);
    db.securityDenylist.create.mockResolvedValue({
      id: 'ban-14', subjectType: 'ip', subjectValue: '203.0.113.22', reason: 'r',
      source: 'admin', permanent: true, expiresAt: null, createdBy: 'a', createdAt: new Date(0),
    });
    const out = await createBan({ subjectType: 'ip', subjectValue: '203.0.113.22', reason: 'r', permanent: true });
    expect(out.ok).toBe(true);
    expect(out.entry!.revokedAt).toBeNull();
    expect(out.entry!.revokedBy).toBeNull();
    expect(out.entry!.revokeReason).toBeNull();
  });

  it('a second unban says already_revoked and does not move the timestamp', async () => {
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-9', subjectType: 'ip', subjectValue: '203.0.113.9', revokedAt: new Date() });
    const out = await revokeBan({ id: 'ban-9', revokedBy: 'admin-7' });
    expect(out.outcome).toBe('already_revoked');
    expect(db.securityDenylist.update).not.toHaveBeenCalled();
  });

  it('an unknown id is not_found, not a silent success', async () => {
    db.securityDenylist.findUnique.mockResolvedValue(null);
    const out = await revokeBan({ id: 'nope', revokedBy: 'admin-7' });
    expect(out.outcome).toBe('not_found');
  });

  it('decoding: a revoked ban stops denying', async () => {
    // The loader filters revokedAt: null, so a revoked row never reaches the
    // snapshot; assert the query that guarantees it.
    db.securityDenylist.findMany.mockResolvedValue([]);
    const match = await isDenied({ ip: '203.0.113.9' });
    expect(match.denied).toBe(false);
    expect(db.securityDenylist.findMany.mock.calls[0][0].where).toEqual({ revokedAt: null });
  });
});

// ── 6. Fail-open, keeping the last good snapshot ────────────────────────────

describe('fail-open', () => {
  it('a load error does NOT empty an already-loaded denylist', async () => {
    db.securityDenylist.findMany.mockResolvedValueOnce([entry({ subjectType: 'ip', subjectValue: '203.0.113.9' })]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(true);

    // Force the snapshot past its TTL, then break the loader.
    const realNow = Date.now;
    Date.now = () => realNow() + SNAPSHOT_TTL_MS + 10;
    db.securityDenylist.findMany.mockRejectedValueOnce(new Error('db down'));
    try {
      const still = await isDenied({ ip: '203.0.113.9' });
      // The last good snapshot keeps enforcing: a DB blip is not an amnesty.
      expect(still.denied).toBe(true);
      expect(logger.warn).toHaveBeenCalled();
    } finally {
      Date.now = realNow;
    }
  });

  it('a COLD-START load error denies nobody and never throws', async () => {
    db.securityDenylist.findMany.mockRejectedValue(new Error('db down'));
    await expect(isDenied({ ip: '203.0.113.9' })).resolves.toMatchObject({ denied: false });
  });

  it('the guard itself never throws into the request path', async () => {
    db.securityDenylist.findMany.mockRejectedValue(new Error('boom'));
    const req = mockReq({ path: '/chats', headers: {} });
    Object.defineProperty(req, 'ip', { value: '203.0.113.9' });
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '1';
    req.headers['x-forwarded-for'] = '203.0.113.9';
    const res = mockRes();
    const next = jest.fn();
    await expect(denylistIpGuard(req, res, next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalled();
  });
});

// ── 7. Internal paths and private addresses are never subjects ──────────────

describe('never a subject', () => {
  it('skips health/metrics paths so a bad ban cannot drain the box behind the ALB', async () => {
    for (const p of ['/health', '/api/health', '/metrics', '/ready', '/liveness']) {
      expect(isInternalPath(p.replace(/^\/api/, ''))).toBe(true);
    }
    db.securityDenylist.findMany.mockResolvedValue([entry({ subjectType: 'ip', subjectValue: '203.0.113.9' })]);
    const req = mockReq({ path: '/health', headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.12' } });
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    const res = mockRes();
    const next = jest.fn();
    await denylistIpGuard(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(0);
  });

  it('never derives a subject from a private/loopback address', async () => {
    process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
    db.securityDenylist.findMany.mockResolvedValue([entry({ subjectType: 'ip', subjectValue: '10.0.0.42' })]);
    const req = mockReq({ path: '/chats', headers: { 'x-forwarded-for': '10.0.0.42, 10.0.0.12' } });
    const res = mockRes();
    const next = jest.fn();
    await denylistIpGuard(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(0);
  });
});

// ── 8. Identity subjects ────────────────────────────────────────────────────

describe('account / email / guest subjects', () => {
  it('refuses a banned account after authentication', async () => {
    db.securityDenylist.findMany.mockResolvedValue([entry({ subjectType: 'account', subjectValue: 'user-fixture-1' })]);
    const req: any = { user: { id: 'user-fixture-1', email: 'guest@example.com' }, method: 'GET', originalUrl: '/api/crossmodel/chats', headers: {} };
    const res = mockRes();
    const next = jest.fn();
    await denylistIdentityGuard(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('matches a guest session id', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    db.securityDenylist.findMany.mockResolvedValue([entry({ subjectType: 'guest', subjectValue: sid })]);
    const match = await isDenied({ guestSessionId: sid });
    expect(match.denied).toBe(true);
    expect(match.matchedOn).toBe('guest');
  });

  it('an unbanned identity passes through untouched', async () => {
    db.securityDenylist.findMany.mockResolvedValue([entry({ subjectType: 'account', subjectValue: 'someone-else' })]);
    const req: any = { user: { id: 'user-fixture-2', email: 'ok@example.com' }, method: 'GET', originalUrl: '/chats', headers: {} };
    const res = mockRes();
    const next = jest.fn();
    await denylistIdentityGuard(req, res, next);
    expect(res.statusCode).toBe(0);
    expect(next).toHaveBeenCalled();
  });

  it('an expired temporary ban stops enforcing on read, without waiting for a sweep', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'account', subjectValue: 'user-fixture-3', permanent: false, expiresAt: new Date(Date.now() - 1_000) }),
    ]);
    const match = await isDenied({ userId: 'user-fixture-3' });
    expect(match.denied).toBe(false);
  });

  it('a live temporary ban still enforces', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'account', subjectValue: 'user-fixture-4', permanent: false, expiresAt: new Date(Date.now() + 60_000) }),
    ]);
    const match = await isDenied({ userId: 'user-fixture-4' });
    expect(match.denied).toBe(true);
  });
});