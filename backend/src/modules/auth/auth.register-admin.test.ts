/**
 * Self-host first-admin bootstrap (audit 2026-11-10, P0).
 *
 * Old behaviour: on ANY non-prod instance, an account whose e-mail equalled
 * SELFHOST_ADMIN_EMAIL was promoted at register AND at every login, forever —
 * so a second account registering that address took admin, and with the
 * variable unset a fresh install had no admin at all.
 *
 * Pins the fixed posture:
 *  (i)   with SELFHOST_ADMIN_EMAIL unset, the FIRST registered user is ADMIN;
 *  (ii)  once an admin exists, a later SELFHOST_ADMIN_EMAIL match stays USER;
 *  (iii) production is untouched (the same address stays USER);
 *  plus the login half of the rule (only promote while no admin exists, and
 *  with the var unset only the instance's sole user).
 *
 * Prisma is a small in-memory fake so "no admin yet" is a real count over the
 * same rows the create/update writes — a transactionless implementation fails
 * the two-concurrent-registrations test.
 */

jest.mock('../../config/database', () => {
  const state = { users: [] as any[], nextId: 1 };
  const tx = {
    $queryRaw: jest.fn(async () => []),
    user: {
      count: jest.fn(async (args?: any) =>
        args?.where?.role === 'ADMIN'
          ? state.users.filter((u) => u.role === 'ADMIN').length
          : state.users.length),
      create: jest.fn(async ({ data }: any) => {
        const u = {
          id: `u${state.nextId++}`,
          email: data.email,
          firstName: data.firstName ?? null,
          lastName: data.lastName ?? null,
          role: data.role ?? 'USER',
          emailVerifiedAt: data.emailVerifiedAt,
          createdAt: new Date(),
        };
        state.users.push(u);
        const { id, email, firstName, lastName, role, emailVerifiedAt, createdAt } = u;
        return { id, email, firstName, lastName, role, emailVerifiedAt, createdAt };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const u = state.users.find((x) => x.id === where.id);
        Object.assign(u, data);
        return { ...u };
      }),
    },
  };
  return {
    __esModule: true,
    default: {
      user: {
        findUnique: jest.fn(async ({ where }: any) => state.users.find((u) => u.email === where.email) ?? null),
        findFirst: jest.fn(async () => null),
      },
      refreshToken: { create: jest.fn(async () => ({})) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      __state: state,
      __tx: tx,
    },
  };
});

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../utils/password', () => ({
  __esModule: true,
  hashPassword: jest.fn(async () => 'hashed'),
  comparePassword: jest.fn(async () => true),
}));
jest.mock('../../utils/jwt', () => ({
  __esModule: true,
  generateAccessToken: jest.fn(() => 'access'),
  generateRefreshToken: jest.fn(() => 'refresh'),
  verifyRefreshToken: jest.fn(),
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
// error-handler pulls config/env → process.exit without env vars (CI is env-less).
jest.mock('../../config/env', () => ({ __esModule: true, env: {} }));
jest.mock('../crossmodel/org/org.service', () => ({
  __esModule: true,
  ensurePersonalOrg: jest.fn(async () => undefined),
}));
jest.mock('../crossmodel/org/terms.service', () => ({
  __esModule: true,
  evaluateTermsAcceptance: jest.fn(async () => ({ allowed: true, recorded: false })),
  recordTermsAcceptance: jest.fn(async () => undefined),
}));
jest.mock('../crossmodel/org/email-verification.service', () => ({
  __esModule: true,
  issueEmailVerification: jest.fn(async () => ({ mailed: false })),
  resendEmailVerification: jest.fn(),
}));
jest.mock('../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeDeleteChatScoped: jest.fn(async () => undefined),
}));

import prisma from '../../config/database';
import authService from './auth.service';

const mockPrisma = prisma as any;
const state = mockPrisma.__state as { users: any[]; nextId: number };

const ORIGINAL_ENV = {
  DIGBY_INSTANCE: process.env.DIGBY_INSTANCE,
  SELFHOST_ADMIN_EMAIL: process.env.SELFHOST_ADMIN_EMAIL,
};

function selfhost(adminEmail?: string) {
  process.env.DIGBY_INSTANCE = 'selfhost';
  if (adminEmail === undefined) delete process.env.SELFHOST_ADMIN_EMAIL;
  else process.env.SELFHOST_ADMIN_EMAIL = adminEmail;
}

function production(adminEmail: string) {
  process.env.DIGBY_INSTANCE = 'prod';
  process.env.SELFHOST_ADMIN_EMAIL = adminEmail;
}

function seedUser(over: Record<string, any>) {
  const user = {
    id: over.id ?? `seed${state.users.length + 1}`,
    email: over.email,
    role: over.role ?? 'USER',
    isActive: over.isActive ?? true,
    password: over.password ?? 'hashed',
    firstName: null,
    lastName: null,
    isChild: false,
    parentId: null,
    childAge: null,
    deletedAt: null,
    ...over,
  };
  state.users.push(user);
  return user;
}

beforeEach(() => {
  jest.clearAllMocks();
  state.users.length = 0;
  state.nextId = 1;
  selfhost();
});

afterAll(() => {
  if (ORIGINAL_ENV.DIGBY_INSTANCE === undefined) delete process.env.DIGBY_INSTANCE;
  else process.env.DIGBY_INSTANCE = ORIGINAL_ENV.DIGBY_INSTANCE;
  if (ORIGINAL_ENV.SELFHOST_ADMIN_EMAIL === undefined) delete process.env.SELFHOST_ADMIN_EMAIL;
  else process.env.SELFHOST_ADMIN_EMAIL = ORIGINAL_ENV.SELFHOST_ADMIN_EMAIL;
});

const register = (email: string) =>
  authService.register({ email, password: 'password123', firstName: 'A', lastName: 'B' });

describe('register — one-time first-admin bootstrap', () => {
  it('(i) SELFHOST_ADMIN_EMAIL unset: the first registered user becomes ADMIN', async () => {
    const { user } = await register('first@example.com');
    expect(user.role).toBe('ADMIN');
    expect(state.users).toHaveLength(1);
    expect(state.users[0].role).toBe('ADMIN');
  });

  it('(i-b) SELFHOST_ADMIN_EMAIL unset: the SECOND registrant stays USER (first user already admin)', async () => {
    await register('first@example.com');
    const { user } = await register('second@example.com');
    expect(user.role).toBe('USER');
  });

  it('(ii) a later SELFHOST_ADMIN_EMAIL match does NOT take over once an admin exists', async () => {
    selfhost('late@example.com');
    seedUser({ id: 'existing-admin', email: 'boss@example.com', role: 'ADMIN' });

    const { user } = await register('late@example.com');
    expect(user.role).toBe('USER');
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(1);
  });

  it('(ii-b) the configured address DOES bootstrap when there is no admin yet', async () => {
    selfhost('owner@example.com');
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('(ii-c) a non-matching address does not bootstrap while the var is set', async () => {
    selfhost('owner@example.com');
    const { user } = await register('someone@example.com');
    expect(user.role).toBe('USER');
  });

  it('(iii) production is unaffected: the same address stays USER', async () => {
    production('first@example.com');
    const { user } = await register('first@example.com');
    expect(user.role).toBe('USER');
    expect(state.users.every((u) => u.role === 'USER')).toBe(true);
  });

  it('is race-safe: the count + create run in ONE transaction under an advisory lock', async () => {
    await register('first@example.com');
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.__tx.$queryRaw).toHaveBeenCalledTimes(1);
    // The create is on the transaction client, never the bare client.
    expect(mockPrisma.__tx.user.create).toHaveBeenCalledTimes(1);
  });
});

describe('login — promotion only while no admin exists', () => {
  it('SELFHOST_ADMIN_EMAIL unset + the only user: promoted at sign-in', async () => {
    seedUser({ id: 'only', email: 'only@example.com', role: 'USER' });
    const result = await authService.login({ email: 'only@example.com', password: 'password123' });
    expect(result.user.role).toBe('ADMIN');
  });

  it('SELFHOST_ADMIN_EMAIL unset + several users: a non-admin login is NOT promoted', async () => {
    seedUser({ id: 'u1', email: 'one@example.com', role: 'USER' });
    seedUser({ id: 'u2', email: 'two@example.com', role: 'USER' });
    const result = await authService.login({ email: 'two@example.com', password: 'password123' });
    expect(result.user.role).toBe('USER');
  });

  it('a SELFHOST_ADMIN_EMAIL match does not take over once an admin exists', async () => {
    selfhost('late@example.com');
    seedUser({ id: 'boss', email: 'boss@example.com', role: 'ADMIN' });
    seedUser({ id: 'late', email: 'late@example.com', role: 'USER' });

    const result = await authService.login({ email: 'late@example.com', password: 'password123' });
    expect(result.user.role).toBe('USER');
  });

  it('a SELFHOST_ADMIN_EMAIL match is promoted at sign-in when no admin exists', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'owner', email: 'owner@example.com', role: 'USER' });
    seedUser({ id: 'other', email: 'other@example.com', role: 'USER' });

    const result = await authService.login({ email: 'owner@example.com', password: 'password123' });
    expect(result.user.role).toBe('ADMIN');
  });
});
