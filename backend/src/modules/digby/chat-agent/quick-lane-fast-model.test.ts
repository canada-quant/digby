/**
 * 2026-11-24 — THE QUICK LANE ANSWERS WITHOUT THINKING FIRST (quick-lane-fast-model.ts).
 * Production baseline: eight trivial questions took 9.7–13.5 s to their first word on a Quick-lane model that
 * reasons before every answer. The rule: an always-thinking Quick model is replaced, for the turn, by the first
 * servable candidate whose fast-seat payload switches thinking off; anything else is left as the admin set it.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import {
  alwaysThinksBeforeAnswering, isProviderOf, quickLaneNoThinkDisabled, quickLaneNoThinkModel, quickLaneNoThinkModelCached, quickLaneNoThinkModels,
  runsWithThinkingOff, QUICK_LANE_NO_THINK_MODELS_DEFAULT, QUICK_LANE_NO_THINK_MAX_CANDIDATES, __resetQuickLaneNoThinkMemoForTests,
} from './quick-lane-fast-model';
import { fastSeatProvider, resolveProvider } from '../coding/coding-model';

const P = (model: string, extra: Record<string, any> = {}) => ({ model, extra });
const GLM_FLASH = P('glm-5.3-flash', { thinking: { type: 'enabled' }, reasoning_effort: 'low' });
const DEEPSEEK_FAST = P('deepseek-flash', { thinking: { type: 'disabled' } });
const QWEN_FAST = P('qwen3.6-flash', { temperature: 0.5, enable_thinking: false });
const table: Record<string, any> = { 'glm-5.3-flash': GLM_FLASH, 'deepseek-flash': DEEPSEEK_FAST, 'qwen3.6-flash': QWEN_FAST, 'kimi-k3': P('kimi-k3', { max_completion_tokens: 1 }) };
const deps = (over: Partial<{ resolve: any; unservable: any; env: any }> = {}) => ({
  resolve: jest.fn(async (spec: string) => { if (!table[spec]) throw new Error(`unknown ${spec}`); return table[spec]; }),
  unservable: jest.fn(async (_spec: string): Promise<string | null> => null),
  env: {},
  ...over,
});

beforeEach(() => __resetQuickLaneNoThinkMemoForTests());

describe('the two payload facts', () => {
  it('thinking is OFF when the payload says so — the DeepSeek switch, the DashScope switch, a registry no-think flag', () => {
    expect(runsWithThinkingOff(DEEPSEEK_FAST)).toBe(true);
    expect(runsWithThinkingOff(QWEN_FAST)).toBe(true);
    expect(runsWithThinkingOff(P('my-vllm-qwen', { chat_template_kwargs: { enable_thinking: false } }))).toBe(true);
    expect(runsWithThinkingOff(GLM_FLASH)).toBe(false);
    expect(runsWithThinkingOff(P('deepseek-flash', { thinking: { type: 'enabled' }, reasoning_effort: 'max' }))).toBe(false);
    expect(runsWithThinkingOff(P('x', {}))).toBe(false);
    expect(runsWithThinkingOff(null)).toBe(false);
  });

  it.each([
    'glm-5.3-flash', 'glm-5.3', 'glm-5', 'glm-5.2', 'GLM-5.3-Flash', 'kimi-k3', 'api-optimize-moonshot-kimi-k3', 'k3.1-pro', 'moonshot/k3.1-pro',
  ])('%s always thinks before answering', (model) => {
    expect(alwaysThinksBeforeAnswering(P(model, { thinking: { type: 'enabled' } }))).toBe(true);
  });

  it.each([
    'deepseek-flash', 'qwen3.6-flash', 'qwen3.6-27b', 'glm-4.6', 'glm-50', 'kimi-k30', 'mk3.1', 'gpt-oss-120b', 'llama-3.3-70b', '',
  ])('%s is not a known always-thinking family', (model) => {
    expect(alwaysThinksBeforeAnswering(P(model, {}))).toBe(false);
  });

  it('a model whose payload switches thinking off is never "always thinking", whatever its id', () => {
    expect(alwaysThinksBeforeAnswering(P('glm-5.3-flash', { chat_template_kwargs: { enable_thinking: false } }))).toBe(false);
    expect(alwaysThinksBeforeAnswering(null)).toBe(false);
  });

  it('agrees with the REAL fast-seat shapes of the built-ins (coding-model.ts fastSeatProvider)', () => {
    process.env.DEEPSEEK_API_KEY ||= 'k'; process.env.ZAI_API_KEY ||= 'a.b'; process.env.DASHSCOPE_API_KEY ||= 'k'; process.env.MOONSHOT_API_KEY ||= 'k';
    const fast = (m: string) => fastSeatProvider(resolveProvider(m as any));
    expect(runsWithThinkingOff(fast('deepseek-flash'))).toBe(true);
    expect(runsWithThinkingOff(fast('qwen3.6-flash'))).toBe(true);
    expect(runsWithThinkingOff(fast('qwen3.6-27b'))).toBe(true);
    for (const m of ['glm-5.3-flash', 'glm-5.3', 'kimi-k3']) {
      expect(runsWithThinkingOff(fast(m))).toBe(false);
      expect(alwaysThinksBeforeAnswering(fast(m))).toBe(true);
    }
    for (const m of QUICK_LANE_NO_THINK_MODELS_DEFAULT) expect(runsWithThinkingOff(fast(m))).toBe(true); // every default candidate really is thinking-off
  });
});

describe('a provider is judged only when it really is the spec\'s (resolution never fails — a miss comes back as the default built-in)', () => {
  it('a built-in is its own model id; a registry spec comes back carrying itself', () => {
    expect(isProviderOf('glm-5.3-flash', P('glm-5.3-flash'))).toBe(true);
    expect(isProviderOf('made-up-model', P('glm-5.3'))).toBe(false);                       // unknown id → the default built-in
    expect(isProviderOf('cql:q-flash', { ...P('q-flash'), spec: 'cql:q-flash' })).toBe(true);
    expect(isProviderOf('cql:q-flash', P('glm-5.3'))).toBe(false);                          // the endpoint did not resolve
    expect(isProviderOf('cql:q-flash', { ...P('q-flash'), spec: 'other:q-flash' })).toBe(false);
    expect(isProviderOf('glm-5.3-flash', { ...P('glm-plan-flash'), servingPlanOrig: { model: 'glm-5.3-flash' } })).toBe(true); // a plan leg of the same built-in
    expect(isProviderOf('', P('x'))).toBe(false);
    expect(isProviderOf('x', null)).toBe(false);
  });

  it('an endpoint model that does not resolve is LEFT ALONE — the default built-in it fell back to is never judged', async () => {
    const d = deps({ resolve: jest.fn(async (spec: string) => (spec === 'cql:q-flash' ? P('glm-5.3', { thinking: { type: 'enabled' } }) : table[spec])) });
    expect(await quickLaneNoThinkModel('cql:q-flash', d)).toBeNull();
    expect(d.unservable).not.toHaveBeenCalled();
  });

  it('a registry model of an always-thinking family IS judged, and a registry candidate must resolve to itself', async () => {
    const plan = { ...P('glm-5.3-flash', { reasoning_effort: 'max' }), spec: 'zai-plan:glm-5.3-flash' };
    const d = deps({
      resolve: jest.fn(async (spec: string) => (spec === 'zai-plan:glm-5.3-flash' ? plan : spec === 'gw:fast' ? P('glm-5.3') : table[spec])),
      env: { QUICK_LANE_NO_THINK_MODELS: 'gw:fast,deepseek-flash' },
    });
    expect(await quickLaneNoThinkModel('zai-plan:glm-5.3-flash', d)).toEqual({ model: 'deepseek-flash', from: 'zai-plan:glm-5.3-flash', reason: 'always_thinks' });
  });
});

describe('the switch and the candidate list', () => {
  it('QUICK_LANE_NO_THINK_DISABLED=1 only', () => {
    expect(quickLaneNoThinkDisabled({})).toBe(false);
    expect(quickLaneNoThinkDisabled({ QUICK_LANE_NO_THINK_DISABLED: '1' })).toBe(true);
    expect(quickLaneNoThinkDisabled({ QUICK_LANE_NO_THINK_DISABLED: 'true' })).toBe(false);
  });

  it('the default list, or the env list (trimmed, deduped, bounded)', () => {
    expect(quickLaneNoThinkModels({})).toEqual(['deepseek-flash', 'qwen3.6-flash']);
    expect(quickLaneNoThinkModels({ QUICK_LANE_NO_THINK_MODELS: ' ' })).toEqual(['deepseek-flash', 'qwen3.6-flash']);
    expect(quickLaneNoThinkModels({ QUICK_LANE_NO_THINK_MODELS: ' qwen3.6-flash , gw:fast , qwen3.6-flash ,, ' })).toEqual(['qwen3.6-flash', 'gw:fast']);
    expect(quickLaneNoThinkModels({ QUICK_LANE_NO_THINK_MODELS: Array.from({ length: 20 }, (_, i) => `m${i}`).join(',') })).toHaveLength(QUICK_LANE_NO_THINK_MAX_CANDIDATES);
  });
});

describe('which model a quick turn answers on', () => {
  it('an always-thinking Quick model ⇒ the first servable thinking-off candidate', async () => {
    const d = deps();
    expect(await quickLaneNoThinkModel('glm-5.3-flash', d)).toEqual({ model: 'deepseek-flash', from: 'glm-5.3-flash', reason: 'always_thinks' });
    expect(d.unservable).toHaveBeenCalledWith('deepseek-flash');
    expect(await quickLaneNoThinkModel('kimi-k3', deps())).toMatchObject({ model: 'deepseek-flash', from: 'kimi-k3' });
  });

  it('a candidate that cannot be served here (no key) is skipped for the next', async () => {
    const d = deps({ unservable: jest.fn(async (spec: string) => (spec === 'deepseek-flash' ? 'add DEEPSEEK_API_KEY' : null)) });
    expect(await quickLaneNoThinkModel('glm-5.3-flash', d)).toMatchObject({ model: 'qwen3.6-flash' });
  });

  it('a candidate whose payload does NOT switch thinking off is never used; one that cannot be resolved is skipped', async () => {
    const d = deps({ env: { QUICK_LANE_NO_THINK_MODELS: 'kimi-k3,gw:missing,qwen3.6-flash' } });
    expect(await quickLaneNoThinkModel('glm-5.3-flash', d)).toMatchObject({ model: 'qwen3.6-flash' });
    expect(d.unservable).not.toHaveBeenCalledWith('kimi-k3');
  });

  it('nothing usable ⇒ null: the seat answers', async () => {
    expect(await quickLaneNoThinkModel('glm-5.3-flash', deps({ unservable: jest.fn(async () => 'no key') }))).toBeNull();
    expect(await quickLaneNoThinkModel('glm-5.3-flash', deps({ env: { QUICK_LANE_NO_THINK_MODELS: 'glm-5.3-flash' } }))).toBeNull(); // never "swaps" to itself
  });

  it('a Quick model that already runs thinking-off, or one this module knows nothing about, is left alone', async () => {
    for (const m of ['deepseek-flash', 'qwen3.6-flash']) {
      const d = deps();
      expect(await quickLaneNoThinkModel(m, d)).toBeNull();
      expect(d.unservable).not.toHaveBeenCalled();
    }
    table['gw:house-model'] = P('house-model', { max_tokens: 100 });
    expect(await quickLaneNoThinkModel('gw:house-model', deps())).toBeNull();
    delete table['gw:house-model'];
  });

  it('the kill switch, an empty model and a resolve failure all leave the lane alone — never a throw', async () => {
    expect(await quickLaneNoThinkModel('glm-5.3-flash', deps({ env: { QUICK_LANE_NO_THINK_DISABLED: '1' } }))).toBeNull();
    expect(await quickLaneNoThinkModel('', deps())).toBeNull();
    expect(await quickLaneNoThinkModel('glm-5.3-flash', deps({ resolve: jest.fn(async () => { throw new Error('registry down'); }) }))).toBeNull();
    expect(await quickLaneNoThinkModel('glm-5.3-flash', deps({ unservable: jest.fn(async () => { throw new Error('probe down'); }) }))).toBeNull();
  });
});

describe('the memo', () => {
  it('one (model, user) is judged once a minute; another user, another list or a later minute is judged again', async () => {
    const d = deps();
    let t = 1_000_000;
    const now = () => t;
    expect(await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', d, now)).toMatchObject({ model: 'deepseek-flash' });
    expect(await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', d, now)).toMatchObject({ model: 'deepseek-flash' });
    expect(d.resolve).toHaveBeenCalledTimes(2); // the quick model + the first candidate, once
    await quickLaneNoThinkModelCached('glm-5.3-flash', 'u2', d, now);
    expect(d.resolve).toHaveBeenCalledTimes(4);
    t += 61_000;
    await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', d, now);
    expect(d.resolve).toHaveBeenCalledTimes(6);
    const other = deps({ env: { QUICK_LANE_NO_THINK_MODELS: 'qwen3.6-flash' } });
    expect(await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', other, now)).toMatchObject({ model: 'qwen3.6-flash' });
  });

  it('a "leave it alone" verdict is memoised too, and the kill switch bypasses the memo', async () => {
    const d = deps();
    expect(await quickLaneNoThinkModelCached('deepseek-flash', 'u1', d)).toBeNull();
    expect(await quickLaneNoThinkModelCached('deepseek-flash', 'u1', d)).toBeNull();
    expect(d.resolve).toHaveBeenCalledTimes(1);
    await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', deps());
    expect(await quickLaneNoThinkModelCached('glm-5.3-flash', 'u1', deps({ env: { QUICK_LANE_NO_THINK_DISABLED: '1' } }))).toBeNull();
  });
});
