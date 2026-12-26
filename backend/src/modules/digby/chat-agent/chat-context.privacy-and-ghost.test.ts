/**
 * OSS chat-context privacy & follow-up preference parity pins:
 *  - `followUpsEnabled` (per-chat) + `user.userPreferences.followUpSuggestionsEnabled` (account default)
 *  - `project.isPublic === true` isolates personal memory (unified bridge, KG, cross-project TOC)
 *  - Ghost mode (`ghostMode: true`) skips TOC, KG, and unified bridge
 *  - Owner-authored shared transcript disables `allowPersonalCodingPrefs` on unified bridge
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));

const mockPrisma: any = {
  crossModelChat: { findUnique: jest.fn() },
  crossModelProject: { findMany: jest.fn().mockResolvedValue([]) },
  crossModelMessage: { findMany: jest.fn().mockResolvedValue([]) },
  projectMember: { count: jest.fn().mockResolvedValue(0) },
  projectDocument: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
  chatFile: { findMany: jest.fn().mockResolvedValue([]) },
  googleOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  gitHubOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  xOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  xeroOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  plaidAccessToken: { findFirst: jest.fn().mockResolvedValue(null) },
  slackOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  asanaOAuthToken: { findFirst: jest.fn().mockResolvedValue(null) },
  telegramLink: { findFirst: jest.fn().mockResolvedValue(null) },
  codingCredential: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../context.service', () => ({
  __esModule: true,
  default: {
    loadChatContext: jest.fn().mockResolvedValue({ messages: [], conversationHistory: [], rawFullHistory: [] }),
    loadSessionContext: jest.fn().mockResolvedValue({ messages: [] }),
  },
}));
jest.mock('../rag.service', () => ({
  retrieveChunks: jest.fn().mockResolvedValue([]),
  retrieveCrossProjectChunks: jest.fn().mockResolvedValue([]),
  buildContextBlock: jest.fn().mockReturnValue(''),
  buildCrossProjectBlock: jest.fn().mockReturnValue(''),
}));
jest.mock('../coding/credentials.service', () => ({ listShellCredentialNames: jest.fn().mockResolvedValue([]) }));

const mockGetProjectSettings = jest.fn().mockResolvedValue({ crossProjectMemory: true });
const mockGetEnrichedContext = jest.fn().mockResolvedValue(null);
jest.mock('../langgraph/memory.graph', () => ({
  getEnrichedContext: (...a: any[]) => mockGetEnrichedContext(...a),
  getProjectSettings: (...a: any[]) => mockGetProjectSettings(...a),
}));

jest.mock('../platform/folder-inheritance', () => ({
  __esModule: true,
  foldersInheritanceOn: jest.fn().mockReturnValue(false),
  getEffectiveSystemPrompt: jest.fn().mockResolvedValue(null),
  getRagScopeFolderIds: jest.fn().mockResolvedValue(['p-public']),
}));
jest.mock('../memory/memory-access', () => ({
  __esModule: true,
  ownsAllProjects: jest.fn().mockResolvedValue(true),
  filterCrossProjectEnabledIds: jest.fn(async (ids: string[]) => ids),
}));

const mockToc = jest.fn().mockResolvedValue('');
jest.mock('../memory/memory-toc.service', () => ({
  __esModule: true,
  buildMemoryTocBlock: (...a: any[]) => mockToc(...a),
}));
const mockBridge = jest.fn().mockResolvedValue('');
jest.mock('../memory/unified-context-bridge', () => ({
  __esModule: true,
  buildUnifiedChatBridgeBlock: (...a: any[]) => mockBridge(...a),
}));
const mockGraph = jest.fn().mockResolvedValue('');
jest.mock('../memory/knowledge-graph.service', () => ({
  __esModule: true,
  recallGraphContextForTurn: (...a: any[]) => mockGraph(...a),
}));

import { buildChatQueryContext } from './chat-context';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetProjectSettings.mockResolvedValue({ crossProjectMemory: true });
  mockGetEnrichedContext.mockResolvedValue(null);
  mockPrisma.projectMember.count.mockResolvedValue(0);
  mockPrisma.crossModelProject.findMany.mockResolvedValue([]);
});

describe('OSS chat-context parity: followUpsEnabled, isPublic isolation, Ghost & shared gates', () => {
  it('selects followUpsEnabled, project.isPublic, and userPreferences.followUpSuggestionsEnabled and suppresses follow-ups when disabled', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      userId: 'u1',
      projectId: null,
      ghostMode: false,
      systemPrompt: null,
      followUpsEnabled: false,
      project: null,
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });
    const ctx = await buildChatQueryContext({ userId: 'u1', chatId: 'c-fup', message: 'hello there', mode: 'auto', modelSet: 'open_source' });
    expect(ctx.followUpsSuppressed).toBe(true);
    const selectArg = mockPrisma.crossModelChat.findUnique.mock.calls[0]?.[0]?.select;
    expect(selectArg?.followUpsEnabled).toBe(true);
    expect(selectArg?.project?.select?.isPublic).toBe(true);
    expect(selectArg?.user?.select?.userPreferences?.select?.followUpSuggestionsEnabled).toBe(true);
  });

  it('isolates personal memory when project.isPublic is true (no unified bridge, no KG, crossProjectMemory:false on TOC)', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      userId: 'u1',
      projectId: 'p-public',
      ghostMode: false,
      systemPrompt: null,
      followUpsEnabled: null,
      project: { id: 'p-public', name: 'Public Showcase', systemPrompt: null, isUserSpace: false, isPublic: true },
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });
    await buildChatQueryContext({ userId: 'u1', chatId: 'c-pub', message: 'summarize project notes', mode: 'auto', modelSet: 'open_source' });
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockGraph).not.toHaveBeenCalled();
    expect(mockToc).toHaveBeenCalled();
    expect(mockToc.mock.calls[0][0].crossProjectMemory).toBe(false);
  });

  it('Ghost mode skips buildMemoryTocBlock, recallGraphContextForTurn, and buildUnifiedChatBridgeBlock', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      userId: 'u1',
      projectId: null,
      ghostMode: true,
      systemPrompt: null,
      followUpsEnabled: null,
      project: null,
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });
    await buildChatQueryContext({ userId: 'u1', chatId: 'c-ghost', message: 'private check', mode: 'auto', modelSet: 'open_source' });
    expect(mockToc).not.toHaveBeenCalled();
    expect(mockGraph).not.toHaveBeenCalled();
    expect(mockBridge).not.toHaveBeenCalled();
  });

  it('owner-authored turn in a shared transcript disables allowPersonalCodingPrefs on unified bridge', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({
      userId: 'u1',
      projectId: null,
      ghostMode: false,
      systemPrompt: null,
      followUpsEnabled: null,
      project: null,
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });
    await buildChatQueryContext({
      userId: 'u1', chatId: 'c-shared', message: 'review our shared plan', mode: 'auto', modelSet: 'open_source',
      sharedTurn: {
        chatId: 'c-shared', ownerId: 'u1', ownerName: 'Owner', authorId: 'u1', authorName: 'Owner',
        kind: 'owner', toolPolicy: null, people: [{ userId: 'u1', name: 'Owner', role: 'owner' }],
      } as any,
    });
    expect(mockBridge).toHaveBeenCalled();
    expect(mockBridge.mock.calls[0][0].allowPersonalCodingPrefs).toBe(false);
  });
});
