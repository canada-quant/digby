/**
 * Ticket 7a078b4d — test_model_role validation, seat-label synonym invariants,
 * and inline candidate hints (replaces opaque 400s with inline seat keys and
 * model-as-role hints).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => {}),
}));
jest.mock('../model-endpoints/model-endpoints.service', () => ({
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
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  ...jest.requireActual('../platform/loop-metrics.service'),
  countSeatFallbacksByRole: jest.fn(async () => ({})),
  recordLoopMetric: jest.fn(),
}));
jest.mock('../image-generate', () => ({
  __esModule: true,
  ...jest.requireActual('../image-generate'),
  probeImageGenerate: jest.fn(async () => ({ ok: true })),
}));

jest.mock('../model-endpoints/model-roles.service', () => ({
  __esModule: true,
  ...jest.requireActual('../model-endpoints/model-roles.service'),
  testModelRole: jest.fn(async (..._a: any[]): Promise<any> => ({ ok: true, target: 'kimi-k3', latencyMs: 321, detail: 'answered in 321 ms' })),
  updateModelRoles: jest.fn(),
}));

const redisStore = new Map<string, string>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean }) => { if (opts?.NX && redisStore.has(k)) return null; redisStore.set(k, v); return 'OK'; }),
    del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
  },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error { constructor(public statusCode: number, public message: string, public isOperational = true) { super(message); } },
}));
jest.mock('../feedback/ticket-dispatch.service', () => ({
  __esModule: true,
  drainOpenTicketsToLane: jest.fn(async () => ({ result: 'skipped' })),
  dispatchTicketToLane: jest.fn(async () => 'skipped'),
  releaseTicketDispatchClaim: jest.fn(async () => undefined),
}));

import { executeFleetOpsTool } from './fleet-ops-tools';
import * as rolesSvc from '../model-endpoints/model-roles.service';
import { normalizeRoleKey, ROLE_SYNONYMS, MODEL_ROLES } from '../model-endpoints/model-roles.service';

const makeCtx = (over: Record<string, any> = {}) => ({ sessionId: 'sup-1', userId: 'admin-1', ...over });
const deps = { platform: null, isAdmin: async (_u: string) => true };
const run = async (args: any, ctx = makeCtx()) => JSON.parse(await executeFleetOpsTool(ctx as any, 'test_model_role', args, deps as any));

beforeEach(() => {
  jest.clearAllMocks();
  redisStore.clear();
});

describe('7a078b4d layer 1 — seat-label synonym table invariants (real service code)', () => {
  it('ROLE_SYNONYMS entries (when present) target real seat keys and never collide with seat keys', () => {
    expect(normalizeRoleKey('nope')).toBeNull();
    expect(normalizeRoleKey('toString')).toBeNull();
    const seatKeys = new Set<string>(MODEL_ROLES.map((r) => r.key));
    for (const target of Object.values(ROLE_SYNONYMS)) expect(seatKeys.has(target)).toBe(true);
    expect(Object.keys(ROLE_SYNONYMS).every((k) => !seatKeys.has(k))).toBe(true);
  });
});

describe('7a078b4d layer 2 — test_model_role validation and candidate hints', () => {
  it('a genuinely unknown role is a real refusal that lists the seat keys inline — no dead end, no get_model_roles dependency', async () => {
    const r = await run({ role: 'not-a-seat' });
    expect(r).toMatchObject({ ok: false, reason: 'invalid', role: 'not-a-seat' });
    expect(r.message).toContain('the seat keys are: chat_orchestrator, chat_quick, supervisor');
    expect(r.message).not.toContain('get_model_roles lists the keys');
    expect(rolesSvc.testModelRole).not.toHaveBeenCalled();
  });

  it('a model-id-shaped input gets the candidate-form hint instead of a bare refusal', async () => {
    const r = await run({ role: 'deepseek-flash' });
    expect(r).toMatchObject({ ok: false, reason: 'invalid', role: 'deepseek-flash' });
    expect(r.message).toContain('is a MODEL id/spec, not a seat');
    expect(r.message).toContain("candidate:'deepseek-flash'");
  });

  it('unchanged paths: a direct seat key still works unhealed and the probe receipt shape is intact', async () => {
    const r = await run({ role: 'supervisor' });
    expect(r).toMatchObject({ ok: true, role: 'supervisor' });
    expect(r).not.toHaveProperty('healedFrom');
    expect(rolesSvc.testModelRole).toHaveBeenCalledWith('supervisor', undefined, undefined);
  });
});
