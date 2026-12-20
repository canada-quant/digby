/**
 * OBS-1g sampling pins (goal bce3c529, todo a0923332, 2026-12-01) — the
 * memory_scope_evicted per-key coalescing with VALUE ACCUMULATION
 * (memory/memory-scope-evicted-metric.ts), mirroring the OBS-1(f)
 * agent_events_retention / rag_embed_call / async_tool_calls_observe seams.
 *
 * Measured 12-01 (baseline probe-bce3c529-baseline.js, box A, run_command
 * receipt 718af6f4): 916 rows/24h, value-sum 21,680 rows deleted (avg
 * 23.6/emit) — one row per enforceScopeCap sweep with deleted>0, and a capped
 * SESSION scope sweeps TWICE per memStore (source_cap + hard_ceiling), so a
 * long-running capped session emitted PER WRITE (chat 359251eb: 22 rows/3h,
 * bursts every 60-90 s). The recipe: 1-in-N per
 * (scopeType:scopeId:source:reason) key, first row per key ALWAYS lands,
 * suppressed deleted-counts ACCUMULATE into the next emitted row's value
 * (readers SUM value — scripts/ec2-ops/playbook.sh :2691-2694,
 * audit-live-state.js :783/:1145), mass evictions (>=
 * MEMORY_SCOPE_EVICTED_MASS_ROWS) land untouched and unstamped, suppressed
 * events tap OTLP with the suppressed count, emitted rows carry
 * `sampledEvery` (the OBS-2 aware-detector skip stamp).
 */
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: { MEMORY_SCOPE_EVICTED: 'memory_scope_evicted' },
}));
const mockTapLoopMetric: jest.Mock = jest.fn();
jest.mock('../../../utils/telemetry/telemetry', () => ({
  __esModule: true,
  tapLoopMetric: (...a: any[]) => mockTapLoopMetric(...a),
}));

import {
  recordMemoryScopeEvictedMetric,
  __setMemoryScopeEvictedSampleEveryForTest,
  MEMORY_SCOPE_EVICTED_SAMPLE_EVERY,
  MEMORY_SCOPE_EVICTED_MASS_ROWS,
} from './memory-scope-evicted-metric';

/** The writers ride dynamic imports — flush the resolution chain before
 *  asserting (same shape as obs1-metric-sampling.test.ts). */
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

const evict = (deleted: number, over: Partial<Parameters<typeof recordMemoryScopeEvictedMetric>[0]> = {}) =>
  recordMemoryScopeEvictedMetric({
    sessionId: 'sess-1',
    scopeType: 'session',
    scopeId: 'sess-1',
    source: 'orchestrator',
    reason: 'source_cap',
    cap: 800,
    deleted,
    ...over,
  });

beforeEach(() => {
  jest.clearAllMocks();
  __setMemoryScopeEvictedSampleEveryForTest(MEMORY_SCOPE_EVICTED_SAMPLE_EVERY);
});

describe('OBS-1g memory_scope_evicted coalescing (goal bce3c529, 2026-12-01)', () => {
  it('the FIRST row per key always lands (a newly-capped scope is immediately visible), stamped sampledEvery, reason always stamped', async () => {
    evict(3);
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(1);
    expect(mockRecordLoopMetric.mock.calls[0][0]).toMatchObject({
      kind: 'memory_scope_evicted', value: 3, unit: 'rows', sessionId: 'sess-1',
    });
    expect(mockRecordLoopMetric.mock.calls[0][0].meta).toMatchObject({
      scopeType: 'session', scopeId: 'sess-1', source: 'orchestrator', cap: 800, reason: 'source_cap', sampledEvery: 10,
    });
    expect(mockTapLoopMetric).not.toHaveBeenCalled();
  });

  it('1-in-10: rows 2-10 are suppressed but tap OTLP with the suppressed deleted count; the 11th lands with the ACCUMULATED value (SUM(value) readers stay exact)', async () => {
    for (let i = 0; i < 10; i++) evict(5); // rows 1..10 — only #1 lands
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(1);
    expect(mockRecordLoopMetric.mock.calls[0][0].value).toBe(5);
    expect(mockTapLoopMetric).toHaveBeenCalledTimes(9);
    // Review M1: the suppressed tap is EVENTS-ONLY — the accumulated value
    // rides the 11th row's own recordLoopMetric tap, so digby.loop_metric.value
    // is never double-counted.
    for (const c of mockTapLoopMetric.mock.calls) {
      expect(c[0]).toEqual({ kind: 'memory_scope_evicted' });
    }
    evict(5); // row 11 — the cycle row
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(2);
    expect(mockRecordLoopMetric.mock.calls[1][0].value).toBe(50); // 5 own + 45 accumulated suppressed
    expect(mockRecordLoopMetric.mock.calls[1][0].meta.sampledEvery).toBe(10);
  });

  it('an archiveFailed sweep lands immediately even mid-suppression window (review minor-3: rows deleted but NOT archived is a data-loss class, never sampled)', async () => {
    for (let i = 0; i < 5; i++) evict(4); // row 1 landed, rows 2-5 suppressed
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(1);
    evict(3, { extraMeta: { archiveFailed: true } });
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(2);
    expect(mockRecordLoopMetric.mock.calls[1][0].meta).toMatchObject({ archiveFailed: true });
    expect(mockRecordLoopMetric.mock.calls[1][0].meta.sampledEvery).toBeUndefined();
  });

  it('a MASS eviction (>= MEMORY_SCOPE_EVICTED_MASS_ROWS) lands immediately, unstamped — anomalies are never sampled; its value still carries the accumulated suppressed counts', async () => {
    for (let i = 0; i < 5; i++) evict(4); // row 1 landed, rows 2-5 suppressed (pending 16)
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(1);
    evict(MEMORY_SCOPE_EVICTED_MASS_ROWS + 17);
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(2);
    const call = mockRecordLoopMetric.mock.calls[1][0];
    expect(call.value).toBe(MEMORY_SCOPE_EVICTED_MASS_ROWS + 17 + 16); // own + accumulated
    expect(call.meta.sampledEvery).toBeUndefined(); // full-fidelity anomaly row
  });

  it('each (scope,source,reason) key coalesces INDEPENDENTLY — heavy scopes do not starve quiet ones', async () => {
    evict(2);
    evict(2, { scopeId: 'sess-2', sessionId: 'sess-2' });
    evict(2, { scopeId: 'sess-2', sessionId: 'sess-2' });
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(2); // the first row per key
    const scopeIds = mockRecordLoopMetric.mock.calls.map((c: any[]) => c[0].meta.scopeId).sort();
    expect(scopeIds).toEqual(['sess-1', 'sess-2']);
  });

  it('kill switch MEMORY_SCOPE_EVICTED_METRIC_SAMPLE_EVERY=1 restores FULL fidelity — every row lands, value = own deleted, no OTLP taps', async () => {
    __setMemoryScopeEvictedSampleEveryForTest(1);
    for (let i = 0; i < 12; i++) evict(7);
    await flush();
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(12);
    for (const c of mockRecordLoopMetric.mock.calls) {
      expect(c[0].value).toBe(7);
      expect(c[0].meta.sampledEvery).toBeUndefined();
    }
    expect(mockTapLoopMetric).not.toHaveBeenCalled();
  });

  it('the env var is honoured at call time (a box-env knob, no code change needed to rewind)', async () => {
    process.env.MEMORY_SCOPE_EVICTED_METRIC_SAMPLE_EVERY = '1';
    try {
      evict(9);
      evict(9);
      await flush();
      expect(mockRecordLoopMetric).toHaveBeenCalledTimes(2);
      expect(mockTapLoopMetric).not.toHaveBeenCalled();
    } finally {
      delete process.env.MEMORY_SCOPE_EVICTED_METRIC_SAMPLE_EVERY;
    }
  });

  it('extraMeta passes through verbatim on emitted rows (hitAware / archived / minAgeHours survive coalescing)', async () => {
    evict(6, { extraMeta: { hitAware: true, archived: true, minAgeHours: 24 } });
    await flush();
    expect(mockRecordLoopMetric.mock.calls[0][0].meta).toMatchObject({ hitAware: true, archived: true, minAgeHours: 24 });
  });
});
