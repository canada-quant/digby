/**
 * Context windows per (provider, model).
 *
 * A registry model with no stored window used to fall to the 160k-char
 * unknown-window default unless it named a built-in family or the endpoint was
 * a LiteLLM proxy. Two more sources now fill the window in, both REAL
 * statements about the model rather than a guess:
 *
 *   1. the provider's own GET /models listing (context_length /
 *      max_model_len …), read at run time after /model/info misses
 *      (gateway-model-info.ts) — sized as source 'model_info';
 *   2. a vendor-documented table keyed by (endpoint host, exact model id) —
 *      the same id can be a different window on a different provider, so the
 *      key is the pair, never the id alone (source 'vendor_docs').
 *
 * Both set ProviderConfig.contextWindowTokens, the exact window ENG-4's coding
 * budget and the input-budget guard read. An endpoint/model with neither stays
 * UNKNOWN: no window, the 160k default sizing only.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockResolveRegistryModel = jest.fn();
jest.mock('../model-endpoints/model-endpoints.service', () => ({
  __esModule: true,
  resolveRegistryModel: (...a: any[]) => mockResolveRegistryModel(...a),
}));

jest.mock('axios');
import axios from 'axios';
import {
  endpointHostOf, vendorContextWindowFor, isInferredContextSource, registryContextBudget, registryContextChars,
  registryContextWindowFields, resolveProviderForRun,
} from './coding-model';
import { codingContextCharBudget } from './agent-profiles';
import { __resetGatewayModelInfoForTests } from './gateway-model-info';

const mockGet = axios.get as unknown as jest.Mock;

const ENTRY = (baseUrl: string, model: string, extra: Record<string, any> = {}) => ({
  url: `${baseUrl}/chat/completions`, baseUrl, apiKey: 'sk-test', model, label: 'myendpoint',
  supportsVision: false, coding: true, chatCapable: true, ...extra,
});
const ZAI_BASE = 'https://api.z.ai/api/paas/v4';

const ENV_KEYS = ['REGISTRY_CONTEXT_FAMILY_DISABLED', 'REGISTRY_CONTEXT_GATEWAY_FAMILY_DISABLED', 'GATEWAY_MODEL_INFO_RUNTIME_DISABLED', 'GATEWAY_MODEL_INFO_RUNTIME_IN_TEST'];
beforeEach(() => {
  mockResolveRegistryModel.mockReset();
  mockGet.mockReset();
  __resetGatewayModelInfoForTests();
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('vendor-documented windows per (provider host, model id)', () => {
  it('endpointHostOf: base and chat URLs → host; garbage → ""', () => {
    expect(endpointHostOf?.('https://api.z.ai/api/paas/v4')).toBe('api.z.ai');
    expect(endpointHostOf?.('https://API.Z.AI:443/api/paas/v4/chat/completions')).toBe('api.z.ai');
    expect(endpointHostOf?.('')).toBe('');
    expect(endpointHostOf?.(undefined)).toBe('');
  });

  it.each([
    ['glm-4.5', 128_000], ['glm-4.5-air', 128_000],
    ['glm-4.6', 200_000], ['glm-4.7', 200_000], ['glm-5', 200_000], ['glm-5-turbo', 200_000], ['glm-5.1', 200_000],
    ['glm-5.2', 1_000_000],
  ])('api.z.ai · %s → %d tokens, sized as vendor_docs', (id, tokens) => {
    expect(vendorContextWindowFor?.(id, 'api.z.ai')).toBe(tokens);
    expect(registryContextBudget(undefined, id, null, 'api.z.ai')).toEqual({ chars: registryContextChars(tokens), source: 'vendor_docs' });
  });

  it('the key is the PAIR: an unknown host, a missing host or a near-miss id is nothing', () => {
    expect(vendorContextWindowFor?.('glm-5', 'llm.example.test')).toBeNull();
    expect(vendorContextWindowFor?.('glm-5.1', '')).toBeNull();
    expect(vendorContextWindowFor?.('glm-5.1-preview', 'api.z.ai')).toBeNull(); // exact ids only — never a prefix guess
    expect(vendorContextWindowFor?.('glm-5', 'evilz.ai')).toBeNull();
    // No host → the old answer (unknown window → the default sizing).
    expect(registryContextBudget(undefined, 'glm-5.1')).toEqual({ chars: 160_000, source: 'default' });
  });

  it('a stored window, a built-in family and the provider\'s live answer all outrank the table', () => {
    expect(registryContextBudget(131_072, 'glm-5.1', null, 'api.z.ai').source).toBe('registry');
    expect(registryContextBudget(undefined, 'glm-5.3', null, 'api.z.ai').source).toBe('family');
    expect(registryContextBudget(undefined, 'glm-5.1', 64_000, 'api.z.ai')).toEqual({ chars: registryContextChars(64_000), source: 'model_info' });
  });

  it('vendor_docs is a real window: it fills contextWindowTokens and is still self-correcting by size rejection', () => {
    expect(registryContextWindowFields({}, 'vendor_docs' as any, null, 'glm-5.1', 'api.z.ai')).toEqual({ contextWindowTokens: 200_000, contextWindowSource: 'vendor' });
    expect(registryContextWindowFields({}, 'default', null, 'glm-5.1', 'api.z.ai')).toEqual({});
    expect(isInferredContextSource('vendor_docs')).toBe(true);
  });

  it('ENG-4 sizes a coding run from a vendor window and names it', () => {
    const b = codingContextCharBudget(90_000, { contextChars: registryContextChars(200_000), windowTokens: 200_000, windowSource: 'vendor' as any });
    expect(b.source).toBe('vendor_window');
    expect(b.windowTokens).toBe(200_000);
  });
});

describe('resolveProviderForRun — where the window comes from', () => {
  it('a z.ai entry with no stored window resolves its vendor-documented window', async () => {
    mockResolveRegistryModel.mockResolvedValueOnce(ENTRY(ZAI_BASE, 'glm-5.1'));
    const p = await resolveProviderForRun('myendpoint:glm-5.1', 'u1');
    expect(p).toMatchObject({ contextChars: registryContextChars(200_000), contextCharsSource: 'vendor_docs', contextWindowTokens: 200_000, contextWindowSource: 'vendor' });
  });

  it('a self-hosted server that publishes max_model_len on GET /models gets that exact window', async () => {
    process.env.GATEWAY_MODEL_INFO_RUNTIME_IN_TEST = '1';
    mockGet
      .mockRejectedValueOnce(new Error('404')) // /v1/model/info
      .mockRejectedValueOnce(new Error('404')) // /model/info
      .mockResolvedValueOnce({ data: { data: [{ id: 'local-coder', max_model_len: 32_768 }] } });
    mockResolveRegistryModel.mockResolvedValueOnce(ENTRY('http://vllm.example.test:8000/v1', 'local-coder'));
    const p = await resolveProviderForRun('myendpoint:local-coder', 'u1');
    expect(mockGet.mock.calls[2][0]).toBe('http://vllm.example.test:8000/v1/models');
    expect(p).toMatchObject({ contextCharsSource: 'model_info', contextWindowTokens: 32_768, contextWindowSource: 'gateway' });
  });

  it('an endpoint that publishes nothing stays UNKNOWN — the default sizing, no window', async () => {
    process.env.GATEWAY_MODEL_INFO_RUNTIME_IN_TEST = '1';
    mockGet.mockRejectedValue(new Error('404'));
    mockResolveRegistryModel.mockResolvedValueOnce(ENTRY('http://other.example.test/v1', 'mystery-model'));
    const p = await resolveProviderForRun('myendpoint:mystery-model', 'u1');
    expect(p).toMatchObject({ contextChars: 160_000, contextCharsSource: 'default' });
    expect(p.contextWindowTokens).toBeUndefined();
  });
});
