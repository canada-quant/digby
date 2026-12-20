/**
 * Wave-9 F4 Regression Tests — RAG Service Availability, Partial-Doc Isolation &
 * Embed/Rerank Response Hardening:
 *  - Graceful keyword FTS fallback when query embedding fails in retrieveChunks,
 *    retrieveGlobalChunks, and retrieveDocumentChunks.
 *  - `pd.status = 'ready'` enforced on every `JOIN project_documents pd` query.
 *  - Reranker response validation: filters NaN/OOB/duplicate indices, sorts descending,
 *    and falls back to RRF when reranker returns empty results.
 *  - Unsorted `filterRelevantCrossProjectChunks` computes cliff from true `Math.max`.
 *  - `embedTexts` rejects partial-batch counts and non-finite vectors.
 */

process.env.DASHSCOPE_API_KEY = 'test-dashscope-key';

const mockPrisma: any = {
  $queryRawUnsafe: jest.fn(),
  crossModelProject: { findMany: jest.fn() },
};
const mockGetModelRoleOverrides = jest.fn(async () => ({}));
const mockResolveRegistryModel = jest.fn(async () => null);
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() };

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../utils/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
jest.mock('./model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: (...a: unknown[]) => (mockGetModelRoleOverrides as any)(...a),
}));
jest.mock('./model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: unknown[]) => (mockResolveRegistryModel as any)(...a),
}));
jest.mock('../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { RAG_EMBED_CALL: 'rag_embed_call', RAG_RERANK_CALL: 'rag_rerank_call' },
}));

import axios from 'axios';
import {
  retrieveChunks,
  retrieveGlobalChunks,
  retrieveDocumentChunks,
  filterRelevantCrossProjectChunks,
  embedTexts,
  type RetrievedChunk,
} from './rag.service';

const mockedAxios = axios as unknown as { post: jest.Mock };

const kwRow = (id: string, projectId = 'p1') => ({
  id,
  documentId: `doc-${id}`,
  projectId,
  documentName: `${id}.pdf`,
  mimeType: 'application/pdf',
  content: `keyword hit body for ${id}`,
  chunkIndex: 0,
  metadata: {},
  score: 0.72,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetModelRoleOverrides.mockReset().mockResolvedValue({});
  mockResolveRegistryModel.mockReset().mockResolvedValue(null);
  mockPrisma.crossModelProject.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.$queryRawUnsafe.mockReset().mockResolvedValue([]);
  mockedAxios.post.mockReset();
});

describe('Wave-9 F4 — Graceful FTS fallback & pd.status = ready SQL enforcement', () => {
  it('retrieveChunks degrades to keyword FTS (never returning []) when query embedding fails, and enforces pd.status = ready', async () => {
    mockedAxios.post.mockRejectedValue(new Error('ETIMEDOUT embedding gateway'));
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('"chunkIndex" =')) return [];
      if (sql.includes('plainto_tsquery')) return [kwRow('k1')];
      return [];
    });

    const out = await retrieveChunks('caviar pricing', 'p1', 5, 'dashscope', [], 'u1');
    expect(out.map((c) => c.id)).toEqual(['k1']);
    // Semantic SQL must NOT have been executed when embedding failed
    const sqls: string[] = mockPrisma.$queryRawUnsafe.mock.calls.map((c: any[]) => String(c[0]));
    expect(sqls.some((s: string) => s.includes('pc.embedding <=>'))).toBe(false);
    // Every JOIN project_documents query MUST enforce pd.status = 'ready'
    const docJoins = sqls.filter((s: string) => s.includes('JOIN project_documents pd'));
    expect(docJoins.length).toBeGreaterThan(0);
    for (const s of docJoins) {
      expect(s).toContain("pd.status = 'ready'");
    }
  });

  it('retrieveGlobalChunks and retrieveDocumentChunks degrade to keyword FTS on embed outage and enforce pd.status = ready', async () => {
    mockedAxios.post.mockRejectedValue(new Error('503 embed outage'));
    mockPrisma.crossModelProject.findMany.mockResolvedValue([{ id: 'p-own', name: 'Operations' }]);
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('plainto_tsquery')) return [kwRow('gk1', 'p-own')];
      return [];
    });

    const globalOut = await retrieveGlobalChunks('caviar pricing', 'u1', 5);
    expect(globalOut.map((c) => c.id)).toEqual(['gk1']);
    expect(globalOut[0].sourceProjectName).toBe('Operations');

    const docOut = await retrieveDocumentChunks('caviar pricing', ['doc-gk1'], 'u1', 5);
    expect(docOut.map((c) => c.id)).toEqual(['gk1']);

    const docJoins = mockPrisma.$queryRawUnsafe.mock.calls
      .map((c: any[]) => String(c[0]))
      .filter((s: string) => s.includes('JOIN project_documents pd'));
    expect(docJoins.length).toBeGreaterThanOrEqual(2);
    for (const s of docJoins) {
      expect(s).toContain("pd.status = 'ready'");
    }
  });
});

describe('Wave-9 F4 — Reranker & embed response hardening + unsorted cliff cutoff', () => {
  it('filters NaN/duplicate indices, sorts unsorted reranker scores descending, and falls back to RRF on empty rerank results', async () => {
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.includes('/embeddings')) {
        return { data: { data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] } };
      }
      if (url.includes('/reranks')) {
        // Deliberately unsorted, with a duplicate index 0 and a NaN score
        return {
          data: {
            results: [
              { index: 0, relevance_score: 0.40 },
              { index: 1, relevance_score: 0.95 },
              { index: 0, relevance_score: 0.99 }, // duplicate index — ignored
              { index: 2, relevance_score: Number.NaN }, // NaN — dropped
            ],
          },
        };
      }
      throw new Error(`unexpected ${url}`);
    });
    mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes('"chunkIndex" =')) return [];
      if (sql.includes('pc.embedding <=>')) return [kwRow('c0'), kwRow('c1'), kwRow('c2')];
      return [];
    });

    const out = await retrieveChunks('test query', 'p1', 5);
    // c1 (0.95) MUST sort ahead of c0 (0.40); duplicate c0 & NaN c2 dropped
    expect(out.map((c) => c.id)).toEqual(['c1', 'c0']);
    expect(out[0].relevanceScore).toBe(0.95);

    // Empty reranker results → graceful RRF fallback (not [])
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.includes('/embeddings')) {
        return { data: { data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] } };
      }
      if (url.includes('/reranks')) {
        return { data: { results: [] } };
      }
      throw new Error(`unexpected ${url}`);
    });
    const fallbackOut = await retrieveChunks('test query', 'p1', 5);
    expect(fallbackOut.map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
  });

  it('filterRelevantCrossProjectChunks computes cliff from true Math.max even on unsorted input', () => {
    const mk = (id: string, relevanceScore: number): RetrievedChunk => ({
      id, documentId: `d-${id}`, documentName: `${id}.pdf`, mimeType: 'pdf',
      content: `body ${id}`, chunkIndex: 0, relevanceScore, metadata: {},
    });
    // Index 0 is weak (0.36) while index 1 is strong (0.92); cliff floor = 0.92 * 0.50 = 0.46 → 0.36 must be dropped!
    const kept = filterRelevantCrossProjectChunks([mk('weak-first', 0.36), mk('strong-second', 0.92)], { reranked: true });
    expect(kept.map((c) => c.id)).toEqual(['strong-second']);
  });

  it('embedTexts rejects non-finite vectors and partial-batch response counts', async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: { data: [{ index: 0, embedding: [0.1, Number.NaN, 0.3] }] },
    });
    await expect(embedTexts(['hello'])).rejects.toThrow(/non-finite|malformed/i);

    mockedAxios.post.mockResolvedValueOnce({
      data: { data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }, // 1 vector for 2 inputs
    });
    await expect(embedTexts(['one', 'two'])).rejects.toThrow(/returned 1 embeddings for 2 input/i);
  });
});
