/**
 * The reasoning-effort CAP for bounded custom seats.
 *
 * A bounded non-streaming seat (Helper digests, Utility, capability seats) on
 * a custom endpoint is sent the thinking-off directive and has its
 * reasoning_effort stripped. Some vendors silently ignore that directive and
 * count reasoning tokens INSIDE max_tokens, so with no effort key the model
 * runs at the vendor's default (often the highest) effort and stochastically
 * spends the whole budget thinking: 200, finish_reason 'length', content ''.
 * Every such digest then failed with HelperEmptyAnswerError and fell back to
 * the built-in seat — one wasted call on every digest, forever. The same call
 * with reasoning_effort 'low' answers in full.
 *
 * The fix: on an empty answer WITH reasoning from a custom seat, retry ONCE at
 * reasoning_effort 'low' and latch that cap per (url, model) so later calls
 * start there. A still-empty retry throws as before (the seat health fallback
 * keeps its path) and latches 'none' so later calls never pay two round-trips.
 */

import axios from 'axios';
import {
  runHelperCompletion,
  HelperEmptyAnswerError,
  __resetThinkingOffLatchForTests,
  __resetEffortCapLatchesForTests,
} from './helper-completion';
import { __resetReasoningEffortLatchForTests, latchReasoningEffort } from './coding-model';
import type { ProviderConfig } from './coding-model';

jest.mock('axios');
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const post = axios.post as jest.Mock;

/** A bounded custom seat as the run path resolves it (custom endpoint label + spec). */
const CUSTOM_SEAT: ProviderConfig = {
  url: 'https://llm.example.test/v1/chat/completions',
  apiKey: 'test-key',
  model: 'thinking-flash',
  spec: 'vendor:thinking-flash',
  label: 'vendor (custom endpoint)',
  extra: {},
};

/** A built-in seat: its vendor thinking shape is already explicit, so it never grows the retry. */
const BUILT_IN: ProviderConfig = {
  url: 'https://llm.example.test/v1/chat/completions',
  apiKey: 'test-key',
  model: 'thinking-flash',
  label: 'vendor direct',
  extra: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
};

/** 200 with the whole budget burned on reasoning and no prose. */
const BURNED = { data: { choices: [{ message: { content: '', reasoning_content: 'long chain of thought that ate the whole cap' }, finish_reason: 'length' }] } };
const GOOD = { data: { choices: [{ message: { content: 'A tight digest of the six sources.' }, finish_reason: 'stop' }] } };

const CALL = [{ role: 'user', content: 'Digest these web sources…' }] as Array<{ role: string; content: string }>;
const OPTS = { maxTokens: 800, temperature: 0.3, timeoutMs: 60_000 };

beforeEach(() => {
  post.mockReset();
  __resetThinkingOffLatchForTests();
  __resetEffortCapLatchesForTests?.();
  __resetReasoningEffortLatchForTests();
});

describe('bounded custom seat — the burned-budget empty answer', () => {
  it('retries ONCE at reasoning_effort "low" and serves the retry\'s text', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    const r = await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS);
    expect(r.text).toBe('A tight digest of the six sources.');
    expect(post).toHaveBeenCalledTimes(2);
    // The first call is today's shape: thinking-off directive, no effort key.
    expect(post.mock.calls[0][1]).toMatchObject({ model: 'thinking-flash', max_tokens: 800, chat_template_kwargs: { enable_thinking: false } });
    expect(post.mock.calls[0][1].reasoning_effort).toBeUndefined();
    // The retry carries the knob the vendor honours — never 'max'.
    expect(post.mock.calls[1][1].reasoning_effort).toBe('low');
  });

  it('the cap is LATCHED — the next call on the same endpoint+model starts at "low"', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS);
    post.mockReset();
    post.mockResolvedValueOnce(GOOD);
    const r2 = await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS);
    expect(r2.text).toBe('A tight digest of the six sources.');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].reasoning_effort).toBe('low');
  });

  it('a STILL-empty retry throws HelperEmptyAnswerError, exactly one retry, never a loop', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(BURNED);
    const err = await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(HelperEmptyAnswerError);
    expect(err.message).toContain('thinking-flash');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('a retry that errors (transport / HTTP) surfaces the original empty-answer error and latches nothing', async () => {
    post.mockResolvedValueOnce(BURNED).mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { response: { status: 503 } }));
    await expect(runHelperCompletion(CUSTOM_SEAT, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    // Nothing latched: the next burned call still gets its one low-effort retry.
    post.mockReset();
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    const r = await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS);
    expect(r.text).toBe('A tight digest of the six sources.');
    expect(post.mock.calls[1][1].reasoning_effort).toBe('low');
  });

  it('a BUILT-IN seat never grows the retry', async () => {
    post.mockResolvedValueOnce(BURNED);
    await expect(runHelperCompletion(BUILT_IN, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('an empty answer WITHOUT reasoning is not the burned-budget class — no retry', async () => {
    const trulyEmpty = { data: { choices: [{ message: { content: '' }, finish_reason: 'stop' }] } };
    post.mockResolvedValueOnce(trulyEmpty);
    await expect(runHelperCompletion(CUSTOM_SEAT, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a different (url, model) pair does not inherit another seat\'s latched cap', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS);
    post.mockReset();
    const other: ProviderConfig = { ...CUSTOM_SEAT, model: 'thinking-pro', spec: 'vendor:thinking-pro' };
    post.mockResolvedValueOnce(GOOD);
    await runHelperCompletion(other, CALL, OPTS);
    expect(post.mock.calls[0][1].reasoning_effort).toBeUndefined();
  });

  it('the cap never overrides the effort ladder\'s verdict: a latched \'omit\' is not re-injected', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS); // latch 'low'
    // A call on the SAME endpoint+model that 400'd the param and latched 'omit'.
    latchReasoningEffort(CUSTOM_SEAT, 'omit');
    post.mockReset();
    post.mockResolvedValueOnce(GOOD);
    await runHelperCompletion({ ...CUSTOM_SEAT, extra: { reasoning_effort: 'max' } }, CALL, OPTS);
    expect(post.mock.calls[0][1].reasoning_effort).toBeUndefined();
  });

  it('the cap never substitutes a caller-chosen effort', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(GOOD);
    await runHelperCompletion(CUSTOM_SEAT, CALL, OPTS); // latch 'low'
    post.mockReset();
    post.mockResolvedValueOnce(GOOD);
    // The caller picked 'high'; the standing bounded-seat strip removes it, and
    // the cap must not fill the gap with 'low'.
    await runHelperCompletion({ ...CUSTOM_SEAT, extra: { reasoning_effort: 'high' } }, CALL, OPTS);
    expect(post.mock.calls[0][1].reasoning_effort).toBeUndefined();
  });

  it('the admin\'s reasoningEffort:\'unsupported\' opt-out is honoured: no retry, no cap', async () => {
    const optedOut: ProviderConfig = { ...CUSTOM_SEAT, reasoningEffort: 'unsupported' };
    post.mockResolvedValueOnce(BURNED);
    await expect(runHelperCompletion(optedOut, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('the negative latch: when the low-effort retry ALSO burns, later calls pay ONE round-trip, not two', async () => {
    post.mockResolvedValueOnce(BURNED).mockResolvedValueOnce(BURNED);
    await expect(runHelperCompletion(CUSTOM_SEAT, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    post.mockReset();
    post.mockResolvedValueOnce(BURNED);
    await expect(runHelperCompletion(CUSTOM_SEAT, CALL, OPTS)).rejects.toBeInstanceOf(HelperEmptyAnswerError);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
