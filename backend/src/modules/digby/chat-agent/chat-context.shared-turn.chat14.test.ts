/**
 * CHAT-14 — a shared conversation at the context build (chat-context.ts).
 *
 * Boundary suite (the chat-context.named-agent harness): the enriched context
 * returns the OWNER's general memory, a project-state block and a history;
 * the run carries a SharedTurn.
 *
 * Pins:
 *  - a PARTICIPANT's turn never reads the owner's memory ([USER MEMORY] facts
 *    or episodic recall), project state, knowledge base (RAG), fleet notice,
 *    integration status or pre-fetched integration data — and answers in the
 *    participant's UI language, never the owner's;
 *  - an OWNER's turn in the same shared chat reads the owner's memory exactly
 *    as before;
 *  - both see the [SHARED CONVERSATION] block and history user messages
 *    prefixed with their authors;
 *  - a chat with no SharedTurn is byte-identical (no block, no prefixes).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const mockRedis = { get: jest.fn(), setEx: jest.fn(), del: jest.fn() };
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));

const mockPrisma: any = {
  crossModelChat: { findUnique: jest.fn() },
  projectDocument: { count: jest.fn() },
  crossModelProject: { count: jest.fn(async () => 1), findMany: jest.fn(async () => []) },
  chatFile: { findMany: jest.fn() },
  crossModelMessage: { findMany: jest.fn() },
  user: { findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../crossmodel/context.service', () => ({
  __esModule: true,
  default: { loadChatContext: jest.fn(), loadSessionContext: jest.fn() },
}));
const mockRetrieveGlobal = jest.fn(async () => [{ content: 'OWNER KB CHUNK', projectName: 'Taxes' }]);
jest.mock('../../crossmodel/rag.service', () => ({
  retrieveChunks: jest.fn(async () => []),
  retrieveGlobalChunks: (...a: any[]) => (mockRetrieveGlobal as any)(...a),
  retrieveDocumentChunks: jest.fn(async () => []),
  buildContextBlock: jest.fn(() => ''),
  buildCrossProjectBlock: jest.fn(() => '═══ RELEVANT CONTEXT FROM YOUR PROJECTS ═══\nOWNER KB CHUNK'),
}));
jest.mock('../platform/folder-inheritance', () => ({
  foldersInheritanceOn: () => true,
  getEffectiveSystemPrompt: jest.fn(async () => null),
  getRagScopeFolderIds: jest.fn(),
}));
jest.mock('../../crossmodel/langgraph/memory.graph', () => ({
  getEnrichedContext: jest.fn(),
  getProjectSettings: jest.fn(),
}));
jest.mock('../../crossmodel/memory/unified-memory.service', () => ({
  memSearchProjectsBlended: jest.fn(async () => []),
  memSearch: jest.fn(),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { MEMORY_SEARCH_TIMING: 'memory_search_timing' },
}));
jest.mock('../platform/supervisor-state-memory', () => ({ __esModule: true, buildSupervisorStateRecallBlock: jest.fn(async () => '') }));
jest.mock('../platform/fleet-notice', () => ({ fleetNoticeBlockFor: jest.fn(async () => '[FLEET NOTICE] owner-only ops note') }));
const mockLocale = jest.fn(async (id: string | null) => (id === 'ana' ? 'fr-CA' : 'en-CA'));
jest.mock('../../crossmodel/ui-locale', () => ({ loadUserUiLocale: (id: string | null) => mockLocale(id) }));

import { buildChatQueryContext } from './chat-context';
import { getEnrichedContext } from '../../crossmodel/langgraph/memory.graph';
import type { SharedTurn } from '../../crossmodel/shared-chats/shared-turn';
import { sharedToolPolicyFor } from '../../crossmodel/shared-chats/shared-tools';

const OWNER_MEMORY = '- diet: vegetarian\n- timezone: Europe/London\n[RELATED PAST CONVERSATIONS — background reference from the user\'s earlier chats]\n• "Boat repairs" — impeller';

const people: SharedTurn['people'] = [
  { userId: 'olivia', name: 'Olivia Owner', role: 'owner' },
  { userId: 'ana', name: 'Ana Lopez', role: 'participant' },
];
const participantTurn: SharedTurn = {
  chatId: 'chat-s', ownerId: 'olivia', ownerName: 'Olivia Owner', authorId: 'ana', authorName: 'Ana Lopez',
  kind: 'participant', toolPolicy: sharedToolPolicyFor(false), people,
};
const ownerTurn: SharedTurn = { ...participantTurn, authorId: 'olivia', authorName: 'Olivia Owner', kind: 'owner', toolPolicy: null };

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: 'Be concise.', project: null });
  (getEnrichedContext as jest.Mock).mockResolvedValue({
    conversationHistory: [
      { role: 'user', content: 'Plan our trip to Lisbon' },
      { role: 'assistant', content: 'Sure — when?' },
      { role: 'user', content: 'In May' },
    ],
    userMemoryBlock: OWNER_MEMORY,
    projectStateBlock: '[PROJECT STATE] owner-only state',
  });
  mockPrisma.projectDocument.count.mockResolvedValue(3);
  mockPrisma.chatFile.findMany.mockResolvedValue([]);
  mockPrisma.crossModelMessage.findMany.mockResolvedValue([
    { content: 'In May', metadata: { authorId: 'ana' } },
    { content: 'Plan our trip to Lisbon', metadata: null },
  ]);
  mockRedis.get.mockResolvedValue('[INTEGRATIONS]\nGoogle Workspace connected\n[/INTEGRATIONS]');
});

const build = (sharedTurn?: SharedTurn) => buildChatQueryContext({
  userId: 'olivia', chatId: 'chat-s', message: 'What about hotels?', mode: 'thinking', modelSet: 'open_source',
  additionalContext: '[GMAIL] owner inbox digest',
  ...(sharedTurn ? { sharedTurn } : {}),
});

describe('a participant\'s turn reads none of the owner\'s memory or data', () => {
  it('no owner memory, project state, knowledge base, fleet notice, integration status or prefetched data', async () => {
    const ctx = await build(participantTurn);
    for (const leak of ['vegetarian', 'Boat repairs', 'USER MEMORY', 'owner-only state', 'OWNER KB CHUNK', 'FLEET NOTICE', 'owner inbox digest', 'Google Workspace connected']) {
      expect([leak, ctx.systemContext.includes(leak)]).toEqual([leak, false]);
    }
    expect(mockRetrieveGlobal).not.toHaveBeenCalled();
  });

  it('keeps the chat\'s own standing instructions and answers in the participant\'s language', async () => {
    const ctx = await build(participantTurn);
    expect(ctx.systemContext).toContain('Be concise.');
    expect(mockLocale).toHaveBeenCalledWith('ana');
    expect(mockLocale).not.toHaveBeenCalledWith('olivia');
  });

  it('carries the shared block and author-prefixed history', async () => {
    const ctx = await build(participantTurn);
    expect(ctx.systemContext).toContain('This turn was written by Ana Lopez, a participant — NOT the owner (Olivia Owner).');
    expect(ctx.conversationHistory.map((m) => m.content)).toEqual(['[Olivia Owner] Plan our trip to Lisbon', 'Sure — when?', '[Ana Lopez] In May']);
  });
});

describe('the owner\'s turn in the same shared chat', () => {
  it('reads the owner\'s memory and knowledge exactly as before, plus attribution', async () => {
    const ctx = await build(ownerTurn);
    expect(ctx.systemContext).toContain('vegetarian');
    expect(ctx.systemContext).toContain('OWNER KB CHUNK');
    expect(ctx.systemContext).toContain('owner inbox digest');
    expect(ctx.systemContext).toContain('This turn was written by Olivia Owner, the owner of this conversation.');
    expect(ctx.conversationHistory[2].content).toBe('[Ana Lopez] In May');
  });
});

describe('an unshared chat', () => {
  it('is byte-identical: no block, no prefixes', async () => {
    const ctx = await build();
    expect(ctx.systemContext).not.toContain('SHARED CONVERSATION');
    expect(ctx.conversationHistory.map((m) => m.content)).toEqual(['Plan our trip to Lisbon', 'Sure — when?', 'In May']);
    expect(mockPrisma.crossModelMessage.findMany).not.toHaveBeenCalled();
  });
});
