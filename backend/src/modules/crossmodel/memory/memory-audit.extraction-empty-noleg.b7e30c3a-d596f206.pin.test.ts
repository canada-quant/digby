/**
 * REPLAY PIN — log-signal tickets b7e30c3a (project) + d596f206
 * (coding_project_fold), filed 2026-11-14T00:53Z. One root cause, two variants.
 *
 * The rows the sweep counted (38 + 39 in 24 h, 15 distinct hours each):
 *
 *   memory-audit: extraction empty (project) for <uuid> after 45003 ms
 *   memory-audit: extraction empty (coding_project_fold) for <uuid> after 1 ms
 *
 * Root cause, established from the code + the live rows rather than assumed:
 * `utilityChat` returns `''` when NO leg served the call (every leg failed, or
 * the only leg is latched off), and it announces that on its OWN dedicated
 * rows — `utilityChat: utility role override unreachable (timeout of 60000ms
 * exceeded); skipping the override for 60 min (streak 4) — this instance is
 * KEYLESS …`. The extractor then classified the empty string as outcome
 * `empty` and emitted a SECOND warn for the same event, once per call.
 *
 * The two elapsed signatures are the proof that this is upstream, not memory:
 *   ~45 000 ms — the caller's ENTIRE budget (memory.graph.ts passes
 *                 `timeoutMs: 45000`) burned on the single keyless leg;
 *   ~1 ms      — the override was already LATCHED (utility-llm.ts
 *                 `if (utilityOverrideLatched()) throw …`), so the call
 *                 fast-failed having attempted nothing at all.
 * A healthy extraction that merely returns blank JSON cannot produce either.
 *
 * THE FIX: `onMeta` fires only on a leg's SUCCESS return, so a captured `leg`
 * is set iff some leg answered. An `empty` outcome with no leg is an upstream
 * outage restated — logged at INFO (loop_metrics row unchanged, so recall is
 * preserved) instead of warn. A blank answer from a HEALTHY leg still warns:
 * that is the case an operator actually wants.
 *
 * This suite pins the CONTRACT at the recorder (real function, mocked sink) and
 * the WIRING at all three emitting sites, because the earlier lesson in this
 * family (3556c8a4) was that a pin on the semantics alone never stopped the
 * sweep — the emit site has to be pinned too.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../../digby/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
  LOOP_METRIC_KINDS: { MEMORY_EXTRACTION: 'memory_extraction', USER_MEMORY_MUTATION: 'user_memory_mutation' },
}));

import fs from 'fs';
import path from 'path';

import { recordExtractionOutcome, noExtractionLegServed } from './memory-audit';
import logger from '../../../utils/logger';

const info = (logger as any).info as jest.Mock;
const warn = (logger as any).warn as jest.Mock;
const lastMeta = () => mockRecordLoopMetric.mock.calls[mockRecordLoopMetric.mock.calls.length - 1][0].meta;

beforeEach(() => {
  mockRecordLoopMetric.mockClear();
  info.mockClear();
  warn.mockClear();
});

// ── The two ticketed variants, at the recorder ──────────────────────────────
describe('b7e30c3a — extraction empty (project) with no leg served is INFO, not WARN', () => {
  it('the 45003 ms shape: a whole-budget timeout with no answering leg does not warn', () => {
    // memory.graph.ts passes timeoutMs:45000 on a keyless box → utilityChat
    // burns the lot and returns '' having fired no onMeta.
    recordExtractionOutcome({ userId: 'u1', source: 'project', outcome: 'empty', ms: 45003, budgetTokens: 7200, noLegServed: true });
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toBe('memory-audit: extraction empty (project) for u1 after 45003 ms');
    // The metric row still lands — recall is preserved, only the duplicate warn goes.
    expect(mockRecordLoopMetric).toHaveBeenCalledTimes(1);
    expect(lastMeta().outcome).toBe('empty');
    expect(lastMeta().noLegServed).toBe(true);
  });

  it('a HEALTHY leg returning blank still WARNS — the fix must not blunt the real signal', () => {
    // The override answered (onMeta fired) but the answer was whitespace: the
    // extractor genuinely saw an empty model answer, which is the operator's case.
    recordExtractionOutcome({ userId: 'u1', source: 'project', outcome: 'empty', ms: 6802, leg: 'override', noLegServed: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('[override]');
    expect(lastMeta().noLegServed).toBeUndefined(); // absent, not false
  });

  it('parse_error and llm_error keep warning even with no leg (only `empty` is the duplicate)', () => {
    recordExtractionOutcome({ userId: 'u1', source: 'project', outcome: 'parse_error', ms: 5, noLegServed: true, detail: '{"summary"' });
    recordExtractionOutcome({ userId: 'u1', source: 'project', outcome: 'llm_error', ms: 5, noLegServed: true });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalled();
  });
});

describe('d596f206 — extraction empty (coding_project_fold) with no leg served is INFO, not WARN', () => {
  it('the 1 ms shape: a latched override fast-fail does not warn', () => {
    // utilityOverrideLatched() → the call throws before any request, so the
    // caller measures ~1 ms and gets ''. No onMeta, nothing attempted.
    recordExtractionOutcome({ userId: 'p1', source: 'coding_project_fold', outcome: 'empty', ms: 1, budgetTokens: 4000, detail: '', noLegServed: true });
    expect(warn).not.toHaveBeenCalled();
    expect(info.mock.calls[0][0]).toBe('memory-audit: extraction empty (coding_project_fold) for p1 after 1 ms');
    expect(lastMeta().noLegServed).toBe(true);
  });

  it('the 0 ms variant of the same latched fast-fail is the same class', () => {
    recordExtractionOutcome({ userId: 'p1', source: 'coding_project_fold', outcome: 'empty', ms: 0, noLegServed: true });
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
  });
});

// ── The predicate that decides it ───────────────────────────────────────────
describe('noExtractionLegServed — onMeta fires ONLY on a leg success return', () => {
  it('no captured leg means nothing served the call', () => {
    expect(noExtractionLegServed({})).toBe(true);
    expect(noExtractionLegServed({ finishReason: 'stop' })).toBe(true); // finishReason without leg
    expect(noExtractionLegServed(null)).toBe(true);
    expect(noExtractionLegServed(undefined)).toBe(true);
  });

  it('any captured leg means the utility layer DID serve it', () => {
    for (const leg of ['override', 'deepseek', 'dashscope']) {
      expect(noExtractionLegServed({ leg })).toBe(false);
    }
  });
});

// ── The wiring, at every emitting site that produced the ticketed rows ───────
describe('b7e30c3a + d596f206 — every emitting site passes the flag', () => {
  const read = (rel: string): string => fs.readFileSync(path.join(__dirname, rel), 'utf8').replace(/\r\n/g, '\n');

  it('memory.graph.ts project extractor (b7e30c3a) threads noLegServed', () => {
    const src = read('../langgraph/memory.graph.ts');
    expect(src).toContain("source: 'project'");
    expect(src).toContain("projectOutcome === 'empty' && noExtractionLegServed(projectMeta) ? { noLegServed: true } : {}");
    // The 45 s budget that produced the 45003 ms rows is still the caller's.
    expect(src).toContain('timeoutMs: 45000');
  });

  it('coding-memory.service.ts whole-object fold (d596f206) threads noLegServed', () => {
    const src = read('../../digby/coding/coding-memory.service.ts');
    expect(src).toContain("foldOutcome === 'empty' && noExtractionLegServed(foldMeta) ? { noLegServed: true } : {}");
  });

  it('coding-memory.service.ts ops fold (d596f206) threads noLegServed — the DEFAULT path', () => {
    // memoryStateOpsEnabled() defaults ON, so this is the leg actually serving.
    const src = read('../../digby/coding/coding-memory.service.ts');
    expect(src).toContain("o === 'empty' && noExtractionLegServed(foldMeta) ? { noLegServed: true } : {}");
  });

  it('the recorder is the ONE place the level is decided (no site logs its own duplicate)', () => {
    const src = read('./memory-audit.ts');
    expect(src).toContain("if (ev.outcome === 'empty' && ev.noLegServed) logger.info(line);");
    expect(src).toContain('else logger.warn(line);');
  });
});
