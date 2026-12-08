/**
 * Per-ACCOUNT soft login cooldown (2026-11-20; ported from public 6a51fd8 /
 * PR #58 — the cooldown half only, never the hard lockout).
 *
 * Pinned through the REAL AuthService.login with Redis mocked:
 *   - a wrong password INCRs the account counter and sets the window only when
 *     absent (EXPIRE NX), so later failures never extend it;
 *   - the 4th failure arms a 1 s cooldown (2^(n-4), capped at 60) with SET NX;
 *   - inside a cooldown the attempt is refused (429, remaining seconds in the
 *     message) BEFORE the user lookup and the password comparison — a correct
 *     password included;
 *   - there is NO hard lockout: a high failure count with no active cooldown
 *     still lets the correct password sign in (and clears both keys);
 *   - an unknown address counts exactly like a wrong password (no
 *     account-existence oracle);
 *   - every Redis failure fails OPEN;
 *   - keys are sha256(email)-prefixed — the address never reaches Redis;
 *   - LOGIN_COOLDOWN_DISABLED=1 restores the pre-change login (no Redis at all).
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
  verifyAccessToken: jest.fn(),
}));
jest.mock('../crossmodel/context.service', () => ({ __esModule: true, default: {} }));
// error-handler pulls config/env → process.exit without env vars (CI is env-less).
jest.mock('../../config/env', () => ({ __esModule: true, env: {} }));

const mockGet = jest.fn();
const mockTtl = jest.fn();
const mockSet = jest.fn();
const mockDel = jest.fn();
const mockExec = jest.fn();
const mockMulti = { incr: jest.fn(), expire: jest.fn(), exec: mockExec };
const mockMultiFactory = jest.fn(() => mockMulti);
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: {
    get: (...a: unknown[]) => mockGet(...a),
    ttl: (...a: unknown[]) => mockTtl(...a),
    set: (...a: unknown[]) => mockSet(...a),
    del: (...a: unknown[]) => mockDel(...a),
    multi: () => mockMultiFactory(),
  },
}));

import prisma from '../../config/database';
import { comparePassword } from '../../utils/password';
import logger from '../../utils/logger';
import authService from './auth.service';
import {
  __resetLoginCooldownWarnForTest,
  cooldownSecondsFor, loginCooldownKeys, LOGIN_COOL_MAX_SEC, LOGIN_FAIL_WINDOW_SEC,
} from './login-cooldown';

const EMAIL = 'paul@example.com';
const USER = {
  id: 'u1',
  email: EMAIL,
  password: 'hashed',
  role: 'USER',
  isActive: true,
  isChild: false,
  parentId: null,
  firstName: 'P',
  lastName: 'Q',
  childAge: null,
};
const mockedCompare = comparePassword as jest.Mock;
const mockedPrisma = prisma as unknown as {
  user: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock };
  refreshToken: { create: jest.Mock };
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetLoginCooldownWarnForTest(); // module state survives clearAllMocks (5e25a0e1 seam)
  delete process.env.LOGIN_COOLDOWN_DISABLED;
  mockMulti.incr.mockReturnValue(mockMulti);
  mockMulti.expire.mockReturnValue(mockMulti);
  mockExec.mockResolvedValue([1, true]);
  mockGet.mockResolvedValue(null);
  mockTtl.mockResolvedValue(-2); // no cooldown
  mockSet.mockResolvedValue('OK');
  mockDel.mockResolvedValue(1);
  mockedPrisma.user.findUnique.mockResolvedValue(USER);
  mockedPrisma.user.findFirst.mockResolvedValue(null);
  mockedPrisma.refreshToken.create.mockResolvedValue({});
});
afterAll(() => { delete process.env.LOGIN_COOLDOWN_DISABLED; });

const login = (password: string, email = EMAIL) => authService.login({ email, password } as any);

describe('the cooldown schedule', () => {
  it('starts at the 4th failure, doubles, caps at 60 s', () => {
    expect([0, 1, 2, 3].map(cooldownSecondsFor)).toEqual([0, 0, 0, 0]);
    expect([4, 5, 6, 7, 8].map(cooldownSecondsFor)).toEqual([1, 2, 4, 8, 16]);
    expect(cooldownSecondsFor(10)).toBe(60);
    expect(cooldownSecondsFor(50)).toBe(LOGIN_COOL_MAX_SEC);
    expect(cooldownSecondsFor(Number.NaN)).toBe(0);
  });

  it('keys are sha256(email)-prefixed — never the address', () => {
    const k = loginCooldownKeys(EMAIL);
    expect(k.failKey).toMatch(/^login:fail:[0-9a-f]{32}$/);
    expect(k.coolKey).toBe(`login:cool:${k.failKey.slice('login:fail:'.length)}`);
    expect(JSON.stringify(k)).not.toContain('paul');
  });
});

describe('AuthService.login — per-account cooldown', () => {
  it('counts a wrong password and sets the window only when absent (EXPIRE NX)', async () => {
    mockedCompare.mockResolvedValue(false);
    await expect(login('nope')).rejects.toMatchObject({ statusCode: 401 });

    const { failKey } = loginCooldownKeys(EMAIL);
    expect(mockMulti.incr).toHaveBeenCalledWith(failKey);
    expect(mockMulti.expire).toHaveBeenCalledWith(failKey, LOGIN_FAIL_WINDOW_SEC, 'NX');
    expect(mockSet).not.toHaveBeenCalled(); // 1st failure: no cooldown yet
  });

  it('the 4th failure arms a 1 s cooldown with SET NX (a later failure cannot extend it)', async () => {
    mockedCompare.mockResolvedValue(false);
    mockExec.mockResolvedValue([4, false]);
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(mockSet).toHaveBeenCalledWith(loginCooldownKeys(EMAIL).coolKey, '1', { EX: 1, NX: true });

    mockExec.mockResolvedValue([12, false]);
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(mockSet).toHaveBeenLastCalledWith(expect.stringMatching(/^login:cool:/), '1', { EX: 60, NX: true });
  });

  it('refuses inside the cooldown BEFORE the lookup and the password comparison — even a correct password', async () => {
    mockTtl.mockResolvedValue(8);
    mockedCompare.mockResolvedValue(true);

    await expect(login('right')).rejects.toMatchObject({
      statusCode: 429,
      message: 'Too many failed sign-in attempts. Try again in 8 seconds.',
    });
    expect(mockTtl).toHaveBeenCalledWith(loginCooldownKeys(EMAIL).coolKey);
    expect(mockedPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockedCompare).not.toHaveBeenCalled();
    expect(mockMultiFactory).not.toHaveBeenCalled(); // a refused attempt is not a failure
  });

  it('has NO hard lockout: once the cooldown lapsed, even with failKey=12 the correct password signs in and clears both keys', async () => {
    mockGet.mockResolvedValue('12');
    mockTtl.mockResolvedValue(-2);
    mockedCompare.mockResolvedValue(true);

    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    const { failKey, coolKey } = loginCooldownKeys(EMAIL);
    expect(mockDel).toHaveBeenCalledWith([failKey, coolKey]);
    expect(mockMultiFactory).not.toHaveBeenCalled();
  });

  it('an unknown address counts exactly like a wrong password (no existence oracle)', async () => {
    mockedPrisma.user.findUnique.mockResolvedValue(null);
    mockedPrisma.user.findFirst.mockResolvedValue(null);
    mockExec.mockResolvedValue([5, false]);

    await expect(login('x', 'nobody@example.com')).rejects.toMatchObject({ statusCode: 401 });
    expect(mockMulti.incr).toHaveBeenCalledWith(loginCooldownKeys('nobody@example.com').failKey);
    expect(mockSet).toHaveBeenCalledWith(loginCooldownKeys('nobody@example.com').coolKey, '1', { EX: 2, NX: true });
  });

  it('normalizes the address before keying (case / whitespace share one counter)', async () => {
    mockedCompare.mockResolvedValue(false);
    await expect(login('bad', '  Paul@Example.COM ')).rejects.toMatchObject({ statusCode: 401 });
    expect(mockMulti.incr).toHaveBeenCalledWith(loginCooldownKeys(EMAIL).failKey);
  });

  it('fails OPEN when Redis cannot read the cooldown', async () => {
    mockTtl.mockRejectedValue(new Error('redis down'));
    mockedCompare.mockResolvedValue(true);
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
  });

  it('fails OPEN when Redis cannot write the counter (the 401 is still the answer) or clear it', async () => {
    mockExec.mockRejectedValue(new Error('redis down'));
    mockedCompare.mockResolvedValue(false);
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });

    mockDel.mockRejectedValue(new Error('redis down'));
    mockedCompare.mockResolvedValue(true);
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
  });

  it('LOGIN_COOLDOWN_DISABLED=1 restores the pre-change login — no cooldown read, no counting', async () => {
    process.env.LOGIN_COOLDOWN_DISABLED = '1';
    mockTtl.mockResolvedValue(30);
    mockedCompare.mockResolvedValue(false);
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    mockedCompare.mockResolvedValue(true);
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });

    expect(mockTtl).not.toHaveBeenCalled();
    expect(mockMultiFactory).not.toHaveBeenCalled();
    expect(mockDel).not.toHaveBeenCalled();
  });
});

describe('5e25a0e1 — fail-open warns fire once per episode, not once per concurrent request', () => {
  const mockedWarn = logger.warn as jest.Mock;
  const readWarns = () => mockedWarn.mock.calls.filter((c) => /^login cooldown: read failed/.test(String(c[0])));
  const writeWarns = () => mockedWarn.mock.calls.filter((c) => /^login cooldown: counter write failed/.test(String(c[0])));

  it('the ticket shape: 11 concurrent sign-ins during LOADING → ONE read warn, all 11 still sign in (fail-open unchanged)', async () => {
    mockTtl.mockRejectedValue(new Error('LOADING Redis is loading the dataset in memory'));
    mockedCompare.mockResolvedValue(true);
    const results = await Promise.all(Array.from({ length: 11 }, () => login('right')));
    expect(results).toHaveLength(11);
    for (const r of results) expect(r).toMatchObject({ accessToken: 'access' });
    expect(readWarns()).toHaveLength(1);
    expect(readWarns()[0][0]).toBe(
      'login cooldown: read failed (failing open): Error: LOADING Redis is loading the dataset in memory',
    );
  });

  it('sequential failures inside the same episode stay at one warn per window', async () => {
    mockedCompare.mockResolvedValue(true);
    mockTtl.mockRejectedValue(new Error('LOADING Redis is loading the dataset in memory'));
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    expect(readWarns()).toHaveLength(1);
  });

  it('a successful read re-arms the warn — a fresh failure episode announces again', async () => {
    mockedCompare.mockResolvedValue(true);
    mockTtl.mockRejectedValue(new Error('redis down'));
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    expect(readWarns()).toHaveLength(1);

    mockTtl.mockResolvedValue(-2); // recovery: the latch re-arms
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    expect(readWarns()).toHaveLength(1);

    mockTtl.mockRejectedValue(new Error('redis down'));
    await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
    expect(readWarns()).toHaveLength(2); // the new episode warned again
  });

  it('the counter-write leg throttles the same way (the sibling burst leg, one warn)', async () => {
    mockedCompare.mockResolvedValue(false);
    mockExec.mockRejectedValue(new Error('redis down'));
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(writeWarns()).toHaveLength(1);
  });

  it('review d3 — the 60s window: a repeat failure inside the window stays silent; one after it warns again (1/min outage visibility)', async () => {
    jest.useFakeTimers();
    try {
      mockedCompare.mockResolvedValue(true);
      mockTtl.mockRejectedValue(new Error('LOADING Redis is loading the dataset in memory'));
      await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
      expect(readWarns()).toHaveLength(1);
      await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
      expect(readWarns()).toHaveLength(1); // inside the window — silent
      jest.setSystemTime(Date.now() + 61_000);
      await expect(login('right')).resolves.toMatchObject({ accessToken: 'access' });
      expect(readWarns()).toHaveLength(2); // the window elapsed — visible again
    } finally {
      jest.useRealTimers();
    }
  });

  it('review d6 — the counter-write leg re-arms on a successful write: a fresh write failure warns again', async () => {
    mockedCompare.mockResolvedValue(false);
    mockExec.mockRejectedValueOnce(new Error('redis down'));
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(writeWarns()).toHaveLength(1);

    mockExec.mockResolvedValue([6, false]); // recovery: the latch re-arms
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(writeWarns()).toHaveLength(1);

    mockExec.mockRejectedValueOnce(new Error('redis down'));
    await expect(login('bad')).rejects.toMatchObject({ statusCode: 401 });
    expect(writeWarns()).toHaveLength(2); // the new episode warned again
  });
});
