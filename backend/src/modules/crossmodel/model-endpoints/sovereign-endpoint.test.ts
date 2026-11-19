/**
 * Boot-time registration of the env-defined self-hosted endpoints (roadmap
 * SEC-2): create when missing, append new model ids, never rewrite an admin's
 * edits, and do nothing outside the sovereign profile.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockFindFirst = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { modelEndpoint: { findFirst: (...a: any[]) => mockFindFirst(...a) } },
}));

const mockCreate = jest.fn(async (..._a: any[]) => ({}));
const mockUpdate = jest.fn(async (..._a: any[]) => ({}));
jest.mock('./model-endpoints.service', () => ({
  __esModule: true,
  createEndpoint: (...a: any[]) => mockCreate(...a),
  updateEndpoint: (...a: any[]) => mockUpdate(...a),
  normalizeBaseUrl: (u: string) => String(u).replace(/\/+$/, ''),
}));

const mockClearRoleCache = jest.fn();
jest.mock('./model-roles.service', () => ({
  __esModule: true,
  clearModelRoleCache: () => mockClearRoleCache(),
}));

import { ensureSovereignEndpoints } from './sovereign-endpoint';
import { buildSovereignPlan } from './sovereign-plan';

const ENV = {
  SOVEREIGN_BASE_URL: 'http://vllm:8000/v1',
  SOVEREIGN_API_KEY: 'local-key',
  SOVEREIGN_CHAT_MODEL: 'glm-awq',
  SOVEREIGN_EMBEDDINGS_MODEL: 'qwen-embed',
};

describe('ensureSovereignEndpoints', () => {
  const savedProfile = process.env.MODEL_PROFILE;
  beforeEach(() => {
    mockFindFirst.mockReset();
    mockCreate.mockClear();
    mockUpdate.mockClear();
    process.env.MODEL_PROFILE = 'sovereign';
  });
  afterAll(() => {
    if (savedProfile === undefined) delete process.env.MODEL_PROFILE; else process.env.MODEL_PROFILE = savedProfile;
  });

  it('does nothing outside the sovereign profile', async () => {
    delete process.env.MODEL_PROFILE;
    const r = await ensureSovereignEndpoints(buildSovereignPlan(ENV));
    expect(r.skipped).toBe('not_sovereign');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('reports not_configured (and writes nothing) when no SOVEREIGN_* model is set', async () => {
    const r = await ensureSovereignEndpoints(buildSovereignPlan({}));
    expect(r.skipped).toBe('not_configured');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('creates the endpoint when missing, through the validating service', async () => {
    mockFindFirst.mockResolvedValue(null);
    const r = await ensureSovereignEndpoints(buildSovereignPlan(ENV));
    expect(r.created).toEqual(['sovereign']);
    expect(mockCreate).toHaveBeenCalledWith({
      label: 'sovereign',
      providerShape: 'openai_chat',
      baseUrl: 'http://vllm:8000/v1',
      apiKey: 'local-key',
      models: [{ id: 'glm-awq', kind: 'chat' }, { id: 'qwen-embed', kind: 'embeddings' }],
      enabled: true,
    });
    expect(mockClearRoleCache).toHaveBeenCalled();
  });

  it('appends new model ids but never rewrites an existing entry the admin edited', async () => {
    mockFindFirst.mockResolvedValue({
      id: 'ep1',
      baseUrl: 'http://vllm:8000/v1',
      enabled: true,
      models: [{ id: 'glm-awq', kind: 'chat', vision: true, thinking: 'off' }],
    });
    const r = await ensureSovereignEndpoints(buildSovereignPlan(ENV));
    expect(r.updated).toEqual(['sovereign']);
    const [id, patch] = mockUpdate.mock.calls[0];
    expect(id).toBe('ep1');
    expect(patch.models).toEqual([
      { id: 'glm-awq', kind: 'chat', vision: true, thinking: 'off' },
      { id: 'qwen-embed', kind: 'embeddings' },
    ]);
    expect(patch.baseUrl).toBeUndefined();
    expect(patch.apiKey).toBe('local-key');
  });

  it('follows a changed base URL but leaves an endpoint the admin disabled disabled', async () => {
    mockFindFirst.mockResolvedValue({
      id: 'ep1',
      baseUrl: 'http://old-vllm:8000/v1',
      enabled: false,
      models: [{ id: 'glm-awq', kind: 'chat' }, { id: 'qwen-embed', kind: 'embeddings' }],
    });
    await ensureSovereignEndpoints(buildSovereignPlan(ENV));
    const [, patch] = mockUpdate.mock.calls[0];
    expect(patch).toMatchObject({ baseUrl: 'http://vllm:8000/v1' });
    expect(patch.enabled).toBeUndefined();
    expect(patch.models).toBeUndefined();
  });

  it('a failure is reported per endpoint, never thrown', async () => {
    mockFindFirst.mockRejectedValue(new Error('db down'));
    const r = await ensureSovereignEndpoints(buildSovereignPlan(ENV));
    expect(r.failed).toEqual([{ label: 'sovereign', error: 'db down' }]);
  });
});
