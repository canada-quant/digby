/**
 * Cycle #5 G4 rerank lever (2026-12-30) — query-aware, byte-accurate outbound
 * /v1/rerank POST bound + clean caller-budget skip.
 *
 * WHAT WAS WRONG (Cycle #4/#5 audit):
 *   - postRerank bounded ONLY the documents array (8 docs / 3,200 chars). The
 *     query was never bounded — a long chat / workspace query (1–4 KB) rode on
 *     top of that budget and pushed an otherwise "bounded" POST back over 4 KB.
 *   - Multibyte text was counted in JS chars, not their JSON-escaped UTF-8
 *     wire bytes (a 1,200-char CJK document serializes to 3,600+ bytes).
 *   - Callers with 1,200–2,000 ms interactive budgets could never outwait the
 *     sovereign gate's WAIT_SLOT_S = 4.0 s queue + 3.17–3.91 s measured rerank;
 *     the call only burned the caller's latency budget.
 *
 * THE SHAPE THIS FILE PINS (fail-first against the old code):
 *   1. query is bounded to RERANK_QUERY_MAX_CHARS (600) chars AND bytes;
 *   2. defaults are the Cycle #5 audit caps: 6 docs / 2,400 / doc 1,200 / POST 3,200 B;
 *   3. the COMPLETE serialized POST (query + docs + envelope) stays < 3.2 KB for
 *      long query × many long docs AND for multibyte content;
 *   4. ordinary short-query requests travel unchanged (coverage preserved);
 *   5. a caller budget below RERANK_CALLER_BUDGET_SKIP_MS (2,500 ms) returns
 *      null with NO HTTP call; at/above the threshold the call proceeds.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./memory/text-utils', () => ({ stripNulBytes: (s: string) => s }));
jest.mock('./model-endpoints/matryoshka', () => ({ truncateMatryoshka: (v: any) => v }));
jest.mock('../../utils/utility-llm', () => ({ utilityChat: jest.fn() }));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('./model-endpoints/model-roles.service', () => ({
  __esModule: true,
  getModelRoleOverrides: jest.fn(async () => ({})),
  getModelRoleFallbacks: jest.fn(async () => ({})),
}));
jest.mock('./model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => null),
}));
jest.mock('./platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { RAG_RERANK_CALL: 'rag_rerank_call', RAG_EMBED_CALL: 'rag_embed_call' },
}));
jest.mock('../../utils/telemetry/telemetry', () => ({
  __esModule: true,
  tapLoopMetric: jest.fn(),
}));
jest.mock('../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock('./fleet/infra-watch.service', () => ({
  __esModule: true,
  adminFleetSupervisors: jest.fn(async () => []),
  deliver: jest.fn(),
}));
jest.mock('./platform/secret-scan', () => ({ __esModule: true, redactSecrets: (s: string) => s }));
jest.mock('./fleet/day-filing-budget', () => ({ __esModule: true, reserveDayFilingSlot: jest.fn(async () => true) }));

import axios from 'axios';

const mockedAxios = axios as unknown as { post: jest.Mock };

/* eslint-disable @typescript-eslint/no-explicit-any */
// rag.service reads DASHSCOPE_API_KEY at MODULE LOAD (`activeDashscopeKey`), so
// it is required INSIDE beforeAll after the env is set — not statically imported
// (the transport-ladder / wave11 test pattern).
let rag: any;
let prepareRerankQuery: any;
let prepareRerankDocuments: any;
let boundRerankPayloadForTarget: any;
let rerankPostBodyBytes: any;
let rerankJsonStringBytes: any;
let RERANK_QUERY_MAX_CHARS: number;
let RERANK_BATCH_MAX_DOCS: number;
let RERANK_BATCH_MAX_CHARS: number;
let RERANK_DOC_MAX_CHARS: number;
let RERANK_POST_MAX_BYTES: number;
let RERANK_CALLER_BUDGET_SKIP_MS: number;

beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key-cycle5-rerank';
  rag = require('./rag.service');
  ({
    prepareRerankQuery,
    prepareRerankDocuments,
    boundRerankPayloadForTarget,
    rerankPostBodyBytes,
    rerankJsonStringBytes,
    RERANK_QUERY_MAX_CHARS,
    RERANK_BATCH_MAX_DOCS,
    RERANK_BATCH_MAX_CHARS,
    RERANK_DOC_MAX_CHARS,
    RERANK_POST_MAX_BYTES,
    RERANK_CALLER_BUDGET_SKIP_MS,
  } = rag);
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  rag.__resetRungHealthForTests();
  rag.__resetRerankBackpressureForTests();
  rag.__setRagEmbedMetricSampleEveryForTest(1);
});

describe('prepareRerankQuery — the query is bounded too (was never bounded)', () => {
  it('short queries pass through untouched', () => {
    expect(RERANK_QUERY_MAX_CHARS).toBe(600);
    expect(prepareRerankQuery('what blocked the deploy?')).toBe('what blocked the deploy?');
  });

  it('FAIL-FIRST: a 5,000-char query is prefix-sliced to 600 chars / 600 JSON bytes', () => {
    const q = prepareRerankQuery('q'.repeat(5_000));
    expect(q.length).toBe(RERANK_QUERY_MAX_CHARS);
    expect(rerankJsonStringBytes(q)).toBeLessThanOrEqual(RERANK_QUERY_MAX_CHARS);
  });

  it('FAIL-FIRST: multibyte queries are byte-accurate (UTF-8 wire bytes, not JS chars)', () => {
    const q = prepareRerankQuery('界'.repeat(900)); // 3 bytes each on the wire → <= 200 chars
    expect(rerankJsonStringBytes(q)).toBeLessThanOrEqual(RERANK_QUERY_MAX_CHARS);
    expect(q.length).toBeGreaterThan(0);
    expect(q.length).toBeLessThanOrEqual(200);
    const q2 = prepareRerankQuery('é'.repeat(600)); // 2 bytes each → <= 300 chars
    expect(rerankJsonStringBytes(q2)).toBeLessThanOrEqual(RERANK_QUERY_MAX_CHARS);
    expect(q2.length).toBeLessThanOrEqual(300);
  });
});

describe('prepareRerankDocuments + complete POST bound (Cycle #5 audit caps)', () => {
  it('defaults: <= 6 docs, <= 2,400 docs chars/bytes, 1,200/doc, query 600, POST 3,200 B', () => {
    expect(RERANK_BATCH_MAX_DOCS).toBe(6);
    expect(RERANK_BATCH_MAX_CHARS).toBe(2_400);
    expect(RERANK_DOC_MAX_CHARS).toBe(1_200);
    expect(RERANK_POST_MAX_BYTES).toBe(3_200);
  });

  it('FAIL-FIRST: long query × many long docs — the COMPLETE serialized POST stays < 3.2 KB', () => {
    // Old code: unbounded 4 KB query + 8 docs × 1,200 chars → ~14 KB POST.
    const q = prepareRerankQuery('Q'.repeat(4_000));
    const docs = Array.from({ length: 24 }, (_, i) => `doc-${i} ` + 'd'.repeat(2_000));
    const prepared = prepareRerankDocuments(docs);
    const payload = boundRerankPayloadForTarget('rnk4b-oq8', q, prepared, prepared.length);
    const bodyBytes = rerankPostBodyBytes('rnk4b-oq8', q, payload, payload.length);
    expect(bodyBytes).toBeLessThanOrEqual(RERANK_POST_MAX_BYTES);
    expect(q.length).toBeLessThanOrEqual(RERANK_QUERY_MAX_CHARS);
    expect(payload.length).toBeLessThanOrEqual(RERANK_BATCH_MAX_DOCS);
    expect(payload.reduce((n: number, d: string) => n + d.length, 0)).toBeLessThanOrEqual(RERANK_BATCH_MAX_CHARS);
    // prefix slices keep provider indexes 1:1 with the caller's array
    expect(payload[0].startsWith('doc-0 ')).toBe(true);
    if (payload[1]) expect(payload[1].startsWith('doc-1 ')).toBe(true);
  });

  it('FAIL-FIRST: multibyte query × multibyte docs count WIRE bytes, not chars', () => {
    const q = prepareRerankQuery('é'.repeat(600));
    const docs = Array.from({ length: 12 }, () => '中'.repeat(1_200));
    const prepared = prepareRerankDocuments(docs);
    expect(prepared.length).toBeGreaterThanOrEqual(1);
    expect(prepared.reduce((n: number, d: string) => n + rerankJsonStringBytes(d), 0)).toBeLessThanOrEqual(RERANK_BATCH_MAX_CHARS);
    expect(prepared.reduce((n: number, d: string) => n + rerankJsonStringBytes(d), 0)).toBeLessThanOrEqual(RERANK_DOC_MAX_CHARS * RERANK_BATCH_MAX_DOCS);
    const payload = boundRerankPayloadForTarget('rnk4b-oq8', q, prepared, prepared.length);
    expect(rerankPostBodyBytes('rnk4b-oq8', q, payload, payload.length)).toBeLessThanOrEqual(RERANK_POST_MAX_BYTES);
  });

  it('boundRerankPayloadForTarget trims trailing docs for a long model name, always keeps the first doc', () => {
    const longModel = 'm'.repeat(1_400);
    const q = prepareRerankQuery('short');
    const docs = prepareRerankDocuments(Array.from({ length: 6 }, () => 'z'.repeat(500)));
    expect(docs.length).toBeGreaterThan(1);
    const payload = boundRerankPayloadForTarget(longModel, q, docs, docs.length);
    expect(payload.length).toBeGreaterThanOrEqual(1);
    expect(payload.length).toBeLessThan(docs.length);
    expect(payload[0]).toBe(docs[0]);
    expect(rerankPostBodyBytes(longModel, q, payload, payload.length)).toBeLessThanOrEqual(RERANK_POST_MAX_BYTES);
  });

  it('ordinary requests are preserved: short query + short docs travel whole', () => {
    const q = prepareRerankQuery('what blocked the deploy?');
    expect(q).toBe('what blocked the deploy?');
    const docs = ['first doc', 'second doc', 'third doc'];
    expect(prepareRerankDocuments(docs)).toEqual(docs);
    expect(rerankPostBodyBytes('rnk4b-oq8', q, docs, docs.length)).toBeLessThan(300);
  });
});

describe('rerankTexts — wire POST is bounded and tight caller budgets skip cleanly', () => {
  it('FAIL-FIRST: long query × many docs through the real path sends ONE bounded POST (< 3.2 KB)', async () => {
    mockedAxios.post.mockResolvedValue({ data: { results: [{ index: 0, relevance_score: 0.9 }] }, headers: {} });
    const ranked = await rag.rerankTexts('Q'.repeat(4_000), Array.from({ length: 20 }, (_, i) => `doc-${i} ` + 'd'.repeat(2_000)), 10);
    expect(ranked).toEqual([{ index: 0, score: 0.9 }]);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    const sentBody = mockedAxios.post.mock.calls[0][1];
    expect(Buffer.byteLength(JSON.stringify(sentBody), 'utf8')).toBeLessThanOrEqual(RERANK_POST_MAX_BYTES);
    expect(String(sentBody.query).length).toBeLessThanOrEqual(RERANK_QUERY_MAX_CHARS);
    expect(Array.isArray(sentBody.documents)).toBe(true);
    expect(sentBody.documents.length).toBeLessThanOrEqual(RERANK_BATCH_MAX_DOCS);
    expect(sentBody.documents[0].startsWith('doc-0 ')).toBe(true);
  });

  it('ordinary short query + docs is sent unchanged (coverage preserved)', async () => {
    mockedAxios.post.mockResolvedValue({
      data: { results: [{ index: 1, relevance_score: 0.8 }, { index: 0, relevance_score: 0.5 }] },
      headers: {},
    });
    const ranked = await rag.rerankTexts('hello there', ['alpha', 'beta'], 2);
    expect(ranked).toEqual([{ index: 1, score: 0.8 }, { index: 0, score: 0.5 }]);
    const sentBody = mockedAxios.post.mock.calls[0][1];
    expect(sentBody.query).toBe('hello there');
    expect(sentBody.documents).toEqual(['alpha', 'beta']);
  });

  it('CLEAN SKIP: caller budget < 2,500 ms returns null with NO HTTP call; at 2,500 ms it proceeds', async () => {
    expect(RERANK_CALLER_BUDGET_SKIP_MS).toBe(2_500);
    const ranked = await rag.rerankTexts('q', ['a', 'b'], 2, { timeoutMs: 2_000 });
    expect(ranked).toBeNull();
    expect(mockedAxios.post).not.toHaveBeenCalled();

    mockedAxios.post.mockResolvedValue({ data: { results: [{ index: 0, relevance_score: 0.9 }] }, headers: {} });
    const ranked2 = await rag.rerankTexts('q', ['a', 'b'], 2, { timeoutMs: 2_500 });
    expect(ranked2).toEqual([{ index: 0, score: 0.9 }]);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });
});
