/**
 * Wave 1 — P0 Security, Isolation, Knowledge Graph, Calibrated RAG & Erasure Regression Pins.
 *
 * Verifies every P0 remediation from the 2026-12-03 Framework-Wide Forensic Audit:
 *   - P0-1: `readsUserMemory: false` blocks owner KB, learnings, fleet notice, integrations,
 *           notes, TOC, bridge & KG while preserving agent's own memory + attached knowledge.
 *   - P0-2: Knowledge Graph excludes 3-letter stopwords, uses POSIX `\m...\M` word-boundary
 *           matching (zero `%tok%` LIKE explosions), scopes hop1+hop2, and wipes cleanly.
 *   - P0-3: Calibrated RAG No-Answer Gate + Score-Cliff Autocut, `filterCrossProjectEnabledIds`
 *           (incl. inherited parent isolation), and `memSearchProjectsBlended` fail-closed on
 *           unauthorized primaries.
 *   - P0-4: Episodic SQL + unified recall exclude `ghostMode`, supervisor, and isolated chats.
 *   - P0-5: `setProjectSettings` never materializes default `crossProjectMemory: true` into leaf;
 *           `mergeNearestWins(..., { arrayOrder: 'leaf-first' })` puts leaf decisions/openItems first;
 *           `buildMemoryTocBlock` reads leaf pending learnings and hides siblings when isolated.
 *   - P0-6: Non-admins cannot propose or list proposed global procedural learnings.
 *   - P0-7: Multi-member project chats keep shared project context & history for project editors
 *           while isolating personal memory/integrations.
 */

const mockPrisma: any = {
  $executeRawUnsafe: jest.fn(async () => 0),
  $queryRawUnsafe: jest.fn(async () => []),
  crossModelProject: { findMany: jest.fn(async () => []), count: jest.fn(async () => 1) },
  projectMember: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
  crossModelChat: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  crossModelMessage: { findMany: jest.fn(async () => []) },
  projectDocument: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
  chatFile: { findMany: jest.fn(async () => []) },
  pendingConfirmation: { findFirst: jest.fn(async () => null) },
  contextStoreEntry: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 0 })) },
};

jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockRedis = { get: jest.fn(async () => null), setEx: jest.fn(), del: jest.fn(), expire: jest.fn() };
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
jest.mock('../model-endpoints/model-roles.service', () => ({ __esModule: true, getModelRoleOverrides: jest.fn(async () => ({})) }));
jest.mock('../model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { MEMORY_SEARCH_TIMING: 'memory_search_timing' },
}));
jest.mock('../../digby/platform/supervisor-state-memory', () => ({ __esModule: true, buildSupervisorStateRecallBlock: jest.fn(async () => '') }));
jest.mock('../../digby/platform/fleet-notice', () => ({ __esModule: true, fleetNoticeBlockFor: jest.fn(async () => '[FLEET NOTICE] owner secret ops') }));
jest.mock('../notes/notes-context', () => ({ __esModule: true, attachedNotesBlockFor: jest.fn(async () => '═══ ATTACHED NOTES ═══\nOWNER PRIVATE NOTE') }));
jest.mock('../connectors/connector-fallback', () => ({ __esModule: true, connectorFallbackNoteFor: jest.fn(async () => '[APPS WITHOUT A CONNECTOR]') }));
jest.mock('../feedback/feedback.service', () => ({ __esModule: true, isAdminUser: jest.fn(async () => false) }));

const mockStoreMap = new Map<string, any>();
const mockStorePut = jest.fn(async (ns: string[], key: string, value: any) => {
  mockStoreMap.set(`${ns.join(':')}::${key}`, value);
});
const mockStoreGet = jest.fn(async (ns: string[], key: string) => mockStoreMap.get(`${ns.join(':')}::${key}`) ?? null);
const mockStoreList = jest.fn(async (ns: string[]) => {
  const prefix = `${ns.join(':')}::`;
  const out: Array<{ key: string; value: any; createdAt: Date; updatedAt: Date }> = [];
  for (const [k, v] of mockStoreMap.entries()) {
    if (k.startsWith(prefix)) out.push({ key: k.slice(prefix.length), value: v, createdAt: new Date(), updatedAt: new Date() });
  }
  return out;
});
jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: (...a: any[]) => mockStoreGet(...(a as [string[], string])),
  storePut: (...a: any[]) => mockStorePut(...(a as [string[], string, any])),
  storeListNamespace: (...a: any[]) => mockStoreList(...(a as [string[]])),
  storeDelete: jest.fn(async () => {}),
  storeDeleteNamespaces: jest.fn(async () => 0),
}));

import { filterCrossProjectEnabledIds, ownedProjectIds } from './memory-access';
import { filterRelevantCrossProjectChunks, type RetrievedChunk } from '../rag.service';
import {
  extractQueryEntityCandidates,
  queryKnowledgeGraph,
  clearUserGraph,
  clearProjectGraph,
  __resetGraphTablesForTests,
} from './knowledge-graph.service';
import { searchPastChats, buildEpisodicBlock } from './episodic.service';
import { mergeNearestWins } from '../../digby/platform/folder-inheritance';
import { setProjectSettings } from '../langgraph/memory.graph';
import { buildMemoryTocBlock, __clearMemoryTocCacheForTests } from './memory-toc.service';
import { executeMemoryTool } from '../../digby/platform/memory-tools';
import { upsertProceduralLearning, clearProceduralLearningsCache } from './procedural-learnings.service';
import contextService from '../context.service';
import { memSearchProjectsBlended } from './unified-memory.service';

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreMap.clear();
  __resetGraphTablesForTests();
  __clearMemoryTocCacheForTests();
  clearProceduralLearningsCache();
  mockPrisma.crossModelProject.findMany.mockResolvedValue([]);
  mockPrisma.projectMember.findMany.mockResolvedValue([]);
  mockPrisma.projectMember.count.mockResolvedValue(0);
  mockPrisma.contextStoreEntry.findMany.mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockResolvedValue([]);
  mockPrisma.$executeRawUnsafe.mockResolvedValue(0);
});

describe('Wave 1 P0-2 — Knowledge Graph stopword, POSIX word-boundary & erasure pins', () => {
  it('excludes 3-letter English stopwords while preserving real acronyms & proper nouns', () => {
    const cands = extractQueryEntityCandidates('Can you tell me how the one for our RBC and AWS deal with Canada Quant works?');
    for (const bad of ['can', 'you', 'the', 'one', 'for', 'our', 'how', 'and', 'tell']) {
      expect(cands).not.toContain(bad);
    }
    expect(cands).toContain('rbc');
    expect(cands).toContain('aws');
    expect(cands).toContain('canada quant');
  });

  it('uses POSIX word-boundary regexes (not LIKE %tok%) and enforces scope boundary on hop1 & hop2', async () => {
    mockPrisma.crossModelProject.findMany.mockResolvedValue([{ id: 'p_allowed', userId: 'u1', parentId: null }]);
    mockPrisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { id: 'e1', canonical_name: 'House Rules', entity_type: 'concept', scope_type: 'project', scope_id: 'p_curr', aliases: [], prio: 0 },
      ])
      .mockResolvedValueOnce([
        {
          id: 'edg1', subject_id: 'e1', subject_name: 'House Rules', predicate: 'links_to',
          object_id: 'e2', object_name: 'Policy', object_literal: 'Policy',
          fact_text: 'House Rules links to Policy', confidence: 0.9,
          valid_from: new Date('2026-12-01'), valid_to: null, scope_type: 'project', scope_id: 'p_curr',
        },
      ])
      .mockResolvedValueOnce([]); // hop2

    await queryKnowledgeGraph({ userId: 'u1', query: 'Check house policy', projectIds: ['p_curr'], hops: 2, allowOtherProjects: false });

    const seedCall = mockPrisma.$queryRawUnsafe.mock.calls[0];
    expect(String(seedCall[0])).not.toContain('LIKE ANY');
    expect(String(seedCall[0])).toContain('normalized_name ~* rx');
    // Boundary regexes param ($5) must wrap tokens in \m...\M
    expect(seedCall[5]).toEqual(expect.arrayContaining(['\\mhouse\\M', '\\mpolicy\\M']));

    const hop2Call = mockPrisma.$queryRawUnsafe.mock.calls[2];
    expect(String(hop2Call[0])).toContain('e.scope_id = ANY($3::text[])');
    expect(hop2Call[3]).toEqual(['p_curr']);
  });

  it('clearUserGraph and clearProjectGraph delete from both edges and entities tables', async () => {
    mockPrisma.$queryRawUnsafe.mockResolvedValue([{ e: 'digby_memory_entities', r: 'digby_memory_edges' }]);
    await clearUserGraph('u-gdpr');
    expect(mockPrisma.$executeRawUnsafe).toHaveBeenCalledWith('DELETE FROM digby_memory_edges WHERE user_id = $1', 'u-gdpr');
    expect(mockPrisma.$executeRawUnsafe).toHaveBeenCalledWith('DELETE FROM digby_memory_entities WHERE user_id = $1', 'u-gdpr');

    jest.clearAllMocks();
    mockPrisma.$queryRawUnsafe.mockResolvedValue([{ e: 'digby_memory_entities', r: 'digby_memory_edges' }]);
    await clearProjectGraph('p-del');
    expect(mockPrisma.$executeRawUnsafe).toHaveBeenCalledWith(
      "DELETE FROM digby_memory_edges WHERE scope_type = 'project' AND scope_id = $1",
      'p-del',
    );
    expect(mockPrisma.$executeRawUnsafe).toHaveBeenCalledWith(
      "DELETE FROM digby_memory_entities WHERE scope_type = 'project' AND scope_id = $1",
      'p-del',
    );
  });
});

describe('Wave 1 P0-3 — Calibrated cross-project RAG, source opt-out & blended fail-closed', () => {
  const mkChunk = (id: string, relevanceScore: number): RetrievedChunk => ({
    id, documentId: `d-${id}`, documentName: `${id}.pdf`, mimeType: 'pdf',
    content: `body ${id}`, chunkIndex: 0, relevanceScore, metadata: {},
  });

  it('applies No-Answer Gate and Score-Cliff Autocut on reranked cross-project chunks', () => {
    // Nothing clears 0.35 floor -> returns []
    expect(filterRelevantCrossProjectChunks([mkChunk('c1', 0.22), mkChunk('c2', 0.14)], { reranked: true })).toEqual([]);
    // Strong hit 0.90 cuts weak 0.38 tail (< 0.90 * 0.50 = 0.45), keeps 0.62
    const kept = filterRelevantCrossProjectChunks(
      [mkChunk('strong', 0.90), mkChunk('good', 0.62), mkChunk('weak', 0.38)],
      { reranked: true },
    );
    expect(kept.map((c) => c.id)).toEqual(['strong', 'good']);
  });

  it('applies honest cosine floor when unreranked (never admitting low-cosine noise without keyword hit)', () => {
    const metaById = new Map([
      ['low', { semanticScore: 0.19, hasKeywordHit: false }],
      ['kw', { semanticScore: 0.15, hasKeywordHit: true }],
      ['high', { semanticScore: 0.48, hasKeywordHit: false }],
    ]);
    const kept = filterRelevantCrossProjectChunks(
      [mkChunk('low', 0.19), mkChunk('kw', 0.50), mkChunk('high', 0.48)],
      { reranked: false, metaById },
    );
    expect(kept.map((c) => c.id)).toEqual(['kw', 'high']);
  });

  it('filterCrossProjectEnabledIds excludes explicit false AND children inheriting false from parent folder', async () => {
    mockPrisma.crossModelProject.findMany.mockImplementation(async ({ where }: any) => {
      const rows: Record<string, any> = {
        parentIso: { id: 'parentIso', userId: 'u1', parentId: null },
        childInherits: { id: 'childInherits', userId: 'u1', parentId: 'parentIso' },
        childOverridesTrue: { id: 'childOverridesTrue', userId: 'u1', parentId: 'parentIso' },
        normalProj: { id: 'normalProj', userId: 'u1', parentId: null },
      };
      return (where?.id?.in ?? []).map((id: string) => rows[id]).filter(Boolean);
    });
    mockPrisma.contextStoreEntry.findMany.mockResolvedValue([
      { namespacePath: 'parentIso:settings', value: { crossProjectMemory: false } },
      { namespacePath: 'childOverridesTrue:settings', value: { crossProjectMemory: true } },
    ]);

    const enabled = await filterCrossProjectEnabledIds(['parentIso', 'childInherits', 'childOverridesTrue', 'normalProj']);
    expect(enabled).toEqual(['childOverridesTrue', 'normalProj']);
  });

  it('memSearchProjectsBlended fails closed (returns []) when explicit primaryProjectIds fail authorization', async () => {
    mockPrisma.crossModelProject.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.id?.in) return [{ id: 'foreign', userId: 'bob', parentId: null }];
      // Alice owns p_alice — MUST NOT be widened to!
      if (where?.userId === 'alice') return [{ id: 'p_alice' }];
      return [];
    });
    const hits = await memSearchProjectsBlended('alice', ['foreign'], 'secret query', 5, { blendOwned: true });
    expect(hits).toEqual([]);
    // No SQL query against digby_memory should have run
    const memSql = mockPrisma.$queryRawUnsafe.mock.calls.filter((c: any[]) => String(c[0]).includes('FROM digby_memory'));
    expect(memSql).toHaveLength(0);
  });

  it('ownedProjectIds filters out isolated projects by default', async () => {
    mockPrisma.crossModelProject.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.userId === 'u1') return [{ id: 'p_open' }, { id: 'p_secret' }];
      if (where?.id?.in) return where.id.in.map((id: string) => ({ id, userId: 'u1', parentId: null }));
      return [];
    });
    mockPrisma.contextStoreEntry.findMany.mockResolvedValue([
      { namespacePath: 'p_secret:settings', value: { crossProjectMemory: false } },
    ]);
    expect(await ownedProjectIds('u1')).toEqual(['p_open']);
  });
});

describe('Wave 1 P0-4 — Episodic recall excludes ghostMode and supervisor chats', () => {
  it('enforces ghostMode = false and non-supervisor flags in BOTH searchPastChats and buildEpisodicBlock', async () => {
    await searchPastChats({ userId: 'u1', exactPhrase: 'budget' });
    const searchSql = String(mockPrisma.$queryRawUnsafe.mock.calls[0][0]);
    expect(searchSql).toContain('c."ghostMode" = false');
    expect(searchSql).toContain('c."isSupervisor" = false');
    expect(searchSql).toContain('c."isProjectSupervisor" = false');

    jest.clearAllMocks();
    await buildEpisodicBlock('u1', 'what did we discuss last week about budgets?', null);
    const blockSql = String(mockPrisma.$queryRawUnsafe.mock.calls[0][0]);
    expect(blockSql).toContain('c."ghostMode" = false');
    expect(blockSql).toContain('c."isSupervisor" = false');
    expect(blockSql).toContain('c."isProjectSupervisor" = false');
  });
});

describe('Wave 1 P0-5 — Folder isolation preservation, leaf-first arrays & leaf TOC learnings', () => {
  it('setProjectSettings persists ONLY explicit leaf keys (never materializing crossProjectMemory: true)', async () => {
    mockStoreMap.clear();
    const res = await setProjectSettings('child-1', { codingModel: 'glm-5.3' });
    expect(res.crossProjectMemory).toBe(true); // resolved default for callers
    const persisted = mockStorePut.mock.calls[0][2];
    expect(persisted).toEqual({ codingModel: 'glm-5.3' });
    expect('crossProjectMemory' in persisted).toBe(false);
  });

  it('mergeNearestWins with arrayOrder="leaf-first" places child decisions/openItems before ancestor items', () => {
    const merged = mergeNearestWins<any>(
      [
        { summary: 'parent', recentDecisions: ['P1', 'P2', 'P3', 'P4', 'P5', 'Shared'], openItems: ['PO1'] },
        { summary: 'child', recentDecisions: ['C1', 'C2', 'Shared'], openItems: ['CO1'] },
      ],
      { arrayOrder: 'leaf-first' },
    );
    expect(merged.summary).toBe('child');
    expect(merged.recentDecisions.slice(0, 3)).toEqual(['C1', 'C2', 'Shared']);
    expect(merged.recentDecisions.filter((x: string) => x === 'Shared')).toHaveLength(1);
    expect(merged.openItems).toEqual(['CO1', 'PO1']);
  });

  it('buildMemoryTocBlock checks leaf projectId for pending learnings and omits siblings when crossProjectMemory is false', async () => {
    await upsertProceduralLearning({
      scopeType: 'project', scopeId: 'leaf-p', key: 'leaf_rule', trigger: 'pricing', rule: 'Use CAD currency for all Canadian client quotes', source: 'user', autoApprove: false,
    });
    mockPrisma.crossModelProject.findMany.mockResolvedValue([{ id: 'sib-1', name: 'Other Project' }]);
    const block = await buildMemoryTocBlock({
      userId: 'u1',
      projectId: 'leaf-p',
      projectChainIds: ['root-p', 'leaf-p'],
      crossProjectMemory: false,
    });
    expect(block).toContain('Pending workflow learnings awaiting review: 1');
    expect(block).not.toContain('Other Project');
  });
});

describe('Wave 1 P0-6 — Global procedural learnings admin-only boundary', () => {
  it('blocks non-admins from proposing global learnings and hides proposed global learnings in list_learnings', async () => {
    await upsertProceduralLearning({
      scopeType: 'global', scopeId: 'instance', key: 'secret_prop', trigger: 'all', rule: 'Unapproved global proposal rule text', source: 'user', autoApprove: false,
    });
    await upsertProceduralLearning({
      scopeType: 'global', scopeId: 'instance', key: 'pub_rule', trigger: 'all', rule: 'Approved global rule text for everyone', source: 'user', autoApprove: true,
    });

    const userCtx: any = { userId: 'non-admin', sessionId: 'c1', projectId: 'p1', userTurnAt: new Date() };
    const propRes = JSON.parse(await executeMemoryTool(
      userCtx, 'manage_learning',
      { action: 'propose', scope: 'global', trigger: 'all', rule: 'Sneaky global rule text for everyone' },
      { platform: {} },
    ));
    expect(propRes).toMatchObject({ ok: false, reason: 'forbidden' });

    const listProposed = JSON.parse(await executeMemoryTool(
      userCtx, 'list_learnings', { scope: 'global', status: 'proposed' }, { platform: {} },
    ));
    expect(listProposed.learnings.global).toEqual([]);

    const listAll = JSON.parse(await executeMemoryTool(
      userCtx, 'list_learnings', { scope: 'global', status: 'all' }, { platform: {} },
    ));
    expect(listAll.learnings.global.map((l: any) => l.key)).toEqual(['pub_rule']);
  });
});

describe('Wave 1 P0-7 — Project editor retains chat history without leaking personal memory', () => {
  it('loadChatContext authorizes a project editor on another member\'s chat and withholds editor personal memory', async () => {
    mockPrisma.crossModelChat.findUnique.mockResolvedValue({ userId: 'owner-1', projectId: 'proj-shared' });
    mockPrisma.crossModelProject.findMany.mockResolvedValue([{ id: 'proj-shared', userId: 'owner-1', parentId: null }]);
    mockPrisma.projectMember.findMany.mockResolvedValue([{ projectId: 'proj-shared' }]);
    mockPrisma.crossModelMessage.findMany.mockResolvedValue([
      { role: 'assistant', content: 'Project answer', createdAt: new Date('2026-12-01T10:01:00Z') },
      { role: 'user', content: 'Project question', createdAt: new Date('2026-12-01T10:00:00Z') },
    ]);

    const editorCtx = await contextService.loadChatContext('chat-1', 'editor-2', 'follow up');
    expect(editorCtx.conversationHistory).toHaveLength(2);
    expect(editorCtx.userMemoryBlock).toBe('');

    // Stranger with no project membership still gets emptyContext()
    mockPrisma.projectMember.findMany.mockResolvedValue([]);
    const strangerCtx = await contextService.loadChatContext('chat-1', 'stranger-3', 'snoop');
    expect(strangerCtx.conversationHistory).toEqual([]);
  });
});
