/**
 * Sovereign endpoint plan (roadmap SEC-2): SOVEREIGN_* env → registry
 * endpoints + the seat defaults that point every model role at them.
 */
import { buildSovereignPlan, sovereignRoleDefault, SOVEREIGN_SEAT_CAPABILITY } from './sovereign-plan';

describe('buildSovereignPlan', () => {
  it('nothing configured → no endpoints, no specs', () => {
    expect(buildSovereignPlan({})).toEqual({ endpoints: [], specs: {} });
    // A model without any base URL cannot be served.
    expect(buildSovereignPlan({ SOVEREIGN_CHAT_MODEL: 'glm' })).toEqual({ endpoints: [], specs: {} });
  });

  it('one base URL + one chat model serves chat AND the fast seats', () => {
    const plan = buildSovereignPlan({
      SOVEREIGN_BASE_URL: 'http://vllm:8000/v1/',
      SOVEREIGN_API_KEY: 'k',
      SOVEREIGN_CHAT_MODEL: 'glm-5.3-awq',
    });
    expect(plan.endpoints).toEqual([
      { label: 'sovereign', baseUrl: 'http://vllm:8000/v1', apiKey: 'k', models: [{ id: 'glm-5.3-awq', kind: 'chat' }] },
    ]);
    expect(plan.specs).toEqual({ chat: 'sovereign:glm-5.3-awq', fast: 'sovereign:glm-5.3-awq' });
  });

  it('SOVEREIGN_CHAT_VISION=1 flags the chat model and serves the vision seats with it', () => {
    const plan = buildSovereignPlan({
      SOVEREIGN_BASE_URL: 'http://vllm:8000/v1',
      SOVEREIGN_CHAT_MODEL: 'kimi-vl',
      SOVEREIGN_CHAT_VISION: '1',
    });
    expect(plan.endpoints[0].models).toEqual([{ id: 'kimi-vl', kind: 'chat', vision: true }]);
    expect(plan.specs.vision).toBe('sovereign:kimi-vl');
  });

  it('a capability on its own server becomes its own endpoint with the right kind and flags', () => {
    const plan = buildSovereignPlan({
      SOVEREIGN_BASE_URL: 'http://vllm-chat:8000/v1',
      SOVEREIGN_CHAT_MODEL: 'glm',
      SOVEREIGN_FAST_MODEL: 'qwen-small',
      SOVEREIGN_EMBEDDINGS_MODEL: 'Qwen3-Embedding-4B',
      SOVEREIGN_EMBEDDINGS_BASE_URL: 'http://vllm-embed:8000/v1',
      SOVEREIGN_EMBEDDINGS_MATRYOSHKA: '1',
      SOVEREIGN_RERANK_MODEL: 'Qwen3-Reranker-4B',
      SOVEREIGN_RERANK_BASE_URL: 'http://vllm-embed:8000/v1',
      SOVEREIGN_IMAGE_MODEL: 'qwen-image',
      SOVEREIGN_VIDEO_MODEL: 'wan-t2v',
      SOVEREIGN_TTS_MODEL: 'kokoro',
      SOVEREIGN_ASR_MODEL: 'parakeet',
    });
    const byLabel = Object.fromEntries(plan.endpoints.map(e => [e.label, e]));
    expect(Object.keys(byLabel).sort()).toEqual(['sovereign', 'sovereign-embeddings']);
    expect(byLabel.sovereign.models).toEqual([
      { id: 'glm', kind: 'chat' },
      { id: 'qwen-small', kind: 'chat' },
      { id: 'parakeet', kind: 'asr' },
      { id: 'kokoro', kind: 'tts' },
      { id: 'qwen-image', kind: 'image', image: true },
      { id: 'wan-t2v', kind: 'video', video: true },
    ]);
    expect(byLabel['sovereign-embeddings']).toEqual({
      label: 'sovereign-embeddings',
      baseUrl: 'http://vllm-embed:8000/v1',
      apiKey: '',
      models: [
        { id: 'Qwen3-Embedding-4B', kind: 'embeddings', matryoshka: true },
        { id: 'Qwen3-Reranker-4B', kind: 'rerank' },
      ],
    });
    expect(plan.specs).toMatchObject({
      chat: 'sovereign:glm',
      fast: 'sovereign:qwen-small',
      embeddings: 'sovereign-embeddings:Qwen3-Embedding-4B',
      rerank: 'sovereign-embeddings:Qwen3-Reranker-4B',
      image: 'sovereign:qwen-image',
      video: 'sovereign:wan-t2v',
      tts: 'sovereign:kokoro',
      asr: 'sovereign:parakeet',
    });
  });

  it('a defaulted fast model rides the chat model\'s own server', () => {
    const plan = buildSovereignPlan({
      SOVEREIGN_CHAT_MODEL: 'glm',
      SOVEREIGN_CHAT_BASE_URL: 'http://vllm-chat:8000/v1',
      SOVEREIGN_EMBEDDINGS_MODEL: 'emb',
      SOVEREIGN_BASE_URL: 'http://litellm:4000/v1',
    });
    expect(plan.specs.fast).toBe(plan.specs.chat);
    expect(plan.endpoints.find(e => e.label === 'sovereign')?.baseUrl).toBe('http://vllm-chat:8000/v1');
  });
});

describe('sovereignRoleDefault', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it('is null outside the sovereign profile', () => {
    delete process.env.MODEL_PROFILE;
    process.env.SOVEREIGN_BASE_URL = 'http://vllm:8000/v1';
    process.env.SOVEREIGN_CHAT_MODEL = 'glm';
    expect(sovereignRoleDefault('chat_orchestrator')).toBeNull();
  });

  it('maps every directly-served seat in sovereign mode; inheriting seats keep following', () => {
    process.env.MODEL_PROFILE = 'sovereign';
    process.env.SOVEREIGN_BASE_URL = 'http://vllm:8000/v1';
    process.env.SOVEREIGN_CHAT_MODEL = 'glm';
    process.env.SOVEREIGN_CHAT_VISION = '1';
    expect(sovereignRoleDefault('chat_orchestrator')).toBe('sovereign:glm');
    expect(sovereignRoleDefault('utility')).toBe('sovereign:glm');
    expect(sovereignRoleDefault('pdf_ocr')).toBe('sovereign:glm');
    expect(sovereignRoleDefault('project_supervisor')).toBeNull();
    expect(sovereignRoleDefault('coding_reviewer')).toBeNull();
    expect(sovereignRoleDefault('decision')).toBeNull();
    // Not configured → null (the seat keeps its own resolution).
    expect(sovereignRoleDefault('embeddings')).toBeNull();
  });

});
