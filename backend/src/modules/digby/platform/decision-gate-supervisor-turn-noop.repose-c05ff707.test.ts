/**
 * REPLAY — ticket c05ff707 (decision-gate lifecycle re-pose of supervisor_turn_noop).
 *
 * Pins the re-pose decision retiring supervisor_turn_noop in PURPOSE_RETIRED,
 * PURPOSE_ACT_CAPS, and DECISION_ROLE_REGISTRY (tier 3, lifecycle 'retire')
 * because the deterministic material-change wake gate already owns the sweep
 * and drain sites.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: null }));
jest.mock('./supervisor.service', () => ({
  __esModule: true,
  classifySupervisorNote: jest.fn(() => 'supervisor_noop'),
}));
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { WAKE_PARKED: 'wake_parked', DECISION_GATE: 'decision_gate' },
}));

import {
  PURPOSE_ACT_CAPS,
  PURPOSE_RETIRED,
  actCapLiftEnv,
  capDecisionMode,
  envDecisionMode,
  purposeActCap,
  purposeRetired,
  retireLiftEnv,
} from './decision-gate-modes';
import { DECISION_ROLE_REGISTRY, decisionRegistryRow } from './decision-gate-registry';
import { emptyRolloutState, planLifecycle } from './decision-gate-rollout';
import { decisionModeWithSource } from './decision-gate';
import {
  SUPERVISOR_TURN_NOOP_PURPOSE,
  SUPERVISOR_TURN_NOOP_QUESTION,
  buildSupervisorTurnNoopRequest,
  supervisorTurnNoopActive,
  supervisorTurnNoopConsulted,
  type TurnNoopTargetFacts,
} from './supervisor-turn-noop';
import { deriveMachineRunActual, PURPOSE_QUESTION } from './decision-outcome-labels';

const ENV = [
  'DECISION_GATE_DISABLED',
  'DECISION_GATE_MODE_SUPERVISOR_TURN_NOOP',
  'DECISION_GATE_DEFAULT_MODE',
  'DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED',
  'DECISION_GATE_SUPERVISOR_TURN_NOOP_ACT_CAP_DISABLED',
  'SUPERVISOR_WAKE_LEDGER_IN_TEST',
  'SUPERVISOR_MATERIAL_GATE_DISABLED',
  'SUPERVISOR_MATERIAL_GATE_SHADOW',
];
beforeEach(() => { for (const k of ENV) delete process.env[k]; });
afterEach(() => { for (const k of ENV) delete process.env[k]; });

const FACTS: TurnNoopTargetFacts = {
  target: 'fleet supervisor chat',
  projectId: null,
  notes7d: 12,
  noopRate7d: 0.75,
  actionRate7d: 0.25,
  consecutiveNoops: 3,
  lastActionAgoMin: 90,
  lastNotes: [
    { kind: 'supervisor_noop', head: 'WAKE: no-op — board unchanged', ageMin: 20 },
    { kind: 'supervisor_action', head: 'STEER: lane resumed', ageMin: 75 },
  ],
  noteTexts: ['WAKE: no-op — board unchanged', 'STEER: lane resumed'],
  board: { openDirectives: 2, lanesRunning: 1, pendingHookEvents: 0, openOwnerAsks: 1, userRowsWaiting: 0 },
};

describe('c05ff707 — supervisor_turn_noop is RETIRED on re-pose', () => {
  it('PURPOSE_RETIRED names it with the ticket id and measured why; purposeRetired true; lift env is DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED', () => {
    expect(PURPOSE_RETIRED).toHaveProperty('supervisor_turn_noop');
    expect(PURPOSE_RETIRED.supervisor_turn_noop).toMatchObject({ since: '2026-12-24', why: expect.stringMatching(/c05ff707/) });
    expect(PURPOSE_RETIRED.supervisor_turn_noop!.why).toMatch(/material-change wake gate/);
    expect(PURPOSE_RETIRED.supervisor_turn_noop!.why).toMatch(/AUROC 0\.596/);
    expect(purposeRetired('supervisor_turn_noop')).toBe(true);
    expect(retireLiftEnv('supervisor_turn_noop')).toBe('DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED');
    expect(purposeRetired('tool_intent')).toBe(true);
    expect(purposeRetired('checker_route')).toBe(true);
    expect(purposeRetired('wake_triage')).toBe(false);
  });

  it('bare default mode is off (source retired_default); explicit env governs; lift env restores default', () => {
    expect(envDecisionMode('supervisor_turn_noop')).toEqual({ mode: 'off', source: 'retired_default' });
    process.env.DECISION_GATE_MODE_SUPERVISOR_TURN_NOOP = 'shadow';
    expect(envDecisionMode('supervisor_turn_noop')).toEqual({ mode: 'shadow', source: 'env_purpose' });
    delete process.env.DECISION_GATE_MODE_SUPERVISOR_TURN_NOOP;
    process.env.DECISION_GATE_DEFAULT_MODE = 'shadow';
    expect(envDecisionMode('supervisor_turn_noop')).toEqual({ mode: 'shadow', source: 'env_default' });
    delete process.env.DECISION_GATE_DEFAULT_MODE;
    process.env.DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED = '1';
    expect(purposeRetired('supervisor_turn_noop')).toBe(false);
    expect(envDecisionMode('supervisor_turn_noop').source).toBe('default');
  });

  it('act is refused in code: act-capped in PURPOSE_ACT_CAPS and lifted under its cap env', () => {
    expect(PURPOSE_ACT_CAPS).toHaveProperty('supervisor_turn_noop');
    expect(purposeActCap('supervisor_turn_noop')).toMatchObject({
      since: '2026-12-24',
      liftEnv: 'DECISION_GATE_SUPERVISOR_TURN_NOOP_ACT_CAP_DISABLED',
      why: expect.stringMatching(/c05ff707/),
    });
    expect(actCapLiftEnv('supervisor_turn_noop')).toBe('DECISION_GATE_SUPERVISOR_TURN_NOOP_ACT_CAP_DISABLED');
    expect(capDecisionMode('supervisor_turn_noop', { mode: 'act', source: 'store' })).toEqual({ mode: 'shadow', source: 'registry_cap' });
    expect(capDecisionMode('supervisor_turn_noop', { mode: 'off', source: 'store' })).toEqual({ mode: 'off', source: 'store' });
    process.env.DECISION_GATE_SUPERVISOR_TURN_NOOP_ACT_CAP_DISABLED = '1';
    expect(capDecisionMode('supervisor_turn_noop', { mode: 'act', source: 'store' })).toEqual({ mode: 'act', source: 'store' });
  });

  it('registry row carries lifecycle retire at tier 3 and joins retired', () => {
    const spec = DECISION_ROLE_REGISTRY.supervisor_turn_noop;
    expect(spec.lifecycle).toMatchObject({ decision: 'retire', why: expect.stringMatching(/material-change wake gate/) });
    expect(spec.lifecycle!.why).toMatch(/DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED/);
    expect(spec.tier).toBe(3);
    expect(spec.actDoes).toMatch(/nothing/);
    expect(spec.killSwitches.join(' ')).toContain('DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED');

    const row = decisionRegistryRow('supervisor_turn_noop');
    expect(row.retired).toMatchObject({ since: '2026-12-24', liftEnv: 'DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED', active: true });
    expect(row.lifecycle?.decision).toBe('retire');
    expect(row.actCap?.active).toBe(true);
  });

  it('lift env clears the retirement row join', () => {
    process.env.DECISION_GATE_SUPERVISOR_TURN_NOOP_RETIRE_LIFTED = '1';
    expect(decisionRegistryRow('supervisor_turn_noop').retired?.active).toBe(false);
  });

  it('request state contains only aggregates/heads (never ledger diff) and harness label is mutating platform tool call', () => {
    const req = buildSupervisorTurnNoopRequest({
      origin: 'sweep',
      facts: FACTS,
      pending: [{ id: 'p1', eventType: 'lane_report', sourceChatId: 'c9', depth: 1, text: 'lane 7 finished the audit and filed a ticket' }],
      now: Date.parse('2026-12-24T10:00:00Z'),
    });
    const keys = Object.keys(req.state).sort();
    expect(keys).toEqual([
      'any_pending_alarm', 'board', 'last_notes', 'origin', 'pending', 'pending_input_is_new_vs_last_notes',
      'pending_inputs', 'pending_inputs_shown', 'target', 'target_action_rate_7d', 'target_consecutive_noops',
      'target_last_action_min_ago', 'target_noop_rate_7d', 'target_notes_7d',
    ]);
    expect(keys.some((k) => /ledger|diff|material/i.test(k))).toBe(false);
    expect(PURPOSE_QUESTION.supervisor_turn_noop).toBe(SUPERVISOR_TURN_NOOP_QUESTION);
    expect(deriveMachineRunActual('supervisor_turn_noop', { toolNames: ['send_chat_message'], noteKind: 'supervisor_noop' })).toBe(true);
    expect(deriveMachineRunActual('supervisor_turn_noop', { toolNames: ['get_chat_status'], noteKind: 'supervisor_action' })).toBe(false);
  });

  it('real resolution chain reads off (retired_default) and consult no-ops', () => {
    expect(decisionModeWithSource('supervisor_turn_noop')).toEqual({ mode: 'off', source: 'retired_default' });
    expect(supervisorTurnNoopConsulted()).toBe(false);
    expect(supervisorTurnNoopActive()).toBe(false);
    expect(SUPERVISOR_TURN_NOOP_PURPOSE).toBe('supervisor_turn_noop');
    process.env.SUPERVISOR_WAKE_LEDGER_IN_TEST = '1';
    expect(purposeActCap('supervisor_turn_noop')).toMatchObject({ liftEnv: 'SUPERVISOR_MATERIAL_GATE_DISABLED' });
  });

  it('planLifecycle never plans it while off, skips same-partition hand restore, and evaluates new partitions afresh', () => {
    const NOW = new Date('2026-12-24T10:00:00Z');
    const stamp = (partition: string): any => ({
      ready: false,
      at: new Date(NOW.getTime() - 3_600_000).toISOString(),
      backend: 'TypeSafe Jev (jev-1.13.0)',
      backendSpec: 'jev',
      metrics: { n: 259, days: 13.848947164351852, auroc: 0.595541990381058, accuracy: 0.5907335907335908 },
      reasons: [],
      windowDays: 14,
      partition,
    });
    const view = (over: Partial<any> = {}): any => ({
      purpose: 'supervisor_turn_noop', label: 'supervisor_turn_noop', description: '', storeMode: 'off', envMode: 'off',
      effective: 'off', effectiveSource: 'retired_default', readiness: null, admission: { admitted: false }, ...over,
    });
    const modes = (v: any): any => ({ purposes: [v], gateDisabled: false, admissionDisabled: false });
    const parkedState = {
      ...emptyRolloutState(),
      lifecycle: {
        supervisor_turn_noop: {
          rule: 'non_converging' as const,
          at: '2026-12-24T07:31:57.678Z',
          from: 'shadow',
          detail: 'non-converging — AUROC 0.596 < 0.6 on n=259 labels over 13.8 d, 106 errors (accuracy 59.1 %)',
          partition: '72b2f99d3791',
          ticketId: 'c05ff707-5200-4e6e-9991-52b815db65b6',
          n: 259,
          errors: 106,
        },
      },
    };

    const off = planLifecycle({ now: NOW, modes: modes(view()), stamp: { supervisor_turn_noop: stamp('72b2f99d3791') }, state: parkedState });
    expect(off.retire).toEqual([]);
    expect(off.skipped).toEqual([]);

    const restored = planLifecycle({
      now: NOW,
      modes: modes(view({ effective: 'shadow', storeMode: 'shadow', effectiveSource: 'env_purpose' })),
      stamp: { supervisor_turn_noop: stamp('72b2f99d3791') },
      state: parkedState,
    });
    expect(restored.retire).toEqual([]);
    expect(restored.skipped[0]).toMatchObject({
      purpose: 'supervisor_turn_noop',
      reason: expect.stringMatching(/restored by hand after the lifecycle non_converging retirement .* — not retired again for the same question/),
    });

    const reposed = planLifecycle({
      now: NOW,
      modes: modes(view({ effective: 'shadow', storeMode: 'shadow', effectiveSource: 'env_purpose' })),
      stamp: { supervisor_turn_noop: stamp('000000000001') },
      state: parkedState,
    });
    expect(reposed.retire.map(r => [r.purpose, r.rule])).toEqual([['supervisor_turn_noop', 'non_converging']]);
    expect(reposed.retire[0].metrics).toMatchObject({ n: 259, errors: 106, partition: '000000000001' });
  });
});
