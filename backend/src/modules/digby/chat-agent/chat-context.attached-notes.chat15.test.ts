/**
 * CHAT-15 — attached notes reach the chat's system context
 * (chat-context.ts 1e-ter), through the real context build.
 *
 * Boundary suite (the chat-context.named-agent harness). Pins:
 *  - a chat with an attached note carries the framed block, the note's text
 *    and its id, after the chat's uploads block;
 *  - the read is scoped to THIS chat and the run's user (the chat's owner);
 *  - a chat with no attached notes — or a failed read — carries no block and
 *    the build still succeeds;
 *  - a ghost chat's context carries its attached notes too (ghost chats read
 *    attached notes).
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
  noteChatAttachment: { findMany: jest.fn() },
  note: { findMany: jest.fn() },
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
import { ATTACHED_NOTES_HEADER } from '../../crossmodel/notes/notes-context';

const NOTE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: null, project: null });
  (getEnrichedContext as jest.Mock).mockResolvedValue({ conversationHistory: [{ role: 'user', content: 'earlier' }], userMemoryBlock: '', projectStateBlock: '' });
  mockPrisma.projectDocument.count.mockResolvedValue(0);
  mockPrisma.chatFile.findMany.mockResolvedValue([{ id: 'f1', filename: 'map.png', mimeType: 'image/png', sizeBytes: 2048 }]);
  mockPrisma.noteChatAttachment.findMany.mockResolvedValue([{ noteId: NOTE_ID }]);
  mockPrisma.note.findMany.mockResolvedValue([{ id: NOTE_ID, title: 'Packing list', body: '- passport\n- charger', version: 4, updatedAt: new Date('2026-11-19T08:00:00Z') }]);
  mockRedis.get.mockResolvedValue('[INTEGRATIONS]\ncached\n[/INTEGRATIONS]');
});

const build = () => buildChatQueryContext({ userId: 'alice', chatId: 'chat-trip', message: 'what did I pack?', mode: 'thinking', modelSet: 'open_source' });

describe('attached notes in the chat context', () => {
  it('carries the framed block with the note\'s text and id, after the uploads block', async () => {
    const ctx = await build();
    expect(ctx.systemContext).toContain(ATTACHED_NOTES_HEADER);
    expect(ctx.systemContext).toContain(`<user_note id="${NOTE_ID}" title="Packing list" version="4" updated="2026-11-19">\n- passport\n- charger\n</user_note>`);
    expect(ctx.systemContext).toContain('These are the user’s own notes');
    expect(ctx.systemContext.indexOf(ATTACHED_NOTES_HEADER)).toBeGreaterThan(ctx.systemContext.indexOf("THIS CHAT'S UPLOADS"));
  });

  it('reads only this chat\'s links, for the run\'s user, live notes only', async () => {
    await build();
    expect(mockPrisma.noteChatAttachment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { chatId: 'chat-trip', userId: 'alice' } }));
    expect(mockPrisma.note.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [NOTE_ID] }, userId: 'alice', archivedAt: null } }));
  });

  it('no attached notes — or a failed read — means no block, and the build still succeeds', async () => {
    mockPrisma.noteChatAttachment.findMany.mockResolvedValue([]);
    expect((await build()).systemContext).not.toContain(ATTACHED_NOTES_HEADER);
    mockPrisma.noteChatAttachment.findMany.mockRejectedValue(new Error('db down'));
    const ctx = await build();
    expect(ctx.systemContext).not.toContain(ATTACHED_NOTES_HEADER);
    expect(ctx.systemContext).toContain("THIS CHAT'S UPLOADS");
  });

  it('a ghost chat reads its attached notes too (the context build has no ghost branch for them)', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: null, project: null, ghostMode: true });
    const ctx = await buildChatQueryContext({ userId: 'alice', chatId: 'chat-ghost', message: 'remind me', mode: 'thinking', modelSet: 'open_source' });
    expect(ctx.systemContext).toContain('Packing list');
  });
});
