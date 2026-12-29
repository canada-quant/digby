/**
 * Unit pins for `chat-context.ts` Wave 7 parallelization (ticket 86e91b5e):
 *   1. `resolveProjectRetrievalScope` launches `getRagScopeFolderIds`,
 *      `getProjectSettings`, and `ownsAllProjects` concurrently via `Promise.all`.
 *   2. Preserves fail-closed rejection when `getProjectSettings` rejects OR when
 *      `crossProjectMemory: true` and `ownsAllProjects` rejects.
 *   3. Does not fail when `crossProjectMemory: false` and `ownsAllProjects` rejects.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() },
}));

const mockPrisma: any = {
  crossModelChat: { findUnique: jest.fn() },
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

const mockGetProjectSettings = jest.fn();
const mockGetEnrichedContext = jest.fn().mockResolvedValue(null);
jest.mock('../langgraph/memory.graph', () => ({
  getEnrichedContext: (...a: any[]) => mockGetEnrichedContext(...a),
  getProjectSettings: (...a: any[]) => mockGetProjectSettings(...a),
}));

const mockGetRagScopeFolderIds = jest.fn();
jest.mock('../platform/folder-inheritance', () => ({
  __esModule: true,
  foldersInheritanceOn: jest.fn().mockReturnValue(false),
  getEffectiveSystemPrompt: jest.fn().mockResolvedValue(null),
  getRagScopeFolderIds: (...a: any[]) => mockGetRagScopeFolderIds(...a),
}));

const mockOwnsAllProjects = jest.fn();
jest.mock('../memory/memory-access', () => ({
  __esModule: true,
  ownsAllProjects: (...a: any[]) => mockOwnsAllProjects(...a),
  filterCrossProjectEnabledIds: jest.fn(async (ids: string[]) => ids),
}));

const mockToc = jest.fn().mockResolvedValue('');
jest.mock('../memory/memory-toc.service', () => ({
  __esModule: true,
  buildMemoryTocBlock: (...a: any[]) => mockToc(...a),
}));
jest.mock('../memory/unified-context-bridge', () => ({
  __esModule: true,
  buildUnifiedChatBridgeBlock: jest.fn().mockResolvedValue(''),
}));
jest.mock('../memory/knowledge-graph.service', () => ({
  __esModule: true,
  recallGraphContextForTurn: jest.fn().mockResolvedValue(''),
}));

const mockFleetNotice = jest.fn().mockResolvedValue('');
jest.mock('../platform/fleet-notice', () => ({
  __esModule: true,
  fleetNoticeBlockFor: (...a: any[]) => mockFleetNotice(...a),
}));

import { buildChatQueryContext } from './chat-context';

beforeEach(() => {
  jest.clearAllMocks();
  mockToc.mockResolvedValue('');
  mockGetEnrichedContext.mockResolvedValue(null);
  mockFleetNotice.mockResolvedValue('');
  mockPrisma.projectDocument.count.mockResolvedValue(0);
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({
    userId: 'u1',
    projectId: 'proj-1',
    systemPrompt: null,
    followUpsEnabled: null,
    project: { id: 'proj-1', name: 'Alpha', systemPrompt: null, isUserSpace: false, repoUrl: null, isPublic: false },
    user: { userPreferences: { followUpSuggestionsEnabled: null } },
  });
});

describe('chat-context resolveProjectRetrievalScope parallelization', () => {
  it('starts getRagScopeFolderIds, getProjectSettings, and ownsAllProjects concurrently', async () => {
    let resolveRag!: (v: string[]) => void;
    let resolveSettings!: (v: { crossProjectMemory: boolean; defaultRepos: string[] }) => void;
    let resolveOwns!: (v: boolean) => void;

    mockGetRagScopeFolderIds.mockReturnValueOnce(new Promise<string[]>((r) => { resolveRag = r; }));
    mockGetProjectSettings.mockReturnValueOnce(new Promise((r) => { resolveSettings = r; }));
    mockOwnsAllProjects.mockReturnValueOnce(new Promise<boolean>((r) => { resolveOwns = r; }));

    const runP = buildChatQueryContext({
      userId: 'u1',
      chatId: 'c1',
      message: 'Tell me about our deployment pipeline',
      mode: 'auto',
      modelSet: 'default',
    });

    // Yield microtasks so loadChatContextNode reaches resolveProjectRetrievalScope
    await new Promise((r) => setImmediate(r));

    // All 3 independent scope reads MUST have been initiated concurrently before any settles
    expect(mockGetRagScopeFolderIds).toHaveBeenCalledTimes(1);
    expect(mockGetProjectSettings).toHaveBeenCalledTimes(1);
    expect(mockOwnsAllProjects).toHaveBeenCalledTimes(1);

    resolveRag(['proj-1']);
    resolveSettings({ crossProjectMemory: true, defaultRepos: [] });
    resolveOwns(true);

    await runP;
    const tocArg = mockToc.mock.calls[mockToc.mock.calls.length - 1][0];
    expect(tocArg.crossProjectMemory).toBe(true);
  });

  it('fails closed when crossProjectMemory is true and ownsAllProjects rejects', async () => {
    mockGetRagScopeFolderIds.mockResolvedValueOnce(['proj-1']);
    mockGetProjectSettings.mockResolvedValueOnce({ crossProjectMemory: true, defaultRepos: [] });
    mockOwnsAllProjects.mockRejectedValueOnce(new Error('db down'));

    await buildChatQueryContext({
      userId: 'u1',
      chatId: 'c1',
      message: 'What else am I working on?',
      mode: 'auto',
      modelSet: 'default',
    });

    const tocArg = mockToc.mock.calls[mockToc.mock.calls.length - 1][0];
    expect(tocArg.crossProjectMemory).toBe(false);
  });

  it('keeps resolved ragScopeIds cleanly when crossProjectMemory is false even if ownsAllProjects rejects', async () => {
    mockGetRagScopeFolderIds.mockResolvedValueOnce(['root-1', 'proj-1']);
    mockGetProjectSettings.mockResolvedValueOnce({ crossProjectMemory: false, defaultRepos: [] });
    mockOwnsAllProjects.mockRejectedValueOnce(new Error('transient'));

    await buildChatQueryContext({
      userId: 'u1',
      chatId: 'c1',
      message: 'Summarize this project',
      mode: 'auto',
      modelSet: 'default',
    });

    const tocArg = mockToc.mock.calls[mockToc.mock.calls.length - 1][0];
    expect(tocArg.crossProjectMemory).toBe(false);
    expect(tocArg.projectChainIds).toEqual(['root-1', 'proj-1']);
  });
});

describe('Wave 10C — chat-context pre-model concurrency & isolation preservation', () => {
  it('starts resolveProjectRetrievalScope concurrently with Step 1a shared-project check', async () => {
    let resolveShared!: (v: number) => void;
    let resolveRag!: (v: string[]) => void;
    let resolveSettings!: (v: { crossProjectMemory: boolean; defaultRepos: string[] }) => void;
    let resolveOwns!: (v: boolean) => void;

    mockPrisma.projectMember.count.mockReturnValueOnce(new Promise<number>((r) => { resolveShared = r; }));
    mockGetRagScopeFolderIds.mockReturnValueOnce(new Promise<string[]>((r) => { resolveRag = r; }));
    mockGetProjectSettings.mockReturnValueOnce(new Promise((r) => { resolveSettings = r; }));
    mockOwnsAllProjects.mockReturnValueOnce(new Promise<boolean>((r) => { resolveOwns = r; }));

    const runP = buildChatQueryContext({
      userId: 'u1',
      chatId: 'c1',
      message: 'Check status of Alpha',
      mode: 'auto',
      modelSet: 'default',
    });

    await new Promise((r) => setImmediate(r));

    // Scope resolution must already be in-flight while Step 1a's shared-project check is still pending
    expect(mockPrisma.projectMember.count).toHaveBeenCalledTimes(1);
    expect(mockGetRagScopeFolderIds).toHaveBeenCalledTimes(1);
    expect(mockGetProjectSettings).toHaveBeenCalledTimes(1);
    expect(mockOwnsAllProjects).toHaveBeenCalledTimes(1);

    resolveShared(0);
    resolveRag(['proj-1']);
    resolveSettings({ crossProjectMemory: true, defaultRepos: [] });
    resolveOwns(true);

    await runP;
    expect(mockToc.mock.calls.at(-1)?.[0]?.crossProjectMemory).toBe(true);
  });

  it('starts scope-independent metadata (fleetNoticeBlockFor) while projectScope is still pending', async () => {
    let resolveRag!: (v: string[]) => void;
    let resolveSettings!: (v: { crossProjectMemory: boolean; defaultRepos: string[] }) => void;
    let resolveOwns!: (v: boolean) => void;

    mockGetRagScopeFolderIds.mockReturnValueOnce(new Promise<string[]>((r) => { resolveRag = r; }));
    mockGetProjectSettings.mockReturnValueOnce(new Promise((r) => { resolveSettings = r; }));
    mockOwnsAllProjects.mockReturnValueOnce(new Promise<boolean>((r) => { resolveOwns = r; }));

    const runP = buildChatQueryContext({
      userId: 'u1',
      chatId: 'c1',
      message: 'draft a followup',
      mode: 'auto',
      modelSet: 'default',
    });

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Scope-independent metadata MUST already be launched while projectScope is still pending
    expect(mockFleetNotice).toHaveBeenCalledTimes(1);
    // For private named projects, getEnrichedContext still waits for projectScope so skipEpisodicRecall is exact
    expect(mockGetEnrichedContext).not.toHaveBeenCalled();

    resolveRag(['proj-1']);
    resolveSettings({ crossProjectMemory: true, defaultRepos: [] });
    resolveOwns(true);

    await runP;
    expect(mockGetEnrichedContext).toHaveBeenCalledTimes(1);
    expect(mockGetEnrichedContext.mock.calls[0][0].skipEpisodicRecall).toBeUndefined();
  });

  it('starts getEnrichedContext immediately without waiting for projectScope on multi-member shared projects while keeping crossProjectMemory false', async () => {
    let resolveRag!: (v: string[]) => void;
    let resolveSettings!: (v: { crossProjectMemory: boolean; defaultRepos: string[] }) => void;
    let resolveOwns!: (v: boolean) => void;

    // Public/shared project marks multiMemberProjectIsolated === true in Step 1a
    mockPrisma.crossModelChat.findUnique.mockResolvedValueOnce({
      userId: 'u1',
      projectId: 'proj-shared',
      systemPrompt: null,
      followUpsEnabled: null,
      project: { id: 'proj-shared', name: 'SharedAlpha', systemPrompt: null, isUserSpace: false, repoUrl: null, isPublic: true },
      user: { userPreferences: { followUpSuggestionsEnabled: null } },
    });
    mockGetRagScopeFolderIds.mockReturnValueOnce(new Promise<string[]>((r) => { resolveRag = r; }));
    mockGetProjectSettings.mockReturnValueOnce(new Promise((r) => { resolveSettings = r; }));
    mockOwnsAllProjects.mockReturnValueOnce(new Promise<boolean>((r) => { resolveOwns = r; }));

    const runP = buildChatQueryContext({
      userId: 'u1',
      chatId: 'c-shared',
      message: 'Summarize shared roadmap',
      mode: 'auto',
      modelSet: 'default',
    });

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Leg A started immediately without blocking on projectScope!
    expect(mockGetEnrichedContext).toHaveBeenCalledTimes(1);
    expect(mockGetEnrichedContext.mock.calls[0][0].skipEpisodicRecall).toBe(true);

    resolveRag(['proj-shared']);
    resolveSettings({ crossProjectMemory: true, defaultRepos: [] });
    resolveOwns(true);

    await runP;
    expect(mockToc.mock.calls.at(-1)?.[0]?.crossProjectMemory).toBe(false);
  });
});
