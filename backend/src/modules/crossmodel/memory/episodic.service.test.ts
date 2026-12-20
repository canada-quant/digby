/**
 * Tests for episodic.service.ts — past-conversation cue gate + block assembly.
 * Prisma / logger mocked; no DB required.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { $queryRawUnsafe: jest.fn() },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from '../../../config/database';
import {
  referencesPastConversation,
  buildEpisodicBlock,
  parseDateBound,
  extractFocusedSnippet,
  searchPastChats,
} from './episodic.service';
import { executeMemoryTool } from '../../digby/platform/memory-tools';

const mockedPrisma = prisma as unknown as { $queryRawUnsafe: jest.Mock };

beforeEach(() => jest.clearAllMocks());

describe('referencesPastConversation', () => {
  test.each([
    'what did we discuss last week about the boat engine?',
    'you told me a lighthouse fact before',
    'like we discussed earlier, continue the plan',
    'in a previous chat you gave me a recipe',
    'remember when we went over the budget?',
    'pick up where we left off',
    'What did you tell me about HNSW indexes?',
  ])('cues fire: %s', msg => {
    expect(referencesPastConversation(msg)).toBe(true);
  });

  test.each([
    'what is the tallest lighthouse in Canada?',
    'write me a poem about the sea',
    'my last name is Smith', // "last" alone is not a cue
    'this chat is great',
    'lets talk about conversations in general',
  ])('no cue: %s', msg => {
    expect(referencesPastConversation(msg)).toBe(false);
  });
});

describe('buildEpisodicBlock', () => {
  test('returns empty without a cue — no DB query', async () => {
    const block = await buildEpisodicBlock('u1', 'what is 2+2?', null);
    expect(block).toBe('');
    expect(mockedPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test('formats top hits, one per chat, most-relevant first', async () => {
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([
      { chatId: 'c1', chatTitle: 'Boat repairs', role: 'assistant', content: 'The engine needs a new impeller before spring.', createdAt: new Date('2026-07-01'), rank: 0.9 },
      { chatId: 'c1', chatTitle: 'Boat repairs', role: 'user', content: 'dup chat hit', createdAt: new Date('2026-07-01'), rank: 0.8 },
      { chatId: 'c2', chatTitle: 'Budget', role: 'user', content: 'We planned 2k for the boat.', createdAt: new Date('2026-06-20'), rank: 0.5 },
    ]);
    const block = await buildEpisodicBlock('u1', 'what did we discuss about the boat engine?', 'current-chat');
    expect(block).toContain('[RELATED PAST CONVERSATIONS');
    expect(block).toContain('Boat repairs');
    expect(block).toContain('impeller');
    expect(block).toContain('Budget');
    expect(block).not.toContain('dup chat hit'); // one snippet per chat
    // excludeChatId is passed through to the query params
    expect(mockedPrisma.$queryRawUnsafe.mock.calls[0].slice(1)).toContain('current-chat');
  });

  test('SUP-2: a named agent\'s conversation is never a plain chat\'s episodic source (the FTS leg excludes agent chats)', async () => {
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([]);
    await buildEpisodicBlock('u1', 'what did we discuss about invoices?', 'current-chat');
    const sql = String(mockedPrisma.$queryRawUnsafe.mock.calls[0][0]);
    expect(sql).toContain('c."namedAgentId" IS NULL');
    expect(sql).toContain('c."archivedAt" IS NULL');
  });

  test('returns empty on zero hits and on DB failure', async () => {
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([]);
    expect(await buildEpisodicBlock('u1', 'what did we discuss before?', null)).toBe('');

    mockedPrisma.$queryRawUnsafe.mockRejectedValue(new Error('db down'));
    expect(await buildEpisodicBlock('u1', 'what did we discuss before?', null)).toBe('');
  });
});

describe('Option A — Structured SQL-backed message history query (searchPastChats + recall_past_chats)', () => {
  test('parseDateBound parses YYYY-MM-DD start/end-of-day and ISO timestamps cleanly', () => {
    expect(parseDateBound('2026-11-20', false)?.toISOString()).toBe('2026-11-20T00:00:00.000Z');
    expect(parseDateBound('2026-11-20', true)?.toISOString()).toBe('2026-11-20T23:59:59.999Z');
    expect(parseDateBound('2026-11-20T14:30:00Z', true)?.toISOString()).toBe('2026-11-20T14:30:00.000Z');
    expect(parseDateBound('not-a-date', false)).toBeNull();
    expect(parseDateBound('', false)).toBeNull();
  });

  test('extractFocusedSnippet centers around exactPhrase deep in long messages', () => {
    const longMsg = `${'alpha '.repeat(80)}Acadian Sturgeon Black Label $107.70 CAD${' omega'.repeat(80)}`;
    const snip = extractFocusedSnippet(longMsg, '$107.70', 120);
    expect(snip).toContain('$107.70');
    expect(snip.startsWith('…')).toBe(true);
    expect(snip.endsWith('…')).toBe(true);
  });

  test('supports query-less exactPhrase + dateRange + role + chatTitle + oldest + message-level pagination with strict tenant SQL isolation', async () => {
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([
      {
        messageId: 'm1',
        chatId: 'c1',
        chatTitle: 'Holiday Caviar',
        role: 'user',
        content: 'Can we check $107.70 CAD for Acadian Sturgeon?',
        createdAt: new Date('2026-11-22T15:00:00Z'),
        rank: 0,
      },
      {
        messageId: 'm2',
        chatId: 'c1',
        chatTitle: 'Holiday Caviar',
        role: 'user',
        content: 'Also confirm $107.70 shipping threshold.',
        createdAt: new Date('2026-11-23T15:00:00Z'),
        rank: 0,
      },
    ]);

    const hits = await searchPastChats({
      userId: 'user-breanne',
      exactPhrase: '$107.70',
      dateFrom: '2026-11-20',
      dateTo: '2026-11-30',
      role: 'user',
      chatTitle: 'caviar',
      sortBy: 'oldest',
      dedupeByChat: false,
      limit: 10,
      offset: 2,
    });

    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      messageId: 'm1',
      chatId: 'c1',
      role: 'user',
      source: 'transcript',
      date: '2026-11-22',
      timestamp: '2026-11-22T15:00:00.000Z',
    });
    expect(hits[1].messageId).toBe('m2'); // dedupeByChat: false preserves multiple messages from the same chat

    const [sql, ...params] = mockedPrisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('c."userId" = $1');
    expect(sql).toContain('c."namedAgentId" IS NULL');
    expect(sql).toContain('c."archivedAt" IS NULL');
    expect(sql).toContain('m.role =');
    expect(sql).toContain('m."createdAt" >=');
    expect(sql).toContain('m."createdAt" <=');
    expect(sql).toContain('STRPOS(LOWER(COALESCE(c.title, \'\')), LOWER(');
    expect(sql).toContain('STRPOS(LOWER(m.content), LOWER(');
    expect(sql).toContain('ORDER BY m."createdAt" ASC');
    expect(sql).toContain('OFFSET ');
    expect(params[0]).toBe('user-breanne');
    expect(params).toContain('user');
    expect(params).toContain('caviar');
    expect(params).toContain('$107.70');
  });

  test('recall_past_chats tool accepts date-only browse without query and rejects malformed dates', async () => {
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([
      {
        messageId: 'm9',
        chatId: 'c9',
        chatTitle: 'Pantry',
        role: 'user',
        content: 'Help me organize my pantry',
        createdAt: new Date('2026-11-28T10:00:00Z'),
        rank: 0,
      },
    ]);
    const ctx: any = { userId: 'u1', sessionId: 'c-cur' };
    const bad = JSON.parse(await executeMemoryTool(ctx, 'recall_past_chats', { dateFrom: 'yesterday-ish' }, { platform: {} }));
    expect(bad).toMatchObject({ ok: false, reason: 'invalid' });

    const ok = JSON.parse(
      await executeMemoryTool(ctx, 'recall_past_chats', { dateFrom: '2026-11-20', dateTo: '2026-12-01', role: 'user', dedupeByChat: false }, { platform: {} }),
    );
    expect(ok).toMatchObject({ ok: true, count: 1, role: 'user', dateFrom: '2026-11-20', dateTo: '2026-12-01' });
    expect(ok.results[0].messageId).toBe('m9');
  });
});
