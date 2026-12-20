/**
 * SEC-8 — the chat agent's reply-language line.
 *
 *  - replyLanguageLine: ONE short line for fr-CA, nothing for en-CA / never chosen;
 *  - loadUserUiLocale: reads user_preferences.locale, only a supported locale
 *    counts, and a failed read is null (never costs the turn);
 *  - buildChatQueryContext wiring: the line lands in the system context for a
 *    French user, before the shared AI rules, and is ABSENT for an English user,
 *    a user who never chose, and a guest (byte-identical to before).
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
  userPreferences: { findUnique: jest.fn() },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../crossmodel/context.service', () => ({
  __esModule: true,
  default: {
    loadChatContext: jest.fn(async () => ({ conversationHistory: [], userMemoryBlock: '' })),
    loadSessionContext: jest.fn(async () => ({ conversationHistory: [] })),
  },
}));
jest.mock('../../crossmodel/rag.service', () => ({
  retrieveChunks: jest.fn(async () => []),
  retrieveGlobalChunks: jest.fn(async () => []),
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

import { FRENCH_REPLY_LINE, replyLanguageLine } from './reply-language';
import { isSupportedUiLocale, loadUserUiLocale } from '../../crossmodel/ui-locale';
import { buildChatQueryContext, SHARED_AI_RULES } from './chat-context';
import { getEnrichedContext } from '../../crossmodel/langgraph/memory.graph';

const mockEnriched = getEnrichedContext as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelChat.findUnique.mockResolvedValue({ projectId: null, systemPrompt: null, project: null });
  mockEnriched.mockResolvedValue({ conversationHistory: [], userMemoryBlock: '', projectStateBlock: '' });
  mockPrisma.projectDocument.count.mockResolvedValue(0);
  mockPrisma.chatFile.findMany.mockResolvedValue([]);
  mockRedis.get.mockResolvedValue('[INTEGRATIONS]\ncached\n[/INTEGRATIONS]');
});

describe('replyLanguageLine', () => {
  it('is one short line for fr-CA', () => {
    const line = replyLanguageLine('fr-CA');
    expect(line).toBe(FRENCH_REPLY_LINE);
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThan(140);
    expect(line).toMatch(/reply in French unless the user writes in another language/);
  });

  it('adds nothing for English or a user who never chose', () => {
    expect(replyLanguageLine('en-CA')).toBe('');
    expect(replyLanguageLine(null)).toBe('');
    expect(replyLanguageLine(undefined)).toBe('');
  });
});

describe('loadUserUiLocale', () => {
  it('returns the saved supported locale', async () => {
    mockPrisma.userPreferences.findUnique.mockResolvedValue({ locale: 'fr-CA' });
    await expect(loadUserUiLocale('alice')).resolves.toBe('fr-CA');
    expect(mockPrisma.userPreferences.findUnique).toHaveBeenCalledWith({ where: { userId: 'alice' }, select: { locale: true } });
  });

  it('treats "never chosen", unknown values and a missing row as null', async () => {
    mockPrisma.userPreferences.findUnique.mockResolvedValueOnce({ locale: '' });
    await expect(loadUserUiLocale('alice')).resolves.toBeNull();
    mockPrisma.userPreferences.findUnique.mockResolvedValueOnce({ locale: 'en-XA' });
    await expect(loadUserUiLocale('alice')).resolves.toBeNull();
    mockPrisma.userPreferences.findUnique.mockResolvedValueOnce(null);
    await expect(loadUserUiLocale('alice')).resolves.toBeNull();
  });

  it('never throws: a failed read is null, and a guest is never looked up', async () => {
    mockPrisma.userPreferences.findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(loadUserUiLocale('alice')).resolves.toBeNull();
    await expect(loadUserUiLocale(null)).resolves.toBeNull();
    expect(mockPrisma.userPreferences.findUnique).toHaveBeenCalledTimes(1);
  });

  it('isSupportedUiLocale accepts exactly en-CA and fr-CA', () => {
    expect(isSupportedUiLocale('en-CA')).toBe(true);
    expect(isSupportedUiLocale('fr-CA')).toBe(true);
    for (const bad of ['fr', 'fr-FR', 'en', 'en-XA', '', null, 42]) expect(isSupportedUiLocale(bad)).toBe(false);
  });
});

describe('buildChatQueryContext — reply-language wiring', () => {
  const run = (userId: string | null) => buildChatQueryContext({
    userId, chatId: userId ? 'chat-1' : null, sessionId: userId ? null : 'guest-session',
    message: 'bonjour', mode: 'thinking', modelSet: 'open_source',
  });

  it('a French user gets the line, before the shared AI rules', async () => {
    mockPrisma.userPreferences.findUnique.mockResolvedValue({ locale: 'fr-CA' });
    const ctx = await run('alice');
    expect(ctx.systemContext).toContain(FRENCH_REPLY_LINE);
    expect(ctx.systemContext.split(FRENCH_REPLY_LINE)).toHaveLength(2); // exactly once
    expect(ctx.systemContext.indexOf(FRENCH_REPLY_LINE)).toBeLessThan(ctx.systemContext.indexOf(SHARED_AI_RULES));
  });

  it('an English user, a user who never chose, and a guest get nothing', async () => {
    mockPrisma.userPreferences.findUnique.mockResolvedValue({ locale: 'en-CA' });
    expect((await run('alice')).systemContext).not.toContain('Canadian French');
    mockPrisma.userPreferences.findUnique.mockResolvedValue({ locale: '' });
    expect((await run('alice')).systemContext).not.toContain('Canadian French');
    mockPrisma.userPreferences.findUnique.mockClear();
    expect((await run(null)).systemContext).not.toContain('Canadian French');
    expect(mockPrisma.userPreferences.findUnique).not.toHaveBeenCalled();
  });
});
