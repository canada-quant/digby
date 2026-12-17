/**
 * Forgot-password / password-reset recovery tests.
 *
 * Covers:
 *  1. SERVICE (`requestPasswordReset`, `resetPasswordWithToken`):
 *     - Raw token never stored (only sha256); 1 h TTL; supersedes prior live tokens;
 *       link built from instancePublicUrl().
 *     - No account-enumeration oracle: unknown, inactive, soft-deleted, child, and
 *       denylisted emails all return the exact same message without sending mail.
 *     - Pre-lookup 503 when SMTP or public URL is unconfigured (zero enumeration).
 *     - Per-email Redis cooldown prevents email bombing; fails open on Redis error.
 *     - Reset atomically claims the token (single-use; concurrent replay fails),
 *       updates hash, revokes ALL refresh tokens, sets Redis access-token cutoff (+1 s),
 *       clears login cooldown failures, records telemetry, logs zero secrets.
 *  2. HTTP (`POST /api/auth/forgot-password`, `POST /api/auth/reset-password`):
 *     - Zod validation (bad email / weak password / spaces / missing token → 400).
 *     - Success clears cookies and invalidates prior access tokens on `/api/auth/me`.
 *     - Rate-limit mount pin in `app.ts` (`authRateLimit`).
 *
 * Hermetic: prisma + redis + logger + password + jwt + mailer + instance-setup +
 * denylist + loop-metrics mocked; app.listen(0) + fetch.
 */

import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    passwordResetToken: {
      create: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    refreshToken: {
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(),
  },
}));
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(),
    del: jest.fn(),
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../utils/password', () => ({
  __esModule: true,
  hashPassword: jest.fn(),
  comparePassword: jest.fn(),
}));
jest.mock('../../utils/jwt', () => ({
  __esModule: true,
  verifyAccessToken: jest.fn(),
  generateAccessToken: jest.fn(),
  generateRefreshToken: jest.fn(),
  verifyRefreshToken: jest.fn(),
}));
jest.mock('../crossmodel/context.service', () => ({
  __esModule: true,
  default: {},
}));
jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { AUTH_PASSWORD_CHANGED: 'auth_password_changed' },
}));
jest.mock('../../config/env', () => ({
  __esModule: true,
  env: {},
}));

const mockIsDenied = jest.fn();
jest.mock('./security-denylist.service', () => ({
  __esModule: true,
  isDenied: (...a: any[]) => mockIsDenied(...a),
}));

const mockSendEmail = jest.fn();
let mockEmailConfigured = true;
jest.mock('../crossmodel/email/digby-email.service', () => ({
  __esModule: true,
  isConfigured: () => mockEmailConfigured,
  sendDigbyEmail: (...a: any[]) => mockSendEmail(...a),
}));

let mockPublicUrl: string | null = 'https://digby.example';
jest.mock('../crossmodel/platform/instance-setup', () => ({
  __esModule: true,
  instancePublicUrl: () => mockPublicUrl,
  selfhostAdminEmailFor: () => false,
}));

import authRoutes from './auth.routes';
import prisma from '../../config/database';
import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { hashPassword } from '../../utils/password';
import { verifyAccessToken } from '../../utils/jwt';
import { errorHandler } from '../../middleware/error-handler';
import {
  configurePasswordChangeCutoffStore,
  cutoffKey,
  CUTOFF_TTL_SECONDS,
  __resetPasswordChangeCutoffForTest,
} from './password-change-cutoff';
import { loginCooldownKeys } from './login-cooldown';
import { recordLoopMetric } from '../crossmodel/platform/loop-metrics.service';
import {
  requestPasswordReset,
  resetPasswordWithToken,
  passwordResetLinkFor,
  passwordResetCooldownKey,
  PASSWORD_RESET_TTL_MS,
  PASSWORD_RESET_COOLDOWN_SEC,
  PASSWORD_RESET_GENERIC_MESSAGE,
} from './password-reset.service';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock };
  passwordResetToken: { create: jest.Mock; findUnique: jest.Mock; updateMany: jest.Mock };
  refreshToken: { deleteMany: jest.Mock };
  $transaction: jest.Mock;
};
const mockedRedis = redisClient as unknown as { set: jest.Mock; del: jest.Mock };
const mockedHash = hashPassword as jest.Mock;
const mockedVerify = verifyAccessToken as jest.Mock;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const ADULT = {
  id: 'u1',
  email: 'alice@example.com',
  isActive: true,
  deletedAt: null,
  isChild: false,
};
const NEXT_PW = 'new-strong-password-1';
const NEW_HASH = '$2a$10$resethashresethashresethashresethashresethashresethash';

function fakeCutoffStore() {
  const data = new Map<string, string>();
  return {
    data,
    isReady: true,
    get: jest.fn(async (k: string) => data.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, _opts: { EX: number }) => { data.set(k, v); return 'OK'; }),
  };
}

function allLoggedText(): string {
  const l = logger as unknown as Record<'error' | 'warn' | 'info' | 'debug', jest.Mock>;
  return JSON.stringify([l.error.mock.calls, l.warn.mock.calls, l.info.mock.calls, l.debug.mock.calls]);
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetPasswordChangeCutoffForTest();
  mockEmailConfigured = true;
  mockPublicUrl = 'https://digby.example';
  mockIsDenied.mockResolvedValue({ denied: false });
  mockedRedis.set.mockResolvedValue('OK');
  mockedRedis.del.mockResolvedValue(2);
  mockSendEmail.mockResolvedValue({ ok: true, messageId: 'm1', from: 'digby@digby.ai' });
  db.user.findUnique.mockResolvedValue({ ...ADULT });
  db.user.findFirst.mockResolvedValue(null);
  db.user.update.mockResolvedValue({});
  db.passwordResetToken.create.mockResolvedValue({});
  db.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });
  db.refreshToken.deleteMany.mockResolvedValue({ count: 2 });
  mockedHash.mockResolvedValue(NEW_HASH);
  db.$transaction.mockImplementation(async (fn: any) => fn(db));
});

// ── requestPasswordReset ──────────────────────────────────────────────────────

describe('requestPasswordReset', () => {
  it('stores ONLY sha256(raw), issues a 1 h token, supersedes earlier tokens, and emails the link', async () => {
    const before = Date.now();
    const res = await requestPasswordReset('  Alice@Example.com  ');

    expect(res).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    expect(db.passwordResetToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', consumedAt: null } }),
    );
    const stored = db.passwordResetToken.create.mock.calls[0][0].data;
    expect(stored.userId).toBe('u1');
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.expiresAt.getTime() - before).toBeGreaterThanOrEqual(PASSWORD_RESET_TTL_MS - 5_000);
    expect(stored.expiresAt.getTime() - before).toBeLessThanOrEqual(PASSWORD_RESET_TTL_MS + 5_000);

    await new Promise((r) => setImmediate(r));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const mail = mockSendEmail.mock.calls[0][0];
    expect(mail.to).toBe('alice@example.com');
    expect(mail.text).toContain('https://digby.example/reset-password?token=');
    const rawInLink = /token=([0-9a-f]+)/.exec(mail.text)![1];
    expect(rawInLink).toHaveLength(64);
    expect(rawInLink).not.toBe(stored.tokenHash);
    expect(sha256(rawInLink)).toBe(stored.tokenHash);

    // Zero secrets or raw email in logs.
    const logged = allLoggedText();
    expect(logged).not.toContain(rawInLink);
    expect(logged).not.toContain('alice@example.com');
  });

  it('returns the exact same message (no oracle, no email) for unknown, inactive, deleted, child, or denied accounts', async () => {
    // Unknown email
    db.user.findUnique.mockResolvedValueOnce(null);
    db.user.findFirst.mockResolvedValueOnce(null);
    expect(await requestPasswordReset('ghost@example.com')).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });

    // Inactive account
    db.user.findUnique.mockResolvedValueOnce({ ...ADULT, isActive: false });
    expect(await requestPasswordReset('inactive@example.com')).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });

    // Soft-deleted account
    db.user.findUnique.mockResolvedValueOnce({ ...ADULT, deletedAt: new Date() });
    expect(await requestPasswordReset('deleted@example.com')).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });

    // Digby Kids child account
    db.user.findUnique.mockResolvedValueOnce({ ...ADULT, isChild: true });
    expect(await requestPasswordReset('kid@example.com')).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });

    // Denylisted email
    mockIsDenied.mockResolvedValueOnce({ denied: true });
    expect(await requestPasswordReset('banned@example.com')).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });

    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(db.passwordResetToken.create).not.toHaveBeenCalled();
  });

  it('throttles duplicate requests for the same address via Redis cooldown without leaking existence', async () => {
    mockedRedis.set.mockResolvedValueOnce(null); // NX failed → already cooling down
    const res = await requestPasswordReset('alice@example.com');

    expect(res).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    expect(mockedRedis.set).toHaveBeenCalledWith(
      passwordResetCooldownKey('alice@example.com'),
      '1',
      { EX: PASSWORD_RESET_COOLDOWN_SEC, NX: true },
    );
    // Cooldown key never contains the raw address.
    expect(passwordResetCooldownKey('alice@example.com')).not.toContain('alice');
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('fails open when Redis is unavailable so a Redis blip does not block recovery', async () => {
    mockedRedis.set.mockRejectedValueOnce(new Error('redis down'));
    const res = await requestPasswordReset('alice@example.com');
    expect(res).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    await new Promise((r) => setImmediate(r));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('returns 503 BEFORE any user lookup when SMTP or public URL is unconfigured', async () => {
    mockEmailConfigured = false;
    await expect(requestPasswordReset('alice@example.com')).rejects.toMatchObject({ statusCode: 503 });
    expect(db.user.findUnique).not.toHaveBeenCalled();

    mockEmailConfigured = true;
    mockPublicUrl = null;
    await expect(requestPasswordReset('alice@example.com')).rejects.toMatchObject({ statusCode: 503 });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it('returns the generic message even if SMTP send fails transiently (no oracle)', async () => {
    mockSendEmail.mockResolvedValueOnce({ ok: false, error: 'smtp timeout' });
    const res = await requestPasswordReset('alice@example.com');
    expect(res).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    await new Promise((r) => setImmediate(r));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('email send failed'));
  });

  it('does not block HTTP response on slow SMTP delivery and equalizes known vs unknown timing', async () => {
    let releaseMail!: () => void;
    mockSendEmail.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseMail = () => resolve({ ok: true, messageId: 'm-slow', from: 'digby@digby.ai' });
      }),
    );

    const tKnownStart = Date.now();
    const resKnown = await requestPasswordReset('alice@example.com', { minResponseMs: 40 });
    const knownElapsed = Date.now() - tKnownStart;
    expect(resKnown).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    expect(knownElapsed).toBeGreaterThanOrEqual(35);
    expect(knownElapsed).toBeLessThan(250);

    db.user.findUnique.mockResolvedValueOnce(null);
    db.user.findFirst.mockResolvedValueOnce(null);
    const tUnknownStart = Date.now();
    const resUnknown = await requestPasswordReset('unknown@example.com', { minResponseMs: 40 });
    const unknownElapsed = Date.now() - tUnknownStart;
    expect(resUnknown).toEqual({ message: PASSWORD_RESET_GENERIC_MESSAGE });
    expect(unknownElapsed).toBeGreaterThanOrEqual(35);

    releaseMail();
    await new Promise((r) => setImmediate(r));
  });
});

// ── resetPasswordWithToken ────────────────────────────────────────────────────

describe('resetPasswordWithToken', () => {
  const liveRow = (raw: string, over: Record<string, unknown> = {}) => ({
    id: 'tok-1',
    userId: 'u1',
    tokenHash: sha256(raw),
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    ...over,
  });

  it('atomically consumes the token, updates the password, revokes all sessions, cuts off JWTs, and clears login cooldown', async () => {
    const store = fakeCutoffStore();
    configurePasswordChangeCutoffStore(store);
    db.passwordResetToken.findUnique.mockResolvedValue(liveRow('raw-secret-token'));
    db.refreshToken.deleteMany.mockResolvedValue({ count: 3 });

    const before = Math.floor(Date.now() / 1000);
    const result = await resetPasswordWithToken('raw-secret-token', NEXT_PW);

    expect(db.passwordResetToken.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: sha256('raw-secret-token') } }),
    );
    expect(mockedHash).toHaveBeenCalledWith(NEXT_PW);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.passwordResetToken.updateMany).toHaveBeenCalledWith({
      where: { id: 'tok-1', consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { password: NEW_HASH },
    });
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });

    // Access-token cutoff is >= now + 1 so tokens minted in the same second are also revoked.
    expect(store.set).toHaveBeenCalledWith(cutoffKey('u1'), expect.any(String), { EX: CUTOFF_TTL_SECONDS });
    expect(Number(store.data.get(cutoffKey('u1')))).toBeGreaterThanOrEqual(before + 1);

    // Login cooldown cleared for the user's normalized email.
    const cool = loginCooldownKeys('alice@example.com');
    expect(mockedRedis.del).toHaveBeenCalledWith([cool.failKey, cool.coolKey]);

    expect(result).toEqual({ refreshTokensRevoked: 3, accessTokensCutOff: true });

    // Telemetry carries hashed user id + via='password_reset', zero secrets.
    await new Promise((r) => setImmediate(r));
    expect(recordLoopMetric).toHaveBeenCalledWith({
      kind: 'auth_password_changed',
      meta: {
        userIdHash: expect.stringMatching(/^[0-9a-f]{16}$/),
        refreshTokensRevoked: 3,
        accessCutoff: true,
        via: 'password_reset',
      },
    });
    const logged = allLoggedText() + JSON.stringify((recordLoopMetric as jest.Mock).mock.calls);
    for (const secret of ['raw-secret-token', NEXT_PW, NEW_HASH, 'alice@example.com']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('refuses unknown, already-used, expired, inactive, child, and concurrently-claimed tokens', async () => {
    // Unknown
    db.passwordResetToken.findUnique.mockResolvedValueOnce(null);
    await expect(resetPasswordWithToken('nope', NEXT_PW)).rejects.toMatchObject({ statusCode: 400 });

    // Already used
    db.passwordResetToken.findUnique.mockResolvedValueOnce(liveRow('used', { consumedAt: new Date() }));
    await expect(resetPasswordWithToken('used', NEXT_PW)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('already been used'),
    });

    // Expired
    db.passwordResetToken.findUnique.mockResolvedValueOnce(liveRow('old', { expiresAt: new Date(Date.now() - 1_000) }));
    await expect(resetPasswordWithToken('old', NEXT_PW)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('expired'),
    });

    // Inactive account
    db.passwordResetToken.findUnique.mockResolvedValueOnce(liveRow('tok'));
    db.user.findUnique.mockResolvedValueOnce({ ...ADULT, isActive: false });
    await expect(resetPasswordWithToken('tok', NEXT_PW)).rejects.toMatchObject({ statusCode: 400 });

    // Digby Kids child account
    db.passwordResetToken.findUnique.mockResolvedValueOnce(liveRow('tok'));
    db.user.findUnique.mockResolvedValueOnce({ ...ADULT, isChild: true });
    await expect(resetPasswordWithToken('tok', NEXT_PW)).rejects.toMatchObject({ statusCode: 403 });

    // Concurrent replay race: conditional claim returns count 0
    db.passwordResetToken.findUnique.mockResolvedValueOnce(liveRow('race'));
    db.passwordResetToken.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(resetPasswordWithToken('race', NEXT_PW)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('already been used'),
    });
    expect(db.user.update).not.toHaveBeenCalled();
  });
});

describe('passwordResetLinkFor', () => {
  it('encodes the token into /reset-password and returns null without a public URL', () => {
    expect(passwordResetLinkFor('a b')).toBe('https://digby.example/reset-password?token=a%20b');
    mockPublicUrl = null;
    expect(passwordResetLinkFor('x')).toBeNull();
  });
});

// ── HTTP LAYER ────────────────────────────────────────────────────────────────

describe('POST /api/auth/forgot-password & /api/auth/reset-password (HTTP)', () => {
  const NOW_SEC = () => Math.floor(Date.now() / 1000);

  beforeEach(() => {
    mockedVerify.mockImplementation(() => ({
      userId: 'u1',
      email: 'alice@example.com',
      role: 'USER',
      isChild: false,
      parentId: null,
      iat: NOW_SEC() - 60,
    }));
  });

  async function withServer(fn: (port: number) => Promise<void>): Promise<void> {
    const app: Express = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use(errorHandler);
    const server = await new Promise<import('http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as { port: number };
      await fn(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('400s an invalid email on /forgot-password and 200s a valid one', async () => {
    await withServer(async (port) => {
      const bad = await fetch(`http://127.0.0.1:${port}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email' }),
      });
      expect(bad.status).toBe(400);

      const ok = await fetch(`http://127.0.0.1:${port}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com' }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true, message: PASSWORD_RESET_GENERIC_MESSAGE });
    });
  });

  it('400s weak passwords or missing tokens on /reset-password', async () => {
    await withServer(async (port) => {
      for (const body of [
        { token: '', newPassword: NEXT_PW },
        { token: 'abc', newPassword: 'short' },
        { token: 'abc', newPassword: '        ' },
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/auth/reset-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
      }
      expect(db.passwordResetToken.findUnique).not.toHaveBeenCalled();
    });
  });

  it('200s a valid reset, clears auth cookies, and cuts off live access tokens on /api/auth/me', async () => {
    const store = fakeCutoffStore();
    configurePasswordChangeCutoffStore(store);
    db.passwordResetToken.findUnique.mockResolvedValue({
      id: 'tok-1',
      userId: 'u1',
      tokenHash: sha256('valid-tok'),
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    });

    await withServer(async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'valid-tok', newPassword: NEXT_PW }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; data: Record<string, unknown> };
      expect(body.success).toBe(true);
      expect(body.data).toEqual({ refreshTokensRevoked: 2, accessTokensCutOff: true });
      const setCookie = res.headers.get('set-cookie') || '';
      expect(setCookie).toContain('refreshToken=;');
      expect(setCookie).toContain('cm_access=;');

      // An existing access token minted before the reset is now refused.
      const me = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
        headers: { Authorization: 'Bearer old-access-token' },
      });
      expect(me.status).toBe(401);
      expect(await me.json()).toMatchObject({ code: 'PASSWORD_CHANGED' });
    });
  });

  it('is rate-limited with login/register (app.ts authRateLimit)', () => {
    const app = readFileSync(join(__dirname, '../../app.ts'), 'utf8');
    expect(app).toContain("app.use('/api/auth/forgot-password', authRateLimit);");
    expect(app).toContain("app.use('/api/auth/reset-password', authRateLimit);");
  });
});
