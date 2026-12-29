/**
 * Unit tests for Phase 1 Card-to-Chat (`finding-chat.service.ts`):
 *   - dedicated 1-chat-per-card creation with pre-loaded briefing + followUps chips
 *   - idempotent reuse of an existing live threadChatId
 *   - clean recreation when the previously linked chat was deleted/archived
 *   - owner tenancy enforcement (404 for another user's finding)
 *   - untrusted-content framing + secret scrubbing in model context blocks
 */

const mockPrisma: any = {
  namedAgentFinding: {
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  crossModelChat: {
    findFirst: jest.fn(),
  },
  crossModelMessage: {
    create: jest.fn(),
  },
};

const mockStore = new Map<string, any>();

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join(':')}:${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, val: any) => {
    mockStore.set(`${ns.join(':')}:${key}`, val);
  }),
}));

import {
  FINDING_CONTEXT_MESSAGE_KIND,
  buildFindingBriefingMarkdown,
  buildFindingModelContextBlock,
  buildFindingStarters,
  buildGmailFallbackQuery,
  loadFindingChatContextBlock,
  openOrCreateFindingChat,
} from './finding-chat.service';

const USER = 'user-paul';
const FINDING_ID = '123e4567-e89b-12d3-a456-426614174011';

function sampleFinding(overrides: Record<string, unknown> = {}) {
  return {
    id: FINDING_ID,
    ownerId: USER,
    agentId: 'agent-1',
    kind: 'deadline',
    status: 'open',
    source: 'gmail',
    sourceId: 't_abc123',
    title: 'Chanel Souplissimo sourcing — vendor replied; decide whether to buy',
    summary: 'Madison Avenue Couture (Miguel) replied to your sourcing request for the Souplissimo Maxi in black.',
    dueAt: new Date('2026-12-10T18:00:00.000Z'),
    action: {
      checklist: [
        'Read Miguel\'s reply on pricing, availability and shipping to Canada',
        'Confirm total cost, duties/shipping and delivery timeline',
      ],
      link: 'https://mail.google.com/mail/u/0/#inbox/msg1',
      sourceMeta: {
        messageId: 'msg-miguel-1',
        subject: 'Re: Chanel Souplissimo Maxi sourcing',
        from: 'Miguel <miguel@example.com>',
      },
    },
    agent: { name: 'Morning Ops Briefing', emoji: null, description: null, homeChatId: 'chat-briefing' },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockPrisma.namedAgentFinding.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.crossModelMessage.create.mockResolvedValue({ id: 'msg-seed-1' });
});

describe('finding-chat.service', () => {
  it('creates a dedicated chat seeded with full card briefing, starter chips, and hydrated source context', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce(sampleFinding());
    const createChat = jest.fn(async (_uid: string, title: string) => ({ id: 'chat-card-1', title }));
    const hydrateSource = jest.fn(async () => ({
      source: 'gmail',
      excerpt: 'Hi Paul, the Souplissimo Maxi in black caviar is $7,850 USD plus $120 FedEx insured shipping to Canada.',
      from: 'Miguel <miguel@example.com>',
      subject: 'Re: Chanel Souplissimo Maxi sourcing',
      messageId: 'msg-miguel-1',
    }));

    const res = await openOrCreateFindingChat(USER, FINDING_ID, {
      createChat,
      hydrateSource,
      now: () => new Date('2026-12-07T23:00:00.000Z'),
    });

    expect(res).toMatchObject({
      chatId: 'chat-card-1',
      created: true,
      findingId: FINDING_ID,
      hydrated: true,
    });
    expect(createChat).toHaveBeenCalledWith(USER, 'Chanel Souplissimo sourcing — vendor replied; decide whether to buy');
    expect(mockPrisma.crossModelMessage.create).toHaveBeenCalledTimes(1);
    const seedArg = mockPrisma.crossModelMessage.create.mock.calls[0][0].data;
    expect(seedArg.chatId).toBe('chat-card-1');
    expect(seedArg.role).toBe('assistant');
    expect(seedArg.content).toContain('Chanel Souplissimo sourcing');
    expect(seedArg.content).toContain('Full Gmail context is loaded');
    expect(seedArg.metadata.kind).toBe(FINDING_CONTEXT_MESSAGE_KIND);
    expect(seedArg.metadata.findingContext.findingId).toBe(FINDING_ID);
    expect(seedArg.metadata.followUps).toHaveLength(3);

    // Persists threadChatId into finding.action while preserving existing action keys
    expect(mockPrisma.namedAgentFinding.updateMany).toHaveBeenCalledWith({
      where: { id: FINDING_ID, ownerId: USER },
      data: {
        action: expect.objectContaining({
          threadChatId: 'chat-card-1',
          link: 'https://mail.google.com/mail/u/0/#inbox/msg1',
        }),
      },
    });

    // Context block loads for the owner and wraps hydrated mail in untrusted delimiters
    const modelBlock = await loadFindingChatContextBlock(USER, 'chat-card-1');
    expect(modelBlock).toContain('FOCUSED CARD CONTEXT');
    expect(modelBlock).toContain('BEGIN RETRIEVED CONTENT (UNTRUSTED EXTERNAL CONTENT');
    expect(modelBlock).toContain('$7,850 USD');
    expect(modelBlock).toContain('resolve_waiting_item');

    // Tenancy: another user cannot read this chat's finding context
    expect(await loadFindingChatContextBlock('other-user', 'chat-card-1')).toBe('');
  });

  it('reuses the existing live threadChatId on repeat clicks without spawning duplicates', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce(
      sampleFinding({ action: { threadChatId: 'chat-existing-9', link: 'https://mail.google.com/mail/u/0/#inbox/msg1' } }),
    );
    mockPrisma.crossModelChat.findFirst.mockResolvedValueOnce({
      id: 'chat-existing-9',
      title: 'Chanel Souplissimo sourcing',
    });
    const createChat = jest.fn();

    const res = await openOrCreateFindingChat(USER, FINDING_ID, { createChat });
    expect(res).toMatchObject({ chatId: 'chat-existing-9', created: false, findingId: FINDING_ID });
    expect(createChat).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelMessage.create).not.toHaveBeenCalled();
  });

  it('recreates a fresh chat when the previously linked threadChatId was deleted or archived', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce(
      sampleFinding({ action: { threadChatId: 'chat-deleted-1' } }),
    );
    mockPrisma.crossModelChat.findFirst.mockResolvedValueOnce(null);
    const createChat = jest.fn(async (_uid: string, title: string) => ({ id: 'chat-reborn-2', title }));

    const res = await openOrCreateFindingChat(USER, FINDING_ID, {
      createChat,
      hydrateSource: async () => null,
    });
    expect(res).toMatchObject({ chatId: 'chat-reborn-2', created: true, hydrated: false });
    expect(createChat).toHaveBeenCalledTimes(1);
  });

  it('throws 404 when finding does not exist or belongs to another owner', async () => {
    mockPrisma.namedAgentFinding.findFirst.mockResolvedValueOnce(null);
    await expect(openOrCreateFindingChat('stranger', FINDING_ID)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('builds kind-appropriate starter chips and clean fallback Gmail queries', () => {
    expect(buildFindingStarters({ kind: 'meeting', source: 'google_calendar', title: 'Q4 review', action: null })[0]).toMatch(/prep brief/i);
    expect(buildFindingStarters({ kind: 'open_loop', source: 'gmail', title: 'AliExpress', action: { draft: { subject: 'Re: Order' } } })[0]).toMatch(/draft/i);
    expect(buildFindingStarters({ kind: 'decision', source: 'gmail', title: 'Approve quote', action: null })[0]).toMatch(/options/i);
    expect(buildGmailFallbackQuery({
      title: 'Chanel Souplissimo sourcing — vendor replied',
      summary: 'Madison Avenue Couture replied',
      action: null,
    })).toContain('Chanel');
  });

  it('formats briefing markdown cleanly and omits unsafe URLs', () => {
    const md = buildFindingBriefingMarkdown(
      sampleFinding({ action: { link: 'javascript:alert(1)', checklist: ['Step 1'] } }),
      null,
    );
    expect(md).toContain('Chanel Souplissimo sourcing');
    expect(md).toContain('- Step 1');
    expect(md).not.toContain('javascript:');
  });

  it('builds a clean model context block even without hydrated body', () => {
    const block = buildFindingModelContextBlock({
      ownerId: USER,
      findingId: FINDING_ID,
      kind: 'open_loop',
      source: 'gmail',
      sourceId: 't_1',
      title: 'Order follow-up',
      summary: 'Waiting on reply',
      dueAt: null,
      link: null,
      checklist: ['Check thread'],
      prepText: null,
      draft: null,
      sourceMeta: null,
      hydratedExcerpt: null,
      hydratedSubject: null,
      hydratedFrom: null,
      hydratedDate: null,
      createdAt: '2026-12-07T00:00:00.000Z',
    });
    expect(block).toContain('Order follow-up');
    expect(block).not.toContain('BEGIN RETRIEVED CONTENT');
  });

  it('builds high-signal Gmail fallback queries without LLM synthesis words like sourcing', async () => {
    const { buildGmailFallbackQueries } = await import('./finding-chat.service');
    const queries = buildGmailFallbackQueries({
      title: 'Chanel Souplissimo sourcing — vendor replied; decide whether to buy',
      summary: 'Madison Avenue Couture (Miguel) replied to your sourcing request for the Souplissimo Maxi in black.',
      action: { checklist: ['Read Miguel reply'] },
    });
    expect(queries[0]).toBe('Chanel Souplissimo Madison');
    expect(queries[1]).toBe('Chanel Souplissimo');
    expect(queries.join(' ').toLowerCase()).not.toContain('sourcing');
  });

  it('loadFindingChatBundle returns both contextBlock and retrievalTerms in a single storeGet read', async () => {
    const { storeGet } = require('../memory/context-store');
    const { loadFindingChatBundle, FINDING_CONTEXT_STORE_NS } = await import('./finding-chat.service');
    mockStore.set(`${FINDING_CONTEXT_STORE_NS}:chat-bundle-1:context`, {
      ownerId: USER,
      findingId: FINDING_ID,
      kind: 'open_loop',
      source: 'gmail',
      sourceId: 't_1',
      title: 'Q4 Renewal Proposal',
      summary: 'Waiting on reply',
      dueAt: null,
      link: null,
      checklist: ['Send quote'],
      prepText: null,
      draft: null,
      sourceMeta: null,
      hydratedExcerpt: 'Please confirm pricing.',
      hydratedSubject: 'Re: Q4 Renewal',
      hydratedFrom: 'alex@acme.test',
      hydratedDate: null,
      createdAt: '2026-12-07T00:00:00.000Z',
    });
    (storeGet as jest.Mock).mockClear();
    const bundle = await loadFindingChatBundle(USER, 'chat-bundle-1');
    expect(storeGet).toHaveBeenCalledTimes(1);
    expect(bundle.contextBlock).toContain('Q4 Renewal Proposal');
    expect(bundle.retrievalTerms).toContain('Q4 Renewal Proposal');
    expect(bundle.retrievalTerms).toContain('Re: Q4 Renewal');
  });
});
