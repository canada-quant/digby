export {};

import * as fs from 'fs';
import * as path from 'path';

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...args: any[]) => mockAxiosPost(...args),
    get: (...args: any[]) => mockAxiosGet(...args),
  },
  post: (...args: any[]) => mockAxiosPost(...args),
  get: (...args: any[]) => mockAxiosGet(...args),
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
  },
}));

jest.mock('../../../config/env', () => ({
  __esModule: true,
  default: {
    NODE_ENV: 'test',
    JWT_SECRET: '0'.repeat(40),
    DATABASE_URL: 'postgresql://localhost:5432/test',
  },
}));

const mockEndpointFindFirst = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    modelEndpoint: {
      findFirst: (...args: any[]) => mockEndpointFindFirst(...args),
    },
    $queryRaw: jest.fn(async () => []),
    $queryRawUnsafe: jest.fn(async () => []),
  },
}));

jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async () => null),
  storePut: jest.fn(async () => undefined),
}));

jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: {
    SEAT_FALLBACK: 'seat_fallback',
    SEAT_QUARANTINE: 'seat_quarantine',
    DECISION_GATE: 'decision_gate',
    DECISION_GATE_BACKEND_DOWN: 'decision_gate_backend_down',
  },
  recordLoopMetric: jest.fn(async () => undefined),
  noteUtilityLlmFailure: jest.fn(async () => undefined),
}));

import {
  SOVEREIGN_STRICT_ENV,
  SOVEREIGN_STRICT_REFUSAL_CODE,
  SovereignStrictError,
  assertSovereignProviderAllowed,
  assertSovereignUrlAllowed,
  externalProviderEnvKey,
  isExternalThirdPartyVendorUrl,
  sovereignStrictMode,
} from './sovereign-strict';
import { resolveProvider, runModelTurn, seatServability, type ProviderConfig } from '../coding/coding-model';
import { postNonStreamingCompletion } from '../coding/helper-completion';
import {
  clearServingPlansHooks,
  registerServingPlansHooks,
  servingPlanApply,
  servingPlanRegistryDirectLeg,
  servingPlanRetry,
} from '../coding/serving-plans-hook';
import { providerKeyMissing, seatProviderChain } from '../../crossmodel/seat-call';
import { pickLeadFallback } from '../coding/helper-seat';
import { resolveFrontierEnvKey } from '../../crossmodel/model-endpoints/frontier-providers';
import { builtInAsrChain, sttConfigured, synthesizeSpeechProgressively, transcribeAudio } from '../../crossmodel/speech';

const ENV_KEYS = [
  SOVEREIGN_STRICT_ENV,
  'ZAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'MOONSHOT_API_KEY',
  'DASHSCOPE_API_KEY',
  'TYPESAFE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'XAI_GROK_API_KEY',
  'STT_BASE_URL',
] as const;

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  mockAxiosPost.mockReset();
  mockAxiosGet.mockReset();
  mockEndpointFindFirst.mockReset();
  mockEndpointFindFirst.mockResolvedValue(null);
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env[SOVEREIGN_STRICT_ENV];
  delete process.env.STT_BASE_URL;
  process.env.ZAI_API_KEY = 'sk-test-zai-key';
  process.env.DEEPSEEK_API_KEY = 'sk-test-deepseek-key';
  process.env.MOONSHOT_API_KEY = 'sk-test-moonshot-key';
  process.env.DASHSCOPE_API_KEY = 'sk-test-dashscope-key';
  process.env.TYPESAFE_API_KEY = 'sk-test-typesafe-key';
  process.env.OPENAI_API_KEY = 'sk-test-openai-key';
  process.env.ANTHROPIC_API_KEY = 'sk-test-anthropic-key';
  process.env.GOOGLE_GEMINI_API_KEY = 'sk-test-gemini-key';
  process.env.XAI_GROK_API_KEY = 'sk-test-xai-key';
});

afterEach(() => {
  clearServingPlansHooks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('Wave B94 — SOVEREIGN_STRICT_MODE=1 pure leaf', () => {
  it('defaults to off and arms only on explicit truthy values', () => {
    expect(sovereignStrictMode({})).toBe(false);
    for (const v of ['', '0', 'false', 'no', 'off', 'random']) {
      expect(sovereignStrictMode({ [SOVEREIGN_STRICT_ENV]: v })).toBe(false);
    }
    for (const v of ['1', 'true', 'yes', 'on', ' TRUE ', 'On']) {
      expect(sovereignStrictMode({ [SOVEREIGN_STRICT_ENV]: v })).toBe(true);
    }
  });

  it('blocks known public third-party AI vendor URLs while allowing sovereign custom endpoints', () => {
    const blocked = [
      'https://api.z.ai/api/paas/v4/chat/completions',
      'https://api.z.ai/api/coding/paas/v4/chat/completions',
      'https://my-resource.openai.azure.com/openai/v1/chat/completions',
      'https://my-resource.services.ai.azure.com/models/chat/completions',
      'https://my-resource.cognitiveservices.azure.com/openai/v1',
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/invoke',
      'https://bedrock.ca-central-1.amazonaws.com/v1',
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
      'https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions',
      'https://region.maas.aliyuncs.com/v1/embeddings',
      'https://api.deepseek.com/chat/completions',
      'https://api.moonshot.ai/v1/chat/completions',
      'https://api.kimi.com/coding/v1/chat/completions',
      'https://api.typesafe.ai/v1/systemone',
      'https://api.openai.com/v1/chat/completions',
      'https://api.anthropic.com/v1/chat/completions',
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      'https://api.x.ai/v1/chat/completions',
      'https://openrouter.ai/api/v1/chat/completions',
      'https://api.groq.com/openai/v1/chat/completions',
      'https://api.mistral.ai/v1/chat/completions',
      'https://api.cohere.com/v1/rerank',
      'https://api.perplexity.ai/chat/completions',
    ];
    for (const u of blocked) {
      expect(isExternalThirdPartyVendorUrl(u)).toBe(true);
      expect(() => assertSovereignUrlAllowed(u, 'test', { [SOVEREIGN_STRICT_ENV]: '1' })).toThrow(SovereignStrictError);
      expect(() => assertSovereignUrlAllowed(u, 'test', {})).not.toThrow();
    }

    const allowed = [
      'https://models.example.internal/v1/chat/completions',
      'http://192.0.2.10:4001/v1/chat/completions',
      'http://10.0.0.5:8000/v1/embeddings',
      'http://192.168.1.50:11434/v1/chat/completions',
      'http://localhost:11434/v1/chat/completions',
      'http://vllm:8000/v1/chat/completions',
    ];
    for (const u of allowed) {
      expect(isExternalThirdPartyVendorUrl(u)).toBe(false);
      expect(() => assertSovereignUrlAllowed(u, 'test', { [SOVEREIGN_STRICT_ENV]: '1' })).not.toThrow();
    }
  });

  it('masks externalProviderEnvKey and blocks built-in ProviderConfig under strict mode', () => {
    expect(externalProviderEnvKey('ZAI_API_KEY')).toBe('sk-test-zai-key');
    process.env[SOVEREIGN_STRICT_ENV] = '1';
    expect(externalProviderEnvKey('ZAI_API_KEY')).toBeUndefined();
    expect(externalProviderEnvKey('DEEPSEEK_API_KEY')).toBeUndefined();
    expect(externalProviderEnvKey('MOONSHOT_API_KEY')).toBeUndefined();
    expect(externalProviderEnvKey('DASHSCOPE_API_KEY')).toBeUndefined();
    expect(externalProviderEnvKey('TYPESAFE_API_KEY')).toBeUndefined();

    expect(() =>
      assertSovereignProviderAllowed(
        { url: 'http://192.0.2.10:4001/v1/chat/completions', label: 'ZAI direct', model: 'glm-5.3' },
        'unit',
      ),
    ).toThrow(SovereignStrictError);
    expect(() =>
      assertSovereignProviderAllowed(
        { url: 'http://192.0.2.10:4001/v1/chat/completions', label: 'local-vllm (custom endpoint)', model: 'qwen4-local' },
        'unit',
      ),
    ).not.toThrow();
  });
});

describe('Wave B94 — zero external vendor egress across coding, helper, serving-plans, seat, frontier & speech seams', () => {
  it('blocks built-in coding providers and external custom URLs with zero axios calls, while allowing sovereign custom endpoints', async () => {
    expect(resolveProvider('glm-5.3').apiKey).toBe('sk-test-zai-key');
    process.env[SOVEREIGN_STRICT_ENV] = '1';

    for (const id of ['glm-5.3', 'glm-5.3-flash', 'deepseek-flash', 'kimi-k3', 'qwen3.6-27b', 'qwen3.6-flash'] as const) {
      expect(resolveProvider(id).apiKey).toBeUndefined();
    }
    const serv = await seatServability('glm-5.3');
    expect(serv.reason).toContain(SOVEREIGN_STRICT_ENV);

    // Transport guard on runModelTurn blocks built-in and external-vendor custom endpoints before axios.post
    const mkProvider = (over: Partial<ProviderConfig> & Pick<ProviderConfig, 'url' | 'model' | 'label'>): ProviderConfig => ({
      apiKey: undefined,
      extra: {},
      ...over,
    });
    await expect(
      runModelTurn(
        mkProvider({ url: 'https://api.z.ai/api/paas/v4/chat/completions', apiKey: 'sk-leaked', model: 'glm-5.3', label: 'ZAI direct' }),
        [{ role: 'user', content: 'hi' }],
        [],
        {},
      ),
    ).rejects.toMatchObject({ code: SOVEREIGN_STRICT_REFUSAL_CODE });
    await expect(
      runModelTurn(
        mkProvider({ url: 'https://api.openai.com/v1/chat/completions', apiKey: 'sk-leaked', model: 'gpt-5', label: 'openai (custom endpoint)' }),
        [{ role: 'user', content: 'hi' }],
        [],
        {},
      ),
    ).rejects.toMatchObject({ code: SOVEREIGN_STRICT_REFUSAL_CODE });
    expect(mockAxiosPost).not.toHaveBeenCalled();

    // Transport guard on postNonStreamingCompletion blocks external endpoints and allows sovereign endpoints
    await expect(
      postNonStreamingCompletion(
        mkProvider({ url: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-leaked', model: 'deepseek-flash', label: 'DeepSeek direct' }),
        { model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }] },
        { timeout: 5000 },
      ),
    ).rejects.toMatchObject({ code: SOVEREIGN_STRICT_REFUSAL_CODE });
    expect(mockAxiosPost).not.toHaveBeenCalled();

    mockAxiosPost.mockResolvedValueOnce({ data: { choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] } });
    const sovereignResp = await postNonStreamingCompletion(
      mkProvider({ url: 'http://192.0.2.10:4001/v1/chat/completions', model: 'sovereign-model', label: 'sovereign-gw (custom endpoint)' }),
      { model: 'sovereign-model', messages: [{ role: 'user', content: 'ping' }] },
      { timeout: 5000 },
    );
    expect(sovereignResp.data.choices[0].message.content).toBe('OK');
    expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    expect(mockAxiosPost.mock.calls[0][0]).toBe('http://192.0.2.10:4001/v1/chat/completions');
  });

  it('disables Serving Plans redirection, built-in fallback chains, and frontier env keys under strict mode', async () => {
    const applySpy = jest.fn(async (p: any) => ({ ...p, url: 'https://api.kimi.com/coding/v1/chat/completions', apiKey: 'plan-key' }));
    const retrySpy = jest.fn(async (p: any) => ({ ...p, apiKey: 'direct-key' }));
    const directLegSpy = jest.fn(async () => ({
      envKey: 'ZAI_API_KEY' as const,
      url: 'https://api.z.ai/api/paas/v4/chat/completions',
      apiKey: 'direct-key',
      model: 'glm-5.3',
      planModel: 'glm-5.3',
      holdUntil: Date.now() + 60_000,
    }));
    registerServingPlansHooks({
      applyToProvider: applySpy,
      retryProvider: retrySpy,
      restoreEnvKey: async (p) => p,
      noteFailure: async () => undefined,
      noteUsage: () => undefined,
      noteRequest: () => undefined,
      lastLeg: () => null,
      notePlanRegistryFailure: async () => null,
      planRegistryQuotaHoldUntil: async () => null,
      planRegistryDirectLeg: directLegSpy,
    });

    process.env[SOVEREIGN_STRICT_ENV] = '1';

    const p = { url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-5.3', envKey: 'ZAI_API_KEY' };
    expect(await servingPlanApply(p)).toBe(p);
    expect(await servingPlanRetry(p, { errorStatus: 429 })).toBeNull();
    expect(await servingPlanRegistryDirectLeg('zai-plan:glm-5.3')).toBeNull();
    expect(applySpy).not.toHaveBeenCalled();
    expect(retrySpy).not.toHaveBeenCalled();
    expect(directLegSpy).not.toHaveBeenCalled();

    // Frontier env keys all resolve to null
    for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_GEMINI_API_KEY', 'XAI_GROK_API_KEY'] as const) {
      expect(resolveFrontierEnvKey(k)).toBeNull();
    }

    // providerKeyMissing refuses built-ins and external custom URLs, allows sovereign custom endpoint
    expect(providerKeyMissing({ url: 'https://api.z.ai/api/paas/v4/chat/completions', apiKey: 'sk-x', model: 'glm-5.3', label: 'ZAI direct', extra: {} })).toContain(SOVEREIGN_STRICT_ENV);
    expect(providerKeyMissing({ url: 'https://api.openai.com/v1/chat/completions', apiKey: 'sk-x', model: 'gpt-5', label: 'openai (custom endpoint)', extra: {} })).toContain(SOVEREIGN_STRICT_ENV);
    expect(providerKeyMissing({ url: 'http://192.0.2.10:4001/v1/chat/completions', apiKey: undefined, model: 'local-qwen', label: 'local (custom endpoint)', extra: {} })).toBeNull();

    // seatProviderChain & pickLeadFallback omit built-ins even with all built-in env keys set
    const chain = await seatProviderChain('vision_describe', 'glm-5.3-flash');
    expect(chain).toEqual([]);
    const fallback = await pickLeadFallback('sovereign:m1', 'm1');
    expect(fallback).toBeNull();
  });

  it('blocks DashScope ASR/TTS fallbacks in speech.ts with zero HTTP calls under strict mode', async () => {
    expect(builtInAsrChain().some((l) => l.includes('DashScope'))).toBe(true);
    process.env[SOVEREIGN_STRICT_ENV] = '1';

    expect(builtInAsrChain()).toEqual([]);
    expect(await sttConfigured()).toBe(false);

    await expect(transcribeAudio(Buffer.from('RIFF'), 'clip.wav', 'audio/wav')).rejects.toThrow(/Speech-to-text is not configured/i);
    await expect(
      synthesizeSpeechProgressively('hello world', 'alloy', { dashscopeKey: 'sk-passed-in' }, () => undefined),
    ).rejects.toThrow(/Text-to-speech is not configured/i);
    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('blocks built-in DeepSeek and DashScope legs in utility-llm.ts even when env keys were set at module load', async () => {
    await jest.isolateModulesAsync(async () => {
      process.env.DEEPSEEK_API_KEY = 'sk-loaded-deepseek';
      process.env.DASHSCOPE_API_KEY = 'sk-loaded-dashscope';
      const utilMod = await import('../../../utils/utility-llm');
      expect(utilMod.isUtilityLLMAvailable()).toBe(true);

      process.env[SOVEREIGN_STRICT_ENV] = '1';
      expect(utilMod.isUtilityLLMAvailable()).toBe(false);
      expect(await utilMod.probeDeepSeekBalance()).toBe('skipped: SOVEREIGN_STRICT_MODE=1');
      await expect(utilMod.utilityLLM([{ role: 'user', content: 'hi' }])).rejects.toThrow(/SOVEREIGN_STRICT_MODE=1/);
      const out = await utilMod.utilityChat([{ role: 'user', content: 'hi' }]);
      expect(out).toBe('');
      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });
  });

  it('blocks built-in image, video, and decision-gate external vendor legs with zero HTTP calls', async () => {
    process.env[SOVEREIGN_STRICT_ENV] = '1';
    const { generateImage } = await import('../../crossmodel/image-generate');
    const { generateVideo } = await import('../../crossmodel/video-generate');
    const { probeDecisionSpec } = await import('./decision-gate');

    await expect(generateImage({ prompt: 'a minimalist mountain sunrise landscape' })).rejects.toThrow(/SOVEREIGN_STRICT_MODE=1|not configured/i);
    await expect(generateVideo({ prompt: 'a slow pan across snowy pine trees at dawn' })).rejects.toThrow(/SOVEREIGN_STRICT_MODE=1|not configured/i);
    const jevProbe = await probeDecisionSpec('jev');
    expect(jevProbe.ok).toBe(false);
    const dsProbe = await probeDecisionSpec('deepseek-flash');
    expect(dsProbe.ok).toBe(false);

    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('forwards SOVEREIGN_STRICT_MODE in every compose file (backend + worker) and exposes sovereignStrict on /health only when armed', () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    for (const rel of [
      'docker-compose.selfhost.yml',
      'docker-compose.selfhost.published.yml',
      'docker-compose.airgap.yml',
    ]) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      const matches = content.match(/^\s*-\s*SOVEREIGN_STRICT_MODE=\$\{SOVEREIGN_STRICT_MODE:-\}\s*$/gm) ?? [];
      expect(matches.length).toBeGreaterThanOrEqual(2);
    }

    const appSrc = fs.readFileSync(path.join(repoRoot, 'backend/src/app.ts'), 'utf8');
    expect(appSrc).toContain('...(sovereignStrictMode() ? { sovereignStrict: true } : {}),');
  });

  it('blocks external vendor registry endpoints while resolving sovereign custom endpoints, and gates RAG DashScope embeddings', async () => {
    const { clearRegistryModelCache, resolveRegistryModel } = await import('../../crossmodel/model-endpoints/model-endpoints.service');
    clearRegistryModelCache();
    mockEndpointFindFirst.mockImplementation(async (args: any) => {
      const label = args?.where?.label;
      if (label === 'vendor-openai') {
        return {
          id: 'ep-openai',
          label: 'vendor-openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKeyEnc: null,
          enabled: true,
          ownerUserId: null,
          providerShape: 'openai_chat',
          models: [{ id: 'gpt-5', kind: 'chat' }],
          settings: {},
        };
      }
      if (label === 'sovereign-gw') {
        return {
          id: 'ep-sov',
          label: 'sovereign-gw',
          baseUrl: 'http://192.0.2.10:4001/v1',
          apiKeyEnc: null,
          enabled: true,
          ownerUserId: null,
          providerShape: 'openai_chat',
          models: [{ id: 'digby-local', kind: 'chat' }],
          settings: {},
        };
      }
      return null;
    });

    // Outside strict mode, both resolve
    expect((await resolveRegistryModel('vendor-openai:gpt-5'))?.url).toBe('https://api.openai.com/v1/chat/completions');
    expect((await resolveRegistryModel('sovereign-gw:digby-local'))?.url).toBe('http://192.0.2.10:4001/v1/chat/completions');

    // Under SOVEREIGN_STRICT_MODE=1, external vendor host fails closed (without hitting stale std cache) while sovereign resolves!
    process.env[SOVEREIGN_STRICT_ENV] = '1';
    expect(await resolveRegistryModel('vendor-openai:gpt-5')).toBeNull();
    expect((await resolveRegistryModel('sovereign-gw:digby-local'))?.url).toBe('http://192.0.2.10:4001/v1/chat/completions');

    // RAG built-in DashScope embeddings refuse with 0 HTTP calls even when DASHSCOPE_API_KEY was set at load
    await jest.isolateModulesAsync(async () => {
      process.env.DASHSCOPE_API_KEY = 'sk-loaded-rag-dashscope';
      process.env[SOVEREIGN_STRICT_ENV] = '1';
      const rag = await import('../../crossmodel/rag.service');
      expect(await rag.embeddingsBackendConfigured()).toBe(false);
      await expect(rag.embedTexts(['hello sovereign world'])).rejects.toThrow(/SOVEREIGN_STRICT_MODE=1/);
      expect(mockAxiosPost).not.toHaveBeenCalled();
    });
  });
});
