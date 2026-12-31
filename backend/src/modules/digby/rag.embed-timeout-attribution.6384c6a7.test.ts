/**
 * REPLAY PIN — log-signal ticket 6384c6a7 (reopened 2026-12-30T23:18:47Z).
 *
 * The reopened metric counted two `unified-memory: embed failed, … row(s)
 * stored keyword-only — timeout (embed attempt timeout after 12000ms (batch X/Y,
 * 2 attempt(s)))` warn rows (03:28:32Z 10/10 batch 8/9; 23:18:02Z 6/6 batch
 * 5/5) — both the TAIL batch of a multi-batch store call during a saturated
 * sovereign embed gate (429s at 23:15:21/23:15:35Z and 23:29:01Z).
 *
 * TWO defect legs fixed in rag.service.ts (this pin):
 *  1. FABRICATED TIMEOUT TEXT — the throw hard-coded `${attemptTimeoutMs}ms`
 *     and `${retriesMax + 1} attempt(s)`, so a single attempt aborted by the
 *     caller's own remaining budget still read "timeout after 12000ms (…
 *     2 attempt(s))". Prod witness in the same minute: rag_embed_call attempt
 *     ms=2421 abort=caller_timeout (bucket=query) at 23:31:03.114Z and the
 *     unified-memory warn row 1 ms later claiming 12000ms / 2 attempts. The
 *     throw now reports the attempts that REALLY ran and the budget the LAST
 *     one really got; an attempt cut ≥ EMBED_ATTEMPT_BUDGET_SLACK_MS below the
 *     ceiling is the CALL's budget expiring mid-batch and takes the existing
 *     call-budget wording ("…exceeded its …ms budget…"), never the attempt-
 *     timeout wording the log-signal class matches on.
 *  2. 0.5 s CEILING MARGIN — the gate queues up to WAIT_SLOT_S 4.0 s for a
 *     slot and then allows UPSTREAM_TIMEOUT_S 7.5 s upstream = 11.5 s worst
 *     legitimate answer, so EMBED_ATTEMPT_TIMEOUT_MS 12.0 s aborted a
 *     legitimately slow gate answer (its own 503, or a slow 200) at 12.0 s as
 *     caller_timeout. The ceiling is 14.0 s (2.5 s margin) and still fits a
 *     full-ceiling retry inside the 30 s call-budget floor (2 × 14 = 28 s).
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
jest.mock('../../utils/telemetry/telemetry', () => ({ __esModule: true, tapLoopMetric: jest.fn() }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));

import axios from 'axios';
import { getModelRoleOverrides } from './model-endpoints/model-roles.service';
import { resolveRegistryModel } from './model-endpoints/model-endpoints.service';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedOverrides = getModelRoleOverrides as unknown as jest.Mock;
const mockedResolve = resolveRegistryModel as unknown as jest.Mock;

const GATE_TARGET = {
  baseUrl: 'https://llm.example.test/v1',
  model: 'Qwen3-Embedding-8B',
  apiKey: 'gateway-key',
  matryoshka: false,
};

let rag: any;
beforeAll(() => {
  rag = require('./rag.service');
});
afterAll(() => {
  jest.restoreAllMocks();
});

const timeoutErr = () => Object.assign(new Error('timeout of 14000ms exceeded'), { code: 'ECONNABORTED' });

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
  mockedResolve.mockImplementation(async () => ({ ...GATE_TARGET }));
});

describe('6384c6a7 — the embed timeout throw reports what ACTUALLY happened', () => {
  it('a deadline-truncated attempt is a CALL-BUDGET overrun with the real ms, never "attempt timeout after <ceiling>ms"', async () => {
    // Budget 5 000 ms < the 14 000 ms ceiling: every attempt this call can make
    // is cut short by the call's own deadline — the multi-batch tail case.
    mockedAxios.post.mockImplementation(async () => { throw timeoutErr(); });

    let msg = '';
    try {
      await rag.embedTexts(['ticket-6384c6a7-truncated'], 'dashscope', { timeoutMs: 5_000 });
    } catch (e: any) {
      msg = String(e?.message ?? '');
    }
    expect(msg).toMatch(/^embed call budget timeout after 5000ms \(batch 1\/1, attempt \d+ cut at \d+ms\)$/);
    expect(msg).not.toMatch(/embed attempt timeout after/);
    expect(msg).toMatch(/timeout/i); // the caller contract (cycle4 test: rejects.toThrow(/timeout/i))
  });

  it('a full-ceiling timeout keeps the timeout wording and counts the attempts that really ran (never retriesMax+1 blindly)', async () => {
    // 1-batch default budget = 30 s; simulate a full-ceiling 14 s timeout
    // burning 14 s of the clock per attempt (Date.now is the loop's clock).
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockedAxios.post.mockImplementation(async () => { now += rag.EMBED_ATTEMPT_TIMEOUT_MS; throw timeoutErr(); });

    let msg = '';
    try {
      await rag.embedTexts(['ticket-6384c6a7-full-ceiling']);
    } catch (e: any) {
      msg = String(e?.message ?? '');
    }
    // Attempt 1 at 14 s → 16 s left → attempt 2 at 14 s → 2 s left → loop ends.
    expect(msg).toBe(`embed attempt timeout after ${rag.EMBED_ATTEMPT_TIMEOUT_MS}ms (batch 1/1, 2 attempt(s))`);
    expect(rag.embedAttemptRetries() + 1).toBe(2);
  });

  it('ONE full-ceiling attempt that exhausts the call budget reports 1 attempt, not 2', async () => {
    let now = 2_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockedAxios.post.mockImplementation(async () => { now += rag.EMBED_ATTEMPT_TIMEOUT_MS; throw timeoutErr(); });

    let msg = '';
    try {
      // Budget == one ceiling: after attempt 1 the deadline is gone, so the
      // retry never runs — the old text still claimed "2 attempt(s)".
      await rag.embedTexts(['ticket-6384c6a7-one-attempt'], 'dashscope', { timeoutMs: rag.EMBED_ATTEMPT_TIMEOUT_MS });
    } catch (e: any) {
      msg = String(e?.message ?? '');
    }
    expect(msg).toBe(`embed attempt timeout after ${rag.EMBED_ATTEMPT_TIMEOUT_MS}ms (batch 1/1, 1 attempt(s))`);
  });

  it('a FULL-CEILING stall followed by a deadline-cut retry is still the provider timeout (no masquerade as a budget cut)', async () => {
    let now = 2_500_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockedAxios.post.mockImplementation(async () => { now += rag.EMBED_ATTEMPT_TIMEOUT_MS; throw timeoutErr(); });

    let msg = '';
    try {
      // Budget 20 s: attempt 1 gets the full 14 s ceiling and stalls; the
      // retry only has 6 s left (cut by the deadline). The FAILURE is the
      // provider stalling past the ceiling — attempt 1 DID reach it.
      await rag.embedTexts(['ticket-6384c6a7-mixed'], 'dashscope', { timeoutMs: 20_000 });
    } catch (e: any) {
      msg = String(e?.message ?? '');
    }
    expect(msg).toBe(`embed attempt timeout after ${rag.EMBED_ATTEMPT_TIMEOUT_MS}ms (batch 1/1, 2 attempt(s))`);
  });

  it('a tail attempt cut by the multi-batch deadline reports the BATCH and the cut ms (617-word case)', async () => {
    let now = 3_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // 2 rows of 4 000 chars → splitEmbedBatches gives ONE row per outbound
    // batch (2 × 4 000 > 6 500) → batch 2/2 is the tail.
    mockedAxios.post.mockImplementation(async (_u: string, body: any) => {
      const inp: string[] = body?.input ?? [];
      if (now > 3_000_000) { now += 10_000; throw timeoutErr(); } // tail batch: 14 s ceiling, 10 s left
      now += 20_000; // first batch burned 20 s of the 30 s default budget
      return { data: { data: inp.map((_: any, i: number) => ({ index: i, embedding: new Array(1536).fill(0.01) })) } };
    });

    let msg = '';
    try {
      await rag.embedTexts(['x'.repeat(4_000), 'y'.repeat(4_000)]);
    } catch (e: any) {
      msg = String(e?.message ?? '');
    }
    expect(msg).toMatch(/^embed call budget timeout after 30000ms \(batch 2\/2, attempt 1 cut at 10000ms\)$/);
  });
});

describe('6384c6a7 — the per-attempt ceiling stays coherent with the sovereign gate', () => {
  it('covers the gate\'s WAIT_SLOT_S + UPSTREAM_TIMEOUT_S worst legitimate answer with a real margin', () => {
    // Gate budget mirrored from the embed gate's documented constants
    // (WAIT_SLOT_S 4.0 s slot wait, UPSTREAM_TIMEOUT_S 7.5 s upstream call).
    const waitS = 4.0;
    const upstreamS = 7.5;
    const gateWorstMs = (waitS + upstreamS) * 1000;
    // 11.5 s documented worst case + at least a 2 s margin (12.0 s left 0.5 s).
    expect(rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(gateWorstMs + 2_000);
    // …and it is still a per-ATTEMPT cap: the 30 s call-budget floor fits a
    // full-ceiling attempt PLUS its one bounded retry.
    expect(2 * rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeLessThanOrEqual(rag.defaultEmbedCallBudgetMs(1));
    expect(rag.EMBED_ATTEMPT_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
  });

  it('the caller-budget cut threshold is materially below the ceiling (a few ms short is the ceiling)', () => {
    expect(rag.EMBED_ATTEMPT_BUDGET_SLACK_MS).toBeGreaterThanOrEqual(1_000);
    expect(rag.EMBED_ATTEMPT_BUDGET_SLACK_MS).toBeLessThan(rag.EMBED_ATTEMPT_TIMEOUT_MS);
  });
});
