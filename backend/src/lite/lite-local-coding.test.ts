/**
 * Digby Lite local-checkout coding (`digby code --local` / `digby acp`) tests:
 *  - `configuredLiteClientConcurrency` bounds & defaults (0..8, default 2)
 *  - `claimNextRun({ clientWorkspaceOnly: true })` filters SQL strictly to rows
 *    with `input->'clientWorkspace'` present (never claiming server Docker runs)
 */

jest.mock('../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test' },
  default: { NODE_ENV: 'test' },
}));
jest.mock('../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  connectRedis: jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockQueryRaw = jest.fn(async () => []);
jest.mock('../config/database', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(async (fn: any) => fn({ $queryRaw: mockQueryRaw, agentRun: { update: jest.fn() } })),
  },
}));

import { configuredLiteClientConcurrency } from '../worker';
import { claimNextRun } from '../modules/digby/coding/run-claim';

describe('Digby Lite local-checkout coding worker', () => {
  beforeEach(() => {
    mockQueryRaw.mockClear();
  });

  it('bounds LITE_CLIENT_CODING_CONCURRENCY to 0..8 with default 2', () => {
    expect(configuredLiteClientConcurrency({})).toBe(2);
    expect(configuredLiteClientConcurrency({ LITE_CLIENT_CODING_CONCURRENCY: '0' })).toBe(0);
    expect(configuredLiteClientConcurrency({ LITE_CLIENT_CODING_CONCURRENCY: '4' })).toBe(4);
    expect(configuredLiteClientConcurrency({ LITE_CLIENT_CODING_CONCURRENCY: '99' })).toBe(8);
    expect(configuredLiteClientConcurrency({ LITE_CLIENT_CODING_CONCURRENCY: '-3' })).toBe(2);
    expect(configuredLiteClientConcurrency({ LITE_CLIENT_CODING_CONCURRENCY: 'abc' })).toBe(2);
  });

  it('adds strict clientWorkspace SQL filter when claimNextRun runs with clientWorkspaceOnly: true', async () => {
    await claimNextRun('lite-worker', { clientWorkspaceOnly: true });
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const sqlStrings = (mockQueryRaw.mock.calls[0] as any[])[0]?.strings?.join(' ') ?? JSON.stringify(mockQueryRaw.mock.calls[0]);
    expect(sqlStrings).toContain("clientWorkspace");

    mockQueryRaw.mockClear();
    await claimNextRun('full-worker', { clientWorkspaceOnly: false });
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const fullSql = (mockQueryRaw.mock.calls[0] as any[])[0]?.strings?.join(' ') ?? JSON.stringify(mockQueryRaw.mock.calls[0]);
    expect(fullSql).not.toContain("clientWorkspace");
  });
});
