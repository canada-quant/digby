/**
 * view/admin-cache — "is this user an admin?" for prompt builders that hold a
 * user id but no request. It decides who may be told which models run Digby
 * (chat-agent/disclosure-rule.ts), so it must FAIL CLOSED: an unknown answer
 * is "not an admin", never the reverse.
 */
const mockFindUnique: jest.Mock = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { user: { findUnique: (...a: any[]) => mockFindUnique(...a) } },
}));

import { __resetAdminCacheForTests, isAdminUserCached } from './admin-cache';

beforeEach(() => { mockFindUnique.mockReset(); __resetAdminCacheForTests(); });

describe('isAdminUserCached', () => {
  it('is true only for the ADMIN role', async () => {
    mockFindUnique.mockResolvedValueOnce({ role: 'ADMIN' });
    expect(await isAdminUserCached('admin-1')).toBe(true);
    mockFindUnique.mockResolvedValueOnce({ role: 'USER' });
    expect(await isAdminUserCached('user-1')).toBe(false);
    mockFindUnique.mockResolvedValueOnce(null);
    expect(await isAdminUserCached('gone-1')).toBe(false);
    expect(mockFindUnique).toHaveBeenCalledWith({ where: { id: 'admin-1' }, select: { role: true } });
  });

  it('a guest (no id) is never an admin and costs no read', async () => {
    expect(await isAdminUserCached(null)).toBe(false);
    expect(await isAdminUserCached(undefined)).toBe(false);
    expect(await isAdminUserCached('')).toBe(false);
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('FAILS CLOSED on a read error — and does not cache the failure', async () => {
    mockFindUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await isAdminUserCached('admin-1')).toBe(false);
    mockFindUnique.mockResolvedValueOnce({ role: 'ADMIN' });
    expect(await isAdminUserCached('admin-1')).toBe(true);
  });

  it('caches an answer for a minute, then reads again (a demoted admin stops being one)', async () => {
    const t0 = 1_800_000_000_000;
    mockFindUnique.mockResolvedValue({ role: 'ADMIN' });
    expect(await isAdminUserCached('admin-1', t0)).toBe(true);
    expect(await isAdminUserCached('admin-1', t0 + 30_000)).toBe(true);
    expect(mockFindUnique).toHaveBeenCalledTimes(1);
    mockFindUnique.mockResolvedValue({ role: 'USER' });
    expect(await isAdminUserCached('admin-1', t0 + 61_000)).toBe(false);
    expect(mockFindUnique).toHaveBeenCalledTimes(2);
  });
});
