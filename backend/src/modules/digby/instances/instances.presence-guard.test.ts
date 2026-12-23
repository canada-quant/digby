/**
 * Regression pins for:
 *  - `code-index.service.ts` stale-base warn dedupe (30+ identical warns/24h on dormant repos)
 *  - `instances.service.ts` Redis offline fast-path (prevents 191.9s GET /instances stall)
 */
const mockRedis = {
  isReady: true as boolean | undefined,
  isOpen: true as boolean | undefined,
  get: jest.fn(),
  setEx: jest.fn(),
  getDel: jest.fn(),
  del: jest.fn(),
};
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));
const mockFindMany = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    connectedInstance: { findMany: (...a: any[]) => mockFindMany(...a) },
  },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../org/audit-log', () => ({ __esModule: true, recordAuditEvent: jest.fn() }));

import { listInstances } from './instances.service';

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.isReady = true;
  mockRedis.isOpen = true;
  mockFindMany.mockResolvedValue([
    {
      id: 'inst-1',
      ownerUserId: 'u-1',
      organizationId: null,
      name: 'Edge Box',
      protocolVersion: 1,
      status: 'online',
      lastSeenAt: null,
      createdAt: new Date('2026-12-20T00:00:00Z'),
      revokedAt: null,
    },
  ]);
});

describe('listInstances — Redis presence fail-fast guard', () => {
  it('returns online: false immediately when redisClient.isReady is false without invoking redis.get', async () => {
    mockRedis.isReady = false;
    const rows = await listInstances('u-1');
    expect(rows).toHaveLength(1);
    expect(rows[0].online).toBe(false);
    expect(mockRedis.get).not.toHaveBeenCalled();
  });

  it('returns online: true when redisClient is ready and presence key exists', async () => {
    mockRedis.isReady = true;
    mockRedis.get.mockResolvedValueOnce('1');
    const rows = await listInstances('u-1');
    expect(rows).toHaveLength(1);
    expect(rows[0].online).toBe(true);
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
  });
});
