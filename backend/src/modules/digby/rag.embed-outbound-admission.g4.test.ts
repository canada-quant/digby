/**
 * G4 capacity lever (2026-12-31) — process-wide outbound EMBED admission.
 *
 * `embed-outbound-admission.test.ts` pins the semaphore module itself; THIS
 * file is the rag.embedTexts INTEGRATION pin for the acquire/release wiring in
 * BOTH embed lanes (custom + dashscope): deleting the
 * acquireEmbedOutboundSlot / releaseEmbedOutboundSlot calls would fail these
 * cases.
 *
 * It also pins the review fix (independent review of head bd750534,
 * 2026-12-31T06:18:46Z): the HTTP timeout is recomputed AFTER the local
 * admission wait. Before the fix each lane computed `attemptBudget` BEFORE
 * `await acquireEmbedOutboundSlot(deadline)` and sent with that stale value, so
 * a call could queue for seconds, get a slot, and then issue a request whose
 * timeout was still the full pre-wait budget — overrunning the caller's
 * deadline by the whole wait while occupying one of only 2 gate slots.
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
import { getModelRoleOverrides } from './model-endpoints/model-roles.service';
import { resolveRegistryModel } from './model-endpoints/model-endpoints.service';
import {
  __resetEmbedOutboundAdmissionForTests,
  __embedOutboundInFlightForTests,
} from './embed-outbound-admission';

const mockedAxios = axios as unknown as { post: jest.Mock };
const mockedMetric = recordLoopMetric as unknown as jest.Mock;
const mockedOverrides = getModelRoleOverrides as unknown as jest.Mock;
const mockedResolve = resolveRegistryModel as unknown as jest.Mock;

/* eslint-disable @typescript-eslint/no-explicit-any */
let rag: any;

const CUSTOM_TARGET = {
  baseUrl: 'https://llm.example.test/v1',
  model: 'Qwen3-Embedding-8B',
  apiKey: 'gateway-key',
  matryoshka: false,
};
const OK = (input: string[]) => ({
  data: { data: input.map((_, index) => ({ index, embedding: new Array(1536).fill(0.01) })) },
  headers: {},
});
const inputOf = (body: any): string[] => (Array.isArray(body?.input) ? body.input : [String(body?.input ?? '')]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const embedAttemptRows = () => mockedMetric.mock.calls
  .map((c) => c[0])
  .filter((row: any) => row?.kind === 'rag_embed_call' && row?.meta?.unit === 'attempt');

beforeAll(() => {
  process.env.DASHSCOPE_API_KEY = 'test-key';
  rag = require('./rag.service');
});
afterAll(() => { delete process.env.DASHSCOPE_API_KEY; });

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.post.mockReset();
  mockedOverrides.mockImplementation(async () => ({ embeddings: 'llm-exampleorg:Qwen3-Embedding-8B' }));
  mockedResolve.mockImplementation(async () => ({ ...CUSTOM_TARGET }));
  rag.__resetRungHealthForTests();
  rag.__setRagEmbedMetricSampleEveryForTest(1);
  __resetEmbedOutboundAdmissionForTests();
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
});
afterEach(() => {
  delete process.env.RAG_EMBED_OUTBOUND_CONCURRENCY;
  __resetEmbedOutboundAdmissionForTests();
});

describe('outbound embed admission — burst cap (custom lane)', () => {
  it('FAIL-FIRST: a 5-call burst posts at most 2 concurrent outbound embed requests (default cap) and all 5 resolve', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockedAxios.post.mockImplementation((_url: any, body: any) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setTimeout(() => { inFlight -= 1; resolve(OK(inputOf(body))); }, 40);
      });
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => rag.embedTexts([`row ${i}`], 'dashscope', { timeoutMs: 20_000 })),
    );
    expect(results.every((r: any) => Array.isArray(r) && r.length === 1 && r[0].length === 1536)).toBe(true);
    expect(mockedAxios.post).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBe(2);
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('kill switch: RAG_EMBED_OUTBOUND_CONCURRENCY=4 admits 4 concurrent posts for the same burst', async () => {
    process.env.RAG_EMBED_OUTBOUND_CONCURRENCY = '4';
    let inFlight = 0;
    let maxInFlight = 0;
    mockedAxios.post.mockImplementation((_url: any, body: any) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        setTimeout(() => { inFlight -= 1; resolve(OK(inputOf(body))); }, 40);
      });
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => rag.embedTexts([`row ${i}`], 'dashscope', { timeoutMs: 20_000 })),
    );
    expect(results.every((r: any) => Array.isArray(r) && r.length === 1)).toBe(true);
    expect(maxInFlight).toBe(4);
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('releases the slot after a provider error (no slot leak)', async () => {
    mockedAxios.post.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 500'), { response: { status: 500, headers: {} } }),
    );
    await expect(rag.embedTexts(['boom'], 'dashscope', { timeoutMs: 5_000 })).rejects.toThrow();
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });
});

describe('outbound embed admission — HTTP timeout recomputed AFTER the local wait (review MAJOR, 2026-12-31)', () => {
  it('custom lane: a slot released ~250 ms late sends with the REMAINING budget, never the pre-wait value', async () => {
    const holders: Array<() => void> = [];
    const seenTimeouts: number[] = [];
    let calls = 0;
    mockedAxios.post.mockImplementation((_url: any, body: any, cfg: any) => {
      calls += 1;
      if (calls <= 2) {
        return new Promise((resolve) => { holders.push(() => resolve(OK(inputOf(body)))); });
      }
      seenTimeouts.push(Number(cfg?.timeout));
      return Promise.resolve(OK(inputOf(body)));
    });
    const h1 = rag.embedTexts(['hold-1'], 'dashscope', { timeoutMs: 20_000 });
    const h2 = rag.embedTexts(['hold-2'], 'dashscope', { timeoutMs: 20_000 });
    await sleep(15);
    expect(__embedOutboundInFlightForTests()).toBe(2);
    expect(calls).toBe(2);

    const BUDGET = 6_000;
    const third = rag.embedTexts(['waits'], 'dashscope', { timeoutMs: BUDGET });
    await sleep(250); // the third call queues on the local admission wait
    expect(calls).toBe(2); // no third request while both slots are held

    holders.forEach((release) => release()); // the slot arrives ~250 ms into the third call's budget
    await Promise.all([h1, h2, third]);

    expect(seenTimeouts).toHaveLength(1);
    expect(seenTimeouts[0]).toBeGreaterThan(0);
    expect(seenTimeouts[0]).toBeLessThanOrEqual(BUDGET - 200); // the REMAINING budget (≤ ~5,800 ms)
    expect(seenTimeouts[0]).toBeLessThan(BUDGET); // never the stale pre-wait 6,000 ms
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('dashscope lane: same recompute — a late slot release sends with the remaining budget', async () => {
    mockedOverrides.mockImplementation(async () => ({})); // no embeddings seat → built-in DashScope lane
    const holders: Array<() => void> = [];
    const seenTimeouts: number[] = [];
    let calls = 0;
    mockedAxios.post.mockImplementation((_url: any, body: any, cfg: any) => {
      calls += 1;
      if (calls <= 2) {
        return new Promise((resolve) => { holders.push(() => resolve(OK(inputOf(body)))); });
      }
      seenTimeouts.push(Number(cfg?.timeout));
      return Promise.resolve(OK(inputOf(body)));
    });
    const h1 = rag.embedTexts(['hold-1'], 'dashscope', { timeoutMs: 20_000 });
    const h2 = rag.embedTexts(['hold-2'], 'dashscope', { timeoutMs: 20_000 });
    await sleep(15);
    expect(__embedOutboundInFlightForTests()).toBe(2);
    expect(calls).toBe(2);

    const BUDGET = 6_000;
    const third = rag.embedTexts(['waits'], 'dashscope', { timeoutMs: BUDGET });
    await sleep(250);
    expect(calls).toBe(2);

    holders.forEach((release) => release());
    await Promise.all([h1, h2, third]);

    expect(seenTimeouts).toHaveLength(1);
    expect(seenTimeouts[0]).toBeGreaterThan(0);
    expect(seenTimeouts[0]).toBeLessThanOrEqual(BUDGET - 200);
    expect(seenTimeouts[0]).toBeLessThan(BUDGET);
    expect(__embedOutboundInFlightForTests()).toBe(0);
  });

  it('a wait that leaves < RAG_MIN_ATTEMPT_MS never sends: the slot is released and the call aborts as a caller timeout', async () => {
    const holders: Array<() => void> = [];
    mockedAxios.post.mockImplementation((_url: any, body: any) => {
      if (holders.length < 2) {
        return new Promise((resolve) => { holders.push(() => resolve(OK(inputOf(body)))); });
      }
      return Promise.resolve(OK(inputOf(body)));
    });
    const h1 = rag.embedTexts(['hold-1'], 'dashscope', { timeoutMs: 20_000 });
    const h2 = rag.embedTexts(['hold-2'], 'dashscope', { timeoutMs: 20_000 });
    await sleep(15);
    expect(__embedOutboundInFlightForTests()).toBe(2);

    // 3,000 ms budget: after a ~1,900 ms wait only ~1,100 ms is left — below
    // the 1,500 ms floor, so no request may be sent.
    const third = rag.embedTexts(['waits'], 'dashscope', { timeoutMs: 3_000 });
    await sleep(1_900);
    expect(mockedAxios.post).toHaveBeenCalledTimes(2); // still queued, nothing sent
    holders.forEach((release) => release());
    await expect(third).rejects.toThrow(/timeout/i);
    await Promise.all([h1, h2]);
    expect(mockedAxios.post).toHaveBeenCalledTimes(2); // the third call never posted
    expect(__embedOutboundInFlightForTests()).toBe(0); // and the slot it took was released

    await sleep(5);
    const aborted = embedAttemptRows().find((r: any) => r.meta.abort === 'caller_timeout');
    expect(aborted).toBeTruthy();
    expect(aborted.meta.errorKind).toBe('timeout');
    expect(aborted.value).toBeGreaterThan(1_500); // the REAL wait, never 0
  }, 10_000);
});

describe('outbound embed admission — admission-expired attribution (review minor, 2026-12-31)', () => {
  it('records the real wait (never 0 ms) and a message carrying the literal word "timeout"', async () => {
    const holders: Array<() => void> = [];
    mockedAxios.post.mockImplementation((_url: any, body: any) => new Promise((resolve) => {
      holders.push(() => resolve(OK(inputOf(body))));
    }));
    const h1 = rag.embedTexts(['hold-1'], 'dashscope', { timeoutMs: 20_000 });
    const h2 = rag.embedTexts(['hold-2'], 'dashscope', { timeoutMs: 20_000 });
    await sleep(15);
    expect(__embedOutboundInFlightForTests()).toBe(2);

    let msg = '';
    try {
      await rag.embedTexts(['never sent'], 'dashscope', { timeoutMs: 1_200 });
    } catch (e: any) { msg = String(e?.message ?? ''); }

    expect(msg).toMatch(/timeout/i);
    expect(msg).toMatch(/admission timeout after \d+ms/);
    expect(mockedAxios.post).toHaveBeenCalledTimes(2); // nothing was sent for the expired call

    holders.forEach((release) => release());
    await Promise.all([h1, h2]);
    expect(__embedOutboundInFlightForTests()).toBe(0);

    await sleep(5);
    const aborted = embedAttemptRows().find((r: any) => r.meta.abort === 'caller_timeout');
    expect(aborted).toBeTruthy();
    expect(aborted.meta.errorKind).toBe('timeout');
    expect(aborted.value).toBeGreaterThan(600); // the real ~1,200 ms wait — NOT the old 0
  }, 10_000);
});
