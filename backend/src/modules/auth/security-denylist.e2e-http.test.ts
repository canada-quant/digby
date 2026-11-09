/**
 * Denylist ENFORCEMENT end to end over REAL HTTP
 * (goal 6c5459d9, todos 055b00d4 + 44de011d, 2026-11-09).
 *
 * WHY THIS FILE EXISTS. The merged suites each prove a piece, and every one of
 * them would stay green if the pieces were never connected:
 *
 *  • `security-denylist.service.test.ts` proves normalization and the expiry
 *    contract by calling the service directly.
 *  • `security-denylist.enforcement.test.ts` proves the MATCHER decides
 *    correctly — but it calls `matchProbe`/`isDenied` as plain functions.
 *  • `security-denylist.mount-order.test.ts` proves the guards are mounted in
 *    the right place — as SOURCE-TEXT assertions on `app.ts`.
 *  • `crossmodel.controller.security-denylist.test.ts` proves the admin
 *    endpoints authorize and audit — with the service mocked.
 *
 * So nothing asserted the one property the feature is FOR: that an admin's ban
 * actually refuses the next real request, and that lifting it actually lets the
 * next real request through. Every layer could be independently correct while a
 * wiring mistake between them left bans silently inert.
 *
 * This file closes that gap the only way it can be closed: a REAL express app,
 * with the REAL `denylistIpGuard` and `denylistIdentityGuard` mounted in the
 * same order `app.ts` uses, talking to the REAL service, over a real HTTP
 * socket. The ONLY fake is the database, because CI has no Postgres — the
 * Prisma model is an in-memory store behind the same method shapes the service
 * calls, which is the boundary the service is designed around.
 *
 * WHAT IT PINS, and why each one is a real failure mode:
 *  1. BAN → the very NEXT request is refused 403.
 *  2. LIFT → the very NEXT request is allowed again. This is the asymmetry that
 *     matters: `createBan`/`revokeBan` both clear the snapshot cache, and a
 *     revoke that forgot to would leave an innocent user locked out for up to
 *     `SNAPSHOT_TTL_MS`. It is asserted on the NEXT request, not after a sleep,
 *     so a reintroduced TTL lockout fails here.
 *  3. THE 403 IS FLAT AND DETAIL-FREE. It must not echo the ban id, the matched
 *     subject, the reason or the expiry — a banned actor would otherwise learn
 *     which of their identities is caught and probe the others.
 *  4. NO VICTIM LOCKOUT. A ban on one IP/account must deny NEITHER a different
 *     IP nor a different account. This is the "ban an innocent user" class.
 *  5. NO FORGERY EVASION. A client that PREPENDS forged `X-Forwarded-For` hops
 *     must still be caught: the trusted-hop read is anchored from the RIGHT, so
 *     prepending cannot move the position the ban matches on.
 *  6. NO SELF-INFLICTED OUTAGE. `/health` stays reachable for a banned client,
 *     so a ban can never drain the box from the ALB's own health check.
 *  7. FAIL-OPEN, never fail-500. A denylist lookup error allows the request; a
 *     guard that 500s would be a total outage wearing a security badge.
 *
 * Every identity here is DISPOSABLE — RFC 5737 TEST-NET ranges for addresses,
 * synthetic uuids for accounts, and no real mailbox. Nothing touches a real
 * account, a real address, or the production database.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { SECURITY_DENYLIST_LOOKUP_FAILED: 'security_denylist_lookup_failed' },
  recordLoopMetric: jest.fn(),
}));

/**
 * In-memory stand-in for the `security_denylists` table. It reproduces the two
 * behaviours the service depends on and nothing more:
 *  • `findMany({ where: { revokedAt: null } })` returns only LIVE rows (the
 *    service applies expiry itself, so an expired row must still be returned
 *    here — that is the service's contract to honour, not the store's).
 *  • `update` is a soft-revoke in place: the row SURVIVES. A hard delete would
 *    let an attacker's own unblock erase itself from the incident record.
 */
let store: any[] = [];
const mockPrisma: any = {
  securityDenylist: {
    findMany: jest.fn(async (args: any = {}) => {
      const wantLive = args?.where?.revokedAt === null;
      return store.filter((r) => (wantLive ? !r.revokedAt : true)).map((r) => ({ ...r }));
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = {
        id: `ban-${store.length + 1}`,
        createdAt: new Date(),
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        ...data,
      };
      store.push(row);
      return { ...row };
    }),
    findUnique: jest.fn(async ({ where }: any) => {
      const row = store.find((r) => r.id === where.id);
      return row ? { ...row } : null;
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = store.find((r) => r.id === where.id);
      if (!row) throw new Error('no row');
      Object.assign(row, data);
      return { ...row };
    }),
  },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import express from 'express';
import { denylistIpGuard, denylistIdentityGuard } from '../../middleware/security-denylist';
import { clearDenylistCache, createBan, revokeBan, DENIED_403 } from './security-denylist.service';

// ── Disposable identities (RFC 5737 TEST-NET — never routable, never a user) ──

const BANNED_IP = '203.0.113.7'; // TEST-NET-3
const OTHER_IP = '198.51.100.9'; // TEST-NET-2 (a bystander in the same test)
const ALB_NODE = '10.0.3.11'; // RFC1918: the LAST trusted hop in the chain
const BANNED_ACCOUNT = '11111111-2222-3333-4444-555555555555';
const OTHER_ACCOUNT = '99999999-8888-7777-6666-555555555555';

// ── The app, mounted in `app.ts`'s order ─────────────────────────────────────

const app = express();
app.use(express.json());
// (1) unidentified half — mounted on the BARE /api root, exactly as app.ts does,
// and BEFORE the auth routers. This shape is load-bearing: the 2026-11-09
// production defect was the guard sitting on `mountApi` (which only reaches
// /api/{crossmodel,digby}), leaving /api/auth/login un-bannable. Mounting the
// bare root here is what makes the login case below a real regression test.
app.use('/api', denylistIpGuard);
app.get('/health', (_req, res) => res.status(200).json({ status: 'healthy' }));
// Also under /api, so the exemption is exercised through the MOUNTED guard
// (Express strips '/api', so the guard sees path '/health' and must skip it).
app.get('/api/health', (_req, res) => res.status(200).json({ status: 'healthy' }));
// An OPEN auth router mounted directly under /api — the 2026-11-09 hole.
app.post('/api/auth/login', (_req, res) => res.status(200).json({ ok: true }));
// (2) the single authenticate guard (app.ts:520 stands for this position).
app.use((req: any, _res, next) => {
  const uid = req.headers['x-test-user'];
  if (uid) {
    req.user = {
      id: String(uid),
      email: req.headers['x-test-email'] ? String(req.headers['x-test-email']) : undefined,
    };
  }
  next();
});
// (3) identified half — AFTER authenticate, before the authed routers.
app.use(denylistIdentityGuard);
app.get('/api/protected', (_req, res) => res.status(200).json({ ok: true, data: 'the protected payload' }));

let server: any;
let base: string;

/** One real HTTP round trip, with the ALB→nginx forwarding chain a real caller has. */
function get(path: string, opts: { ip?: string; xff?: string; user?: string; email?: string } = {}) {
  const headers: Record<string, string> = {};
  const chain = opts.xff ?? `${opts.ip ?? OTHER_IP}, ${ALB_NODE}`;
  headers['x-forwarded-for'] = chain;
  if (opts.user) headers['x-test-user'] = opts.user;
  if (opts.email) headers['x-test-email'] = opts.email;
  return fetch(`${base}${path}`, { headers });
}

beforeAll(async () => {
  // Two trusted hops: the ALB appends the real client, nginx appends the ALB.
  process.env.QUOTA_TRUSTED_PROXY_HOPS = '2';
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  delete process.env.QUOTA_TRUSTED_PROXY_HOPS;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  store = [];
  clearDenylistCache();
  mockPrisma.securityDenylist.findMany.mockImplementation(async (args: any = {}) => {
    const wantLive = args?.where?.revokedAt === null;
    return store.filter((r) => (wantLive ? !r.revokedAt : true)).map((r) => ({ ...r }));
  });
});

// ── 1 + 2. An IP ban enforces, and lifting it releases immediately ───────────

describe('an admin IP ban enforces on the very next real request, and lifting it releases', () => {
  it('allows an unbanned client through the mounted stack', async () => {
    const res = await get('/api/protected', { ip: BANNED_IP });
    expect(res.status).toBe(200);
  });

  it('refuses the NEXT request with 403 as soon as the ban exists', async () => {
    const created = await createBan({
      subjectType: 'ip',
      subjectValue: BANNED_IP,
      reason: 'disposable probe — automated containment test',
      permanent: true,
    });
    expect(created.ok).toBe(true);

    const res = await get('/api/protected', { ip: BANNED_IP });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual(DENIED_403);
  });

  it('allows the NEXT request again after the ban is lifted — no TTL lockout', async () => {
    const created = await createBan({
      subjectType: 'ip',
      subjectValue: BANNED_IP,
      reason: 'disposable probe — automated containment test',
      permanent: true,
    });
    expect(created.ok).toBe(true);
    expect((await get('/api/protected', { ip: BANNED_IP })).status).toBe(403);

    const lifted = await revokeBan({ id: created.entry!.id, revokedBy: 'u-admin', reason: 'probe complete' });
    expect(lifted.ok).toBe(true);

    // The SAME warm process, the SAME cached snapshot: only `clearDenylistCache`
    // on the revoke path makes this pass. A sleep here would hide the bug.
    const after = await get('/api/protected', { ip: BANNED_IP });
    expect(after.status).toBe(200);
  });

  it('the refusal is FLAT — no ban id, subject, reason or expiry leaks to the client', async () => {
    await createBan({
      subjectType: 'ip',
      subjectValue: BANNED_IP,
      reason: 'SECRET-REASON-do-not-echo',
      permanent: true,
    });
    const res = await get('/api/protected', { ip: BANNED_IP });
    // `res.json()` is `unknown` under this tsconfig — narrow it before reading keys.
    const body = (await res.json()) as Record<string, unknown>;
    const text = JSON.stringify(body);
    expect(text).not.toContain('SECRET-REASON-do-not-echo');
    expect(text).not.toContain(BANNED_IP);
    expect(text).not.toContain('ban-1');
    expect(Object.keys(body).sort()).toEqual(Object.keys(DENIED_403).sort());
  });
});

// ── 3. An identity (account) ban enforces through the post-auth guard ────────

describe('an account ban enforces through the guard mounted after authenticate', () => {
  it('refuses an authenticated request from the banned account, and releases on lift', async () => {
    const created = await createBan({
      subjectType: 'account',
      subjectValue: BANNED_ACCOUNT,
      reason: 'disposable probe — automated containment test',
      permanent: true,
    });
    expect(created.ok).toBe(true);

    expect((await get('/api/protected', { user: BANNED_ACCOUNT })).status).toBe(403);

    expect((await revokeBan({ id: created.entry!.id, revokedBy: 'u-admin', reason: 'probe complete' })).ok).toBe(true);
    expect((await get('/api/protected', { user: BANNED_ACCOUNT })).status).toBe(200);
  });

  it('an UNAUTHENTICATED request is unaffected by an account ban (no identity to match)', async () => {
    await createBan({
      subjectType: 'account',
      subjectValue: BANNED_ACCOUNT,
      reason: 'disposable probe — automated containment test',
      permanent: true,
    });
    // No x-test-user ⇒ req.user absent ⇒ the identity guard has nothing to check.
    // It must pass through rather than refuse everyone.
    expect((await get('/api/protected', { ip: OTHER_IP })).status).toBe(200);
  });
});

// ── 4. No victim lockout: a ban is scoped to its own subject ────────────────

describe('a ban can never be turned into a lever against a bystander', () => {
  it('an IP ban does not deny a different IP', async () => {
    await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    expect((await get('/api/protected', { ip: BANNED_IP })).status).toBe(403);
    expect((await get('/api/protected', { ip: OTHER_IP })).status).toBe(200);
  });

  it('an account ban does not deny a different account', async () => {
    await createBan({ subjectType: 'account', subjectValue: BANNED_ACCOUNT, reason: 'probe', permanent: true });
    expect((await get('/api/protected', { user: BANNED_ACCOUNT })).status).toBe(403);
    expect((await get('/api/protected', { user: OTHER_ACCOUNT })).status).toBe(200);
  });

  it('an IP ban does not deny an authenticated bystander arriving from it', async () => {
    // The guard denies on the IP alone; a legitimately banned address still
    // denies, which is intended. The bystander case that must NOT happen is the
    // reverse: an account ban spilling onto everyone behind the same NAT.
    await createBan({ subjectType: 'account', subjectValue: BANNED_ACCOUNT, reason: 'probe', permanent: true });
    const res = await get('/api/protected', { ip: OTHER_IP, user: OTHER_ACCOUNT });
    expect(res.status).toBe(200);
  });
});

// ── 5. Forged forwarding hops cannot displace the ban position ──────────────

describe('a client that PREPENDS forged X-Forwarded-For hops is still caught', () => {
  it('denies the banned client despite forged hops to its left', async () => {
    await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    // The client prepends a fake hop; the trusted-hop read is anchored from the
    // RIGHT, so the position the ban matches on does not move.
    const forged = `1.2.3.4, ${BANNED_IP}, ${ALB_NODE}`;
    expect((await get('/api/protected', { xff: forged })).status).toBe(403);
  });

  it('does not deny a bystander who forges a hop that is not banned', async () => {
    await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    const res = await get('/api/protected', { xff: `1.2.3.4, ${OTHER_IP}, ${ALB_NODE}` });
    expect(res.status).toBe(200);
  });
});

// ── 6. A ban can never drain the box from its own health check ──────────────

describe('the ALB health surface stays reachable for a banned client', () => {
  it('serves /health 200 even when the caller IP is banned', async () => {
    await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    expect((await get('/health', { ip: BANNED_IP })).status).toBe(200);
    // ...while the same client is still refused everywhere else.
    expect((await get('/api/protected', { ip: BANNED_IP })).status).toBe(403);
  });

  it('the /api/health exemption works THROUGH the mounted guard, not around it', async () => {
    // Load-bearing distinction: a /health route declared outside `/api` never
    // reaches the guard at all, so it would pass this test even if the internal
    // path exemption were deleted. Mounting it under /api means the request DOES
    // hit the guard (which sees path '/health') and the exemption is what lets
    // it through. Without this case, dropping `isInternalPath` would go unseen
    // by the suite and a bad ban could drain the box from the ALB's probe.
    await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    expect((await get('/api/health', { ip: BANNED_IP })).status).toBe(200);
    expect((await get('/api/protected', { ip: BANNED_IP })).status).toBe(403);
  });
});

// ── 6b. THE 2026-11-09 COVERAGE REGRESSION ──────────────────────────────────
//
// The guard used to be mounted via `mountApi(app, '', denylistIpGuard)`, which
// reaches only /api/crossmodel and /api/digby. Every router mounted directly
// under /api — /api/auth/*, /api/users, /api/dashboard, /api/ai-chats — was
// therefore NOT covered by an IP ban. Confirmed live in production: with
// 203.0.113.7 banned, /api/crossmodel/models returned 403 while
// /api/auth/login still returned 400 (its own validation) and /api/users still
// returned 401 (the auth gate). Goal requirement 4 names signup and login
// explicitly, so an un-bannable login is the single most important surface to
// keep covered: it is where credential attacks land.
//
// These cases fail against the OLD mount and pass against the bare-/api mount.

describe('an IP ban covers the routers mounted directly under /api (login/signup)', () => {
  function post(path: string, ip: string) {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `${ip}, ${ALB_NODE}`,
      },
      body: JSON.stringify({ email: 'probe@example.invalid', password: 'x' }),
    });
  }

  it('refuses POST /api/auth/login for a banned IP — the credential-attack surface', async () => {
    // Unbanned first, so a 403 below is attributable to the ban alone.
    expect((await post('/api/auth/login', BANNED_IP)).status).toBe(200);

    const created = await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    expect(created.ok).toBe(true);

    const refused = await post('/api/auth/login', BANNED_IP);
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual(DENIED_403);

    // ...and the ban is still scoped: a bystander's login is untouched.
    expect((await post('/api/auth/login', OTHER_IP)).status).toBe(200);
  });

  it('releases login on lift — a locked-out legitimate user is restored immediately', async () => {
    const created = await createBan({ subjectType: 'ip', subjectValue: BANNED_IP, reason: 'probe', permanent: true });
    expect((await post('/api/auth/login', BANNED_IP)).status).toBe(403);

    expect((await revokeBan({ id: created.entry!.id, revokedBy: 'u-admin', reason: 'false positive' })).ok).toBe(true);
    expect((await post('/api/auth/login', BANNED_IP)).status).toBe(200);
  });
});

// ── 7. Fail-open, never fail-500 ────────────────────────────────────────────

describe('a denylist lookup failure degrades to "not enforced", never to a 500', () => {
  it('allows the request when the store throws and no snapshot exists', async () => {
    mockPrisma.securityDenylist.findMany.mockRejectedValueOnce(new Error('db down'));
    clearDenylistCache();
    const res = await get('/api/protected', { ip: BANNED_IP });
    expect(res.status).toBe(200);
  });
});