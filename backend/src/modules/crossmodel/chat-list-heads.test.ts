/**
 * chat-list-heads.ts — the chat list reads message HEADS, never every message.
 *
 * Owner 2026-11-25: "why am i always waiting so long to load these chats even
 * though i just had them open a second ago". The list asked Prisma for a
 * nested `chatMessages: { take: 3 }`; Prisma applies a nested take in memory,
 * so the read pulled EVERY message of every listed chat. Measured locally on
 * an owner-shaped account (30 chats × 8,000 messages, real Postgres 16, the
 * real service): 2,134 ms and +1,720 MB of heap per call before; 42 ms and
 * +9 MB after, with byte-identical output on seven list shapes.
 *
 * These tests pin the READ SHAPE (what reaches the database), which is the
 * defect: a unit test cannot measure the heap, but it can refuse the query
 * that caused it.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../utils/logger', () => ({ __esModule: true, default: mockLogger }));

const mockPrisma: any = {
  crossModelChat: { findMany: jest.fn() },
  crossModelMessage: { findMany: jest.fn(), groupBy: jest.fn() },
  $queryRaw: jest.fn(),
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

import { LIST_PREVIEW_CHARS, chatListLeanDisabled, leanChatRows, messageCounts, newestMessageHeads } from './chat-list-heads';

/** The list's own select (crossmodel.service.ts listChats), reduced to what matters here. */
const ROW_SELECT = {
  id: true,
  title: true,
  updatedAt: true,
  _count: { select: { chatMessages: true } },
  chatMessages: {
    orderBy: { createdAt: 'desc' as const },
    take: 3,
    select: { id: true, content: true, createdAt: true, role: true, metadata: true },
  },
};

/** The text of a tagged-template call, with `$n` where each value went. */
const statementOf = (call: any[]): { sql: string; values: any[] } => {
  const [strings, ...values] = call;
  return { sql: (strings as string[]).reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), '').replace(/\s+/g, ' ').trim(), values };
};

const head = (id: string, chatId: string, at: string, extra: Record<string, unknown> = {}) => ({
  id, chatId, content: `text of ${id}`, createdAt: new Date(at), role: 'assistant', origin: null, ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.CHAT_LIST_LEAN_DISABLED;
  mockPrisma.crossModelMessage.groupBy.mockResolvedValue([]);
  mockPrisma.crossModelMessage.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw.mockResolvedValue([]);
});
afterAll(() => { delete process.env.CHAT_LIST_LEAN_DISABLED; });

describe('newestMessageHeads — the newest rows of each chat in ONE bounded statement', () => {
  it('asks once, per chat id, with a LIMIT inside the per-chat subquery — never an unbounded IN read', async () => {
    await newestMessageHeads(['c1', 'c2', 'c3'], 3);
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    const { sql, values } = statementOf(mockPrisma.$queryRaw.mock.calls[0]);
    // one row source per chat id, each bounded by its own LIMIT
    expect(sql).toMatch(/FROM unnest\(\$2::text\[\]\) AS c\("id"\) CROSS JOIN LATERAL \(/);
    expect(sql).toMatch(/WHERE "chatId" = c\."id" ORDER BY "createdAt" DESC LIMIT \$3::int \) m$/);
    expect(sql).not.toMatch(/"chatId" IN/i);
    expect(values).toEqual([LIST_PREVIEW_CHARS, ['c1', 'c2', 'c3'], 3]);
  });

  it('no message body leaves the database: 51 characters of content and only the metadata origin', async () => {
    await newestMessageHeads(['c1'], 3);
    const { sql } = statementOf(mockPrisma.$queryRaw.mock.calls[0]);
    expect(sql).toMatch(/left\(m\."content", \$1::int\) AS "content"/);
    expect(sql).toMatch(/m\."metadata"->>'origin' AS "origin"/);
    // the outer select never returns the whole content or the whole metadata
    const outer = sql.slice(0, sql.indexOf('FROM unnest'));
    expect(outer).not.toMatch(/m\."content"(?!, \$1)/);
    expect(outer).not.toMatch(/m\."metadata"(?!->>)/);
    expect(LIST_PREVIEW_CHARS).toBe(51); // 50 shown + one to know there is more
  });

  it('groups by chat, newest first, and carries the origin as the metadata the mapper reads', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      head('m2', 'c1', '2026-11-25T02:00:00Z'),
      head('m9', 'c2', '2026-11-25T01:00:00Z', { origin: 'schedule' }),
      head('m3', 'c1', '2026-11-25T03:00:00Z', { origin: 'session_status' }),
      head('m1', 'c1', '2026-11-25T01:00:00Z', { content: null }),
    ]);
    const heads = await newestMessageHeads(['c1', 'c2', 'c-empty'], 3);
    expect(heads.get('c1')!.map((m) => m.id)).toEqual(['m3', 'm2', 'm1']);
    expect(heads.get('c1')![0].metadata).toEqual({ origin: 'session_status' });
    expect(heads.get('c1')![1].metadata).toBeNull();
    expect(heads.get('c1')![2].content).toBe('');
    expect(heads.get('c2')![0]).toMatchObject({ id: 'm9', role: 'assistant', metadata: { origin: 'schedule' } });
    expect(heads.has('c-empty')).toBe(false); // a chat with no messages has no entry
  });

  it('a timestamp the driver returned as text is still a Date', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ ...head('m1', 'c1', '2026-11-25T01:00:00Z'), createdAt: '2026-11-25T01:00:00.000Z' }]);
    const heads = await newestMessageHeads(['c1'], 3);
    expect(heads.get('c1')![0].createdAt).toBeInstanceOf(Date);
    expect(heads.get('c1')![0].createdAt.toISOString()).toBe('2026-11-25T01:00:00.000Z');
  });

  it('asks nothing for no ids, asks once per distinct id, and keeps the per-chat limit sane', async () => {
    expect((await newestMessageHeads([], 3)).size).toBe(0);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    await newestMessageHeads(['c1', 'c1', '', 'c2'], 500);
    expect(statementOf(mockPrisma.$queryRaw.mock.calls[0]).values).toEqual([LIST_PREVIEW_CHARS, ['c1', 'c2'], 20]);
    await newestMessageHeads(['c1'], 0);
    expect(statementOf(mockPrisma.$queryRaw.mock.calls[1]).values[2]).toBe(1);
  });
});

describe('messageCounts — counted for the listed chats only', () => {
  it('one grouped count restricted to the ids (never the whole-table aggregate the relation count joined)', async () => {
    mockPrisma.crossModelMessage.groupBy.mockResolvedValue([{ chatId: 'c1', _count: { _all: 8000 } }]);
    const counts = await messageCounts(['c1', 'c2', 'c1']);
    expect(mockPrisma.crossModelMessage.groupBy).toHaveBeenCalledWith({ by: ['chatId'], where: { chatId: { in: ['c1', 'c2'] } }, _count: { _all: true } });
    expect(counts.get('c1')).toBe(8000);
    expect(counts.get('c2')).toBeUndefined();
    expect((await messageCounts([])).size).toBe(0);
  });
});

describe('leanChatRows — the chat rows, then their heads', () => {
  const PAGE = { where: { userId: 'u1' }, skip: 0, take: 30, orderBy: { updatedAt: 'desc' as const } };
  const plain = (id: string) => ({ id, title: `Chat ${id}`, updatedAt: new Date('2026-11-25T00:00:00Z') });

  it('REPRO: the chat read selects NO message relation — the nested take is what pulled every message', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([plain('c1'), plain('c2')]);
    await leanChatRows(PAGE, ROW_SELECT);
    expect(mockPrisma.crossModelChat.findMany).toHaveBeenCalledTimes(1);
    const read = mockPrisma.crossModelChat.findMany.mock.calls[0][0];
    expect(read.select.chatMessages).toBeUndefined();
    expect(read.select._count).toBeUndefined();
    expect(read.select).toEqual({ id: true, title: true, updatedAt: true });
    // paging and order are the caller's, untouched
    expect(read).toMatchObject({ where: PAGE.where, skip: 0, take: 30, orderBy: { updatedAt: 'desc' } });
    // and the messages are never read through the relation spec on the happy path
    expect(mockPrisma.crossModelMessage.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('returns the shape the full select returns: _count.chatMessages + chatMessages newest first', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([plain('c1'), plain('c2'), plain('c-empty')]);
    mockPrisma.crossModelMessage.groupBy.mockResolvedValue([{ chatId: 'c1', _count: { _all: 8000 } }, { chatId: 'c2', _count: { _all: 2 } }]);
    mockPrisma.$queryRaw.mockResolvedValue([head('m1', 'c1', '2026-11-25T01:00:00Z'), head('m2', 'c1', '2026-11-25T02:00:00Z'), head('m9', 'c2', '2026-11-25T01:30:00Z')]);
    const rows = await leanChatRows(PAGE, ROW_SELECT);
    expect(rows.map((r) => [r.id, r._count.chatMessages, r.chatMessages.map((m: any) => m.id)])).toEqual([
      ['c1', 8000, ['m2', 'm1']],
      ['c2', 2, ['m9']],
      ['c-empty', 0, []],
    ]);
    expect(rows[0].title).toBe('Chat c1'); // the chat's own columns ride along
    expect(statementOf(mockPrisma.$queryRaw.mock.calls[0]).values).toEqual([LIST_PREVIEW_CHARS, ['c1', 'c2', 'c-empty'], 3]);
  });

  it('an empty page asks for nothing else', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([]);
    expect(await leanChatRows(PAGE, ROW_SELECT)).toEqual([]);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelMessage.groupBy).not.toHaveBeenCalled();
  });

  it('second tier: the statement fails → one bounded read per chat with the select\'s own spec, logged', async () => {
    mockPrisma.crossModelChat.findMany.mockResolvedValue([plain('c1'), plain('c2')]);
    mockPrisma.$queryRaw.mockRejectedValue(new Error('syntax error at or near LATERAL'));
    const newest = { id: 'm1', content: 'full text', createdAt: new Date('2026-11-25T01:00:00Z'), role: 'assistant', metadata: { origin: 'hook', more: 1 } };
    mockPrisma.crossModelMessage.findMany.mockImplementation(async (args: any) => (args.where.chatId === 'c1' ? [newest] : []));
    const rows = await leanChatRows(PAGE, ROW_SELECT);
    expect(mockPrisma.crossModelMessage.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.crossModelMessage.findMany).toHaveBeenCalledWith({ where: { chatId: 'c1' }, ...ROW_SELECT.chatMessages });
    expect(rows[0].chatMessages).toEqual([newest]);
    expect(rows[1].chatMessages).toEqual([]);
    expect(mockPrisma.crossModelChat.findMany).toHaveBeenCalledTimes(1); // no full-select re-read
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('newest-rows statement failed — per-chat reads'));
  });

  it('second tier never opens more than 8 reads at once (a list of thousands must not take the whole pool)', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
    mockPrisma.crossModelChat.findMany.mockResolvedValue(ids.map(plain));
    mockPrisma.$queryRaw.mockRejectedValue(new Error('down'));
    let open = 0; let peak = 0;
    mockPrisma.crossModelMessage.findMany.mockImplementation(async () => {
      open += 1; peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 2));
      open -= 1;
      return [];
    });
    await leanChatRows(PAGE, ROW_SELECT);
    expect(mockPrisma.crossModelMessage.findMany).toHaveBeenCalledTimes(20);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('third tier: the count fails → the original full select, same paging — the list never fails because a fill did', async () => {
    const full = [{ ...plain('c1'), _count: { chatMessages: 5 }, chatMessages: [] }];
    mockPrisma.crossModelChat.findMany.mockResolvedValueOnce([plain('c1')]).mockResolvedValueOnce(full);
    mockPrisma.crossModelMessage.groupBy.mockRejectedValue(new Error('db hiccup'));
    const rows = await leanChatRows(PAGE, ROW_SELECT);
    expect(rows).toBe(full);
    const reread = mockPrisma.crossModelChat.findMany.mock.calls[1][0];
    expect(reread.select).toBe(ROW_SELECT);
    expect(reread).toMatchObject({ where: PAGE.where, skip: 0, take: 30, orderBy: { updatedAt: 'desc' } });
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('message fill failed — full-select re-read'));
  });

  it('a failed chat read is the caller\'s error (nothing to fall back to)', async () => {
    mockPrisma.crossModelChat.findMany.mockRejectedValue(new Error('connection refused'));
    await expect(leanChatRows(PAGE, ROW_SELECT)).rejects.toThrow('connection refused');
  });

  it('CHAT_LIST_LEAN_DISABLED=1: heads come from the per-chat reads, the statement is never sent', async () => {
    process.env.CHAT_LIST_LEAN_DISABLED = '1';
    expect(chatListLeanDisabled()).toBe(true);
    mockPrisma.crossModelChat.findMany.mockResolvedValue([plain('c1')]);
    await leanChatRows({ where: { id: { in: ['c1'] } } }, ROW_SELECT);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelMessage.findMany).toHaveBeenCalledWith({ where: { chatId: 'c1' }, ...ROW_SELECT.chatMessages });
    expect(mockLogger.warn).not.toHaveBeenCalled();
    delete process.env.CHAT_LIST_LEAN_DISABLED;
    expect(chatListLeanDisabled()).toBe(false);
  });
});
