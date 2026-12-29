/**
 * model-endpoints.controller — ADMIN gating for the Digby Edge registry REST
 * surface. Every handler must 403 a non-admin (or missing) user BEFORE
 * touching the service, and let an ADMIN through. Service layer is mocked.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockService = {
  listEndpoints: jest.fn(async () => []),
  getEndpoint: jest.fn(async (..._a: any[]): Promise<any> => null),
  createEndpoint: jest.fn(async (x: any) => ({ id: 'e1', ...x })),
  updateEndpoint: jest.fn(async (id: string) => ({ id })),
  deleteEndpoint: jest.fn(async () => true),
  testEndpointConnection: jest.fn(async () => ({ ok: true, models: [] })),
  probeEndpointModels: jest.fn(async () => ({ ok: true, models: [] })),
};
jest.mock('./model-endpoints.service', () => mockService);

const mockRolesService = {
  listModelRoles: jest.fn(async () => []),
  listProviderKeyStatus: jest.fn(() => []),
  listBuiltInModelInfo: jest.fn(async () => []),
  listFixedChains: jest.fn(() => []),
  updateModelRoles: jest.fn(async () => []),
  testModelRole: jest.fn(async () => ({ ok: true, target: 't', latencyMs: 1 })),
};
jest.mock('./model-roles.service', () => mockRolesService);

// The verify handler's parse battery (2026-09-15). MUST be mocked: the real
// module eagerly imports model-roles.service's UNBOUNDED graph (error-handler
// → config/env, which process.exit(1)s in this env-less test process).
const mockVerifyEndpointModel = jest.fn(async (..._a: any[]): Promise<any> => ({ model: 'm', results: [] }));
jest.mock('./endpoint-verifier', () => ({
  __esModule: true,
  verifyEndpointModel: (...a: any[]) => mockVerifyEndpointModel(...a),
}));

// Auto pools (dynamic roster phase 1, 2026-10-03) — same admin gate; loaded lazily by the controller.
const poolsView = { pools: { quick: ['exampleorg:tt-qwen3.8-27b'] } };
const mockAutoPools = {
  getAutoPoolsConfig: jest.fn(async () => poolsView),
  resolveEffectivePools: jest.fn(async () => ({ quick: { role: 'quick', models: ['exampleorg:tt-qwen3.8-27b'], source: 'pool', dropped: [] } })),
  updateAutoPools: jest.fn(async () => poolsView),
  autoPoolsDisabled: jest.fn(() => false),
  POOL_ROLES: ['quick', 'lead', 'checker', 'colleague'],
  POOL_LABELS: { quick: 'Quick lane', lead: 'Lead', checker: 'Checker', colleague: 'Research colleagues' },
  POOL_SEATS: { quick: ['chat_quick'], lead: ['chat_orchestrator'], checker: ['double_checker'], colleague: ['double_checker', 'triple_checker'] },
  POOL_MAX_MODELS: 6,
};
jest.mock('./auto-pools.service', () => mockAutoPools);
const mockCatalog = { listChatModelCatalog: jest.fn(async () => [{ spec: 'exampleorg:tt-qwen3.8-27b' }]) };
jest.mock('./model-catalog', () => mockCatalog);
// roster 2026-10-06 C-1: the GET carries the auto-pick policy.
jest.mock('../platform/roster-policy', () => ({ __esModule: true, autoPickPolicy: jest.fn(async () => 'all') }));
// F2 (2026-10-06 late): the reflection council's frontier list + default — same admin gate; loaded lazily.
const councilView = { config: { models: ['exampleorg:api-xai-grok-5'] }, candidates: [{ spec: 'exampleorg:api-xai-grok-5', family: 'grok', tier: 'standard', priceIn: null, priceOut: null }], defaults: ['exampleorg:api-xai-grok-5'], source: 'admin', dropped: [] };
const mockCouncil = {
  resolveReflectionCouncil: jest.fn(async () => councilView),
  updateReflectionCouncil: jest.fn(async () => councilView.config),
  REFLECTION_COUNCIL_MAX: 3,
};
jest.mock('./reflection-council.service', () => mockCouncil);

import controller from './model-endpoints.controller';

const mkReq = (role?: string): any => ({
  user: role ? { id: 'u1', userId: 'u1', email: 'a@b.c', role } : undefined,
  params: { id: 'e1' },
  body: {},
});

const mkRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const next = jest.fn();

beforeEach(() => jest.clearAllMocks());

const handlers = ['list', 'create', 'update', 'remove', 'test', 'probe', 'verify', 'roles', 'updateRoles', 'testRole', 'autoPools', 'updateAutoPools', 'reflectionCouncil', 'updateReflectionCouncil'] as const;
const allServiceFns = () => [...Object.values(mockService), ...Object.values(mockRolesService), mockAutoPools.getAutoPoolsConfig, mockAutoPools.resolveEffectivePools, mockAutoPools.updateAutoPools, mockCatalog.listChatModelCatalog, mockVerifyEndpointModel, mockCouncil.resolveReflectionCouncil, mockCouncil.updateReflectionCouncil];

describe('admin gating', () => {
  for (const h of handlers) {
    it(`${h}: 403 for a non-admin, service never called`, async () => {
      const res = mkRes();
      await (controller as any)[h](mkReq('USER'), res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: 'Forbidden: admin access required' });
      expect(next).not.toHaveBeenCalled();
      for (const fn of allServiceFns()) expect(fn).not.toHaveBeenCalled();
    });

    it(`${h}: 403 when req.user is missing entirely`, async () => {
      const res = mkRes();
      await (controller as any)[h](mkReq(undefined), res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      for (const fn of allServiceFns()) expect(fn).not.toHaveBeenCalled();
    });
  }
});

describe('verify handler (per-model parse battery, 2026-09-15)', () => {
  const endpoint = { id: 'e1', label: 'nebius-b300', models: [{ id: 'Qwen/Qwen3-32B' }] };

  it('404s an unknown endpoint id — the verifier never runs', async () => {
    mockService.getEndpoint.mockResolvedValueOnce(null);
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { modelId: 'Qwen/Qwen3-32B' } };
    await (controller as any).verify(req, res, next);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Model endpoint not found' });
    expect(mockVerifyEndpointModel).not.toHaveBeenCalled();
  });

  it('400s a modelId that is not registered on the endpoint (and an empty one)', async () => {
    mockService.getEndpoint.mockResolvedValue(endpoint);
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { modelId: 'Qwen/Qwen3-Embedding-8B' } };
    await (controller as any).verify(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Model "Qwen/Qwen3-Embedding-8B" is not registered on endpoint "nebius-b300".' });
    expect(mockVerifyEndpointModel).not.toHaveBeenCalled();
    // An absent modelId 400s the same way (never builds a dangling spec).
    const res2 = mkRes();
    await (controller as any).verify({ ...mkReq('ADMIN'), body: {} }, res2, next);
    expect(res2.status).toHaveBeenCalledWith(400);
    expect(mockVerifyEndpointModel).not.toHaveBeenCalled();
  });

  it("runs the battery on '<label>:<modelId>' and returns the success envelope", async () => {
    mockService.getEndpoint.mockResolvedValue(endpoint);
    const battery = { model: 'nebius-b300:Qwen/Qwen3-32B', results: [{ shape: 'chat_stream', ok: true, latencyMs: 12 }] };
    mockVerifyEndpointModel.mockResolvedValueOnce(battery);
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { modelId: 'Qwen/Qwen3-32B' } };
    await (controller as any).verify(req, res, next);
    expect(mockService.getEndpoint).toHaveBeenCalledWith('e1');
    expect(mockVerifyEndpointModel).toHaveBeenCalledWith('nebius-b300:Qwen/Qwen3-32B');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: battery });
  });

  it('verifier errors (e.g. the AppError(400) for an unresolvable spec) flow to next(error)', async () => {
    mockService.getEndpoint.mockResolvedValue(endpoint);
    const err = new Error('does not resolve');
    mockVerifyEndpointModel.mockRejectedValueOnce(err);
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { modelId: 'Qwen/Qwen3-32B' } };
    await (controller as any).verify(req, res, next);
    expect(next).toHaveBeenCalledWith(err);
  });
});

describe('model roles handlers (ADMIN)', () => {
  it('roles returns the success envelope', async () => {
    const res = mkRes();
    await controller.roles(mkReq('ADMIN'), res, next);
    expect(mockRolesService.listModelRoles).toHaveBeenCalledWith('u1');
    // 2026-09-22: the envelope also carries the read-only model map (built-ins + fixed chains).
    // 2026-09-27 (audit E3 + review fixer): + the seat-governance flag — true by default
    // (observe-only); false only under the opt-in FRONTIER_SEATS_REFUSE=1.
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { roles: [], providerKeys: [], builtIns: [], chains: [], governance: { frontierSeatsAllowed: true } } });
  });

  it('roles attaches governance.sovereignStrictMode=true only when SOVEREIGN_STRICT_MODE=1', async () => {
    const prev = process.env.SOVEREIGN_STRICT_MODE;
    process.env.SOVEREIGN_STRICT_MODE = '1';
    try {
      const res = mkRes();
      await controller.roles(mkReq('ADMIN'), res, next);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: {
          roles: [],
          providerKeys: [],
          builtIns: [],
          chains: [],
          governance: { frontierSeatsAllowed: true, sovereignStrictMode: true },
        },
      });
    } finally {
      if (prev === undefined) delete process.env.SOVEREIGN_STRICT_MODE;
      else process.env.SOVEREIGN_STRICT_MODE = prev;
    }
  });

  it('updateRoles hands the body roles map to the service (09a03aef: plus the advisory save-warnings collector)', async () => {
    const res = mkRes();
    const req = mkReq('ADMIN');
    req.body = { roles: { coding_helper: 'my-ollama:qwen3:32b' } };
    await controller.updateRoles(req, res, next);
    expect(mockRolesService.updateModelRoles).toHaveBeenCalledWith({ coding_helper: 'my-ollama:qwen3:32b' }, 'u1', { fallbacks: {}, warnings: [] });
  });

  it('testRole passes role + candidate model through', async () => {
    const res = mkRes();
    const req = mkReq('ADMIN');
    req.body = { role: 'embeddings', model: 'my-ollama:nomic-embed' };
    await controller.testRole(req, res, next);
    expect(mockRolesService.testModelRole).toHaveBeenCalledWith('embeddings', 'my-ollama:nomic-embed', { fallback: false });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true, target: 't', latencyMs: 1 } });
  });
});

describe('ADMIN passes through', () => {
  it('list returns the success envelope', async () => {
    const res = mkRes();
    await controller.list(mkReq('ADMIN'), res, next);
    expect(mockService.listEndpoints).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { endpoints: [] } });
  });

  it('create returns 201 + the created endpoint', async () => {
    const res = mkRes();
    await controller.create(mkReq('ADMIN'), res, next);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockService.createEndpoint).toHaveBeenCalledTimes(1);
  });

  it('remove 404s when the id does not exist', async () => {
    mockService.deleteEndpoint.mockResolvedValueOnce(false);
    const res = mkRes();
    await controller.remove(mkReq('ADMIN'), res, next);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('probe passes the draft body through to the service', async () => {
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { baseUrl: 'http://x/v1', endpointId: 'e1' } };
    await controller.probe(req, res, next);
    expect(mockService.probeEndpointModels).toHaveBeenCalledWith({ baseUrl: 'http://x/v1', endpointId: 'e1' });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true, models: [] } });
  });

  it('service errors flow to next(error)', async () => {
    const err = new Error('boom');
    mockService.listEndpoints.mockRejectedValueOnce(err);
    const res = mkRes();
    await controller.list(mkReq('ADMIN'), res, next);
    expect(next).toHaveBeenCalledWith(err);
  });
});

describe('reflection council (F2, owner 2026-10-06 late)', () => {
  it('GET returns the frontier candidates, the stored list, the effective default and the run bounds', async () => {
    const res = mkRes();
    await (controller as any).reflectionCouncil(mkReq('ADMIN'), res, next);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ config: councilView.config, defaults: ['exampleorg:api-xai-grok-5'], source: 'admin', maxModels: 3, disabled: false, maxPerRun: 2, sessionDailyCap: 6 });
    expect(mockCouncil.resolveReflectionCouncil).toHaveBeenCalledWith([{ spec: 'exampleorg:tt-qwen3.8-27b' }]);
  });
  it('PUT passes the list, the admin id and the catalog; a refused save flows to next(error)', async () => {
    const res = mkRes();
    await (controller as any).updateReflectionCouncil({ ...mkReq('ADMIN'), body: { models: ['exampleorg:api-xai-grok-5'] } }, res, next);
    expect(mockCouncil.updateReflectionCouncil).toHaveBeenCalledWith(['exampleorg:api-xai-grok-5'], 'u1', [{ spec: 'exampleorg:tt-qwen3.8-27b' }]);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, data: { defaults: ['exampleorg:api-xai-grok-5'] } });
    const err = Object.assign(new Error('Reflection council not saved: glm-5.3: not a frontier-class model'), { statusCode: 400 });
    mockCouncil.updateReflectionCouncil.mockRejectedValueOnce(err);
    await (controller as any).updateReflectionCouncil({ ...mkReq('ADMIN'), body: { models: ['glm-5.3'] } }, mkRes(), next);
    expect(next).toHaveBeenCalledWith(err);
  });
});

describe('auto pools (dynamic roster phase 1, 2026-10-03)', () => {
  it('GET returns the stored + effective pools, the catalog and the role table', async () => {
    const res = mkRes();
    await (controller as any).autoPools(mkReq('ADMIN'), res, next);
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ config: poolsView, catalog: [{ spec: 'exampleorg:tt-qwen3.8-27b' }], maxModels: 6, disabled: false, autoPickPolicy: 'all' });
    expect(body.data.roles.map((r: any) => r.role)).toEqual(['quick', 'lead', 'checker', 'colleague']);
    expect(body.data.effective.quick.source).toBe('pool');
  });
  it('PUT passes the pools patch, the admin id and the catalog to the service', async () => {
    const res = mkRes();
    const req = { ...mkReq('ADMIN'), body: { pools: { quick: ['exampleorg:tt-qwen3.8-27b'] } } };
    await (controller as any).updateAutoPools(req, res, next);
    expect(mockAutoPools.updateAutoPools).toHaveBeenCalledWith({ quick: ['exampleorg:tt-qwen3.8-27b'] }, 'u1', [{ spec: 'exampleorg:tt-qwen3.8-27b' }]);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, data: { config: poolsView } });
  });
  it('a refused save (AppError 400) flows to next(error)', async () => {
    const err = Object.assign(new Error('Auto pools not saved: …'), { statusCode: 400 });
    mockAutoPools.updateAutoPools.mockRejectedValueOnce(err);
    const res = mkRes();
    await (controller as any).updateAutoPools({ ...mkReq('ADMIN'), body: { pools: { lead: ['x'] } } }, res, next);
    expect(next).toHaveBeenCalledWith(err);
  });
});
