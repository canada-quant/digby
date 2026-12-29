/**
 * audit 2026-10-08 W4-1b / W4-1c — lane-depth.ts latency pieces:
 *   - ttftLaneStamp: stamps the lane for ux_ttft rows (plan.lane when set, else preset alias);
 *   - standardLaneThinkingBudget: a harness-set Standard lane (lane:'standard', preset:'single_thinking')
 *     runs the 'thinking' BUDGET (8 steps / 480 s) with its checker still off.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { ttftLaneStamp, standardLaneThinkingBudget } from './lane-depth';
import { chatProfile } from '../coding/agent-profiles';
import type { DepthPlan } from '../chat-agent/depth-wiring';

const preset = (p: DepthPlan['preset'], spawnChecker: boolean, lane?: DepthPlan['lane']): DepthPlan =>
  ({ preset: p, spawnChecker, checkerWaitMs: 0, leadEffort: 'high', council: 'none', source: 'preset', reason: 'preset', ...(lane ? { lane } : {}) } as DepthPlan);

describe('W4-1b — ttftLaneStamp keys every human turn by plan lane or preset alias', () => {
  it('uses plan.lane when set and preset alias otherwise', () => {
    expect(ttftLaneStamp(preset('single_thinking', false, 'quick'))).toEqual({ lane: 'quick', ranLane: 'quick', laneSource: 'plan' });
    expect(ttftLaneStamp(preset('single_thinking', false, 'standard'))).toEqual({ lane: 'standard', ranLane: 'standard', laneSource: 'plan' });
    expect(ttftLaneStamp(preset('deep_research', false))).toEqual({ lane: 'research', ranLane: 'research', laneSource: 'preset' });
    expect(ttftLaneStamp(preset('single_thinking', false))).toEqual({ lane: 'standard', ranLane: 'standard', laneSource: 'preset' });
    expect(ttftLaneStamp(preset('thinking', true))).toEqual({ lane: 'checked', ranLane: 'checked', laneSource: 'preset' });
  });
});

describe('W4-1c — a harness-set Standard lane runs the thinking BUDGET, checker still off', () => {
  afterEach(() => { delete process.env.STANDARD_LANE_THINKING_BUDGET_DISABLED; });
  const standardPlan = preset('single_thinking', false, 'standard');

  it('a standard-lane single_thinking plan gets the thinking budget (8 steps / 480 s)', () => {
    expect(standardLaneThinkingBudget(standardPlan)).toBe(true);
    const profile = chatProfile(standardLaneThinkingBudget(standardPlan) ? 'thinking' : 'single_thinking', false);
    expect(profile).toMatchObject({ maxSteps: 8, runDeadlineMs: 480_000, contextCharBudget: 100_000 });
    expect([176_000, 260_000, 284_000, 262_000, 259_000, 289_000].every((ms) => ms < profile.runDeadlineMs!)).toBe(true);
  });

  it('the Quick lane, a checked lane and a bare preset never do', () => {
    expect(standardLaneThinkingBudget(preset('single_thinking', false, 'quick'))).toBe(false);
    expect(standardLaneThinkingBudget(preset('thinking', true, 'checked'))).toBe(false);
    expect(standardLaneThinkingBudget(preset('single_thinking', false))).toBe(false);
    expect(standardLaneThinkingBudget(null)).toBe(false);
  });

  it('STANDARD_LANE_THINKING_BUDGET_DISABLED=1 restores the Level 1 budget', () => {
    process.env.STANDARD_LANE_THINKING_BUDGET_DISABLED = '1';
    expect(standardLaneThinkingBudget(standardPlan)).toBe(false);
  });
});
