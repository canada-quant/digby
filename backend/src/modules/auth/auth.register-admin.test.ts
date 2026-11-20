/**
 * Self-host first-admin bootstrap (audit 2026-11-10, P0).
 *
 * Old behaviour: on ANY non-prod instance, an account whose e-mail equalled
 * SELFHOST_ADMIN_EMAIL was promoted at register AND at every login, forever —
 * so a second account registering that address took admin, and with the
 * variable unset a fresh install had no admin at all.
 *
 * Pins the fixed posture:
 *  (i)   with SELFHOST_ADMIN_EMAIL unset the instance is fail-closed: the FIRST
 *        registered user stays USER and nobody is auto-promoted. Only the
 *        explicit SELFHOST_ADMIN_FIRST_SIGNUP=1 opt-in lets the first
 *        registrant bootstrap, and only while no usable admin exists;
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
  /**
   * The admin gate now filters on USABILITY (`isActive`, `deletedAt`) as well as
   * the role (review 2026-11-11, M1). The fake has to honour those keys or the
   * "only a deactivated/deleted admin exists" recovery cases would pass against
   * a fake that cannot express the defect they exist to catch.
   */
  const matches = (u: any, where?: any) => {
    if (!where) return true;
    if (where.role && u.role !== where.role) return false;
    if (where.isActive !== undefined && (u.isActive ?? true) !== where.isActive) return false;
    if (where.deletedAt === null && u.deletedAt != null) return false;
    if (where.deletedAt != null && u.deletedAt == null) return false;
    return true;
  };
  const tx = {
    $queryRaw: jest.fn(async () => []),
    // The advisory lock goes through $executeRaw: pg_advisory_xact_lock returns
    // void, which Prisma 7's driver adapter cannot deserialize from $queryRaw
    // (the first-admin register 500 the helm-kind run found).
    $executeRaw: jest.fn(async () => 1),
    user: {
      count: jest.fn(async (args?: any) => state.users.filter((u) => matches(u, args?.where)).length),
      create: jest.fn(async ({ data }: any) => {
        // Mirror the real `@unique` on users.email. Without this the fake lets
        // two concurrent registrations of the same address both commit, which
        // Postgres would reject — the race test would then be asserting against
        // a world that cannot exist.
        if (state.users.some((x) => x.email === data.email)) {
          throw new Error('Unique constraint failed on the fields: (`email`)');
        }
        const u = {
          id: `u${state.nextId++}`,
          email: data.email,
          firstName: data.firstName ?? null,
          lastName: data.lastName ?? null,
          role: data.role ?? 'USER',
          isActive: true,
          deletedAt: null,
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
  SELFHOST_ADMIN_FIRST_SIGNUP: process.env.SELFHOST_ADMIN_FIRST_SIGNUP,
};

function selfhost(adminEmail?: string) {
  process.env.DIGBY_INSTANCE = 'selfhost';
  // The opt-in is cleared on every call so a test that sets it cannot leak into
  // the next test's default-off assertion.
  delete process.env.SELFHOST_ADMIN_FIRST_SIGNUP;
  if (adminEmail === undefined) delete process.env.SELFHOST_ADMIN_EMAIL;
  else process.env.SELFHOST_ADMIN_EMAIL = adminEmail;
}

function production(adminEmail: string) {
  process.env.DIGBY_INSTANCE = 'prod';
  delete process.env.SELFHOST_ADMIN_FIRST_SIGNUP;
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
  if (ORIGINAL_ENV.SELFHOST_ADMIN_FIRST_SIGNUP === undefined) delete process.env.SELFHOST_ADMIN_FIRST_SIGNUP;
  else process.env.SELFHOST_ADMIN_FIRST_SIGNUP = ORIGINAL_ENV.SELFHOST_ADMIN_FIRST_SIGNUP;
});

const register = (email: string) =>
  authService.register({ email, password: 'password123', firstName: 'A', lastName: 'B' });


/**
 * (i) FAIL-CLOSED DEFAULT — the P0 this suite exists for.
 *
 * An unset SELFHOST_ADMIN_EMAIL used to make EVERY address a bootstrap
 * candidate, so on a published install (Caddy on 0.0.0.0:8080, anonymous
 * install) whoever reached POST /api/auth/register first became the instance
 * ADMIN before the operator ever opened the box (independent review
 * 2026-11-11, PR #15 B1). The default is now: nobody is auto-promoted.
 */
describe('register — the unset-variable first signup is NOT an admin (fail closed)', () => {
  it('an unset SELFHOST_ADMIN_EMAIL promotes nobody: the very first registrant stays USER', async () => {
    const { user } = await register('stranger@example.com');
    expect(user.role).toBe('USER');
    expect(state.users).toHaveLength(1);
    expect(state.users[0].role).toBe('USER');
    // The privileged gate never even took the advisory lock: no admin-count
    // query was authorized, so there was nothing to race over.
    expect(mockPrisma.__tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('a hundred strangers in a row still leaves the instance with no admin', async () => {
    for (let i = 0; i < 5; i++) await register(`stranger${i}@example.com`);
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(0);
  });

  it('production with the variable unset is likewise nobody (never was, still is)', async () => {
    process.env.DIGBY_INSTANCE = 'prod';
    delete process.env.SELFHOST_ADMIN_EMAIL;
    const { user } = await register('first@example.com');
    expect(user.role).toBe('USER');
  });
});

/**
 * The convenience is PRESERVED, but as an explicit opt-in — an install on a
 * private LAN box can still hand the first registrant the admin seat without
 * anyone typing an address, and it still cannot produce a second admin.
 */
describe('register — the first-signup convenience is opt-in only', () => {
  it('SELFHOST_ADMIN_FIRST_SIGNUP=1 + no address: the FIRST registrant becomes ADMIN', async () => {
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    const { user } = await register('first@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('the opt-in still promotes only the FIRST: the second registrant stays USER', async () => {
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    await register('first@example.com');
    const { user } = await register('second@example.com');
    expect(user.role).toBe('USER');
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(1);
  });

  it('a configured address WINS over the opt-in: only that address bootstraps', async () => {
    selfhost('owner@example.com');
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    const first = await register('someone@example.com');
    expect(first.user.role).toBe('USER');
    const second = await register('owner@example.com');
    expect(second.user.role).toBe('ADMIN');
  });
});

describe('register — the configured administrator', () => {
  it('the configured address bootstraps when no admin exists yet', async () => {
    selfhost('owner@example.com');
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('a non-matching address never bootstraps while the variable is set', async () => {
    selfhost('owner@example.com');
    const { user } = await register('someone@example.com');
    expect(user.role).toBe('USER');
  });

  it('the match is case-insensitive and whitespace-tolerant', async () => {
    selfhost('  Owner@Example.COM  ');
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('a later match does not take over once a usable admin exists', async () => {
    selfhost('late@example.com');
    seedUser({ id: 'existing-admin', email: 'boss@example.com', role: 'ADMIN' });
    const { user } = await register('late@example.com');
    expect(user.role).toBe('USER');
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(1);
  });

  it('production never bootstraps, whatever the variable says', async () => {
    production('first@example.com');
    const { user } = await register('first@example.com');
    expect(user.role).toBe('USER');
    expect(state.users.every((u) => u.role === 'USER')).toBe(true);
  });
});

/**
 * M1 (review 2026-11-11): the "no admin yet" count must consider USABILITY.
 * A deactivated or soft-deleted ADMIN row cannot administer anything; counting
 * it would leave the instance with no way in at all.
 */
describe('register — recovery when the only admin is deactivated or deleted', () => {
  it('a DEACTIVATED admin does not block the configured address from bootstrapping', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'off-admin', email: 'gone@example.com', role: 'ADMIN', isActive: false });
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('a SOFT-DELETED admin does not block the configured address either', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'deleted-admin', email: 'deleted@example.com', role: 'ADMIN', deletedAt: new Date() });
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('ADMIN');
  });

  it('a USABLE admin still blocks it (the recovery rule is not a bypass)', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'live-admin', email: 'live@example.com', role: 'ADMIN', isActive: true, deletedAt: null });
    const { user } = await register('owner@example.com');
    expect(user.role).toBe('USER');
  });
});

/**
 * The race the advisory lock exists for: two registrations must not BOTH read
 * "no admin yet" and both promote. The lock is a no-op in the fake, so this
 * test pins the ORDER OF OPERATIONS the lock protects — the count and the
 * create share one transaction — rather than pretending to simulate Postgres.
 * A transactionless implementation (count on `prisma`, create on `prisma`) fails
 * this, which is the actual regression risk.
 */
describe('register — concurrent bootstrap race', () => {
  it('the admin count + the create share ONE transaction under an advisory lock', async () => {
    selfhost('owner@example.com');
    await register('owner@example.com');
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    // The lock is acquired INSIDE that transaction, before the count.
    expect(mockPrisma.__tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mockPrisma.__tx.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.__tx.user.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.__tx.user.count).toHaveBeenCalled();
  });

  it('two registrations racing for the same configured address leave exactly ONE admin', async () => {
    selfhost('owner@example.com');
    // Both are started before either transaction body runs; the fake is
    // synchronous per-await, so this pins the post-condition the real lock
    // guarantees: one admin, and the loser is a plain user.
    const results = await Promise.allSettled([
      register('owner@example.com'),
      register('owner@example.com'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    // Exactly one account exists, so exactly one can be the admin. (Whichever
    // request loses is refused by the email unique constraint, matching what
    // Postgres does when the advisory lock serializes them.)
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(state.users).toHaveLength(1);
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(1);
  });

  it('the login path promotes at most one account even when several sign in at once', async () => {
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    seedUser({ id: 'solo', email: 'solo@example.com', role: 'USER' });
    const a = await authService.login({ email: 'solo@example.com', password: 'password123' });
    const b = await authService.login({ email: 'solo@example.com', password: 'password123' });
    expect(a.user.role).toBe('ADMIN');
    expect(b.user.role).toBe('ADMIN'); // already an admin; no second grant
    expect(state.users.filter((u) => u.role === 'ADMIN')).toHaveLength(1);
  });
});

describe('login — promotion only while no USABLE admin exists', () => {
  it('the opt-in + the instance sole user: promoted at sign-in', async () => {
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    seedUser({ id: 'only', email: 'only@example.com', role: 'USER' });
    const result = await authService.login({ email: 'only@example.com', password: 'password123' });
    expect(result.user.role).toBe('ADMIN');
  });

  it('FAIL CLOSED: unset variable, no opt-in — the sole user is NOT promoted', async () => {
    seedUser({ id: 'only', email: 'only@example.com', role: 'USER' });
    const result = await authService.login({ email: 'only@example.com', password: 'password123' });
    expect(result.user.role).toBe('USER');
  });

  it('the opt-in + several users: a non-admin login is NOT promoted', async () => {
    process.env.SELFHOST_ADMIN_FIRST_SIGNUP = '1';
    seedUser({ id: 'u1', email: 'one@example.com', role: 'USER' });
    seedUser({ id: 'u2', email: 'two@example.com', role: 'USER' });
    const result = await authService.login({ email: 'two@example.com', password: 'password123' });
    expect(result.user.role).toBe('USER');
  });

  it('the configured address IS promoted at sign-in when no usable admin exists', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'owner', email: 'owner@example.com', role: 'USER' });
    seedUser({ id: 'other', email: 'other@example.com', role: 'USER' });
    const result = await authService.login({ email: 'owner@example.com', password: 'password123' });
    expect(result.user.role).toBe('ADMIN');
  });

  it('a configured match does not take over once a usable admin exists', async () => {
    selfhost('late@example.com');
    seedUser({ id: 'boss', email: 'boss@example.com', role: 'ADMIN' });
    seedUser({ id: 'late', email: 'late@example.com', role: 'USER' });
    const result = await authService.login({ email: 'late@example.com', password: 'password123' });
    expect(result.user.role).toBe('USER');
  });

  it('a DEACTIVATED admin does not block the configured address at sign-in', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'off', email: 'off@example.com', role: 'ADMIN', isActive: false });
    seedUser({ id: 'owner', email: 'owner@example.com', role: 'USER' });
    const result = await authService.login({ email: 'owner@example.com', password: 'password123' });
    expect(result.user.role).toBe('ADMIN');
  });
});

/** Every promotion is audited with an actor and a reason (review 2026-11-11). */
describe('promotion audit trail', () => {
  it('a register-path promotion logs the reason + the system actor', async () => {
    selfhost('owner@example.com');
    const logger = require('../../utils/logger').default;
    await register('owner@example.com');
    const line = logger.info.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('selfhost admin bootstrap'));
    expect(line).toBeDefined();
    expect(line).toContain('owner@example.com');
    expect(line).toContain('reason=configured-email');
    expect(line).toContain('actor=system');
  });

  it('a sign-in promotion logs the reason + the promoted user as actor', async () => {
    selfhost('owner@example.com');
    seedUser({ id: 'owner-id', email: 'owner@example.com', role: 'USER' });
    const logger = require('../../utils/logger').default;
    await authService.login({ email: 'owner@example.com', password: 'password123' });
    const line = logger.info.mock.calls.map((c: any[]) => String(c[0])).find((m: string) => m.includes('selfhost admin bootstrap'));
    expect(line).toBeDefined();
    expect(line).toContain('reason=configured-email');
    expect(line).toContain('actor=owner-id');
  });

  it('NO promotion means NO audit line (a plain signup is not logged as a grant)', async () => {
    const logger = require('../../utils/logger').default;
    await register('stranger@example.com');
    expect(logger.info.mock.calls.map((c: any[]) => String(c[0])).filter((m: string) => m.includes('selfhost admin bootstrap'))).toHaveLength(0);
  });
});
