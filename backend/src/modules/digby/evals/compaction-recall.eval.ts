/**
 * Deterministic Compaction-Recall Benchmark Harness.
 *
 * Measures what context compaction actually costs in factual recall — not just
 * character reduction — with zero network/LLM dependency:
 *   1. Builds realistic multi-turn coding/research transcripts with verifiable
 *      `PlantedFact`s placed strictly in the compacted middle region plus
 *      region-scoping sentinels in head, middle, and tail.
 *   2. Verifies region scoping: asserts head & tail sentinels never leak into
 *      the summarizer's `<new_turns>` input, middle sentinels do reach it, tail
 *      turns survive verbatim, and assistant↔tool pairing stays intact.
 *   3. Evaluates `summary-only` vs `summary+spill-recovery` policies over the
 *      exact production `clearOldToolResults` + `compactMessages` + `tool-spillover`
 *      pipeline.
 *   4. Measures multi-cycle decay (`freedRatio`, `recallRate`, `retainedChars`)
 *      across repeated growth-and-compaction cycles.
 */

import fs from 'fs';
import {
  compactMessages,
  KEEP_RECENT_MSGS,
  messagesChars,
  type LoopMessage,
} from '../coding/compaction';
import { clearOldToolResults } from '../coding/context-clearing';
import { effectiveContextChars, extractSpillPointers } from '../coding/tool-spillover';

export const HEAD_SENTINEL = 'HEADSENTINEL_w3b_alpha';
export const MID_SENTINEL = 'MIDSENTINEL_w3b_beta';
export const TAIL_SENTINEL = 'TAILSENTINEL_w3b_gamma';

export interface PlantedFact {
  id: string;
  category: 'error_code' | 'port' | 'sha' | 'config_key' | 'price' | 'line_ref';
  /** Exact verifiable value planted strictly in the compacted middle region. */
  needle: string;
  /** Which middle round (0-based) carries this fact. */
  middleRound: number;
  toolCallId: string;
}

export interface CompactionRecallFixture {
  messages: LoopMessage[];
  facts: PlantedFact[];
  headSentinel: string;
  midSentinel: string;
  tailSentinel: string;
}

export interface RegionScopingReport {
  summarizerCalled: boolean;
  middleSentinelPresent: boolean;
  headSentinelLeaked: boolean;
  tailSentinelLeaked: boolean;
  tailPreservedVerbatim: boolean;
  headPreserved: boolean;
  toolPairingIntact: boolean;
  passed: boolean;
}

export type CompactionEvalPolicy = 'summary-only' | 'summary+spill-recovery';

export interface FactRecallVerdict {
  factId: string;
  needle: string;
  recalled: boolean;
  source: 'context' | 'spill_recovery' | 'missed';
}

export interface PolicyEvalScorecard {
  policy: CompactionEvalPolicy;
  beforeChars: number;
  retainedChars: number;
  freedChars: number;
  freedRatio: number;
  totalFacts: number;
  recalledFacts: number;
  recallRate: number;
  recoveredViaSpillCount: number;
  spillPointersPreserved: number;
  perFact: FactRecallVerdict[];
}

export interface MultiCycleStepMetric {
  cycle: number;
  beforeChars: number;
  effectiveBeforeChars: number;
  retainedChars: number;
  freedChars: number;
  freedRatio: number;
  totalFacts: number;
  recalledFacts: number;
  recallRate: number;
  spillPointersCount: number;
  stuck: boolean;
}

export interface MultiCycleDecayReport {
  policy: CompactionEvalPolicy;
  cyclesRequested: number;
  cyclesRun: number;
  steps: MultiCycleStepMetric[];
  meanFreedRatio: number;
  minFreedRatio: number;
  initialRecallRate: number;
  finalRecallRate: number;
  recallDecay: number;
  meanRetainedChars: number;
  convergedAllCycles: boolean;
}

const FACT_TEMPLATES: ReadonlyArray<{ category: PlantedFact['category']; make: (i: number) => string }> = [
  { category: 'error_code', make: (i) => `ERR_PG_LOCK_${1040 + i * 7}` },
  { category: 'port', make: (i) => `127.0.0.1:${41800 + i * 13}` },
  { category: 'sha', make: (i) => `commit-${(0x9a10f0 + i * 0x1337).toString(16)}beef` },
  { category: 'config_key', make: (i) => `MAX_POOL_SHARDS_${i}=9${i}4` },
  { category: 'price', make: (i) => `CAD $${(142.35 + i * 11.25).toFixed(2)}` },
  { category: 'line_ref', make: (i) => `src/worker/lane_${i}.ts:${210 + i * 19}` },
];

/** Exact number of assistant+tool pairs that fit inside `KEEP_RECENT_MSGS` alongside the final user+assistant exchange. */
const PROTECTED_TAIL_TOOL_ROUNDS = Math.max(1, Math.floor((KEEP_RECENT_MSGS - 2) / 2));

function makeToolCall(id: string, name: string, argsJson: string): NonNullable<LoopMessage['tool_calls']>[number] {
  return { id, type: 'function', function: { name, arguments: argsJson } } as unknown as NonNullable<LoopMessage['tool_calls']>[number];
}

/**
 * Build a deterministic, realistic multi-turn coding transcript with verifiable
 * facts buried deep inside large middle-region tool outputs (far past the first
 * 480 chars so lossy summarizers drop them unless spill pointers preserve them).
 */
export function buildCompactionRecallFixture(opts: {
  middleRounds?: number;
  toolResultChars?: number;
  tailRounds?: number;
  factOffset?: number;
} = {}): CompactionRecallFixture {
  const middleRounds = Math.max(6, Math.floor(opts.middleRounds ?? 14));
  const toolResultChars = Math.max(2_400, Math.floor(opts.toolResultChars ?? 4_200));
  const tailRounds = Math.max(1, Math.min(PROTECTED_TAIL_TOOL_ROUNDS, Math.floor(opts.tailRounds ?? PROTECTED_TAIL_TOOL_ROUNDS)));
  const factOffset = Math.max(0, Math.floor(opts.factOffset ?? 0));

  const messages: LoopMessage[] = [
    { role: 'system', content: `You are an engineering agent. Policy baseline: ${HEAD_SENTINEL}-sys.` },
    { role: 'user', content: `Investigate the failing pipeline and capture exact metrics (${HEAD_SENTINEL}-task).` },
  ];
  const facts: PlantedFact[] = [];

  for (let i = 0; i < middleRounds; i++) {
    const callId = `mid_call_${factOffset + i}`;
    const tpl = FACT_TEMPLATES[(factOffset + i) % FACT_TEMPLATES.length];
    const needle = tpl.make(factOffset + i);
    const toolName = i % 2 === 0 ? 'run_command' : 'read_file';

    facts.push({
      id: `fact_${factOffset + i}`,
      category: tpl.category,
      needle,
      middleRound: i,
      toolCallId: callId,
    });

    messages.push({
      role: 'assistant',
      content: `Running diagnostic step ${i} (${MID_SENTINEL}-${i}).`,
      tool_calls: [makeToolCall(callId, toolName, `{"step":${i}}`)],
    });

    // Place the verifiable fact deep in the middle of the tool output so a
    // head-only 480-char summary brief drops it, while full spill archives keep it.
    const padHalf = Math.max(800, Math.floor((toolResultChars - 200) / 2));
    const headNoise = `log-header step=${i} ${MID_SENTINEL} ` + 'info: ok; '.repeat(Math.ceil(padHalf / 10)).slice(0, padHalf);
    const tailNoise = 'trace: complete; '.repeat(Math.ceil(padHalf / 17)).slice(0, padHalf) + ` done step=${i}`;
    const body = `${headNoise}\nVERIFIED_DIAGNOSTIC_${i}: ${needle}\n${tailNoise}`;

    messages.push({
      role: 'tool',
      tool_call_id: callId,
      content: body,
    });
  }

  // Protected recent tail: exact KEEP_RECENT_MSGS span (3 tool pairs + user + assistant = 8 msgs)
  for (let t = 0; t < tailRounds; t++) {
    const callId = `tail_call_${t}`;
    messages.push({
      role: 'assistant',
      content: `Tail verification ${t} (${TAIL_SENTINEL}-${t}).`,
      tool_calls: [makeToolCall(callId, 'run_command', `{"tail":${t}}`)],
    });
    messages.push({
      role: 'tool',
      tool_call_id: callId,
      content: `tail output ${t} ${TAIL_SENTINEL}-out-${t}`,
    });
  }
  messages.push({ role: 'user', content: `Summarize findings (${TAIL_SENTINEL}-user).` });
  messages.push({ role: 'assistant', content: `Preparing final report (${TAIL_SENTINEL}-asst).` });

  return {
    messages,
    facts,
    headSentinel: HEAD_SENTINEL,
    midSentinel: MID_SENTINEL,
    tailSentinel: TAIL_SENTINEL,
  };
}

/**
 * Check whether assistant↔tool pairing is valid across a compacted transcript:
 * no `role: 'tool'` message may appear without a preceding assistant `tool_call`
 * carrying the same `tool_call_id`. Pure.
 */
export function hasValidToolPairing(messages: ReadonlyArray<LoopMessage>): boolean {
  const seenCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls as Array<{ id?: unknown }>) {
        if (typeof tc?.id === 'string') seenCallIds.add(tc.id);
      }
    } else if (m.role === 'tool') {
      const id = typeof m.tool_call_id === 'string' ? m.tool_call_id : '';
      if (!id || !seenCallIds.has(id)) return false;
    }
  }
  return true;
}

function flattenMessagesText(messages: ReadonlyArray<LoopMessage>): string {
  return messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
    .join('\n');
}

/**
 * Deterministic lossy summarizer mimicking a real ~350-word compaction LLM:
 * preserves section structure and high-level tool activity, omitting deep
 * verbatim needles that weren't in the prompt's brief.
 */
export function deterministicLossySummary(prompt: string): string {
  const newTurnsMatch = /<new_turns>([\s\S]*?)<\/new_turns>/.exec(prompt);
  const newTurns = newTurnsMatch ? newTurnsMatch[1] : prompt;
  const lineCount = newTurns.split('\n').filter(Boolean).length;
  return [
    '## Session Intent & Constraints',
    'Investigate the failing pipeline and capture diagnostics.',
    '## Files & Artifacts (Changes Made)',
    'Inspected diagnostic logs and source files.',
    '## Git, PR & Worker State',
    'Active diagnostic branch.',
    '## Decisions & Discoveries',
    `Reviewed ${lineCount} compacted turn lines across diagnostic tool outputs.`,
    '## Verification & Errors',
    'Pending final report synthesis.',
    '## Next Steps & Open Threads',
    'Recover exact figures from archived tool outputs if needed.',
  ].join('\n');
}

/**
 * Verify compaction region scoping on a fixture: intercepts the summarizer
 * prompt (via caller-provided `capturePrompt` hook or `capturedPrompts` array)
 * and checks that ONLY the compacted middle reached `<new_turns>`, while head
 * and tail stay intact and tool pairing never breaks.
 */
export async function verifyCompactionRegionScoping(opts: {
  fixture?: CompactionRecallFixture;
  capturedPrompts: string[];
  mode?: 'early' | 'full';
}): Promise<RegionScopingReport> {
  const fixture = opts.fixture ?? buildCompactionRecallFixture();
  const beforeLen = opts.capturedPrompts.length;

  const compacted = await compactMessages(fixture.messages, undefined, { mode: opts.mode ?? 'full' });
  const newPrompts = opts.capturedPrompts.slice(beforeLen);
  const summarizerCalled = newPrompts.length > 0;

  const newTurnsBodies = newPrompts.map((p) => {
    const m = /<new_turns>([\s\S]*?)<\/new_turns>/.exec(p);
    return m ? m[1] : p;
  });
  const combinedNewTurns = newTurnsBodies.join('\n');

  const middleSentinelPresent = combinedNewTurns.includes(fixture.midSentinel);
  const headSentinelLeaked = combinedNewTurns.includes(fixture.headSentinel);
  const tailSentinelLeaked = combinedNewTurns.includes(fixture.tailSentinel);

  const outText = compacted ? flattenMessagesText(compacted) : '';
  const tailPreservedVerbatim = Boolean(
    compacted &&
    outText.includes(`${fixture.tailSentinel}-user`) &&
    outText.includes(`${fixture.tailSentinel}-asst`),
  );
  const headPreserved = Boolean(
    compacted &&
    outText.includes(`${fixture.headSentinel}-sys`) &&
    outText.includes(`${fixture.headSentinel}-task`),
  );
  const toolPairingIntact = Boolean(compacted && hasValidToolPairing(compacted));

  return {
    summarizerCalled,
    middleSentinelPresent,
    headSentinelLeaked,
    tailSentinelLeaked,
    tailPreservedVerbatim,
    headPreserved,
    toolPairingIntact,
    passed:
      summarizerCalled &&
      middleSentinelPresent &&
      !headSentinelLeaked &&
      !tailSentinelLeaked &&
      tailPreservedVerbatim &&
      headPreserved &&
      toolPairingIntact,
  };
}

function scoreFactRecall(
  facts: ReadonlyArray<PlantedFact>,
  postCompactionMessages: ReadonlyArray<LoopMessage>,
  allowSpillRecovery: boolean,
): {
  perFact: FactRecallVerdict[];
  recalledFacts: number;
  recoveredViaSpillCount: number;
  spillPointersPreserved: number;
} {
  const contextText = flattenMessagesText(postCompactionMessages);
  const spillPointers = extractSpillPointers(postCompactionMessages);

  let spillCorpus = '';
  if (allowSpillRecovery && spillPointers.length > 0) {
    const parts: string[] = [];
    for (const p of spillPointers) {
      try {
        if (fs.existsSync(p) && fs.lstatSync(p).isFile()) {
          parts.push(fs.readFileSync(p, 'utf8'));
        }
      } catch {
        // unreadable spill path counts as unrecoverable
      }
    }
    spillCorpus = parts.join('\n');
  }

  let recalledFacts = 0;
  let recoveredViaSpillCount = 0;
  const perFact: FactRecallVerdict[] = facts.map((fact) => {
    if (contextText.includes(fact.needle)) {
      recalledFacts += 1;
      return { factId: fact.id, needle: fact.needle, recalled: true, source: 'context' };
    }
    if (allowSpillRecovery && spillCorpus.includes(fact.needle)) {
      recalledFacts += 1;
      recoveredViaSpillCount += 1;
      return { factId: fact.id, needle: fact.needle, recalled: true, source: 'spill_recovery' };
    }
    return { factId: fact.id, needle: fact.needle, recalled: false, source: 'missed' };
  });

  return {
    perFact,
    recalledFacts,
    recoveredViaSpillCount,
    spillPointersPreserved: spillPointers.length,
  };
}

/**
 * Evaluate a single compaction policy (`summary-only` vs `summary+spill-recovery`)
 * on a transcript fixture with planted middle-region facts.
 */
export async function evaluateCompactionPolicy(opts: {
  policy: CompactionEvalPolicy;
  fixture: CompactionRecallFixture;
  spillDir?: string;
  mode?: 'early' | 'full';
}): Promise<PolicyEvalScorecard> {
  const beforeChars = messagesChars(opts.fixture.messages);
  let working = opts.fixture.messages;

  if (opts.policy === 'summary+spill-recovery') {
    if (!opts.spillDir) {
      throw new Error('spillDir is required for summary+spill-recovery policy');
    }
    const cleared = clearOldToolResults(working, {
      beforeChars,
      targetChars: 0,
      keepRecentRounds: PROTECTED_TAIL_TOOL_ROUNDS,
      minResultChars: 1_000,
      headChars: 400,
      spillDir: opts.spillDir,
    });
    if (cleared) {
      working = cleared.messages as unknown as LoopMessage[];
    }
  }

  const compacted = (await compactMessages(working, undefined, { mode: opts.mode ?? 'full' })) ?? working;
  const retainedChars = messagesChars(compacted);
  const freedChars = Math.max(0, beforeChars - retainedChars);
  const freedRatio = beforeChars > 0 ? Number((freedChars / beforeChars).toFixed(4)) : 0;

  const scored = scoreFactRecall(
    opts.fixture.facts,
    compacted,
    opts.policy === 'summary+spill-recovery',
  );
  const totalFacts = opts.fixture.facts.length;
  const recallRate = totalFacts > 0 ? Number((scored.recalledFacts / totalFacts).toFixed(4)) : 1;

  return {
    policy: opts.policy,
    beforeChars,
    retainedChars,
    freedChars,
    freedRatio,
    totalFacts,
    recalledFacts: scored.recalledFacts,
    recallRate,
    recoveredViaSpillCount: scored.recoveredViaSpillCount,
    spillPointersPreserved: scored.spillPointersPreserved,
    perFact: scored.perFact,
  };
}

/**
 * Evaluate both `summary-only` and `summary+spill-recovery` head-to-head on
 * the same fixture.
 */
export async function evaluateCompactionPolicies(opts: {
  fixture?: CompactionRecallFixture;
  spillDir: string;
  mode?: 'early' | 'full';
}): Promise<{ summaryOnly: PolicyEvalScorecard; withSpillRecovery: PolicyEvalScorecard }> {
  const fixture = opts.fixture ?? buildCompactionRecallFixture();
  const [summaryOnly, withSpillRecovery] = await Promise.all([
    evaluateCompactionPolicy({ policy: 'summary-only', fixture, mode: opts.mode }),
    evaluateCompactionPolicy({ policy: 'summary+spill-recovery', fixture, spillDir: opts.spillDir, mode: opts.mode }),
  ]);
  return { summaryOnly, withSpillRecovery };
}

/**
 * Simulate repeated transcript growth + compaction across `cycles` rounds to
 * measure multi-cycle decay in `freedRatio`, `recallRate`, and `retainedChars`.
 */
export async function runMultiCycleCompactionEval(opts: {
  policy: CompactionEvalPolicy;
  cycles?: number;
  roundsPerCycle?: number;
  toolResultChars?: number;
  triggerChars?: number;
  spillDir?: string;
  /** Optional simulated real billed prompt tokens multiplier to exercise `effectiveContextChars`. */
  tokenDriftMultiplier?: number;
}): Promise<MultiCycleDecayReport> {
  const cycles = Math.max(2, Math.floor(opts.cycles ?? 4));
  const roundsPerCycle = Math.max(4, Math.floor(opts.roundsPerCycle ?? 6));
  const toolResultChars = Math.max(2_400, Math.floor(opts.toolResultChars ?? 3_600));
  const triggerChars = Math.max(12_000, Math.floor(opts.triggerChars ?? 24_000));
  const driftMult = opts.tokenDriftMultiplier ?? 1.0;

  let messages: LoopMessage[] = [
    { role: 'system', content: `System baseline (${HEAD_SENTINEL}).` },
    { role: 'user', content: `Long-running multi-cycle engineering task (${HEAD_SENTINEL}).` },
  ];
  const allFacts: PlantedFact[] = [];
  const steps: MultiCycleStepMetric[] = [];
  let factSeq = 0;

  for (let cycle = 1; cycle <= cycles; cycle++) {
    // Append a fresh wave of tool turns with planted facts.
    for (let r = 0; r < roundsPerCycle; r++) {
      const idx = factSeq++;
      const callId = `c${cycle}_r${r}_${idx}`;
      const tpl = FACT_TEMPLATES[idx % FACT_TEMPLATES.length];
      const needle = tpl.make(idx);
      allFacts.push({
        id: `fact_${idx}`,
        category: tpl.category,
        needle,
        middleRound: idx,
        toolCallId: callId,
      });

      messages.push({
        role: 'assistant',
        content: `Cycle ${cycle} step ${r}.`,
        tool_calls: [makeToolCall(callId, 'run_command', `{"cycle":${cycle},"r":${r}}`)],
      });
      const padHalf = Math.floor((toolResultChars - 160) / 2);
      const body = `${'a'.repeat(padHalf)}\nCYCLE_${cycle}_FACT_${idx}: ${needle}\n${'z'.repeat(padHalf)}`;
      messages.push({ role: 'tool', tool_call_id: callId, content: body });
    }

    // Add 2 recent conversational turns so tail stays realistic.
    messages.push({ role: 'user', content: `Continue cycle ${cycle} checks.` });
    messages.push({ role: 'assistant', content: `Cycle ${cycle} checks ready.` });

    const beforeChars = messagesChars(messages);
    const simulatedPromptTokens = Math.ceil((beforeChars / 4) * driftMult);
    const effectiveBeforeChars = effectiveContextChars(beforeChars, simulatedPromptTokens);

    if (opts.policy === 'summary+spill-recovery' && opts.spillDir) {
      const cleared = clearOldToolResults(messages, {
        beforeChars,
        targetChars: 0,
        keepRecentRounds: PROTECTED_TAIL_TOOL_ROUNDS,
        minResultChars: 1_000,
        headChars: 400,
        spillDir: opts.spillDir,
      });
      if (cleared) messages = cleared.messages as unknown as LoopMessage[];
    }

    const compacted = await compactMessages(messages, undefined, {
      mode: 'early',
      triggerChars,
      lastRealPromptTokens: simulatedPromptTokens,
    });
    if (compacted) {
      messages = compacted;
    }

    const retainedChars = messagesChars(messages);
    const freedChars = Math.max(0, beforeChars - retainedChars);
    const freedRatio = beforeChars > 0 ? Number((freedChars / beforeChars).toFixed(4)) : 0;

    const scored = scoreFactRecall(allFacts, messages, opts.policy === 'summary+spill-recovery');
    const recallRate = allFacts.length > 0 ? Number((scored.recalledFacts / allFacts.length).toFixed(4)) : 1;

    steps.push({
      cycle,
      beforeChars,
      effectiveBeforeChars,
      retainedChars,
      freedChars,
      freedRatio,
      totalFacts: allFacts.length,
      recalledFacts: scored.recalledFacts,
      recallRate,
      spillPointersCount: scored.spillPointersPreserved,
      stuck: freedChars === 0,
    });
  }

  const meanFreedRatio = Number(
    (steps.reduce((s, x) => s + x.freedRatio, 0) / Math.max(1, steps.length)).toFixed(4),
  );
  const minFreedRatio = steps.reduce((m, x) => Math.min(m, x.freedRatio), 1);
  const initialRecallRate = steps[0]?.recallRate ?? 1;
  const finalRecallRate = steps[steps.length - 1]?.recallRate ?? 1;
  const recallDecay = Number((initialRecallRate - finalRecallRate).toFixed(4));
  const meanRetainedChars = Math.round(
    steps.reduce((s, x) => s + x.retainedChars, 0) / Math.max(1, steps.length),
  );

  return {
    policy: opts.policy,
    cyclesRequested: cycles,
    cyclesRun: steps.length,
    steps,
    meanFreedRatio,
    minFreedRatio,
    initialRecallRate,
    finalRecallRate,
    recallDecay,
    meanRetainedChars,
    convergedAllCycles: steps.every((s) => !s.stuck),
  };
}
