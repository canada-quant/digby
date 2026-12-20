/**
 * ENG-4 (2026-11-19) — a CODING run sizes its compaction budget to the seat's
 * REAL window (agent-profiles.codingContextCharBudget), the coding twin of PR
 * #17's chatContextCharBudget.
 *
 * Pure: the window → budget mapping, the floor / ceiling, the per-seat inputs
 * (a worker passes its own seat), the kill switch reader, the registry window
 * plumbing (coding-model.registryContextWindowFields + model-endpoints
 * contextWindowSourceOf), and what the mapping means for the compaction
 * trigger. The loop end-to-end is agent-context-budget.eng4.test.ts.
 */
jest.mock('../../../utils/utility-llm', () => ({ __esModule: true, utilityChat: jest.fn(async () => 'RECAP') }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../platform/loop-metrics.service', () => ({ recordLoopMetric: jest.fn(), LOOP_METRIC_KINDS: { CONTEXT_COMPACTION: 'context_compaction' } }));
jest.mock('./coding-retrieval.service', () => ({ __esModule: true, storeFindings: jest.fn(async () => 1) }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() } }));

import {
  CODING_PROFILE, CHAT_CONTEXT_WINDOW_FRACTION,
  CODING_CONTEXT_WINDOW_FRACTION, CODING_CONTEXT_CHARS_PER_TOKEN, CODING_SCHEMA_CHARS_PER_TOKEN,
  CODING_OUTPUT_RESERVE_WINDOW_FRACTION, CODING_DEFAULT_OUTPUT_RESERVE_TOKENS,
  CODING_CONTEXT_CHAR_FLOOR, CODING_CONTEXT_CHAR_CEILING,
  codingContextCharBudget, codingContextModelSizedDisabled,
} from './agent-profiles';
import {
  BUILT_IN_CODING_MODEL_IDS, DEFAULT_TURN_MAX_TOKENS, registryContextChars, registryContextBudget,
  registryContextWindowFields, resolveProvider,
} from './coding-model';
import { compactionTriggerChars } from './compaction';
import { contextWindowSourceOf } from '../../crossmodel/model-endpoints/model-endpoints.service';

const PROFILE = CODING_PROFILE.contextCharBudget; // 90_000 — the "~22k tokens" constant
const ORCH_SCHEMA_CHARS = 230_000; // the orchestrator's offered tool schema (measured ~230.7k chars, 2026-11-19)
const WORKER_SCHEMA_CHARS = 9_000; // a role-scoped worker's few tools

beforeEach(() => { delete process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED; });
afterEach(() => { delete process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED; });

describe('the constants match what they claim to mirror', () => {
  it('the window fraction IS chat\'s (PR #17), at the 4-chars/token convention for the transcript AND the schema', () => {
    expect(CODING_CONTEXT_WINDOW_FRACTION).toBe(CHAT_CONTEXT_WINDOW_FRACTION);
    expect(CODING_CONTEXT_WINDOW_FRACTION).toBe(0.5);
    expect(CODING_CONTEXT_CHARS_PER_TOKEN).toBe(4);
    expect(CODING_SCHEMA_CHARS_PER_TOKEN).toBe(4);
    expect(CODING_OUTPUT_RESERVE_WINDOW_FRACTION).toBe(0.25);
  });

  it('share = the registry sizing (2 × window) wherever that sizing is not floored or capped', () => {
    for (const w of [100_000, 262_144, 1_000_000]) {
      expect(codingContextCharBudget(PROFILE, { windowTokens: w, toolSchemaChars: WORKER_SCHEMA_CHARS }).chars).toBe(registryContextChars(w));
    }
  });

  it('the default output reserve is runModelTurn\'s default cap; the ceiling is the fleet cap', () => {
    expect(CODING_DEFAULT_OUTPUT_RESERVE_TOKENS).toBe(DEFAULT_TURN_MAX_TOKENS);
    expect(CODING_CONTEXT_CHAR_CEILING).toBe(registryContextChars(1_000_000_000)); // REGISTRY_CONTEXT_CHARS_MAX
    expect(CODING_CONTEXT_CHAR_CEILING).toBe(4_000_000);
    expect(CODING_CONTEXT_CHAR_FLOOR).toBe(32_000);
  });
});

describe('unknown window → today\'s budget exactly', () => {
  it('a seat that carries no budget at all → the profile\'s 90k (the old fixed ~22k-token budget)', () => {
    for (const seat of [undefined, null, {}, { contextChars: null }, { contextChars: 0 }, { windowTokens: 0 }, { windowTokens: -1, contextChars: undefined }]) {
      expect(codingContextCharBudget(PROFILE, seat as any)).toEqual({ chars: 90_000, source: 'profile' });
    }
  });

  it('every built-in seat keeps its own char budget, byte-for-byte (no window is plumbed for built-ins)', () => {
    for (const id of BUILT_IN_CODING_MODEL_IDS) {
      const p = resolveProvider(id);
      expect('contextWindowTokens' in p).toBe(false);
      const b = codingContextCharBudget(PROFILE, { contextChars: p.contextChars, windowTokens: p.contextWindowTokens, outputTokens: p.extra?.max_tokens, toolSchemaChars: ORCH_SCHEMA_CHARS });
      expect(b).toEqual({ chars: p.contextChars, source: 'seat' });
    }
    expect(codingContextCharBudget(PROFILE, { contextChars: resolveProvider('glm-5.3').contextChars }).chars).toBe(4_000_000);
    expect(codingContextCharBudget(PROFILE, { contextChars: resolveProvider('kimi-k3').contextChars }).chars).toBe(800_000);
    expect(codingContextCharBudget(PROFILE, { contextChars: resolveProvider('qwen3.6-27b').contextChars }).chars).toBe(120_000);
  });

  it('inferred registry sizings (family / gateway_family / default) keep the seat budget — no window, no derivation', () => {
    for (const [id, expected] of [['api-optimize-zai-glm-5.3', 4_000_000], ['api-alibaba-qwen3.8-max', 800_000], ['some-unknown-model', 160_000]] as const) {
      const sized = registryContextBudget(undefined, id);
      expect(registryContextWindowFields({ contextWindow: undefined }, sized.source, null)).toEqual({});
      expect(codingContextCharBudget(PROFILE, { contextChars: sized.chars, toolSchemaChars: ORCH_SCHEMA_CHARS })).toEqual({ chars: expected, source: 'seat' });
    }
  });
});

describe('a known window → half of it, minus room for the output cap and the tool schema', () => {
  it('a 1M-token probed window: the share binds (2M chars — today\'s registry sizing, unchanged)', () => {
    const b = codingContextCharBudget(PROFILE, { contextChars: registryContextChars(1_000_000), windowTokens: 1_000_000, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    expect(b).toMatchObject({ chars: 2_000_000, source: 'probed_window', windowTokens: 1_000_000, outputReserveTokens: 131_072, toolReserveTokens: 57_500, bound: 'share' });
  });

  it('a 128k window on the orchestrator: the fit binds — (131,072 − 32,768 output − 57,500 schema) × 4', () => {
    const b = codingContextCharBudget(PROFILE, { contextChars: registryContextChars(131_072), windowTokens: 131_072, windowSource: 'declared', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    expect(b).toMatchObject({ chars: (131_072 - 32_768 - 57_500) * 4, source: 'declared_window', outputReserveTokens: 32_768, toolReserveTokens: 57_500, bound: 'fit' });
    expect(b.chars).toBe(163_216);
    // today: 262,144 — at its 183k-char trigger (~46k tok) + the ~58k-token schema the prompt alone is ~104k of
    // the 131k window before any output; now the trigger-level prompt + schema + a 32k output reserve fit
    expect(b.chars).toBeLessThan(registryContextChars(131_072));
    expect(Math.floor(b.chars * 0.7) / 4 + 57_500 + 32_768).toBeLessThanOrEqual(131_072);
  });

  it('SMALL windows: a 32k self-hosted model no longer gets the 160k registry floor (≈5× its window)', () => {
    const today = registryContextChars(32_768);
    expect(today).toBe(160_000);
    // a worker (few tools): half the window binds — 65,536 chars
    const worker = codingContextCharBudget(PROFILE, { contextChars: today, windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: WORKER_SCHEMA_CHARS });
    expect(worker).toMatchObject({ chars: 65_536, outputReserveTokens: 8_192, toolReserveTokens: 2_250, bound: 'share' });
    // the orchestrator's schema alone exceeds the window → the safe floor, never zero / negative
    const orch = codingContextCharBudget(PROFILE, { contextChars: today, windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    expect(orch).toMatchObject({ chars: CODING_CONTEXT_CHAR_FLOOR, bound: 'floor' });
    expect(orch.derivedChars).toBeLessThan(0);
  });

  it('the output reserve is min(the seat\'s cap, a quarter of the window); no cap named → 16,384', () => {
    expect(codingContextCharBudget(PROFILE, { windowTokens: 200_000, outputTokens: 8_192 }).outputReserveTokens).toBe(8_192);
    expect(codingContextCharBudget(PROFILE, { windowTokens: 200_000, outputTokens: 131_072 }).outputReserveTokens).toBe(50_000);
    expect(codingContextCharBudget(PROFILE, { windowTokens: 200_000 }).outputReserveTokens).toBe(16_384);
    expect(codingContextCharBudget(PROFILE, { windowTokens: 40_000 }).outputReserveTokens).toBe(10_000);
  });

  it('HUGE windows are capped at 4M chars (~1M tokens)', () => {
    const b = codingContextCharBudget(PROFILE, { contextChars: registryContextChars(10_000_000), windowTokens: 10_000_000, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    expect(b).toMatchObject({ chars: 4_000_000, bound: 'ceiling' });
    // and a seat budget above the cap with no window is capped too (no seat exceeds it today)
    expect(codingContextCharBudget(PROFILE, { contextChars: 9_000_000 }).chars).toBe(4_000_000);
  });

  it('the window source names how it is known: probed / declared (also the default) / gateway', () => {
    expect(codingContextCharBudget(PROFILE, { windowTokens: 100_000, windowSource: 'probed' }).source).toBe('probed_window');
    expect(codingContextCharBudget(PROFILE, { windowTokens: 100_000, windowSource: 'declared' }).source).toBe('declared_window');
    expect(codingContextCharBudget(PROFILE, { windowTokens: 100_000 }).source).toBe('declared_window');
    expect(codingContextCharBudget(PROFILE, { windowTokens: 100_000, windowSource: 'gateway' }).source).toBe('gateway_window');
  });
});

describe('per seat: an orchestrator and a worker on DIFFERENT models each size to their own window', () => {
  it('orchestrator on a 1M window, worker on a 32k window, worker on a built-in — three different budgets', () => {
    const orchestrator = codingContextCharBudget(PROFILE, { contextChars: 2_000_000, windowTokens: 1_000_000, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    const smallWorker = codingContextCharBudget(PROFILE, { contextChars: 160_000, windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: WORKER_SCHEMA_CHARS });
    const builtInWorker = codingContextCharBudget(PROFILE, { contextChars: resolveProvider('qwen3.6-27b').contextChars, toolSchemaChars: WORKER_SCHEMA_CHARS });
    expect([orchestrator.chars, smallWorker.chars, builtInWorker.chars]).toEqual([2_000_000, 65_536, 120_000]);
  });
});

describe('what it means for the compaction trigger (70% of the budget)', () => {
  const TRANSCRIPT = 100_000; // chars — past the old fixed trigger (~63k = 70% of 90k ≈ 16k tokens; the budget is ~22k)
  it('a large-window seat does NOT compact at ~22k tokens; an unknown or small window does', () => {
    expect(compactionTriggerChars(PROFILE)).toBe(62_999); // floor(90,000 × 0.7) in floating point
    const large = codingContextCharBudget(PROFILE, { contextChars: 2_000_000, windowTokens: 1_000_000, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: ORCH_SCHEMA_CHARS });
    const unknown = codingContextCharBudget(PROFILE, {});
    const small = codingContextCharBudget(PROFILE, { contextChars: 160_000, windowTokens: 32_768, windowSource: 'probed', outputTokens: 131_072, toolSchemaChars: WORKER_SCHEMA_CHARS });
    expect(TRANSCRIPT > compactionTriggerChars(large.chars)).toBe(false); // trigger 1.4M
    expect(TRANSCRIPT > compactionTriggerChars(unknown.chars)).toBe(true); // trigger ~63k
    expect(TRANSCRIPT > compactionTriggerChars(small.chars)).toBe(true); // trigger ~45.9k
    // the small window now compacts BEFORE the window fills: trigger-level transcript (~11.5k tok at 4 c/t)
    // + the worker's schema + its output reserve fit in 32,768 tokens; under today's 160k budget the
    // trigger alone (112k chars ≈ 28k tok) left no room for the schema and the output.
    const fits = (budget: number) => compactionTriggerChars(budget) / 4 + 2_250 + 8_192 <= 32_768;
    expect(fits(small.chars)).toBe(true);
    expect(fits(registryContextChars(32_768))).toBe(false);
  });
});

describe('kill switch reader', () => {
  it('CODING_CONTEXT_MODEL_SIZED_DISABLED accepts 1 / true / on (any case, trimmed); anything else is off', () => {
    expect(codingContextModelSizedDisabled()).toBe(false);
    for (const v of ['1', 'true', 'ON', ' on ']) { process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED = v; expect(codingContextModelSizedDisabled()).toBe(true); }
    for (const v of ['', '0', 'false', 'off', 'yes']) { process.env.CODING_CONTEXT_MODEL_SIZED_DISABLED = v; expect(codingContextModelSizedDisabled()).toBe(false); }
  });
});

describe('registry window plumbing', () => {
  it('registryContextWindowFields: a published window always; /model/info only when it sized the seat; never an inferred guess', () => {
    expect(registryContextWindowFields({ contextWindow: 32_768.9, contextWindowSource: 'probed' }, 'registry', null)).toEqual({ contextWindowTokens: 32_768, contextWindowSource: 'probed' });
    expect(registryContextWindowFields({ contextWindow: 65_536 }, 'registry', null)).toEqual({ contextWindowTokens: 65_536, contextWindowSource: 'declared' });
    // published even under REGISTRY_CONTEXT_FAMILY_DISABLED (no source) — the window is a fact, not a family guess
    expect(registryContextWindowFields({ contextWindow: 65_536, contextWindowSource: 'declared' }, undefined, null)).toEqual({ contextWindowTokens: 65_536, contextWindowSource: 'declared' });
    expect(registryContextWindowFields({}, 'model_info', 500_000)).toEqual({ contextWindowTokens: 500_000, contextWindowSource: 'gateway' });
    expect(registryContextWindowFields({}, 'family', 500_000)).toEqual({});
    expect(registryContextWindowFields({}, 'default', null)).toEqual({});
    expect(registryContextWindowFields({ contextWindow: 0 }, 'default', null)).toEqual({});
  });

  it('contextWindowSourceOf: probed only when the last detection measured exactly this window and the admin did not pin it', () => {
    const detected = { detectedAt: '2026-11-19T00:00:00Z', results: [{ capability: 'context_window', ok: true, value: 32_768, evidence: 'GET /models → max_model_len=32768', latencyMs: 3 }] } as any;
    expect(contextWindowSourceOf({ contextWindow: 32_768, capabilities: detected })).toBe('probed');
    expect(contextWindowSourceOf({ contextWindow: 65_536, capabilities: detected })).toBe('declared'); // edited after detection
    expect(contextWindowSourceOf({ contextWindow: 32_768, capabilities: detected, manualFlags: ['contextWindow'] })).toBe('declared');
    expect(contextWindowSourceOf({ contextWindow: 32_768 })).toBe('declared');
    expect(contextWindowSourceOf({ contextWindow: 32_768, capabilities: { detectedAt: 'x', results: [{ ...detected.results[0], ok: false }] } as any })).toBe('declared');
  });
});
