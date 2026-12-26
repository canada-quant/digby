/**
 * F2 — the reflection council's frontier list (owner 2026-10-06 late): the servable frontier-class models an agent may
 * choose (provider-diversity order, prices) and the admin-editable default the harness auto-run uses.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/error-handler', () => ({
  AppError: class AppError extends Error { constructor(public statusCode: number, message: string) { super(message); } },
}));
const store: Record<string, any> = {};
jest.mock('../memory/context-store', () => ({
  storeGet: jest.fn(async (ns: string[], key: string) => store[`${ns.join(':')}/${key}`] ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { store[`${ns.join(':')}/${key}`] = value; }),
}));

import type { ModelCard } from './model-catalog';
import {
  councilModels, frontierCouncilModels, orderByProviderDiversity, resolveCouncilFrom, resolveReflectionCouncil, updateReflectionCouncil,
  getReflectionCouncilConfig, clearReflectionCouncilCache, councilSpecRefusal, REFLECTION_COUNCIL_MAX,
} from './reflection-council.service';

const card = (spec: string, over: Partial<ModelCard> = {}): ModelCard => ({
  spec, name: spec, source: 'registry', family: 'other', tier: 'standard', vision: false, contextChars: null, maxTools: null,
  priceIn: null, priceOut: null, frontier: false, autoEligible: true, servable: true, thinkingOff: false, ...over,
});
const CATALOG: ModelCard[] = [
  card('moonshot-plan:k3.1-pro', { family: 'kimi', tier: 'strong', frontier: false }),
  card('dashscope-plan:glm-5.4', { family: 'glm', tier: 'standard', frontier: false }),
  card('dashscope-plan:qwen4-max', { family: 'qwen', tier: 'strong', frontier: false, priceIn: 0.4, priceOut: 1.6 }),
  card('exampleorg:DeepSeek-V4.1-Flash-1214', { family: 'deepseek', tier: 'fast', frontier: false, thinkingOff: false }),
  card('qwen3.6-27b', { source: 'builtin', family: 'qwen', tier: 'fast', frontier: false }),
  card('exampleorg:api-anthropic-claude-haiku-5', { family: 'claude', tier: 'fast', frontier: true, autoEligible: false }),
  card('exampleorg:api-anthropic-claude-fable-5-1', { family: 'claude', tier: 'strong', frontier: true, autoEligible: false, priceIn: 15, priceOut: 75 }),
  card('exampleorg:api-openai-gpt-6-astra', { family: 'gpt', tier: 'strong', frontier: true, autoEligible: false, priceIn: 1.25, priceOut: 10 }),
  card('exampleorg:api-xai-grok-5', { family: 'grok', frontier: true, autoEligible: false }),
  card('exampleorg:gone-advisor', { family: 'gemini', frontier: true, servable: false }),
];

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; clearReflectionCouncilCache(); });

describe('open-weight-first reflection council candidates', () => {
  it('councilModels accepts strong/standard open-weight models (+ DeepSeek V4.1 Flash) alongside optional frontier models, excluding fast-tier helpers and unservable specs', () => {
    const specs = councilModels(CATALOG).map((m) => m.spec);
    expect(specs).toEqual([
      'moonshot-plan:k3.1-pro',
      'dashscope-plan:glm-5.4',
      'dashscope-plan:qwen4-max',
      'exampleorg:DeepSeek-V4.1-Flash-1214',
      'exampleorg:api-anthropic-claude-fable-5-1',
      'exampleorg:api-openai-gpt-6-astra',
      'exampleorg:api-xai-grok-5',
    ]);
    expect(specs).not.toContain('qwen3.6-27b');
    expect(specs).not.toContain('exampleorg:api-anthropic-claude-haiku-5');
    expect(specs).not.toContain('exampleorg:gone-advisor');
    expect(frontierCouncilModels(CATALOG).find((m) => m.spec === 'exampleorg:api-openai-gpt-6-astra')).toMatchObject({ priceIn: 1.25, priceOut: 10 });
  });

  it('unset defaults select diverse open-weight families first; admin list wins; fast-tier and unservable entries are dropped', () => {
    const d = resolveCouncilFrom({ models: [] }, CATALOG);
    expect(d).toMatchObject({
      source: 'diversity',
      defaults: ['moonshot-plan:k3.1-pro', 'dashscope-plan:glm-5.4', 'dashscope-plan:qwen4-max'],
    });
    const r = resolveCouncilFrom({ models: ['moonshot-plan:k3.1-pro', 'qwen3.6-27b', 'exampleorg:gone-advisor'] }, CATALOG);
    expect(r).toMatchObject({ source: 'admin', defaults: ['moonshot-plan:k3.1-pro'] });
    expect(r.dropped.map((x) => x.spec)).toEqual(['qwen3.6-27b', 'exampleorg:gone-advisor']);
    expect(r.dropped[0].reason).toMatch(/fast-tier/);
    expect(councilSpecRefusal('x', undefined)).toMatch(/not a chat model/);
    expect(councilSpecRefusal('moonshot-plan:k3.1-pro', CATALOG[0])).toBeNull();
    expect(councilSpecRefusal('exampleorg:DeepSeek-V4.1-Flash-1214', CATALOG[3])).toBeNull();
  });

  it('an instance with only fast-tier helper models has no candidates or defaults; frontier-only catalog still yields frontier defaults', () => {
    expect(resolveCouncilFrom({ models: [] }, [card('qwen3.6-27b', { tier: 'fast' })])).toMatchObject({ candidates: [], defaults: [] });
    const frontierOnly = CATALOG.filter((c) => c.frontier);
    expect(resolveCouncilFrom({ models: [] }, frontierOnly)).toMatchObject({
      source: 'diversity',
      defaults: ['exampleorg:api-anthropic-claude-fable-5-1', 'exampleorg:api-openai-gpt-6-astra', 'exampleorg:api-xai-grok-5'],
    });
  });

  it('admits built-in deepseek-flash (thinking ON) and excludes streaming-only built-in kimi-k3 / kimi-k2.6 while keeping custom moonshot-plan:k3.1-pro eligible', () => {
    const builtInCatalog: ModelCard[] = [
      card('deepseek-flash', { source: 'builtin', family: 'deepseek', tier: 'fast', thinkingOff: false }),
      card('glm-5.3', { source: 'builtin', family: 'glm', tier: 'standard', thinkingOff: false }),
      card('kimi-k3', { source: 'builtin', family: 'kimi', tier: 'standard', thinkingOff: false }),
      card('kimi-k2.6', { source: 'builtin', family: 'kimi', tier: 'standard', thinkingOff: false }),
      card('moonshot-plan:k3.1-pro', { source: 'registry', family: 'kimi', tier: 'strong', thinkingOff: false }),
      card('qwen3.6-27b', { source: 'builtin', family: 'qwen', tier: 'fast', thinkingOff: false }),
    ];
    const specs = councilModels(builtInCatalog).map((m) => m.spec);
    expect(specs).toEqual(['deepseek-flash', 'glm-5.3', 'moonshot-plan:k3.1-pro']);
    expect(councilSpecRefusal('deepseek-flash', builtInCatalog[0])).toBeNull();
    expect(councilSpecRefusal('kimi-k3', builtInCatalog[2])).toMatch(/streaming-only built-in/i);
    expect(councilSpecRefusal('kimi-k2.6', builtInCatalog[3])).toMatch(/streaming-only built-in/i);
    expect(councilSpecRefusal('moonshot-plan:k3.1-pro', builtInCatalog[4])).toBeNull();
    expect(councilSpecRefusal('qwen3.6-27b', builtInCatalog[5])).toMatch(/fast-tier/);
    // A thinkingOff deepseek-flash card is not reasoning-eligible.
    expect(councilSpecRefusal('deepseek-flash', card('deepseek-flash', { source: 'builtin', family: 'deepseek', tier: 'fast', thinkingOff: true }))).toMatch(/fast-tier/);
  });

  it('built-in-only catalog keeps defaults empty until an admin explicitly saves a council, while registered custom open-weight endpoints auto-populate diverse defaults', () => {
    const builtInOnly: ModelCard[] = [
      card('deepseek-flash', { source: 'builtin', family: 'deepseek', tier: 'fast', thinkingOff: false }),
      card('glm-5.3', { source: 'builtin', family: 'glm', tier: 'standard', thinkingOff: false }),
    ];
    // (a) Bare built-in-only catalog with empty config: selectable candidates exist, auto defaults stay [].
    const bare = resolveCouncilFrom({ models: [] }, builtInOnly);
    expect(bare.candidates.map((m) => m.spec)).toEqual(['deepseek-flash', 'glm-5.3']);
    expect(bare).toMatchObject({ source: 'diversity', defaults: [] });

    // (b) Explicit admin config on built-ins activates cleanly.
    const adminBuiltIn = resolveCouncilFrom({ models: ['deepseek-flash', 'glm-5.3'] }, builtInOnly);
    expect(adminBuiltIn).toMatchObject({ source: 'admin', defaults: ['deepseek-flash', 'glm-5.3'], dropped: [] });

    // (c) Registered custom open-weight catalog with empty config auto-populates 3 diverse families.
    const withCustom = resolveCouncilFrom({ models: [] }, [...builtInOnly, ...CATALOG]);
    expect(withCustom).toMatchObject({
      source: 'diversity',
      defaults: ['moonshot-plan:k3.1-pro', 'dashscope-plan:glm-5.4', 'dashscope-plan:qwen4-max'],
    });
  });

  it('orderByProviderDiversity round-robins across families, strongest tier first', () => {
    const list = orderByProviderDiversity(frontierCouncilModels(CATALOG)).map((m) => m.spec);
    expect(list).toEqual([
      'exampleorg:api-anthropic-claude-fable-5-1', 'exampleorg:api-openai-gpt-6-astra', 'exampleorg:api-xai-grok-5',
      'exampleorg:api-anthropic-claude-haiku-5',
    ]);
  });
});

describe('the admin list (store-backed, 1–3 advisor models)', () => {
  it('saves a 3-family open-weight list, stamps who, and the harness reads it back', async () => {
    const pick = ['moonshot-plan:k3.1-pro', 'dashscope-plan:glm-5.4', 'dashscope-plan:qwen4-max'];
    const saved = await updateReflectionCouncil(pick, 'admin-1', CATALOG);
    expect(saved).toMatchObject({ models: pick, updatedBy: 'admin-1' });
    expect(store['instance:model-roles/reflection-council'].models).toEqual(pick);
    expect((await resolveReflectionCouncil(CATALOG)).defaults).toEqual(pick);
  });
  it('refuses a fast-tier helper, an unknown spec, or more than 3 models (the whole save)', async () => {
    await expect(updateReflectionCouncil(['moonshot-plan:k3.1-pro', 'qwen3.6-27b'], 'a', CATALOG)).rejects.toThrow(/qwen3\.6-27b: fast-tier model/);
    await expect(updateReflectionCouncil(['exampleorg:nope'], 'a', CATALOG)).rejects.toThrow(/exampleorg:nope: not a chat model/);
    await expect(updateReflectionCouncil(['a', 'b', 'c', 'd'], 'a', CATALOG)).rejects.toThrow(new RegExp(`at most ${REFLECTION_COUNCIL_MAX}`));
    await expect(updateReflectionCouncil('nope' as any, 'a', CATALOG)).rejects.toThrow(/expected/);
    expect(store['instance:model-roles/reflection-council']).toBeUndefined();
  });
  it('[] / null clears back to the open-weight diversity default', async () => {
    await updateReflectionCouncil(['dashscope-plan:glm-5.4'], 'a', CATALOG);
    await updateReflectionCouncil([], 'a', CATALOG);
    expect((await getReflectionCouncilConfig()).models).toEqual([]);
    expect((await resolveReflectionCouncil(CATALOG)).source).toBe('diversity');
    await updateReflectionCouncil(null, 'a', CATALOG);
    expect((await getReflectionCouncilConfig()).models).toEqual([]);
  });
});
