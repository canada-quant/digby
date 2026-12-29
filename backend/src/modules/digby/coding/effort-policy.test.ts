/**
 * Explicit Reasoning-Effort Policy (`coding/effort-policy.ts`) — Wave 2 comprehensive pins.
 *
 * Covers:
 *   1. `resolveEffortTier` across all 3 explicit tiers (`interactive`, `max`, `fast`),
 *      every role class, profiles, supervisors (human + machine), Deep Research, coding,
 *      machine wakes, and fast/quick/helper seats.
 *   2. `resolveProviderEffortExtra` and `applyEffortPolicy` across all provider families:
 *      - Built-in GLM (`glm-5.3`, `glm-5.3-flash`), DeepSeek (`deepseek-flash`),
 *        Moonshot Kimi K3 + plan table (`k3`, `k3.1-pro-highspeed`, `kimi-for-coding`),
 *        DashScope Qwen3/4 (`qwen3.6-27b`, `qwen3.6-flash`).
 *      - Custom endpoints (`auto`, `supported`, `unsupported`) + every `effort-latch.ts`
 *        rung (`xhigh`, `high`, `medium`, `low`, `none`, `omit`).
 *      - Vendor-documented no-effort models (`kimi-for-coding-highspeed`, `kimi-k2.5`,
 *        `kimi-k2.6`, `kimi-k2.7-code`, `kimi-k2.7-code-highspeed`) — never receive
 *        `reasoning_effort` on any tier, role, or latch; inherited keys stripped.
 *      - Serving-plan same-model alias (`kimi-k3` → `k3`) vs unknown remapped target.
 *      - `stripStaleReasoningEffort` on built-in Qwen3/4 wires only.
 *   3. `capEffortExtra` and `applyTurnEffortCap` (supervisors never capped; ordinary seats
 *      lower-only capped without ever adding the parameter).
 *   4. `effortPolicyShapeNote` provenance formatting for all roles & tiers.
 *   5. Wiring pins verifying single-seam application across `chat-agent.service.ts`,
 *      `agent.ts`, `run-executor.ts`, and `model-roles.service.ts`.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as fs from 'fs';
import * as path from 'path';
import {
  SUPERVISOR_ROLES,
  isSupervisorRole,
  resolveEffortTier,
  capabilityModelId,
  resolveProviderEffortExtra,
  applyEffortPolicy,
  stripStaleReasoningEffort,
  capEffortExtra,
  applyTurnEffortCap,
  effortPolicyShapeNote,
} from './effort-policy';
import { resolveProvider, __resetReasoningEffortLatchForTests } from './coding-model';

const BUILT_IN = (id: string) => resolveProvider(id as any);
const CUSTOM = (over: Partial<{ reasoningEffort: 'supported' | 'unsupported' | 'auto'; model: string; label: string }> = {}) => ({
  url: 'https://llm.example.test/v1/chat/completions',
  model: over.model ?? 'api-optimize-zai-glm-5.3',
  label: over.label ?? 'gateway (custom endpoint)',
  extra: { reasoning_effort: 'max', max_tokens: 131_072 },
  reasoningEffort: over.reasoningEffort ?? ('auto' as const),
});

beforeEach(() => __resetReasoningEffortLatchForTests());

describe('resolveEffortTier — three explicit tiers (interactive | max | fast)', () => {
  it('recognizes exactly the two supervisor roles', () => {
    expect([...SUPERVISOR_ROLES].sort()).toEqual(['project_supervisor', 'supervisor']);
    expect(isSupervisorRole('supervisor')).toBe(true);
    expect(isSupervisorRole('project_supervisor')).toBe(true);
    for (const r of ['chat_orchestrator', 'chat_quick', 'coding_default', 'double_checker', 'helper', '', null, undefined]) {
      expect(isSupervisorRole(r)).toBe(false);
    }
  });

  it('interactive: human plain-chat turns and interactive chat roles resolve to interactive', () => {
    expect(resolveEffortTier({ profileKind: 'chat', isSupervisor: false, role: 'chat_orchestrator', machineTriggered: false, deepResearch: false })).toBe('interactive');
    expect(resolveEffortTier({ profileKind: 'chat' })).toBe('interactive');
    expect(resolveEffortTier({ role: 'chat_orchestrator' })).toBe('interactive');
    expect(resolveEffortTier({ role: 'double_checker' })).toBe('interactive');
    expect(resolveEffortTier({ role: 'triple_checker' })).toBe('interactive');
  });

  it('max: supervisors (human + machine), Deep Research, coding/workspace runs, and machine wakes resolve to max', () => {
    // Both supervisor kinds on human chat turns
    expect(resolveEffortTier({ profileKind: 'chat', isSupervisor: true, machineTriggered: false })).toBe('max');
    expect(resolveEffortTier({ profileKind: 'chat', role: 'supervisor', machineTriggered: false })).toBe('max');
    expect(resolveEffortTier({ profileKind: 'chat', role: 'project_supervisor', machineTriggered: false })).toBe('max');
    // Supervisors on machine wakes
    expect(resolveEffortTier({ profileKind: 'chat', isSupervisor: true, machineTriggered: true })).toBe('max');
    // Deep Research / Dig deeper
    expect(resolveEffortTier({ profileKind: 'chat', deepResearch: true })).toBe('max');
    expect(resolveEffortTier({ profileKind: 'chat_research' })).toBe('max');
    expect(resolveEffortTier({ profileKind: 'council' })).toBe('max');
    // Coding & workspace runs (human or machine)
    expect(resolveEffortTier({ profileKind: 'coding', machineTriggered: false })).toBe('max');
    expect(resolveEffortTier({ profileKind: 'coding', machineTriggered: true })).toBe('max');
    expect(resolveEffortTier({ role: 'coding_default' })).toBe('max');
    expect(resolveEffortTier({ role: 'coding_reviewer' })).toBe('max');
    expect(resolveEffortTier({ role: 'coding_architect' })).toBe('max');
    expect(resolveEffortTier({ role: 'coding_explorer' })).toBe('max');
    // Plain-chat machine wakes / background continuations
    expect(resolveEffortTier({ profileKind: 'chat', machineTriggered: true })).toBe('max');
  });

  it('fast: fastSeat flag and utility/helper/quick/OCR/vision roles resolve to fast', () => {
    expect(resolveEffortTier({ fastSeat: true, profileKind: 'chat' })).toBe('fast');
    expect(resolveEffortTier({ fastSeat: true, profileKind: 'coding' })).toBe('fast');
    for (const role of ['chat_quick', 'coding_helper', 'helper', 'utility', 'vision_describe', 'pdf_ocr', 'kids', 'grounding']) {
      expect(resolveEffortTier({ role })).toBe('fast');
    }
  });
});

describe('resolveProviderEffortExtra & applyEffortPolicy — tier × provider matrix', () => {
  it('interactive tier → reasoning_effort: high on GLM, DeepSeek, Kimi K3, and supported custom endpoints', () => {
    expect(resolveProviderEffortExtra(BUILT_IN('glm-5.3'), 'interactive')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(BUILT_IN('deepseek-flash'), 'interactive')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(BUILT_IN('kimi-k3'), 'interactive')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive')).toEqual({ reasoning_effort: 'high' });

    const glmOut = applyEffortPolicy({ thinking: { type: 'enabled' }, reasoning_effort: 'max', temperature: 0.6 }, BUILT_IN('glm-5.3'), 'interactive');
    expect(glmOut).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high', temperature: 0.6 });

    const kimiOut = applyEffortPolicy({ max_completion_tokens: 262_144 }, BUILT_IN('kimi-k3'), 'interactive');
    expect(kimiOut).toEqual({ max_completion_tokens: 262_144, reasoning_effort: 'high' });
  });

  it('max tier → highest supported effort per model family (max on GLM/DeepSeek/Kimi/custom, enable_thinking:true on DashScope Qwen3)', () => {
    expect(resolveProviderEffortExtra(BUILT_IN('glm-5.3'), 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveProviderEffortExtra(BUILT_IN('deepseek-flash'), 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveProviderEffortExtra(BUILT_IN('kimi-k3'), 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveProviderEffortExtra(BUILT_IN('qwen3.6-27b'), 'max')).toEqual({ enable_thinking: true });
    expect(resolveProviderEffortExtra(BUILT_IN('qwen3.6-27b'), 'max')).not.toHaveProperty('reasoning_effort');

    // Qwen3 max strips any stale reasoning_effort carried from another seat
    expect(applyEffortPolicy({ reasoning_effort: 'high', temperature: 0.5 }, BUILT_IN('qwen3.6-27b'), 'max'))
      .toEqual({ enable_thinking: true, temperature: 0.5 });
    // Qwen3 max re-enables thinking even if base had enable_thinking: false
    expect(applyEffortPolicy({ enable_thinking: false, temperature: 0.5 }, BUILT_IN('qwen3.6-27b'), 'max'))
      .toEqual({ enable_thinking: true, temperature: 0.5 });
    // Unknown built-in never guesses
    expect(resolveProviderEffortExtra({ model: 'mystery-1', label: 'Mystery direct' }, 'max')).toEqual({});
  });

  it('fast tier → thinking disabled / low fast path without regressing empty-content guards', () => {
    expect(resolveProviderEffortExtra(BUILT_IN('deepseek-flash'), 'fast')).toEqual({ thinking: { type: 'disabled' } });
    expect(applyEffortPolicy({ reasoning_effort: 'max', thinking: { type: 'enabled' }, max_tokens: 16_384 }, BUILT_IN('deepseek-flash'), 'fast'))
      .toEqual({ thinking: { type: 'disabled' }, max_tokens: 16_384 });

    expect(resolveProviderEffortExtra(BUILT_IN('qwen3.6-27b'), 'fast')).toEqual({ enable_thinking: false });
    expect(resolveProviderEffortExtra(BUILT_IN('qwen3.6-27b'), 'fast', null, { qwenThinkingOffDisabled: true })).toEqual({});

    expect(resolveProviderEffortExtra(BUILT_IN('glm-5.3'), 'fast')).toEqual({ reasoning_effort: 'low' });
    expect(resolveProviderEffortExtra(BUILT_IN('glm-5.3-flash'), 'fast')).toEqual({ reasoning_effort: 'low' });
    expect(resolveProviderEffortExtra(BUILT_IN('kimi-k3'), 'fast')).toEqual({ reasoning_effort: 'low' });

    // Custom fast seat strips reasoning_effort while preserving fastSeatProvider's chat_template_kwargs / enable_thinking
    expect(applyEffortPolicy({ reasoning_effort: 'max', chat_template_kwargs: { enable_thinking: false }, max_tokens: 65_536 }, CUSTOM(), 'fast'))
      .toEqual({ chat_template_kwargs: { enable_thinking: false }, max_tokens: 65_536 });
  });

  it('honors effort-latch.ts on BOTH max and interactive tiers (never exceeds latched rung)', () => {
    // Max tier clamps down to the latched ceiling
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'xhigh')).toEqual({ reasoning_effort: 'xhigh' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'high')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'medium')).toEqual({ reasoning_effort: 'medium' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'low')).toEqual({ reasoning_effort: 'low' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'none')).toEqual({ reasoning_effort: 'none' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'max', 'omit')).toEqual({});

    // Interactive tier wants 'high' — stays 'high' when latch is 'xhigh'/'high', drops to 'medium'/'low'/'none'/'omit' when latched lower
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'xhigh')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'high')).toEqual({ reasoning_effort: 'high' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'medium')).toEqual({ reasoning_effort: 'medium' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'low')).toEqual({ reasoning_effort: 'low' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'none')).toEqual({ reasoning_effort: 'none' });
    expect(resolveProviderEffortExtra(CUSTOM(), 'interactive', 'omit')).toEqual({});

    // Latched 'omit' actively strips a stale reasoning_effort from baseExtra
    expect(applyEffortPolicy({ reasoning_effort: 'max', max_tokens: 131_072 }, CUSTOM(), 'interactive', 'omit'))
      .toEqual({ max_tokens: 131_072 });
    expect(applyEffortPolicy({ reasoning_effort: 'max', max_tokens: 131_072 }, CUSTOM(), 'max', 'omit'))
      .toEqual({ max_tokens: 131_072 });
  });

  it("respects reasoningEffort: 'unsupported' admin opt-out on every tier", () => {
    const unsup = CUSTOM({ reasoningEffort: 'unsupported' });
    expect(resolveProviderEffortExtra(unsup, 'interactive')).toEqual({});
    expect(resolveProviderEffortExtra(unsup, 'max')).toEqual({});
    expect(resolveProviderEffortExtra(unsup, 'fast')).toEqual({});
    expect(applyEffortPolicy({ reasoning_effort: 'max', max_tokens: 131_072 }, unsup, 'max')).toEqual({ max_tokens: 131_072 });
    expect(applyEffortPolicy({ max_tokens: 131_072 }, unsup, 'interactive')).toEqual({ max_tokens: 131_072 });
  });

  it.each([
    'kimi-for-coding-highspeed',
    'KIMI-FOR-CODING-HIGHSPEED',
    'kimi-k2.5',
    'kimi-k2.6',
    'kimi-k2.7-code',
    'kimi-k2.7-code-highspeed',
  ])('documented no-effort model %s NEVER gets reasoning_effort on any tier, label, or latch', (model) => {
    for (const label of ['Moonshot direct', 'moonshot-plan (custom endpoint)']) {
      for (const tier of ['interactive', 'max', 'fast'] as const) {
        expect(resolveProviderEffortExtra({ model, label, reasoningEffort: 'supported' }, tier, 'high')).toEqual({});
        expect(applyEffortPolicy({ reasoning_effort: 'max', max_tokens: 8192 }, { model, label, reasoningEffort: 'supported' }, tier, 'high'))
          .toEqual({ max_tokens: 8192 });
      }
    }
  });

  it('serving-plan alias (kimi-k3 → k3) keeps built-in capability; unknown remapped targets never guess or strip', () => {
    const k3Leg = { ...BUILT_IN('kimi-k3'), model: 'k3', servingPlanOrig: { model: 'kimi-k3' } };
    expect(capabilityModelId(k3Leg)).toBe('kimi-k3');
    expect(resolveProviderEffortExtra(k3Leg, 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveProviderEffortExtra(k3Leg, 'interactive')).toEqual({ reasoning_effort: 'high' });

    const remapped = { ...BUILT_IN('qwen3.6-27b'), model: 'glm-5', servingPlanOrig: { model: 'qwen3.6-27b' } };
    expect(capabilityModelId(remapped)).toBe('');
    expect(resolveProviderEffortExtra(remapped, 'max')).toEqual({});
    expect(resolveProviderEffortExtra(remapped, 'interactive')).toEqual({});
    const stale = { reasoning_effort: 'max', temperature: 0.5 };
    expect(stripStaleReasoningEffort(stale, remapped)).toBe(stale);
    expect(stripStaleReasoningEffort(stale, BUILT_IN('qwen3.6-27b'))).toEqual({ temperature: 0.5 });
    expect(stripStaleReasoningEffort(stale, BUILT_IN('glm-5.3'))).toBe(stale);
    expect(stripStaleReasoningEffort(stale, CUSTOM())).toBe(stale);
  });
});

describe('capEffortExtra & applyTurnEffortCap', () => {
  it('capEffortExtra is lower-only and never adds reasoning_effort when absent', () => {
    expect(capEffortExtra({ reasoning_effort: 'max', temperature: 0.6 }, 'high')).toEqual({ reasoning_effort: 'high', temperature: 0.6 });
    expect(capEffortExtra({ reasoning_effort: 'xhigh' }, 'high')).toEqual({ reasoning_effort: 'high' });
    expect(capEffortExtra({ reasoning_effort: 'high' }, 'high')).toEqual({ reasoning_effort: 'high' });
    expect(capEffortExtra({ reasoning_effort: 'low' }, 'high')).toEqual({ reasoning_effort: 'low' });
    const noParam = { max_tokens: 16_384 };
    expect(capEffortExtra(noParam, 'low')).toBe(noParam);
    expect(capEffortExtra(undefined, 'high')).toBeUndefined();
  });

  it('applyTurnEffortCap caps ordinary seats and NEVER caps supervisor seats', () => {
    const glm = BUILT_IN('glm-5.3');
    const qwen = BUILT_IN('qwen3.6-27b');
    const remapped = { ...qwen, model: 'glm-5', servingPlanOrig: { model: 'qwen3.6-27b' } };

    expect(applyTurnEffortCap({ reasoning_effort: 'max' }, glm, 'high', { isSupervisor: false })).toEqual({ reasoning_effort: 'high' });
    expect(applyTurnEffortCap(undefined, glm, 'high', { isSupervisor: false })).toBeUndefined();

    expect(applyTurnEffortCap({ reasoning_effort: 'max' }, glm, 'high', { isSupervisor: true })).toEqual({ reasoning_effort: 'max' });
    expect(applyTurnEffortCap({ reasoning_effort: 'high' }, glm, 'low', { role: 'project_supervisor' })).toEqual({ reasoning_effort: 'max' });
    expect(applyTurnEffortCap({ reasoning_effort: 'max' }, qwen, 'high', { role: 'supervisor' })).toEqual({ enable_thinking: true });

    // Unknown remapped plan leg: supervisor passes through untouched rather than being capped
    const stale = { reasoning_effort: 'max', temperature: 0.5 };
    expect(applyTurnEffortCap(stale, remapped, 'high', { isSupervisor: true })).toBe(stale);
    expect(applyTurnEffortCap(stale, remapped, 'high', { isSupervisor: false })).toEqual({ reasoning_effort: 'high', temperature: 0.5 });
  });
});

describe('effortPolicyShapeNote — Admin Model Roles Test provenance across all roles & tiers', () => {
  it('formats explicit policy provenance for supervisor, interactive, coding, fast, unsupported, latched, and no-effort seats', () => {
    expect(effortPolicyShapeNote(BUILT_IN('kimi-k3'), 'supervisor'))
      .toBe(' — effort policy (max, supervisor): reasoning_effort="max"');
    expect(effortPolicyShapeNote(BUILT_IN('qwen3.6-27b'), 'project_supervisor'))
      .toBe(' — effort policy (max, supervisor): enable_thinking=true');
    expect(effortPolicyShapeNote(BUILT_IN('glm-5.3'), 'chat_orchestrator'))
      .toBe(' — effort policy (interactive): reasoning_effort="high"');
    expect(effortPolicyShapeNote(CUSTOM(), 'chat_orchestrator', 'medium'))
      .toBe(' — effort policy (interactive): reasoning_effort="medium"');
    expect(effortPolicyShapeNote(CUSTOM({ reasoningEffort: 'unsupported' }), 'supervisor'))
      .toContain('endpoint is flagged reasoning_effort-unsupported');
    expect(effortPolicyShapeNote(CUSTOM(), 'chat_orchestrator', 'omit'))
      .toContain('endpoint latched reasoning_effort-omit');
    expect(effortPolicyShapeNote({ model: 'kimi-k2.6', label: 'Moonshot direct' }, 'supervisor'))
      .toContain('documents no reasoning_effort parameter');
    expect(effortPolicyShapeNote(CUSTOM(), 'chat_quick'))
      .toContain('fast tier (thinking off / no reasoning_effort)');
    expect(effortPolicyShapeNote(BUILT_IN('deepseek-flash'), 'utility'))
      .toBe(' — effort policy (fast): thinking={"type":"disabled"}');
    expect(effortPolicyShapeNote(BUILT_IN('glm-5.3'), 'coding_default'))
      .toBe(' — effort policy (max): reasoning_effort="max"');
    expect(effortPolicyShapeNote(BUILT_IN('glm-5.3'), null)).toBe('');
  });
});

describe('Wave 2 single-seam wiring pins', () => {
  const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  it('obsolete stacked effort modules are deleted and never imported by production code', () => {
    for (const deleted of [
      '../chat-agent/human-turn-effort.ts',
      './effort-cap.ts',
      './machine-firing-effort.ts',
      './supervisor-max-effort.ts',
    ]) {
      expect(fs.existsSync(path.join(__dirname, deleted))).toBe(false);
    }
    for (const src of [
      read('../chat-agent/chat-agent.service.ts'),
      read('./agent.ts'),
      read('./run-executor.ts'),
      read('../model-endpoints/model-roles.service.ts'),
    ]) {
      expect(src).not.toMatch(/(?:from|import\s*\()\s*['"][^'"]*(?:human-turn-effort|effort-cap|machine-firing-effort|supervisor-max-effort)['"]/);
    }
  });

  it('agent.ts routes initial provider + every failover leg through applyRunProviderExtras with explicit effort policy', () => {
    const src = read('./agent.ts');
    const sites = src.match(/applyRunProviderExtras\(/g) ?? [];
    expect(sites.length).toBeGreaterThanOrEqual(8);
    expect(src).toContain('applyEffortPolicy(');
    expect(src).toContain('resolvedEffortTier');
    expect(src).toContain('isSupervisorRun');
  });
});
