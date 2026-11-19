/**
 * CHAT-11 — retrieval scoped to an assistant's KNOWLEDGE
 * (rag.service.ts retrieveDocumentChunks), over the real retrieval code with the
 * database and HTTP mocked (the rag.service.test.ts harness).
 *
 * Pins: both search arms filter on the listed document ids AND the owner's id
 * (chunk and document), so a document the owner does not own can never
 * surface; no ids ⇒ no query and no embedding call; a failure degrades to []
 * (the turn runs without knowledge, never an error).
 */

process.env.DASHSCOPE_API_KEY = process.env.DASHSCOPE_API_KEY || 'test-dashscope-key';

const mockPrisma: any = { $queryRawUnsafe: jest.fn(), $executeRawUnsafe: jest.fn() };
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn() }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../model-endpoints/model-roles.service', () => ({ __esModule: true, getModelRoleOverrides: jest.fn(async () => ({})) }));
jest.mock('../model-endpoints/model-endpoints.service', () => ({ __esModule: true, resolveRegistryModel: jest.fn(async () => null) }));

import axios from 'axios';
import { retrieveDocumentChunks } from '../rag.service';

const mockedAxios = axios as unknown as { post: jest.Mock };
const row = (id: string) => ({ id, documentId: `doc-${id}`, documentName: `${id}.pdf`, mimeType: 'pdf', content: `content of ${id}`, chunkIndex: 0, metadata: {}, score: 0.9 });

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.$queryRawUnsafe.mockImplementation(async (sql: string) => (sql.includes('pc.embedding <=>') ? [row('A'), row('B')] : [row('B')]));
  mockedAxios.post.mockImplementation(async (url: string, body: any) => {
    if (url.includes('/embeddings')) return { data: { data: (body.input as string[]).map((_t, i) => ({ index: i, embedding: [0.1, 0.2] })) } };
    if (url.includes('/reranks')) {
      const n = Math.min(body.top_n, body.documents.length);
      return { data: { results: Array.from({ length: n }, (_x, i) => ({ index: i, relevance_score: 1 - i * 0.01 })) } };
    }
    throw new Error(`unexpected axios.post ${url}`);
  });
});

describe('retrieveDocumentChunks — the assistant\'s knowledge only', () => {
  it('both arms filter on the document ids AND the owner (chunk + document), deduped ids', async () => {
    const out = await retrieveDocumentChunks('what is our refund policy?', ['d1', 'd2', 'd1'], 'owner-1', 5, 'dashscope');
    expect(out.map((c) => c.id).sort()).toEqual(['A', 'B']);
    const calls = mockPrisma.$queryRawUnsafe.mock.calls;
    expect(calls).toHaveLength(2);
    for (const [sql, , ids, owner] of calls) {
      expect(sql).toContain('pc."documentId" = ANY($2::text[])');
      expect(sql).toContain('pc."userId" = $3 AND pd."userId" = $3');
      expect(ids).toEqual(['d1', 'd2']);
      expect(owner).toBe('owner-1');
    }
    expect(calls.find(([sql]: [string]) => sql.includes('pc.embedding <=>'))![0]).toContain('pc.embedding IS NOT NULL');
  });

  it('no ids (or no owner) ⇒ no query and no embedding call', async () => {
    expect(await retrieveDocumentChunks('q', [], 'owner-1')).toEqual([]);
    expect(await retrieveDocumentChunks('q', ['d1'], '')).toEqual([]);
    expect(mockPrisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('a failure degrades to [] (the turn runs without knowledge)', async () => {
    mockPrisma.$queryRawUnsafe.mockRejectedValue(new Error('pgvector down'));
    expect(await retrieveDocumentChunks('q', ['d1'], 'owner-1')).toEqual([]);
  });
});
