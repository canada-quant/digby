/**
 * Unified Session: a chat in a subfolder of a repo-backed folder inherits the
 * nearest workspace ancestor's repoUrl so [LINKED REPOSITORIES] is present in
 * the unified chat agent's system context.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));

const mockChatFindUnique = jest.fn();
const mockGetNearestWorkspaceFolder = jest.fn();

const mockPrisma: any = {
  crossModelChat: { findUnique: (...a: any[]) => mockChatFindUnique(...a) },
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
  buildContextBlock: jest.fn((_name: any, sys: any) => String(sys || '')),
  buildCrossProjectBlock: jest.fn().mockReturnValue(''),
}));
jest.mock('../coding/credentials.service', () => ({ listShellCredentialNames: jest.fn().mockResolvedValue([]) }));
jest.mock('../langgraph/memory.graph', () => ({
  getEnrichedContext: jest.fn().mockResolvedValue(null),
  getProjectSettings: jest.fn().mockResolvedValue(null),
}));
jest.mock('../platform/folder-inheritance', () => ({
  __esModule: true,
  foldersInheritanceOn: jest.fn().mockReturnValue(true),
  getEffectiveSystemPrompt: jest.fn().mockResolvedValue(null),
  getRagScopeFolderIds: jest.fn(async (id: string) => [id]),
  getNearestWorkspaceFolder: (...a: any[]) => mockGetNearestWorkspaceFolder(...a),
}));
jest.mock('../memory/memory-access', () => ({
  __esModule: true,
  ownsAllProjects: jest.fn().mockResolvedValue(true),
  filterCrossProjectEnabledIds: jest.fn(async (ids: string[]) => ids),
}));
jest.mock('../memory/memory-toc.service', () => ({
  __esModule: true,
  buildMemoryTocBlock: jest.fn().mockResolvedValue(''),
}));
jest.mock('../memory/unified-context-bridge', () => ({
  __esModule: true,
  buildUnifiedChatBridgeBlock: jest.fn().mockResolvedValue(''),
}));
jest.mock('../memory/knowledge-graph.service', () => ({
  __esModule: true,
  recallGraphContextForTurn: jest.fn().mockResolvedValue(''),
}));

import { buildChatQueryContext } from './chat-context';

describe('chat-context — ancestor workspace repoUrl inheritance (Unified Session)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('inherits repoUrl from the nearest workspace ancestor when the leaf folder has none', async () => {
    mockChatFindUnique.mockResolvedValue({
      userId: 'u1',
      projectId: 'proj-child',
      ghostMode: false,
      systemPrompt: null,
      followUpsEnabled: null,
      project: {
        id: 'proj-child',
        name: 'Q4 Launch',
        systemPrompt: null,
        isUserSpace: false,
        repoUrl: null,
        isPublic: false,
      },
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });
    mockGetNearestWorkspaceFolder.mockResolvedValue({
      id: 'proj-parent',
      name: 'App Repo',
      repoProvider: 'github',
      repoUrl: 'https://github.com/exampleorg/app-repo',
    });

    const out: any = await buildChatQueryContext({
      userId: 'u1',
      chatId: 'chat-sub-1',
      message: 'Where is the pricing table defined?',
      mode: 'auto',
      modelSet: 'default',
    });

    expect(mockGetNearestWorkspaceFolder).toHaveBeenCalledWith('proj-child');
    const combined = `${out?.projectSystemPrompt ?? ''}\n${out?.systemContext ?? ''}`;
    expect(combined).toContain('[LINKED REPOSITORIES]');
    expect(combined).toContain('exampleorg/app-repo');
  });

  it('does not query ancestor workspace when the leaf folder already has its own repoUrl', async () => {
    mockChatFindUnique.mockResolvedValue({
      userId: 'u1',
      projectId: 'proj-leaf',
      ghostMode: false,
      systemPrompt: null,
      followUpsEnabled: null,
      project: {
        id: 'proj-leaf',
        name: 'Own Repo',
        systemPrompt: null,
        isUserSpace: false,
        repoUrl: 'https://github.com/exampleorg/leaf-repo',
        isPublic: false,
      },
      user: { userPreferences: { followUpSuggestionsEnabled: true } },
    });

    const out: any = await buildChatQueryContext({
      userId: 'u1',
      chatId: 'chat-leaf-1',
      message: 'Check the readme',
      mode: 'auto',
      modelSet: 'default',
    });

    expect(mockGetNearestWorkspaceFolder).not.toHaveBeenCalled();
    const combined = `${out?.projectSystemPrompt ?? ''}\n${out?.systemContext ?? ''}`;
    expect(combined).toContain('exampleorg/leaf-repo');
  });
});
