/**
 * Tests for ChannelStreamConsumer + platform edit helpers (Telegram, Slack, Discord).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), setEx: jest.fn(), del: jest.fn() },
}));

const mockPost = jest.fn();
const mockPatch = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...a: any[]) => mockPost(...a),
    patch: (...a: any[]) => mockPatch(...a),
  },
}));

import {
  _MAX_FLOOD_STRIKES,
  ChannelStreamConsumer,
  StreamingThinkFilter,
  createDiscordStreamTransport,
  createSlackStreamTransport,
  createTelegramStreamTransport,
  ensureClosedCodeFences,
  escapeCodeFencesForDisplay,
  openCodeFenceSpan,
  redactStreamingText,
  streamingSettledBoundary,
  stripThinkBlocks,
  type ChannelStreamSendResult,
  type ChannelStreamTransport,
} from './channel-stream';
import { editMessageText, sendMessageWithId } from '../telegram/telegram.service';
import { slackPostMessageWithTs, slackUpdateMessage } from './channels/slack';
import { discordEditMessage } from './channels/discord';

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TELEGRAM_BOT_TOKEN = ['123456', 'TEST_BOT_TOKEN'].join(':');
  process.env.SLACK_BOT_TOKEN = ['xoxb', 'test-token'].join('-');
});
afterAll(() => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.SLACK_BOT_TOKEN;
});

describe('ensureClosedCodeFences', () => {
  it('leaves balanced text and balanced fences untouched', () => {
    const clean = 'Here is code:\n```ts\nconst x = 1;\n```\nInline `ok` value.';
    expect(ensureClosedCodeFences(clean)).toBe(clean);
  });

  it('closes an unclosed triple-backtick code fence on its own line', () => {
    const partial = 'Example:\n```python\ndef add(a, b):\n    return a + b\n';
    expect(ensureClosedCodeFences(partial)).toBe('Example:\n```python\ndef add(a, b):\n    return a + b\n```');
  });

  it('closes an orphaned inline backtick without being fooled by backticks inside closed fences', () => {
    const withFence = '```sh\necho `date`\n```\nRun `npm test';
    expect(ensureClosedCodeFences(withFence)).toBe('```sh\necho `date`\n```\nRun `npm test`');
  });

  it('escapes nested fences and locates open fence spans', () => {
    expect(escapeCodeFencesForDisplay('a ```b``` c')).toBe('a \\`\\`\\`b\\`\\`\\` c');
    const src = 'Intro\n```ts\nconst x = 1;\n```';
    expect(openCodeFenceSpan(src, 15)).toEqual([6, 11]);
    expect(openCodeFenceSpan(src, src.length)).toBeNull();
  });
});

describe('StreamingThinkFilter & stripThinkBlocks', () => {
  it('strips <think>...</think> even when split character-by-character across deltas', () => {
    const filter = new StreamingThinkFilter();
    const full = '<think>secret chain of thought</think>\nFinal visible answer.';
    for (const ch of full) filter.push(ch);
    filter.flush();
    expect(filter.text).toBe('Final visible answer.');
  });

  it('handles case-insensitive <THINKING> and orphan </think> tags', () => {
    expect(stripThinkBlocks('<THINKING>draft</THINKING>Hello')).toBe('Hello');
    expect(stripThinkBlocks('Hello</think>\nWorld')).toBe('HelloWorld');
  });

  it('preserves inline prose mentioning <think> that is not at a block boundary', () => {
    expect(stripThinkBlocks('Models sometimes emit <think> tags inline.')).toBe(
      'Models sometimes emit <think> tags inline.',
    );
  });

  it('discards an unclosed <think> tail on flush so CoT never leaks', () => {
    const filter = new StreamingThinkFilter();
    filter.push('Visible prefix.\n<think>internal reasoning never closed');
    filter.flush();
    expect(filter.text).toBe('Visible prefix.\n');
  });
});

describe('streaming outbound secret redaction', () => {
  it('withholds in-progress secret prefixes mid-stream and redacts complete secrets on final', () => {
    const partialPrefix = ['sk', 'proj'].join('-');
    const partial = `Your API key is ${partialPrefix}-abc12345`;
    const preview = redactStreamingText(partial, { final: false });
    expect(preview).not.toContain(partialPrefix);
    expect(preview).toBe('Your API key is ');

    const fakeAwsKey = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
    const full = `Your key is ${fakeAwsKey} for S3.`;
    const finalRedacted = redactStreamingText(full, { final: true });
    expect(finalRedacted).not.toContain(fakeAwsKey);
    expect(finalRedacted).toContain('[REDACTED');
  });

  it('withholds unclosed PEM private key blocks and Authorization headers mid-stream', () => {
    const pemHeader = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const pemPartial = `Key:\n${pemHeader}\nMIIEpAIBAAKCAQEA`;
    expect(streamingSettledBoundary(pemPartial)).toBe(5);
    expect(redactStreamingText(pemPartial, { final: false })).toBe('Key:\n');

    const fakeJwt = ['eyJhbGci', 'OiJIUzI1NiJ9'].join('');
    const authPartial = `Header: Authorization: Bearer ${fakeJwt}`;
    expect(redactStreamingText(authPartial, { final: false })).not.toContain('eyJhbGci');
  });
});

describe('ChannelStreamConsumer', () => {
  function makeMockTransport(over: Partial<ChannelStreamTransport> = {}) {
    const sent: string[] = [];
    const edits: Array<{ id: string; text: string }> = [];
    const deleted: string[] = [];
    const freshFinals: string[] = [];
    let nextId = 100;

    const transport: ChannelStreamTransport = {
      maxLength: 4000,
      sendInitial: jest.fn(async (text: string): Promise<ChannelStreamSendResult> => {
        sent.push(text);
        return { ok: true, messageId: String(++nextId) };
      }),
      editMessage: jest.fn(async (id: string, text: string): Promise<ChannelStreamSendResult> => {
        edits.push({ id, text });
        return { ok: true, messageId: id };
      }),
      deleteMessage: jest.fn(async (id: string) => {
        deleted.push(id);
        return true;
      }),
      sendFreshFinal: jest.fn(async (text: string): Promise<ChannelStreamSendResult> => {
        freshFinals.push(text);
        return { ok: true, messageId: String(++nextId) };
      }),
      ...over,
    };
    return { transport, sent, edits, deleted, freshFinals };
  }

  it('throttles rapid deltas, closes partial code fences on previews, and reconciles final via deliveredFinalMatches', async () => {
    let clock = 10_000;
    const { transport, sent, edits } = makeMockTransport();
    const consumer = new ChannelStreamConsumer(transport, {
      minEditIntervalMs: 900,
      bufferThreshold: 10,
      now: () => clock,
    });

    consumer.onDelta('<think>hidden</think>First chunk of a ```ts\nconst x = 1;');
    await consumer.flushPending();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe('First chunk of a ```ts\nconst x = 1;\n```');
    expect(sent[0]).not.toContain('hidden');

    // Within 900 ms → throttled (no immediate edit)
    clock += 400;
    consumer.onDelta('\nconst y = 2;');
    await consumer.flushPending();
    expect(edits).toHaveLength(0);

    // Past 900 ms → edits in place
    clock += 600;
    consumer.onDelta('\n```\nDone!');
    await consumer.flushPending();
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toBe('First chunk of a ```ts\nconst x = 1;\nconst y = 2;\n```\nDone!');

    const finalText = 'First chunk of a ```ts\nconst x = 1;\nconst y = 2;\n```\nDone!';
    const fin = await consumer.finalize(finalText);
    expect(fin.delivered).toBe(true);
    expect(fin.mode).toBe('unchanged');
    expect(consumer.deliveredFinalMatches(finalText)).toBe(true);
    expect(consumer.deliveredFinalMatches('Something completely different')).toBe(false);
  });

  it('applies exponential backoff on 429 and disables intermediate edits after _MAX_FLOOD_STRIKES = 3', async () => {
    expect(_MAX_FLOOD_STRIKES).toBe(3);
    let clock = 10_000;
    let editAttempts = 0;
    const { transport } = makeMockTransport({
      editMessage: jest.fn(async (_id: string, _text: string): Promise<ChannelStreamSendResult> => {
        editAttempts += 1;
        if (editAttempts <= 3) {
          return { ok: false, status: 429, retryAfterMs: 1200, error: 'Too Many Requests' };
        }
        return { ok: true, messageId: '101' };
      }),
    });

    const consumer = new ChannelStreamConsumer(transport, {
      minEditIntervalMs: 900,
      bufferThreshold: 5,
      now: () => clock,
    });

    // Initial send succeeds
    consumer.onDelta('Initial preview text');
    await consumer.flushPending();
    expect(consumer.previewMessageId).toBe('101');

    // Strike 1
    clock += 1000;
    consumer.onDelta(' + delta 1');
    await consumer.flushPending();
    expect(consumer.currentFloodStrikes).toBe(1);
    expect(consumer.currentIntervalMs).toBeGreaterThanOrEqual(1800);
    expect(consumer.isEditsDisabled).toBe(false);

    // Strike 2
    clock += consumer.currentIntervalMs + 50;
    consumer.onDelta(' + delta 2');
    await consumer.flushPending();
    expect(consumer.currentFloodStrikes).toBe(2);
    expect(consumer.currentIntervalMs).toBeGreaterThanOrEqual(3600);
    expect(consumer.isEditsDisabled).toBe(false);

    // Strike 3 → edits disabled
    clock += consumer.currentIntervalMs + 50;
    consumer.onDelta(' + delta 3');
    await consumer.flushPending();
    expect(consumer.currentFloodStrikes).toBe(3);
    expect(consumer.isEditsDisabled).toBe(true);

    // Further deltas do NOT trigger intermediate edits
    clock += 30_000;
    consumer.onDelta(' + delta 4 ignored for preview');
    await consumer.flushPending();
    expect(editAttempts).toBe(3);

    // Finalize still delivers final clean text
    const fin = await consumer.finalize();
    expect(fin.delivered).toBe(true);
    expect(fin.deliveredText).toContain('delta 4 ignored for preview');
  });

  it('sends a fresh final message and deletes stale preview when preview age >= freshFinalAfterMs', async () => {
    let clock = 1_000;
    const { transport, sent, deleted, freshFinals } = makeMockTransport();
    const consumer = new ChannelStreamConsumer(transport, {
      minEditIntervalMs: 900,
      bufferThreshold: 5,
      freshFinalAfterMs: 30_000,
      now: () => clock,
    });

    consumer.onDelta('Long reasoning preview...');
    await consumer.flushPending();
    expect(sent).toHaveLength(1);

    clock += 45_000; // exceeds freshFinalAfterMs
    const fin = await consumer.finalize('Complete long-turn answer.');
    expect(fin.delivered).toBe(true);
    expect(fin.mode).toBe('fresh_final');
    expect(freshFinals).toEqual(['Complete long-turn answer.']);
    expect(deleted).toEqual(['101']);
    expect(consumer.deliveredFinalMatches('Complete long-turn answer.')).toBe(true);
  });
});

describe('Platform edit helpers & transport factories', () => {
  it('Telegram sendMessageWithId + editMessageText handle success, not-modified, and 429 retry_after', async () => {
    mockPost.mockResolvedValueOnce({ data: { ok: true, result: { message_id: 55 } } });
    const init = await sendMessageWithId(999, 'hello', { messageThreadId: 7 });
    expect(init).toEqual({ ok: true, messageId: '55' });

    mockPost.mockResolvedValueOnce({ data: { ok: true } });
    const edited = await editMessageText(999, '55', 'hello world');
    expect(edited).toEqual({ ok: true, messageId: '55' });

    // Benign "message is not modified" → ok: true
    mockPost.mockRejectedValueOnce({
      response: { status: 400, data: { ok: false, description: 'Bad Request: message is not modified' } },
    });
    expect(await editMessageText(999, '55', 'hello world')).toEqual({ ok: true, messageId: '55' });

    // 429 flood control → retryAfterMs extracted
    mockPost.mockRejectedValueOnce({
      response: { status: 429, data: { ok: false, parameters: { retry_after: 4 } } },
    });
    const flood = await editMessageText(999, '55', 'updated');
    expect(flood.ok).toBe(false);
    expect(flood.status).toBe(429);
    expect(flood.retryAfterMs).toBe(4000);
  });

  it('Slack slackPostMessageWithTs + slackUpdateMessage work through createSlackStreamTransport', async () => {
    mockPost.mockResolvedValueOnce({ data: { ok: true, ts: '1700000000.000100' } });
    mockPost.mockResolvedValueOnce({ data: { ok: true, ts: '1700000000.000100' } });

    const transport = createSlackStreamTransport({
      channelId: 'C123',
      threadTs: '1700000000.000050',
      postMessage: slackPostMessageWithTs,
      updateMessage: slackUpdateMessage,
    });
    const init = await transport.sendInitial('Hello <@U1>');
    expect(init).toEqual({ ok: true, messageId: '1700000000.000100' });
    const upd = await transport.editMessage('1700000000.000100', 'Hello & goodbye');
    expect(upd).toEqual({ ok: true, messageId: '1700000000.000100' });
    expect(mockPost).toHaveBeenLastCalledWith(
      'https://slack.com/api/chat.update',
      { channel: 'C123', ts: '1700000000.000100', text: 'Hello &amp; goodbye' },
      expect.any(Object),
    );
  });

  it('Discord discordEditMessage edits @original and checks token expiry', async () => {
    mockPatch.mockResolvedValueOnce({ data: { id: '998877' } });
    const transport = createDiscordStreamTransport({
      applicationId: 'app1',
      interactionToken: 'tok1',
      tokenExpiresAt: Date.now() + 60_000,
      editMessage: discordEditMessage,
    });
    const init = await transport.sendInitial('Streaming...');
    expect(init).toEqual({ ok: true, messageId: '998877' });
    expect(mockPatch).toHaveBeenCalledWith(
      'https://discord.com/api/v10/webhooks/app1/tok1/messages/@original',
      { content: 'Streaming...', allowed_mentions: { parse: [] } },
      { timeout: 15_000 },
    );

    const expired = await discordEditMessage(
      { applicationId: 'app1', interactionToken: 'tok1', tokenExpiresAt: Date.now() - 1000 },
      'late',
    );
    expect(expired.ok).toBe(false);
    expect(expired.permanent).toBe(true);
  });

  it('Telegram transport factory forwards chatId and thread opts cleanly', async () => {
    const sendFn = jest.fn(async () => ({ ok: true, messageId: '12' }));
    const editFn = jest.fn(async () => ({ ok: true, messageId: '12' }));
    const t = createTelegramStreamTransport({ chatId: 42, messageThreadId: 9, sendInitial: sendFn, editMessage: editFn });
    await t.sendInitial('hi');
    await t.editMessage('12', 'hi there');
    expect(sendFn).toHaveBeenCalledWith(42, 'hi', { messageThreadId: 9 });
    expect(editFn).toHaveBeenCalledWith(42, '12', 'hi there', { messageThreadId: 9 });
  });
});
