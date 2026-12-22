const capturedPrompts: string[] = [];

jest.mock('../../../utils/utility-llm', () => ({
  __esModule: true,
  utilityChat: jest.fn(async (msgs: Array<{ content: string }>) => {
    const prompt = String(msgs?.[0]?.content ?? '');
    capturedPrompts.push(prompt);
    // Delegate to the deterministic lossy summarizer
    const { deterministicLossySummary } = jest.requireActual('./compaction-recall.eval');
    return deterministicLossySummary(prompt);
  }),
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { CONTEXT_COMPACTION: 'context_compaction' },
}));
jest.mock('../coding/coding-retrieval.service', () => ({
  __esModule: true,
  storeFindings: jest.fn(async () => 0),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildCompactionRecallFixture,
  evaluateCompactionPolicies,
  runMultiCycleCompactionEval,
  verifyCompactionRegionScoping,
} from './compaction-recall.eval';

let spillDir: string;

beforeEach(() => {
  capturedPrompts.length = 0;
  spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3b-eval-spill-'));
});

afterEach(() => {
  fs.rmSync(spillDir, { recursive: true, force: true });
});

describe('compaction-recall.eval — deterministic compaction benchmark harness', () => {
  it('verifies region scoping: middle sentinels reach the summarizer; head and tail sentinels never leak into <new_turns>', async () => {
    const fixture = buildCompactionRecallFixture({ middleRounds: 10, toolResultChars: 3_000, tailRounds: 3 });
    const report = await verifyCompactionRegionScoping({ fixture, capturedPrompts, mode: 'full' });

    expect(report.summarizerCalled).toBe(true);
    expect(report.middleSentinelPresent).toBe(true);
    expect(report.headSentinelLeaked).toBe(false);
    expect(report.tailSentinelLeaked).toBe(false);
    expect(report.headPreserved).toBe(true);
    expect(report.tailPreservedVerbatim).toBe(true);
    expect(report.toolPairingIntact).toBe(true);
    expect(report.passed).toBe(true);
  });

  it('evaluates summary-only vs summary+spill-recovery: spill pointers preserve 100% factual recall with high freedRatio', async () => {
    const fixture = buildCompactionRecallFixture({ middleRounds: 10, toolResultChars: 4_000, tailRounds: 3 });
    const { summaryOnly, withSpillRecovery } = await evaluateCompactionPolicies({
      fixture,
      spillDir,
      mode: 'full',
    });

    expect(summaryOnly.totalFacts).toBe(10);
    expect(summaryOnly.freedRatio).toBeGreaterThan(0.5);
    expect(summaryOnly.recallRate).toBeLessThan(0.3);

    expect(withSpillRecovery.totalFacts).toBe(10);
    expect(withSpillRecovery.freedRatio).toBeGreaterThan(0.5);
    expect(withSpillRecovery.spillPointersPreserved).toBe(10);
    expect(withSpillRecovery.recoveredViaSpillCount).toBe(10);
    expect(withSpillRecovery.recallRate).toBe(1);
    expect(withSpillRecovery.recallRate).toBeGreaterThan(summaryOnly.recallRate);
  });

  it('measures multi-cycle decay across repeated compaction waves (freedRatio, recallRate, retainedChars)', async () => {
    const summaryDecay = await runMultiCycleCompactionEval({
      policy: 'summary-only',
      cycles: 4,
      roundsPerCycle: 5,
      toolResultChars: 3_200,
      triggerChars: 20_000,
    });

    const recoveryDecay = await runMultiCycleCompactionEval({
      policy: 'summary+spill-recovery',
      cycles: 4,
      roundsPerCycle: 5,
      toolResultChars: 3_200,
      triggerChars: 20_000,
      spillDir: path.join(spillDir, 'multi'),
      tokenDriftMultiplier: 1.5, // simulates CJK/code token-estimation drift exercising effectiveContextChars
    });

    expect(summaryDecay.cyclesRun).toBe(4);
    expect(summaryDecay.convergedAllCycles).toBe(true);
    expect(summaryDecay.finalRecallRate).toBeLessThan(0.5);

    expect(recoveryDecay.cyclesRun).toBe(4);
    expect(recoveryDecay.convergedAllCycles).toBe(true);
    expect(recoveryDecay.meanFreedRatio).toBeGreaterThan(0.3);
    expect(recoveryDecay.finalRecallRate).toBe(1);
    expect(recoveryDecay.recallDecay).toBe(0);
    expect(recoveryDecay.steps.every((s) => s.effectiveBeforeChars >= s.beforeChars)).toBe(true);
    expect(recoveryDecay.steps.at(-1)!.spillPointersCount).toBeGreaterThan(0);
  });
});
