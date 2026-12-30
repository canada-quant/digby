/**
 * G4 batch-deadline repair (2026-12-30) — the batch-aware DEFAULT call budget.
 *
 * Measured on 6ea2c864 after the 2026-12-30 deploy (get_fleet_telemetry view
 * 'metrics', kind rag_embed_call, read 02:17:16Z):
 *   - 02:13:34.134Z digby-van-c/blue@6ea2c864: ok:false timeout ms=30002,
 *     batchCount 10, batchAttempts 10, batchFailures 1 — the last (batch-9)
 *     attempt aborted caller_timeout with 3,168 ms left in the flat 30 s call
 *     budget.
 *   - 02:14:09.056Z digby-van-a@6ea2c864: ok:false timeout ms=30000,
 *     batchCount 24, batchAttempts 9, batchFailures 1 — the batch-8 attempt
 *     aborted caller_timeout at 1,955 ms left.
 *   - unified_memory_embed_failed 02:14:09.057Z value=28 rows and
 *     02:13:34.135Z value=11 rows (both caller_timeout, rows keyword-only).
 *
 * A call is `ceil(rows / 3)` SERIAL outbound batches (<=3 rows AND <=6,500
 * chars — splitEmbedBatches), so a flat 30 s budget cannot cover a 9–24 batch
 * store call: the deadline fires mid-loop and the call-level throw discards
 * every batch that already succeeded. The DEFAULT budget now scales with the
 * batch count (6 s/batch, floor 30 s for the ordinary 1-batch path, hard cap
 * 90 s — never unbounded). An EXPLICIT timeoutMs is never rewritten, and the
 * 12 s per-attempt ceiling is untouched.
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
import { recordLoopMetric } from './platform/loop-metrics.service';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedOverrides = getModelRoleOverrides as unknown as jest.Mock;
const mockedResolve = resolveRegistryModel as unknown as jest.Mock;
const mockedMetric = recordLoopMetric as unknown as jest.Mock;

/* eslint-disable @typescript-eslint/no-explicit-any */
const CUSTOM_TARGET = {
  baseUrl: 'https://llm.cql.ca/v1',
  model: 'Qwen3-Embedding-8B',
  apiKey: 'gateway-key',
  matryoshka: false,
};

let rag: any;
beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key-embed-batch-deadline';
  rag = require('./rag.service');
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-cql:Qwen3-Embedding-8B' }));
  mockedResolve.mockImplementation(async () => ({ ...CUSTOM_TARGET }));
  rag.__resetRungHealthForTests();
  rag.__setRagEmbedMetricSampleEveryForTest(1);
});
afterEach(() => { jest.useRealTimers(); });

/** The 02:13:34Z prod shape: ~3 s per outbound batch (10 batches in 30,002
 *  ms). 3.4 s per batch reproduces the same deadline abort with margin. */
const BATCH_LATENCY_MS = 3_400;

/**
 * A latency-simulating axios: each /embeddings POST occupies `latencyMs` of
 * (fake) wall-clock and, like axios, rejects with ECONNABORTED after
 * `config.timeout` ms when the request would outlive its timeout budget.
 */
function simulateBatchLatency(latencyMs: number = BATCH_LATENCY_MS) {
  const record: { sent: string[][]; timeouts: number[] } = { sent: [], timeouts: [] };
  mockedAxios.post.mockImplementation(async (_url: any, body: any, cfg: any) => {
    const input: string[] = body?.input ?? [];
    record.sent.push([...input]);
    const timeout = Number(cfg?.timeout ?? 0);
    record.timeouts.push(timeout);
    const wait = timeout > 0 ? Math.min(latencyMs, timeout) : latencyMs;
    await new Promise<void>((resolve) => setTimeout(resolve, wait));
    if (timeout > 0 && timeout < latencyMs) {
      throw Object.assign(new Error(`timeout of ${timeout}ms exceeded`), { code: 'ECONNABORTED' });
    }
    return { data: { data: input.map((_, index) => ({ index, embedding: new Array(1536).fill(0.01) })) } };
  });
  return record;
}

/** Run an embed call under fake timers, draining every simulated request. */
async function withFakeTimers(fn: () => Promise<any>): Promise<any> {
  jest.useFakeTimers();
  const p = fn();
  p.catch(() => { /* observed below; never an unhandled rejection while draining */ });
  await jest.runAllTimersAsync();
  try {
    return await p;
  } finally {
    jest.useRealTimers();
  }
}

/** 9 rows of 3,500 chars each → 1 row per outbound batch (2 × 3,500 > 6,500),
 *  i.e. the observed `batchCount 9` / `chars 3500` store-call shape. */
const nineBatchRows = () => Array.from({ length: 9 }, (_, i) => `row-${i}-` + 'x'.repeat(3_494));

const embedMetricRows = () => {
  const rows = mockedMetric.mock.calls.map(c => c[0]).filter((r: any) => r.kind === 'rag_embed_call');
  return { attempts: rows.filter((r: any) => r.meta.unit === 'attempt'), rollups: rows.filter((r: any) => r.meta.unit !== 'attempt') };
};

describe('defaultEmbedCallBudgetMs — bounded batch-aware default budget', () => {
  test('6 s per outbound batch, floor 30 s (ordinary 1-batch path), hard cap 90 s (never unbounded)', () => {
    expect(rag.EMBED_CALL_BATCH_ALLOWANCE_MS).toBe(6_000);
    expect(rag.EMBED_CALL_BUDGET_CAP_MS).toBe(90_000);
    // 1-batch path keeps the 30 s default untouched.
    expect(rag.defaultEmbedCallBudgetMs(1)).toBe(30_000);
    expect(rag.defaultEmbedCallBudgetMs(5)).toBe(30_000);
    // 9 batches (the observed abort) gets 54 s; 10 → 60 s.
    expect(rag.defaultEmbedCallBudgetMs(9)).toBe(54_000);
    expect(rag.defaultEmbedCallBudgetMs(10)).toBe(60_000);
    // 24 batches (observed 02:14:09Z) would be 144 s → capped at 90 s.
    expect(rag.defaultEmbedCallBudgetMs(24)).toBe(90_000);
    expect(rag.defaultEmbedCallBudgetMs(0)).toBe(30_000);
    expect(rag.defaultEmbedCallBudgetMs(Number.NaN)).toBe(30_000);
  });
});

describe('9-batch store call — observed ~30 s abort vs the batch-aware default', () => {
  test('REGRESSION: under the OLD flat 30,000 ms budget the 9-batch call aborts at exactly 30,000 ms, batch 9/9', async () => {
    const record = simulateBatchLatency();
    const rows = nineBatchRows();
    expect(rag.splitEmbedBatches(rows)).toHaveLength(9); // 9 outbound batches

    await expect(withFakeTimers(() => rag.embedTexts(rows, 'dashscope', { timeoutMs: 30_000, bucket: 'store' })))
      .rejects.toThrow(/batch 9\/9/);

    // Exactly the observed row shape: 9 batch attempts, the last one aborted by
    // the call deadline (caller_timeout) with only the remaining budget, call ms = 30,000.
    expect(record.sent).toHaveLength(9);
    // The 9th attempt was squeezed into the 2,800 ms left (8 × 3,400 = 27,200).
    expect(record.timeouts[8]).toBeLessThanOrEqual(2_800);
    await new Promise(r => setTimeout(r, 0)); // let the void import() metric rows land
    const { attempts, rollups } = embedMetricRows();
    expect(attempts).toHaveLength(9);
    expect(attempts[8].meta).toMatchObject({ ok: false, abort: 'caller_timeout', errorKind: 'timeout', batch: 8 });
    expect(rollups[0].meta).toMatchObject({ ok: false, batchCount: 9, batchAttempts: 9, batchFailures: 1 });
    expect(rollups[0].value).toBe(30_000);
  });

  test('FIX: the SAME 9-batch call on the default budget (54 s) completes all 9 batches and returns every vector', async () => {
    const record = simulateBatchLatency();
    const rows = nineBatchRows();
    mockedMetric.mockClear();

    // The store path passes NO timeoutMs (unified-memory.service.ts:955) — the default applies.
    const out = await withFakeTimers(() => rag.embedTexts(rows, 'dashscope', { bucket: 'store' }));

    expect(out).toHaveLength(9);
    expect(out.every((v: number[]) => Array.isArray(v) && v.length === 1536)).toBe(true);
    expect(record.sent).toHaveLength(9);
    // 9 × 3,400 ms = 30.6 s: past the old flat 30 s, inside the 54 s batch-aware budget.
    // Per-attempt provider ceiling (12 s) is preserved on every request.
    expect(record.timeouts.every(t => t > 0 && t <= rag.EMBED_ATTEMPT_TIMEOUT_MS)).toBe(true);

    await new Promise(r => setTimeout(r, 0));
    const { attempts, rollups } = embedMetricRows();
    expect(attempts).toHaveLength(9);
    expect(attempts.every((a: any) => a.meta.ok === true)).toBe(true);
    expect(rollups[0].meta).toMatchObject({ ok: true, batchCount: 9, batchAttempts: 9, batchFailures: 0 });
    expect(rollups[0].value).toBe(9 * BATCH_LATENCY_MS);
  });

  test('the 24-batch shape (observed 02:14:09Z) does NOT abort at 30 s either — the cap is 90 s', async () => {
    // 24 batches at 3,400 ms = 81.6 s < 90 s cap → completes.
    const record = simulateBatchLatency();
    const rows = Array.from({ length: 24 }, (_, i) => `wide-${i}-` + 'x'.repeat(3_494));
    expect(rag.splitEmbedBatches(rows)).toHaveLength(24);
    mockedMetric.mockClear();

    const out = await withFakeTimers(() => rag.embedTexts(rows, 'dashscope', { bucket: 'store' }));

    expect(out).toHaveLength(24);
    expect(record.sent).toHaveLength(24);
    await new Promise(r => setTimeout(r, 0));
    const { rollups } = embedMetricRows();
    expect(rollups[0].meta).toMatchObject({ ok: true, batchCount: 24, batchAttempts: 24, batchFailures: 0 });
    expect(rollups[0].value).toBe(24 * BATCH_LATENCY_MS);
  });
});

describe('ordinary 1-batch path + explicit caller budgets are unchanged', () => {
  test('3 short rows → 1 request on the 30 s default, 3 vectors, per-attempt cap 12 s', async () => {
    const record = simulateBatchLatency(500);
    const rows = ['alpha', 'beta', 'gamma'];
    expect(rag.splitEmbedBatches(rows)).toHaveLength(1);
    mockedMetric.mockClear();

    const out = await withFakeTimers(() => rag.embedTexts(rows, 'dashscope', { bucket: 'store' }));

    expect(record.sent).toEqual([['alpha', 'beta', 'gamma']]); // one request, not chunked
    expect(out).toHaveLength(3);
    expect(record.timeouts[0]).toBeLessThanOrEqual(rag.EMBED_ATTEMPT_TIMEOUT_MS);
    await new Promise(r => setTimeout(r, 0));
    const { rollups } = embedMetricRows();
    expect(rollups[0].meta).toMatchObject({ ok: true, batchCount: 1, batchAttempts: 1, batchFailures: 0 });
    expect(rollups[0].value).toBe(500);
  });

  test('an EXPLICIT tight timeoutMs is never rewritten by the batch-aware default (query path keeps its 1,200 ms)', async () => {
    const record = simulateBatchLatency(2_000); // slower than the caller's budget
    mockedMetric.mockClear();

    await expect(withFakeTimers(() => rag.embedTexts(['a query'], 'dashscope', { timeoutMs: 1_200, bucket: 'query' })))
      .rejects.toThrow(/timeout/i);

    // The request asked for the caller's own 1,200 ms — not 30 s and not a scaled budget.
    expect(record.timeouts).toHaveLength(1);
    expect(record.timeouts[0]).toBeLessThanOrEqual(1_200);
    await new Promise(r => setTimeout(r, 0));
    const { rollups } = embedMetricRows();
    expect(rollups[0].meta).toMatchObject({ ok: false, errorKind: 'timeout' });
    expect(rollups[0].value).toBeLessThanOrEqual(1_200);
  });
});
