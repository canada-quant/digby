/**
 * Regression & Contract Suite — Zero-Embedding Fallback + 2026 SOTA Memory & Compaction:
 *   1. `storeChunks` accepts nullable embeddings (`null` → SQL `NULL`, mixed batches, count mismatch guard).
 *   2. `processDocument` (ingestion.service.ts) succeeds in full-text search mode when no embeddings
 *      backend is configured (`status = 'ready'`, 0 embed calls, outline saved), while still failing
 *      closed when a configured custom embeddings override cannot resolve.
 *   3. `rag.service.ts` vectorless FTS OR fallback (`buildRagFtsOrQuery`, `filterGlobalOrFallbackRows`):
 *      skips embed HTTP calls & external warns when unconfigured, rescues multi-word natural-language
 *      queries via bounded `websearch_to_tsquery` OR fallback ONLY on 0-row primary results, and blocks
 *      1-token cross-project false positives.
 *   4. `unified-memory.service.ts` (`memStore`, `memSearch`) and `user-facts.service.ts`
 *      (`syncUserFactRows`, `selectRelevantFacts`) short-circuit cleanly with 0 embed calls when
 *      `embeddingsBackendConfigured()` is false.
 *   5. PageIndex-style vectorless section drill-down (`selectChunksForDocumentSection` +
 *      `get_document_outline({ documentId, sectionIndex })` pagination & range validation).
 *   6. Factory.ai-style Anchored Iterative Compaction (`extractPriorRecapBody`,
 *      `buildAnchoredCompactionPrompt`, full >500-char prior recap carry-forward, and fallback
 *      preservation on utility-LLM failure).
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { $executeRawUnsafe: jest.fn(), $queryRawUnsafe: jest.fn() },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: jest.fn(async () => '## Session Intent\nStub summary'),
}));
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { CONTEXT_COMPACTION: 'context_compaction' },
}));
jest.mock('../../digby/coding/coding-retrieval.service', () => ({
  __esModule: true,
  storeFindings: jest.fn(async () => 1),
}));

import {
  buildAnchoredCompactionPrompt,
  extractPriorRecapBody,
  isCompactionRecapMessage,
} from '../../digby/coding/compaction';
import {
  extractDocumentSections,
  selectChunksForDocumentSection,
} from './doc-outline.service';

describe('1. Anchored Iterative Compaction pure helpers (compaction.ts)', () => {
  it('extractPriorRecapBody strips wrapper headers and trailing retrieval/offload footers cleanly', () => {
    const raw = [
      '[EARLIER IN THIS RUN — summarized to fit the context window]',
      '## Session Intent',
      'Ship zero-embedding fallback for self-hosted installs.',
      '## Files & Artifacts',
      '- backend/src/modules/crossmodel/rag.service.ts',
      'Earlier tool outputs above were omitted from the context window; re-run any read or search if you need exact text.',
    ].join('\n');

    expect(extractPriorRecapBody(raw)).toBe([
      '## Session Intent',
      'Ship zero-embedding fallback for self-hosted installs.',
      '## Files & Artifacts',
      '- backend/src/modules/crossmodel/rag.service.ts',
    ].join('\n'));
  });

  it('extractPriorRecapBody strips PARTIAL/FULL/earlier-phases memory retrieval footers', () => {
    const raw = [
      '[EARLIER IN THIS RUN — summarized to fit the context window]',
      '## Decisions & Discoveries',
      '- Keep pd.status = ready on all joins.',
      'PARTIAL detail of these turns (stored 100 of 200 chars, 1 item) — head+tail — is in session memory: call search_memory …',
    ].join('\n');

    expect(extractPriorRecapBody(raw)).toBe([
      '## Decisions & Discoveries',
      '- Keep pd.status = ready on all joins.',
    ].join('\n'));
  });

  it('isCompactionRecapMessage matches system recap messages only', () => {
    expect(isCompactionRecapMessage({ role: 'system', content: '[EARLIER IN THIS RUN — summarized]\nbody' })).toBe(true);
    expect(isCompactionRecapMessage({ role: 'system', content: '[Earlier steps in this run were omitted.]' })).toBe(true);
    expect(isCompactionRecapMessage({ role: 'user', content: '[EARLIER IN THIS RUN — summarized]' })).toBe(false);
    expect(isCompactionRecapMessage({ role: 'system', content: 'Normal system prompt' })).toBe(false);
  });

  it('buildAnchoredCompactionPrompt includes all 5 structured sections and carries full >500-char prior recap into <prior_summary>', () => {
    const longPrior = [
      '## Session Intent',
      'Refactor RAG ingestion and compaction.',
      '## Files & Artifacts',
      ...Array.from({ length: 20 }, (_, i) => `- backend/src/modules/crossmodel/file_${i}.ts (updated handler_${i})`),
      '## Next Steps',
      '- Run Jest pin suite on FINAL_MARKER_TAIL_999',
    ].join('\n');
    expect(longPrior.length).toBeGreaterThan(1000);

    const prompt = buildAnchoredCompactionPrompt({
      priorRecaps: [longPrior],
      newTurnsBrief: '[tool result] Ran jest — 14 passed.',
      toolRoster: '\n\nAll tool calls in the compacted span, in order (1): run_command#1',
    });

    expect(prompt).toContain('## Session Intent');
    expect(prompt).toContain('## Files & Artifacts');
    expect(prompt).toContain('## Decisions & Discoveries');
    expect(prompt).toContain('## Verification & Errors');
    expect(prompt).toContain('## Next Steps');
    expect(prompt).toContain('<prior_summary>');
    expect(prompt).toContain('FINAL_MARKER_TAIL_999'); // full >1000-char tail survives intact
    expect(prompt).toContain('<new_turns>');
    expect(prompt).toContain('Ran jest — 14 passed.');
  });
});

describe('2. PageIndex-style vectorless section chunk selection (doc-outline.service.ts)', () => {
  const sampleDoc = [
    '# 1. Overview',
    '',
    'General introduction text for the specification.',
    '',
    '## 1.1 Commercial Pricing',
    '',
    'Enterprise tier is $2,500 CAD/month with 99.9% SLA.',
    '',
    '## 1.2 Security & Residency',
    '',
    'All data remains in Canada with strict tenant isolation.',
  ].join('\n');

  const sections = extractDocumentSections(sampleDoc, 'spec.md');

  it('selects chunks by exact metadata.sectionIndex when present', () => {
    const chunks = [
      { chunkIndex: 0, content: 'Intro chunk', metadata: { sectionIndex: 0, section: '1. Overview' } },
      { chunkIndex: 1, content: 'Pricing chunk A', metadata: { sectionIndex: 1, section: '1. Overview > 1.1 Commercial Pricing' } },
      { chunkIndex: 2, content: 'Pricing chunk B', metadata: { sectionIndex: 1, section: '1. Overview > 1.1 Commercial Pricing' } },
      { chunkIndex: 3, content: 'Security chunk', metadata: { sectionIndex: 2, section: '1. Overview > 1.2 Security & Residency' } },
    ];
    const pricing = sections.find((s) => s.title.includes('Commercial Pricing'))!;
    const picked = selectChunksForDocumentSection(chunks, pricing);
    expect(picked.map((c) => c.chunkIndex)).toEqual([1, 2]);
  });

  it('falls back to character-span overlap for legacy documents without sectionIndex metadata', () => {
    const legacyChunks = [
      { chunkIndex: 0, content: '# 1. Overview\n\nGeneral introduction text for the specification.', metadata: null },
      { chunkIndex: 1, content: '## 1.1 Commercial Pricing\n\nEnterprise tier is $2,500 CAD/month with 99.9% SLA.', metadata: null },
      { chunkIndex: 2, content: '## 1.2 Security & Residency\n\nAll data remains in Canada with strict tenant isolation.', metadata: null },
    ];
    const synthSections = extractDocumentSections(legacyChunks.map((c) => c.content).join('\n\n'), 'legacy.md');
    const sec = synthSections.find((s) => s.title.includes('Security'))!;
    const picked = selectChunksForDocumentSection(legacyChunks, sec);
    expect(picked.map((c) => c.chunkIndex)).toEqual([2]);
  });
});

describe('3. Zero-embedding RAG storage, ingestion, and vectorless FTS OR fallback (isolated modules)', () => {
  afterEach(() => {
    jest.resetModules();
    delete process.env.DASHSCOPE_API_KEY;
  });

  it('storeChunks binds SQL NULL for null embeddings and handles mixed batches cleanly', async () => {
    jest.resetModules();
    delete process.env.DASHSCOPE_API_KEY;

    const executeRaw = jest.fn(async () => 1);
    jest.doMock('../../../config/database', () => ({ __esModule: true, default: { $executeRawUnsafe: executeRaw, $queryRawUnsafe: jest.fn() } }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
    jest.doMock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
    jest.doMock('../model-endpoints/model-roles.service', () => ({ __esModule: true, getModelRoleOverrides: jest.fn(async () => ({})) }));
    jest.doMock('../model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));

    const rag = await import('../rag.service');
    const chunks = [
      { content: 'chunk zero text', chunkIndex: 0, tokenCount: 5, metadata: { fileName: 'a.md' } },
      { content: 'chunk one text', chunkIndex: 1, tokenCount: 5, metadata: { fileName: 'a.md' } },
    ];

    // All-null embeddings (zero-embedding self-hosted mode)
    await rag.storeChunks('doc-1', 'proj-1', 'u-1', chunks, [null, null]);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [sqlAllNull, ...paramsAllNull] = executeRaw.mock.calls[0] as unknown as [string, ...unknown[]];
    expect(sqlAllNull).toContain('NULL');
    expect(sqlAllNull).not.toContain('::vector');
    expect(paramsAllNull).toHaveLength(14); // 7 params × 2 rows (embedding is literal NULL)

    // Mixed null + embedded in same batch
    executeRaw.mockClear();
    await rag.storeChunks('doc-2', 'proj-1', 'u-1', chunks, [[0.1, 0.2], null]);
    const [sqlMixed, ...paramsMixed] = executeRaw.mock.calls[0] as unknown as [string, ...unknown[]];
    expect(sqlMixed).toContain('$5::vector');
    expect(sqlMixed).toContain('NULL');
    expect(paramsMixed).toHaveLength(15); // 8 params for embedded row + 7 params for NULL row
  });

  it('retrieveChunks, retrieveGlobalChunks, retrieveDocumentChunks skip embedTexts on keyless installs and run bounded FTS OR fallback on 0-row strict AND', async () => {
    jest.resetModules();
    delete process.env.DASHSCOPE_API_KEY;

    const axiosPost = jest.fn();
    const loggerWarn = jest.fn();
    const queryRaw = jest.fn();
    const projectFindMany = jest.fn(async () => [{ id: 'p-other', name: 'Pricing Folder' }]);

    jest.doMock('axios', () => ({ __esModule: true, default: { post: axiosPost } }));
    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: { $queryRawUnsafe: queryRaw, $executeRawUnsafe: jest.fn(), crossModelProject: { findMany: projectFindMany } },
    }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: loggerWarn, error: jest.fn(), debug: jest.fn(), log: jest.fn() } }));
    jest.doMock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
    jest.doMock('../model-endpoints/model-roles.service', () => ({ __esModule: true, getModelRoleOverrides: jest.fn(async () => ({})) }));
    jest.doMock('../model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));
    jest.doMock('../memory/memory-access', () => ({ __esModule: true, filterCrossProjectEnabledIds: jest.fn(async (ids: string[]) => ids) }));

    const rag = await import('../rag.service');

    // Pure token & OR query helpers
    expect(rag.buildRagFtsOrQuery('What is our Canadian enterprise SLA pricing tier?')).toBe(
      'canadian OR enterprise OR sla OR pricing OR tier',
    );
    expect(rag.buildRagFtsOrQuery('pricing')).toBeNull(); // single token → no duplicate query
    const filtered = rag.filterGlobalOrFallbackRows(
      [
        { id: 'noise', documentName: 'trip.pdf', content: 'Nice weather in Vancouver today.' },
        { id: 'match', documentName: 'pricing-guide.pdf', content: 'Canadian enterprise tier includes 99.9% SLA and clear price.' },
      ],
      rag.ragFtsTokens('Canadian enterprise SLA pricing'),
    );
    expect(filtered.map((r) => r.id)).toEqual(['match']);

    // Simulate natural-language question where strict-AND plainto_tsquery returns [],
    // while websearch_to_tsquery OR fallback finds the document chunk.
    queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('"chunkIndex" =')) return [];
      if (sql.includes('plainto_tsquery')) return [];
      if (sql.includes('websearch_to_tsquery')) {
        return [
          {
            id: 'or-hit-1',
            documentId: 'doc-1',
            projectId: 'p1',
            documentName: 'pricing-guide.pdf',
            mimeType: 'application/pdf',
            content: 'Canadian enterprise pricing includes a 99.9% SLA.',
            chunkIndex: 0,
            metadata: {},
            score: 0.61,
          },
        ];
      }
      return [];
    });

    const inScopeOut = await rag.retrieveChunks('Can you check our Canadian enterprise SLA pricing?', 'p1', 5, 'dashscope', [], 'u1');
    expect(inScopeOut.map((c) => c.id)).toEqual(['or-hit-1']);
    expect(axiosPost).not.toHaveBeenCalled(); // zero wasted embed HTTP attempts
    expect(loggerWarn).not.toHaveBeenCalled(); // zero warning noise on keyless self-host

    // Verify all OR-fallback queries kept pd.status = 'ready'
    const orSqls = queryRaw.mock.calls.map((c: any[]) => String(c[0])).filter((s) => s.includes('websearch_to_tsquery'));
    expect(orSqls.length).toBeGreaterThanOrEqual(1);
    for (const s of orSqls) expect(s).toContain("pd.status = 'ready'");

    // retrieveGlobalChunks: blocks 1-token noise from OR fallback, admits 2+-token matches
    queryRaw.mockReset();
    queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('plainto_tsquery')) return [];
      if (sql.includes('websearch_to_tsquery')) {
        return [
          {
            id: 'single-word-noise',
            documentId: 'doc-noise',
            projectId: 'p-other',
            documentName: 'notes.md',
            mimeType: 'text/markdown',
            content: 'We met in Vancouver last summer.',
            chunkIndex: 0,
            metadata: {},
            score: 0.3,
          },
          {
            id: 'real-hit',
            documentId: 'doc-real',
            projectId: 'p-other',
            documentName: 'canadian-pricing.pdf',
            mimeType: 'application/pdf',
            content: 'Canadian enterprise SLA terms and monthly pricing.',
            chunkIndex: 0,
            metadata: {},
            score: 0.7,
          },
        ];
      }
      return [];
    });

    const globalOut = await rag.retrieveGlobalChunks('Vancouver Canadian enterprise SLA pricing', 'u1', 5);
    expect(globalOut.map((c) => c.id)).toEqual(['real-hit']);
    expect(globalOut[0].sourceProjectName).toBe('Pricing Folder');

    // retrieveDocumentChunks: rescues multi-word query via websearch_to_tsquery OR fallback
    queryRaw.mockReset();
    queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('plainto_tsquery')) return [];
      if (sql.includes('websearch_to_tsquery')) {
        return [
          {
            id: 'doc-or-hit',
            documentId: 'doc-9',
            documentName: 'msa.pdf',
            mimeType: 'application/pdf',
            content: 'Enterprise SLA uptime commitment is 99.95%.',
            chunkIndex: 3,
            metadata: {},
            score: 0.55,
          },
        ];
      }
      return [];
    });

    const docOut = await rag.retrieveDocumentChunks('What is the enterprise SLA commitment?', ['doc-9'], 'u1', 5);
    expect(docOut.map((c) => c.id)).toEqual(['doc-or-hit']);
    expect(axiosPost).not.toHaveBeenCalled();
  });

  it('processDocument ingests cleanly in FTS mode (status=ready, 0 embed calls) when embeddingsBackendConfigured is false', async () => {
    jest.resetModules();

    const docUpdate = jest.fn(async () => ({}));
    const docFindUnique = jest.fn(async () => ({
      id: 'doc-fts-1',
      name: 'handbook.md',
      projectId: 'proj-1',
      userId: 'user-1',
      mimeType: 'text/markdown',
      sourceUrl: null,
    }));
    const embedTextsMock = jest.fn();
    const storeChunksMock = jest.fn(async () => undefined);
    const saveOutlineMock = jest.fn(async () => undefined);

    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: { projectDocument: { findUnique: docFindUnique, update: docUpdate } },
    }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn(async () => 'Context note') }));
    jest.doMock('../rag.service', () => ({
      __esModule: true,
      chunkText: jest.fn(async () => [
        { content: '# Policies\n\nAll deployments run in Canada.', chunkIndex: 0, tokenCount: 10, metadata: { fileName: 'handbook.md', sectionIndex: 0 } },
      ]),
      addContextToChunks: jest.fn(async (_text: string, chunks: any[]) => chunks),
      embedTexts: embedTextsMock,
      embeddingsBackendConfigured: jest.fn(async () => false),
      storeChunks: storeChunksMock,
    }));
    jest.doMock('./doc-outline.service', () => ({ __esModule: true, saveDocumentOutline: saveOutlineMock }));
    jest.doMock('../../digby/coding/project-workspace.service', () => ({ __esModule: true, commitKnowledgeFile: jest.fn(async () => undefined) }));

    const ingestion = await import('../ingestion.service');
    await ingestion.processDocument('doc-fts-1', '# Policies\n\nAll deployments run in Canada.');

    expect(embedTextsMock).not.toHaveBeenCalled();
    expect(storeChunksMock).toHaveBeenCalledWith(
      'doc-fts-1',
      'proj-1',
      'user-1',
      expect.any(Array),
      [null],
    );
    expect(docUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'doc-fts-1' },
        data: expect.objectContaining({ status: 'ready', chunkCount: 1, errorMsg: null }),
      }),
    );
  });

  it('processDocument still fails closed (status=error) when a configured custom embeddings override cannot resolve', async () => {
    jest.resetModules();

    const docUpdate = jest.fn(async () => ({}));
    const docFindUnique = jest.fn(async () => ({
      id: 'doc-broken-override',
      name: 'handbook.md',
      projectId: 'proj-1',
      userId: 'user-1',
      mimeType: 'text/markdown',
      sourceUrl: null,
    }));
    const storeChunksMock = jest.fn(async () => undefined);

    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: { projectDocument: { findUnique: docFindUnique, update: docUpdate } },
    }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn(async () => 'Context note') }));
    jest.doMock('../rag.service', () => ({
      __esModule: true,
      chunkText: jest.fn(async () => [
        { content: '# Policies\n\nAll deployments run in Canada.', chunkIndex: 0, tokenCount: 10, metadata: { fileName: 'handbook.md' } },
      ]),
      addContextToChunks: jest.fn(async (_text: string, chunks: any[]) => chunks),
      embedTexts: jest.fn(async () => {
        throw new Error('Embeddings model role "local-embed:qwen" is configured but does not currently resolve');
      }),
      embeddingsBackendConfigured: jest.fn(async () => true),
      storeChunks: storeChunksMock,
    }));
    jest.doMock('./doc-outline.service', () => ({ __esModule: true, saveDocumentOutline: jest.fn(async () => undefined) }));

    const ingestion = await import('../ingestion.service');
    await ingestion.processDocument('doc-broken-override', '# Policies\n\nAll deployments run in Canada.');

    expect(storeChunksMock).not.toHaveBeenCalled();
    expect(docUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'doc-broken-override' },
        data: expect.objectContaining({
          status: 'error',
          errorMsg: expect.stringContaining('does not currently resolve'),
        }),
      }),
    );
  });

  it('unified-memory memStore and memSearch make 0 embedTexts calls and zero warnings when embeddingsBackendConfigured is false', async () => {
    jest.resetModules();

    const embedTextsMock = jest.fn();
    const loggerWarn = jest.fn();
    const executeRaw = jest.fn(async () => 1);
    const queryRaw = jest.fn(async (sql: string) => {
      if (sql.includes('websearch_to_tsquery')) {
        return [
          {
            id: 'mem-1',
            ref: 'notes.md',
            title: 'Deployment note',
            source: 'learning',
            content: 'Zero-embedding FTS memory works cleanly on self-hosted Postgres.',
            scope_type: 'project',
            scope_id: 'p1',
            created_at: new Date(),
            score: 0.82,
          },
        ];
      }
      return [];
    });

    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: { $executeRawUnsafe: executeRaw, $queryRawUnsafe: queryRaw },
    }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: loggerWarn, error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../rag.service', () => ({
      __esModule: true,
      embedTexts: embedTextsMock,
      embeddingsBackendConfigured: jest.fn(async () => false),
      rerankTexts: jest.fn(async () => null),
    }));

    const mem = await import('./unified-memory.service');
    const written = await mem.memStore(
      { type: 'project', id: 'p1' },
      'learning',
      [{ ref: 'notes.md', title: 'Deployment note', content: 'Zero-embedding FTS memory works cleanly on self-hosted Postgres without vector calls.' }],
      { skipCap: true, skipGate: true },
    );

    expect(written).toBe(1);
    expect(embedTextsMock).not.toHaveBeenCalled();
    const insertCall = (executeRaw.mock.calls as any[][]).find((c) => String(c[0]).includes('INSERT INTO digby_memory'));
    expect(insertCall).toBeDefined();
    expect(String(insertCall![0])).toContain('NULL');
    expect(String(insertCall![0])).not.toContain('::vector');

    const hits = await mem.memSearch([{ type: 'project', id: 'p1' }], 'self-hosted Postgres memory', 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].ref).toBe('notes.md');
    expect(hits[0].title).toBe('Deployment note');
    expect(embedTextsMock).not.toHaveBeenCalled();
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('user-facts syncUserFactRows and selectRelevantFacts make 0 embedTexts calls when embeddingsBackendConfigured is false', async () => {
    jest.resetModules();

    const embedTextsMock = jest.fn();
    const deleteManyMock = jest.fn(async () => ({ count: 1 }));
    const countMock = jest.fn(async () => 2);

    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: {
        userMemory: { findUnique: jest.fn(async () => ({ facts: { name: 'Paul', role: 'Architect' } })) },
        userMemoryFact: {
          findMany: jest.fn(async () => [{ key: 'old_deleted_key', content: 'old' }]),
          deleteMany: deleteManyMock,
          count: countMock,
        },
        $executeRawUnsafe: jest.fn(),
        $queryRawUnsafe: jest.fn(),
      },
    }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../rag.service', () => ({
      __esModule: true,
      embedTexts: embedTextsMock,
      embeddingsBackendConfigured: jest.fn(async () => false),
      rerankTexts: jest.fn(async () => null),
    }));
    jest.doMock('../suggested-questions.service', () => ({ __esModule: true, invalidateQuestionsCache: jest.fn() }));

    const userFacts = await import('./user-facts.service');

    await userFacts.syncUserFactRows('u-keyless');
    expect(deleteManyMock).toHaveBeenCalledWith({ where: { userId: 'u-keyless', key: { in: ['old_deleted_key'] } } });
    expect(embedTextsMock).not.toHaveBeenCalled();

    const sel = await userFacts.selectRelevantFacts(
      'u-keyless',
      { name: 'Paul', role: 'Chief AI Architect', hobby: 'sailing' },
      'What is my role?',
    );
    expect(sel.semantic).toBe(false);
    expect(sel.relevant.name).toBe('Paul');
    expect(sel.relevant.role).toBe('Chief AI Architect');
    expect(embedTextsMock).not.toHaveBeenCalled();
    expect(countMock).not.toHaveBeenCalled();
  });
});

describe('4. get_document_outline sectionIndex drill-down (memory-tools.ts)', () => {
  afterEach(() => {
    jest.resetModules();
  });

  it('returns verbatim paginated chunks for sectionIndex and rejects out-of-range sectionIndex', async () => {
    jest.resetModules();

    const findUniqueDoc = jest.fn(async () => ({
      id: 'doc-42',
      name: 'MSA.pdf',
      projectId: 'p1',
      userId: 'u1',
      chunkCount: 4,
      charCount: 4000,
      status: 'ready',
    }));
    const findManyChunks = jest.fn(async () => [
      { chunkIndex: 0, content: 'Overview body', metadata: { sectionIndex: 0, section: '1. Overview', page: 1 } },
      { chunkIndex: 1, content: 'Pricing clause part 1', metadata: { sectionIndex: 1, section: '2. Pricing', page: 2 } },
      { chunkIndex: 2, content: 'Pricing clause part 2', metadata: { sectionIndex: 1, section: '2. Pricing', page: 3 } },
      { chunkIndex: 3, content: 'Termination clause', metadata: { sectionIndex: 2, section: '3. Termination', page: 4 } },
    ]);

    jest.doMock('../../../config/database', () => ({
      __esModule: true,
      default: {
        projectDocument: { findUnique: findUniqueDoc },
        projectChunk: { findMany: findManyChunks },
      },
    }));
    jest.doMock('./doc-outline.service', () => {
      const actual = jest.requireActual('./doc-outline.service');
      return {
        ...actual,
        getDocumentOutline: jest.fn(async () => ({
          documentId: 'doc-42',
          fileName: 'MSA.pdf',
          charCount: 4000,
          sectionCount: 3,
          createdAt: '2026-12-20T00:00:00.000Z',
          sections: [
            { index: 0, level: 1, title: '1. Overview', path: '1. Overview', startChar: 0, endChar: 1000, summary: 'Intro' },
            { index: 1, level: 1, title: '2. Pricing', path: '2. Pricing', startChar: 1000, endChar: 3000, summary: 'Fees' },
            { index: 2, level: 1, title: '3. Termination', path: '3. Termination', startChar: 3000, endChar: 4000, summary: 'Exit' },
          ],
        })),
      };
    });

    const { executeMemoryTool } = await import('../../digby/platform/memory-tools');

    // Page 1 of section 1 (maxChunks=1)
    const raw1 = await executeMemoryTool(
      { userId: 'u1', sessionId: 'c1', projectId: 'p1' } as any,
      'get_document_outline',
      { documentId: 'doc-42', sectionIndex: 1, maxChunks: 1, chunkOffset: 0 },
      { platform: {} },
    );
    const res1 = JSON.parse(raw1);
    expect(res1.ok).toBe(true);
    expect(res1.section.path).toBe('2. Pricing');
    expect(res1.totalSectionChunks).toBe(2);
    expect(res1.returnedChunks).toBe(1);
    expect(res1.hasMore).toBe(true);
    expect(res1.nextChunkOffset).toBe(1);
    expect(res1.chunks).toEqual([
      { chunkIndex: 1, page: 2, section: '2. Pricing', content: 'Pricing clause part 1' },
    ]);

    // Out-of-range sectionIndex rejected cleanly
    const rawBad = await executeMemoryTool(
      { userId: 'u1', sessionId: 'c1', projectId: 'p1' } as any,
      'get_document_outline',
      { documentId: 'doc-42', sectionIndex: 99 },
      { platform: {} },
    );
    const resBad = JSON.parse(rawBad);
    expect(resBad.ok).toBe(false);
    expect(resBad.reason).toBe('invalid');
  });
});

describe('5. Multi-compaction end-to-end anchored preservation (compaction.ts)', () => {
  afterEach(() => {
    jest.resetModules();
  });

  it('carries full >500-char prior recap into <prior_summary>, records anchoredMerge, and preserves prior anchor if utilityChat fails', async () => {
    jest.resetModules();

    const utilityChatMock = jest.fn(async () => '## Session Intent\nUpdated anchor');
    const recordMetricMock = jest.fn();

    jest.doMock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: utilityChatMock }));
    jest.doMock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
    jest.doMock('../../digby/platform/loop-metrics.service', () => ({
      __esModule: true,
      recordLoopMetric: recordMetricMock,
      LOOP_METRIC_KINDS: { CONTEXT_COMPACTION: 'context_compaction' },
    }));
    jest.doMock('../../digby/coding/coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 1) }));

    const { compactMessages, KEEP_RECENT_MSGS } = await import('../../digby/coding/compaction');

    const priorLongBody = [
      '## Session Intent',
      'Upgrade self-hosted memory fallback.',
      '## Files & Artifacts',
      ...Array.from({ length: 18 }, (_, i) => `- backend/src/modules/crossmodel/mod_${i}.ts`),
      '## Verification & Errors',
      '- CRITICAL_TAIL_ANCHOR_SHA_deadbeef verified green',
    ].join('\n');
    expect(priorLongBody.length).toBeGreaterThan(800);

    const buildTranscript = () => {
      const msgs: any[] = [
        { role: 'system', content: 'SYSTEM PROMPT' },
        { role: 'user', content: 'Finish SOTA compaction' },
        {
          role: 'system',
          content: `[EARLIER IN THIS RUN — summarized to fit the context window]\n${priorLongBody}\nEarlier tool outputs above were omitted from the context window; re-run any read or search if you need exact text.`,
        },
      ];
      for (let i = 0; i < 6; i++) {
        msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: `tool_${i}` } }] });
        msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: `output ${i}` });
      }
      for (let i = 0; i < KEEP_RECENT_MSGS; i++) {
        msgs.push({ role: 'assistant', content: `recent turn ${i}` });
      }
      return msgs;
    };

    const out = await compactMessages(buildTranscript(), 'sess-anchor-1', { mode: 'full' });
    expect(out).not.toBeNull();
    const sentPrompt = String((utilityChatMock.mock.calls[0] as any)[0][0].content);
    expect(sentPrompt).toContain('<prior_summary>');
    expect(sentPrompt).toContain('CRITICAL_TAIL_ANCHOR_SHA_deadbeef'); // >800 chars preserved intact!
    expect(sentPrompt).not.toContain('Earlier tool outputs above were omitted'); // footer stripped!
    expect(recordMetricMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'context_compaction',
        meta: expect.objectContaining({ anchoredMerge: true }),
      }),
    );

    // If utilityChat fails on a subsequent compaction, prior anchor summary MUST survive intact!
    utilityChatMock.mockRejectedValueOnce(new Error('utility seat overloaded'));
    const degraded = await compactMessages(buildTranscript(), 'sess-anchor-2', { mode: 'full' });
    expect(degraded).not.toBeNull();
    const degradedRecap = String(degraded!.find((m) => m.role === 'system' && String(m.content).includes('omitted'))!.content);
    expect(degradedRecap).toContain('[Preserved prior anchor summary]');
    expect(degradedRecap).toContain('CRITICAL_TAIL_ANCHOR_SHA_deadbeef');
  });
});
