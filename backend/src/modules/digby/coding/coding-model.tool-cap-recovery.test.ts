/**
 * Custom-endpoint tool-count step-down recovery & output-cap phrasing pins.
 *
 * Reproduces gateways that enforce a 128- or 64-tool cap behind a generic HTTP 400
 * body (e.g. "Only text messages and function tools are supported by this model.")
 * instead of naming the array length. Without runModelTurn's bounded step-down,
 * an unprobed custom endpoint with >128 tools entered agent.ts's ~88 s spurious
 * 400 backoff+shrink storm on turn 1 before dropping tools entirely.
 */
import { Readable } from 'stream';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { PROVIDER_REJECTED: 'provider_rejected' },
}));

import axios from 'axios';
import {
  runModelTurn,
  resolveProvider,
  toolCapCandidatesFor400,
  outputBudgetFixForRejection,
  learnedOutputCap,
  DEFAULT_TURN_MAX_TOKENS,
  __resetThinkingBudgetLatchForTests,
  __resetReasoningEffortLatchForTests,
  __resetVariedOutputCapsForTests,
  type ProviderConfig,
} from './coding-model';
import {
  __resetLearnedToolLimitsForTests,
  learnedToolLimit,
  toolLimitKey,
} from './provider-limits';

const mockPost = (axios as any).post as jest.Mock;

const CUSTOM: ProviderConfig = {
  url: 'https://llm.example.test/v1/chat/completions',
  apiKey: 'sk-test',
  model: 'custom-deepseek-v4.1-flash',
  label: 'gateway (custom endpoint)',
  extra: { max_tokens: 393_216, reasoning_effort: 'max' },
  reasoningEffort: 'auto',
};

const BUILTIN = resolveProvider('glm-5.3');
const msgs = [{ role: 'user', content: 'test test' }];

const makeTools = (n: number) => Array.from({ length: n }, (_, i) => ({
  type: 'function',
  function: { name: `tool_${i}`, description: `Tool ${i}`, parameters: { type: 'object', properties: {} } },
}));

const http400 = (message: string) => Object.assign(
  new Error('Request failed with status code 400'),
  { response: { status: 400, data: Readable.from([JSON.stringify({ error: { code: 'invalid_request', message } })]) } },
);

const okStream = (text = 'Test received.') => ({
  data: Readable.from([
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]),
});

beforeEach(() => {
  jest.clearAllMocks();
  __resetLearnedToolLimitsForTests();
  __resetThinkingBudgetLatchForTests();
  __resetReasoningEffortLatchForTests();
  __resetVariedOutputCapsForTests();
});

describe('toolCapCandidatesFor400 — pure gate', () => {
  it('returns [128, 64] for generic 400s when sentTools > 64', () => {
    expect(toolCapCandidatesFor400(239, 'Only text messages and function tools are supported by this model.')).toEqual([128, 64]);
    expect(toolCapCandidatesFor400(120, 'Only text messages and function tools are supported by this model.')).toEqual([64]);
    expect(toolCapCandidatesFor400(64, 'Only text messages and function tools are supported by this model.')).toEqual([]);
  });

  it('honors an explicit named cap from tools_too_long even below 64', () => {
    expect(toolCapCandidatesFor400(50, 'tools: at most 32 tools are supported')).toEqual([32]);
    expect(toolCapCandidatesFor400(195, "Invalid 'tools': array too long. Expected an array with maximum length 128, but got 195.")).toEqual([128]);
  });

  it('skips non-tool deterministic rejections, content filters, billing, and message errors', () => {
    expect(toolCapCandidatesFor400(239, 'tools are not supported by this model')).toEqual([]);
    expect(toolCapCandidatesFor400(239, "Function tools with reasoning_effort are not supported. Set reasoning_effort to 'none'.")).toEqual([]);
    expect(toolCapCandidatesFor400(239, 'DataInspectionFailed: inappropriate content')).toEqual([]);
    expect(toolCapCandidatesFor400(239, "This model's maximum context length is 32768 tokens")).toEqual([]);
    expect(toolCapCandidatesFor400(239, 'messages parameter is illegal')).toEqual([]);
    expect(toolCapCandidatesFor400(239, 'insufficient balance')).toEqual([]);
  });
});

describe('runModelTurn — custom-endpoint tool-cap step-down recovery', () => {
  it('recovers immediately from a generic 400 at 239 tools, latches 128 on 200, and sends 128 on the next turn', async () => {
    const tools = makeTools(239);
    mockPost.mockImplementation(async (_url: string, body: any) => {
      if ((body.tools?.length ?? 0) > 128) {
        throw http400('Only text messages and function tools are supported by this model.');
      }
      return okStream('Loud and clear.');
    });

    const turn1 = await runModelTurn(CUSTOM, msgs, tools, {});
    expect(turn1.content).toBe('Loud and clear.');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].tools).toHaveLength(239);
    expect(mockPost.mock.calls[1][1].tools).toHaveLength(128);
    expect(learnedToolLimit(toolLimitKey(CUSTOM.url, CUSTOM.model))).toBe(128);

    // Turn 2 sends 128 immediately (zero 400 round-trip).
    const turn2 = await runModelTurn(CUSTOM, msgs, tools, {});
    expect(turn2.content).toBe('Loud and clear.');
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2][1].tools).toHaveLength(128);
  });

  it('steps down 239 → 128 → 64 and latches 64 when the gateway cap is 64', async () => {
    const tools = makeTools(239);
    mockPost.mockImplementation(async (_url: string, body: any) => {
      if ((body.tools?.length ?? 0) > 64) {
        throw http400('Only text messages and function tools are supported by this model.');
      }
      return okStream('OK64');
    });

    const turn = await runModelTurn(CUSTOM, msgs, tools, {});
    expect(turn.content).toBe('OK64');
    expect(mockPost.mock.calls.map((c: any[]) => c[1].tools.length)).toEqual([239, 128, 64]);
    expect(learnedToolLimit(toolLimitKey(CUSTOM.url, CUSTOM.model))).toBe(64);
  });

  it('composes tool-cap step-down with max_tokens budget recovery in one turn', async () => {
    const tools = makeTools(239);
    mockPost.mockImplementation(async (_url: string, body: any) => {
      if ((body.tools?.length ?? 0) > 128) {
        throw http400('Only text messages and function tools are supported by this model.');
      }
      if (body.max_tokens > 65_536) {
        throw http400('max_tokens cannot exceed 65536');
      }
      return okStream('Composed!');
    });

    const turn = await runModelTurn(CUSTOM, msgs, tools, {});
    expect(turn.content).toBe('Composed!');
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2][1].tools).toHaveLength(128);
    expect(mockPost.mock.calls[2][1].max_tokens).toBe(65_536);
    expect(learnedToolLimit(toolLimitKey(CUSTOM.url, CUSTOM.model))).toBe(128);
    expect(learnedOutputCap(CUSTOM)).toBe(65_536);
  });

  it('latches NOTHING and throws when trimming tools does not resolve the 400', async () => {
    const tools = makeTools(239);
    mockPost.mockImplementation(async () => {
      throw http400('Only text messages and function tools are supported by this model.');
    });

    await expect(runModelTurn(CUSTOM, msgs, tools, {})).rejects.toThrow('status code 400');
    expect(mockPost.mock.calls.map((c: any[]) => c[1].tools.length)).toEqual([239, 128, 64]);
    expect(learnedToolLimit(toolLimitKey(CUSTOM.url, CUSTOM.model))).toBeUndefined();
  });

  it('never runs custom tool-cap step-down on built-in providers', async () => {
    const tools = makeTools(239);
    mockPost.mockRejectedValueOnce(http400('Only text messages and function tools are supported by this model.'));

    await expect(runModelTurn(BUILTIN, msgs, tools, {})).rejects.toThrow('status code 400');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(learnedToolLimit(toolLimitKey(BUILTIN.url, BUILTIN.model))).toBeUndefined();
  });
});

describe('outputBudgetFixForRejection & tiny-prompt fallback latch', () => {
  it('parses standard <= / cannot exceed / between 1 and N max_tokens phrasings without matching context limits', () => {
    expect(outputBudgetFixForRejection(393_216, 'max_tokens must be <= 65536')).toEqual({ cap: 65_536, learn: 'cap' });
    expect(outputBudgetFixForRejection(393_216, 'max_tokens cannot exceed 32768')).toEqual({ cap: 32_768, learn: 'cap' });
    expect(outputBudgetFixForRejection(393_216, 'max_tokens must be between 1 and 65536')).toEqual({ cap: 65_536, learn: 'cap' });
    expect(outputBudgetFixForRejection(393_216, 'max_tokens exceeds maximum context length of 32768')).toEqual({ cap: DEFAULT_TURN_MAX_TOKENS, learn: 'fallback' });
  });

  it('latches 16384 on success when a huge max_tokens fails on a tiny custom-endpoint prompt', async () => {
    mockPost
      .mockRejectedValueOnce(http400('max_tokens plus prompt exceeds context window'))
      .mockResolvedValueOnce(okStream('Fast!'));

    const turn = await runModelTurn(CUSTOM, msgs, undefined, {});
    expect(turn.content).toBe('Fast!');
    expect(mockPost.mock.calls[0][1].max_tokens).toBe(393_216);
    expect(mockPost.mock.calls[1][1].max_tokens).toBe(DEFAULT_TURN_MAX_TOKENS);
    expect(learnedOutputCap(CUSTOM)).toBe(DEFAULT_TURN_MAX_TOKENS);
  });
});
