/**
 * Wave-5 P1 + P3 unit pins:
 *   - P1: partial halfvec(1536) HNSW fast path for single-scope `code` searches
 *         (iterative_scan='relaxed_order', JS cosine re-sort, fail-open fallback
 *         on index-building / sparse repo / older pgvector, zero-lock CONCURRENTLY
 *         recency + halfvec index creation).
 *   - P3: wall-clock-bounded `runMemoryArchiveRetention` backlog drain (`hotMaxMs`,
 *         `hotMaxBatches` up to 100) and `reapStaleProcessingDocuments`.
 */

const mockRecordLoopMetric = jest.fn();
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: {
    MEMORY_SEARCH_TIMING: 'memory_search_timing',
    MEMORY_SCOPE_EVICTED: 'memory_scope_evicted',
    UNIFIED_MEMORY_EMBED_BREAKER: 'unified_memory_embed_breaker',
    UNIFIED_MEMORY_EMBED_FAILED: 'unified_memory_embed_failed',
  },
}));

const mockExecRaw: jest.Mock<Promise<any>, any[]> = jest.fn(async () => 0);
const mockQueryRaw: jest.Mock<Promise<any>, any[]> = jest.fn(async () => [] as any[]);
const mockTransaction: jest.Mock<Promise<any>, any[]> = jest.fn();
const mockDocUpdateMany: jest.Mock<Promise<any>, any[]> = jest.fn(async () => ({ count: 0 }));

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    $executeRawUnsafe: (...a: any[]) => mockExecRaw(...a),
    $queryRawUnsafe: (...a: any[]) => mockQueryRaw(...a),
    $transaction: (...a: any[]) => mockTransaction(...a),
    projectDocument: { updateMany: (...a: any[]) => mockDocUpdateMany(...a) },
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockEmbed: jest.Mock<Promise<any>, any[]> = jest.fn(async () => [[0.1, 0.2, 0.3]]);
const mockRerank: jest.Mock<Promise<any>, any[]> = jest.fn(async () => null);
jest.mock('../rag.service', () => ({
  __esModule: true,
  embedTexts: (...a: any[]) => mockEmbed(...a),
  rerankTexts: (...a: any[]) => mockRerank(...a),
}));

import {
  memSearch,
  codeHalfvecHnswSql,
  isCodeHalfvecEligible,
  CODE_HALFVEC_HNSW_INDEX,
  SCOPE_SRC_RECENCY_INDEX,
  CODE_HALFVEC_EF_SEARCH,
  CODE_HALFVEC_MAX_SCAN_TUPLES,
  CODE_HALFVEC_MIN_HITS,
  __resetMemoryTablesForTests,
  _clearQueryEmbedCache,
  _resetCodeHalfvecReadyForTests,
} from './unified-memory.service';
import { runMemoryArchiveRetention } from './memory-archive';
import {
  reapStaleProcessingDocuments,
  STALE_PROCESSING_DOC_ERROR_MSG,
  STALE_PROCESSING_DOC_MAX_AGE_MS,
} from '../ingestion.service';

const makeRows = (n: number, prefix: string, invertCosine = false) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${i}`,
    ref: `src/file_${i}.ts`,
    title: `file ${i}`,
    source: 'code',
    content: `function f${i}() { return ${i}; }`,
    scope_type: 'project',
    scope_id: 'proj-40k',
    created_at: new Date('2026-12-01T00:00:00Z'),
    cosine_sim: invertCosine ? 0.5 + i * 0.01 : 0.95 - i * 0.01,
  }));

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  __resetMemoryTablesForTests();
  _clearQueryEmbedCache();
  _resetCodeHalfvecReadyForTests();
  mockExecRaw.mockResolvedValue(0);
  mockQueryRaw.mockResolvedValue([]);
  mockEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
  mockRerank.mockResolvedValue(null);
  mockDocUpdateMany.mockResolvedValue({ count: 0 });
});

describe('Wave-5 P1 — code_index partial halfvec(1536) HNSW fast path', () => {
  it('codeHalfvecHnswSql emits halfvec cosine scan on single-scope source=code', () => {
    const sql = codeHalfvecHnswSql(8);
    expect(sql).toContain('embedding::halfvec(1536)');
    expect(sql).toContain('$3::halfvec(1536)');
    expect(sql).toContain("source = 'code'");
    expect(sql).toContain('LIMIT 24');
  });

  it('isCodeHalfvecEligible gates strictly to single-scope source=["code"] with no refs filter', () => {
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }], { sources: ['code'] })).toBe(true);
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }, { type: 'project', id: 'p2' }], { sources: ['code'] })).toBe(false);
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }], { sources: ['learning'] })).toBe(false);
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }], { sources: ['code', 'learning'] })).toBe(false);
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }], { sources: ['code'], refs: ['a.ts'] })).toBe(false);
    expect(isCodeHalfvecEligible([{ type: 'project', id: 'p1' }], {})).toBe(false);
  });

  it('uses relaxed_order iterative HNSW inside a transaction when indisvalid+indisready, sorts by cosine_sim DESC, and stamps vecShape=code_halfvec_hnsw', async () => {
    const txExecs: string[] = [];
    const txQueries: Array<{ sql: string; params: any[] }> = [];
    mockQueryRaw.mockImplementation(async (sql: string, ...params: any[]) => {
      if (sql.includes('indisvalid')) return [{ ok: 1 }];
      if (sql.includes('pg_indexes')) return [{ ok: 1 }];
      if (sql.includes('to_tsvector')) return makeRows(6, 'fts');
      return makeRows(24, 'pre');
    });
    mockTransaction.mockImplementation(async (cb: any) => {
      const tx = {
        $executeRawUnsafe: async (sql: string) => { txExecs.push(sql); return 0; },
        $queryRawUnsafe: async (sql: string, ...params: any[]) => {
          txQueries.push({ sql, params });
          // Return inverted cosine order (simulating relaxed_order slight inversion)
          return makeRows(24, 'hnsw', true);
        },
      };
      return cb(tx);
    });

    const hits = await memSearch([{ type: 'project', id: 'proj-40k' }], 'find token refresh handler', 8, {
      sources: ['code'],
      purpose: 'code_index',
    });

    expect(hits).toHaveLength(8);
    expect(txExecs).toEqual([
      `SET LOCAL hnsw.iterative_scan = 'relaxed_order'`,
      `SET LOCAL hnsw.ef_search = ${CODE_HALFVEC_EF_SEARCH}`,
      `SET LOCAL hnsw.max_scan_tuples = ${CODE_HALFVEC_MAX_SCAN_TUPLES}`,
      `SET LOCAL enable_sort = off`,
      `SET LOCAL enable_bitmapscan = off`,
      `SET LOCAL enable_seqscan = off`,
    ]);
    expect(txQueries).toHaveLength(1);
    expect(txQueries[0].sql).toContain('halfvec(1536)');
    expect(txQueries[0].params).toEqual(['project', 'proj-40k', '[0.1,0.2,0.3]']);
    // Highest cosine_sim row (hnsw-23, sim=0.73) must be sorted to rank 0 ahead of hnsw-0 (sim=0.50)
    expect(hits[0].ref).toBe('src/file_23.ts');

    await flush();
    const timing = mockRecordLoopMetric.mock.calls.map((c) => c[0]).find((m) => m.kind === 'memory_search_timing');
    expect(timing?.meta?.vecShape).toBe('code_halfvec_hnsw');
  });

  it('falls back to prefilter when a sparse repo returns fewer than CODE_HALFVEC_MIN_HITS rows', async () => {
    let prefilterCalled = false;
    mockQueryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('indisvalid')) return [{ ok: 1 }];
      if (sql.includes('pg_indexes')) return [{ ok: 1 }];
      if (sql.includes('WITH scoped AS MATERIALIZED')) { prefilterCalled = true; return makeRows(6, 'pre'); }
      return [];
    });
    mockTransaction.mockImplementation(async (cb: any) =>
      cb({
        $executeRawUnsafe: async () => 0,
        $queryRawUnsafe: async () => makeRows(CODE_HALFVEC_MIN_HITS - 5, 'sparse'),
      }),
    );

    const hits = await memSearch([{ type: 'project', id: 'tiny-repo' }], 'query', 8, {
      sources: ['code'],
      purpose: 'code_index',
    });
    expect(prefilterCalled).toBe(true);
    expect(hits.length).toBeGreaterThan(0);
    await flush();
    const timing = mockRecordLoopMetric.mock.calls.map((c) => c[0]).find((m) => m.kind === 'memory_search_timing');
    expect(timing?.meta?.vecShape).toBe('prefilter');
  });

  it('falls back cleanly to prefilter when halfvec transaction throws (older pgvector / dropped index)', async () => {
    let prefilterCalled = false;
    mockQueryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('indisvalid')) return [{ ok: 1 }];
      if (sql.includes('pg_indexes')) return [{ ok: 1 }];
      if (sql.includes('WITH scoped AS MATERIALIZED')) { prefilterCalled = true; return makeRows(8, 'pre'); }
      return [];
    });
    mockTransaction.mockRejectedValueOnce(new Error('type "halfvec" does not exist'));

    const hits = await memSearch([{ type: 'project', id: 'proj-1' }], 'query', 8, {
      sources: ['code'],
      purpose: 'code_index',
    });
    expect(prefilterCalled).toBe(true);
    expect(hits).toHaveLength(8);
    await flush();
    const timing = mockRecordLoopMetric.mock.calls.map((c) => c[0]).find((m) => m.kind === 'memory_search_timing');
    expect(timing?.meta?.vecShape).toBe('prefilter');
  });

  it('ensureTable probes pg_indexes before creating both recency covering and partial halfvec CONCURRENTLY indexes', async () => {
    mockQueryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_indexes')) return []; // indexes absent → trigger CONCURRENTLY builds
      return [];
    });
    await memSearch([{ type: 'project', id: 'p1' }], 'boot probe', 4, { sources: ['learning'] });
    await flush();
    await flush();
    const execSqls = mockExecRaw.mock.calls.map((c) => String(c[0]));
    expect(execSqls.some((s) => s.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${SCOPE_SRC_RECENCY_INDEX}`) && s.includes('INCLUDE (id)'))).toBe(true);
    expect(execSqls.some((s) => s.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${CODE_HALFVEC_HNSW_INDEX}`) && s.includes('halfvec_cosine_ops'))).toBe(true);
  });
});

describe('Wave-5 P3 — memory backlog drain budget & stale processing document reaper', () => {
  it('runMemoryArchiveRetention supports hotMaxBatches up to 100 and stops cleanly when hotMaxMs budget expires', async () => {
    mockQueryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes('to_regclass')) return [{ ok: true }];
      return [];
    });
    let tick = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => tick);
    try {
      mockExecRaw.mockImplementation(async (sql: string) => {
        if (sql.includes('digby_memory_archive WHERE id IN')) return 0; // cold tier empty
        tick += 20_000; // each hot batch simulates 20s
        return 2000;
      });
      const res = await runMemoryArchiveRetention({
        now: tick,
        hotBatch: 2000,
        hotMaxBatches: 50,
        hotMaxMs: 35_000,
      });
      // Phase 1 runs i=0 (20s), i=1 (40s >= 35s) → stops at 2 batches (4000 rows);
      // Phase 2 runs i=0 (at least 1 batch), then sees budget exhausted → 1 batch (2000 rows).
      expect(res.hotOrphanDeleted).toBe(4000);
      expect(res.hotArchivedMoved).toBe(2000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reapStaleProcessingDocuments marks only processing rows older than cutoff as error and never throws', async () => {
    const now = Date.parse('2026-12-04T19:00:00Z');
    mockDocUpdateMany.mockResolvedValueOnce({ count: 2 });
    const count = await reapStaleProcessingDocuments(STALE_PROCESSING_DOC_MAX_AGE_MS, now);
    expect(count).toBe(2);
    expect(mockDocUpdateMany).toHaveBeenCalledWith({
      where: {
        status: 'processing',
        createdAt: { lt: new Date(now - STALE_PROCESSING_DOC_MAX_AGE_MS) },
      },
      data: {
        status: 'error',
        errorMsg: STALE_PROCESSING_DOC_ERROR_MSG,
      },
    });

    mockDocUpdateMany.mockRejectedValueOnce(new Error('db unreachable'));
    await expect(reapStaleProcessingDocuments(STALE_PROCESSING_DOC_MAX_AGE_MS, now)).resolves.toBe(0);
  });
});
