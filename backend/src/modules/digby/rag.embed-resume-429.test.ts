/**
 * G4 gate-saturation resume fix (2026-12-30) — a 429 retry resumes from the
 * failed batch instead of re-embedding every batch that already completed.
 *
 * MEASURED (get_fleet_telemetry view=metrics, 12:01–12:03Z, serving b6c732e5):
 *   - unified_memory_embed_failed 12:00Z bucket: 7 events / 82 rows, all HTTP
 *     429 "Embed/rerank nodes busy or draining — retry shortly",
 *     rateLimitRetries 2, rateLimitRecovered 0, rateLimitWaitedMs 4.2–4.5s.
 *   - rag_embed_call attempt 12:00Z bucket 19/53 (35.85%); every failed attempt
 *     pinned at 4,013–4,029 ms = the sovereign gate's WAIT_SLOT_S 4.0 s
 *     slot-wait expiry (the embed gate's pick_node).
 *   - The 12:02:57Z 23-row web_pipe store call: batchCount 19, the final
 *     embedTexts invocation logged batchAttempts 8 / batchFailures 1 — i.e.
 *     the call threw on batch 8, the call-level throw discarded batches 0..7,
 *     and embedRowsWithRetry retried the WHOLE call from batch 0 (twice):
 *     up to 3× duplicate slot tickets into the same saturated 2-slot queue.
 *
 * FIX: embedTextsCustom / embedTextsDashscope attach the completed batches to
 * the thrown error (`err.embedResume = { batchesDone, vectors }`) and accept
 * `opts.resume`; embedRowsWithRetry passes the resume point on its 429 retry
 * and the reembed drain does the same — a retry never re-sends a batch that
 * already succeeded.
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
import { getModelRoleOverrides } from './model-endpoints/model-roles.service';
import { resolveRegistryModel } from './model-endpoints/model-endpoints.service';
import {
  embedRowsWithRetry, embedTestHooks, resetEmbed429CooldownForTests, resetEmbedGateLatchForTests,
} from './memory/embed-failure';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedOverrides = getModelRoleOverrides as unknown as jest.Mock;
const mockedResolve = resolveRegistryModel as unknown as jest.Mock;

/* eslint-disable @typescript-eslint/no-explicit-any */
const CUSTOM_TARGET = {
  baseUrl: 'https://llm.example.test/v1',
  model: 'Qwen3-Embedding-8B',
  apiKey: 'gateway-key',
  matryoshka: false,
};

let rag: any;
beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key-embed-resume-429';
  rag = require('./rag.service');
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

let sleeps: number[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
  mockedResolve.mockImplementation(async () => ({ ...CUSTOM_TARGET }));
  rag.__resetRungHealthForTests();
  rag.__setRagEmbedMetricSampleEveryForTest(1);
  resetEmbed429CooldownForTests();
  resetEmbedGateLatchForTests();
  sleeps = [];
  embedTestHooks.sleep = async (ms: number) => { sleeps.push(ms); };
  embedTestHooks.random = () => 0;
});
afterEach(() => {
  delete embedTestHooks.sleep;
  delete embedTestHooks.random;
});

/** 8 rows of ~3,500 chars each → 1 row per outbound batch (2 × 3,500 > 6,500),
 *  i.e. the observed store-call shape (batchCount 8, chars 3,500). */
const eightBatchRows = () => Array.from({ length: 8 }, (_, i) => `row-${i}-` + 'x'.repeat(3_494));

const rowIndex = (text: string): number => Number(/^row-(\d+)-/.exec(text)?.[1] ?? -1);

const gateway429 = () => Object.assign(new Error('Request failed with status code 429'), {
  response: {
    status: 429,
    data: { error: { message: 'Embed/rerank nodes busy or draining — retry shortly', type: 'rate_limit_error' } },
    headers: { 'retry-after': '2' },
  },
});

/**
 * Axios mock: every POST records its input; the attempts listed in `failOnCalls`
 * (1-based global request ordinals) answer the gate's 429, all others return an
 * embedding whose first element encodes the row index (so ordering is provable).
 */
function simulateGate(failOnCalls: number[] = []) {
  const sent: string[][] = [];
  mockedAxios.post.mockImplementation(async (_url: any, body: any) => {
    const input: string[] = body?.input ?? [];
    sent.push([...input]);
    if (failOnCalls.includes(sent.length)) throw gateway429();
    return {
      data: {
        data: input.map((t: string, index: number) => ({ index, embedding: new Array(1536).fill(rowIndex(t) + 1) })),
      },
    };
  });
  return { sent };
}

const storeEmbed = (batch: string[], resume?: any) =>
  rag.embedTexts(batch, 'dashscope', { bucket: 'store', ...(resume ? { resume } : {}) });

describe('resumable 429 retry — the retry resumes at the failed batch, never re-embeds completed batches', () => {
  test('REGRESSION (12:02:57Z shape): a 429 on batch 4 of 8 retries ONLY batches 4..8 — batches 1..3 are sent once', async () => {
    const rows = eightBatchRows();
    expect(rag.splitEmbedBatches(rows)).toHaveLength(8);
    // Request ordinals: 1..3 = batches 0..2 OK, 4 = batch 3 → 429, then the
    // retry resumes at batch 3 (5..9 = batches 3..7).
    const { sent } = simulateGate([4]);

    const r = await embedRowsWithRetry(rows, storeEmbed, { retryMax: 0, rateLimitRetries: 2 });

    expect(r.cause).toBeNull();
    expect(r.rateLimitRetries).toEqual({ attempted: 1, recovered: 8, waitedMs: 2_000 });
    expect(sleeps).toEqual([2_000]); // Retry-After: 2 honoured
    // Each row embedded in order; row i's vector encodes i+1.
    expect(r.embeddings).toHaveLength(8);
    r.embeddings.forEach((v: number[] | null, i: number) => {
      expect(Array.isArray(v)).toBe(true);
      expect(v![0]).toBe(i + 1);
    });
    // 9 requests total: row3 appears twice (the failed 429 attempt + the retry);
    // rows 0..2 were NOT re-sent (the old whole-call retry would have re-sent
    // rows 0..2 and then 3..7 → 12 requests).
    expect(sent.map(b => b[0].slice(0, 6))).toEqual([
      'row-0-', 'row-1-', 'row-2-', 'row-3-', 'row-3-', 'row-4-', 'row-5-', 'row-6-', 'row-7-',
    ]);
    expect(sent).toHaveLength(9);
  });

  test('two 429 retries accumulate the resume point (fail on batch 3, then batch 5): no batch below the failure is ever re-sent', async () => {
    const rows = eightBatchRows();
    // Ordinals: 1..3 OK, 4 (row3) 429; 5 (row3) OK, 6 (row4) OK, 7 (row5) 429;
    // 8 (row5) OK, 9 (row6) OK, 10 (row7) OK.
    const { sent } = simulateGate([4, 7]);

    const r = await embedRowsWithRetry(rows, storeEmbed, { retryMax: 0, rateLimitRetries: 2 });

    expect(r.cause).toBeNull();
    expect(r.rateLimitRetries).toEqual({ attempted: 2, recovered: 8, waitedMs: 4_000 });
    expect(sleeps).toEqual([2_000, 2_000]);
    expect(sent.map(b => b[0].slice(0, 6))).toEqual([
      'row-0-', 'row-1-', 'row-2-', 'row-3-', 'row-3-', 'row-4-', 'row-5-', 'row-5-', 'row-6-', 'row-7-',
    ]);
    expect(r.embeddings.every((v: number[] | null) => Array.isArray(v) && v.length === 1536)).toBe(true);
    expect(r.embeddings.map((v: number[] | null) => v![0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('embedTexts accepts the resume point directly: only the un-embedded tail is requested', async () => {
    const rows = eightBatchRows();
    const first = simulateGate([]);
    const full = await rag.embedTexts(rows, 'dashscope', { bucket: 'store' });
    expect(full).toHaveLength(8);
    expect(first.sent).toHaveLength(8);

    mockedAxios.post.mockReset();
    const tail = simulateGate([]);
    const resumed = await rag.embedTexts(rows, 'dashscope', { bucket: 'store', resume: { batchesDone: 5, vectors: full.slice(0, 5) } });
    expect(tail.sent.map(b => b[0].slice(0, 6))).toEqual(['row-5-', 'row-6-', 'row-7-']);
    expect(resumed.map((v: number[]) => v[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('a failure on the FIRST batch carries no resume point (nothing to resume; old retry shape)', async () => {
    const rows = eightBatchRows();
    const { sent } = simulateGate([1, 2, 3]); // every try fails on batch 0 (429 × 3 attempts)
    const r = await embedRowsWithRetry(rows, storeEmbed, { retryMax: 0, rateLimitRetries: 2 });
    expect(r.cause).toMatchObject({ status: 429 });
    expect(r.rateLimitRetries).toEqual({ attempted: 2, recovered: 0, waitedMs: 4_000 });
    // Batch 0 was retried whole (3 attempts), never resumed past it; batches 1..7 never ran.
    expect(sent.map(b => b[0].slice(0, 6))).toEqual(['row-0-', 'row-0-', 'row-0-']);
    expect(r.embeddings).toEqual([null, null, null, null, null, null, null, null]);
  });
});
