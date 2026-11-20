/**
 * Directory sign-in → Digby session (ldap-login.service.ts + the /api/auth/ldap
 * routes). The directory itself is stubbed here (ldap-client.test.ts drives the
 * real client against a fake TLS server); this suite pins what Digby does with
 * its answer:
 *
 *   - JIT provisioning (role, verified email, the link row, personal org, audit)
 *   - an existing link wins over the email, and an email match is linked only
 *     with LDAP_LINK_EXISTING_ACCOUNTS=true
 *   - Digby Kids accounts are never created, linked or signed into this way
 *   - the SAME per-account lockout as the password login; an unreachable
 *     directory does not count against the user
 *   - LDAP_ADMIN_GROUP_DN grants and revokes ADMIN, never demoting the last admin
 *   - audit rows land in the user's default org ledger
 *   - HTTP: off ⇒ 404 and `enabled: false`; on ⇒ both session cookies and the
 *     login body; the route is public and rate-limited like /login
 */

import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('../../../config/database', () => {
  const db: any = {
    user: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
    account: { findFirst: jest.fn(), create: jest.fn() },
    membership: { findFirst: jest.fn() },
    refreshToken: { create: jest.fn() },
    auditSink: { findUnique: jest.fn() },
    auditEvent: { create: jest.fn() },
    auditDelivery: { create: jest.fn() },
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  };
  db.$transaction = jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(db) : Promise.all(arg)));
  return { __esModule: true, default: db };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../utils/jwt', () => ({
  __esModule: true,
  verifyAccessToken: jest.fn(),
  generateAccessToken: jest.fn(() => 'access-token'),
  generateRefreshToken: jest.fn(() => 'refresh-token'),
  verifyRefreshToken: jest.fn(),
}));
// error-handler pulls config/env → process.exit without env vars (CI is env-less).
jest.mock('../../../config/env', () => ({ __esModule: true, env: {} }));
jest.mock('../../crossmodel/org/org.service', () => ({
  __esModule: true,
  ensurePersonalOrg: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../crossmodel/context.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../crossmodel/visitors/visitor.service', () => ({
  __esModule: true,
  recordAuthVisit: jest.fn().mockResolvedValue(undefined),
  cookieTouch: jest.fn(),
  FIRST_TOUCH_COOKIE: 'dg_ft',
  LAST_TOUCH_COOKIE: 'dg_lt',
}));
jest.mock('./ldap-auth', () => {
  const actual = jest.requireActual('./ldap-auth');
  return { ...actual, authenticateDirectoryUser: jest.fn() };
});

const mockGet = jest.fn();
const mockTtl = jest.fn();
const mockSet = jest.fn();
const mockDel = jest.fn();
const mockExec = jest.fn();
const mockMulti = { incr: jest.fn(), expire: jest.fn(), exec: mockExec };
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    get: (...a: unknown[]) => mockGet(...a),
    ttl: (...a: unknown[]) => mockTtl(...a),
    set: (...a: unknown[]) => mockSet(...a),
    del: (...a: unknown[]) => mockDel(...a),
    multi: () => mockMulti,
  },
}));

import prisma from '../../../config/database';
import { ensurePersonalOrg } from '../../crossmodel/org/org.service';
import { errorHandler } from '../../../middleware/error-handler';
import authRoutes from '../auth.routes';
import { DirectoryAuthError, authenticateDirectoryUser, type DirectoryUser } from './ldap-auth';
import { ldapLogin, ldapProviderKey, ldapStatus } from './ldap-login.service';

const db = prisma as any;
const mockedAuth = authenticateDirectoryUser as jest.Mock;

const ENV: NodeJS.ProcessEnv = {
  LDAP_URL: 'ldaps://dc1.example.com',
  LDAP_SEARCH_BASE: 'ou=people,dc=example,dc=com',
  LDAP_BIND_DN: 'cn=svc,dc=example,dc=com',
  LDAP_BIND_PASSWORD: 'fixture-svc-pw',
};
const ADMIN_GROUP = { LDAP_ADMIN_GROUP_DN: 'cn=digby-admins,ou=groups,dc=example,dc=com' };

const DIR_ALICE: DirectoryUser = {
  dn: 'uid=alice,ou=people,dc=example,dc=com',
  subject: 'uuid:5b2f0a8e-1c3d-4e5f-8a9b-0c1d2e3f4a5b',
  email: 'alice@example.com',
  displayName: 'Alice Liddell',
  firstName: 'Alice',
  lastName: 'Liddell',
  isAdmin: false,
  isAllowed: true,
};

function userRow(over: Record<string, unknown> = {}) {
  return {
    id: 'u-alice',
    email: 'alice@example.com',
    firstName: 'Alice',
    lastName: 'Liddell',
    role: 'USER',
    isActive: true,
    deletedAt: null,
    isChild: false,
    parentId: null,
    childAge: null,
    ...over,
  };
}

const auditActions = () => db.auditEvent.create.mock.calls.map((c: any[]) => c[0].data.action);

beforeEach(() => {
  jest.clearAllMocks();
  mockMulti.incr.mockReturnValue(mockMulti);
  mockMulti.expire.mockReturnValue(mockMulti);
  mockExec.mockResolvedValue([1, 1]);
  mockGet.mockResolvedValue(null);
  mockTtl.mockResolvedValue(-2);
  mockSet.mockResolvedValue('OK');
  mockDel.mockResolvedValue(1);
  db.account.findFirst.mockResolvedValue(null);
  db.account.create.mockResolvedValue({});
  db.user.findUnique.mockResolvedValue(null);
  db.user.findFirst.mockResolvedValue(null);
  db.user.create.mockImplementation(async ({ data }: any) => userRow({ id: 'u-new', email: data.email, role: data.role }));
  db.user.update.mockImplementation(async ({ data }: any) => userRow({ role: data.role }));
  db.user.count.mockResolvedValue(1);
  db.membership.findFirst.mockResolvedValue({ organizationId: 'org-1' });
  db.refreshToken.create.mockResolvedValue({});
  db.auditSink.findUnique.mockResolvedValue(null);
  db.auditEvent.create.mockResolvedValue({});
  db.$queryRaw.mockResolvedValue([]);
  db.$executeRaw.mockResolvedValue(1);
  mockedAuth.mockResolvedValue(DIR_ALICE);
});

describe('ldapLogin — the Digby account behind a directory sign-in', () => {
  it('is off without LDAP_URL (404), and a plain ldap:// URL is a 503 misconfiguration', async () => {
    expect(ldapStatus({})).toEqual({ enabled: false });
    expect(ldapStatus(ENV)).toEqual({ enabled: true });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: {} })).rejects.toMatchObject({ statusCode: 404 });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_URL: 'ldap://dc1' } }))
      .rejects.toMatchObject({ statusCode: 503 });
    expect(mockedAuth).not.toHaveBeenCalled();
  });

  it('refuses an empty password before the lockout, the directory or the database', async () => {
    await expect(ldapLogin({ username: 'alice', password: '' }, { env: ENV })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockedAuth).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it('JIT-provisions a first-time directory user: USER role, verified email, the link row, personal org, audit', async () => {
    const res = await ldapLogin({ username: 'alice', password: 'pw', ipAddress: '10.0.0.9' }, { env: ENV });

    expect(db.user.create).toHaveBeenCalledTimes(1);
    const data = db.user.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      email: 'alice@example.com',
      firstName: 'Alice',
      lastName: 'Liddell',
      role: 'USER',
      accounts: { create: { type: 'ldap', provider: ldapProviderKey(DIR_ALICE.subject) } },
    });
    expect(data.emailVerifiedAt).toBeInstanceOf(Date);
    expect(data.password).toMatch(/^!ldap![0-9a-f]{64}$/); // no usable local password
    expect(ldapProviderKey(DIR_ALICE.subject)).toMatch(/^ldap:[0-9a-f]{64}$/); // the DN is not stored
    expect(ensurePersonalOrg).toHaveBeenCalledWith('u-new', 'alice@example.com', 'Alice');

    expect(res).toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      user: { id: 'u-new', email: 'alice@example.com', role: 'USER', isChild: false },
      ldap: { created: true, linked: false, roleChanged: null },
    });
    expect(db.refreshToken.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u-new', token: 'refresh-token' }) });
    expect(auditActions()).toEqual(['ldap.jit.provisioned', 'ldap.login.succeeded']);
    expect(db.auditEvent.create.mock.calls[0][0].data).toMatchObject({ organizationId: 'org-1', severity: 'critical', ipAddress: '10.0.0.9' });
    // The account was created under the per-subject advisory lock.
    expect(db.$executeRaw).toHaveBeenCalled();
  });

  it('JIT gives ADMIN to a member of LDAP_ADMIN_GROUP_DN', async () => {
    mockedAuth.mockResolvedValue({ ...DIR_ALICE, isAdmin: true });
    await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, ...ADMIN_GROUP } });
    expect(db.user.create.mock.calls[0][0].data.role).toBe('ADMIN');
  });

  it('JIT honours LDAP_JIT_PROVISION=false and LDAP_ALLOWED_EMAIL_DOMAINS', async () => {
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_JIT_PROVISION: 'false' } }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_ALLOWED_EMAIL_DOMAINS: 'corp.example' } }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(db.user.create).not.toHaveBeenCalled();
    await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_ALLOWED_EMAIL_DOMAINS: 'corp.example,example.com' } });
    expect(db.user.create).toHaveBeenCalledTimes(1);
  });

  it('a directory entry with no email cannot be provisioned', async () => {
    mockedAuth.mockResolvedValue({ ...DIR_ALICE, email: null });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 403 });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('an existing LINK signs into its account, whatever the directory email now says', async () => {
    db.account.findFirst.mockResolvedValue({ userId: 'u-linked' });
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-linked', email: 'old-address@example.com' }));
    mockedAuth.mockResolvedValue({ ...DIR_ALICE, email: 'new-address@example.com' });

    const res = await ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV });
    expect(res.user.id).toBe('u-linked');
    expect(res.ldap).toEqual({ created: false, linked: false, roleChanged: null });
    expect(db.account.findFirst.mock.calls[0][0].where).toEqual({ type: 'ldap', provider: ldapProviderKey(DIR_ALICE.subject) });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    expect(auditActions()).toEqual(['ldap.login.succeeded']);
  });

  it('an existing account with the same email is NOT adopted by default (409)', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-local', role: 'ADMIN' }));
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 409 });
    expect(db.account.create).not.toHaveBeenCalled();
    expect(db.refreshToken.create).not.toHaveBeenCalled();
  });

  it('with LDAP_LINK_EXISTING_ACCOUNTS=true the existing account is linked, audited and signed in', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-local' }));
    const res = await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_LINK_EXISTING_ACCOUNTS: 'true' } });
    expect(db.account.create).toHaveBeenCalledWith({ data: { userId: 'u-local', type: 'ldap', provider: ldapProviderKey(DIR_ALICE.subject) } });
    expect(res.user.id).toBe('u-local');
    expect(res.ldap.linked).toBe(true);
    expect(auditActions()).toEqual(['ldap.account.linked', 'ldap.login.succeeded']);
  });

  it('linking refuses an account already linked to ANOTHER directory entry', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-local' }));
    db.account.findFirst
      .mockResolvedValueOnce(null) // no link for this subject (path A)
      .mockResolvedValueOnce(null) // still none, under the lock
      .mockResolvedValueOnce({ id: 'acc-other' }); // the user has a different ldap link
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_LINK_EXISTING_ACCOUNTS: 'true' } }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(db.account.create).not.toHaveBeenCalled();
  });

  it('kid rules: a Digby Kids account is never linked or signed into from the directory', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-kid', isChild: true, parentId: 'u-parent' }));
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, LDAP_LINK_EXISTING_ACCOUNTS: 'true' } }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(db.account.create).not.toHaveBeenCalled();

    // Even an (impossible in practice) linked kid account is refused.
    db.account.findFirst.mockResolvedValue({ userId: 'u-kid' });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 403 });
    expect(db.refreshToken.create).not.toHaveBeenCalled();
  });

  it('a deactivated linked account stays out with the password login\'s answer (401)', async () => {
    db.account.findFirst.mockResolvedValue({ userId: 'u-off' });
    db.user.findUnique.mockResolvedValue(userRow({ id: 'u-off', isActive: false }));
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 401 });
    expect(db.refreshToken.create).not.toHaveBeenCalled();
  });

  it('LDAP_ALLOWED_GROUP_DN: an authenticated user outside the group is refused (403)', async () => {
    mockedAuth.mockResolvedValue({ ...DIR_ALICE, isAllowed: false });
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 403 });
    expect(db.user.create).not.toHaveBeenCalled();
  });
});

describe('ldapLogin — lockout and failure answers', () => {
  it('wrong password, unknown user and ambiguous user are the same 401, and each counts toward the lockout', async () => {
    for (const kind of ['invalid_credentials', 'not_found', 'multiple'] as const) {
      mockedAuth.mockRejectedValueOnce(new DirectoryAuthError(kind, 'x'));
      await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV }))
        .rejects.toMatchObject({ statusCode: 401, message: 'Invalid credentials' });
    }
    expect(mockMulti.incr).toHaveBeenCalledTimes(3);
    expect(mockMulti.expire).toHaveBeenCalledWith(expect.stringMatching(/^login:fail:/), 15 * 60, 'NX');
  });

  it('at the threshold the directory is not even asked (the password login\'s rule)', async () => {
    mockGet.mockResolvedValue('10');
    await expect(ldapLogin({ username: 'alice', password: 'right' }, { env: ENV })).rejects.toMatchObject({ statusCode: 429 });
    expect(mockedAuth).not.toHaveBeenCalled();
  });

  it('the lockout key is per directory username, case-insensitively, and distinct from the email login\'s', async () => {
    mockedAuth.mockRejectedValue(new DirectoryAuthError('invalid_credentials', 'x'));
    await expect(ldapLogin({ username: 'Alice', password: 'pw' }, { env: ENV })).rejects.toBeTruthy();
    await expect(ldapLogin({ username: 'alice ', password: 'pw' }, { env: ENV })).rejects.toBeTruthy();
    const keys = mockMulti.incr.mock.calls.map((c) => c[0]);
    expect(new Set(keys).size).toBe(1);
    const { lockoutKeys } = jest.requireActual('../login-lockout');
    expect(keys[0]).not.toBe(lockoutKeys('alice@example.com').failKey);
  });

  it('an unreachable or misconfigured directory is a 503 and does NOT count against the user', async () => {
    mockedAuth.mockRejectedValueOnce(new DirectoryAuthError('unavailable', 'timeout'));
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 503 });
    mockedAuth.mockRejectedValueOnce(new DirectoryAuthError('misconfigured', 'bad bind dn'));
    await expect(ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV })).rejects.toMatchObject({ statusCode: 503 });
    expect(mockMulti.incr).not.toHaveBeenCalled();
  });

  it('a successful sign-in clears the window', async () => {
    mockGet.mockResolvedValue('3');
    await ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV });
    expect(mockDel).toHaveBeenCalledWith([expect.stringMatching(/^login:fail:/), expect.stringMatching(/^login:cool:/)]);
  });
});

describe('ldapLogin — LDAP_ADMIN_GROUP_DN drives the ADMIN role', () => {
  beforeEach(() => {
    db.account.findFirst.mockResolvedValue({ userId: 'u-alice' });
  });

  it('grants ADMIN to a member and audits it', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ role: 'USER' }));
    mockedAuth.mockResolvedValue({ ...DIR_ALICE, isAdmin: true });
    const res = await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, ...ADMIN_GROUP } });
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u-alice' }, data: { role: 'ADMIN' } }));
    expect(res.user.role).toBe('ADMIN');
    expect(res.ldap.roleChanged).toBe('granted');
    expect(auditActions()).toEqual(['ldap.admin.granted', 'ldap.login.succeeded']);
  });

  it('revokes ADMIN from a non-member while another usable admin remains', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ role: 'ADMIN' }));
    db.user.count.mockResolvedValue(1);
    const res = await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, ...ADMIN_GROUP } });
    expect(db.user.count).toHaveBeenCalledWith({ where: { role: 'ADMIN', isActive: true, deletedAt: null, NOT: { id: 'u-alice' } } });
    expect(res.user.role).toBe('USER');
    expect(res.ldap.roleChanged).toBe('revoked');
  });

  it('never demotes the last usable admin', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ role: 'ADMIN' }));
    db.user.count.mockResolvedValue(0);
    const res = await ldapLogin({ username: 'alice', password: 'pw' }, { env: { ...ENV, ...ADMIN_GROUP } });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(res.user.role).toBe('ADMIN');
  });

  it('without LDAP_ADMIN_GROUP_DN roles are never touched', async () => {
    db.user.findUnique.mockResolvedValue(userRow({ role: 'ADMIN' }));
    await ldapLogin({ username: 'alice', password: 'pw' }, { env: ENV });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.count).not.toHaveBeenCalled();
  });
});

// ── HTTP ──────────────────────────────────────────────────────────────────────

describe('/api/auth/ldap (HTTP)', () => {
  const saved: Record<string, string | undefined> = {};

  async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
    const app: Express = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use(errorHandler);
    const server = await new Promise<import('http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const { port } = server.address() as { port: number };
      await fn(`http://127.0.0.1:${port}/api/auth`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  function setEnv(vars: NodeJS.ProcessEnv) {
    for (const [k, v] of Object.entries(vars)) {
      if (!(k in saved)) saved[k] = process.env[k];
      process.env[k] = v;
    }
  }
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete saved[k];
    }
  });

  it('is public and says enabled:false (and 404s the login) when LDAP_URL is unset', async () => {
    setEnv({ LDAP_URL: '' });
    await withServer(async (base) => {
      const status = await fetch(`${base}/ldap/status`);
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual({ success: true, data: { enabled: false } });
      const login = await fetch(`${base}/ldap/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'pw' }),
      });
      expect(login.status).toBe(404);
    });
  });

  it('signs in with the same cookies and body as /login', async () => {
    setEnv(ENV);
    await withServer(async (base) => {
      expect(await (await fetch(`${base}/ldap/status`)).json()).toEqual({ success: true, data: { enabled: true } });
      const res = await fetch(`${base}/ldap/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'pw' }),
      });
      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie();
      expect(cookies.some((c) => /^refreshToken=refresh-token;.*HttpOnly/i.test(c) && /SameSite=Strict/i.test(c))).toBe(true);
      expect(cookies.some((c) => /^cm_access=access-token;.*HttpOnly/i.test(c))).toBe(true);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, data: { accessToken: 'access-token', user: { email: 'alice@example.com' } } });
      // The refresh token travels only in its httpOnly cookie, as with /login.
      expect(JSON.stringify(body)).not.toContain('refresh-token');
    });
  });

  it('a wrong password is a plain 401 with no detail about why', async () => {
    setEnv(ENV);
    mockedAuth.mockRejectedValue(new DirectoryAuthError('not_found', 'no entry for (uid=alice)'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/ldap/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'pw' }),
      });
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).toContain('Invalid credentials');
      expect(text).not.toContain('uid=alice');
    });
  });

  it('route posture: mounted on /api/auth before the guard, and rate-limited with /login in app.ts', () => {
    const appTs = readFileSync(join(__dirname, '..', '..', '..', 'app.ts'), 'utf8');
    expect(appTs).toContain("app.use('/api/auth/ldap/login', authRateLimit);");
    const routes = readFileSync(join(__dirname, '..', 'auth.routes.ts'), 'utf8');
    expect(routes).toMatch(/router\.post\('\/ldap\/login', authController\.ldapLogin\);/);
    expect(routes).toMatch(/router\.get\('\/ldap\/status', authController\.ldapStatus\);/);
    // Public by design (it IS the sign-in), so no inline `authenticate`.
    expect(routes).not.toMatch(/\/ldap\/(login|status)',\s*authenticate/);
  });
});
