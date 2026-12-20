/**
 * CHAT-11 — an assistant at the CONTEXT seam (chat-agent/chat-context.ts
 * buildChatQueryContext), over the real context builder with its leaf
 * modules mocked (the chat-context.project-learnings.test.ts harness).
 *
 * Pins:
 *  - INSTRUCTIONS ride the standing instructions in order: project chain →
 *    the assistant's block → the user's own chat instructions; a chat with no
 *    project gets the assistant block, then CUSTOM INSTRUCTIONS;
 *  - KNOWLEDGE: an assistant with knowledge scopes document retrieval to that
 *    knowledge (retrieveDocumentChunks with the OWNER's id) — the folder and
 *    account-wide arms do not run; an assistant without knowledge leaves the
 *    normal retrieval in place;
 *  - no assistant ⇒ the context is byte-identical to before.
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
  crossModelProject: { count: jest.fn(async () => 1) },
  chatFile: { findMany: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../context.service', () => ({
  __esModule: true,
  default: { loadChatContext: jest.fn(), loadSessionContext: jest.fn() },
}));
const mockRetrieveChunks = jest.fn(async () => [] as any[]);
const mockRetrieveGlobal = jest.fn(async () => [] as any[]);
const mockRetrieveDocs = jest.fn(async () => [] as any[]);
jest.mock('../rag.service', () => ({
  retrieveChunks: (...a: unknown[]) => (mockRetrieveChunks as any)(...a),
  retrieveGlobalChunks: (...a: unknown[]) => (mockRetrieveGlobal as any)(...a),
  retrieveDocumentChunks: (...a: unknown[]) => (mockRetrieveDocs as any)(...a),
  // The real block's shape for the parts read here: header, [Custom Instructions], sources.
  buildContextBlock: (name: string, prompt: string | null, chunks: any[]) =>
    [`═══ PROJECT: ${name} ═══`, ...(prompt ? ['[Custom Instructions]', prompt] : []), ...chunks.map((c, i) => `[${i + 1}] ${c.documentName}: ${c.content}`), '═══════════════════════'].join('\n'),
  buildCrossProjectBlock: jest.fn(() => ''),
}));
jest.mock('../../digby/platform/folder-inheritance', () => ({
  foldersInheritanceOn: () => true,
  getEffectiveSystemPrompt: jest.fn(async () => 'FOLDER RULES'),
  getRagScopeFolderIds: jest.fn(async () => ['P']),
}));
jest.mock('../langgraph/memory.graph', () => ({
  getEnrichedContext: jest.fn(async () => ({ conversationHistory: [{ role: 'user', content: 'earlier' }], userMemoryBlock: '', projectStateBlock: '' })),
  getProjectSettings: jest.fn(async () => ({ crossProjectMemory: false })),
}));
jest.mock('../memory/unified-memory.service', () => ({ memSearchProjectsBlended: jest.fn(async () => []), memSearch: jest.fn() }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { MEMORY_SEARCH_TIMING: 'memory_search_timing' },
}));

import { buildChatQueryContext } from '../../digby/chat-agent/chat-context';

const ASSISTANT = {
  name: 'Tax helper', instructions: 'Cite the section number.', knowledgeDocumentIds: ['doc-1', 'doc-2'],
  viewerIsOwner: false, ownerId: 'owner-1',
};
const CHUNK = { id: 'c1', documentId: 'doc-1', documentName: 'Tax code.pdf', mimeType: 'pdf', content: 'Section 12 says...', chunkIndex: 0, relevanceScore: 0.9, metadata: {} };

const run = (assistant?: typeof ASSISTANT | null) => buildChatQueryContext({
  userId: 'viewer-1', chatId: 'chat-1', message: 'can I deduct my laptop?', mode: 'thinking', modelSet: 'open_source',
  ...(assistant ? { assistant } : {}),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRedis.get.mockResolvedValue('[INTEGRATIONS]\ncached\n[/INTEGRATIONS]');
  mockPrisma.chatFile.findMany.mockResolvedValue([]);
  mockPrisma.projectDocument.count.mockResolvedValue(3);
  mockRetrieveChunks.mockResolvedValue([{ ...CHUNK, documentName: 'Viewer own notes.md', content: 'unrelated' }]);
  mockRetrieveDocs.mockResolvedValue([CHUNK]);
});

describe('a PROJECT chat (every new chat files into a project or the user space)', () => {
  beforeEach(() => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      projectId: 'P', systemPrompt: 'Reply in French.', project: { id: 'P', name: 'Workspace', systemPrompt: null, isUserSpace: false },
    });
  });

  it('INSTRUCTIONS: folder chain → the assistant\'s block → the user\'s own chat instructions', async () => {
    const ctx = await run(ASSISTANT);
    const s = ctx.systemContext;
    const chain = s.indexOf('FOLDER RULES');
    const block = s.indexOf('═══ ASSISTANT: Tax helper ═══');
    const assistantText = s.indexOf('Cite the section number.');
    const userOwn = s.indexOf('Reply in French.');
    expect(chain).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(chain);
    expect(assistantText).toBeGreaterThan(block);
    expect(userOwn).toBeGreaterThan(assistantText);
    expect(s).toContain('these take precedence over the assistant\'s');
  });

  it('KNOWLEDGE: retrieval is scoped to the assistant\'s documents (owner id) — the folder arm never runs', async () => {
    const ctx = await run(ASSISTANT);
    expect(mockRetrieveDocs).toHaveBeenCalledWith('can I deduct my laptop?', ['doc-1', 'doc-2'], 'owner-1', 5, 'dashscope');
    expect(mockRetrieveChunks).not.toHaveBeenCalled();
    expect(mockRetrieveGlobal).not.toHaveBeenCalled();
    expect(mockPrisma.projectDocument.count).not.toHaveBeenCalled();
    expect(ctx.retrievedSources).toEqual([CHUNK]);
    expect(ctx.systemContext).toContain('Tax code.pdf: Section 12 says...');
    expect(ctx.systemContext).not.toContain('Viewer own notes.md');
  });

  it('an assistant WITHOUT knowledge keeps the normal retrieval', async () => {
    const ctx = await run({ ...ASSISTANT, knowledgeDocumentIds: [] });
    expect(mockRetrieveDocs).not.toHaveBeenCalled();
    expect(mockRetrieveChunks).toHaveBeenCalled();
    expect(ctx.systemContext).toContain('═══ ASSISTANT: Tax helper ═══');
  });

  it('no assistant ⇒ the pre-CHAT-11 context exactly (chain then chat instructions, folder retrieval)', async () => {
    const ctx = await run(null);
    expect(ctx.systemContext).toContain('[Custom Instructions]\nFOLDER RULES\n\nReply in French.');
    expect(ctx.systemContext).not.toContain('ASSISTANT');
    expect(mockRetrieveDocs).not.toHaveBeenCalled();
    expect(mockRetrieveChunks).toHaveBeenCalled();
  });
});

describe('a chat with NO project', () => {
  beforeEach(() => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: 'Reply in French.', project: null });
  });

  it('the assistant block, then CUSTOM INSTRUCTIONS; knowledge scoped (the account-wide arm never runs)', async () => {
    const ctx = await run(ASSISTANT);
    const s = ctx.systemContext;
    expect(s.indexOf('═══ ASSISTANT: Tax helper ═══')).toBeGreaterThan(-1);
    expect(s.indexOf('═══ CUSTOM INSTRUCTIONS ═══\nReply in French.')).toBeGreaterThan(s.indexOf('Cite the section number.'));
    expect(mockRetrieveDocs).toHaveBeenCalledWith('can I deduct my laptop?', ['doc-1', 'doc-2'], 'owner-1', 5, 'dashscope');
    expect(mockRetrieveGlobal).not.toHaveBeenCalled();
    expect(s).toContain('═══ ASSISTANT KNOWLEDGE: Tax helper ═══');
  });

  it('no assistant ⇒ the CUSTOM INSTRUCTIONS block exactly as before', async () => {
    const ctx = await run(null);
    expect(ctx.systemContext).toContain('═══ CUSTOM INSTRUCTIONS ═══\nReply in French.\n═══════════════════');
    expect(ctx.systemContext).not.toContain('ASSISTANT');
  });
});
