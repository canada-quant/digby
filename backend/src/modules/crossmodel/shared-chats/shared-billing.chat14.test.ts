/**
 * CHAT-14 — per-message usage attribution: a run a PARTICIPANT started in
 * someone else's shared chat bills to the participant.
 *
 * Digby tracks usage per user in three places, and each now reads the
 * server-written `billUserId` stamp before the chat owner:
 *  - the turn's run_spend row (loop_metrics.meta.billUserId — stampMeta);
 *  - the spend attribution SQL (visitor-analytics resolveSpendSql) that the
 *    lifetime spend cap and the admin "Users & traffic" cost table share;
 *  - the per-org token meters (turn-spend recordTurnOrgTokens).
 * The message quota / spend-cap ADMISSION (guardOrgSend) already ran on the
 * sender at the send seam, and the deep-research quota reserves the sender's.
 * Plus: the chat-scoped file tools never reach another chat's files.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockPrisma: any = { crossModelChat: { findUnique: jest.fn(async () => ({ userId: 'olivia' })) } };
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
const mockRecordRunSpend = jest.fn();
jest.mock('../../digby/platform/loop-metrics.service', () => ({ recordRunSpend: (...a: any[]) => mockRecordRunSpend(...a) }));
const mockOrgFor = jest.fn(async (userId: string) => ({ id: `org-of-${userId}` }));
const mockRecordOrgTokens = jest.fn(async () => undefined);
jest.mock('../org/org-quota.service', () => ({ orgForUser: (u: string) => mockOrgFor(u), recordOrgTokens: (...a: any[]) => (mockRecordOrgTokens as any)(...a) }));

import { createTurnUsageLedger } from '../../digby/chat-agent/turn-spend';
import { resolveSpendSql } from '../visitors/visitor-analytics.service';
import { chatFileToolsFor } from './chat-file-tools';

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** One turn: the lead records usage, then the turn closes its hold (the settle writes the meters). */
function settleOneTurn(stamp: any, prompt: number, completion: number) {
  const ledger = createTurnUsageLedger({ sessionId: 'chat-shared', stamp: () => stamp });
  ledger.record('lead', 'kimi-k3', { promptTokens: prompt, completionTokens: completion, estimated: false });
  ledger.close();
}

describe('the org token meters bill the participant', () => {
  it('a participant turn meters onto the participant\'s org; an owner turn onto the owner\'s', async () => {
    settleOneTurn({ profile: 'chat', billUserId: 'ana' }, 1000, 200);
    await flush();
    expect(mockRecordRunSpend).toHaveBeenCalledWith(expect.any(String), 'chat-shared', expect.anything(), expect.objectContaining({ billUserId: 'ana' }));
    expect(mockOrgFor).toHaveBeenCalledWith('ana');
    expect(mockRecordOrgTokens).toHaveBeenCalledWith('org-of-ana', 'kimi-k3', 1000, 200);

    jest.clearAllMocks();
    settleOneTurn({ profile: 'chat' }, 10, 2);
    await flush();
    expect(mockOrgFor).toHaveBeenCalledWith('olivia');
  });
});

describe('the spend attribution SQL reads billUserId before the chat owner', () => {
  it('a real chat row bills meta.billUserId when present, else the owner', () => {
    const p = { add: (v: unknown) => `$${String(v).length}` } as any;
    const sql = resolveSpendSql(p, new Date(0), new Date());
    expect(sql).toContain(`COALESCE(CASE WHEN c."userId" IS NOT NULL THEN NULLIF(lm."meta"->>'billUserId', '') END, c."userId", ve."visitorId", '') AS sid`);
  });
});

describe('chat-scoped file tools', () => {
  const rows = [{ id: 'f1', filename: 'notes.md', mimeType: 'text/markdown', sizeBytes: 5, createdAt: new Date() }];
  const deps = {
    listFiles: jest.fn(async (chatId: string) => (chatId === 'chat-a' ? rows : [])),
    readFile: jest.fn(async (chatId: string, id: string) => {
      if (chatId !== 'chat-a') return null; // scoped by chat in the query
      if (id === 'f1') return { id, filename: 'notes.md', mimeType: 'text/markdown', sizeBytes: 5, data: Buffer.from('x'.repeat(45_000)) };
      if (id === 'img') return { id, filename: 'photo.png', mimeType: 'image/png', sizeBytes: 3, data: Buffer.from([1, 2, 3]) };
      return null;
    }),
    extractText: jest.fn(async () => null),
  };

  it('lists and reads only this chat\'s files, paged', async () => {
    const [list, read] = chatFileToolsFor('chat-a', deps);
    expect(await list.execute({})).toContain('notes.md (text/markdown, 5 B) — file id: f1');
    const first = await read.execute({ fileId: 'f1' });
    expect(first).toContain('characters 0–40000 of 45000');
    expect(first).toContain('call read_chat_file with offset 40000');
    expect(await read.execute({ fileId: 'f1', offset: 40_000 })).toContain('characters 40000–45000 of 45000');
    expect(await read.execute({ fileId: 'img' })).toContain('cannot be read as text');
    expect(await read.execute({ fileId: 'f1', offset: -1 })).toContain('offset must be an integer');
  });

  it('a file id from another chat reads as unknown', async () => {
    const [, read] = chatFileToolsFor('chat-b', deps);
    expect(await read.execute({ fileId: 'f1' })).toContain('No file with id f1 is attached in this conversation');
    expect(deps.readFile).toHaveBeenLastCalledWith('chat-b', 'f1');
  });
});

