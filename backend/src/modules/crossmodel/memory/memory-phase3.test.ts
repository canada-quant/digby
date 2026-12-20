/**
 * Memory & Context Upgrade — Phase 3 regression suite:
 *   1. Postgres-native temporal entity knowledge graph (normalization, secret blocking,
 *      bi-temporal supersession, homonym project disambiguation, 1-hop/2-hop recall,
 *      JSON triple extraction parsing)
 *   2. Hierarchical document tree & section-aware RAG contextualization (markdown,
 *      numbered legal/technical headings, ALL-CAPS headings, breadcrumb resolution,
 *      section-aware chunk context replacing blind 0..3000 slice)
 *   3. Progressive-disclosure Tier-0 Memory & Knowledge Manifest (formatting, isolation,
 *      caching)
 *   4. `query_knowledge_graph` & `get_document_outline` platform tool routing & auth
 */

const executeRawMock = jest.fn<any, any[]>(async () => 0);
const queryRawMock = jest.fn<any, any[]>(async () => []);
const storeGetMock = jest.fn<any, any[]>(async () => null);
const storePutMock = jest.fn<any, any[]>(async () => undefined);
const projectDocumentFindUniqueMock = jest.fn<any, any[]>(async () => null);
const projectDocumentFindManyMock = jest.fn<any, any[]>(async () => []);
const projectChunkFindManyMock = jest.fn<any, any[]>(async () => []);
const crossModelProjectFindManyMock = jest.fn<any, any[]>(async () => []);

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: executeRawMock,
    $queryRawUnsafe: queryRawMock,
    projectDocument: {
      findUnique: projectDocumentFindUniqueMock,
      findFirst: jest.fn(async () => null),
      findMany: projectDocumentFindManyMock,
    },
    projectChunk: {
      findMany: projectChunkFindManyMock,
    },
    crossModelProject: {
      findMany: crossModelProjectFindManyMock,
    },
  },
}));
jest.mock('./context-store', () => ({
  __esModule: true,
  storeGet: storeGetMock,
  storePut: storePutMock,
  storeListNamespace: jest.fn(async () => []),
}));

import {
  normalizeEntityName,
  normalizePredicate,
  isFunctionalPredicate,
  graphTextContainsSecret,
  extractQueryEntityCandidates,
  parseExtractedGraphTriples,
  upsertGraphTriples,
  queryKnowledgeGraph,
  recallGraphContextForTurn,
  __resetGraphTablesForTests,
} from './knowledge-graph.service';
import {
  extractDocumentSections,
  resolveSectionForOffset,
  formatCompactDocumentToc,
  buildSectionAwareChunkContext,
  saveDocumentOutline,
} from './doc-outline.service';
import {
  formatMemoryTocBlock,
  buildMemoryTocBlock,
  __clearMemoryTocCacheForTests,
} from './memory-toc.service';
import { executeMemoryTool, MEMORY_TOOL_NAMES } from '../../digby/platform/memory-tools';

beforeEach(() => {
  jest.clearAllMocks();
  __resetGraphTablesForTests();
  __clearMemoryTocCacheForTests();
});

describe('Phase 3A — Temporal Entity Knowledge Graph', () => {
  it('normalizes entity names & predicates and flags functional predicates', () => {
    expect(normalizeEntityName('  Canada Quant Labs! ')).toBe('canada quant labs');
    expect(normalizePredicate('Primary Model')).toBe('primary_model');
    expect(isFunctionalPredicate('pricing')).toBe(true);
    expect(isFunctionalPredicate('status')).toBe(true);
    expect(isFunctionalPredicate('mentions')).toBe(false);
  });

  it('blocks secret-bearing triples from ever entering the graph', async () => {
    expect(graphTextContainsSecret('sk-proj-1234567890abcdef1234567890abcdef')).toBe(true);
    expect(graphTextContainsSecret('Canada Quant uses DeepSeek V4.1 Flash')).toBe(false);

    const res = await upsertGraphTriples({
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'p1',
      triples: [
        {
          subject: 'Production API',
          predicate: 'api_key',
          object: 'sk-proj-1234567890abcdef1234567890abcdef',
          factText: 'Production API uses key sk-proj-1234567890abcdef1234567890abcdef',
        },
      ],
    });
    expect(res.stored).toBe(0);
    expect(res.rejectedSecrets).toBe(1);
  });

  it('supersedes prior active edge on functional predicate updates (bi-temporal truth)', async () => {
    // 1. upsertEntityRow returns ent_cql; 2. active edge query returns old pricing edge
    queryRawMock
      .mockResolvedValueOnce([{ id: 'ent_cql' }])
      .mockResolvedValueOnce([{ id: 'edg_old', object_id: null, object_literal: '$20/month' }]);

    const res = await upsertGraphTriples({
      userId: 'u1',
      scopeType: 'project',
      scopeId: 'p1',
      triples: [
        {
          subject: 'Digby Pro',
          subjectType: 'product',
          predicate: 'pricing',
          object: '$29/month',
          factText: 'Digby Pro pricing changed to $29/month',
        },
      ],
      sourceChatId: 'chat_1',
    });

    expect(res.stored).toBe(1);
    expect(res.superseded).toBe(1);
    const updateCall = executeRawMock.mock.calls.find((c) =>
      String(c[0]).includes('SET valid_to = now()'),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall?.[1]).toEqual(['edg_old']);
  });

  it('extracts multi-word proper nouns, quoted phrases, and distinctive tokens for graph recall', () => {
    const cands = extractQueryEntityCandidates('What did Canada Quant decide about "Mercury Bank" pricing?');
    expect(cands).toContain('canada quant');
    expect(cands).toContain('mercury bank');
    expect(cands).toContain('pricing');
  });

  it('disambiguates same-named entities in favor of current project scope', async () => {
    queryRawMock
      // matchedEntities: same name "Mercury" in current project (prio 0) and another project (prio 2)
      .mockResolvedValueOnce([
        { id: 'ent_proj', canonical_name: 'Mercury', entity_type: 'project', scope_type: 'project', scope_id: 'p_curr', aliases: [], prio: 0 },
        { id: 'ent_other', canonical_name: 'Mercury', entity_type: 'organization', scope_type: 'project', scope_id: 'p_other', aliases: [], prio: 2 },
      ])
      // hop1 edges
      .mockResolvedValueOnce([
        {
          id: 'edg_1',
          subject_id: 'ent_proj',
          subject_name: 'Mercury',
          predicate: 'status',
          object_id: null,
          object_name: null,
          object_literal: 'launching Q3',
          fact_text: 'Mercury internal project is launching Q3',
          confidence: 0.92,
          valid_from: new Date('2026-11-20T00:00:00Z'),
          valid_to: null,
          scope_type: 'project',
          scope_id: 'p_curr',
        },
      ]);

    const res = await queryKnowledgeGraph({
      userId: 'u1',
      query: 'What is Mercury status?',
      projectIds: ['p_curr'],
    });

    expect(res.entities).toHaveLength(1);
    expect(res.entities[0].id).toBe('ent_proj');
    expect(res.edges).toHaveLength(1);
    expect(res.edges[0].factText).toContain('launching Q3');
  });

  it('parses fenced or bare JSON triples from utility extractor', () => {
    const parsed = parseExtractedGraphTriples(
      '```json\n[{"subject":"Digby","subjectType":"product","predicate":"hosted_in","object":"AWS ca-central-1","factText":"Digby is hosted in AWS ca-central-1","supersedes":false}]\n```',
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].subject).toBe('Digby');
    expect(parsed[0].predicate).toBe('hosted_in');
    expect(parseExtractedGraphTriples('not json')).toEqual([]);
  });

  it('suppresses turn graph recall on sharedRestricted chats', async () => {
    const block = await recallGraphContextForTurn({
      userId: 'u1',
      query: 'What is Canada Quant pricing?',
      sharedRestricted: true,
    });
    expect(block).toBe('');
    expect(queryRawMock).not.toHaveBeenCalled();
  });
});

describe('Phase 3B — Hierarchical Document Tree & Section-Aware Contextualization', () => {
  const sampleDoc = `# Master Services Agreement

This agreement governs AI infrastructure consulting services in Canada.

## 1. Scope of Work

The provider delivers sovereign GPU deployment and model hosting.

### 1.1 Supported Models

Models include DeepSeek V4.1 Flash, GLM-5.3, and Kimi K3.

## 2. Commercial Terms

Pricing is denominated in CAD and billed monthly.

### 2.1 Indemnification Caps

Total aggregate liability is capped at twelve months of fees paid.
`;

  it('extracts nested markdown headings with breadcrumb paths and summaries', () => {
    const sections = extractDocumentSections(sampleDoc, 'msa.md');
    expect(sections.length).toBeGreaterThanOrEqual(5);
    const indem = sections.find((s) => s.title.includes('Indemnification'));
    expect(indem).toBeDefined();
    expect(indem?.path).toBe('Master Services Agreement > 2. Commercial Terms > 2.1 Indemnification Caps');
    expect(indem?.summary).toContain('twelve months of fees');

    const offset = sampleDoc.indexOf('twelve months');
    const resolved = resolveSectionForOffset(sections, offset);
    expect(resolved?.path).toContain('2.1 Indemnification Caps');
  });

  it('builds section-aware chunk context containing both TOC and exact parent section', () => {
    const sections = extractDocumentSections(sampleDoc, 'msa.md');
    const indem = sections.find((s) => s.title.includes('Indemnification'))!;
    const ctx = buildSectionAwareChunkContext(sampleDoc, sections, indem);
    expect(ctx).toContain('Document outline:');
    expect(ctx).toContain('Current section: Master Services Agreement > 2. Commercial Terms > 2.1 Indemnification Caps');
    expect(ctx).toContain('twelve months of fees');
    expect(formatCompactDocumentToc(sections)).toContain('- 2.1 Indemnification Caps');
  });

  it('handles numbered legal headings and ALL-CAPS headers', () => {
    const legal = `EXECUTIVE SUMMARY

This proposal covers regional AI hosting across Western Canada.

1. Commercial Structure

Revenue split is 70/30 on net compute margin.

1.1 Data Residency

All inference data stays inside Canadian soil.
`;
    const sections = extractDocumentSections(legal, 'proposal.pdf');
    expect(sections.map((s) => s.title)).toEqual([
      'EXECUTIVE SUMMARY',
      '1. Commercial Structure',
      '1.1 Data Residency',
    ]);
    expect(sections[2].path).toBe('1. Commercial Structure > 1.1 Data Residency');
  });

  it('persists document outline into context-store under ["doc-outline", documentId]', async () => {
    const outline = await saveDocumentOutline('doc_123', 'msa.md', sampleDoc);
    expect(outline.sectionCount).toBeGreaterThanOrEqual(5);
    expect(storePutMock).toHaveBeenCalledWith(
      ['doc-outline', 'doc_123'],
      'v1',
      expect.objectContaining({ documentId: 'doc_123', fileName: 'msa.md' }),
    );
  });
});

describe('Phase 3C — Tier-0 Progressive Disclosure Memory TOC & Tools', () => {
  it('formats a compact KV-cache-stable Memory & Knowledge Manifest', () => {
    const block = formatMemoryTocBlock({
      kbDocs: [{ id: 'doc_1', name: 'MSA.pdf', chunkCount: 42 }],
      entities: [{ name: 'Canada Quant', type: 'company' }],
      pendingLearningsCount: 2,
      siblingProjects: [{ id: 'p2', name: 'Digby Edge' }],
    });
    expect(block).toContain('[MEMORY & KNOWLEDGE MANIFEST — PULL ON DEMAND]');
    expect(block).toContain('"MSA.pdf" (id:doc_1, 42 chunks)');
    expect(block).toContain('Canada Quant (company)');
    expect(block).toContain('Pending workflow learnings awaiting review: 2');
    expect(block).toContain('"Digby Edge"');
  });

  it('returns empty string on sharedRestricted or anonymous callers', async () => {
    expect(await buildMemoryTocBlock({ userId: null, projectId: 'p1' })).toBe('');
    expect(await buildMemoryTocBlock({ userId: 'u1', projectId: 'p1', sharedRestricted: true })).toBe('');
  });

  it('exposes query_knowledge_graph and get_document_outline in MEMORY_TOOL_NAMES and executes get_document_outline with fallback', async () => {
    expect(MEMORY_TOOL_NAMES).toContain('query_knowledge_graph');
    expect(MEMORY_TOOL_NAMES).toContain('get_document_outline');

    projectDocumentFindUniqueMock.mockResolvedValueOnce({
      id: 'doc_legacy',
      name: 'LegacySpec.md',
      projectId: 'p1',
      userId: 'u1',
      chunkCount: 2,
      charCount: 300,
    });
    storeGetMock.mockResolvedValueOnce(null); // legacy doc without saved outline
    projectChunkFindManyMock.mockResolvedValueOnce([
      { content: '# Architecture\n\nBlue-green deploys on EC2.' },
      { content: '## Rollback\n\nAuto rollback on health check fail.' },
    ]);

    const raw = await executeMemoryTool(
      { userId: 'u1', sessionId: 'c1', projectId: 'p1' } as any,
      'get_document_outline',
      { documentId: 'doc_legacy' },
      { platform: {} },
    );
    const parsed = JSON.parse(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.sectionCount).toBe(2);
    expect(parsed.sections[1].path).toBe('Architecture > Rollback');
  });
});
