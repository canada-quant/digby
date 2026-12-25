/**
 * Phase 4 Consolidation — Unit tests for chat-posture-lock.ts
 * Pins:
 *  - withChatPostureLock takes FOR UPDATE on root Prisma client ($transaction + $queryRaw)
 *  - withChatPostureLock also takes FOR UPDATE when passed an already-open TransactionClient
 *    (which exposes $queryRaw without root $transaction) — never silently runs unlocked
 *  - withChatPostureLock falls back cleanly on unit-test mocks omitting $queryRaw
 *  - hasActiveShareLinkForChat({ strict: true }) propagates DB errors (fail-closed)
 *    while non-strict read projection degrades gracefully to false.
 */

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../chat-agent/ghost-runtime', () => ({ __esModule: true, ghostModeDisabled: () => false }));

import { hasActiveShareLinkForChat, withChatPostureLock } from './chat-posture-lock';

describe('withChatPostureLock', () => {
  it('opens a ReadCommitted interactive tx and locks crossmodel_chats FOR UPDATE on a root client', async () => {
    const calls: string[] = [];
    const tx = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, id: string) => {
        calls.push(`lock:${strings.join('?')}:${id}`);
        return [{ id }];
      }),
    };
    const rootClient = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (cb: any, opts: any) => {
        calls.push(`tx:${opts?.isolationLevel}`);
        return cb(tx);
      }),
    };

    const result = await withChatPostureLock('chat-1', async (innerTx, inRealTx) => {
      expect(innerTx).toBe(tx);
      expect(inRealTx).toBe(true);
      return 'ok';
    }, rootClient);

    expect(result).toBe('ok');
    expect(calls[0]).toBe('tx:ReadCommitted');
    expect(calls[1]).toContain('FOR NO KEY UPDATE');
    expect(calls[1]).toContain('chat-1');
  });

  it('locks FOR UPDATE directly when passed an already-open TransactionClient ($queryRaw without $transaction)', async () => {
    const txClient = {
      $queryRaw: jest.fn(async () => [{ id: 'chat-2' }]),
    };

    const result = await withChatPostureLock('chat-2', async (innerTx, inRealTx) => {
      expect(innerTx).toBe(txClient);
      expect(inRealTx).toBe(true);
      return 'locked-in-tx';
    }, txClient);

    expect(result).toBe('locked-in-tx');
    expect(txClient.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('falls back cleanly (inRealTx=false) on partial unit-test mocks without $queryRaw', async () => {
    const mockClient = { crossModelChat: { findUnique: jest.fn() } };
    const result = await withChatPostureLock('chat-3', async (innerTx, inRealTx) => {
      expect(innerTx).toBe(mockClient);
      expect(inRealTx).toBe(false);
      return 'mock-ok';
    }, mockClient);
    expect(result).toBe('mock-ok');
  });
});

describe('hasActiveShareLinkForChat', () => {
  it('propagates DB errors when strict: true (fail-closed) and degrades to false when non-strict', async () => {
    const failingClient = {
      chatShareLink: {
        findUnique: jest.fn(async () => {
          throw new Error('pg connection lost');
        }),
      },
    };

    await expect(hasActiveShareLinkForChat('chat-1', failingClient, { strict: true }))
      .rejects.toThrow('pg connection lost');
    await expect(hasActiveShareLinkForChat('chat-1', failingClient))
      .resolves.toBe(false);
  });

  it('returns true for active unexpired links and false for revoked or expired links', async () => {
    const activeClient = {
      chatShareLink: { findUnique: jest.fn(async () => ({ isActive: true, expiresAt: new Date(Date.now() + 60_000) })) },
    };
    const expiredClient = {
      chatShareLink: { findUnique: jest.fn(async () => ({ isActive: true, expiresAt: new Date(Date.now() - 1) })) },
    };
    const revokedClient = {
      chatShareLink: { findUnique: jest.fn(async () => ({ isActive: false, expiresAt: null })) },
    };

    expect(await hasActiveShareLinkForChat('c1', activeClient, { strict: true })).toBe(true);
    expect(await hasActiveShareLinkForChat('c1', expiredClient, { strict: true })).toBe(false);
    expect(await hasActiveShareLinkForChat('c1', revokedClient, { strict: true })).toBe(false);
  });
});
