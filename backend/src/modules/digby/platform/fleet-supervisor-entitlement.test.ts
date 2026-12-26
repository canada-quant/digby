/**
 * fleet-supervisor-entitlement — unit tests.
 *
 * Pins the canonical authority shape: the Fleet Supervisor seat follows
 * `isAdminViewer` (ADMIN role), fails closed on unreadable callers, and always
 * refuses child accounts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = { user: { findUnique: jest.fn() } };
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import {
  userRowIsEntitled,
  isFleetSupervisorEntitledUser,
  isFleetSupervisorEntitledUserCached,
  clearEntitlementCache,
  getEntitlementCacheSize,
  ENTITLEMENT_CACHE_MAX_ENTRIES,
} from './fleet-supervisor-entitlement';

beforeEach(() => {
  jest.clearAllMocks();
  clearEntitlementCache();
});

describe('userRowIsEntitled (the canonical predicate, row-shaped)', () => {
  it('ADMIN role => entitled', () => {
    expect(userRowIsEntitled({ role: 'ADMIN', email: 'admin@example.test' })).toBe(true);
  });

  it('USER role => NOT entitled', () => {
    expect(userRowIsEntitled({ role: 'USER', email: 'someone@example.test' })).toBe(false);
  });

  it('null / undefined / missing role => NOT entitled (fail closed)', () => {
    expect(userRowIsEntitled(null)).toBe(false);
    expect(userRowIsEntitled(undefined)).toBe(false);
    expect(userRowIsEntitled({})).toBe(false);
  });

  it('case-insensitive role compare (isAdminViewer normalizes)', () => {
    expect(userRowIsEntitled({ role: 'admin' })).toBe(true);
  });
});

describe('isFleetSupervisorEntitledUser (userId-shaped, DB read)', () => {
  it('reads the row and follows the predicate', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', email: 'owner@example.test', isChild: false });
    expect(await isFleetSupervisorEntitledUser('u-1')).toBe(true);
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      select: { role: true, email: true, isChild: true },
    });
  });

  it('refuses a child account even when the role says ADMIN', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', email: 'owner@example.test', isChild: true });
    expect(await isFleetSupervisorEntitledUser('u-1')).toBe(false);
  });

  it('fails CLOSED on a prisma error', async () => {
    mockPrisma.user.findUnique.mockRejectedValue(new Error('db down'));
    expect(await isFleetSupervisorEntitledUser('u-1')).toBe(false);
  });

  it('fails CLOSED on a missing row', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);
    expect(await isFleetSupervisorEntitledUser('u-1')).toBe(false);
  });

  it('blank userId => false with NO db read', async () => {
    expect(await isFleetSupervisorEntitledUser('')).toBe(false);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });
});

describe('isFleetSupervisorEntitledUserCached — LRU-bounded cache', () => {
  it('caps cache size at ENTITLEMENT_CACHE_MAX_ENTRIES (2048) and evicts least-recently-used entries', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', email: 'owner@example.test', isChild: false });
    expect(ENTITLEMENT_CACHE_MAX_ENTRIES).toBe(2048);

    for (let i = 0; i < ENTITLEMENT_CACHE_MAX_ENTRIES; i++) {
      expect(await isFleetSupervisorEntitledUserCached(`u-${i}`)).toBe(true);
    }
    expect(getEntitlementCacheSize()).toBe(ENTITLEMENT_CACHE_MAX_ENTRIES);

    mockPrisma.user.findUnique.mockClear();
    expect(await isFleetSupervisorEntitledUserCached('u-0')).toBe(true);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();

    await isFleetSupervisorEntitledUserCached('u-new-1');
    await isFleetSupervisorEntitledUserCached('u-new-2');
    expect(getEntitlementCacheSize()).toBe(ENTITLEMENT_CACHE_MAX_ENTRIES);

    mockPrisma.user.findUnique.mockClear();
    await isFleetSupervisorEntitledUserCached('u-0');
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    await isFleetSupervisorEntitledUserCached('u-1');
    expect(mockPrisma.user.findUnique).toHaveBeenCalledTimes(1);
  });
});
