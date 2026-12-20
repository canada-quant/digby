/**
 * AGT-6 — the `test_model_role` agent tool knows the new GROUNDING seat.
 *
 * The tool resolves the seat key through the REAL model-roles service
 * (normalizeRoleKey / MODEL_ROLES), so `{role:'grounding'}` must reach
 * testModelRole('grounding') — not the "Unknown seat" refusal — and the tool's
 * description must name the seat and its probe shape. The probe itself
 * (screenshot + select_target) is pinned in model-roles.grounding.agt6.test.ts.
 *
 * Mock topology: the 7a078b4d suite's (the service's real boundary), minus the
 * infra-watch renderers this file does not load.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('../../crossmodel/model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: jest.fn(async () => null),
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    userPreferences: { findUnique: jest.fn(async () => null) },
    activity: { create: jest.fn(async () => ({})) },
  },
}));
jest.mock('../coding/coding-data.service', () => ({
  __esModule: true,
  resolveOneCodingPick: jest.fn(async () => null),
}));
jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  resolveProviderForRun: jest.fn(async () => { throw new Error('not under test'); }),
  seatServability: jest.fn(async () => ({ reason: null })),
}));
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  ...jest.requireActual('./loop-metrics.service'),
  countSeatFallbacksByRole: jest.fn(async () => ({})),
  recordLoopMetric: jest.fn(),
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error { constructor(public statusCode: number, public message: string, public isOperational = true) { super(message); } },
}));
jest.mock('../../crossmodel/model-endpoints/model-roles.service', () => ({
  __esModule: true,
  ...jest.requireActual('../../crossmodel/model-endpoints/model-roles.service'),
  testModelRole: jest.fn(async (..._a: any[]): Promise<any> => ({
    ok: true,
    target: 'built-in default (deepseek-flash)',
    latencyMs: 812,
    detail: 'grounding call shape OK (screenshot inline + select_target tool, non-streaming) — picked [1] "Red" — correct',
  })),
}));

import { executeFleetOpsTool, FLEET_OPS_TOOL_SCHEMA } from './fleet-ops-tools';
import * as rolesSvc from '../../crossmodel/model-endpoints/model-roles.service';

const ctx = { sessionId: 'sup-1', userId: 'admin-1' };
const deps = { platform: null, isAdmin: async (_u: string) => true };
const run = async (args: any) => JSON.parse(await executeFleetOpsTool(ctx as any, 'test_model_role', args, deps as any));

describe('test_model_role — the grounding seat (AGT-6)', () => {
  it("{role:'grounding'} is a real seat: it reaches testModelRole('grounding') and reports the probe's call shape", async () => {
    const r = await run({ role: 'grounding' });
    expect(rolesSvc.testModelRole).toHaveBeenCalledWith('grounding', undefined, undefined);
    expect(r).toMatchObject({ ok: true, tool: 'test_model_role', role: 'grounding', model: 'built-in default (deepseek-flash)', latencyMs: 812 });
    expect(r.callShape).toContain('select_target');
    expect(r.healedFrom).toBeUndefined();
  });

  it('a candidate model probes in place of the seat (nothing saved)', async () => {
    await run({ role: 'grounding', candidate: 'lab:ui-tars-7b' });
    expect(rolesSvc.testModelRole).toHaveBeenLastCalledWith('grounding', 'lab:ui-tars-7b', undefined);
  });

  it("an unknown role's refusal lists grounding among the seat keys", async () => {
    const r = await run({ role: 'grounder' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('grounding');
  });

  it('the tool description names the grounding seat and its probe shape (within its budget)', () => {
    const schema = (FLEET_OPS_TOOL_SCHEMA as any[]).find((t) => t.function.name === 'test_model_role');
    expect(schema.function.description).toContain('a screenshot + select_target call for grounding');
    expect(schema.function.description).toContain('grounding)');
    expect(schema.function.description.length).toBeLessThanOrEqual(849); // coding/tool-description-budget.json row
  });
});
