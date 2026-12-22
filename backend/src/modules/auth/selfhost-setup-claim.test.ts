/**
 * Fail-closed one-time Setup Code + instant role sync tests.
 *
 * Verifies:
 *  - Pure code generation (120-bit entropy, unambiguous base32, formatting),
 *    normalisation (whitespace/hyphens/case/DIGBY prefix), and timing-safe hash
 *    verification.
 *  - Startup boot hook (`ensureSelfhostSetupClaimCode`): no-op on production,
 *    generates & stores ONLY a SHA-256 hash when 0 usable admins exist, cleans
 *    up stale hashes once any usable admin exists.
 *  - `authService.claimFirstAdmin`: fails closed on production, refuses child
 *    accounts, rejects bad codes (403), refuses once any usable admin exists
 *    (409), promotes under advisory lock and burns the hash atomically so a
 *    second call with the same code fails.
 *  - `authService.trySelfhostAdminBootstrapForUser`: promotes an already-signed-in
 *    SELFHOST_ADMIN_EMAIL account on next `/me` without logout/login while still
 *    respecting the one-time `USABLE_ADMIN_WHERE === 0` invariant.
 */

jest.mock('../../config/database', () => {
  const state = {
    users: [] as any[],
    settings: new Map<string, string>(),
  };
  const matches = (u: any, where?: any) => {
    if (!where) return true;
    if (where.role && u.role !== where.role) return false;
    if (where.isActive !== undefined && (u.isActive ?? true) !== where.isActive) return false;
    if (where.deletedAt === null && u.deletedAt != null) return false;
    if (where.deletedAt != null && u.deletedAt == null) return false;
    return true;
  };
  const systemSetting = {
    findUnique: jest.fn(async ({ where }: any) => {
      const value = state.settings.get(where.key);
      return value === undefined ? null : { key: where.key, value };
    }),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const value = state.settings.has(where.key) ? update.value : create.value;
      state.settings.set(where.key, value);
      return { key: where.key, value };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const existed = state.settings.delete(where.key);
      return { count: existed ? 1 : 0 };
    }),
  };
  const tx = {
    $executeRaw: jest.fn(async () => 1),
    user: {
      count: jest.fn(async (args?: any) => state.users.filter((u) => matches(u, args?.where)).length),
      findUnique: jest.fn(async ({ where }: any) => state.users.find((u) => u.id === where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const u = state.users.find((x) => x.id === where.id);
        Object.assign(u, data);
        return { ...u };
      }),
    },
    systemSetting,
  };
  return {
    __esModule: true,
    default: {
      user: tx.user,
      systemSetting,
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
  generateAccessToken: jest.fn((p: any) => `access:${p.role}`),
  generateRefreshToken: jest.fn((p: any) => `refresh:${p.role}`),
  verifyRefreshToken: jest.fn(),
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/env', () => ({ __esModule: true, env: {} }));
jest.mock('../digby/org/org.service', () => ({
  __esModule: true,
  ensurePersonalOrg: jest.fn(async () => undefined),
}));
jest.mock('../digby/org/terms.service', () => ({
  __esModule: true,
  evaluateTermsAcceptance: jest.fn(async () => ({ allowed: true, recorded: false })),
  recordTermsAcceptance: jest.fn(async () => undefined),
}));
jest.mock('../digby/org/email-verification.service', () => ({
  __esModule: true,
  issueEmailVerification: jest.fn(async () => ({ mailed: false })),
  resendEmailVerification: jest.fn(),
}));
jest.mock('../digby/memory/context-store', () => ({
  __esModule: true,
  storeDeleteChatScoped: jest.fn(async () => undefined),
}));

import prisma from '../../config/database';
import logger from '../../utils/logger';
import authService from './auth.service';
import {
  SETUP_CLAIM_SETTING_KEY,
  ensureSelfhostSetupClaimCode,
  formatSetupClaimBanner,
  generateSetupClaimCode,
  hashSetupClaimCode,
  normalizeSetupClaimCode,
  verifySetupClaimHash,
} from '../digby/platform/selfhost-setup-claim';

const mockPrisma = prisma as any;
const state = mockPrisma.__state as { users: any[]; settings: Map<string, string> };

const ORIG_ENV = {
  DIGBY_INSTANCE: process.env.DIGBY_INSTANCE,
  SELFHOST_ADMIN_EMAIL: process.env.SELFHOST_ADMIN_EMAIL,
  SELFHOST_ADMIN_FIRST_SIGNUP: process.env.SELFHOST_ADMIN_FIRST_SIGNUP,
  DIGBY_LITE: process.env.DIGBY_LITE,
};

function seedUser(over: Record<string, any>) {
  const u = {
    id: over.id ?? `u${state.users.length + 1}`,
    email: over.email ?? 'owner@example.com',
    firstName: 'Owner',
    lastName: null,
    role: over.role ?? 'USER',
    isActive: over.isActive ?? true,
    deletedAt: null,
    isChild: over.isChild ?? false,
    parentId: null,
    childAge: null,
    avatar: null,
    createdAt: new Date(),
    ...over,
  };
  state.users.push(u);
  return u;
}

beforeEach(() => {
  jest.clearAllMocks();
  state.users.length = 0;
  state.settings.clear();
  process.env.DIGBY_INSTANCE = 'selfhost';
  delete process.env.SELFHOST_ADMIN_EMAIL;
  delete process.env.SELFHOST_ADMIN_FIRST_SIGNUP;
  delete process.env.DIGBY_LITE;
});

afterAll(() => {
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('selfhost-setup-claim pure code & hash helpers', () => {
  it('generates formatted 24-char base32 codes and verifies flexibly across spacing/case/prefix', () => {
    const code = generateSetupClaimCode();
    expect(code).toMatch(/^DIGBY-[A-Z2-9]{4}(-[A-Z2-9]{4}){5}$/);
    const hash = hashSetupClaimCode(normalizeSetupClaimCode(code));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifySetupClaimHash(code, hash)).toBe(true);
    expect(verifySetupClaimHash(`  ${code.toLowerCase().replace(/-/g, ' ')}  `, hash)).toBe(true);
    expect(verifySetupClaimHash(code.replace(/^DIGBY-/, ''), hash)).toBe(true);
    expect(verifySetupClaimHash('DIGBY-WRONG-CODE-HERE-1234-5678-ABCD', hash)).toBe(false);
    expect(verifySetupClaimHash('', hash)).toBe(false);
    expect(verifySetupClaimHash(code, 'not-a-sha256')).toBe(false);
  });

  it('prints the matching container log command for full-stack vs Digby Lite', () => {
    expect(formatSetupClaimBanner('DIGBY-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF', 'http://localhost:8080', false))
      .toContain('docker logs digby-backend | grep "Setup code"');
    expect(formatSetupClaimBanner('DIGBY-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF', 'http://localhost:8080', true))
      .toContain('docker logs digby-lite | grep "Setup code"');
  });
});

describe('ensureSelfhostSetupClaimCode boot hook', () => {
  it('is a no-op on production', async () => {
    process.env.DIGBY_INSTANCE = 'prod';
    const res = await ensureSelfhostSetupClaimCode();
    expect(res).toEqual({ generated: false });
    expect(state.settings.size).toBe(0);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('mints and stores ONLY a SHA-256 hash when 0 usable admins exist', async () => {
    const res = await ensureSelfhostSetupClaimCode();
    expect(res).toEqual({ generated: true });
    const stored = state.settings.get(SETUP_CLAIM_SETTING_KEY);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    const logged = (logger.info as jest.Mock).mock.calls[0]?.[0] as string;
    const match = logged.match(/Setup code:\s*(DIGBY-[A-Z2-9-]+)/);
    expect(match).toBeTruthy();
    expect(verifySetupClaimHash(match![1], stored!)).toBe(true);
  });

  it('cleans up any leftover hash when a usable admin already exists', async () => {
    state.settings.set(SETUP_CLAIM_SETTING_KEY, 'a'.repeat(64));
    seedUser({ role: 'ADMIN' });
    const res = await ensureSelfhostSetupClaimCode();
    expect(res).toEqual({ generated: false });
    expect(state.settings.has(SETUP_CLAIM_SETTING_KEY)).toBe(false);
  });
});

describe('authService.claimFirstAdmin', () => {
  it('promotes the caller, burns the one-time hash, and mints fresh ADMIN tokens', async () => {
    const user = seedUser({ email: 'alice@example.com', role: 'USER' });
    const code = generateSetupClaimCode();
    state.settings.set(SETUP_CLAIM_SETTING_KEY, hashSetupClaimCode(normalizeSetupClaimCode(code)));

    const session = await authService.claimFirstAdmin(user.id, code);
    expect(session.user.role).toBe('ADMIN');
    expect(session.accessToken).toBe('access:ADMIN');
    expect(state.users[0].role).toBe('ADMIN');
    expect(state.settings.has(SETUP_CLAIM_SETTING_KEY)).toBe(false);

    // Second claim attempt is refused with 409 because an admin now exists
    const bob = seedUser({ email: 'bob@example.com', role: 'USER' });
    await expect(authService.claimFirstAdmin(bob.id, code)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects a wrong code with 403 and preserves the stored hash', async () => {
    const user = seedUser({ email: 'alice@example.com', role: 'USER' });
    const code = generateSetupClaimCode();
    const hash = hashSetupClaimCode(normalizeSetupClaimCode(code));
    state.settings.set(SETUP_CLAIM_SETTING_KEY, hash);

    await expect(authService.claimFirstAdmin(user.id, 'DIGBY-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF')).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(state.users[0].role).toBe('USER');
    expect(state.settings.get(SETUP_CLAIM_SETTING_KEY)).toBe(hash);
  });

  it('refuses production instances and child accounts unconditionally', async () => {
    const child = seedUser({ email: 'kid@example.com', role: 'USER', isChild: true });
    const code = generateSetupClaimCode();
    state.settings.set(SETUP_CLAIM_SETTING_KEY, hashSetupClaimCode(normalizeSetupClaimCode(code)));

    await expect(authService.claimFirstAdmin(child.id, code)).rejects.toMatchObject({ statusCode: 403 });

    process.env.DIGBY_INSTANCE = 'prod';
    const adult = seedUser({ email: 'adult@example.com', role: 'USER' });
    await expect(authService.claimFirstAdmin(adult.id, code)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('authService.trySelfhostAdminBootstrapForUser (/me instant promotion)', () => {
  it('promotes a signed-in SELFHOST_ADMIN_EMAIL user without logout/login when 0 admins exist', async () => {
    process.env.SELFHOST_ADMIN_EMAIL = 'owner@example.com';
    const owner = seedUser({ email: 'owner@example.com', role: 'USER' });
    const promoted = await authService.trySelfhostAdminBootstrapForUser(owner.id);
    expect(promoted?.role).toBe('ADMIN');
    expect(state.users[0].role).toBe('ADMIN');
  });

  it('does not promote anyone when another usable admin already exists or env is unset', async () => {
    const stranger = seedUser({ email: 'stranger@example.com', role: 'USER' });
    expect(await authService.trySelfhostAdminBootstrapForUser(stranger.id)).toBeNull();

    process.env.SELFHOST_ADMIN_EMAIL = 'stranger@example.com';
    seedUser({ email: 'existing@example.com', role: 'ADMIN' });
    expect(await authService.trySelfhostAdminBootstrapForUser(stranger.id)).toBeNull();
    expect(stranger.role).toBe('USER');
  });
});
