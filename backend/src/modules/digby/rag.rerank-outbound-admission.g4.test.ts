/**
 * G4 capacity lever (2026-12-31) — process-wide outbound RERANK admission.
 *
 * MEASURED (get_fleet_telemetry view=metrics, 02:17–02:24Z):
 *   - rag_rerank_call 24 h: 3,730 rows / 2,499 ok (67.0%); provider_error 525
 *     rows at p50 4,037 ms and embed attempt provider_error 623 rows at p50
 *     4,025 ms / p95 4,035 ms = the sovereign gate's WAIT_SLOT_S 4.0 s
 *     slot-wait expiry — the gate had no eligible slot for 4 s; zero node-5xx
 *     rows.
 *   - Gate slots: one rerank-only node 1 slot (serialized) + a shared node
 *     2 slots with embed_reserved=1 (rerank cap 1 / embed cap 2) -> total
 *     rerank concurrency = 2.
 *   - The 02:06–02:22Z sample shows clusters of 4–6 concurrent rerank calls in
 *     1–2 s from ONE process then 30–60 s quiet: bursts, not average volume,
 *     expire the 4 s slot wait.
 *
 * THE SHAPE THIS FILE PINS (fail-first against the pre-lever code, where a
 * 5-call burst posted 5 concurrent requests and anything held in the gate's
 * 4 s queue 429ed):
 *   1. a 5-call burst posts at most 2 concurrent outbound rerank requests
 *      (default = gate rerank slots) and all 5 resolve;
 *   2. the kill switch RAG_RERANK_OUTBOUND_CONCURRENCY raises the cap;
 *   3. a local admission wait that would leave < RAG_MIN_ATTEMPT_MS for the
 *      request never posts: 0 ms `caller_budget_skip` row, caller keeps its
 *      own order (null), rung NOT struck;
 *   4. a 429 Retry-After wait does NOT hold an admission slot (the slot is
 *      released before the retry sleep, then re-acquired for the retry).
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
import { recordLoopMetric } from './platform/loop-metrics.service';
import {
  __resetRerankOutboundAdmissionForTests,
  __rerankOutboundInFlightForTests,
} from './rerank-outbound-admission';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedMetric = recordLoopMetric as unknown as jest.Mock;

/* eslint-disable @typescript-eslint/no-explicit-any */
let rag: any;

const OK = () => ({ data: { results: [{ index: 0, relevance_score: 0.9 }] }, headers: {} });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flushMetrics = async () => { await sleep(5); };

beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key';
  rag = require('./rag.service');
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  rag.__resetRungHealthForTests();
  rag.__resetRerankBackpressureForTests();
  rag.__setRerankBackpressureTestHooks(null);
  __resetRerankOutboundAdmissionForTests();
  delete process.env.RAG_RERANK_OUTBOUND_CONCURRENCY;
});
afterEach(() => {
  delete process.env.RAG_RERANK_OUTBOUND_CONCURRENCY;
  rag.__setRerankBackpressureTestHooks(null);
  __resetRerankOutboundAdmissionForTests();
});

describe('outbound rerank admission — burst cap', () => {
  it('FAIL-FIRST: a 5-call burst posts at most 2 concurrent outbound rerank requests (default cap) and all 5 resolve', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockedAxios.post.mockImplementation(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setTimeout(() => { inFlight -= 1; resolve(OK()); }, 40);
      });
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => rag.rerankTexts('what changed?', ['doc a', 'doc b', 'doc c'], 3)),
    );
    expect(results.every((r: any) => Array.isArray(r) && r.length === 1)).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBe(2);
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });

  it('kill switch: RAG_RERANK_OUTBOUND_CONCURRENCY=4 admits 4 concurrent posts for the same burst', async () => {
    process.env.RAG_RERANK_OUTBOUND_CONCURRENCY = '4';
    let inFlight = 0;
    let maxInFlight = 0;
    mockedAxios.post.mockImplementation(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setTimeout(() => { inFlight -= 1; resolve(OK()); }, 40);
      });
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => rag.rerankTexts('q', ['a', 'b'], 2)),
    );
    expect(results.every((r: any) => r !== null)).toBe(true);
    expect(maxInFlight).toBe(4);
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });
});

describe('outbound rerank admission — budget-bounded skip', () => {
  it('FAIL-FIRST: a local wait that would leave < 1,500 ms never posts — 0 ms caller_budget_skip row, null result, rung stays healthy', async () => {
    // Hold both slots longer than the third caller's admission wait can afford.
    const holders: Array<() => void> = [];
    mockedAxios.post.mockImplementation(() => new Promise((resolve) => {
      holders.push(() => resolve(OK()));
    }));
    const h1 = rag.rerankTexts('q-house', ['a', 'b'], 2); // 15 s budget → occupies slot 1
    const h2 = rag.rerankTexts('q-house', ['a', 'b'], 2); // 15 s budget → occupies slot 2
    await sleep(10);
    expect(__rerankOutboundInFlightForTests()).toBe(2);

    // 2,600 ms budget (>= the 2,500 ms pre-flight skip): the admission wait is
    // 2,600 − 1,500 = 1,100 ms; the slots stay held → the call must NOT post.
    const skipped = await rag.rerankTexts('q-skip', ['x', 'y'], 2, { timeoutMs: 2_600 });
    expect(skipped).toBeNull();
    expect(mockedAxios.post).toHaveBeenCalledTimes(2); // the two holders only — no gate ticket for the skip

    await flushMetrics();
    const skipRow = mockedMetric.mock.calls
      .map((c) => c[0])
      .find((row: any) => row?.kind === 'rag_rerank_call' && row?.meta?.errorKind === 'caller_budget_skip');
    expect(skipRow).toBeTruthy();
    expect(skipRow.value).toBe(0);
    expect(skipRow.meta.ok).toBe(false);

    // The rung was NOT struck: release the holders and the next normal call succeeds.
    holders.forEach((release) => release());
    expect(await h1).not.toBeNull();
    expect(await h2).not.toBeNull();
    mockedAxios.post.mockResolvedValue(OK());
    expect(await rag.rerankTexts('q-after', ['a'], 1)).not.toBeNull();
  });
});

describe('outbound rerank admission — 429 Retry-After wait releases the slot', () => {
  it('the admission slot is released BEFORE the retry sleep and re-acquired for the retry', async () => {
    let posts = 0;
    let inFlightDuringSleep: number | null = null;
    rag.__setRerankBackpressureTestHooks({
      random: () => 0,
      sleep: async () => {
        inFlightDuringSleep = __rerankOutboundInFlightForTests();
        await sleep(5);
      },
    });
    mockedAxios.post.mockImplementation(async () => {
      posts += 1;
      if (posts === 1) {
        throw Object.assign(new Error('Request failed with status code 429'), {
          response: { status: 429, headers: { 'retry-after': '0.05' } },
        });
      }
      return OK();
    });
    const res = await rag.rerankTexts('q', ['a', 'b'], 2);
    expect(res).not.toBeNull();
    expect(posts).toBe(2);
    expect(inFlightDuringSleep).toBe(0);
    expect(__rerankOutboundInFlightForTests()).toBe(0);
  });
});
