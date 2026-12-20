/**
 * SUP-2 — a named agent's MEMORY SCOPE at the context build (chat-context.ts).
 *
 * Boundary suite (the chat-context.fleet-learnings harness): the enriched
 * context returns the user's general memory block; the agent rides in as the
 * run's assistant-shaped context with `agent` facts.
 *
 * Pins:
 *  - an agent run does NOT see the user's general memory ([USER MEMORY] facts
 *    and the episodic recall riding the same block) unless the owner shared it
 *    (readsUserMemory) — and it DOES see its own memory, in its block;
 *  - the user's timezone still drives the clock for an isolated agent run (a
 *    setting, not shared content);
 *  - a plain chat — and a CHAT-11 assistant chat — sees the user's memory
 *    exactly as before.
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
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../crossmodel/context.service', () => ({
  __esModule: true,
  default: { loadChatContext: jest.fn(), loadSessionContext: jest.fn() },
}));
jest.mock('../../crossmodel/rag.service', () => ({
  retrieveChunks: jest.fn(async () => []),
  retrieveGlobalChunks: jest.fn(async () => []),
  retrieveDocumentChunks: jest.fn(async () => []),
  buildContextBlock: jest.fn(() => ''),
  buildCrossProjectBlock: jest.fn(() => ''),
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
jest.mock('../platform/supervisor-state-memory', () => ({
  __esModule: true,
  buildSupervisorStateRecallBlock: jest.fn(async () => ''),
}));

import { buildChatQueryContext } from './chat-context';
import { getEnrichedContext } from '../../crossmodel/langgraph/memory.graph';

const USER_MEMORY = '- diet: vegetarian\n- timezone: Europe/London\n[RELATED PAST CONVERSATIONS — background reference from the user\'s earlier chats]\n• "Boat repairs" — impeller';

const agentFacts = (readsUserMemory: boolean) => ({
  id: 'ag-1', name: 'Inbox triage', emoji: '📬', instructions: 'Label and summarise new email.', knowledgeDocumentIds: [],
  ownerId: 'alice', toolGroups: null, model: null, viewerIsOwner: true,
  agent: { memory: ['- boss: Dana reviews invoices'], readsUserMemory },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: null, project: null });
  (getEnrichedContext as jest.Mock).mockResolvedValue({
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    userMemoryBlock: USER_MEMORY,
    projectStateBlock: '',
  });
  mockPrisma.projectDocument.count.mockResolvedValue(0);
  mockPrisma.chatFile.findMany.mockResolvedValue([]);
  mockRedis.get.mockResolvedValue('[INTEGRATIONS]\ncached\n[/INTEGRATIONS]');
});

const build = (assistant?: any) => buildChatQueryContext({
  userId: 'alice', chatId: 'chat-agent-home', message: 'what came in today?', mode: 'thinking', modelSet: 'open_source',
  ...(assistant ? { assistant } : {}),
});

describe('named agent memory scope at the context build', () => {
  it('an agent run sees ITS OWN memory and none of the user\'s general memory (facts or episodic recall)', async () => {
    const ctx = await build(agentFacts(false));
    expect(ctx.systemContext).toContain('═══ AGENT: Inbox triage ═══');
    expect(ctx.systemContext).toContain('- boss: Dana reviews invoices');
    expect(ctx.systemContext).not.toContain('vegetarian');
    expect(ctx.systemContext).not.toContain('Boat repairs');
    expect(ctx.systemContext).not.toContain('USER MEMORY');
  });

  it('the user\'s timezone still drives the clock for an isolated agent run', async () => {
    const ctx = await build(agentFacts(false));
    expect(ctx.systemContext).toContain('Europe/London');
  });

  it('when the owner shares their memory with the agent, the run sees it too', async () => {
    const ctx = await build(agentFacts(true));
    expect(ctx.systemContext).toContain('vegetarian');
    expect(ctx.systemContext).toContain('- boss: Dana reviews invoices');
  });

  it('a plain chat — and a CHAT-11 assistant chat — sees the user\'s memory exactly as before, and no agent memory', async () => {
    const plain = await build();
    expect(plain.systemContext).toContain('vegetarian');
    expect(plain.systemContext).not.toContain('Dana reviews invoices');
    const { agent: _drop, ...assistant } = agentFacts(false);
    const withAssistant = await build({ ...assistant, name: 'Tax helper' });
    expect(withAssistant.systemContext).toContain('vegetarian');
    expect(withAssistant.systemContext).toContain('═══ ASSISTANT: Tax helper ═══');
  });
});
