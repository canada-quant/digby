/**
 * Wave-11 P1 Regression Suite — Memory, RAG, Recall, Isolation & Grounding Hardening.
 *
 * Pins every P1 fix across:
 *   - platform/memory-tools.ts (sharedToolPolicy/teamIdentity fail-closed, projectMemoryIsolated,
 *     crossProjectMemory enforcement, get_document_outline existence oracle & ready guard)
 *   - memory/procedural-learnings.service.ts (rejected non-resurrection, multi-approved supersession,
 *     TOC cache invalidation, PG-safe post-slice sanitization, cross-project promotion guards)
 *   - memory/user-facts.service.ts (epoch fence against in-flight sync resurrection after wipe,
 *     hard starter-chip cache invalidation)
 *   - memory/fact-versions.ts (transitive consolidated predecessor purge, purgeKeys PG normalization,
 *     hasOwnProperty in getFactMeta, purgeAllFactVersions serialization)
 *   - memory/answer-grounding.ts (memory non-grounding tools, isError / non-first-key ok:false,
 *     linear tokenizeNorm without word-gluing)
 *   - memory/profile-guard.ts (cap <= 0 / cap === 1, post-slice surrogate safety)
 *   - memory/same-run-recall.ts (NaN bounds, nullish rows, fallback overlap-first ranking)
 *   - memory/memory-audit.ts (post-slice surrogate/NUL stripping)
 *   - platform/chain-of-recall.ts (closed hop kinds, newline collapse, [redacted] preservation)
 *   - rag.service.ts (boundRagQuery PG-safety, tight caller budget not instant-aborted,
 *     rerankTexts dedupe + finite filter + desc sort + null on empty valid)
 */

const mockPrisma: any = {
  userMemory: { findUnique: jest.fn(async () => null) },
  userMemoryFact: { deleteMany: jest.fn(async () => ({ count: 0 })), findMany: jest.fn(async () => []) },
  crossModelProject: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  projectDocument: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  crossModelChat: { findUnique: jest.fn(async () => null) },
  $queryRaw: jest.fn(async () => []),
  $executeRaw: jest.fn(async () => 0),
  $executeRawUnsafe: jest.fn(async () => 0),
};

const mockStoreMap = new Map<string, Record<string, unknown>>();
const nsKey = (ns: string[], k: string) => `${ns.join('::')}||${k}`;
const mockStore = {
  storeGet: jest.fn(async (ns: string[], k: string) => mockStoreMap.get(nsKey(ns, k)) ?? null),
  storePut: jest.fn(async (ns: string[], k: string, v: Record<string, unknown>) => {
    mockStoreMap.set(nsKey(ns, k), v);
  }),
  storeDelete: jest.fn(async (ns: string[], k: string) => {
    mockStoreMap.delete(nsKey(ns, k));
  }),
  storeListNamespace: jest.fn(async (ns: string[], opts?: { limit?: number }) => {
    const prefix = `${ns.join('::')}||`;
    const rows: Array<{ key: string; value: unknown; updatedAt: Date }> = [];
    for (const [k, v] of mockStoreMap.entries()) {
      if (k.startsWith(prefix)) rows.push({ key: k.slice(prefix.length), value: v, updatedAt: new Date() });
    }
    return opts?.limit ? rows.slice(0, opts.limit) : rows;
  }),
};

const mockInvalidateToc: jest.Mock = jest.fn();
const mockInvalidateQuestionsCache: jest.Mock = jest.fn(async () => {});
const mockQueryKnowledgeGraph: jest.Mock = jest.fn(async () => ({ entities: [], edges: [] }));
const mockFilterCrossProjectEnabledIds: jest.Mock = jest.fn(async (ids: string[]) => ids);
const mockCanUseCrossProjectMemory: jest.Mock = jest.fn(async () => true);
const mockRecordLoopMetric: jest.Mock = jest.fn();
const mockPlatformDeps = {
  platform: {
    getProjectAccess: jest.fn(async (_pid: string, _uid: string): Promise<{ role: string } | null> => ({ role: 'owner' })),
  },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('./context-store', () => mockStore);
jest.mock('./memory-toc.service', () => ({ invalidateMemoryTocCacheForUser: (...a: any[]) => mockInvalidateToc(...a) }));
jest.mock('../suggested-questions.service', () => ({ invalidateQuestionsCache: (...a: any[]) => mockInvalidateQuestionsCache(...a) }));
jest.mock('./knowledge-graph.service', () => ({ queryKnowledgeGraph: (...a: any[]) => mockQueryKnowledgeGraph(...a) }));
jest.mock('./memory-access', () => ({
  filterCrossProjectEnabledIds: (...a: any[]) => mockFilterCrossProjectEnabledIds(...a),
  canUseCrossProjectMemory: (...a: any[]) => mockCanUseCrossProjectMemory(...a),
}));
jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: { USER_MEMORY_MUTATION: 'user_memory_mutation', MEMORY_EXTRACTION: 'memory_extraction' },
}));
jest.mock('../platform/secret-scan', () => ({
  ...jest.requireActual('../platform/secret-scan'),
  redactInboundSecrets: (s: string) => s,
  redactSecrets: (s: string) => s,
}));
jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: jest.fn(async () => ({})),
}));
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => null),
}));
jest.mock('../model-endpoints/matryoshka', () => ({ truncateMatryoshka: (v: any) => v }));
jest.mock('../../../utils/utility-llm', () => ({ utilityChat: jest.fn() }));
jest.mock('../feedback/feedback.service', () => ({ __esModule: true, isAdminUser: jest.fn(async () => false) }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

import { executeMemoryTool } from '../platform/memory-tools';
import {
  upsertProceduralLearning,
  listProceduralLearnings,
  promoteCrossProjectLearnings,
  clearProceduralLearningsCache,
} from './procedural-learnings.service';
import { syncUserFactRows, deleteAllFactRows } from './user-facts.service';
import { recordFactVersions, getFactMeta, purgeAllFactVersions } from './fact-versions';
import { createFactVersionTable } from './fact-versions.testkit';
import { answerGroundingFromParts, ungroundedSpecifics } from './answer-grounding';
import { clampProfileText } from './profile-guard';
import { pickRawRecall } from './same-run-recall';
import { recordMemoryMutation, extractionDetailOf } from './memory-audit';
import { recallChainLine, planRecallChain, recallChainMetricMeta } from '../platform/chain-of-recall';
import { boundRagQuery } from '../rag.service';

const hasLoneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreMap.clear();
  clearProceduralLearningsCache();
  delete mockPrisma.userMemoryFactVersion;
  mockPlatformDeps.platform.getProjectAccess.mockResolvedValue({ role: 'owner' });
  mockCanUseCrossProjectMemory.mockResolvedValue(true);
});

describe('Wave-11 P1: platform/memory-tools isolation & oracle hardening', () => {
  it('fails closed on sharedToolPolicy or teamIdentity across all memory tools', async () => {
    const sharedCtx: any = { userId: 'u1', chatId: 'c1', projectId: 'p1', sharedToolPolicy: { restricted: true } };
    const teamCtx: any = { userId: 'u1', chatId: 'c1', projectId: 'p1', teamIdentity: { teamId: 't1' } };

    for (const ctx of [sharedCtx, teamCtx]) {
      for (const [tool, args] of [
        ['list_learnings', {}],
        ['manage_learning', { action: 'propose', rule: 'always lint before commit' }],
        ['query_knowledge_graph', { query: 'alpha' }],
        ['get_document_outline', { documentId: 'doc-1' }],
      ] as const) {
        const res = JSON.parse(await executeMemoryTool(ctx, tool, args as any, mockPlatformDeps));
        expect(res.ok).toBe(false);
        expect(res.reason).toBe('forbidden');
      }
    }
    expect(mockQueryKnowledgeGraph).not.toHaveBeenCalled();
    expect(mockPrisma.projectDocument.findFirst).not.toHaveBeenCalled();
  });

  it('get_document_outline authorizes projectId BEFORE touching documents and returns uniform not_found', async () => {
    mockPlatformDeps.platform.getProjectAccess.mockResolvedValueOnce(null); // unauthorized project
    const ctx: any = { userId: 'u1', chatId: 'c1', projectId: 'p-own' };
    const res = JSON.parse(await executeMemoryTool(ctx, 'get_document_outline', { projectId: 'p-other', documentName: 'secret.pdf' }, mockPlatformDeps));
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('not_found');
    expect(mockPrisma.projectDocument.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.projectDocument.findFirst).not.toHaveBeenCalled();
  });

  it('get_document_outline rejects non-ready documentId uniformly as not_found', async () => {
    mockPrisma.projectDocument.findUnique.mockResolvedValueOnce({
      id: 'doc-processing', name: 'draft.pdf', projectId: 'p-own', userId: 'u1', chunkCount: 0, charCount: 0, status: 'processing',
    });
    const ctx: any = { userId: 'u1', chatId: 'c1', projectId: 'p-own' };
    const res = JSON.parse(await executeMemoryTool(ctx, 'get_document_outline', { documentId: 'doc-processing' }, mockPlatformDeps));
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('not_found');
  });

  it('query_knowledge_graph enforces crossProjectMemory:false by passing allowOtherProjects:false', async () => {
    mockFilterCrossProjectEnabledIds.mockResolvedValueOnce([]);
    const ctx: any = { userId: 'u1', chatId: 'c1', projectId: 'p1' };
    const res = JSON.parse(await executeMemoryTool(ctx, 'query_knowledge_graph', { query: 'deploy topology' }, mockPlatformDeps));
    expect(res.ok).toBe(true);
    expect(mockQueryKnowledgeGraph).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', projectIds: ['p1'], allowOtherProjects: false }),
    );
  });

  it('projectMemoryIsolated prevents defaulting project-scoped learnings into User Space', async () => {
    const ctx: any = { userId: 'u1', chatId: 'c1', projectId: 'p-userspace', projectMemoryIsolated: true, userTurnAt: new Date() };
    const res = JSON.parse(await executeMemoryTool(ctx, 'manage_learning', { action: 'save', scope: 'project', rule: 'always use pnpm workspace' }, mockPlatformDeps));
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('no_project');
  });
});

describe('Wave-11 P1: procedural-learnings governance, supersession & cache invalidation', () => {
  it('background proposal (!autoApprove) never resurrects a rejected rule, and approving supersedes all prior approved rows', async () => {
    const first = await upsertProceduralLearning({
      scopeType: 'user', scopeId: 'u1', key: 'fmt-style', trigger: 'formatting code', rule: 'Use tabs everywhere in repo',
      autoApprove: true, source: 'user',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.learning.status).toBe('approved');
    await new Promise((r) => setTimeout(r, 0));
    expect(mockInvalidateToc).toHaveBeenCalledWith('u1');

    // Manually seed a second approved row with the same key (legacy duplicate)
    mockStoreMap.set(nsKey(['procedural-learnings', 'user', 'u1'], 'dup-approved'), {
      ...first.learning, id: 'dup-approved', status: 'approved',
    });
    const updated = await upsertProceduralLearning({
      scopeType: 'user', scopeId: 'u1', key: 'fmt-style', trigger: 'formatting code', rule: 'Use 2 spaces everywhere in repo',
      autoApprove: true, source: 'user',
    });
    expect(updated.ok).toBe(true);
    const all = await listProceduralLearnings('user', 'u1', { status: 'all', bypassCache: true });
    const approvedForKey = all.filter((r) => r.key === 'fmt_style' && r.status === 'approved');
    expect(approvedForKey).toHaveLength(1);
    expect(approvedForKey[0].rule).toBe('Use 2 spaces everywhere in repo');

    // Rejected rule must NOT be resurrected by a background auto-proposal
    mockStoreMap.set(nsKey(['procedural-learnings', 'user', 'u1'], 'rej-1'), {
      id: 'rej-1', scopeType: 'user', scopeId: 'u1', key: 'banned_rule', trigger: 'always',
      rule: 'Never do X in production', status: 'rejected', confidence: 0.9, source: 'user',
      sourceChatId: null, hitCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), reviewedAt: new Date().toISOString(),
    });
    const res = await upsertProceduralLearning({
      scopeType: 'user', scopeId: 'u1', key: 'banned-rule', trigger: 'always', rule: 'Never do X in production',
      autoApprove: false, source: 'correction_auto',
    });
    expect(res).toMatchObject({ ok: true, deduplicated: true, learning: { id: 'rej-1', status: 'rejected' } });
    const afterReject = await listProceduralLearnings('user', 'u1', { status: 'proposed', bypassCache: true });
    expect(afterReject.filter((r) => r.key === 'banned_rule')).toHaveLength(0);
  });

  it('promoteCrossProjectLearnings filters archived & cross-project-disabled folders', async () => {
    mockPrisma.crossModelProject.findMany.mockResolvedValueOnce([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    mockFilterCrossProjectEnabledIds.mockResolvedValueOnce(['p1']); // p2 disabled → only 1 eligible project
    const promoted = await promoteCrossProjectLearnings('u1');
    expect(promoted).toBe(0);
    expect(mockPrisma.crossModelProject.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ archivedAt: null }) }),
    );
  });
});

describe('Wave-11 P1: user-facts epoch fence & starter-chip invalidation', () => {
  it('deleteAllFactRows awaits in-flight syncUserFactRows, prevents resurrection via epoch fence, and hard-invalidates starter chips', async () => {
    let releaseRead!: (v: any) => void;
    const readGate = new Promise((r) => { releaseRead = r; });
    mockPrisma.userMemory.findUnique.mockImplementationOnce(() => readGate);
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.$executeRaw.mockResolvedValue(1);

    const syncP = syncUserFactRows('u-race');
    const wipeP = deleteAllFactRows('u-race');
    releaseRead({ facts: { secret_fact: 'must not resurrect' } });
    await Promise.all([syncP, wipeP]);

    const insertCalls = mockPrisma.$executeRaw.mock.calls.filter((c: any[]) =>
      String((c[0] as readonly string[])?.join?.(' ') ?? '').includes('INSERT INTO "user_memory_facts"'),
    );
    expect(insertCalls).toHaveLength(0);
    expect(mockInvalidateQuestionsCache).toHaveBeenCalledWith('u-race', { hard: true });
  });
});

describe('Wave-11 P1: fact-versions transitive consolidated purge & own-property guard', () => {
  it('purging a merged key transitively deletes closed consolidated predecessor rows and strips PG-unsafe purge keys', async () => {
    const table = createFactVersionTable();
    mockPrisma.userMemoryFactVersion = table.prismaModels().userMemoryFactVersion;
    await recordFactVersions({
      userId: 'u1', before: {}, after: { old_city: 'Austin' }, source: 'turn', removal: 'purge',
    });
    // Dream consolidates old_city into location
    await recordFactVersions({
      userId: 'u1',
      before: { old_city: 'Austin' },
      after: { location: 'Austin, TX' },
      source: 'dream',
      removal: 'supersede',
      mergedInto: { old_city: 'location' },
    });
    expect(table.rows.some((r: any) => r.key === 'old_city' && r.endedReason === 'consolidated' && r.replacedBy === 'key:location')).toBe(true);

    // User forgets location (with a NUL byte in purgeKeys to verify normalization)
    await recordFactVersions({
      userId: 'u1',
      before: { location: 'Austin, TX' },
      after: {},
      source: 'tool',
      removal: 'purge',
      purgeKeys: ['loca\u0000tion'],
    });
    expect(table.rows.filter((r: any) => r.userId === 'u1')).toHaveLength(0);

    // getFactMeta uses hasOwnProperty so keys matching Object.prototype names (e.g. 'constructor') are preserved
    await recordFactVersions({
      userId: 'u1', before: {}, after: { constructor: 'custom fact' }, source: 'turn', removal: 'purge',
    });
    const meta = await getFactMeta('u1');
    expect(Object.prototype.hasOwnProperty.call(meta, 'constructor')).toBe(true);
    expect((meta as Record<string, any>)['constructor'].source).toBe('turn');

    // purgeAllFactVersions chains cleanly without throwing
    await expect(purgeAllFactVersions('u1')).resolves.toBeGreaterThanOrEqual(1);
  });
});

describe('Wave-11 P1: answer-grounding, profile-guard, same-run-recall, memory-audit & chain-of-recall', () => {
  it('answer-grounding rejects memory tools, isError, non-first-key ok:false, and does not glue words across tokens', () => {
    const memOnly = answerGroundingFromParts([
      { type: 'tool_result', name: 'query_knowledge_graph', result: '{"entities":["A"]}' },
      { type: 'tool_result', name: 'recall_past_chats', result: 'some hit' },
      { type: 'tool_result', name: 'list_learnings', result: 'rules' },
      { type: 'tool_result', name: 'search_chats', result: 'hits' },
    ]);
    expect(memOnly.toolBacked).toBe(false);

    const errored = answerGroundingFromParts([
      { type: 'tool_result', name: 'web_search', isError: true, result: 'all good text' },
      { type: 'tool_result', name: 'read_file', result: '{"path":"/x","ok":false}' },
    ]);
    expect(errored.toolBacked).toBe(false);

    // Word-gluing regression: "Please check SN 2010" must NOT glue "SN"+"2010" into "sn2010" to falsely ground "SN2010"
    const ungrounded = ungroundedSpecifics('Model SN2010 deployed', 'Model SN2010 deployed', ['Please check SN 2010']);
    expect(ungrounded).toContain('SN2010');
  });

  it('clampProfileText guards cap <= 0 / cap === 1 and strips lone surrogates after slicing across emoji', () => {
    expect(clampProfileText('hello', 0)).toBe('');
    expect(clampProfileText('hello', -5)).toBe('');
    expect(clampProfileText('hello', 1)).toBe('…');
    const emojiStr = 'a'.repeat(8) + '😀'.repeat(10);
    const clamped = clampProfileText(emojiStr, 10);
    expect(hasLoneSurrogate(clamped)).toBe(false);
    expect(clamped.length).toBeLessThanOrEqual(10);
  });

  it('pickRawRecall guards NaN opts, skips nullish rows, and ranks overlapping rows ahead of noise in fallback mode', () => {
    const now = 1_700_000_000_000;
    const rows: any[] = [
      null,
      { source: 'serp', title: 'Unrelated noise', content: 'completely different text', createdAt: now - 1_000 },
      { source: 'serp', title: 'Polk County report', content: 'Polk County official stats', createdAt: now - 30_000 },
    ];
    const picked = pickRawRecall(rows, 'Polk County stats', 'fallback', { now, k: Number.NaN, windowMinutes: Number.NaN });
    expect(picked).not.toBeNull();
    expect(picked!.rows[0].title).toBe('Polk County report');
  });

  it('memory-audit strips NUL and lone UTF-16 surrogates post-slice', () => {
    const poisoned = 'a'.repeat(47) + '😀' + '\u0000tail';
    recordMemoryMutation({ userId: 'u1', source: 'turn', added: [poisoned], before: 0, after: 1 });
    const meta = mockRecordLoopMetric.mock.calls[0]?.[0]?.meta;
    expect(meta.added[0]).not.toContain('\u0000');
    expect(hasLoneSurrogate(meta.added[0])).toBe(false);

    const detail = extractionDetailOf('x'.repeat(299) + '😀' + 'y'.repeat(200) + '😀' + 'z'.repeat(159));
    expect(hasLoneSurrogate(detail)).toBe(false);
  });

  it('chain-of-recall validates closed hop kinds, collapses newlines, strips PG-unsafe chars, and preserves [redacted]', () => {
    const line = recallChainLine([
      { kind: 'run', id: ' run-1 ', label: 'line1\nline2\u0000' },
      { kind: 'bogus' as any, id: 'bad-1', label: 'ignored' },
    ]);
    expect(line).toBe('next: run run-1 (line1 line2)');
    const chain = planRecallChain(
      { surface: 'search_memory', hops: [{ kind: 'run', id: 'sk-secret$with$chars' }] },
      { CHAIN_OF_RECALL_DISABLED: 'apply' },
    );
    const meta = recallChainMetricMeta(chain);
    expect(meta?.ids).toEqual(['[redacted]']);
  });
});

describe('Wave-11 P1: rag.service query sanitization, tight-budget embed, and rerankTexts hygiene', () => {
  it('boundRagQuery strips NUL and lone UTF-16 surrogates', () => {
    const out = boundRagQuery('hello\u0000world\uD800test');
    expect(out).not.toContain('\u0000');
    expect(hasLoneSurrogate(out)).toBe(false);
  });

  it('embedTexts does not instant-abort a tight 1200ms caller budget, and rerankTexts dedupes/filters/sorts descending or returns null when empty', async () => {
    const prevKey = process.env.DASHSCOPE_API_KEY;
    process.env.DASHSCOPE_API_KEY = 'test-wave11-key';
    let isoEmbed: any;
    let isoRerank: any;
    let isoAxios: { post: jest.Mock };
    try {
      jest.isolateModules(() => {
        isoAxios = require('axios').default;
        const rag = require('../rag.service');
        isoEmbed = rag.embedTexts;
        isoRerank = rag.rerankTexts;
      });
      isoAxios!.post.mockResolvedValueOnce({
        data: { data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] },
      });
      const vecs = await isoEmbed(['tight budget test'], { timeoutMs: 1200 });
      expect(vecs).toEqual([[0.1, 0.2, 0.3]]);

      isoAxios!.post.mockResolvedValueOnce({
        data: {
          results: [
            { index: 1, relevance_score: 0.4 },
            { index: 0, relevance_score: 0.9 },
            { index: 0, relevance_score: 0.2 }, // duplicate index
            { index: 2, relevance_score: Number.NaN }, // non-finite
            { index: 99, relevance_score: 0.99 }, // out-of-bounds
          ],
        },
      });
      const ranked = await isoRerank('q', ['doc0', 'doc1', 'doc2'], 3);
      expect(ranked).toEqual([
        { index: 0, score: 0.9 },
        { index: 1, score: 0.4 },
      ]);

      isoAxios!.post.mockResolvedValueOnce({
        data: { results: [{ index: 99, relevance_score: 0.9 }] },
      });
      const emptyValid = await isoRerank('q', ['doc0', 'doc1'], 2);
      expect(emptyValid).toBeNull();
    } finally {
      if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
      else process.env.DASHSCOPE_API_KEY = prevKey;
    }
  });
});
