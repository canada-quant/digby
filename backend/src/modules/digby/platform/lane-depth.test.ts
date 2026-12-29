/**
 * platform/lane-depth.ts — pure, decision-free lane & preset helpers:
 *   - laneToPreset / ranLaneOf / ttftLaneStamp
 *   - standardLaneThinkingBudget + STANDARD_LANE_THINKING_BUDGET_DISABLED
 *   - laneCheckerModel (checker pool family selection) + LANE_CHECKER_POOL_DISABLED
 *   - checkerMaterialLabel (material vs nothing_material readout)
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  laneCheckerPoolDisabled,
  laneToPreset,
  standardLaneThinkingBudget,
  ranLaneOf,
  ttftLaneStamp,
  laneCheckerModel,
  checkerMaterialLabel,
} from './lane-depth';
import { presetPlan } from '../chat-agent/depth-wiring';

const ENV_KEYS = ['LANE_CHECKER_POOL_DISABLED', 'STANDARD_LANE_THINKING_BUDGET_DISABLED'];
beforeEach(() => { for (const k of ENV_KEYS) delete process.env[k]; });

describe('lane ⇄ preset aliases & ranLaneOf', () => {
  it('maps lanes to presets and resolves ranLaneOf', () => {
    expect(laneToPreset('quick')).toBe('single_thinking');
    expect(laneToPreset('standard')).toBe('single_thinking');
    expect(laneToPreset('checked')).toBe('thinking');
    expect(laneToPreset('research')).toBe('deep_research');
    expect(ranLaneOf(presetPlan('thinking'))).toBe('checked');
    expect(ranLaneOf(presetPlan('single_thinking'))).toBe('standard');
    expect(ranLaneOf(presetPlan('deep_research'))).toBe('research');
    expect(ranLaneOf({ ...presetPlan('single_thinking'), lane: 'quick' })).toBe('quick');
  });

  it('ttftLaneStamp stamps plan lane when set and preset alias otherwise', () => {
    expect(ttftLaneStamp({ ...presetPlan('single_thinking'), lane: 'quick' })).toEqual({ lane: 'quick', ranLane: 'quick', laneSource: 'plan' });
    expect(ttftLaneStamp(presetPlan('single_thinking'))).toEqual({ lane: 'standard', ranLane: 'standard', laneSource: 'preset' });
    expect(ttftLaneStamp(presetPlan('thinking'))).toEqual({ lane: 'checked', ranLane: 'checked', laneSource: 'preset' });
    expect(ttftLaneStamp(presetPlan('deep_research'))).toEqual({ lane: 'research', ranLane: 'research', laneSource: 'preset' });
  });
});

describe('laneCheckerModel & LANE_CHECKER_POOL_DISABLED', () => {
  it('keeps the seat when pool follows seats; picks first usable model of another family from admin pool', () => {
    const card = (spec: string, family: string, servable = true) => [spec, { spec, family, servable, vision: true } as any] as const;
    const catalog = new Map([card('glm-5.3', 'glm'), card('cql:glm-x', 'glm'), card('cql:dead-ds', 'deepseek', false), card('cql:kimi', 'kimi')]);
    const familyOf = (s: string) => (s.includes('glm') ? 'glm' : s.includes('kimi') ? 'kimi' : 'other');
    expect(laneCheckerModel({ pool: { models: ['cql:kimi'], source: 'seats' }, catalog, lead: 'glm-5.3', seat: 'deepseek-flash', familyOf }).spec).toBe('deepseek-flash');
    expect(laneCheckerModel({ pool: { models: ['cql:glm-x', 'cql:dead-ds', 'cql:kimi'], source: 'pool' }, catalog, lead: 'glm-5.3', seat: 'deepseek-flash', familyOf })).toMatchObject({ spec: 'cql:kimi' });
    expect(laneCheckerModel({ pool: { models: ['cql:dead-ds'], source: 'pool' }, catalog, lead: 'glm-5.3', seat: 'deepseek-flash', familyOf }).spec).toBe('deepseek-flash');
    expect(laneCheckerPoolDisabled()).toBe(false);
    process.env.LANE_CHECKER_POOL_DISABLED = '1';
    expect(laneCheckerPoolDisabled()).toBe(true);
  });
});

describe('standardLaneThinkingBudget', () => {
  it('enables thinking budget only for lane standard on single_thinking unless disabled', () => {
    expect(standardLaneThinkingBudget({ lane: 'standard', preset: 'single_thinking' })).toBe(true);
    expect(standardLaneThinkingBudget({ lane: 'quick', preset: 'single_thinking' })).toBe(false);
    expect(standardLaneThinkingBudget({ lane: 'checked', preset: 'thinking' })).toBe(false);
    expect(standardLaneThinkingBudget({ preset: 'single_thinking' })).toBe(false);
    expect(standardLaneThinkingBudget(null)).toBe(false);
    process.env.STANDARD_LANE_THINKING_BUDGET_DISABLED = '1';
    expect(standardLaneThinkingBudget({ lane: 'standard', preset: 'single_thinking' })).toBe(false);
  });
});

describe('checkerMaterialLabel', () => {
  const ran = (check: unknown, extra: Record<string, unknown> = {}) => ({ depth: { plan: { preset: 'thinking', spawnChecker: true }, facts: { checkerSpawned: true } }, check, ...extra });
  it('labels only turns where a checker ran: checked ⇒ nothing_material, disagreed ⇒ material, updated reads contradicts', () => {
    expect(checkerMaterialLabel({ depth: { plan: { spawnChecker: false }, facts: { checkerSpawned: false } }, check: { state: 'updated', verdict: { contradicts: true } } })).toBeNull();
    expect(checkerMaterialLabel(ran({ state: 'checked' }))).toBe('nothing_material');
    expect(checkerMaterialLabel(ran({ state: 'disagreed' }))).toBe('material');
    expect(checkerMaterialLabel(ran({ state: 'updated', verdict: { material: true, source: 'diff', contradicts: true } }))).toBe('material');
    expect(checkerMaterialLabel(ran({ state: 'updated', verdict: { material: false, source: 'diff', contradicts: false } }))).toBe('nothing_material');
    expect(checkerMaterialLabel(ran({ state: 'interrupted' }))).toBeNull();
    expect(checkerMaterialLabel(null)).toBeNull();
  });

  it('re-reads kept previous content through the injected contradiction diff when verdict lacks contradicts', () => {
    const contradicts = jest.fn((prev: string, next: string) => prev !== next);
    const row = ran({ state: 'updated', verdict: { material: true, source: 'diff' } }, { revision: { previousContent: 'A' } });
    expect(checkerMaterialLabel(row, 'B', contradicts)).toBe('material');
    expect(checkerMaterialLabel(row, 'A', contradicts)).toBe('nothing_material');
    expect(checkerMaterialLabel(row, 'B')).toBeNull();
    expect(checkerMaterialLabel(ran({ state: 'updated', verdict: { material: true, source: 'fallback' } }))).toBeNull();
  });
});
