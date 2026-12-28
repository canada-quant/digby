/**
 * Regression pins for autonomous out-of-the-box HTTP 400 self-healing on custom
 * OpenAI-compatible endpoints (GLM-5.x preserved-thinking rejection behind
 * generic capability prose, output-budget ranges, strict enum rejections
 * across the full reasoning-effort ladder, and stream_options).
 */

import { Readable } from 'stream';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { PROVIDER_REJECTED: 'provider_rejected' },
  recordLoopMetric: jest.fn().mockResolvedValue(undefined),
}));

import axios from 'axios';
import {
  buildTurnPayload,
  runModelTurn,
  isPreservedThinkingSuspect400,
  outputBudgetFixForRejection,
  nextReasoningEffortAfterRejection,
  isStreamOptionsRejection,
  streamOptionsLatchedOff,
  reasoningReplayLatchedOff,
  learnedOutputCap,
  reasoningEffortLatch,
  __resetReasoningReplayLatchForTests,
  __resetReasoningEffortLatchForTests,
  __resetThinkingBudgetLatchForTests,
  __resetStreamOptionsLatchForTests,
  type ProviderConfig,
} from './coding-model';

const mockPost = (axios as any).post as jest.Mock;

const CUSTOM_GLM: ProviderConfig = {
  url: 'https://gateway.example.test/api/v1/chat/completions',
  apiKey: 'sk-test',
  model: 'GLM-5.4-DERISKED',
  spec: 'gw:GLM-5.4-DERISKED',
  label: 'gw (custom endpoint)',
  extra: { max_tokens: 131_072, reasoning_effort: 'max' },
  reasoningEffort: 'supported',
};

const http400 = (body: string) =>
  Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: Readable.from([body]) },
  });

const okStream = () => ({
  data: Readable.from([
    'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]),
});

const MSGS = [{ role: 'user', content: 'test' }];
const TOOL = {
  type: 'function',
  function: { name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } },
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetReasoningReplayLatchForTests();
  __resetReasoningEffortLatchForTests();
  __resetThinkingBudgetLatchForTests();
  __resetStreamOptionsLatchForTests();
  delete process.env.GLM_MINIMAX_REASONING_REPLAY_DISABLED;
});

describe('custom-endpoint HTTP 400 autonomous self-healing', () => {
  it('classifies generic "Only text messages and function tools are supported" as a preserved-thinking suspect on custom endpoints', () => {
    const msg = '{"error":{"code":"invalid_request","message":"Only text messages and function tools are supported by this model."}}';
    expect(isPreservedThinkingSuspect400(msg, true)).toBe(true);
    expect(isPreservedThinkingSuspect400(msg, false)).toBe(false);
    // Explicit tool-limit / context errors remain excluded
    expect(isPreservedThinkingSuspect400("Invalid 'tools': array too long. Maximum 128 tools.", true)).toBe(false);
    expect(isPreservedThinkingSuspect400('Prompt exceeds max length (1261)', true)).toBe(false);
  });

  it('parses "max_tokens must be a whole number from 1 to 65536." as an explicit learned cap', () => {
    const msg = '{"error":{"code":"invalid_request","message":"max_tokens must be a whole number from 1 to 65536."}}';
    expect(outputBudgetFixForRejection(131_072, msg)).toEqual({ cap: 65_536, learn: 'cap' });
  });

  it('heals a custom GLM-5.4 endpoint rejecting both thinking.clear_thinking and max_tokens 131072 in one turn, then succeeds on attempt 1 next turn', async () => {
    mockPost
      .mockRejectedValueOnce(http400('{"error":{"code":"invalid_request","message":"Only text messages and function tools are supported by this model."}}'))
      .mockRejectedValueOnce(http400('{"error":{"code":"invalid_request","message":"max_tokens must be a whole number from 1 to 65536."}}'))
      .mockResolvedValueOnce(okStream());

    const r1 = await runModelTurn(CUSTOM_GLM, MSGS, [TOOL], {});
    expect(r1.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(3);

    // Attempt 1 carried invented thinking.clear_thinking + 131072
    expect(mockPost.mock.calls[0][1].thinking).toEqual({ type: 'enabled', clear_thinking: false });
    expect(mockPost.mock.calls[0][1].max_tokens).toBe(131_072);

    // Attempt 2 stripped invented thinking completely (provider.extra had no thinking)
    expect(mockPost.mock.calls[1][1]).not.toHaveProperty('thinking');
    expect(mockPost.mock.calls[1][1].max_tokens).toBe(131_072);

    // Attempt 3 clamped max_tokens to the learned 65536 cap and succeeded
    expect(mockPost.mock.calls[2][1]).not.toHaveProperty('thinking');
    expect(mockPost.mock.calls[2][1].max_tokens).toBe(65_536);

    expect(reasoningReplayLatchedOff(CUSTOM_GLM)).toBe(true);
    expect(learnedOutputCap(CUSTOM_GLM)).toBe(65_536);

    // Turn 2 sends the healed shape on the very first request (0 rejected round trips)
    mockPost.mockResolvedValueOnce(okStream());
    const r2 = await runModelTurn(CUSTOM_GLM, MSGS, [TOOL], {});
    expect(r2.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(4);
    expect(mockPost.mock.calls[3][1]).not.toHaveProperty('thinking');
    expect(mockPost.mock.calls[3][1].max_tokens).toBe(65_536);
  });

  it('walks the full reasoning_effort ladder past 2 steps (max → xhigh → high → medium → low → omit) and parses Pydantic v2 phrasing', async () => {
    expect(
      nextReasoningEffortAfterRejection('max', "reasoning_effort: Input should be 'low', 'medium' or 'high'"),
    ).toBe('high');
    expect(
      nextReasoningEffortAfterRejection('max', "value is not a valid enumeration member; permitted: 'low', 'medium'"),
    ).toBe('medium');

    const STRICT: ProviderConfig = {
      ...CUSTOM_GLM,
      model: 'custom-strict-model',
      spec: 'gw:custom-strict-model',
      extra: { max_tokens: 16_384, reasoning_effort: 'max' },
      reasoningEffort: 'auto',
    };
    const genericEffort400 = () => http400('{"error":{"message":"reasoning_effort: invalid value"}}');
    mockPost
      .mockRejectedValueOnce(genericEffort400()) // max -> xhigh
      .mockRejectedValueOnce(genericEffort400()) // xhigh -> high
      .mockRejectedValueOnce(genericEffort400()) // high -> medium
      .mockRejectedValueOnce(genericEffort400()) // medium -> low
      .mockRejectedValueOnce(genericEffort400()) // low -> omit
      .mockResolvedValueOnce(okStream());

    const r = await runModelTurn(STRICT, MSGS, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(6);
    expect(mockPost.mock.calls[5][1]).not.toHaveProperty('reasoning_effort');
    expect(reasoningEffortLatch(STRICT)).toBe('omit');
  });

  it('strips and latches off stream_options when a custom gateway rejects it', async () => {
    expect(isStreamOptionsRejection('Unknown parameter: stream_options.include_usage')).toBe(true);
    const NO_SO: ProviderConfig = {
      ...CUSTOM_GLM,
      model: 'custom-no-stream-opts',
      spec: 'gw:custom-no-stream-opts',
      extra: { max_tokens: 16_384 },
      reasoningEffort: 'unsupported',
    };
    mockPost
      .mockRejectedValueOnce(http400('{"error":{"message":"Unrecognized request argument: stream_options"}}'))
      .mockResolvedValueOnce(okStream());

    const r = await runModelTurn(NO_SO, MSGS, undefined, {});
    expect(r.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].stream_options).toEqual({ include_usage: true });
    expect(mockPost.mock.calls[1][1]).not.toHaveProperty('stream_options');
    expect(streamOptionsLatchedOff(NO_SO)).toBe(true);
    expect(buildTurnPayload(NO_SO, MSGS, undefined)).not.toHaveProperty('stream_options');
  });
});
