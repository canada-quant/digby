/**
 * Sign in with Google (Phase 2B / G11) unit & callback integration tests.
 *
 * Covers:
 *  - HMAC-signed short-lived OAuth state signing, timing-safe verification,
 *    expiration, tamper rejection, and single-use nonce consumption (memory + Redis).
 *  - Open-redirect rejection (`safeSigninRedirect`).
 *  - Minimal scope pinning (`openid email profile` ONLY) + registered callback reuse.
 *  - Public `GET /api/auth/google/status` & `GET /api/auth/google/start` (503 vs 302 vs JSON).
 *  - `authService.authenticateWithGoogle`:
 *      * fail-closed unverified email rejection,
 *      * existing active non-child user sign-in (with case-insensitive lookup),
 *      * child / inactive / denylisted existing user rejection,
 *      * new user provisioning (random password hash, personal org, emailVerifiedAt,
 *        reserved domain rejection, denylist rejection, signup-guard quota + refund).
 *  - `google-oauth.controller.handleCallback` Sign-In branch:
 *      * unverified userinfo fail-closed redirect,
 *      * replayed/tampered state redirect,
 *      * cancelled OAuth redirect,
 *      * successful callback setting auth cookies and redirecting safely.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const mockPrisma: any = {
  $executeRaw: jest.fn(async () => 1),
  $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    count: jest.fn(async () => 0),
    create: jest.fn(),
    update: jest.fn(),
  },
  refreshToken: {
    create: jest.fn(),
  },
  googleOAuthToken: {
    findFirst: jest.fn(),
    upsert: jest.fn(),
    update: jest.fn(),
  },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const mockRedis: any = {
  get: jest.fn(),
  setEx: jest.fn(),
  del: jest.fn(),
  incr: jest.fn(),
  decr: jest.fn(),
  pTTL: jest.fn(),
  pExpire: jest.fn(),
};
jest.mock('../../config/redis', () => ({ __esModule: true, default: mockRedis }));

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...a: any[]) => mockAxiosPost(...a),
    get: (...a: any[]) => mockAxiosGet(...a),
  },
}));

const mockIsDenied = jest.fn(async () => ({ denied: false }));
jest.mock('./security-denylist.service', () => ({
  isDenied: (...a: any[]) => (mockIsDenied as any)(...a),
}));

const mockReserveSignupQuota: jest.Mock = jest.fn(async () => ({ allowed: true, key: 'h1', limit: 3, window: 'hour' }));
const mockRefundSignupQuota: jest.Mock = jest.fn(async () => undefined);
jest.mock('./signup-guard', () => ({
  reserveSignupQuota: (...a: any[]) => (mockReserveSignupQuota as any)(...a),
  refundSignupQuota: (...a: any[]) => (mockRefundSignupQuota as any)(...a),
}));

const mockEnsurePersonalOrg = jest.fn(async () => undefined);
jest.mock('../crossmodel/org/org.service', () => ({
  ensurePersonalOrg: (...a: any[]) => (mockEnsurePersonalOrg as any)(...a),
}));

const mockRecordRegAttempt = jest.fn();
const mockRecordRegBlocked = jest.fn();
jest.mock('../../middleware/registration-signal', () => ({
  recordRegistrationAttempt: (...a: any[]) => (mockRecordRegAttempt as any)(...a),
  recordRegistrationBlocked: (...a: any[]) => (mockRecordRegBlocked as any)(...a),
}));

const mockHashPassword = jest.fn(async (p: string) => `bcrypt:${p.slice(0, 8)}`);
jest.mock('../../utils/password', () => ({
  hashPassword: (...a: any[]) => (mockHashPassword as any)(...a),
  comparePassword: jest.fn(),
}));

const mockGenAccess = jest.fn((payload: any) => `acc:${payload.userId}`);
const mockGenRefresh = jest.fn((payload: any) => `ref:${payload.userId}`);
jest.mock('../../utils/jwt', () => ({
  generateAccessToken: (...a: any[]) => (mockGenAccess as any)(...a),
  generateRefreshToken: (...a: any[]) => (mockGenRefresh as any)(...a),
  verifyRefreshToken: jest.fn(),
}));

jest.mock('../crossmodel/visitors/visitor.service', () => ({
  cookieTouch: jest.fn(),
  FIRST_TOUCH_COOKIE: 'dg_ft',
  LAST_TOUCH_COOKIE: 'dg_lt',
  recordAuthVisit: jest.fn(async () => undefined),
}));

jest.mock('../crossmodel/context.service', () => ({
  __esModule: true,
  default: { migrateSessionToChat: jest.fn(async () => undefined) },
}));

jest.mock('../crossmodel/google/crypto', () => ({
  __esModule: true,
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s,
  EncryptionKeyError: class EncryptionKeyError extends Error {},
}));
jest.mock('../crossmodel/google/google-mcp', () => ({ sendGmailEmail: jest.fn() }));
jest.mock('../crossmodel/langgraph/integration-status-cache', () => ({
  invalidateIntegrationStatusCache: jest.fn(async () => undefined),
}));

import {
  GOOGLE_SIGNIN_SCOPES,
  __resetGoogleSigninMemoryNoncesForTest,
  buildGoogleSigninAuthUrl,
  configureGoogleSigninNonceStore,
  createGoogleSigninState,
  createRedisNonceStore,
  getGoogleSigninConfig,
  googleSigninConfigured,
  isGoogleSigninState,
  safeSigninRedirect,
  verifyAndConsumeGoogleSigninState,
} from './google-signin';
import authService from './auth.service';
import authController from './auth.controller';
import googleOAuthController from '../crossmodel/google/google-oauth.controller';

function makeMockRes() {
  const headers: Record<string, any> = {};
  const cookies: Record<string, any> = {};
  const res: any = {
    statusCode: 200,
    headers,
    cookies,
    status: jest.fn(function (this: any, code: number) { this.statusCode = code; return this; }),
    json: jest.fn(function (this: any, body: any) { this.body = body; return this; }),
    redirect: jest.fn(function (this: any, a: any, b?: any) {
      if (typeof a === 'number') { this.statusCode = a; this.redirectUrl = b; }
      else { this.statusCode = 302; this.redirectUrl = a; }
      return this;
    }),
    cookie: jest.fn(function (this: any, name: string, value: string, opts: any) {
      cookies[name] = { value, opts };
      return this;
    }),
    getHeader: jest.fn((k: string) => headers[k.toLowerCase()]),
    setHeader: jest.fn((k: string, v: any) => { headers[k.toLowerCase()] = v; }),
    removeHeader: jest.fn((k: string) => { delete headers[k.toLowerCase()]; }),
  };
  return res;
}

describe('Google Sign-In state signing, verification, and redirect safety', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    configureGoogleSigninNonceStore(null);
    __resetGoogleSigninMemoryNoncesForTest();
    process.env.JWT_SECRET = 'test-jwt-secret-value-at-least-32-chars-long';
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'google-cid';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google-csec';
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_REDIRECT_URI;
    process.env.FRONTEND_URL = 'https://digby.ai';
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('signs and verifies a valid state once, then rejects replay (single-use nonce)', async () => {
    const { state } = await createGoogleSigninState({ redirect: '/account?tab=memory', nowSec: 1_700_000_000 });
    expect(isGoogleSigninState(state)).toBe(true);

    const first = await verifyAndConsumeGoogleSigninState(state, { nowSec: 1_700_000_010 });
    expect(first).not.toBeNull();
    expect(first?.flow).toBe('signin');
    expect(first?.redirect).toBe('/account?tab=memory');

    // Replay MUST fail closed.
    const replay = await verifyAndConsumeGoogleSigninState(state, { nowSec: 1_700_000_011 });
    expect(replay).toBeNull();
  });

  it('rejects tampered payloads, forged signatures, and expired states', async () => {
    const { state } = await createGoogleSigninState({ redirect: '/digby', nowSec: 1_700_000_000, ttlSec: 60 });
    const parts = state.split('.');
    // Tamper signature
    const badSig = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    expect(await verifyAndConsumeGoogleSigninState(badSig, { nowSec: 1_700_000_010 })).toBeNull();

    // Tamper payload
    const forgedPayload = Buffer.from(JSON.stringify({
      flow: 'signin',
      nonce: '0'.repeat(32),
      redirect: '/admin',
      iat: 1_700_000_000,
      exp: 1_700_000_060,
    })).toString('base64url');
    expect(await verifyAndConsumeGoogleSigninState(`gsi.${forgedPayload}.${parts[2]}`, { nowSec: 1_700_000_010 })).toBeNull();

    // Expired state
    expect(await verifyAndConsumeGoogleSigninState(state, { nowSec: 1_700_000_100 })).toBeNull();

    // Non-signin state
    expect(await verifyAndConsumeGoogleSigninState('abcdef123456')).toBeNull();
  });

  it('safeSigninRedirect rejects open redirects and allows only path-absolute single-slash paths', () => {
    expect(safeSigninRedirect('/digby')).toBe('/digby');
    expect(safeSigninRedirect('/account?tab=integrations')).toBe('/account?tab=integrations');
    expect(safeSigninRedirect('https://evil.example/phish')).toBe('/digby');
    expect(safeSigninRedirect('http://evil.example')).toBe('/digby');
    expect(safeSigninRedirect('//evil.example/path')).toBe('/digby');
    expect(safeSigninRedirect('/\\evil.example')).toBe('/digby');
    expect(safeSigninRedirect('javascript:alert(1)')).toBe('/digby');
    expect(safeSigninRedirect('/digby\r\nLocation: https://evil.example')).toBe('/digby');
    expect(safeSigninRedirect('')).toBe('/digby');
    expect(safeSigninRedirect(undefined)).toBe('/digby');
  });

  it('requests ONLY openid email profile scopes and reuses the registered callback URI', () => {
    const cfg = getGoogleSigninConfig();
    expect(cfg.redirectUri).toBe('https://digby.ai/api/crossmodel/google/callback');
    const url = new URL(buildGoogleSigninAuthUrl({
      clientId: cfg.clientId,
      redirectUri: cfg.redirectUri,
      state: 'gsi.abc.def',
    }));
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('scope')).toBe(GOOGLE_SIGNIN_SCOPES);
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('redirect_uri')).toBe('https://digby.ai/api/crossmodel/google/callback');
  });

  it('Redis nonce store uses setEx and atomic del returning 1 vs 0', async () => {
    mockRedis.setEx.mockResolvedValue('OK');
    mockRedis.del.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const store = createRedisNonceStore(mockRedis);

    await store.set('n1', 300);
    expect(mockRedis.setEx).toHaveBeenCalledWith('google_signin_nonce:n1', 300, '1');
    expect(await store.consume('n1')).toBe(true);
    expect(await store.consume('n1')).toBe(false);
  });

  it('recognizes both GOOGLE_OAUTH_CLIENT_* and GOOGLE_CLIENT_* env pairs', () => {
    expect(googleSigninConfigured({ GOOGLE_OAUTH_CLIENT_ID: 'a', GOOGLE_OAUTH_CLIENT_SECRET: 'b' })).toBe(true);
    expect(googleSigninConfigured({ GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' })).toBe(true);
    expect(googleSigninConfigured({ GOOGLE_CLIENT_ID: 'a' })).toBe(false);
    expect(googleSigninConfigured({})).toBe(false);
  });
});

describe('AuthController Google endpoints (/api/auth/google/status & /start)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    configureGoogleSigninNonceStore(null);
    __resetGoogleSigninMemoryNoncesForTest();
    process.env.JWT_SECRET = 'test-jwt-secret-value-at-least-32-chars-long';
    process.env.FRONTEND_URL = 'https://digby.ai';
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('reports { enabled: false } and 503s /start when Google OAuth is unconfigured', async () => {
    const statusRes = makeMockRes();
    await authController.googleStatus({} as any, statusRes, jest.fn());
    expect(statusRes.body).toMatchObject({ success: true, enabled: false, data: { enabled: false } });

    const startRes = makeMockRes();
    await authController.googleStart({ query: {} } as any, startRes, jest.fn());
    expect(startRes.status).toHaveBeenCalledWith(503);
  });

  it('reports { enabled: true }, redirects 302 on /start, and clamps open redirects to /digby', async () => {
    process.env.GOOGLE_CLIENT_ID = 'cid-123';
    process.env.GOOGLE_CLIENT_SECRET = 'csec-456';

    const statusRes = makeMockRes();
    await authController.googleStatus({} as any, statusRes, jest.fn());
    expect(statusRes.body).toMatchObject({ success: true, enabled: true, data: { enabled: true } });

    const startRes = makeMockRes();
    await authController.googleStart(
      { query: { redirect: 'https://evil.example/steal' } } as any,
      startRes,
      jest.fn(),
    );
    expect(startRes.statusCode).toBe(302);
    const parsedUrl = new URL(startRes.redirectUrl);
    expect(parsedUrl.searchParams.get('scope')).toBe('openid email profile');
    const state = parsedUrl.searchParams.get('state')!;
    const verified = await verifyAndConsumeGoogleSigninState(state);
    expect(verified?.redirect).toBe('/digby');
  });

  it('returns { url } JSON when ?format=json is passed', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid-123';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'csec-456';

    const startRes = makeMockRes();
    await authController.googleStart(
      { query: { format: 'json', redirect: '/account' } } as any,
      startRes,
      jest.fn(),
    );
    expect(startRes.body?.success).toBe(true);
    expect(startRes.body?.url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
  });
});

describe('AuthService.authenticateWithGoogle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsDenied.mockResolvedValue({ denied: false });
    mockReserveSignupQuota.mockResolvedValue({ allowed: true, key: 'h1', limit: 3, window: 'hour' });
  });

  it('fails closed when emailVerified is not strictly true', async () => {
    await expect(authService.authenticateWithGoogle({
      email: 'alice@example.com',
      emailVerified: false,
    })).rejects.toMatchObject({ statusCode: 403 });
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
  });

  it('links and signs in an existing active non-child user by normalized email', async () => {
    const existing = {
      id: 'u-existing',
      email: 'alice@example.com',
      firstName: 'Alice',
      lastName: 'Smith',
      role: 'USER',
      isActive: true,
      deletedAt: null,
      isChild: false,
      parentId: null,
      childAge: null,
      emailVerifiedAt: null,
    };
    mockPrisma.user.findUnique.mockResolvedValue(existing);
    mockPrisma.user.update.mockResolvedValue({ ...existing, emailVerifiedAt: new Date() });
    mockPrisma.refreshToken.create.mockResolvedValue({});

    const res = await authService.authenticateWithGoogle({
      email: '  Alice@Example.COM ',
      emailVerified: true,
      firstName: 'Alice',
    });

    expect(res.created).toBe(false);
    expect(res.user.id).toBe('u-existing');
    expect(res.accessToken).toBe('acc:u-existing');
    expect(res.refreshToken).toBe('ref:u-existing');
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'u-existing' },
      data: expect.objectContaining({ emailVerifiedAt: expect.any(Date) }),
    }));
  });

  it('refuses child accounts and deactivated accounts', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-kid',
      email: 'kid@example.com',
      isActive: true,
      deletedAt: null,
      isChild: true,
    });
    await expect(authService.authenticateWithGoogle({
      email: 'kid@example.com',
      emailVerified: true,
    })).rejects.toMatchObject({ statusCode: 403 });

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-dead',
      email: 'dead@example.com',
      isActive: false,
      deletedAt: null,
      isChild: false,
    });
    await expect(authService.authenticateWithGoogle({
      email: 'dead@example.com',
      emailVerified: true,
    })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('provisions a new verified user with random password hash, personal org, and google account', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({
      id: 'u-new',
      email: 'bob@example.com',
      firstName: 'Bob',
      lastName: 'Lee',
      role: 'USER',
      emailVerifiedAt: new Date(),
      isChild: false,
      parentId: null,
      childAge: null,
      createdAt: new Date(),
    });
    mockPrisma.refreshToken.create.mockResolvedValue({});

    const fakeReq: any = { ip: '203.0.113.10', headers: {} };
    const res = await authService.authenticateWithGoogle({
      email: 'Bob@Example.com',
      emailVerified: true,
      firstName: 'Bob',
      lastName: 'Lee',
      avatar: 'https://lh3.googleusercontent.com/avatar',
    }, fakeReq);

    expect(res.created).toBe(true);
    expect(res.user.email).toBe('bob@example.com');
    expect(mockHashPassword).toHaveBeenCalledTimes(1);
    expect(mockReserveSignupQuota).toHaveBeenCalledWith(fakeReq);
    expect(mockPrisma.user.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        email: 'bob@example.com',
        emailVerifiedAt: expect.any(Date),
        accounts: { create: { type: 'google', provider: 'google' } },
      }),
    }));
    expect(mockEnsurePersonalOrg).toHaveBeenCalledWith('u-new', 'bob@example.com', 'Bob');
    expect(mockRecordRegAttempt).toHaveBeenCalledWith(fakeReq, 'bob@example.com', 'created');
  });

  it('enforces security denylist, reserved domains, and signup-guard IP quota on new user creation', async () => {
    const fakeReq: any = { ip: '203.0.113.10', headers: {} };

    // Security denylist
    mockIsDenied.mockResolvedValueOnce({ denied: true });
    await expect(authService.authenticateWithGoogle({
      email: 'banned@example.com',
      emailVerified: true,
    }, fakeReq)).rejects.toMatchObject({ statusCode: 403 });

    // Reserved domain (@digby.ai)
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    await expect(authService.authenticateWithGoogle({
      email: 'spoof@digby.ai',
      emailVerified: true,
    }, fakeReq)).rejects.toMatchObject({ statusCode: 403 });

    // Signup IP quota exhausted
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    mockReserveSignupQuota.mockResolvedValueOnce({ allowed: false, reason: 'quota_exhausted', key: 'h1', limit: 3, window: 'hour' });
    await expect(authService.authenticateWithGoogle({
      email: 'farmed@example.com',
      emailVerified: true,
    }, fakeReq)).rejects.toMatchObject({ statusCode: 429 });
  });

  it('M2 regression: Google sign-in does NOT re-promote a demoted SELFHOST_ADMIN_EMAIL account while another usable ADMIN exists', async () => {
    const prevInst = process.env.DIGBY_INSTANCE;
    const prevAdmin = process.env.SELFHOST_ADMIN_EMAIL;
    process.env.DIGBY_INSTANCE = 'selfhost';
    process.env.SELFHOST_ADMIN_EMAIL = 'demoted@example.com';
    try {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: 'u-demoted',
        email: 'demoted@example.com',
        firstName: 'Demoted',
        lastName: 'Admin',
        role: 'USER',
        isActive: true,
        deletedAt: null,
        isChild: false,
        parentId: null,
        childAge: null,
        emailVerifiedAt: new Date(),
      });
      // Another usable admin ALREADY exists → count = 1
      mockPrisma.user.count.mockResolvedValueOnce(1);
      mockPrisma.refreshToken.create.mockResolvedValueOnce({});

      const out = await authService.authenticateWithGoogle({
        email: 'demoted@example.com',
        emailVerified: true,
      });
      expect(out.user.role).toBe('USER');
      expect(mockPrisma.$executeRaw).toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    } finally {
      if (prevInst === undefined) delete process.env.DIGBY_INSTANCE; else process.env.DIGBY_INSTANCE = prevInst;
      if (prevAdmin === undefined) delete process.env.SELFHOST_ADMIN_EMAIL; else process.env.SELFHOST_ADMIN_EMAIL = prevAdmin;
    }
  });

  it('M1 regression: password register() enforces denylist, reserved domains, IP quota + refund, and emits telemetry', async () => {
    const fakeReq: any = { ip: '203.0.113.11', headers: {}, method: 'POST', originalUrl: '/api/auth/register', url: '/api/auth/register' };

    // Denylisted email
    mockIsDenied.mockResolvedValueOnce({ denied: true });
    await expect(authService.register({ email: 'banned@example.com', password: 'Password123!' } as any, fakeReq))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(mockRecordRegBlocked).toHaveBeenCalledWith(fakeReq, 'denylist_email', 'banned@example.com');

    // Reserved domain
    mockIsDenied.mockResolvedValueOnce({ denied: false });
    await expect(authService.register({ email: 'spoof@digby.ai', password: 'Password123!' } as any, fakeReq))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(mockRecordRegBlocked).toHaveBeenCalledWith(fakeReq, 'reserved_address', 'spoof@digby.ai');

    // IP frequency quota exhausted
    mockIsDenied.mockResolvedValueOnce({ denied: false });
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    mockReserveSignupQuota.mockResolvedValueOnce({ allowed: false, reason: 'quota_exhausted', key: 'h1', limit: 3, window: 'hour' });
    await expect(authService.register({ email: 'farmed@example.com', password: 'Password123!' } as any, fakeReq))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(mockRecordRegBlocked).toHaveBeenCalledWith(fakeReq, 'ip_frequency', 'farmed@example.com', 'quota_exhausted');

    // DB create failure refunds quota
    mockIsDenied.mockResolvedValueOnce({ denied: false });
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    mockReserveSignupQuota.mockResolvedValueOnce({ allowed: true, key: 'h1', limit: 3, window: 'hour' });
    mockPrisma.user.create.mockRejectedValueOnce(new Error('db write fail'));
    await expect(authService.register({ email: 'refund@example.com', password: 'Password123!' } as any, fakeReq))
      .rejects.toThrow('db write fail');
    expect(mockRefundSignupQuota).toHaveBeenCalledWith(fakeReq);
  });
});

describe('GoogleOAuthController.handleCallback — Sign in with Google branch', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    configureGoogleSigninNonceStore(null);
    __resetGoogleSigninMemoryNoncesForTest();
    process.env.JWT_SECRET = 'test-jwt-secret-value-at-least-32-chars-long';
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'google-cid';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google-csec';
    process.env.FRONTEND_URL = 'https://digby.ai';
    mockIsDenied.mockResolvedValue({ denied: false });
    mockReserveSignupQuota.mockResolvedValue({ allowed: true, key: 'h1', limit: 3, window: 'hour' });
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('fails closed and redirects to /login?googleError=email_unverified when Google userinfo is unverified', async () => {
    const { state } = await createGoogleSigninState({ redirect: '/digby' });
    mockAxiosPost.mockResolvedValue({ data: { access_token: 'g-access' } });
    mockAxiosGet.mockResolvedValue({ data: { email: 'unverified@example.com', email_verified: false } });

    const res = makeMockRes();
    await googleOAuthController.handleCallback(
      { query: { code: 'c1', state }, cookies: {}, headers: {} } as any,
      res,
      jest.fn(),
    );

    expect(res.redirect).toHaveBeenCalledWith('https://digby.ai/login?googleError=email_unverified');
    expect(res.cookie).not.toHaveBeenCalled();
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
  });

  it('issues auth session cookies and redirects safely on verified Google callback, then rejects replay', async () => {
    const { state } = await createGoogleSigninState({ redirect: '/account?tab=integrations' });
    mockAxiosPost.mockResolvedValue({ data: { access_token: 'g-access' } });
    mockAxiosGet.mockResolvedValue({
      data: {
        email: 'jane@example.com',
        email_verified: true,
        given_name: 'Jane',
        family_name: 'Doe',
      },
    });
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'u-jane',
      email: 'jane@example.com',
      firstName: 'Jane',
      lastName: 'Doe',
      role: 'USER',
      isActive: true,
      deletedAt: null,
      isChild: false,
      parentId: null,
      childAge: null,
      emailVerifiedAt: new Date(),
    });
    mockPrisma.refreshToken.create.mockResolvedValue({});

    const res = makeMockRes();
    await googleOAuthController.handleCallback(
      { query: { code: 'c2', state }, cookies: {}, headers: {} } as any,
      res,
      jest.fn(),
    );

    expect(res.cookies.refreshToken?.value).toBe('ref:u-jane');
    expect(res.cookies.cm_access?.value).toBe('acc:u-jane');
    expect(res.redirect).toHaveBeenCalledWith('https://digby.ai/account?tab=integrations');

    // Replaying the exact same signed state MUST fail closed.
    const replayRes = makeMockRes();
    await googleOAuthController.handleCallback(
      { query: { code: 'c2', state }, cookies: {}, headers: {} } as any,
      replayRes,
      jest.fn(),
    );
    expect(replayRes.redirect).toHaveBeenCalledWith('https://digby.ai/login?googleError=invalid_state');
  });

  it('redirects cleanly to /login?googleError=cancelled when the user declines Google consent', async () => {
    const { state } = await createGoogleSigninState({ redirect: '/digby' });
    const res = makeMockRes();
    await googleOAuthController.handleCallback(
      { query: { error: 'access_denied', state }, cookies: {}, headers: {} } as any,
      res,
      jest.fn(),
    );
    expect(res.redirect).toHaveBeenCalledWith('https://digby.ai/login?googleError=cancelled');
  });
});
