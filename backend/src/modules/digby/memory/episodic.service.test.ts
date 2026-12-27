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
jest.mock('../rag.service', () => {
  const actual = jest.requireActual('./embed-cache-store');
  return {
    __esModule: true,
    embeddingsBackendConfigured: jest.fn(async () => true),
    embedTexts: jest.fn(async () => [[0.1, 0.2, 0.3]]),
    embedQueryWithCacheInfo: (q: string, _provider?: string, opts?: { ghostMode?: boolean; skipFetchOnMiss?: boolean }) =>
      actual.embedWithSharedCache('test-spec', q, async () => [0.1, 0.2, 0.3], opts),
    rerankTexts: jest.fn(async () => null),
    __clearQueryEmbedCoalesceCacheForTests: () => actual.clearEmbedCacheL1(),
  };
});

import prisma from '../../../config/database';
import {
  referencesPastConversation,
  buildEpisodicBlock,
  parseDateBound,
  extractFocusedSnippet,
  searchPastChats,
  searchPastChatsWithMeta,
  scrollPastChatMessages,
  isSearchEchoMessage,
  isAutomatedRecallHit,
  demoteAutomatedRecallHits,
  redactRecallText,
  resolveAnchorIndexWithSnap,
} from './episodic.service';
import { executeMemoryTool } from '../platform/memory-tools';
import { clearEmbedCacheL1, registerEmbedCacheStore } from './embed-cache-store';
import { __resetMemoryTablesForTests } from './unified-memory.service';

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

describe('Wave 3B — 5-shape recall_past_chats, echo suppression, schedule demotion, AND→OR relaxation & redact-before-window', () => {
  test('redact-before-window prevents snippet boundaries from splitting a secret token prefix', () => {
    const secret = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('');
    // Place the secret so a post-crop window centered on "MARKER" (start = idx - 36) would
    // slice right past "ghp_", leaking the raw suffix if redaction ran after windowing.
    const content = `${'pad '.repeat(40)}${secret} MARKER value ${'tail '.repeat(40)}`;
    const snippet = extractFocusedSnippet(content, 'MARKER', 120);
    expect(snippet).toContain('MARKER');
    expect(snippet).not.toContain('A1b2C3d4E5f6');
    expect(snippet).not.toContain('M3n4O5p6');
    expect(snippet).not.toContain('ghp_');
    expect(redactRecallText(`use https://bob:superSecret1@example.test and ${secret}`)).not.toContain('superSecret1');
  });

  test('isSearchEchoMessage suppresses recall-only assistant rows while keeping real-work assistant rows', () => {
    expect(
      isSearchEchoMessage({
        role: 'assistant',
        parts: [
          { type: 'tool_call', name: 'recall_past_chats' },
          { type: 'tool_call', name: 'search_memory' },
        ],
      }),
    ).toBe(true);
    expect(
      isSearchEchoMessage({
        role: 'assistant',
        tool_calls: [{ function: { name: 'query_knowledge_graph' } }],
      }),
    ).toBe(true);
    // Mixed recall + real work tool -> NOT an echo
    expect(
      isSearchEchoMessage({
        role: 'assistant',
        parts: [
          { type: 'tool_call', name: 'recall_past_chats' },
          { type: 'tool_call', name: 'edit_file' },
        ],
      }),
    ).toBe(false);
    // Plain assistant text or user message -> NOT an echo
    expect(isSearchEchoMessage({ role: 'assistant', parts: [] })).toBe(false);
    expect(isSearchEchoMessage({ role: 'user', parts: [{ type: 'tool_call', name: 'recall_past_chats' }] })).toBe(false);
  });

  test('demoteAutomatedRecallHits ranks interactive human chats ahead of scheduled/cron chats without dropping cron hits', () => {
    const rows = [
      { chatId: 'cron-1', isScheduled: true, content: 'Daily digest check' },
      { chatId: 'cron-2', metadata: { origin: 'cron' }, content: 'Hourly status' },
      { chatId: 'human-1', isScheduled: false, content: 'User budget discussion' },
      { chatId: 'human-2', metadata: { origin: 'web' }, content: 'User travel plan' },
    ];
    expect(isAutomatedRecallHit(rows[0])).toBe(true);
    expect(isAutomatedRecallHit(rows[1])).toBe(true);
    expect(isAutomatedRecallHit(rows[2])).toBe(false);
    const ordered = demoteAutomatedRecallHits(rows);
    expect(ordered.map((r) => r.chatId)).toEqual(['human-1', 'human-2', 'cron-1', 'cron-2']);
  });

  test('searchPastChatsWithMeta suppresses echoes, demotes scheduled chats, and performs single-step AND→OR relaxation', async () => {
    // First SQL call (strict AND) returns only a search-echo row -> 0 surviving hits -> triggers single OR retry!
    mockedPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        {
          messageId: 'echo-1',
          chatId: 'c-echo',
          chatTitle: 'Prior lookup',
          role: 'assistant',
          content: 'Looking up kamloops colocation',
          parts: [{ type: 'tool_call', name: 'recall_past_chats' }],
          createdAt: new Date('2026-12-02T10:00:00Z'),
          isScheduled: false,
          rank: 0.99,
        },
      ])
      .mockResolvedValueOnce([
        {
          messageId: 'm-cron',
          chatId: 'c-cron',
          chatTitle: 'Nightly Kamloops Health',
          role: 'assistant',
          content: 'Scheduled check on Kamloops node',
          createdAt: new Date('2026-12-03T04:00:00Z'),
          isScheduled: true,
          rank: 0.95,
        },
        {
          messageId: 'm-human',
          chatId: 'c-human',
          chatTitle: 'Kamloops Facility Plan',
          role: 'user',
          content: 'Let us confirm the Kamloops colocation rack schedule',
          createdAt: new Date('2026-12-01T18:00:00Z'),
          isScheduled: false,
          rank: 0.6,
        },
      ]);

    const res = await searchPastChatsWithMeta({
      userId: 'u1',
      query: 'Kamloops colocation',
      limit: 5,
    });

    expect(mockedPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    // Pass 1 used AND (&); Pass 2 relaxed to OR (|)
    expect(mockedPrisma.$queryRawUnsafe.mock.calls[0]).toContain('kamloops & colocation');
    expect(mockedPrisma.$queryRawUnsafe.mock.calls[1]).toContain('kamloops | colocation');
    expect(res.queryRelaxed).toBe(true);
    expect(res.suppressedEchoes).toBe(1);
    // Human interactive chat ranks BEFORE higher-BM25 scheduled cron chat
    expect(res.hits.map((h) => h.chatId)).toEqual(['c-human', 'c-cron']);
    expect(res.hits[1].automated).toBe(true);
  });

  test('scrollPastChatMessages supports ±window anchored scroll and nearest-anchor snapping when exact ID was compacted/deleted', async () => {
    const timeline = Array.from({ length: 12 }, (_, i) => ({
      messageId: `msg-${100 + i * 10}`,
      chatId: 'chat-scroll',
      chatTitle: 'Release Debrief',
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: i === 6 ? `Secret check ${['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('')} marker` : `Message ${i}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 10, i, 0)),
      rank: 0,
    }));
    mockedPrisma.$queryRawUnsafe.mockResolvedValue(timeline);

    // Exact anchor with window=2 -> 5 messages (idx 4..8), anchor at idx 6, secret redacted!
    const exact = await scrollPastChatMessages({
      userId: 'u1',
      chatId: 'chat-scroll',
      aroundMessageId: 'msg-160',
      window: 2,
    });
    expect(exact.ok).toBe(true);
    expect(exact.snapped).toBe(false);
    expect(exact.anchorMessageId).toBe('msg-160');
    expect(exact.messages).toHaveLength(5);
    expect(exact.messagesBefore).toBe(4);
    expect(exact.messagesAfter).toBe(3);
    const anchorMsg = exact.messages.find((m) => m.anchor);
    expect(anchorMsg?.messageId).toBe('msg-160');
    expect(anchorMsg?.content).not.toContain('ghp_');

    // Missing/compacted anchor ID snaps by timestamp or numeric proximity
    const snapped = await scrollPastChatMessages({
      userId: 'u1',
      chatId: 'chat-scroll',
      aroundMessageId: 'msg-163',
      window: 2,
    });
    expect(snapped.ok).toBe(true);
    expect(snapped.snapped).toBe(true);
    expect(snapped.anchorMessageId).toBe('msg-160');
    expect(snapped.warning).toContain('compacted or deleted');

    // Explicit timestamp snap check
    expect(
      resolveAnchorIndexWithSnap(
        timeline.map((r) => ({ messageId: r.messageId, createdAt: r.createdAt })),
        'deleted-uuid-xyz',
        '2026-12-01T10:08:10Z',
      ),
    ).toEqual({ index: 8, snapped: true });

    // Tool-level scroll invocation via executeMemoryTool
    const toolOut = JSON.parse(
      await executeMemoryTool(
        { userId: 'u1', sessionId: 'c-cur' } as any,
        'recall_past_chats',
        { chatId: 'chat-scroll', aroundMessageId: 'msg-160', window: 2 },
        { platform: {} },
      ),
    );
    expect(toolOut).toMatchObject({
      ok: true,
      mode: 'scroll',
      chatId: 'chat-scroll',
      anchorMessageId: 'msg-160',
      snapped: false,
      count: 5,
    });
  });

  it('buildEpisodicBlock collapses whitespace without stripping the letter s', async () => {
    const { buildEpisodicBlock } = await import('./episodic.service');
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([
      {
        messageId: 'msg-s1',
        chatId: 'chat-s1',
        chatTitle: 'Session Status',
        role: 'user',
        content: 'Discuss\n  servers   and   secrets   across   systems',
        createdAt: new Date(Date.UTC(2026, 11, 10, 12, 0, 0)),
        rank: 0.9,
      },
    ]);
    const block = await buildEpisodicBlock('u1', 'remember what we discussed about servers yesterday', null);
    expect(block).toContain('Discuss servers and secrets across systems');
    expect(block).not.toContain('Di cu');
  });

  test('ghostMode: true bypasses shared L2 Redis embedding cache on buildEpisodicBlock and searchPastChatsWithMeta (0 L2 get/set calls)', async () => {
    const l2Get = jest.fn(async () => null);
    const l2Set = jest.fn(async () => undefined);
    registerEmbedCacheStore({ get: l2Get, set: l2Set });
    clearEmbedCacheL1();
    __resetMemoryTablesForTests();
    (prisma as any).$executeRawUnsafe = jest.fn(async () => 0);
    mockedPrisma.$queryRawUnsafe.mockResolvedValue([]);
    try {
      await buildEpisodicBlock(
        'u1',
        'what did we discuss last week about confidential medical notes?',
        'ghost-chat-1',
        { ghostMode: true, neuralReferencesPast: true },
      );
      await searchPastChatsWithMeta({
        userId: 'u1',
        query: 'confidential medical notes',
        ghostMode: true,
      });
      expect(l2Get).not.toHaveBeenCalled();
      expect(l2Set).not.toHaveBeenCalled();

      // Discriminating control: non-ghost turn referencing past chats DOES consult & populate L2.
      await buildEpisodicBlock(
        'u1',
        'what did we discuss last week about public garden plans?',
        'normal-chat-1',
        { ghostMode: false, neuralReferencesPast: true },
      );
      expect(l2Get).toHaveBeenCalled();
      expect(l2Set).toHaveBeenCalled();
    } finally {
      delete (prisma as any).$executeRawUnsafe;
      __resetMemoryTablesForTests();
      registerEmbedCacheStore(null);
      clearEmbedCacheL1();
    }
  });
});
