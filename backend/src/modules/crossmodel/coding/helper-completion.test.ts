/**
 * helper-completion.ts — the shared NON-STREAMING path for the Helper/Utility
 * seats (owner report 2026-09-08: a default-thinking custom Qwen3-4B on the
 * Helper seat returned EMPTY digests that were served as success).
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

import axios from 'axios';
import {
  extractNonStreamingAnswer, postNonStreamingCompletion, runHelperCompletion,
  HelperEmptyAnswerError, __resetThinkingOffLatchForTests, __resetEffortCapLatchesForTests,
} from './helper-completion';
import type { ProviderConfig } from './coding-model';

const mockPost = (axios as any).post as jest.Mock;

const CUSTOM: ProviderConfig = {
  url: 'https://llm.example.test/v1/chat/completions', apiKey: 'sk-x', model: 'qwen3-4b',
  label: 'exampleorg-litellm (custom endpoint)', extra: {},
};
const BUILT_IN: ProviderConfig = {
  url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', apiKey: 'sk-d', model: 'qwen3.6-27b',
  label: 'DashScope intl (Qwen)', extra: { temperature: 0.5 },
};
// The agent-seat shape of the DeepSeek built-in (coding-model.ts): thinking ON +
// reasoning_effort max — exactly what a fast seat must NOT inherit.
const DEEPSEEK: ProviderConfig = {
  url: 'https://api.deepseek.com/chat/completions', apiKey: 'sk-ds', model: 'deepseek-flash',
  label: 'DeepSeek direct', extra: { reasoning_effort: 'max', thinking: { type: 'enabled' } },
};
const reply = (message: any, finish_reason = 'stop') => ({ data: { choices: [{ message, finish_reason }] } });
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

beforeEach(() => { mockPost.mockReset(); __resetThinkingOffLatchForTests(); __resetEffortCapLatchesForTests(); });

describe('extractNonStreamingAnswer', () => {
  it('plain content passes through trimmed', () => {
    expect(extractNonStreamingAnswer({ message: { content: '  Digest here. ' }, finish_reason: 'stop' }))
      .toEqual({ text: 'Digest here.', hadReasoning: false, finishReason: 'stop' });
  });
  it('strips a CLOSED leading <think> block and flags reasoning', () => {
    expect(extractNonStreamingAnswer({ message: { content: '<think>hmm</think>\nAnswer' } }))
      .toMatchObject({ text: 'Answer', hadReasoning: true });
  });
  it('an UNCLOSED <think> block (budget ran out mid-thought) is NOT prose — text is empty', () => {
    expect(extractNonStreamingAnswer({ message: { content: '<think>Okay, the user wants me to digest…' }, finish_reason: 'length' }))
      .toEqual({ text: '', hadReasoning: true, finishReason: 'length' });
  });
  it('reasoning_content with empty content → empty text, reasoning flagged (vLLM reasoning parser on)', () => {
    expect(extractNonStreamingAnswer({ message: { content: '', reasoning_content: 'thinking…' }, finish_reason: 'length' }))
      .toEqual({ text: '', hadReasoning: true, finishReason: 'length' });
  });
  it('tolerates a missing choice', () => {
    expect(extractNonStreamingAnswer(undefined)).toEqual({ text: '', hadReasoning: false, finishReason: null });
  });
});

describe('postNonStreamingCompletion — thinking-off directive', () => {
  it('CUSTOM endpoints get chat_template_kwargs.enable_thinking=false; built-ins are sent untouched', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-4b', messages: [] }, { timeout: 1000 });
    expect(mockPost.mock.calls[0][1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    await postNonStreamingCompletion(BUILT_IN, { model: 'qwen3.6-27b', messages: [] }, { timeout: 1000 });
    expect('chat_template_kwargs' in mockPost.mock.calls[1][1]).toBe(false);
  });

  it('DeepSeek built-ins get the vendor thinking-off switch and lose the spread-in reasoning_effort (V4.1 Flash thinks by default)', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DEEPSEEK, { model: 'deepseek-flash', messages: [], max_tokens: 512, ...DEEPSEEK.extra }, { timeout: 1000 });
    const sent = mockPost.mock.calls[0][1];
    expect(sent.thinking).toEqual({ type: 'disabled' });
    expect('reasoning_effort' in sent).toBe(false);
    expect(sent.max_tokens).toBe(512);
    // Not the vLLM directive — DeepSeek has its own switch.
    expect('chat_template_kwargs' in sent).toBe(false);
    // Exactly one POST: no retry dance for a built-in.
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('keepThinking preserves the seat extras (reflection wants the reasoning); a DeepSeek CUSTOM endpoint is not treated as the built-in', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DEEPSEEK, { model: 'deepseek-flash', messages: [], ...DEEPSEEK.extra }, { timeout: 1000, keepThinking: true });
    expect(mockPost.mock.calls[0][1]).toMatchObject({ reasoning_effort: 'max', thinking: { type: 'enabled' } });
    const customDeepSeek: ProviderConfig = { ...DEEPSEEK, label: 'my-proxy (custom endpoint)', extra: {} };
    await postNonStreamingCompletion(customDeepSeek, { model: 'deepseek-flash', messages: [] }, { timeout: 1000 });
    // Custom-endpoint path: the vLLM-style directive, not the DeepSeek switch.
    expect(mockPost.mock.calls[1][1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    expect('thinking' in mockPost.mock.calls[1][1]).toBe(false);
  });

  it('a 4xx on the directive retries WITHOUT it once and latches off for that model', async () => {
    mockPost.mockRejectedValueOnce(http(400)).mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-4b', messages: [] }, { timeout: 1000 });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect('chat_template_kwargs' in mockPost.mock.calls[1][1]).toBe(false);
    // Latched: the next call for the same model skips the directive entirely.
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-4b', messages: [] }, { timeout: 1000 });
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect('chat_template_kwargs' in mockPost.mock.calls[2][1]).toBe(false);
  });

  it('2026-11-16 (title-outage root cause): a 429 rate-limit is NOT a directive verdict — NEVER latched, and the call is not re-sent blind', async () => {
    // The measured case: one busy-minute 429 on the utility 27B used to latch
    // the directive off for the whole process lifetime; every later title call
    // then burned its 1536-token budget on reasoning and answered EMPTY.
    mockPost.mockRejectedValueOnce(http(429)).mockResolvedValue(reply({ content: 'OK' }));
    await expect(postNonStreamingCompletion(CUSTOM, { model: 'qwen3-27b', messages: [] }, { timeout: 1000 }))
      .rejects.toThrow('HTTP 429');
    // The 429 judged the REQUEST, not the param: no blind retry into the same
    // (still rate-limited) wall — exactly one attempt this call.
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    // NOT latched: the very next call sends the directive again and succeeds.
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-27b', messages: [] }, { timeout: 1000 });
    expect(mockPost.mock.calls[1][1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
  });

  it('2026-11-16: a 404 latches (it IS a verdict on the directive leg) while a 429 never does — the two arms are not conflated', async () => {
    // Adversarial-review gap: the 429 exemption must not leak into the other
    // 4xx. A 404 means this route/model does not take the directive, so it
    // latches exactly like a 400 — the next call goes WITHOUT it.
    mockPost.mockRejectedValueOnce(http(404)).mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-27b', messages: [] }, { timeout: 1000 });
    expect(mockPost).toHaveBeenCalledTimes(2); // retried once, without the directive
    expect('chat_template_kwargs' in mockPost.mock.calls[1][1]).toBe(false);
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-27b', messages: [] }, { timeout: 1000 });
    // LATCHED: the third call never sends the directive again.
    expect('chat_template_kwargs' in mockPost.mock.calls[2][1]).toBe(false);
  });

  it('a 5xx / transport error is NOT treated as a directive rejection (no retry, propagates)', async () => {
    mockPost.mockRejectedValueOnce(http(503));
    await expect(postNonStreamingCompletion(CUSTOM, { model: 'qwen3-4b', messages: [] }, { timeout: 1000 })).rejects.toThrow('HTTP 503');
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('an admin-flagged "no-think" provider already carries the directive in extra — not doubled, and a 4xx surfaces', async () => {
    const flagged: ProviderConfig = { ...CUSTOM, extra: { chat_template_kwargs: { enable_thinking: false } } };
    mockPost.mockRejectedValueOnce(http(400));
    await expect(postNonStreamingCompletion(flagged, { ...flagged.extra, model: 'qwen3-4b', messages: [] }, { timeout: 1000 })).rejects.toThrow('HTTP 400');
    expect(mockPost).toHaveBeenCalledTimes(1); // the admin asked for it explicitly — honest failure, no silent drop
  });

  it('keyless custom endpoints send NO Authorization header', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion({ ...CUSTOM, apiKey: undefined }, { model: 'qwen3-4b', messages: [] }, { timeout: 1000 });
    expect(mockPost.mock.calls[0][2].headers.Authorization).toBeUndefined();
  });
});

describe('runHelperCompletion', () => {
  it('returns the extracted answer with the seat payload contract (extras first, caller params win, omitParams stripped)', async () => {
    mockPost.mockResolvedValue(reply({ content: '<think>x</think>The digest' }));
    const p: ProviderConfig = { ...BUILT_IN, extra: { temperature: 0.9, max_tokens: 5 }, omitParams: ['stream_options'] };
    const ans = await runHelperCompletion(p, [{ role: 'user', content: 'go' }], { maxTokens: 1400, temperature: 0.3, timeoutMs: 60_000 });
    expect(ans.text).toBe('The digest');
    expect(mockPost.mock.calls[0][1]).toMatchObject({ model: 'qwen3.6-27b', max_tokens: 1400, temperature: 0.3 });
    expect(mockPost.mock.calls[0][2]).toMatchObject({ timeout: 60_000 });
  });

  it('EMPTY answer THROWS HelperEmptyAnswerError naming the model and the fix (the blank-digest bug)', async () => {
    mockPost.mockResolvedValue(reply({ content: '', reasoning_content: 'long chain of thought' }, 'length'));
    const err = await runHelperCompletion(CUSTOM, [{ role: 'user', content: 'go' }], { maxTokens: 1400, timeoutMs: 1000 }).catch(e => e);
    expect(err).toBeInstanceOf(HelperEmptyAnswerError);
    expect(err.message).toContain('qwen3-4b');
    expect(err.message).toContain('spent the budget thinking');
    expect(err.message).toContain('finish_reason=length');
    expect(err.message).toContain('"no-think"');
  });

  it('an unclosed <think> digest is treated as empty, not served as prose', async () => {
    mockPost.mockResolvedValue(reply({ content: '<think>Okay so the sources say' }, 'length'));
    await expect(runHelperCompletion(CUSTOM, [{ role: 'user', content: 'go' }], { maxTokens: 1400, timeoutMs: 1000 }))
      .rejects.toBeInstanceOf(HelperEmptyAnswerError);
  });
});

/**
 * 2026-11-06 — log-signal family 3769b1b3, LEAD of the utility-override class.
 *
 * `utilityChat`'s OVERRIDE leg resolves the Utility seat through
 * resolveRoleModel and admits a BUILT-IN there (`!spec.includes(':')`). When the
 * seat reads back as the built-in `qwen3.6-27b`, that leg posts to DashScope —
 * and this seam applied a thinking-off shape only to DeepSeek built-ins and
 * CUSTOM endpoints, so the DashScope built-in reasoned on every call.
 *
 * Measured live against dashscope-intl (same key, same memory-extraction
 * prompt, 2026-11-06): enable_thinking:false → HTTP 200 in 2,729 ms with zero
 * reasoning tokens; omitted → HTTP 200 in 30,782 ms with 2,008 reasoning
 * tokens. Prod's own warn timeouts were 10/12/15/30 s — all below 30.8 s — so
 * every bounded caller blew its deadline, latched the override off, and the
 * sweep re-filed a REAL recurrence (248 rows/24 h) that had been mis-adjudicated
 * as designed observability. These tests pin the arm, its kill switch, and the
 * keepThinking escape hatch so a later refactor cannot silently drop it again.
 */
describe('2026-11-06 (3769b1b3) — a DashScope Qwen BUILT-IN fast seat reasons by default; the bounded seam must switch it off', () => {
  const DS_QWEN: ProviderConfig = {
    url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
    apiKey: 'sk-d', model: 'qwen3.6-27b', label: 'DashScope intl (Qwen)', extra: { temperature: 0.5 },
  };

  afterEach(() => { delete process.env.FAST_SEAT_QWEN_THINKING_OFF_DISABLED; });

  it('sends enable_thinking:false to a DashScope Qwen3 built-in (the 2.7 s shape, not the 30.8 s one)', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DS_QWEN, { model: 'qwen3.6-27b', messages: [], max_tokens: 512 }, { timeout: 12000 });
    const sent = mockPost.mock.calls[0][1];
    expect(sent.enable_thinking).toBe(false);
    // Exactly one POST — a built-in must never pay a retry dance for this.
    expect(mockPost).toHaveBeenCalledTimes(1);
    // And NOT the vLLM directive (that one belongs to custom endpoints).
    expect('chat_template_kwargs' in sent).toBe(false);
    // Everything the caller asked for survives.
    expect(sent).toMatchObject({ model: 'qwen3.6-27b', max_tokens: 512 });
  });

  it('keepThinking opts out (reflection\'s advisory consult wants the reasoning)', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DS_QWEN, { model: 'qwen3.6-27b', messages: [] }, { timeout: 12000, keepThinking: true });
    expect('enable_thinking' in mockPost.mock.calls[0][1]).toBe(false);
  });

  it('the shared kill switch restores the untouched payload, exactly as on the streamed path', async () => {
    process.env.FAST_SEAT_QWEN_THINKING_OFF_DISABLED = '1';
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DS_QWEN, { model: 'qwen3.6-27b', messages: [] }, { timeout: 12000 });
    expect('enable_thinking' in mockPost.mock.calls[0][1]).toBe(false);
  });

  it('a CUSTOM-endpoint Qwen keeps the vLLM directive (the arm is scoped to DashScope built-ins)', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    const customQwen: ProviderConfig = { ...DS_QWEN, url: 'https://llm.example.test/v1/chat/completions', label: 'exampleorg-litellm (custom endpoint)' };
    await postNonStreamingCompletion(customQwen, { model: 'qwen3.6-27b', messages: [] }, { timeout: 12000 });
    const sent = mockPost.mock.calls[0][1];
    expect(sent.chat_template_kwargs).toEqual({ enable_thinking: false });
    // The DashScope switch is NOT sprayed onto a custom endpoint.
    expect('enable_thinking' in sent).toBe(false);
  });

  it('a non-Qwen DashScope built-in (glm) is untouched — the predicate is model-scoped', async () => {
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    const dsGlm: ProviderConfig = { ...DS_QWEN, model: 'glm-5.3-flash', label: 'DashScope intl (GLM)' };
    await postNonStreamingCompletion(dsGlm, { model: 'glm-5.3-flash', messages: [] }, { timeout: 12000 });
    expect('enable_thinking' in mockPost.mock.calls[0][1]).toBe(false);
  });

  it('the same predicate the STREAMED path uses decides it — one implementation, never a copy', async () => {
    // Regression guard for the actual defect: the streamed twin (fastSeatProvider)
    // already switched DashScope Qwen off; the bounded seam did not. Import both
    // and assert they agree, so a future edit to either cannot re-open the gap.
    const { isDashScopeQwenBuiltInProvider, fastSeatProvider } = require('./coding-model');
    expect(isDashScopeQwenBuiltInProvider(DS_QWEN)).toBe(true);
    expect(fastSeatProvider(DS_QWEN).extra).toMatchObject({ enable_thinking: false });
    mockPost.mockResolvedValue(reply({ content: 'OK' }));
    await postNonStreamingCompletion(DS_QWEN, { model: 'qwen3.6-27b', messages: [] }, { timeout: 12000 });
    expect(mockPost.mock.calls[0][1]).toMatchObject({ enable_thinking: false });
  });
});

describe('2026-09-29 — the agent seats\' max effort never rides a bounded custom-endpoint seat', () => {
  it('reasoning_effort is dropped on both the thinking-off attempt and the fallback; keepThinking keeps it', async () => {
    mockPost.mockRejectedValueOnce(http(400)).mockResolvedValueOnce(reply({ content: 'OK' }));
    await postNonStreamingCompletion(CUSTOM, { model: 'qwen3-4b', messages: [], reasoning_effort: 'max', max_tokens: 64 }, { timeout: 1000 });
    expect(mockPost.mock.calls[0][1]).not.toHaveProperty('reasoning_effort');
    expect(mockPost.mock.calls[0][1]).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    expect(mockPost.mock.calls[1][1]).not.toHaveProperty('reasoning_effort');
    mockPost.mockResolvedValueOnce(reply({ content: 'OK' }));
    await postNonStreamingCompletion({ ...CUSTOM, model: 'qwen3-8b' }, { model: 'qwen3-8b', messages: [], reasoning_effort: 'max' }, { timeout: 1000, keepThinking: true });
    expect(mockPost.mock.calls[2][1].reasoning_effort).toBe('max');
  });
});
