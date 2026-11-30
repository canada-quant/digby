/**
 * Refresh-token rotation tests: atomic single-use consume inside $transaction.
 *
 * Root cause: `refresh()` previously verified the token with findUnique, then
 * deleted it with a single-record `refreshToken.delete({ token })` outside a
 * transaction. Under concurrent refresh or account revocation (`logout()` /
 * `revokeAllUserAccess()`), the loser hit Prisma P2025 (500 error), and a
 * non-transactional delete-then-create left a revocation TOCTOU window.
 *
 * Fix: run the active/non-deleted user check, atomic `tx.refreshToken.deleteMany`
 * (`where: { token, userId, expiresAt: { gte: now } }`), and replacement
 * `tx.refreshToken.create` inside a single `prisma.$transaction`. If
 * `consumed.count === 0`, fail closed with `AppError(401, 'Invalid refresh token')`
 * without minting replacement credentials. Also reject soft-deleted (`deletedAt`)
 * and inactive users before touching refresh tokens.
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: jest.fn(),
    },
    refreshToken: {
      findUnique: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      create: jest.fn(),
    },
    $transaction: jest.fn(),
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
// error-handler pulls config/env → process.exit without env vars (CI is env-less).
jest.mock('../../config/env', () => ({
  __esModule: true,
  env: {},
}));

import authService from './auth.service';
import prisma from '../../config/database';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../../utils/jwt';

const mockedPrisma = prisma as unknown as {
  user: { findUnique: jest.Mock };
  refreshToken: { findUnique: jest.Mock; delete: jest.Mock; deleteMany: jest.Mock; create: jest.Mock };
  $transaction: jest.Mock;
};
const mockedVerify = verifyRefreshToken as jest.Mock;
const mockedGenAccess = generateAccessToken as jest.Mock;
const mockedGenRefresh = generateRefreshToken as jest.Mock;

const TOKEN = 'old-refresh-token';
const PAYLOAD = { userId: 'u1', email: 'user@example.com', role: 'USER', isChild: false, parentId: null };
const USER = {
  id: 'u1',
  email: 'user@example.com',
  role: 'USER',
  isChild: false,
  parentId: null,
  isActive: true,
  deletedAt: null,
};

let txMock: {
  user: { findUnique: jest.Mock };
  refreshToken: { delete: jest.Mock; deleteMany: jest.Mock; create: jest.Mock };
};

function seedHappyPath() {
  txMock = {
    user: { findUnique: jest.fn().mockResolvedValue(USER) },
    refreshToken: {
      delete: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({ token: 'new-refresh-token', userId: 'u1' }),
    },
  };
  mockedPrisma.$transaction.mockImplementation(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock));
  mockedVerify.mockReturnValue(PAYLOAD);
  mockedGenAccess.mockReturnValue('new-access-token');
  mockedGenRefresh.mockReturnValue('new-refresh-token');
}

describe('refresh-token rotation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    seedHappyPath();
  });

  it('atomically consumes and rotates inside prisma.$transaction using deleteMany (never single-record delete)', async () => {
    const res = await authService.refresh(TOKEN);

    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.user.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' } });
    expect(txMock.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: {
        token: TOKEN,
        userId: 'u1',
        expiresAt: { gte: expect.any(Date) },
      },
    });
    expect(txMock.refreshToken.delete).not.toHaveBeenCalled();
    expect(txMock.refreshToken.create).toHaveBeenCalledWith({
      data: {
        userId: 'u1',
        token: 'new-refresh-token',
        expiresAt: expect.any(Date),
      },
    });
    expect(mockedPrisma.refreshToken.delete).not.toHaveBeenCalled();
    expect(mockedPrisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(mockedPrisma.refreshToken.create).not.toHaveBeenCalled();
    expect(res).toEqual({ accessToken: 'new-access-token', refreshToken: 'new-refresh-token' });
  });

  it('rejects with 401 without minting replacement tokens when deleteMany returns count === 0 (concurrent / revocation race)', async () => {
    txMock.refreshToken.deleteMany.mockResolvedValue({ count: 0 });

    await expect(authService.refresh(TOKEN)).rejects.toMatchObject({
      statusCode: 401,
      message: 'Invalid refresh token',
    });

    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: {
        token: TOKEN,
        userId: 'u1',
        expiresAt: { gte: expect.any(Date) },
      },
    });
    expect(txMock.refreshToken.delete).not.toHaveBeenCalled();
    expect(mockedGenAccess).not.toHaveBeenCalled();
    expect(mockedGenRefresh).not.toHaveBeenCalled();
    expect(txMock.refreshToken.create).not.toHaveBeenCalled();
  });

  it('rejects soft-deleted, inactive, or missing users before consuming or minting tokens', async () => {
    txMock.user.findUnique.mockResolvedValue({ ...USER, deletedAt: new Date() });
    await expect(authService.refresh(TOKEN)).rejects.toMatchObject({ statusCode: 401, message: 'User not found' });
    expect(txMock.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(txMock.refreshToken.create).not.toHaveBeenCalled();

    txMock.user.findUnique.mockResolvedValue({ ...USER, isActive: false });
    await expect(authService.refresh(TOKEN)).rejects.toMatchObject({ statusCode: 401, message: 'User not found' });
    expect(txMock.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(txMock.refreshToken.create).not.toHaveBeenCalled();

    txMock.user.findUnique.mockResolvedValue(null);
    await expect(authService.refresh(TOKEN)).rejects.toMatchObject({ statusCode: 401, message: 'User not found' });
    expect(txMock.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(txMock.refreshToken.create).not.toHaveBeenCalled();
  });
});
