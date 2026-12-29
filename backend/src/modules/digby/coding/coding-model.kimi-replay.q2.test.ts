/**
 * build 2026-10-08 Q-2 — Kimi K3 reasoning replay matched by FAMILY.
 *
 * REPLAY SHAPE (context.md §1.7, agent.ts:4280 before this change): the loop replayed reasoning_content
 * only when `provider.model === 'kimi-k3'`, so the owner's gateway Kimi seat
 * (`exampleorg-litellm:api-optimize-moonshot-kimi-k3` — 2,098 chat + 197 coding runs in 14 days) never carried its
 * reasoning back, against Moonshot's Preserved-Thinking contract. Pins: the predicate; the one corrective
 * retry when a gateway REJECTS the field (and only then — never on "reasoning_content is missing"); the latch.
 */
import { Readable } from 'stream';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
const mockRecordLoopMetric: jest.Mock = jest.fn();
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: (...a: any[]) => mockRecordLoopMetric(...a),
}));

import axios from 'axios';
import {
  replaysReasoning, runModelTurn, latchReasoningReplayOff, reasoningReplayLatchedOff, __resetReasoningReplayLatchForTests,
  __resetReasoningEffortLatchForTests, stripReasoningContent, isReasoningContentRejection, type ProviderConfig,
  buildTurnPayload, applyGlmPreservedThinking, isClearThinkingRejection, isPreservedThinkingSuspect400, resolveProvider, THINKING_OFF_EXTRA,
} from './coding-model';

const mockPost = (axios as any).post as jest.Mock;
const GATEWAY_KIMI: ProviderConfig = { url: 'https://llm.example.test/v1/chat/completions', apiKey: 'sk', model: 'api-optimize-moonshot-kimi-k3', spec: 'exampleorg-litellm:api-optimize-moonshot-kimi-k3', label: 'exampleorg-litellm (custom endpoint)', extra: {}, reasoningEffort: 'auto' };
const GATEWAY_GLM: ProviderConfig = { ...GATEWAY_KIMI, model: 'api-optimize-zai-glm-5.3', spec: 'exampleorg-litellm:api-optimize-zai-glm-5.3' };
const BUILTIN_KIMI: ProviderConfig = { url: 'https://api.moonshot.ai/v1/chat/completions', apiKey: 'k', model: 'kimi-k3', label: 'Moonshot direct', extra: {} };
const http400 = (body: string) => Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: Readable.from([`{"error":{"message":${JSON.stringify(body)}}}`]) } });
const okStream = () => ({ data: Readable.from(['data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']) });
const HISTORY = [
  { role: 'user', content: 'check the queue' },
  { role: 'assistant', content: 'Probing.', reasoning_content: 'I should list the queue first.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'list_feedback', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 't1', content: 'ok' },
];

beforeEach(() => {
  jest.clearAllMocks();
  __resetReasoningReplayLatchForTests();
  __resetReasoningEffortLatchForTests();
  delete process.env.KIMI_REASONING_REPLAY_FAMILY_DISABLED;
  delete process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED;
});
afterAll(() => { delete process.env.KIMI_REASONING_REPLAY_FAMILY_DISABLED; delete process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED; });

describe('replaysReasoning — Kimi K3 by family', () => {
  it('the built-in kimi-k3 replays (unchanged); the GATEWAY Kimi seat and Moonshot k3.1-pro replay too', () => {
    expect(replaysReasoning(BUILTIN_KIMI)).toBe(true);
    expect(replaysReasoning(GATEWAY_KIMI)).toBe(true);
    expect(replaysReasoning({ url: 'https://api.kimi.com/coding/v1/chat/completions', model: 'k3.1-pro', label: 'moonshot-plan (custom endpoint)' })).toBe(true);
    expect(replaysReasoning({ url: 'https://api.kimi.com/coding/v1/chat/completions', model: 'k3.1-pro-highspeed', label: 'moonshot-plan (custom endpoint)' })).toBe(true);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'k30' })).toBe(false);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'mk3.1' })).toBe(false);
  });
  it('other gateway families and built-ins do not', () => {
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'api-optimize-moonshot-kimi-for-coding' })).toBe(false);
    // a built-in-looking provider (not a custom endpoint) with a gateway id never matches by family
    expect(replaysReasoning({ ...GATEWAY_KIMI, label: 'Moonshot direct' })).toBe(false);
    // pre-V4 DeepSeek stays off
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'deepseek-chat' })).toBe(false);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'deepseek-v3' })).toBe(false);
  });

  it('DeepSeek V4+ families replay reasoning_content across tool steps (built-in deepseek-flash + V4.1 1214 custom endpoints) and honour the latch', () => {
    const DS_BUILTIN = { url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash', label: 'DeepSeek direct' };
    const DS_1214 = { url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'deepseek-v4.1-flash-1214', label: 'dashscope-plan (custom endpoint)' };
    expect(replaysReasoning(DS_BUILTIN)).toBe(true);
    expect(replaysReasoning(DS_1214)).toBe(true);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'api-deepseek-v4' })).toBe(true);
    expect(replaysReasoning({ ...DS_1214, label: 'DeepSeek direct' })).toBe(false);
    latchReasoningReplayOff(DS_1214);
    expect(replaysReasoning(DS_1214)).toBe(false);
    expect(replaysReasoning(DS_BUILTIN)).toBe(true);
  });

  // Port of public 8622cee (#76): GLM + MiniMax join the replay set — the vendor
  // contracts REQUIRE the complete unmodified reasoning_content replayed
  // (Z.AI Preserved Thinking; MiniMax full-session retention).
  it('GLM families replay: the gateway GLM seat, the ZAI direct built-ins, and MiniMax ids', () => {
    expect(replaysReasoning(GATEWAY_GLM)).toBe(true);
    expect(replaysReasoning({ url: 'https://api.z.ai/x', model: 'glm-5.3', label: 'ZAI direct' })).toBe(true);
    expect(replaysReasoning({ url: 'https://api.z.ai/x', model: 'glm-5.3-flash', label: 'ZAI direct (GLM-5.3 Flash)' })).toBe(true);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'api-optimize-zai-glm-5.3-flash' })).toBe(true);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'minimax-m3.1-flash' })).toBe(true);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'MiniMax-M3' })).toBe(true);
    // near-misses stay off
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'glm-5.2' })).toBe(false);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'notminimax-m3' })).toBe(false);
    // a non-custom provider carrying a GLM-looking gateway id is never matched by family
    expect(replaysReasoning({ ...GATEWAY_GLM, label: 'ZAI direct' })).toBe(false);
  });
  it('the GLM/MiniMax extension has its own kill switch that leaves Kimi untouched', () => {
    process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED = '1';
    expect(replaysReasoning(GATEWAY_GLM)).toBe(false);
    expect(replaysReasoning({ url: 'https://api.z.ai/x', model: 'glm-5.3', label: 'ZAI direct' })).toBe(false);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'minimax-m3' })).toBe(false);
    expect(replaysReasoning(BUILTIN_KIMI)).toBe(true); // Kimi unaffected
    expect(replaysReasoning(GATEWAY_KIMI)).toBe(true); // Kimi family unaffected
  });
  it('the latch covers the new families — the gateway seat AND the Z.AI built-in (self-heal), per (endpoint, model)', () => {
    latchReasoningReplayOff(GATEWAY_GLM);
    expect(replaysReasoning(GATEWAY_GLM)).toBe(false);
    expect(replaysReasoning({ ...GATEWAY_KIMI, model: 'api-optimize-zai-glm-5.3-flash' })).toBe(true); // a DIFFERENT model id is not latched
    const ZAI = { url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-5.3', label: 'ZAI direct' };
    latchReasoningReplayOff(ZAI);
    expect(replaysReasoning(ZAI)).toBe(false);
  });
  it('kill switch KIMI_REASONING_REPLAY_FAMILY_DISABLED=1 restores the bare-id match; a latched endpoint stops', () => {
    process.env.KIMI_REASONING_REPLAY_FAMILY_DISABLED = '1';
    expect(replaysReasoning(GATEWAY_KIMI)).toBe(false);
    expect(replaysReasoning(BUILTIN_KIMI)).toBe(true);
    delete process.env.KIMI_REASONING_REPLAY_FAMILY_DISABLED;
    latchReasoningReplayOff(GATEWAY_KIMI);
    expect(replaysReasoning(GATEWAY_KIMI)).toBe(false);
    expect(replaysReasoning(BUILTIN_KIMI)).toBe(true);
  });
});

describe('runModelTurn — a gateway that REJECTS reasoning_content', () => {
  const EXTRA_400 = 'litellm.BadRequestError: Extra inputs are not permitted: messages.1.reasoning_content';
  it('retries ONCE without the field, latches the replay off for that endpoint+model, records reasoning_replay rejected_latched', async () => {
    mockPost.mockRejectedValueOnce(http400(EXTRA_400)).mockResolvedValueOnce(okStream());
    const r = await runModelTurn(GATEWAY_KIMI, HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].messages.some((m: any) => 'reasoning_content' in m)).toBe(true);
    expect(mockPost.mock.calls[1][1].messages.some((m: any) => 'reasoning_content' in m)).toBe(false);
    expect(mockPost.mock.calls[1][1].messages.find((m: any) => m.role === 'assistant').tool_calls).toHaveLength(1); // linkage intact
    expect(reasoningReplayLatchedOff(GATEWAY_KIMI)).toBe(true);
    await new Promise((r2) => setImmediate(r2));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reasoning_replay', meta: expect.objectContaining({ outcome: 'rejected_latched', model: 'api-optimize-moonshot-kimi-k3' }) }));
  });
  it('never strips on the OPPOSITE complaint ("reasoning_content is missing") or for a built-in', async () => {
    const missing = http400('thinking is enabled but reasoning_content is missing in assistant tool call message at index 1');
    mockPost.mockRejectedValueOnce(missing);
    await expect(runModelTurn(GATEWAY_KIMI, HISTORY, undefined, {})).rejects.toBe(missing);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(reasoningReplayLatchedOff(GATEWAY_KIMI)).toBe(false);
    // A built-in (Moonshot direct) is never stripped — whatever its own cache-param retry does, every
    // request it sends still carries the field.
    mockPost.mockReset();
    mockPost.mockImplementation(async () => { throw http400(EXTRA_400); });
    await expect(runModelTurn(BUILTIN_KIMI, HISTORY, undefined, {})).rejects.toBeTruthy();
    expect(mockPost.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const call of mockPost.mock.calls) expect(call[1].messages.some((m: any) => 'reasoning_content' in m)).toBe(true);
    expect(reasoningReplayLatchedOff(BUILTIN_KIMI)).toBe(false);
    mockPost.mockReset();
  });
  it('the rejection matcher and the strip helper', () => {
    expect(isReasoningContentRejection(EXTRA_400)).toBe(true);
    expect(isReasoningContentRejection('messages.1.reasoning_content: Extra inputs are not permitted')).toBe(true);
    expect(isReasoningContentRejection('Unrecognized request argument supplied: reasoning_content')).toBe(true);
    expect(isReasoningContentRejection('reasoning_content is missing in assistant tool call message')).toBe(false);
    expect(isReasoningContentRejection('invalid request: reasoning_content is required when thinking is enabled')).toBe(false);
    const stripped = stripReasoningContent(HISTORY);
    expect(stripped[1]).not.toHaveProperty('reasoning_content');
    expect(HISTORY[1]).toHaveProperty('reasoning_content'); // input untouched
  });
});

// ── Port of public 8622cee (#76): GLM Preserved Thinking + the self-heal ladder ──
const ZAI_GLM: ProviderConfig = { url: 'https://api.z.ai/api/paas/v4/chat/completions', apiKey: 'k', model: 'glm-5.3', label: 'ZAI direct', extra: { thinking: { type: 'enabled' }, reasoning_effort: 'max' } };
const GLM_HISTORY = [
  { role: 'user', content: 'check the queue' },
  { role: 'assistant', content: 'Probing.', reasoning_content: 'I should list the queue first.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'list_feedback', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 't1', content: 'ok' },
];
const MSGS = [{ role: 'user', content: 'hi' }];

describe('applyGlmPreservedThinking / buildTurnPayload — clear_thinking:false for GLM families only', () => {
  it('the ZAI direct built-ins carry clear_thinking:false on the REQUEST; resolveProvider extras stay unchanged (seat-call byte-identical)', () => {
    const full = resolveProvider('glm-5.3');
    expect(full.extra.thinking).toEqual({ type: 'enabled' });
    expect(buildTurnPayload(full, MSGS, undefined).thinking).toEqual({ type: 'enabled', clear_thinking: false });
    expect(full.extra.thinking).toEqual({ type: 'enabled' }); // never mutated
    const flash = resolveProvider('glm-5.3-flash');
    expect(buildTurnPayload(flash, MSGS, undefined).thinking).toEqual({ type: 'enabled', clear_thinking: false });
  });
  it('other families never get it', () => {
    for (const id of ['kimi-k3', 'deepseek-flash', 'qwen3.6-27b'] as const) {
      expect(buildTurnPayload(resolveProvider(id), MSGS, undefined).thinking?.clear_thinking).toBeUndefined();
    }
  });
  it('a custom GLM seat: kept only where the hygiene keeps thinking (reasoningEffort supported); a thinkingOff seat never', () => {
    expect(buildTurnPayload(GATEWAY_GLM, MSGS, undefined)).not.toHaveProperty('thinking'); // 'auto' ⇒ hygiene strips thinking, as before
    expect(buildTurnPayload({ ...GATEWAY_GLM, reasoningEffort: 'supported' }, MSGS, undefined).thinking).toEqual({ type: 'enabled', clear_thinking: false });
    const off = buildTurnPayload({ ...GATEWAY_GLM, reasoningEffort: 'supported', extra: { ...THINKING_OFF_EXTRA } }, MSGS, undefined);
    expect(off.thinking).toBeUndefined();
    const p: Record<string, any> = { thinking: { type: 'disabled' } };
    applyGlmPreservedThinking(ZAI_GLM, p);
    expect(p.thinking).toEqual({ type: 'disabled' });
  });
  it('the kill switch and the latch both remove it', () => {
    process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED = '1';
    expect(buildTurnPayload(ZAI_GLM, MSGS, undefined).thinking).toEqual({ type: 'enabled' });
    delete process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED;
    latchReasoningReplayOff(ZAI_GLM);
    expect(buildTurnPayload(ZAI_GLM, MSGS, undefined).thinking).toEqual({ type: 'enabled' });
  });
  it('classifiers: clear_thinking named; the safety net only on parameter-shaped 400s', () => {
    expect(isClearThinkingRejection('Invalid parameter: thinking.clear_thinking')).toBe(true);
    expect(isClearThinkingRejection('model not found')).toBe(false);
    expect(isPreservedThinkingSuspect400('{"code":"1210","message":"Invalid API parameter, please check the documentation."}')).toBe(true);
    expect(isPreservedThinkingSuspect400('messages parameter is illegal (1214)')).toBe(true);
    expect(isPreservedThinkingSuspect400('Prompt exceeds max length (1261)')).toBe(false);
    expect(isPreservedThinkingSuspect400('maximum context length is 131072 tokens')).toBe(false);
    expect(isPreservedThinkingSuspect400('The `reasoning_content` in the thinking mode must be passed back to the API.')).toBe(false);
    expect(isPreservedThinkingSuspect400('invalid request: reasoning_content is required when thinking is enabled')).toBe(false);
    expect(isPreservedThinkingSuspect400('')).toBe(false);
  });
});

describe('runModelTurn — the GLM replay self-heals (the prod Z.AI key cannot be probed from a dev session)', () => {
  it('the first request carries the replayed reasoning_content AND clear_thinking:false', async () => {
    mockPost.mockResolvedValueOnce(okStream());
    const r = await runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    const body = mockPost.mock.calls[0][1];
    expect(body.thinking).toEqual({ type: 'enabled', clear_thinking: false });
    expect(body.messages.find((m: any) => m.role === 'assistant').reasoning_content).toBe('I should list the queue first.');
  });
  it('a 400 rejecting reasoning_content on the Z.AI BUILT-IN: one retry without it (and without clear_thinking), latched', async () => {
    mockPost.mockRejectedValueOnce(http400('Unrecognized request argument supplied: reasoning_content')).mockResolvedValueOnce(okStream());
    const r = await runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    const second = mockPost.mock.calls[1][1];
    expect(second.messages.some((m: any) => 'reasoning_content' in m)).toBe(false);
    expect(second.messages.find((m: any) => m.role === 'assistant').tool_calls).toHaveLength(1); // linkage intact
    expect(second.thinking).toEqual({ type: 'enabled' });
    expect(reasoningReplayLatchedOff(ZAI_GLM)).toBe(true);
    expect(replaysReasoning(ZAI_GLM)).toBe(false);
    await new Promise((r2) => setImmediate(r2));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reasoning_replay', meta: expect.objectContaining({ outcome: 'rejected_latched', via: 'reasoning_content', model: 'glm-5.3' }) }));
  });
  it('a 400 naming clear_thinking (first turn, nothing replayed yet): one retry without it, latched', async () => {
    mockPost.mockRejectedValueOnce(http400('Invalid parameter thinking.clear_thinking')).mockResolvedValueOnce(okStream());
    const r = await runModelTurn(ZAI_GLM, MSGS, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost.mock.calls[0][1].thinking).toEqual({ type: 'enabled', clear_thinking: false });
    expect(mockPost.mock.calls[1][1].thinking).toEqual({ type: 'enabled' });
    expect(reasoningReplayLatchedOff(ZAI_GLM)).toBe(true);
  });
  it('a GENERIC parameter 400 (Z.AI 1210, names neither field): retried once without both, latched only because the retry succeeded', async () => {
    mockPost.mockRejectedValueOnce(http400('{"code":"1210","message":"Invalid API parameter, please check the documentation."}')).mockResolvedValueOnce(okStream());
    const r = await runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][1].messages.some((m: any) => 'reasoning_content' in m)).toBe(false);
    expect(mockPost.mock.calls[1][1].thinking).toEqual({ type: 'enabled' });
    expect(reasoningReplayLatchedOff(ZAI_GLM)).toBe(true);
    await new Promise((r2) => setImmediate(r2));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reasoning_replay', meta: expect.objectContaining({ via: 'generic_400', model: 'glm-5.3' }) }));
  });
  it('a generic 400 NOT caused by the replay: one safety-net retry, then the real error surfaces and NOTHING is latched', async () => {
    const generic = '{"code":"1210","message":"Invalid API parameter, please check the documentation."}';
    mockPost.mockRejectedValueOnce(http400(generic)).mockRejectedValueOnce(http400(generic));
    await expect(runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(reasoningReplayLatchedOff(ZAI_GLM)).toBe(false);
  });
  it('a size-shaped 400 never takes the safety net (no extra request, no latch)', async () => {
    mockPost.mockRejectedValueOnce(http400('Prompt exceeds max length (1261)'));
    await expect(runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(reasoningReplayLatchedOff(ZAI_GLM)).toBe(false);
  });
  it('a LATCHED endpoint strips stored reasoning up front — no second 400 on later turns', async () => {
    latchReasoningReplayOff(ZAI_GLM);
    mockPost.mockResolvedValueOnce(okStream());
    await runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {});
    expect(mockPost).toHaveBeenCalledTimes(1);
    const body = mockPost.mock.calls[0][1];
    expect(body.messages.some((m: any) => 'reasoning_content' in m)).toBe(false);
    expect(body.thinking).toEqual({ type: 'enabled' });
  });
  it('under the kill switch no clear_thinking rides the request', async () => {
    process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED = '1';
    mockPost.mockResolvedValueOnce(okStream());
    await runModelTurn(ZAI_GLM, MSGS, undefined, {});
    expect(mockPost.mock.calls[0][1].thinking).toEqual({ type: 'enabled' });
  });
  it('under the kill switch the built-in ladder is the pre-port one: no strip rung, no safety net, no pre-strip (ONE request, the 400 surfaces)', async () => {
    process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED = '1';
    // history reasoning from another seat (a Kimi-era turn) — exactly what the old ladder sent
    mockPost.mockRejectedValueOnce(http400('{"code":"1210","message":"Invalid API parameter, please check the documentation."}'));
    await expect(runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].messages.some((m: any) => 'reasoning_content' in m)).toBe(true);
    mockPost.mockReset();
    latchReasoningReplayOff(ZAI_GLM); // even a latched endpoint is not pre-stripped under the switch
    mockPost.mockResolvedValueOnce(okStream());
    await runModelTurn(ZAI_GLM, GLM_HISTORY, undefined, {});
    expect(mockPost.mock.calls[0][1].messages.some((m: any) => 'reasoning_content' in m)).toBe(true);
  });
});
