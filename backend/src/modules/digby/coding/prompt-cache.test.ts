jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

import { Readable } from 'stream';
import axios from 'axios';
import {
  applyAnthropicCacheControl,
  applyPromptCache,
  detectPromptCacheStrategy,
  isAnthropicCacheProvider,
  isOpenAiCacheProvider,
  latchPromptCacheOff,
  promptCacheLatchedOff,
  resetPromptCacheLatchForTests,
} from './prompt-cache';
import { runModelTurn, type ProviderConfig } from './coding-model';
import { __resetSystemFirstLatchForTests, latchSystemFirst } from './system-first';

const mockPost = (axios as any).post as jest.Mock;

const okStream = () => ({
  data: Readable.from([
    'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":10,"cache_read_input_tokens":800}}\n\n',
    'data: [DONE]\n\n',
  ]),
});

beforeEach(() => {
  jest.clearAllMocks();
  resetPromptCacheLatchForTests();
  __resetSystemFirstLatchForTests();
  delete process.env.MOONSHOT_CONTEXT_CACHE;
});

describe('prompt-cache — provider strategy detection', () => {
  it('routes Moonshot, Anthropic/Bedrock/OpenRouter Claude, and OpenAI accurately while skipping GLM/DeepSeek/generic', () => {
    expect(detectPromptCacheStrategy({ url: 'https://api.moonshot.ai/v1/chat/completions', model: 'kimi-k3' })).toBe('moonshot');
    expect(detectPromptCacheStrategy({ url: 'https://api.anthropic.com/v1/chat/completions', model: 'claude-sonnet-4-5' })).toBe('anthropic');
    expect(detectPromptCacheStrategy({ url: 'https://openrouter.ai/api/v1/chat/completions', model: 'anthropic/claude-opus-4-1' })).toBe('anthropic');
    expect(detectPromptCacheStrategy({ url: 'https://litellm.example.test/v1/chat/completions', model: 'global.anthropic.claude-sonnet-4-5' })).toBe('anthropic');
    expect(detectPromptCacheStrategy({ url: 'https://litellm.example.test/v1/chat/completions', model: 'vertex_ai/claude-sonnet-4' })).toBe('anthropic');
    expect(detectPromptCacheStrategy({ url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5' })).toBe('openai');
    expect(detectPromptCacheStrategy({ url: 'https://openrouter.ai/api/v1/chat/completions', model: 'openai/gpt-5' })).toBe('openai');

    expect(detectPromptCacheStrategy({ url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-5.3' })).toBe('none');
    expect(detectPromptCacheStrategy({ url: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-flash' })).toBe('none');
    expect(detectPromptCacheStrategy({ url: 'https://local.example.test/v1/chat/completions', model: 'qwen3.6-27b' })).toBe('none');
    expect(isAnthropicCacheProvider({ url: 'https://api.z.ai/v1', model: 'glm-5.3' })).toBe(false);
    expect(isOpenAiCacheProvider({ url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5' })).toBe(true);
  });
});

describe('prompt-cache — Anthropic cache_control breakpoints & prefix stability', () => {
  it('places up to 3 ephemeral breakpoints (last tool, system prefix, rolling history) without mutating basePayload', () => {
    const basePayload = {
      model: 'anthropic/claude-sonnet-4-5',
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: {} } },
        { type: 'function', function: { name: 'edit_file', parameters: {} } },
      ],
      messages: [
        { role: 'system', content: 'You are Digby, an engineering assistant.' },
        { role: 'user', content: 'Inspect package.json' },
        { role: 'assistant', content: 'Reading package.json now.' },
        { role: 'user', content: 'Now run tests' },
        { role: 'system', content: '[HARNESS CLOCK] 2026-12-21T08:00:00Z' },
      ],
    };
    const snapshot = JSON.parse(JSON.stringify(basePayload));

    const applied = applyAnthropicCacheControl(basePayload);
    expect(applied).not.toBeNull();
    expect(applied!.strategy).toBe('anthropic');
    // Original payload untouched
    expect(basePayload).toEqual(snapshot);

    // 1. Last tool only has cache_control
    expect(applied!.payload.tools[0].cache_control).toBeUndefined();
    expect(applied!.payload.tools[1].cache_control).toEqual({ type: 'ephemeral' });

    // 2. Leading system message converted to content array with cache_control
    expect(applied!.payload.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'You are Digby, an engineering assistant.', cache_control: { type: 'ephemeral' } }],
    });

    // 3. Rolling prefix breakpoint placed on index 3 (before live tail index 4)
    expect(applied!.payload.messages[3].content).toEqual([
      { type: 'text', text: 'Now run tests', cache_control: { type: 'ephemeral' } },
    ]);

    // 4. Trailing volatile system note demoted to user role so Anthropic does not hoist it into system
    expect(applied!.payload.messages[4].role).toBe('user');
    expect(applied!.addedKeys).toEqual([
      'tools.cache_control',
      'system.cache_control',
      'messages.cache_control',
      'system_prefix_stabilized',
    ]);
  });

  it('skips empty tool-call-only assistant messages when finding the rolling prefix breakpoint', () => {
    const basePayload = {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'Static doctrine' },
        { role: 'user', content: 'First prompt' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'file contents' },
      ],
    };
    const applied = applyAnthropicCacheControl(basePayload)!;
    // Index 2 (empty assistant) skipped; index 1 (user) receives the rolling breakpoint
    expect(applied.payload.messages[1].content).toEqual([
      { type: 'text', text: 'First prompt', cache_control: { type: 'ephemeral' } },
    ]);
    expect(applied.payload.messages[2].content).toBe('');
  });

  it('skips multiple trailing demoted transient system notes so Breakpoint #3 anchors on stable history', () => {
    const basePayload = {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'Static doctrine' },
        { role: 'user', content: 'Inspect server.ts' },
        { role: 'assistant', content: 'Checked server.ts.' },
        { role: 'user', content: 'Apply the fix' },
        { role: 'system', content: '[HARNESS CLOCK] 2026-12-21T18:00:00Z' },
        { role: 'system', content: '<plan>step 1 pending</plan>' },
        { role: 'system', content: '[EVIDENCE LEDGER] 2 reads' },
      ],
    };
    const applied = applyAnthropicCacheControl(basePayload)!;
    // Indices 4, 5, 6 are demoted to user and skipped for Breakpoint #3
    expect(applied.payload.messages[4].role).toBe('user');
    expect(typeof applied.payload.messages[4].content).toBe('string');
    expect(applied.payload.messages[5].role).toBe('user');
    expect(typeof applied.payload.messages[5].content).toBe('string');
    expect(applied.payload.messages[6].role).toBe('user');
    // Stable historical user turn at index 3 receives Breakpoint #3
    expect(applied.payload.messages[3].content).toEqual([
      { type: 'text', text: 'Apply the fix', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('system-first latch does not hoist volatile notes into messages[0] on an active Anthropic cache seat', async () => {
    const claudeProxy: ProviderConfig = {
      url: 'https://proxy.example.test/v1/chat/completions',
      apiKey: 'sk-test',
      model: 'anthropic/claude-sonnet-4-5',
      label: 'proxy (custom endpoint)',
      extra: {},
      reasoningEffort: 'auto',
    };
    latchSystemFirst(claudeProxy);
    mockPost.mockResolvedValueOnce(okStream());

    const msgs = [
      { role: 'system', content: 'Byte-stable static doctrine' },
      { role: 'user', content: 'Hello' },
      { role: 'system', content: '[HARNESS CLOCK] 2026-12-21T18:00:00Z' },
    ];
    await runModelTurn(claudeProxy, msgs, undefined, {});
    const sent = mockPost.mock.calls[0][1];
    // Leading system block stayed byte-stable (clock note was demoted to user, not merged into messages[0])
    expect(sent.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'Byte-stable static doctrine', cache_control: { type: 'ephemeral' } }],
    });
    expect(sent.messages[2].role).toBe('user');
    expect(sent.messages[2].content).toContain('[HARNESS CLOCK]');
  });
});

describe('prompt-cache — OpenAI prompt_cache_key & per-seat rejection latch', () => {
  it('injects deterministic prompt_cache_key on OpenAI seats and latches off per (url, model) on rejection', () => {
    const seat = { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5' };
    const msgs = [{ role: 'system', content: 'Static doctrine' }, { role: 'user', content: 'Hello' }];
    const base = { model: 'gpt-5', messages: msgs };

    const app1 = applyPromptCache(seat, base, msgs);
    expect(app1).not.toBeNull();
    expect(app1!.strategy).toBe('openai');
    expect(app1!.payload.prompt_cache_key).toMatch(/^digby-coding-[0-9a-f]{32}$/);
    expect((base as any).prompt_cache_key).toBeUndefined();

    expect(promptCacheLatchedOff(seat)).toBe(false);
    latchPromptCacheOff(seat, 'openai');
    expect(promptCacheLatchedOff(seat)).toBe(true);
    expect(applyPromptCache(seat, base, msgs)).toBeNull();
    // Different model on same endpoint remains unlatched
    expect(applyPromptCache({ ...seat, model: 'gpt-5-mini' }, base, msgs)).not.toBeNull();
  });

  it('runModelTurn retries uncached once and latches off when a Claude proxy rejects cache_control with HTTP 400', async () => {
    const claudeProxy: ProviderConfig = {
      url: 'https://proxy.example.test/v1/chat/completions',
      apiKey: 'sk-test',
      model: 'anthropic/claude-sonnet-4-5',
      label: 'proxy (custom endpoint)',
      extra: {},
      reasoningEffort: 'auto',
    };
    const bad400 = Object.assign(new Error('Request failed with status code 400'), {
      response: {
        status: 400,
        data: Readable.from([JSON.stringify({ error: { message: 'Unknown parameter cache_control' } })]),
      },
    });
    mockPost.mockRejectedValueOnce(bad400).mockResolvedValueOnce(okStream());

    const msgs = [
      { role: 'system', content: 'Static doctrine' },
      { role: 'user', content: 'Say OK' },
    ];
    const turn = await runModelTurn(claudeProxy, msgs, undefined, {});
    expect(turn.content).toBe('OK');
    expect(mockPost).toHaveBeenCalledTimes(2);
    // First attempt carried Anthropic cache_control
    expect(Array.isArray(mockPost.mock.calls[0][1].messages[0].content)).toBe(true);
    // Second attempt fell back to exact plain string system content
    expect(typeof mockPost.mock.calls[1][1].messages[0].content).toBe('string');
    // Subsequent turn skips cache_control pre-dispatch (1 call only)
    mockPost.mockReset();
    mockPost.mockResolvedValueOnce(okStream());
    await runModelTurn(claudeProxy, msgs, undefined, {});
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(typeof mockPost.mock.calls[0][1].messages[0].content).toBe('string');
  });

  it('canonicalizes non-canonical tool_calls[].function.arguments on Anthropic and OpenAI wire payloads without mutating basePayload', () => {
    const rawArgs = '{"z":2,"a":{"d":4,"b":1}}';
    const basePayload = {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'Static doctrine' },
        { role: 'user', content: 'Edit file' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'edit_file', arguments: rawArgs } }] },
        { role: 'tool', tool_call_id: 'tc1', content: 'done' },
      ],
    };

    const anthropic = applyAnthropicCacheControl(basePayload)!;
    expect(anthropic.payload.messages[2].tool_calls[0].function.arguments).toBe('{"a":{"b":1,"d":4},"z":2}');
    expect(basePayload.messages[2].tool_calls![0].function.arguments).toBe(rawArgs);

    const oaiSeat = { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5' };
    const oai = applyPromptCache(oaiSeat, { ...basePayload, model: 'gpt-5' }, basePayload.messages)!;
    expect(oai.payload.messages[2].tool_calls[0].function.arguments).toBe('{"a":{"b":1,"d":4},"z":2}');
    expect(basePayload.messages[2].tool_calls![0].function.arguments).toBe(rawArgs);
  });
});
