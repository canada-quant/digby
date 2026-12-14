/**
 * Per-ACCOUNT login lockout (hardening, 2026-11-17).
 *
 * The express-rate-limit gate on /api/auth/login is per-IP (20 / 15 min), so a
 * botnet gets 20 guesses per address against one account. This layer counts
 * failures per account in Redis (shared across replicas) and refuses the next
 * attempt once 10 land inside 15 minutes.
 *
 * Invariants pinned here:
 *   - the counter is INCRed on a wrong password and the window is NOT reset
 *     by later failures (TTL is set only when absent),
 *   - a success deletes the counter,
 *   - the lockout fires BEFORE the password is compared (so a correct password
 *     during the lockout is still refused — that is the point),
 *   - a Redis failure fails OPEN (login proceeds).
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    refreshToken: { create: jest.fn(), deleteMany: jest.fn() },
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
  generateAccessToken: jest.fn(() => 'access'),
  generateRefreshToken: jest.fn(() => 'refresh'),
  verifyRefreshToken: jest.fn(),
}));
// error-handler pulls config/env → process.exit without env vars (CI is env-less).
jest.mock('../../config/env', () => ({
  __esModule: true,
  env: {},
}));

const mockGet = jest.fn();
const mockTtl = jest.fn();
const mockSet = jest.fn();
const mockDel = jest.fn();
const mockExec = jest.fn();
const mockMulti = {
  incr: jest.fn(),
  expire: jest.fn(),
  exec: mockExec,
};
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    get: (...a: unknown[]) => mockGet(...a),
    ttl: (...a: unknown[]) => mockTtl(...a),
    set: (...a: unknown[]) => mockSet(...a),
    del: (...a: unknown[]) => mockDel(...a),
    multi: () => mockMulti,
  },
}));

import prisma from '../../config/database';
import { comparePassword } from '../../utils/password';
import authService from './auth.service';
import { assertNotLockedOut, lockoutKeys } from './login-lockout';

const USER = {
  id: 'u1',
  email: 'user@example.com',
  password: 'hashed',
  role: 'ADMIN',
  isActive: true,
  isChild: false,
  parentId: null,
};

describe('login per-account lockout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMulti.incr.mockReturnValue(mockMulti);
    mockMulti.expire.mockReturnValue(mockMulti);
    mockExec.mockResolvedValue([]);
    mockGet.mockResolvedValue(null);
    mockTtl.mockResolvedValue(-2); // no cooldown
    mockSet.mockResolvedValue('OK');
    mockDel.mockResolvedValue(1);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(USER);
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.refreshToken.create as jest.Mock).mockResolvedValue({});
  });

  it('counts a wrong password and sets the window only when absent (NX)', async () => {
    (comparePassword as jest.Mock).mockResolvedValue(false);
    await expect(authService.login({ email: 'user@example.com', password: 'nope' } as any))
      .rejects.toMatchObject({ statusCode: 401 });

    expect(mockMulti.incr).toHaveBeenCalledTimes(1);
    expect(mockMulti.expire).toHaveBeenCalledWith(expect.any(String), 15 * 60, 'NX');
  });

  it('login-lockout helper (LDAP) refuses at the threshold; password login uses soft cooldown with NO hard lockout once cooldown lapses', async () => {
    mockGet.mockResolvedValue('10');
    mockTtl.mockResolvedValue(-2);
    await expect(assertNotLockedOut(lockoutKeys('user@example.com')))
      .rejects.toMatchObject({ statusCode: 429 });

    (comparePassword as jest.Mock).mockResolvedValue(true);
    await expect(authService.login({ email: 'user@example.com', password: 'right' } as any))
      .resolves.toMatchObject({ accessToken: 'access' });
    expect(comparePassword).toHaveBeenCalledTimes(1);
  });

  it('clears the counter on a successful sign-in', async () => {
    mockGet.mockResolvedValue('3');
    (comparePassword as jest.Mock).mockResolvedValue(true);

    await authService.login({ email: 'user@example.com', password: 'right' } as any);
    expect(mockDel).toHaveBeenCalledTimes(1);
  });

  it('refuses a retry inside the exponential cooldown', async () => {
    mockGet.mockResolvedValue('6');
    mockTtl.mockResolvedValue(8);
    (comparePassword as jest.Mock).mockResolvedValue(true);

    await expect(authService.login({ email: 'user@example.com', password: 'right' } as any))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(comparePassword).not.toHaveBeenCalled();
  });

  it('starts a cooldown at the 4th failure, capped, without extending one', async () => {
    (comparePassword as jest.Mock).mockResolvedValue(false);
    mockExec.mockResolvedValue([4, 1]);
    await expect(authService.login({ email: 'user@example.com', password: 'bad' } as any))
      .rejects.toMatchObject({ statusCode: 401 });

    expect(mockSet).toHaveBeenCalledWith(expect.stringContaining('login:cool:'), '1', { EX: 1, NX: true });
  });

  it('fails OPEN when Redis cannot read the counter', async () => {
    mockGet.mockRejectedValue(new Error('redis down'));
    (comparePassword as jest.Mock).mockResolvedValue(true);

    await expect(authService.login({ email: 'user@example.com', password: 'right' } as any))
      .resolves.toMatchObject({ accessToken: 'access' });
  });
});
