/**
 * Thinking-mode reasoning PASSBACK demand.
 *
 * Some thinking-mode backends reject an agentic tool-continuation whose
 * assistant tool_calls turns carry no reasoning_content:
 *
 *   400 "The `reasoning_content` in the thinking mode must be passed back to the API."
 *
 * The coding loop produces exactly that shape after a mid-run seat failover:
 * the earlier seat's turns were stored without reasoning bytes (it was not a
 * reasoning-replay family), so there is nothing to echo. Before this fix the
 * error matched neither the extra-field rejection nor the missing/required
 * phrasing, no corrective retry fired, and the backoff/shrink ladder resent a
 * byte-identical request until the run died. Continuations inherited the
 * transcript and died the same way.
 *
 * The same history answers 200 with thinking disabled — the documented
 * alternative when the bytes cannot be provided. The fix is one corrective
 * retry with thinking off (effort dropped, stale reasoning_content stripped),
 * latched per (url, model) so later turns pre-apply it. Families whose
 * thinking cannot be turned off are excluded.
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
  LOOP_METRIC_KINDS: { PROVIDER_REJECTED: 'provider_rejected' },
}));

import axios from 'axios';
import {
  runModelTurn,
  isReasoningPassbackDemand,
  isReasoningContentRejection,
  hasReasoninglessToolcallTurn,
  latchThinkingOffRetry,
  thinkingOffRetryLatchedFor,
  __resetThinkingOffRetryLatchForTests,
  __resetReasoningEffortLatchForTests,
  type ProviderConfig,
} from './coding-model';

const mockPost = (axios as any).post as jest.Mock;

// A thinking-mode built-in seat as the coding loop serves it (the failover target).
const THINKING_SEAT: ProviderConfig = {
  url: 'https://api.deepseek.com/chat/completions',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  label: 'thinking seat',
  extra: { reasoning_effort: 'max', thinking: { type: 'enabled' } },
};
// A family whose thinking cannot be disabled (thinking-off is itself a 400).
const ALWAYS_THINKING: ProviderConfig = {
  url: 'https://api.z.ai/api/paas/v4/chat/completions',
  apiKey: 'sk-test',
  model: 'glm-5.3',
  label: 'always-thinking seat',
  extra: { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
};

const http400 = (body: string) => Object.assign(new Error('Request failed with status code 400'), {
  response: { status: 400, data: Readable.from([`{"error":{"message":${JSON.stringify(body)}}}`]) },
});
const okStream = () => ({ data: Readable.from(['data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']) });

/** The failover transcript: earlier tool-call turns stored WITHOUT reasoning bytes. */
const FAILOVER_HISTORY = [
  { role: 'system', content: 'You are a coding agent.' },
  { role: 'user', content: 'Fix the bug.' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'the bug is here' },
];
const PASSBACK_400 = 'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 00000000-0000-0000-0000-000000000000)';

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockReset();
  __resetThinkingOffRetryLatchForTests?.();
  __resetReasoningEffortLatchForTests();
});

describe('reasoning passback demand — detector', () => {
  it('the passback body is a passback demand and NOT the extra-field rejection', () => {
    expect(isReasoningPassbackDemand(PASSBACK_400)).toBe(true);
    expect(isReasoningContentRejection(PASSBACK_400)).toBe(false);
  });
  it('the opposite (extra-field) polarity is never misread as a passback demand', () => {
    const extra = 'messages.1.reasoning_content: Extra inputs are not permitted';
    expect(isReasoningPassbackDemand(extra)).toBe(false);
    expect(isReasoningContentRejection(extra)).toBe(true);
  });
  it('the generic "missing" / "required" phrasings are not a passback demand', () => {
    for (const s of [
      'thinking is enabled but reasoning_content is missing in assistant tool call message at index 1',
      'invalid request: reasoning_content is required when thinking is enabled',
    ]) {
      expect(isReasoningPassbackDemand(s)).toBe(false);
      expect(isReasoningContentRejection(s)).toBe(false);
    }
  });
  it('hasReasoninglessToolcallTurn matches the failover shape, not a reasoning-complete one', () => {
    expect(hasReasoninglessToolcallTurn(FAILOVER_HISTORY)).toBe(true);
    const withRc = FAILOVER_HISTORY.map((m) => (m as any).role === 'assistant' ? { ...(m as any), reasoning_content: 'I read the file first.' } : m);
    expect(hasReasoninglessToolcallTurn(withRc)).toBe(false);
    expect(hasReasoninglessToolcallTurn([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'no tools here' }])).toBe(false);
  });
});

describe('reasoning passback demand — corrective thinking-off retry', () => {
  it('retries ONCE with thinking disabled (+ effort dropped), latches, and the turn completes', async () => {
    mockPost
      .mockRejectedValueOnce(http400(PASSBACK_400))
      .mockResolvedValueOnce(okStream());
    const r = await runModelTurn(THINKING_SEAT, FAILOVER_HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    const first = mockPost.mock.calls[0][1];
    const second = mockPost.mock.calls[1][1];
    expect(first.thinking).toEqual({ type: 'enabled' });
    expect(second.thinking).toEqual({ type: 'disabled' });
    expect(second.reasoning_effort).toBeUndefined();
    expect(second.messages).toEqual(first.messages);
    expect(thinkingOffRetryLatchedFor(THINKING_SEAT)).toBe(true);
    await new Promise((res) => setImmediate(res));
    expect(mockRecordLoopMetric).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'provider_rejected',
      meta: expect.objectContaining({ lane: 'reasoning_passback_thinking_off', outcome: 'repaired', model: 'deepseek-flash' }),
    }));
  });

  it('a LATER turn on the latched endpoint pre-applies thinking-off (no second 400 paid)', async () => {
    latchThinkingOffRetry(THINKING_SEAT);
    mockPost.mockResolvedValueOnce(okStream());
    const r = await runModelTurn(THINKING_SEAT, FAILOVER_HISTORY, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].thinking).toEqual({ type: 'disabled' });
    expect(mockPost.mock.calls[0][1].reasoning_effort).toBeUndefined();
  });

  it('the latch leaves a history that carries reasoning on every tool-call turn untouched', async () => {
    latchThinkingOffRetry(THINKING_SEAT);
    const healthy = FAILOVER_HISTORY.map((m) => (m as any).role === 'assistant' ? { ...(m as any), reasoning_content: 'I read the file first.' } : m);
    mockPost.mockResolvedValueOnce(okStream());
    await runModelTurn(THINKING_SEAT, healthy, undefined, {});
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].thinking).toEqual({ type: 'enabled' });
  });

  it('a mixed history gets its stale reasoning_content STRIPPED on the retry', async () => {
    const mixed = [
      ...FAILOVER_HISTORY,
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'done', reasoning_content: 'bytes from a reasoning-replay turn' },
    ];
    mockPost
      .mockRejectedValueOnce(http400(PASSBACK_400))
      .mockResolvedValueOnce(okStream());
    const r = await runModelTurn(THINKING_SEAT, mixed, undefined, {});
    expect(r.content).toBe('OK');
    const second = mockPost.mock.calls[1][1];
    expect(second.thinking).toEqual({ type: 'disabled' });
    expect(second.messages.some((m: any) => 'reasoning_content' in m)).toBe(false);
  });

  it('a family whose thinking cannot be disabled never takes the retry — the 400 surfaces as before', async () => {
    mockPost.mockRejectedValueOnce(http400(PASSBACK_400));
    await expect(runModelTurn(ALWAYS_THINKING, FAILOVER_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('the flash variant of that family is excluded too', async () => {
    const FLASH: ProviderConfig = { ...ALWAYS_THINKING, model: 'glm-5.3-flash', extra: { thinking: { type: 'enabled' } } };
    mockPost.mockRejectedValueOnce(http400(PASSBACK_400));
    await expect(runModelTurn(FLASH, FAILOVER_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('a second passback 400 after the retry is not retried again (one fix per turn)', async () => {
    mockPost
      .mockRejectedValueOnce(http400(PASSBACK_400))
      .mockRejectedValueOnce(http400(PASSBACK_400));
    await expect(runModelTurn(THINKING_SEAT, FAILOVER_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('a 400 that is NOT a passback demand never triggers the retry', async () => {
    mockPost.mockRejectedValueOnce(http400('messages[3].role is invalid for this endpoint'));
    await expect(runModelTurn(THINKING_SEAT, FAILOVER_HISTORY, undefined, {})).rejects.toMatchObject({ response: { status: 400 } });
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
});
