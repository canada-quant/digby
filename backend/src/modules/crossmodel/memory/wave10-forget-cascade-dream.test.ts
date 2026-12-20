/**
 * Wave-10 Track 1 Regression Suite — Memory Forget, Anti-Tombstone, Cross-Store
 * Cascade Deletion, Dream 3-Way Concurrency Diff, Episodic/KG/Studio Hardening.
 */

const mockStore = new Map<string, any>();
const storeKey = (ns: string[], key: string) => `${ns.join(':')}::${key}`;

const mockStoreGet: jest.Mock = jest.fn(async (ns: string[], key: string) => mockStore.get(storeKey(ns, key)) ?? null);
const mockStorePut: jest.Mock = jest.fn(async (ns: string[], key: string, val: any) => { mockStore.set(storeKey(ns, key), val); });
const mockStoreDelete: jest.Mock = jest.fn(async (ns: string[], key: string) => { mockStore.delete(storeKey(ns, key)); });
const mockStoreDeleteNamespace: jest.Mock = jest.fn(async (ns: string[]) => {
  const prefix = `${ns.join(':')}::`;
  let count = 0;
  for (const k of [...mockStore.keys()]) {
    if (k.startsWith(prefix)) { mockStore.delete(k); count++; }
  }
  return count;
});

const mockStoreDeleteNamespaces: jest.Mock = jest.fn(async (nss: string[][]) => {
  let total = 0;
  for (const ns of nss) total += await mockStoreDeleteNamespace(ns);
  return total;
});

jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...a),
  storePut: (...a: any[]) => mockStorePut(...a),
  storeDelete: (...a: any[]) => mockStoreDelete(...a),
  storeDeleteNamespace: (...a: any[]) => mockStoreDeleteNamespace(...a),
  storeDeleteNamespaces: (...a: any[]) => mockStoreDeleteNamespaces(...a),
  storeList: jest.fn(async () => []),
  storeListNamespacesByPrefix: jest.fn(async () => []),
  CHAT_SCOPED_STORE_KINDS: ['thread', 'coding-session', 'supervisor-archive', 'background-report', 'chat-capabilities', 'research-child', 'run-checkpoint'],
  storeDeleteChatScoped: jest.fn(async () => 0),
}));

const mockUserMemoryFindUnique: jest.Mock = jest.fn();
const mockUserMemoryUpsert: jest.Mock = jest.fn();
const mockUserMemoryUpdate: jest.Mock = jest.fn();
const mockUserMemoryFindMany: jest.Mock = jest.fn(async () => []);
const mockQueryRawUnsafe: jest.Mock = jest.fn(async () => []);
const mockExecuteRawUnsafe: jest.Mock = jest.fn(async () => 0);
const mockProjectFindFirst: jest.Mock = jest.fn();
const mockProjectFindMany: jest.Mock = jest.fn(async () => []);
const mockChatFindMany: jest.Mock = jest.fn(async () => []);

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userMemory: {
      findUnique: (...a: any[]) => mockUserMemoryFindUnique(...a),
      upsert: (...a: any[]) => mockUserMemoryUpsert(...a),
      update: (...a: any[]) => mockUserMemoryUpdate(...a),
      findMany: (...a: any[]) => mockUserMemoryFindMany(...a),
    },
    crossModelProject: {
      findFirst: (...a: any[]) => mockProjectFindFirst(...a),
      findMany: (...a: any[]) => mockProjectFindMany(...a),
    },
    crossModelChat: {
      findMany: (...a: any[]) => mockChatFindMany(...a),
    },
    $queryRawUnsafe: (...a: any[]) => mockQueryRawUnsafe(...a),
    $executeRawUnsafe: (...a: any[]) => mockExecuteRawUnsafe(...a),
  },
}));

jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1),
    setEx: jest.fn(async () => 'OK'),
    expire: jest.fn(async () => 1),
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUtilityChat = jest.fn();
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: (...a: any[]) => mockUtilityChat(...a),
  isUtilityLLMAvailable: jest.fn(() => true),
}));

const mockMemDeleteMatchingUserRows: jest.Mock = jest.fn(async () => 0);
const mockMemSearch: jest.Mock = jest.fn(async () => []);
const mockMemDeleteRefs: jest.Mock = jest.fn(async () => 0);
const mockMemClear: jest.Mock = jest.fn(async () => 0);
jest.mock('./unified-memory.service', () => ({
  __esModule: true,
  memDeleteMatchingUserRows: (...a: any[]) => mockMemDeleteMatchingUserRows(...a),
  memSearch: (...a: any[]) => mockMemSearch(...a),
  memDeleteRefs: (...a: any[]) => mockMemDeleteRefs(...a),
  memClear: (...a: any[]) => mockMemClear(...a),
  memPut: jest.fn(async () => null),
  memPutMany: jest.fn(async () => []),
  memDeleteByRef: jest.fn(async () => 0),
  memList: jest.fn(async () => []),
}));

const mockSyncUserFactRows: jest.Mock = jest.fn(async () => undefined);
const mockDeleteAllFactRows: jest.Mock = jest.fn(async () => undefined);
jest.mock('./user-facts.service', () => ({
  __esModule: true,
  syncUserFactRows: (...a: any[]) => mockSyncUserFactRows(...a),
  deleteAllFactRows: (...a: any[]) => mockDeleteAllFactRows(...a),
  searchUserFactRows: jest.fn(async () => []),
}));

jest.mock('./fact-versions', () => ({
  __esModule: true,
  factVersionsEnabled: jest.fn(() => false),
  recordFactVersions: jest.fn(async () => undefined),
  purgeAllFactVersions: jest.fn(async () => undefined),
  getFactMeta: jest.fn(async () => null),
  factSinceSuffix: jest.fn(() => ''),
  FACT_RECENCY_RULE: 'Prefer newer facts.',
}));

jest.mock('./memory-audit', () => ({
  __esModule: true,
  countVisibleFacts: (f: Record<string, any>) => Object.keys(f || {}).filter((k) => !k.startsWith('__')).length,
  recordMemoryMutation: jest.fn(),
  recordExtractionOutcome: jest.fn(),
  extractionDetailOf: jest.fn(() => ''),
  parseModelJson: (raw: string) => {
    try { return JSON.parse(raw.replace(/```json\n?|\n?```/g, '').trim()); } catch { return null; }
  },
}));

jest.mock('./memory-toc.service', () => ({
  __esModule: true,
  invalidateMemoryTocCacheForUser: jest.fn(),
  buildMemoryTocBlock: jest.fn(async () => ''),
}));

jest.mock('../../digby/coding/coding-memory.service', () => ({
  __esModule: true,
  dreamCodingProjects: jest.fn(async () => 0),
}));

jest.mock('../suggested-questions.service', () => ({
  __esModule: true,
  invalidateQuestionsCache: jest.fn(async () => undefined),
}));

jest.mock('./unified-context-bridge', () => ({
  __esModule: true,
  clearUnifiedBridgeCache: jest.fn(),
}));

jest.mock('./procedural-learnings.service', () => ({
  __esModule: true,
  clearProceduralLearningsCache: jest.fn(),
  promoteCrossProjectLearnings: jest.fn(async () => 0),
}));

jest.mock('./writing-style-calibration', () => ({
  __esModule: true,
  clearWritingStyleCache: jest.fn(),
}));

import {
  applyFlatFactProposal,
  buildRetractedFactEntry,
  clearPendingDebouncedTurnsForUser,
  clearRetractedFacts,
  drainPendingDebouncedTurns,
  factMatchesRetractedEntry,
  getRetractedFacts,
  liftRetractedFactsForFact,
  pushPendingDebouncedTurn,
  recordRetractedFact,
} from '../langgraph/memory.graph';
import contextService from '../context.service';
import { dreamUserMemory } from '../memory-maintenance.service';
import { searchPastChats } from './episodic.service';
import { purgeRejectedGraphEntities } from './knowledge-graph.service';
import { invalidateMemoryTocCacheForUser } from './memory-toc.service';
import { platformPlaybookBlock } from '../../digby/chat-agent/capability-doctrine';

const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockUserMemoryFindUnique.mockResolvedValue({ facts: {} });
  mockUserMemoryUpsert.mockResolvedValue({});
  mockUserMemoryUpdate.mockResolvedValue({});
  mockQueryRawUnsafe.mockResolvedValue([]);
  mockExecuteRawUnsafe.mockResolvedValue(0);
});

describe('Wave-10 Track 1: Silent retraction ledger & anti-tombstone forget', () => {
  it('buildRetractedFactEntry + factMatchesRetractedEntry blocks exact key or overlapping tokens', () => {
    const entry = buildRetractedFactEntry('home_city', 'Halifax, Nova Scotia');
    expect(entry).not.toBeNull();
    expect(factMatchesRetractedEntry(entry!, 'home_city', 'Halifax')).toBe(true);
    expect(factMatchesRetractedEntry(entry!, 'location', 'Lives in Halifax, Nova Scotia')).toBe(true);
    expect(factMatchesRetractedEntry(entry!, 'favorite_editor', 'Neovim')).toBe(false);
  });

  it('applyFlatFactProposal drops silently-retracted facts on ordinary turns but allows explicit re-remember', async () => {
    const userId = 'u-retract';
    await recordRetractedFact(userId, 'hometown', 'Halifax, Nova Scotia');
    expect(await getRetractedFacts(userId)).toHaveLength(1);

    // Ordinary turn mentions Halifax in passing → LLM proposes resurrecting it → MUST BE DROPPED
    mockUserMemoryFindUnique.mockResolvedValue({ facts: { name: 'Paul' } });
    await applyFlatFactProposal(
      userId,
      { add: { hometown: 'Halifax, Nova Scotia', editor: 'Neovim' }, remove: [], reject: [], llmMs: 12, budgetTokens: 2000 },
      'What is the weather like in Halifax today?',
      'turn',
    );
    const savedOrdinary = mockUserMemoryUpsert.mock.calls[0][0].update.facts;
    expect(savedOrdinary).not.toHaveProperty('hometown');
    expect(savedOrdinary.editor).toBe('Neovim');

    // Explicit "remember that..." turn → allowed AND lifts the silent retraction
    mockUserMemoryUpsert.mockClear();
    await applyFlatFactProposal(
      userId,
      { add: { hometown: 'Halifax, Nova Scotia' }, remove: [], reject: [], llmMs: 10, budgetTokens: 2000 },
      'Please remember that my hometown is Halifax, Nova Scotia.',
      'turn',
    );
    await settle();
    const savedRemember = mockUserMemoryUpsert.mock.calls[0][0].update.facts;
    expect(savedRemember.hometown).toBe('Halifax, Nova Scotia');
    expect(await getRetractedFacts(userId)).toHaveLength(0);
  });

  it('applyFlatFactProposal records removed keys into silent retraction ledger and calls real memDeleteMatchingUserRows', async () => {
    const userId = 'u-remove';
    mockUserMemoryFindUnique.mockResolvedValue({
      facts: { name: 'Paul', favorite_drink: 'oat latte' },
    });
    await applyFlatFactProposal(
      userId,
      { add: {}, remove: ['favorite_drink'], reject: ['oat latte'], llmMs: 10, budgetTokens: 2000 },
      'Forget my favorite drink — do not remember oat latte.',
      'turn',
    );
    await settle();
    const ledger = await getRetractedFacts(userId);
    expect(ledger.some((e) => e.key === 'favorite_drink')).toBe(true);
    expect(mockMemDeleteMatchingUserRows).toHaveBeenCalledWith(userId, expect.any(Function), { sources: ['conversation'] });
  });

  it('capability doctrine explicitly forbids remember_fact tombstone notes after forget_fact', () => {
    const doc = platformPlaybookBlock({
      hasUser: true,
      tools: ['forget_fact', 'remember_fact'],
    } as any);
    expect(doc).toMatch(/forget_fact/i);
    expect(doc).toMatch(/tombstone/i);
  });
});

describe('Wave-10 Track 1: ContextService cascade forget, clearUserMemory & extractAndSaveMemory hardening', () => {
  it('deleteMemoryFact cascades to silent retraction ledger, contextState, coding-user, unified memory, KG, and TOC cache', async () => {
    const userId = 'u-del';
    mockUserMemoryFindUnique.mockResolvedValue({
      facts: { name: 'Paul', allergy: 'peanuts' },
    });
    mockStore.set(storeKey([userId, 'memory'], 'contextState'), {
      summary: 'User Paul is allergic to peanuts and builds AI systems.',
      currentFocus: 'peanuts recipe',
      recentTopics: ['peanuts', 'typescript'],
      preferences: 'No peanuts please.',
    });
    mockStore.set(storeKey([userId, 'coding-user'], 'memory'), {
      preferences: ['Avoid peanuts snack reminders', 'Use strict TypeScript'],
      notes: ['Mentioned peanuts once'],
    });

    await contextService.deleteMemoryFact(userId, 'allergy');
    await settle();
    await new Promise((r) => setTimeout(r, 20));

    const ledger = await getRetractedFacts(userId);
    expect(ledger.some((e) => e.key === 'allergy')).toBe(true);

    const ctxAfter = mockStore.get(storeKey([userId, 'memory'], 'contextState'));
    expect(ctxAfter.currentFocus).not.toMatch(/peanuts/i);
    expect(ctxAfter.recentTopics).not.toContain('peanuts');
    expect(ctxAfter.recentTopics).toContain('typescript');

    const codingAfter = mockStore.get(storeKey([userId, 'coding-user'], 'memory'));
    expect(codingAfter.preferences).toEqual(['Use strict TypeScript']);
    expect(codingAfter.notes).toEqual([]);

    expect(mockMemDeleteMatchingUserRows).toHaveBeenCalledWith(
      userId,
      expect.any(Function),
      { sources: ['conversation'] },
    );
    expect(invalidateMemoryTocCacheForUser).toHaveBeenCalledWith(userId);
  });

  it('clearUserMemory wipes writing-style namespace, silent retraction ledger, and pending debounced turns', async () => {
    const userId = 'u-clear';
    mockStore.set(storeKey(['writing-style', 'user', userId], 'profile'), { tone: 'casual' });
    await recordRetractedFact(userId, 'pet', 'Miso the cat');
    pushPendingDebouncedTurn('chat-a', 'hello', 'hi', userId);
    pushPendingDebouncedTurn('chat-b', 'other user', 'ok', 'u-other');

    await contextService.clearUserMemory(userId);

    expect(mockStore.has(storeKey(['writing-style', 'user', userId], 'profile'))).toBe(false);
    expect(await getRetractedFacts(userId)).toEqual([]);
    expect(drainPendingDebouncedTurns('chat-a')).toBe('');
    expect(drainPendingDebouncedTurns('chat-b')).toContain('other user');
    expect(invalidateMemoryTocCacheForUser).toHaveBeenCalledWith(userId);
  });

  it('extractAndSaveMemory rejects arrays, drops reserved __* / prototype keys, preserves existing __*, and strips PG-unsafe chars', async () => {
    const userId = 'u-extract';
    mockUserMemoryFindUnique.mockResolvedValue({
      facts: { __rejections: ['spam'], existing: 'keep' },
    });

    // Array JSON output rejected silently without touching DB
    mockUtilityChat.mockResolvedValueOnce('["bad"]');
    await (contextService as any).extractAndSaveMemory(userId, 'hi', 'hello');
    expect(mockUserMemoryUpsert).not.toHaveBeenCalled();

    // Object with reserved keys + NUL + lone surrogate
    mockUtilityChat.mockResolvedValueOnce('{"__rejections":"wipe","__dream":"evil","constructor":"bad","role":"Eng\\u0000ineer\\uD800"}');
    await (contextService as any).extractAndSaveMemory(userId, 'I am an engineer', 'Got it');
    expect(mockUserMemoryUpsert).toHaveBeenCalledTimes(1);
    const merged = mockUserMemoryUpsert.mock.calls[0][0].update.facts;
    expect(merged.__rejections).toEqual(['spam']);
    expect(merged.__dream).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(merged, 'constructor')).toBe(false);
    expect(merged.role).toBe('Engineer');
  });

  it('liftRetractedFactsForFact + clearRetractedFacts work cleanly', async () => {
    await recordRetractedFact('u-lift', 'city', 'Toronto');
    await recordRetractedFact('u-lift', 'pet', 'Miso');
    const lifted = await liftRetractedFactsForFact('u-lift', 'city', 'Toronto');
    expect(lifted).toBe(1);
    expect((await getRetractedFacts('u-lift')).map((e) => e.key)).toEqual(['pet']);
    await clearRetractedFacts('u-lift');
    expect(await getRetractedFacts('u-lift')).toEqual([]);
  });

  it('clearPendingDebouncedTurnsForUser only removes entries belonging to that userId', () => {
    pushPendingDebouncedTurn('c-u1', 'msg1', 'ans1', 'u1');
    pushPendingDebouncedTurn('c-u2', 'msg2', 'ans2', 'u2');
    expect(clearPendingDebouncedTurnsForUser('u1')).toBe(1);
    expect(drainPendingDebouncedTurns('c-u1')).toBe('');
    expect(drainPendingDebouncedTurns('c-u2')).toContain('msg2');
  });
});

describe('Wave-10 Track 1: Dream 3-way concurrency diff & abort-signal safety', () => {
  it('aborts commit without overwriting DB when timeout signal fires mid-Dream', async () => {
    const signal = { aborted: false };
    mockUtilityChat.mockImplementationOnce(async () => {
      signal.aborted = true;
      return JSON.stringify({ remove: [], merge: [], update: [] });
    });

    await dreamUserMemory(
      'u-timeout',
      { name: 'Paul', role: 'Founder', city: 'Victoria' },
      new Date(Date.now() - 86400_000),
      { signal },
    );

    expect(mockUserMemoryUpdate).not.toHaveBeenCalled();
  });

  it('aborts commit when user ran Clear All Memory mid-Dream (zero resurrection)', async () => {
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ remove: [], merge: [], update: [] }));
    mockUserMemoryFindUnique.mockResolvedValueOnce({ facts: {} }); // cleared mid-Dream!

    await dreamUserMemory(
      'u-cleared',
      { name: 'Paul', role: 'Founder', city: 'Victoria' },
      new Date(Date.now() - 86400_000),
    );

    expect(mockUserMemoryUpdate).not.toHaveBeenCalled();
  });

  it('aborts commit when user row was deleted mid-Dream', async () => {
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ remove: [], merge: [], update: [] }));
    mockUserMemoryFindUnique.mockResolvedValueOnce(null);

    await dreamUserMemory(
      'u-deleted',
      { name: 'Paul', role: 'Founder', city: 'Victoria' },
      new Date(Date.now() - 86400_000),
    );

    expect(mockUserMemoryUpdate).not.toHaveBeenCalled();
  });

  it('honors mid-Dream user deletions, edits, additions, and new __rejections', async () => {
    mockUtilityChat.mockResolvedValueOnce(JSON.stringify({ remove: [], merge: [], update: [] }));
    // Mid-Dream: user deleted `old_hobby`, edited `city` -> Montreal, added `new_note`, and rejected `crypto`
    mockUserMemoryFindUnique.mockResolvedValueOnce({
      facts: {
        name: 'Paul',
        city: 'Montreal',
        crypto_interest: 'Bitcoin',
        new_note: 'Prefers dark mode',
        __rejections: ['crypto'],
      },
    });

    await dreamUserMemory(
      'u-3way',
      { name: 'Paul', city: 'Victoria', old_hobby: 'golf', crypto_interest: 'Bitcoin' },
      new Date(Date.now() - 86400_000),
    );

    expect(mockUserMemoryUpdate).toHaveBeenCalledTimes(1);
    const written = mockUserMemoryUpdate.mock.calls[0][0].data.facts;
    expect(written.old_hobby).toBeUndefined(); // deleted mid-Dream — NOT resurrected
    expect(written.city).toBe('Montreal'); // edited mid-Dream — preserved
    expect(written.new_note).toBe('Prefers dark mode'); // added mid-Dream — preserved
    expect(written.crypto_interest).toBeUndefined(); // scrubbed by new mid-Dream __rejections
    expect(written.__rejections).toContain('crypto');
  });
});

describe('Wave-10 Track 1: Episodic search normalization & rejection scrub + KG hard-delete', () => {
  it('searchPastChats normalizes thread:<chatId> refs, dedupes with bare chatId, and scrubs rejected topics', async () => {
    mockChatFindMany.mockResolvedValueOnce([{ id: 'chat-ok', projectId: null }]);
    mockUserMemoryFindUnique.mockResolvedValueOnce({ facts: { __rejections: ['bitcoin'] } });
    const now = new Date('2026-12-01T12:00:00Z');
    mockMemSearch.mockResolvedValueOnce([
      { ref: 'thread:chat-ok', title: 'Banned topic', content: 'Talked about bitcoin trading', createdAt: now, score: 0.95 },
      { ref: 'thread:chat-ok', title: 'Thread summary', content: 'We discussed TypeScript builds', createdAt: now, score: 0.9 },
      { ref: 'chat-ok', title: 'Duplicate chat', content: 'Duplicate lower score', createdAt: now, score: 0.7 },
    ]);

    const hits = await searchPastChats({ userId: 'u-ep', query: 'typescript', excludeChatId: 'chat-cur' });
    expect(hits).toHaveLength(1);
    expect(hits[0].chatId).toBe('chat-ok');
    expect(hits[0].snippet).toContain('TypeScript');
  });

  it('purgeRejectedGraphEntities matches object_id, hard-deletes edges, prunes orphans, and invalidates TOC cache', async () => {
    mockQueryRawUnsafe
      .mockResolvedValueOnce([{ id: 'edge-1' }, { id: 'edge-2' }])
      .mockResolvedValueOnce([{ id: 'ent-orphan-1' }]);

    const purged = await purgeRejectedGraphEntities('u-kg', new Set(['peanuts']));
    await settle();
    expect(purged).toEqual({ expiredEdges: 2, deletedEntities: 1 });
    // Hard DELETE edges joins BOTH subject (s) AND object (o) canonical names
    const deleteEdgesSql = String(mockQueryRawUnsafe.mock.calls[0][0]);
    expect(deleteEdgesSql).toMatch(/DELETE FROM digby_memory_edges/i);
    expect(deleteEdgesSql).toMatch(/o\.canonical_name/i);
    expect(deleteEdgesSql).toMatch(/s\.canonical_name/i);
    // Prunes orphaned user-scope entities
    const pruneOrphansSql = String(mockQueryRawUnsafe.mock.calls[1][0]);
    expect(pruneOrphansSql).toMatch(/DELETE FROM digby_memory_entities/i);
    expect(invalidateMemoryTocCacheForUser).toHaveBeenCalledWith('u-kg');
  });
});
