jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  getRedisClient: jest.fn(() => null),
}));
jest.mock('../imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn(), isOnline: jest.fn(() => false) },
}));
jest.mock('../imessage/imessage.service', () => ({
  listAgents: jest.fn(async () => []),
  agentDisplayName: jest.fn((a: any) => a?.label || 'Mac'),
}));

import {
  INTERACTIVE_NATIVE_MAX_STEPS,
  NATIVE_MAC_EXTRA_TOOLS,
  NATIVE_MAC_INPUT_ACTIONS,
  withNativeMacTools,
  populateNativeMacActionFields,
  isMajorPlanChange,
  verifyDoneClaim,
  BusyScreenThrottle,
} from './native-mac-tools';
import { parseGroundingAnswer } from './grounding';
import { COMPUTER_TOOLS } from './computer-loop';
import type { ComputerAction } from './types';

describe('Digby Live Phase 4 — native-mac-tools & local VLM grounding', () => {
  it('keeps legacy COMPUTER_TOOLS untouched while appending rich native macOS tools when offered', () => {
    const legacyNames = COMPUTER_TOOLS.map((t) => t.name);
    expect(legacyNames).not.toContain('drag');
    expect(legacyNames).not.toContain('annotate');

    const off = withNativeMacTools(COMPUTER_TOOLS, false);
    expect(off).toBe(COMPUTER_TOOLS);

    const on = withNativeMacTools(COMPUTER_TOOLS, true);
    const names = on.map((t) => t.name);
    for (const extra of NATIVE_MAC_EXTRA_TOOLS.map((t) => t.name)) {
      expect(names).toContain(extra);
    }
    expect(INTERACTIVE_NATIVE_MAX_STEPS).toBe(40);
    expect(NATIVE_MAC_INPUT_ACTIONS.has('drag')).toBe(true);
    expect(NATIVE_MAC_INPUT_ACTIONS.has('annotate')).toBe(false);
    expect(NATIVE_MAC_INPUT_ACTIONS.has('show_numbers')).toBe(false);
  });

  it('populates native macOS action fields defensively', () => {
    const drag: ComputerAction = { name: 'drag', x: 10, y: 20 };
    populateNativeMacActionFields(drag, { toX: 300, toY: 400, mode: 'drive' });
    expect(drag.toX).toBe(300);
    expect(drag.toY).toBe(400);
    expect(drag.mode).toBe('drive');

    const ann: ComputerAction = { name: 'annotate', x: 10, y: 20 };
    populateNativeMacActionFields(ann, {
      op: 'arrow',
      id: 'mark-1',
      toX: 80,
      toY: 90,
      text: 'Click here',
      ttlSeconds: 12,
    });
    expect(ann).toMatchObject({
      op: 'arrow',
      annotationId: 'mark-1',
      x: 10,
      y: 20,
      toX: 80,
      toY: 90,
      text: 'Click here',
      ttlSeconds: 12,
    });

    const nums: ComputerAction = { name: 'show_numbers' };
    populateNativeMacActionFields(nums, { ttlSeconds: 20 });
    expect(nums.ttlSeconds).toBe(20);
  });

  it('detects mid-batch stale-plan changes on frontmost app switch or >=35% pixel shift', () => {
    expect(isMajorPlanChange({ prevApp: 'Safari', nextApp: 'Terminal', diffPercent: 5 })).toBe(true);
    expect(isMajorPlanChange({ prevApp: 'Safari', nextApp: 'Safari', diffPercent: 42 })).toBe(true);
    expect(isMajorPlanChange({ prevApp: 'Safari', nextApp: 'Safari', diffPercent: 12 })).toBe(false);
  });

  it('verifyDoneClaim catches hollow success after a failed input action while allowing honest failure reports', () => {
    const hollow = verifyDoneClaim({
      message: 'All done! I saved the document.',
      observeOnly: false,
      inputActionsAttempted: 2,
      inputActionsSucceeded: 1,
      lastInputFailed: true,
      lastInputError: 'TOCTOU_DRIFT: pixels changed',
    });
    expect(hollow.accepted).toBe(false);
    expect(hollow.nudge).toContain('TOCTOU_DRIFT');

    const honest = verifyDoneClaim({
      message: 'Could not save the document because the target moved.',
      observeOnly: false,
      inputActionsAttempted: 2,
      inputActionsSucceeded: 1,
      lastInputFailed: true,
      lastInputError: 'TOCTOU_DRIFT',
    });
    expect(honest.accepted).toBe(true);

    const observe = verifyDoneClaim({
      message: 'Screen shows Safari.',
      observeOnly: true,
      inputActionsAttempted: 0,
      inputActionsSucceeded: 0,
      lastInputFailed: true,
    });
    expect(observe.accepted).toBe(true);
  });

  it('BusyScreenThrottle identifies repeating animated noise with unchanged AX context', () => {
    const t = new BusyScreenThrottle(6.0);
    expect(t.observe({ app: 'Safari', axSignature: 'ax-1', diffPercent: 2.0 }).isAnimatedNoise).toBe(false);
    expect(t.observe({ app: 'Safari', axSignature: 'ax-1', diffPercent: 3.1 }).isAnimatedNoise).toBe(false);
    expect(t.observe({ app: 'Safari', axSignature: 'ax-1', diffPercent: 1.8 }).isAnimatedNoise).toBe(true);
    // Real UI change resets streak
    expect(t.observe({ app: 'Safari', axSignature: 'ax-2', diffPercent: 2.0 }).isAnimatedNoise).toBe(false);
  });

  it('parseGroundingAnswer parses raw JSON not_found and point replies from local VLMs', () => {
    const notFound = parseGroundingAnswer(
      { functionCalls: [], text: '{"not_found": true, "reason": "Submit button is below the fold"}', model: 'qwen3-vl-2b' },
      null,
      { width: 1440, height: 900 },
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error).toContain('below the fold');

    const point = parseGroundingAnswer(
      { functionCalls: [], text: 'Here is the target: {"x": 512, "y": 310, "reason": "blue Save button"}', model: 'qwen3-vl-2b' },
      null,
      { width: 1440, height: 900 },
    );
    expect(point).toMatchObject({ ok: true, kind: 'point', x: 512, y: 310 });
  });
});
