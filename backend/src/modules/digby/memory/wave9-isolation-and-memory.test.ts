/**
 * Wave-9 Regression Tests — Archive Subtree Isolation, Multi-Tenant Scope Privacy,
 * Embed-Backfill Starvation/Math, and Knowledge Graph Integrity:
 *  - F1: archived root + descendant subfolder exclusion in memory-access & episodic
 *  - F2: authorizedMemScopes owner-only isolation for ghost/supervisor/namedAgent chats
 *  - F5: embed-backfill SQL cooldown exclusion, non-negative 429 deadlineStopped, hoisted target spec
 *  - F6: knowledge-graph non-ASCII literal disambiguation, NUL byte stripping, timer cleanup, cache cap
 */

const mockPrisma: any = {
  crossModelProject: { findMany: jest.fn(), count: jest.fn() },
  crossModelChat: { findMany: jest.fn() },
  projectMember: { findMany: jest.fn() },
  contextStoreEntry: { findMany: jest.fn() },
  $queryRawUnsafe: jest.fn(),
  $executeRawUnsafe: jest.fn(),
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockEmbedTextsForSpec = jest.fn();
const mockAuthoritativeEmbedTargetSpec = jest.fn();
const mockEmbeddingsBackendConfigured = jest.fn();
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedTexts: jest.fn(async () => [[0.1, 0.2, 0.3]]),
  rerankTexts: jest.fn(async () => null),
  embedTextsForSpec: (...a: unknown[]) => mockEmbedTextsForSpec(...a),
  authoritativeEmbedTargetSpec: (...a: unknown[]) => mockAuthoritativeEmbedTargetSpec(...a),
  embeddingsBackendConfigured: (...a: unknown[]) => mockEmbeddingsBackendConfigured(...a),
  getLastEmbedTargetSpec: () => 'dashscope:text-embedding-v4',
  classifyRagError: jest.fn(() => ({ errorKind: 'http_400', httpStatus: 400 })),
}));

import { filterCrossProjectEnabledIds, ownedProjectIds } from './memory-access';
import { searchPastChats, buildEpisodicBlock } from './episodic.service';
import { authorizedMemScopes } from './unified-memory.service';
import {
  runMemoryEmbedBackfillOnce,
  __resetBackfillCooldownForTests,
} from './embed-backfill.service';
import {
  upsertGraphTriples,
  recallGraphContextForTurn,
  listTopScopeEntities,
} from './knowledge-graph.service';

beforeEach(() => {
  jest.clearAllMocks();
  __resetBackfillCooldownForTests();
  mockPrisma.crossModelProject.findMany.mockResolvedValue([]);
  mockPrisma.crossModelChat.findMany.mockResolvedValue([]);
  mockPrisma.projectMember.findMany.mockResolvedValue([]);
  mockPrisma.contextStoreEntry.findMany.mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
  mockPrisma.$executeRawUnsafe.mockResolvedValue(1);
  mockEmbeddingsBackendConfigured.mockResolvedValue(true);
  mockAuthoritativeEmbedTargetSpec.mockResolvedValue('dashscope:text-embedding-v4');
  mockEmbedTextsForSpec.mockResolvedValue([[0.1, 0.2, 0.3]]);
});

describe('Wave-9 F1 — Archived folder & descendant subtree isolation', () => {
  const TREE: Record<string, { id: string; userId: string; parentId: string | null; archivedAt: Date | null; path: string }> = {
    archRoot: { id: 'archRoot', userId: 'u1', parentId: null, archivedAt: new Date('2026-11-01'), path: '/archRoot' },
    archChild: { id: 'archChild', userId: 'u1', parentId: 'archRoot', archivedAt: null, path: '/archRoot/archChild' },
    archGrand: { id: 'archGrand', userId: 'u1', parentId: 'archChild', archivedAt: null, path: '/archRoot/archChild/archGrand' },
    liveRoot: { id: 'liveRoot', userId: 'u1', parentId: null, archivedAt: null, path: '/liveRoot' },
    liveChild: { id: 'liveChild', userId: 'u1', parentId: 'liveRoot', archivedAt: null, path: '/liveRoot/liveChild' },
  };

  function wireProjectTreeMock() {
    mockPrisma.crossModelProject.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.id?.in) {
        return where.id.in.filter((id: string) => TREE[id]).map((id: string) => TREE[id]);
      }
      if (where?.archivedAt?.not === null) {
        return Object.values(TREE).filter((p) => p.archivedAt !== null);
      }
      if (where?.OR && Array.isArray(where.OR) && where.OR[0]?.path?.startsWith) {
        const prefixes: string[] = where.OR.map((c: any) => c.path.startsWith);
        return Object.values(TREE).filter((p) => prefixes.some((pre) => p.path.startsWith(pre)));
      }
      if (where?.userId) {
        return Object.values(TREE).filter((p) => p.userId === where.userId && (where.archivedAt === null ? p.archivedAt === null : true));
      }
      return [];
    });
  }

  it('filterCrossProjectEnabledIds & ownedProjectIds exclude descendants of archived ancestor folders', async () => {
    wireProjectTreeMock();

    const filtered = await filterCrossProjectEnabledIds(['archRoot', 'archChild', 'archGrand', 'liveRoot', 'liveChild']);
    expect(filtered).toEqual(['liveRoot', 'liveChild']);

    const owned = await ownedProjectIds('u1');
    expect(owned).toEqual(['liveRoot', 'liveChild']);

    const ownedIncIso = await ownedProjectIds('u1', { includeIsolated: true });
    expect(ownedIncIso).toEqual(['liveRoot', 'liveChild']);

    const withArchived = await filterCrossProjectEnabledIds(['archRoot', 'archChild', 'liveRoot'], { includeArchived: true });
    expect(withArchived).toEqual(['archRoot', 'archChild', 'liveRoot']);
  });

  it('searchPastChats & buildEpisodicBlock exclude chats in archived folders and descendant subfolders', async () => {
    wireProjectTreeMock();

    // Explicit projectId inside archived subtree returns [] immediately when !includeArchived
    const direct = await searchPastChats({ userId: 'u1', exactPhrase: 'secret', projectId: 'archGrand' });
    expect(direct).toEqual([]);
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();

    // Global searchPastChats injects NOT (c."projectId" = ANY(...)) with hidden subtree IDs
    await searchPastChats({ userId: 'u1', exactPhrase: 'budget' });
    const sqlCall = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => String(c[0]).includes('crossmodel_messages'));
    expect(sqlCall).toBeDefined();
    expect(String(sqlCall[0])).toContain('NOT (c."projectId" = ANY(');
    expect(sqlCall.slice(1)).toEqual(
      expect.arrayContaining([expect.arrayContaining(['archRoot', 'archChild', 'archGrand'])]),
    );

    // includeArchived: true skips archive folder hiding
    mockPrisma.$queryRawUnsafe.mockClear();
    await searchPastChats({ userId: 'u1', exactPhrase: 'budget', includeArchived: true });
    const incCall = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => String(c[0]).includes('crossmodel_messages'));
    expect(String(incCall[0])).not.toContain('NOT (c."projectId" = ANY(');

    // buildEpisodicBlock ALSO injects archive subtree exclusion into its FTS SQL
    mockPrisma.$queryRawUnsafe.mockClear();
    await buildEpisodicBlock('u1', 'what did we discuss last week about budgets?', null);
    const ftsCall = mockPrisma.$queryRawUnsafe.mock.calls.find((c: any[]) => String(c[0]).includes('crossmodel_messages'));
    expect(ftsCall).toBeDefined();
    expect(String(ftsCall[0])).toContain('NOT (c."projectId" = ANY($4::text[]))');
    expect(ftsCall[4]).toEqual(expect.arrayContaining(['archRoot', 'archChild', 'archGrand']));
  });
});

describe('Wave-9 F2 — authorizedMemScopes blocks non-owner members from owner-only chat scopes', () => {
  it('blocks project member bob from reading alice ghost/supervisor/projectSupervisor/namedAgent chats while allowing normal shared chat and owner access', async () => {
    const CHATS: Record<string, any> = {
      sharedNormal: { id: 'sharedNormal', userId: 'alice', projectId: 'P1', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, namedAgentId: null },
      aliceGhost: { id: 'aliceGhost', userId: 'alice', projectId: 'P1', ghostMode: true, isSupervisor: false, isProjectSupervisor: false, namedAgentId: null },
      aliceFleetSup: { id: 'aliceFleetSup', userId: 'alice', projectId: 'P1', ghostMode: false, isSupervisor: true, isProjectSupervisor: false, namedAgentId: null },
      aliceProjSup: { id: 'aliceProjSup', userId: 'alice', projectId: 'P1', ghostMode: false, isSupervisor: false, isProjectSupervisor: true, namedAgentId: null },
      aliceNamedAgent: { id: 'aliceNamedAgent', userId: 'alice', projectId: 'P1', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, namedAgentId: 'agent-1' },
    };

    mockPrisma.crossModelChat.findMany.mockImplementation(async ({ where }: any) =>
      where.id.in.filter((id: string) => CHATS[id]).map((id: string) => CHATS[id]));
    mockPrisma.crossModelProject.findMany.mockImplementation(async ({ where }: any) =>
      where.id.in.includes('P1') ? [{ id: 'P1', userId: 'alice', parentId: null }] : []);
    mockPrisma.projectMember.findMany.mockImplementation(async ({ where }: any) =>
      where.userId === 'bob' ? [{ projectId: 'P1' }] : []);

    const scopes = Object.keys(CHATS).map((id) => ({ type: 'session' as const, id }));

    // Member bob sees ONLY the normal shared chat — all 4 owner-only chats are blocked!
    const bobScopes = await authorizedMemScopes('bob', scopes);
    expect(bobScopes.map((s) => s.id)).toEqual(['sharedNormal']);

    // Owner alice retains full access to all 5 of her own chats!
    const aliceScopes = await authorizedMemScopes('alice', scopes);
    expect(aliceScopes.map((s) => s.id)).toEqual(Object.keys(CHATS));
  });
});

describe('Wave-9 F5 — embed-backfill SQL cooldown exclusion, non-negative 429 count & hoisted target spec', () => {
  const NOW = new Date('2026-12-05T12:00:00Z');
  const row = (id: string) => ({ id, title: `t-${id}`, content: `c-${id}`, createdAt: new Date(NOW.getTime() - 3600_000) });

  it('excludes cooled poison IDs in SQL on the next tick and hoists authoritativeEmbedTargetSpec()', async () => {
    const reject400 = Object.assign(new Error('400'), { response: { status: 400, data: { code: 'DataInspectionFailed', message: 'bad' } } });
    // Tick 1: poison row fails with 400 → enters rejectCooldown
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([row('poison-1')])
      .mockResolvedValueOnce([{ nulls: 10, total: 100 }]);
    mockEmbedTextsForSpec.mockRejectedValueOnce(reject400);
    await runMemoryEmbedBackfillOnce({ now: NOW });

    // Tick 2: SQL MUST exclude 'poison-1' via AND NOT (id = ANY($4::text[]))
    mockPrisma.$queryRawUnsafe.mockReset();
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([row('good-1'), row('good-2'), row('good-3')])
      .mockResolvedValueOnce([{ nulls: 7, total: 100 }]);
    mockAuthoritativeEmbedTargetSpec.mockClear();
    mockEmbedTextsForSpec.mockResolvedValue([[0.1, 0.2, 0.3]]);

    const summary = await runMemoryEmbedBackfillOnce({ now: new Date(NOW.getTime() + 5 * 60_000) });
    expect(summary).toContain('embedded 3 failed 0');
    const scanCall = mockPrisma.$queryRawUnsafe.mock.calls[0];
    expect(String(scanCall[0])).toContain('AND NOT (id = ANY($4::text[]))');
    expect(scanCall[4]).toEqual(['poison-1']);
    // Hoisted: called ONCE for 3 rows, not 3 times!
    expect(mockAuthoritativeEmbedTargetSpec).toHaveBeenCalledTimes(1);
  });

  it('never computes negative deadlineStopped when 429 occurs in a tick with cooled rows', async () => {
    const reject400 = Object.assign(new Error('400'), { response: { status: 400, data: { code: 'DataInspectionFailed', message: 'bad' } } });
    const err429 = Object.assign(new Error('429'), { response: { status: 429, data: { code: 'Throttling', message: 'rate limit' } } });

    // Put 2 rows on cooldown (sub-batch fails → per-row isolation rejects both)
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([row('p1'), row('p2')])
      .mockResolvedValueOnce([{ nulls: 5, total: 50 }]);
    mockEmbedTextsForSpec
      .mockRejectedValueOnce(reject400)
      .mockRejectedValueOnce(reject400)
      .mockRejectedValueOnce(reject400);
    await runMemoryEmbedBackfillOnce({ now: NOW });

    // Next tick: mock returns the 2 cooled rows + 2 fresh rows; fresh sub-batch 429s
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([row('p1'), row('p2'), row('f1'), row('f2')])
      .mockResolvedValueOnce([{ nulls: 5, total: 50 }]);
    mockEmbedTextsForSpec.mockRejectedValueOnce(err429);

    const summary = await runMemoryEmbedBackfillOnce({ now: new Date(NOW.getTime() + 5 * 60_000) });
    expect(summary).not.toContain('stopped -');
    expect(summary).toContain('cooldown 2');
    expect(summary).toContain('stopped 1');
  });
});

describe('Wave-9 F6 — Knowledge Graph non-ASCII literals, NUL byte stripping, timer cleanup & cache cap', () => {
  it('does not collide distinct non-ASCII literals ("東京" vs "大阪") on empty normalizeEntityName and strips NUL bytes', async () => {
    // ensureGraphTables runs $executeRawUnsafe; $queryRawUnsafe receives subject upsert + active edges lookup
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([{ id: 'ent_subj' }]) // upsertEntityRow for subject
      .mockResolvedValueOnce([{ id: 'edg_tokyo', object_id: null, object_literal: '東京' }]); // existing active edge

    await upsertGraphTriples({
      userId: 'u1',
      scopeType: 'user',
      scopeId: 'u1',
      triples: [{
        subject: 'Travel\u0000Plan',
        predicate: 'visited_city', // non-functional so both should coexist
        object: '大阪\u0000',
        factText: 'Visited 大阪\u0000 in spring',
      }],
    });

    // Must INSERT a new edge (not UPDATE edg_tokyo!) and strip all NUL bytes
    const insertCall = mockPrisma.$executeRawUnsafe.mock.calls.find((c: any[]) => String(c[0]).includes('INSERT INTO digby_memory_edges'));
    expect(insertCall).toBeDefined();
    const serialized = JSON.stringify(insertCall);
    expect(serialized).not.toContain('\\u0000');
    expect(serialized).toContain('大阪');
    const updateCall = mockPrisma.$executeRawUnsafe.mock.calls.find((c: any[]) => String(c[0]).includes('UPDATE digby_memory_edges\n'));
    expect(updateCall).toBeUndefined();
  });

  it('clears the race timeout in recallGraphContextForTurn on fast resolution and caps topEntityCache at 500', async () => {
    const clearSpy = jest.spyOn(global, 'clearTimeout');
    try {
      await recallGraphContextForTurn({ userId: 'u1', query: 'What is our pricing strategy?', timeoutMs: 5_000 });
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }

    // Exercise 510 unique cache keys in listTopScopeEntities — must not throw and evicts oldest cleanly
    mockPrisma.$queryRawUnsafe.mockResolvedValue([{ canonical_name: 'Acadian Sturgeon', entity_type: 'org' }]);
    for (let i = 0; i < 510; i++) {
      await listTopScopeEntities({ userId: `user-${i}`, projectIds: [`p-${i}`], projectOnly: true });
    }
    // The 0th key was evicted, so calling it again triggers a fresh DB query
    const callsBefore = mockPrisma.$queryRawUnsafe.mock.calls.length;
    await listTopScopeEntities({ userId: 'user-0', projectIds: ['p-0'], projectOnly: true });
    expect(mockPrisma.$queryRawUnsafe.mock.calls.length).toBe(callsBefore + 1);
  });
});
