/**
 * RAG transport-resilience regression — the 2026-11-01 incident.
 *
 * WHAT HAPPENED (measured on prod, box-c): the `llm-exampleorg` gateway answered
 * /v1/models in 131 ms and /chat/completions in 133 ms, but /v1/rerank and
 * /v1/embeddings HUNG — no response at 40 s / 90 s with a valid key (an
 * unauthenticated call is rejected in 235 ms, so the hang sat past auth in the
 * upstream worker). Meanwhile the seats read "resolving, servable,
 * recentFailures 0", because seat health comes from the flight log and never
 * from a transport probe.
 *
 * Result: 689 rerankTexts timeouts / 24 h (143 in the last 6 h, newest 13:17Z),
 * 4 742 / 168 h, plus 12 456 digby_memory rows stored keyword-only.
 *
 * THE SHAPE THIS FILE PINS. The old `postRerank` resolved ONE target and asked
 * it once. When that route hung, `rerankTexts` returned null and the caller
 * silently "kept its own order" — a healthy DashScope rung existed the whole
 * time, was never tried, and NOTHING counted the failure (one warn per process,
 * no denominator, so no rate). These tests fail against that code:
 *
 *   1. a dead primary rung must NOT end the call — the next rung serves;
 *   2. the caller's budget is SHARED by the rungs, not spent twice;
 *   3. every attempt emits a counter row, ok or not (failure RATE is answerable);
 *   4. the tags/prefix the log-signal sweep depends on survive the change.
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
// isNonFaultLogRow is the only thing needed from the sweep, but importing it
// pulls config/redis → config/env (which process.exit(1)s in a keyless jest
// env). Same seam mocks as rag.family-5ae52ca3.test.ts.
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
import { isNonFaultLogRow } from './fleet/log-signal-sweep.service';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedOverrides = getModelRoleOverrides as unknown as jest.Mock;
const mockedResolve = resolveRegistryModel as unknown as jest.Mock;
const mockedMetric = recordLoopMetric as unknown as jest.Mock;

/* eslint-disable @typescript-eslint/no-explicit-any */
let rag: any;
beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key-transport-ladder';
  rag = require('./rag.service');
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

/**
 * The embed payload SENTINEL (ticket 945b0f69).
 *
 * These rows are checked for payload leakage by grepping the WHOLE serialized
 * row (`JSON.stringify(rows)`), and every row also carries `callId` =
 * randomUUID(), i.e. lowercase hex. So the sentinel must be impossible to spell
 * in hex — the old 3-char sentinel 'abc' was ALL hex letters and reddened main
 * on an unrelated commit when one uuid happened to contain `…-cabc-…`.
 * Uppercase 'ZZZ' cannot appear in a v4 uuid (nor in any of the row's other
 * fields), and staying 3 chars keeps the payload arithmetic below (30 / 6 / 36)
 * exactly as the size-only contract pins it.
 */
const PAYLOAD_SENTINEL = 'ZZZ';

/** The llm-exampleorg rung: the route that actually hung in production. */
const HUNG_TARGET = {
  baseUrl: 'https://llm.example.test/v1',
  model: 'Qwen3-Reranker-4B',
  apiKey: 'gateway-key',
  matryoshka: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  mockedOverrides.mockImplementation(async () => ({}));
  mockedResolve.mockImplementation(async () => null);
  // The rung-health latch is process-local state that outlives a test. Reset it
  // or one test's consecutive failures silently change the ladder the next test
  // sees (it did: the "all rungs dead" case read a 1-rung ladder).
  rag.__resetRungHealthForTests();
});

describe('rerank ladder — a dead rung never ends the call (the silent-drop shape)', () => {
  test('THE REGRESSION: a dead rung does NOT end the call — the NEXT rung serves', async () => {
    // The production shape inverted to its general form: whichever rung is dead,
    // the next one serves. DashScope is rung 1 now, so make IT the dead one.
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);

    const calls: string[] = [];
    mockedAxios.post.mockImplementation(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('dashscope-intl.aliyuncs.com')) {
        throw Object.assign(new Error('timeout of 9000ms exceeded'), { code: 'ECONNABORTED' });
      }
      if (String(url).includes('llm.example.test')) {
        return { data: { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] } };
      }
      throw new Error(`unexpected axios.post ${url}`);
    });

    const out = await rag.rerankTexts('q', ['first doc', 'second doc'], 2);

    // Against the OLD single-target code: ONE post, then null — the caller
    // silently kept its own order while a healthy rung sat unused.
    expect(out).not.toBeNull();
    expect(out[0]).toEqual({ index: 1, score: 0.9 });
    // Both rungs were tried, in RUNG ORDER (the built-in serves first).
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('dashscope-intl.aliyuncs.com');
    expect(calls[1]).toContain('llm.example.test');
  });

  test('THE COST FIX (goal 79284e7f): when rung 1 serves, the custom rung is NEVER ASKED', async () => {
    // Measured 2026-11-01: the old order asked llm-exampleorg FIRST and paid 4 064–
    // 9 004 ms of dead latency on every call (39 timeouts / 3 successes in a
    // 24 h sample) before DashScope answered in 867–1 854 ms. Rung 1 serving
    // must cost ZERO dead attempts — that is the whole deliverable.
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);

    const calls: string[] = [];
    mockedAxios.post.mockImplementation(async (url: string) => {
      calls.push(String(url));
      return { data: { results: [{ index: 0, relevance_score: 0.8 }] } };
    });

    const out = await rag.rerankTexts('q', ['only doc'], 1);

    expect(out).toEqual([{ index: 0, score: 0.8 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('dashscope-intl.aliyuncs.com');
    expect(calls.some(c => c.includes('llm.example.test'))).toBe(false);

    // And exactly ONE attempt row — no dead-attempt row per call.
    await new Promise(r => setTimeout(r, 0));
    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_rerank_call');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ meta: { ok: true } });
  });

  test('a rung that keeps failing is LATCHED out, then probed again after the cooldown', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);

    const calls: string[] = [];
    mockedAxios.post.mockImplementation(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('dashscope-intl.aliyuncs.com')) {
        throw Object.assign(new Error('timeout of 9000ms exceeded'), { code: 'ECONNABORTED' });
      }
      throw Object.assign(new Error('timeout of 6000ms exceeded'), { code: 'ECONNABORTED' });
    });

    // Three consecutive failures latch the custom rung (threshold 3).
    for (let i = 0; i < rag.RERANK_RUNG_FAIL_THRESHOLD; i++) await rag.rerankTexts('q', ['a'], 1);
    expect(rag.rungLatched('llm-exampleorg:Qwen3-Reranker-4B')).toBe(true);

    // A latched rung is skipped — but the ladder is never emptied, so rung 1
    // still serves and rerank is still attempted.
    calls.length = 0;
    await rag.rerankTexts('q', ['a'], 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('dashscope-intl.aliyuncs.com');

    // After the cooldown it is probed again (a latch is a cost guard, not a
    // permanent disable).
    rag.__resetRungHealthForTests();
    expect(rag.rungLatched('llm-exampleorg:Qwen3-Reranker-4B')).toBe(false);
  });

  test('every attempt emits a counter row, so the failure RATE has a denominator', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (String(url).includes('dashscope-intl.aliyuncs.com')) {
        throw Object.assign(new Error('timeout of 9000ms exceeded'), { code: 'ECONNABORTED' });
      }
      return { data: { results: [{ index: 0, relevance_score: 0.5 }] } };
    });

    await rag.rerankTexts('q', ['a'], 1);
    // The emission is fire-and-forget (dynamic import), so let the microtask run.
    await new Promise(r => setTimeout(r, 0));

    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_rerank_call');
    expect(rows).toHaveLength(2);              // one per ATTEMPT — not one per process
    expect(rows[0]).toMatchObject({ meta: { ok: false, errorKind: 'timeout' } });
    expect(rows[1]).toMatchObject({ meta: { ok: true } });
    // The numerator AND the denominator are both recorded.
    expect(rows.filter(r => r.meta.ok === false)).toHaveLength(1);
  });

  test('all rungs dead → still null (the caller contract) but the warn names every rung', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    mockedAxios.post.mockImplementation(async () => {
      throw Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
    });

    const out = await rag.rerankTexts('q', ['a'], 1);
    expect(out).toBeNull();

    const objectForm = (require('../../utils/logger').default.log as jest.Mock).mock.calls
      .map((c: any[]) => c[0])
      .filter((o: any) => o && o.level === 'warn');
    expect(objectForm).toHaveLength(1);
    const row = objectForm[0];
    // The pinned prefix + tag survive (log-signal sweep contract, f184).
    expect(row.message).toContain('rerankTexts failed — caller keeps its own order: ');
    expect(row).toMatchObject({ logClass: 'external' });
    expect(isNonFaultLogRow({ context: { ...row, level: undefined } } as any)).toBe(true);
    // …and it now names BOTH dead rungs instead of the one it happened to ask.
    expect(row.message).toContain('llm-exampleorg:Qwen3-Reranker-4B');
    expect(row.message).toContain('dashscope:qwen3-rerank');
  });

  test('the caller budget is SHARED across rungs, not spent twice, and NEVER exceeded', async () => {
    expect(rag.ladderRungBudgets(15_000, 2)).toEqual([9_000, 6_000]);
    expect(rag.ladderRungBudgets(8_000, 1)).toEqual([8_000]);
    // Adversarial review 2026-11-01 should-fix 3: the old floor RAISED a small
    // budget (1500 for a 1200 caller; 2x1500 for a 1000 caller). The sum must
    // never exceed what the caller actually granted.
    const sum = (b: number[]) => b.reduce((a, x) => a + x, 0);
    for (const budget of [700, 1_000, 1_200, 15_000]) {
      for (const rungs of [1, 2, 3]) {
        const b = rag.ladderRungBudgets(budget, rungs);
        expect(b).toHaveLength(rungs);
        expect(sum(b)).toBeLessThanOrEqual(budget);
        expect(b.every((x: number) => x >= 1)).toBe(true);
      }
    }
    // A single rung with a tiny budget gets exactly the budget, not more.
    expect(rag.ladderRungBudgets(1_200, 1)).toEqual([1_200]);
  });

  test('a rerank role that fails to RESOLVE must not disable the working rung', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'gone:model' }));
    mockedResolve.mockImplementation(async () => null);
    mockedAxios.post.mockImplementation(async () => ({ data: { results: [{ index: 0, relevance_score: 0.7 }] } }));
    const out = await rag.rerankTexts('q', ['a'], 1);
    expect(out).toEqual([{ index: 0, score: 0.7 }]);
  });

  test('single-rung rerank short-circuits at 0ms during cooldown instead of stalling 15s on every call, then re-probes after expiry', async () => {
    mockedOverrides.mockImplementation(async () => ({}));
    mockedResolve.mockImplementation(async () => null);

    const calls: string[] = [];
    mockedAxios.post.mockImplementation(async (url: string) => {
      calls.push(String(url));
      throw Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
    });

    for (let i = 0; i < rag.RERANK_RUNG_FAIL_THRESHOLD; i++) {
      expect(await rag.rerankTexts('q', ['a', 'b'], 2)).toBeNull();
    }
    expect(calls).toHaveLength(rag.RERANK_RUNG_FAIL_THRESHOLD);
    expect(rag.rungLatched('dashscope:qwen3-rerank')).toBe(true);

    const loggerMod = require('../../utils/logger').default;
    calls.length = 0;
    const warnsBefore = (loggerMod.log as jest.Mock).mock.calls.length;
    mockedMetric.mockClear();
    expect(await rag.rerankTexts('q', ['a', 'b'], 2)).toBeNull();
    await new Promise(r => setTimeout(r, 0));
    expect(calls).toHaveLength(0);
    expect((loggerMod.log as jest.Mock).mock.calls.length).toBe(warnsBefore);
    expect(mockedMetric.mock.calls.some((c: any[]) => c[0]?.kind === 'rag_rerank_call' && c[0]?.meta?.errorKind === 'latched' && c[0]?.meta?.ok === false && c[0]?.value === 0)).toBe(true);

    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + rag.RERANK_RUNG_COOLDOWN_MS + 1000);
    try {
      mockedAxios.post.mockResolvedValueOnce({ data: { results: [{ index: 1, relevance_score: 0.92 }] } });
      const healed = await rag.rerankTexts('q', ['a', 'b'], 2);
      expect(healed).toEqual([{ index: 1, score: 0.92 }]);
      expect(rag.rungLatched('dashscope:qwen3-rerank')).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('classifyRagError — the metric says WHY the attempt failed', () => {
  test('maps transport shapes to named kinds', () => {
    expect(rag.classifyRagError(Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' })).errorKind).toBe('timeout');
    expect(rag.classifyRagError({ response: { status: 401 } }).errorKind).toBe('auth');
    expect(rag.classifyRagError({ response: { status: 429 } }).errorKind).toBe('http_4xx');
    expect(rag.classifyRagError({ response: { status: 503 } }).errorKind).toBe('http_5xx');
    expect(rag.classifyRagError(new Error('empty rerank results')).errorKind).toBe('empty');
    expect(rag.classifyRagError(new Error('read ECONNRESET')).errorKind).toBe('network');
  });
});

describe('embeddings — one vector space per instance (rotation is a migration, not a retry)', () => {
  test('the embeddings lane fails CLOSED even with an alternate key available', async () => {
    // Measured 2026-11-01: Jul–Oct rows re-embed to cosine 0.63–0.99 against
    // text-embedding-v4, but Nov-1 rows come out ~0.01 — the same 1536-dim
    // column holds two incomparable spaces. A silent embed rotation would add
    // a third. So a hanging embeddings rung must THROW, never rotate.
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const calls: string[] = [];
    mockedAxios.post.mockImplementation(async (url: string) => {
      calls.push(String(url));
      throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    });

    await expect(rag.embedTexts(['hello'])).rejects.toThrow(/timeout/i);
    // Still NO rotation: every call went to llm-exampleorg, never to DashScope. The
    // count is now the BOUNDED attempt budget (1 attempt + 1 retry) rather than
    // a single ask — the retry is same-provider, so the space never changes.
    expect(rag.embedAttemptRetries() + 1).toBe(calls.length);
    expect(calls.every(c => c.includes('llm.example.test'))).toBe(true);
  });

  test('a hung attempt is bounded by EMBED_ATTEMPT_TIMEOUT_MS, never the whole 30 s call budget', async () => {
    // Measured 2026-11-01: every SUCCESS landed in 178–5 859 ms while every
    // timeout pinned at 30 000–30 016 ms, so ~30 % of attempts burned the FULL
    // call budget before failing. The attempt must be capped well below it.
    expect(rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    expect(rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(6_000); // > the 5 859 ms slowest success
    // 2026-12-29 replay pin (unified_memory_embed_failed): the sovereign embed
    // gateway's own budget is WAIT_SLOT_S 6.0 s (queue wait) + UPSTREAM_TIMEOUT_S
    // 5.5 s = 11.5 s, so the per-attempt ceiling must cover it — an 8 s cap
    // aborted requests the gateway would have answered (caller_timeout ms=8002).
    expect(rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(11_500);

    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const timeouts: number[] = [];
    mockedAxios.post.mockImplementation(async (_url: string, _body: any, cfg: any) => {
      timeouts.push(cfg?.timeout);
      throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    });

    await expect(rag.embedTexts(['hello'])).rejects.toThrow(/timeout/i);
    // Every attempt asked for a bounded slice — none asked for the 30 s budget.
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every(t => t <= rag.EMBED_ATTEMPT_TIMEOUT_MS)).toBe(true);
  });

  test('the failing embeddings attempt is still COUNTED per attempt (counter, not a bare warn)', async () => {
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    mockedAxios.post.mockImplementation(async () => {
      throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
    });

    await expect(rag.embedTexts(['hello'])).rejects.toThrow();
    await new Promise(r => setTimeout(r, 0));
    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
    // One row per ATTEMPT (bounded: 1 + retries), plus one CALL-level roll-up.
    // The old shape emitted a single row for the whole call, so a multi-batch
    // call that lost 9 of 10 batches still read as "1 failure".
    const attemptRows = rows.filter(r => r.meta.unit === 'attempt');
    const rollup = rows.filter(r => r.meta.unit !== 'attempt');
    expect(attemptRows).toHaveLength(rag.embedAttemptRetries() + 1);
    expect(attemptRows.every(r => r.meta.ok === false && r.meta.errorKind === 'timeout')).toBe(true);
    expect(rollup).toHaveLength(1);
    expect(rollup[0].meta).toMatchObject({ ok: false, batchFailures: attemptRows.length });
  });

  // Ticket d59499f4: the post-fix failures land milliseconds short of the
  // caller's bound, so the honest next lever is chunk/batch sizing — and that
  // choice needs the PAYLOAD distribution. Without a size on the row the
  // experiment is blind and its result unattributable against a payload mix
  // that may itself have shifted.
  test('every embed row carries a payload size — chars per attempt, batchChars per call', async () => {
    rag.__setRagEmbedMetricSampleEveryForTest?.(1);
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    mockedAxios.post.mockImplementation(async (_url: string, body: any) => ({
      data: { data: (Array.isArray(body?.input) ? body.input : [0]).map((_: any, index: number) => ({ index, embedding: new Array(1536).fill(0.01) })) },
    }));

    // 12 inputs → four batches of 3 (the 3-row cap), 3 chars each = 36 chars total.
    const texts = new Array(12).fill(PAYLOAD_SENTINEL);
    await rag.embedTexts(texts);
    await new Promise(r => setTimeout(r, 0));

    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
    const attemptRows = rows.filter(r => r.meta.unit === 'attempt');
    const rollup = rows.filter(r => r.meta.unit !== 'attempt');

    expect(attemptRows).toHaveLength(4);
    // Every batch = 3 × 3 chars — the ACTUAL payload sent.
    expect(attemptRows.map(r => r.meta.chars)).toEqual([9, 9, 9, 9]);
    expect(rollup).toHaveLength(1);
    expect(rollup[0].meta).toMatchObject({ batchChars: 36, batchCount: 4 });
    // Never the payload itself — a size only.
    expect(JSON.stringify(rows)).not.toContain(PAYLOAD_SENTINEL);
  });

  test('char-capped custom embedding batches keep each HTTP request <= EMBED_BATCH_MAX_CHARS and <= EMBED_BATCH_SIZE rows so large 35 KB stores stay under the attempt ceiling', async () => {
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const sentSizes: number[] = [];
    mockedAxios.post.mockImplementation(async (_url: string, body: any) => {
      const inp: string[] = body?.input ?? [];
      sentSizes.push(inp.reduce((s, x) => s + x.length, 0));
      return {
        data: { data: inp.map((_: unknown, index: number) => ({ index, embedding: new Array(1536).fill(0.01) })) },
      };
    });

    // 10 × 3,500 chars = 35,000 chars -> 10 batches of 1 (3,500 each): the 6,500-char
    // cap binds before the 3-row cap (2 × 3,500 = 7,000 > 6,500).
    const big = Array.from({ length: 10 }, (_, i) => `chunk-${i}-` + 'x'.repeat(3492));
    const vecs = await rag.embedTexts(big);
    await new Promise(r => setTimeout(r, 0));

    expect(vecs).toHaveLength(10);
    expect(sentSizes).toEqual([3_500, 3_500, 3_500, 3_500, 3_500, 3_500, 3_500, 3_500, 3_500, 3_500]);
    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
    const rollup = rows.filter(r => r.meta.unit !== 'attempt');
    expect(rollup[0].meta).toMatchObject({ batchChars: 35_000, batchCount: 10, batchAttempts: 10, batchFailures: 0 });
  });

  // Ticket 945b0f69 — the FLAKE this suite used to hand main's CI. The
  // payload-leak assertion greps the WHOLE serialized row, and every row also
  // carries `callId` = randomUUID() (rag.service.ts per-attempt call ids). A v4
  // uuid is [0-9a-f], so a 3-char alphabetic sentinel can turn up inside its
  // hex purely by luck: ci.yml run 41532057538 reddened an unrelated
  // frontend-only commit because one uuid happened to read `…-cabc-…`. The
  // sentinel is now non-hex, and this replay forces the EXACT uuid from that
  // red run so the trap is exercised deterministically instead of 1-in-a-few-
  // thousand. RED against the old sentinel ('abc'): the payload grep hits the
  // uuid. GREEN now: the uuid is still in the row, but nothing matches.
  test('ticket 945b0f69 REPLAY: a callId whose hex spells payload text cannot red the size-only assertion', async () => {
    // The uuid from the red CI run. 'abc' is buried in the third group.
    const FLAKE_UUID = 'f8a5b7b5-cabc-4ff8-a8d7-59d3eaeebf0b';
    const cryptoMod = require('crypto');
    const uuidSpy = jest.spyOn(cryptoMod, 'randomUUID').mockReturnValue(FLAKE_UUID as any);
    try {
      rag.__setRagEmbedMetricSampleEveryForTest?.(1);
      mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
      mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
      mockedAxios.post.mockImplementation(async (_url: string, body: any) => ({
        data: { data: (Array.isArray(body?.input) ? body.input : [0]).map((_: any, index: number) => ({ index, embedding: new Array(1536).fill(0.01) })) },
      }));

      const texts = new Array(12).fill(PAYLOAD_SENTINEL);
      await rag.embedTexts(texts);
      await new Promise(r => setTimeout(r, 0));

      const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
      // The trap is LIVE in this run: the uuid really is in the serialized rows
      // and its hex really does spell the OLD sentinel. Under the old sentinel
      // this whole-row grep was the red CI assertion on a green commit.
      const serialized = JSON.stringify(rows);
      expect(serialized).toContain(FLAKE_UUID);
      expect(serialized).toContain('abc');

      // The size-only contract is untouched by the correlator id.
      const attemptRows = rows.filter(r => r.meta.unit === 'attempt');
      expect(attemptRows.map(r => r.meta.chars)).toEqual([9, 9, 9, 9]);
      expect(rows.filter(r => r.meta.unit !== 'attempt')[0].meta).toMatchObject({ batchChars: 36, batchCount: 4 });
      // …and the payload text itself is still nowhere in the row.
      expect(JSON.stringify(rows)).not.toContain(PAYLOAD_SENTINEL);
    } finally {
      uuidSpy.mockRestore();
    }
  });
});

describe('embed batch shape — option (a): <= 3 rows AND <= 6,500 chars per outbound embedding request (2026-12-29)', () => {
  // 2026-12-29 unified_memory_embed_failed runaway (Fleet Supervisor decision):
  // the sovereign embed gateway queues for a slot and then
  // embeds upstream, so ONE outbound batch of 20 × ~1.4 KB (28 KB) measured
  // 16.22 s through the gate vs 10.34 s direct — past the 12 s
  // EMBED_ATTEMPT_TIMEOUT_MS ceiling — and a 429 burst followed every timeout.
  // The client batch shape is the controllable lever: cap each outbound HTTP
  // request at 3 rows AND 6,500 chars, reusing splitEmbedBatches (no second
  // splitter) so order is preserved and a single oversized row stays intact
  // (alone) instead of being dropped or truncated. (2026-12-29 second retune:
  // the gateway's own MICRO_BATCH_SIZE = 3 / MICRO_BATCH_MAX_CHARS = 6,500
  // pass-through thresholds — a larger caller batch is re-split by the gateway
  // into parallel slot consumers, so the caller caps mirror the gateway's.)
  const EMBED_BATCH_ROW_CAP = 3;
  const EMBED_BATCH_CHAR_CAP = 6_500;

  function captureBatches(opts?: { reverseItems?: boolean }) {
    const sent: string[][] = [];
    mockedAxios.post.mockImplementation(async (_url: string, body: any) => {
      const inp: string[] = body?.input ?? [];
      sent.push([...inp]);
      const items = inp.map((t: string, index: number) => {
        const id = /^row-(\d{2})-/.exec(t);
        return { index, embedding: new Array(1536).fill(id ? Number(id[1]) : 0) };
      });
      // Servers may return items in any order; the caller restores the input
      // order per batch (sorted by `index`).
      return { data: { data: opts?.reverseItems ? [...items].reverse() : items } };
    });
    return sent;
  }

  const twentyRows = () => Array.from({ length: 20 }, (_, i) => `row-${String(i).padStart(2, '0')}-` + 'x'.repeat(1393));

  test('20 × 1,400-char rows split into >= 4 outbound requests, each <= 3 rows AND <= 6,500 chars, order preserved and no row lost', async () => {
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const sent = captureBatches({ reverseItems: true });
    const rows = twentyRows();
    expect(rows.every(r => r.length === 1400)).toBe(true);

    const out = await rag.embedTexts(rows);

    expect(sent.length).toBeGreaterThanOrEqual(4);
    for (const batch of sent) {
      expect(batch.length).toBeLessThanOrEqual(EMBED_BATCH_ROW_CAP);
      expect(batch.reduce((sum, t) => sum + t.length, 0)).toBeLessThanOrEqual(EMBED_BATCH_CHAR_CAP);
    }
    // Order preserved, no row dropped or altered.
    expect(sent.flat()).toEqual(rows);
    expect(out).toHaveLength(20);
    expect(out.map((v: number[]) => v[0])).toEqual(Array.from({ length: 20 }, (_, i) => i));

    await new Promise(r => setTimeout(r, 0));
    const rowsM = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
    const rollup = rowsM.filter(r => r.meta.unit !== 'attempt');
    expect(rollup[0].meta).toMatchObject({ batchChars: 28_000, batchCount: sent.length, batchAttempts: sent.length, batchFailures: 0 });
  });

  test('one oversized row (> 6,500 chars) stays intact and ALONE in its request — never dropped or truncated', async () => {
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const sent = captureBatches();
    const huge = 'H'.repeat(12_000);
    const rows = [
      'a'.repeat(1_400), 'b'.repeat(1_400), 'c'.repeat(1_400),
      huge,
      'd'.repeat(1_400), 'e'.repeat(1_400), 'f'.repeat(1_400),
    ];

    const out = await rag.embedTexts(rows);

    expect(sent.flat()).toEqual(rows); // nothing dropped, the huge text is byte-intact
    const hugeBatch = sent.find(b => b.includes(huge));
    expect(hugeBatch).toHaveLength(1); // an oversized row travels alone
    for (const batch of sent) {
      expect(batch.length).toBeLessThanOrEqual(EMBED_BATCH_ROW_CAP);
      if (batch.length > 1) expect(batch.reduce((s, t) => s + t.length, 0)).toBeLessThanOrEqual(EMBED_BATCH_CHAR_CAP);
    }
    expect(out).toHaveLength(rows.length);
  });

  test('retry behavior: a timed-out batch is retried ONCE with the same bounded shape; other batches untouched; order preserved', async () => {
    mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
    mockedResolve.mockImplementation(async () => ({ ...HUNG_TARGET, model: 'Qwen3-Embedding-8B' }));
    const sent: string[][] = [];
    let calls = 0;
    mockedAxios.post.mockImplementation(async (_url: string, body: any) => {
      calls += 1;
      const inp: string[] = body?.input ?? [];
      sent.push([...inp]);
      if (calls === 1) throw Object.assign(new Error('timeout of 12000ms exceeded'), { code: 'ECONNABORTED' });
      return {
        data: {
          data: inp.map((t: string, index: number) => ({
            index,
            embedding: new Array(1536).fill(Number(/^row-(\d{2})-/.exec(t)?.[1] ?? 0)),
          })),
        },
      };
    });
    const rows = twentyRows();

    const out = await rag.embedTexts(rows);

    const batches = 7; // 20 rows / 3 per request (ceil(20 / 3))
    expect(calls).toBe(batches + 1);     // one bounded retry on the first batch only
    expect(sent).toHaveLength(batches + 1);
    expect(sent[0]).toEqual(sent[1]);    // the retry re-sent the SAME bounded batch
    for (const batch of sent) {
      expect(batch.length).toBeLessThanOrEqual(EMBED_BATCH_ROW_CAP);
      expect(batch.reduce((sum, t) => sum + t.length, 0)).toBeLessThanOrEqual(EMBED_BATCH_CHAR_CAP);
    }
    expect(out.map((v: number[]) => v[0])).toEqual(Array.from({ length: 20 }, (_, i) => i));

    await new Promise(r => setTimeout(r, 0));
    const rowsM = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_embed_call');
    const attempts = rowsM.filter(r => r.meta.unit === 'attempt');
    expect(attempts).toHaveLength(batches + 1);
    expect(attempts.filter(r => r.meta.retried === true)).toHaveLength(1);
    expect(attempts[0].meta).toMatchObject({ ok: false, errorKind: 'timeout' });
    expect(attempts[1].meta).toMatchObject({ ok: true, retried: true });
  });

  test('the built-in DashScope lane uses the SAME splitter bound (<= 3 rows AND <= 6,500 chars per request)', async () => {
    // No embeddings seat override -> the built-in DashScope lane.
    const sent = captureBatches();
    const rows = twentyRows();

    const out = await rag.embedTexts(rows);

    expect(sent.length).toBeGreaterThanOrEqual(4);
    for (const batch of sent) {
      expect(batch.length).toBeLessThanOrEqual(EMBED_BATCH_ROW_CAP);
      expect(batch.reduce((s, t) => s + t.length, 0)).toBeLessThanOrEqual(EMBED_BATCH_CHAR_CAP);
    }
    expect(sent.flat()).toEqual(rows);
    expect(out).toHaveLength(20);
  });
});

describe('rerank payload shape + caller-side backpressure — the 2026-12-29 rerank gateway 429/503 outage', () => {
  // Live evidence 2026-12-29T16:12Z: rag_rerank_call 4h 780 rows / 19 ok (2.4%),
  // 114 provider_error (429 rows cluster at ~4.04 s = the sovereign gate's
  // WAIT_SLOT_S = 4.0 s; 503 rows at 5.5-14.7 s = its upstream timeout), 66
  // caller_timeout, and 600 zero-ms `latched` rows (sole rung dark 10 min at a
  // time). The caller sent the WHOLE candidate pool as one unbounded
  // `documents` array (RAG merged pools reach ~60 chunks x up to 2,400 chars),
  // had no 429/503 backpressure at all, and re-probed with the same oversized
  // request at every latch expiry.
  const RERANK_DOC_CAP = 1_200;
  const RERANK_DOCS_CAP = 12;
  const RERANK_CHARS_CAP = 6_000;

  beforeEach(() => {
    // OSS ladder: the built-in DashScope rung is rung 1 whenever DASHSCOPE_API_KEY
    // is set (the key is captured at module load). Arm SOVEREIGN_STRICT_MODE for
    // this block so `activeDashscopeKey()` reads absent and the rerank role
    // override is the SOLE rung — the shape these invariants pin.
    process.env.SOVEREIGN_STRICT_MODE = '1';
    rag.__resetRerankBackpressureForTests();
    rag.__setRerankBackpressureTestHooks(null);
  });
  afterEach(() => {
    delete process.env.SOVEREIGN_STRICT_MODE;
    rag.__setRerankBackpressureTestHooks(null);
    rag.__resetRerankBackpressureForTests();
  });

  const httpErr = (status: number, headers: Record<string, string> = {}) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers, data: { message: 'err' } } });

  test('an oversized candidate pool is bounded before it leaves the process: <= 12 docs, <= 6,000 chars, <= 1,200 chars/doc, head order kept', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    const bodies: any[] = [];
    mockedAxios.post.mockImplementation(async (_u: string, body: any) => {
      bodies.push(body);
      return { data: { results: body.documents.map((_d: string, index: number) => ({ index, relevance_score: 1 - index / 100 })) } };
    });
    const texts = Array.from({ length: 40 }, (_, i) => `doc-${String(i).padStart(2, '0')}-` + 'x'.repeat(1_500));

    const out = await rag.rerankTexts('q', texts, 40);

    expect(bodies).toHaveLength(1);
    const sent: string[] = bodies[0].documents;
    expect(sent.length).toBeLessThanOrEqual(RERANK_DOCS_CAP);
    for (const d of sent) expect(d.length).toBeLessThanOrEqual(RERANK_DOC_CAP);
    expect(sent.reduce((s, d) => s + d.length, 0)).toBeLessThanOrEqual(RERANK_CHARS_CAP);
    expect(sent[0].startsWith('doc-00-')).toBe(true);   // head slice, original order
    expect(sent[1].startsWith('doc-01-')).toBe(true);
    // Provider indexes are the ORIGINAL indexes (prefix slice, identity map).
    expect(out[0]).toEqual({ index: 0, score: 1 });
    expect(out.every((r: any) => r.index < sent.length)).toBe(true);

    await new Promise(r => setTimeout(r, 0));
    const row = mockedMetric.mock.calls.map(c => c[0]).find(r => r.kind === 'rag_rerank_call');
    expect(row.meta).toMatchObject({ ok: true, docs: sent.length, chars: sent.reduce((s: number, d: string) => s + d.length, 0) });
  });

  test('a 429 sets a process-wide backpressure cooldown: the next call short-circuits at 0 ms instead of queueing into the saturated gate again', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    rag.__setRerankBackpressureTestHooks({ random: () => 0, sleep: async () => {} });
    let calls = 0;
    mockedAxios.post.mockImplementation(async () => { calls += 1; throw httpErr(429, { 'retry-after': '2' }); });

    const first = await rag.rerankTexts('q', ['a', 'b'], 2);
    expect(first).toBeNull();
    expect(calls).toBe(2); // the first attempt + one bounded retry after Retry-After
    expect(rag.rerankBackpressureRemainingMs()).toBeGreaterThan(0);

    mockedAxios.post.mockClear();
    const second = await rag.rerankTexts('q', ['a', 'b'], 2);
    expect(second).toBeNull();
    expect(mockedAxios.post).not.toHaveBeenCalled(); // 0 ms, no slot-wait queueing

    await new Promise(r => setTimeout(r, 0));
    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_rerank_call');
    const bp = rows.filter(r => r.meta.errorKind === 'backpressure');
    expect(bp).toHaveLength(1);
    expect(bp[0]).toMatchObject({ value: 0, meta: { ok: false } });
  });

  test('a 429 is retried ONCE after Retry-After + jitter (jitter only adds), and a successful retry serves the ranking', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    const sleeps: number[] = [];
    rag.__setRerankBackpressureTestHooks({ random: () => 0.5, sleep: async (ms: number) => { sleeps.push(ms); } });
    let n = 0;
    mockedAxios.post.mockImplementation(async () => {
      n += 1;
      if (n === 1) throw httpErr(429, { 'retry-after': '2' });
      return { data: { results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] } };
    });

    const out = await rag.rerankTexts('q', ['a', 'b'], 2);

    expect(out).toEqual([{ index: 1, score: 0.9 }, { index: 0, score: 0.1 }]);
    expect(n).toBe(2);
    expect(sleeps).toEqual([2_000 + 200]); // Retry-After 2 s + 0.5 x 400 ms jitter, never undercut

    await new Promise(r => setTimeout(r, 0));
    const rows = mockedMetric.mock.calls.map(c => c[0]).filter(r => r.kind === 'rag_rerank_call');
    expect(rows).toHaveLength(2);
    expect(rows[0].meta).toMatchObject({ ok: false, status: 429, errorKind: 'http_4xx' });
    expect(rows[1].meta).toMatchObject({ ok: true });
  });

  test('the 429 retry is bounded to one, and skipped when the caller budget cannot afford the Retry-After wait', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    rag.__setRerankBackpressureTestHooks({ random: () => 0, sleep: async () => {} });

    let n = 0;
    mockedAxios.post.mockImplementation(async () => { n += 1; throw httpErr(429, { 'retry-after': '2' }); });
    expect(await rag.rerankTexts('q', ['a'], 1, { timeoutMs: 15_000 })).toBeNull();
    expect(n).toBe(2); // exactly one retry — never a ladder

    rag.__resetRungHealthForTests();
    rag.__resetRerankBackpressureForTests();
    mockedAxios.post.mockClear();
    n = 0;
    // 3 s caller budget < 2 s Retry-After + 1.5 s minimum attempt window → no retry.
    expect(await rag.rerankTexts('q', ['a'], 1, { timeoutMs: 3_000 })).toBeNull();
    expect(n).toBe(1);
  });

  test('a 503 sets a shorter backpressure cooldown and is NOT retried (the gate already spent its failover budget)', async () => {
    mockedOverrides.mockImplementation(async () => ({ rerank: 'llm-exampleorg:Qwen3-Reranker-4B' }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    rag.__setRerankBackpressureTestHooks({ random: () => 0, sleep: async () => {} });
    let n = 0;
    mockedAxios.post.mockImplementation(async () => { n += 1; throw httpErr(503); });

    expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
    expect(n).toBe(1);
    const remaining = rag.rerankBackpressureRemainingMs();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(rag.RERANK_BACKPRESSURE_503_MS + rag.RERANK_BACKPRESSURE_JITTER_MS);
  });
});

describe('rerank rung health — HALF-OPEN recovery probe for transient failures (Cycle #3, 2026-12-29)', () => {
  // Supervisor Cycle #3: the 600 s blackout after a transient 429/503/timeout
  // kept the SOLE custom rerank rung (llm-exampleorg:Qwen3-Reranker-4B) dark 10 minutes
  // at a time while the gate recovered in seconds. Transient failures now get
  // a 15–30 s cooldown that ends in a HALF-OPEN single-flight probe; only HARD
  // failures (401/403/404/misconfig) keep the long latch.
  const SPEC = 'llm-exampleorg:Qwen3-Reranker-4B';
  const timeoutErr = () => Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });
  const statusErr = (status: number) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers: {}, data: { message: 'err' } } });

  beforeEach(() => {
    // OSS ladder: arm SOVEREIGN_STRICT_MODE so the built-in DashScope rung reads
    // absent and the rerank role override is the SOLE rung — the shape this
    // block pins (single-custom-rung instance).
    process.env.SOVEREIGN_STRICT_MODE = '1';
    mockedOverrides.mockImplementation(async () => ({ rerank: SPEC }));
    mockedResolve.mockImplementation(async () => HUNG_TARGET);
    rag.__resetRerankBackpressureForTests();
    rag.__setRerankBackpressureTestHooks({ random: () => 0, sleep: async () => {} });
  });
  afterEach(() => {
    delete process.env.SOVEREIGN_STRICT_MODE;
    rag.__setRerankBackpressureTestHooks(null);
    rag.__resetRerankBackpressureForTests();
  });

  const latchWithTimeouts = async () => {
    for (let i = 0; i < rag.RERANK_RUNG_FAIL_THRESHOLD; i++) await rag.rerankTexts('q', ['a'], 1);
  };

  test('classification: 429/503/timeout/network are transient; 401/403/404 + contract misconfig are hard', () => {
    expect(rag.isHardRerankFailure(statusErr(429))).toBe(false);
    expect(rag.isHardRerankFailure(statusErr(503))).toBe(false);
    expect(rag.isHardRerankFailure(statusErr(500))).toBe(false);
    expect(rag.isHardRerankFailure(timeoutErr())).toBe(false);
    expect(rag.isHardRerankFailure(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(false);
    expect(rag.isHardRerankFailure(statusErr(401))).toBe(true);
    expect(rag.isHardRerankFailure(statusErr(403))).toBe(true);
    expect(rag.isHardRerankFailure(statusErr(404))).toBe(true);
    expect(rag.isHardRerankFailure(Object.assign(new Error('empty rerank results'), { response: { status: 200 } }))).toBe(true);
  });

  test('a brief upstream hiccup does NOT latch the rung, and a success resets the consecutive-failure streak', async () => {
    let n = 0;
    mockedAxios.post.mockImplementation(async () => {
      n += 1;
      if (n <= 2) throw timeoutErr();
      return { data: { results: [{ index: 0, relevance_score: 0.8 }] } };
    });

    expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
    expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
    expect(rag.rungLatched(SPEC)).toBe(false);          // 2 < threshold 3

    expect(await rag.rerankTexts('q', ['a'], 1)).toEqual([{ index: 0, score: 0.8 }]);
    expect(rag.rungLatched(SPEC)).toBe(false);

    // The streak restarted at 0: two MORE failures still do not latch.
    mockedAxios.post.mockImplementation(async () => { throw timeoutErr(); });
    expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
    expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
    expect(rag.rungLatched(SPEC)).toBe(false);
  });

  test('a transient latch is SHORT: dark inside the 15–30 s window, then ONE half-open probe heals it', async () => {
    mockedAxios.post.mockImplementation(async () => { throw timeoutErr(); });
    await latchWithTimeouts();
    expect(rag.rungLatched(SPEC)).toBe(true);

    // Inside the short window: 0 ms short-circuit, no HTTP (still latched).
    const t0 = Date.now();
    const spyInside = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS - 1_000);
    try {
      mockedAxios.post.mockClear();
      expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(rag.rungLatched(SPEC)).toBe(true);
    } finally { spyInside.mockRestore(); }

    // After the window the next call is the HALF-OPEN probe: it hits the wire
    // again and a success heals the rung immediately.
    const spyAfter = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS + 1_000);
    try {
      mockedAxios.post.mockClear();
      mockedAxios.post.mockResolvedValueOnce({ data: { results: [{ index: 0, relevance_score: 0.9 }] } });
      expect(await rag.rerankTexts('q', ['a'], 1)).toEqual([{ index: 0, score: 0.9 }]);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(rag.rungLatched(SPEC)).toBe(false);
    } finally { spyAfter.mockRestore(); }
  });

  test('a FAILED half-open probe re-latches on that single failure and stays short (no fresh 3-failure run)', async () => {
    mockedAxios.post.mockImplementation(async () => { throw timeoutErr(); });
    await latchWithTimeouts();
    const t0 = Date.now();

    const spy = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS + 1_000);
    try {
      mockedAxios.post.mockClear();
      expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);   // the probe went out
      expect(rag.rungLatched(SPEC)).toBe(true);            // re-latched on ONE failure

      mockedAxios.post.mockClear();
      expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();     // dark again (short window)
    } finally { spy.mockRestore(); }

    // …and the next window re-opens: still a SHORT cooldown, not the 10-min latch.
    const spy2 = jest.spyOn(Date, 'now').mockReturnValue(t0 + 2 * rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS + 2_000);
    try {
      expect(rag.rungLatched(SPEC)).toBe(false);
    } finally { spy2.mockRestore(); }
  });

  test('HARD failures (401/403/404) keep the LONG latch: no half-open probe after the short window', async () => {
    mockedAxios.post.mockImplementation(async () => { throw statusErr(401); });
    for (let i = 0; i < rag.RERANK_RUNG_FAIL_THRESHOLD; i++) await rag.rerankTexts('q', ['a'], 1);
    expect(rag.rungLatched(SPEC)).toBe(true);

    const t0 = Date.now();
    const spyShort = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS + 1_000);
    try {
      expect(rag.rungLatched(SPEC)).toBe(true);            // NOT half-open yet
      mockedAxios.post.mockClear();
      expect(await rag.rerankTexts('q', ['a'], 1)).toBeNull();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    } finally { spyShort.mockRestore(); }

    const spyLong = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_COOLDOWN_MS - 1_000);
    try { expect(rag.rungLatched(SPEC)).toBe(true); } finally { spyLong.mockRestore(); }
    const spyExpired = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_COOLDOWN_MS + 1_000);
    try { expect(rag.rungLatched(SPEC)).toBe(false); } finally { spyExpired.mockRestore(); }
  });

  test('half-open probe is SINGLE-FLIGHT: concurrent callers after the window send ONE probe; the rest short-circuit at 0 ms', async () => {
    mockedAxios.post.mockImplementation(async () => { throw timeoutErr(); });
    await latchWithTimeouts();

    const t0 = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(t0 + rag.RERANK_RUNG_TRANSIENT_COOLDOWN_MS + 1_000);
    try {
      let probeCalls = 0;
      let releaseProbe!: (v: any) => void;
      const probeGate = new Promise<any>(res => { releaseProbe = res; });
      mockedAxios.post.mockClear();
      mockedAxios.post.mockImplementation(async () => { probeCalls += 1; return probeGate; });

      const a = rag.rerankTexts('q', ['a'], 1);
      const b = rag.rerankTexts('q', ['b'], 1);
      const c = rag.rerankTexts('q', ['c'], 1);
      // Drain microtasks so all three reach the claim decision.
      await new Promise(r => setTimeout(r, 0));
      expect(probeCalls).toBe(1);                          // exactly ONE probe hit the wire

      releaseProbe({ data: { results: [{ index: 0, relevance_score: 0.9 }] } });
      const [ra, rb, rc] = await Promise.all([a, b, c]);
      const served = [ra, rb, rc].filter(x => x !== null);
      expect(served).toHaveLength(1);                      // one probe served; the rest kept own order
      expect(served[0]).toEqual([{ index: 0, score: 0.9 }]);
      expect(rag.rungLatched(SPEC)).toBe(false);           // healed by the probe
    } finally { spy.mockRestore(); }
  });
});
