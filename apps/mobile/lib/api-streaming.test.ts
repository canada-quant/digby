/// <reference types="node" />
/**
 * Regression pins for @digby/api JWT pre-flight refresh and SSE stream
 * reliability on mobile (2026-12-04 iOS Home chat disappear & mid-stream drop):
 *   - Expired JWT access tokens proactively refresh in `freshAccessToken()`
 *     so open endpoints (`/api/digby/stream/register`) never downgrade to
 *     anonymous after 15 minutes idle.
 *   - `sendMessageStream()` retries once after `client.refresh()` on HTTP 401.
 *   - `openStream()` passes an `AbortController.signal` to `doFetch` and
 *     aborts it on `dispose()` so native iOS URLSession tasks cancel cleanly.
 *   - Client transport failures tag `transport: true` while server SSE `error`
 *     frames do not, allowing FrontierWorkspace to auto-recover transport drops
 *     without hiding real server refusals.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  DigbyApiClient,
  fetchVoice,
  isJwtExpiringSoon,
  openStream,
  queueMessageBehindLive,
  sendMessageStream,
  type SseEvent,
  type TtsStreamChunk,
} from '@digby/api';

function makeJwt(expSec: number): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'u1', exp: expSec })}.sig`;
}

test('isJwtExpiringSoon detects expired / near-expiry JWTs and fails open for opaque tokens', () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  assert.equal(isJwtExpiringSoon(undefined, 60, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec - 10), 60, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec + 30), 60, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec + 300), 60, nowMs), false);
  assert.equal(isJwtExpiringSoon('opaque-test-token', 60, nowMs), false);
});

test('freshAccessToken proactively refreshes an expired in-memory JWT', async () => {
  const expired = makeJwt(Math.floor(Date.now() / 1000) - 30);
  const fresh = makeJwt(Math.floor(Date.now() / 1000) + 900);
  let refreshCalls = 0;
  const client = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: expired,
    getRefreshToken: () => 'rt-1',
    fetch: async (url) => {
      if (url.endsWith('/api/auth/refresh')) {
        refreshCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { accessToken: fresh } }),
          text: async () => '',
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });

  const tok = await client.freshAccessToken();
  assert.equal(tok, fresh);
  assert.equal(refreshCalls, 1);
});

test('sendMessageStream retries register once after 401 and refreshes the token', async () => {
  const fresh = makeJwt(Math.floor(Date.now() / 1000) + 900);
  let registerAttempts = 0;
  let streamAuth = '';
  const enc = new TextEncoder();

  const client = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'stale-opaque',
    getRefreshToken: () => 'rt-1',
    fetch: async (url, init) => {
      if (url.endsWith('/api/auth/refresh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { accessToken: fresh } }),
          text: async () => '',
        };
      }
      if (url.endsWith('/api/digby/stream/register')) {
        registerAttempts += 1;
        if (registerAttempts === 1) {
          return { ok: false, status: 401, json: async () => ({}), text: async () => 'Unauthorized' };
        }
        assert.equal(init?.headers?.Authorization, `Bearer ${fresh}`);
        return { ok: true, status: 200, json: async () => ({ streamToken: 'tok-9' }), text: async () => '' };
      }
      if (url.includes('/api/digby/stream?streamToken=tok-9')) {
        streamAuth = init?.headers?.Authorization ?? '';
        let sent = false;
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => '',
          body: {
            getReader: () => ({
              read: async () =>
                sent
                  ? { done: true, value: undefined }
                  : ((sent = true), { done: false, value: enc.encode('data: {"type":"complete","data":{}}\n\n') }),
              cancel: async () => {},
            }),
          },
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });

  const events: SseEvent[] = [];
  const { stream } = await sendMessageStream(client, { message: 'hello', chatId: 'c1', mode: 'auto' }, (ev) =>
    events.push(ev)
  );
  await stream.done;

  assert.equal(registerAttempts, 2);
  assert.equal(streamAuth, `Bearer ${fresh}`);
  assert.equal(events.some((e) => e.type === 'complete'), true);
});

test('openStream wires AbortSignal on dispose and distinguishes transport drops from server SSE error frames', async () => {
  let capturedSignal: AbortSignal | undefined;
  const enc = new TextEncoder();

  // 1) AbortSignal cancellation on dispose()
  const client1 = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                capturedSignal?.addEventListener('abort', () => resolve({ done: true, value: undefined }));
              }),
            cancel: async () => {},
          }),
        },
      };
    },
  });

  const handle = await openStream(client1, '/api/digby/chats/c1/stream', { onEvent: () => {} });
  // Wait a microtask so doFetch has been called
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(capturedSignal, 'openStream must pass an AbortSignal to doFetch');
  assert.equal(capturedSignal!.aborted, false);
  handle.dispose();
  assert.equal(capturedSignal!.aborted, true);
  await handle.done;

  // 2) Transport drop tags transport: true
  const transportEvents: SseEvent[] = [];
  const client2 = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async () => {
      throw new Error('The network connection was lost.');
    },
  });
  const h2 = await openStream(client2, '/api/digby/chats/c1/stream', {
    onEvent: (ev) => transportEvents.push(ev),
  });
  await h2.done;
  assert.equal(transportEvents.length, 1);
  assert.equal(transportEvents[0].type, 'error');
  assert.equal((transportEvents[0] as { data: { transport?: boolean } }).data.transport, true);

  // 3) Server SSE error frame has no transport flag
  const serverEvents: SseEvent[] = [];
  const client3 = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async () => {
      let sent = false;
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        body: {
          getReader: () => ({
            read: async () =>
              sent
                ? { done: true, value: undefined }
                : ((sent = true),
                  {
                    done: false,
                    value: enc.encode('data: {"type":"error","data":{"message":"Daily limit reached","code":"SPEND_CAP_REACHED"}}\n\n'),
                  }),
            cancel: async () => {},
          }),
        },
      };
    },
  });
  const h3 = await openStream(client3, '/api/digby/chats/c1/stream', {
    onEvent: (ev) => serverEvents.push(ev),
  });
  await h3.done;
  assert.equal(serverEvents.length, 1);
  assert.equal(serverEvents[0].type, 'error');
  assert.equal((serverEvents[0] as { data: { transport?: boolean } }).data.transport, undefined);
});

test('fetchVoice.ttsStream parses progressive NDJSON chunks, ignores pings, and falls back on 404', async () => {
  const enc = new TextEncoder();
  const payload = [
    '{"type":"ping"}',
    '{"type":"chunk","index":0,"total":2,"mimeType":"audio/wav","audio":"AAA="}',
    '{"type":"chunk","index":1,"total":2,"mimeType":"audio/wav","audio":"BBB="}',
    '{"type":"done","delivered":2,"voice":"tara","model":"orpheus","mimeType":"audio/wav"}',
  ].join('\n') + '\n';

  // Split across two reads mid-line to exercise line buffering.
  const mid = Math.floor(payload.length / 2);
  const parts = [enc.encode(payload.slice(0, mid)), enc.encode(payload.slice(mid))];
  let partIdx = 0;

  const client = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async (url) => {
      assert.equal(url, 'https://example.test/api/digby/tts/stream');
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        body: {
          getReader: () => ({
            read: async () =>
              partIdx < parts.length ? { done: false, value: parts[partIdx++] } : { done: true, value: undefined },
            cancel: async () => {},
          }),
        },
      };
    },
  });

  const chunks: TtsStreamChunk[] = [];
  const res = await fetchVoice(client).ttsStream('Hello world. Second sentence.', {
    voice: 'tara',
    onChunk: (c) => chunks.push(c),
  });
  assert.equal(chunks.length, 2);
  assert.deepEqual(
    chunks.map((c) => [c.index, c.total, c.audio]),
    [
      [0, 2, 'AAA='],
      [1, 2, 'BBB='],
    ]
  );
  assert.equal(res.delivered, 2);
  assert.equal(res.voice, 'tara');

  // 404 fallback to legacy POST /api/digby/tts
  const fallbackClient = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async (url) => {
      if (url.endsWith('/api/digby/tts/stream')) {
        return { ok: false, status: 404, json: async () => ({}), text: async () => 'Not Found' };
      }
      if (url.endsWith('/api/digby/tts')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ audio: 'CCC=', mimeType: 'audio/wav', voice: 'leo' }),
          text: async () => '',
        };
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const fbChunks: TtsStreamChunk[] = [];
  const fbRes = await fetchVoice(fallbackClient).ttsStream('Fallback test', {
    onChunk: (c) => fbChunks.push(c),
  });
  assert.equal(fbChunks.length, 1);
  assert.equal(fbChunks[0]?.audio, 'CCC=');
  assert.equal(fbRes.delivered, 1);
  assert.equal(fbRes.voice, 'leo');
});

test('DigbyApiClient.request enforces timeoutMs (408) and forwards external AbortSignal', async () => {
  let fetchSignal: AbortSignal | undefined;
  const slowClient = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async (_url, init) => {
      fetchSignal = init?.signal as AbortSignal | undefined;
      return await new Promise((_, reject) => {
        fetchSignal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    },
  });

  await assert.rejects(
    () => slowClient.request('/api/digby/transcribe', { method: 'POST', timeoutMs: 30 }),
    (err: unknown) => err instanceof ApiError && err.status === 408
  );
  assert.equal(fetchSignal?.aborted, true);

  const ac = new AbortController();
  let externalFetchSignal: AbortSignal | undefined;
  const abortClient = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: 'tok',
    fetch: async (_url, init) => {
      externalFetchSignal = init?.signal as AbortSignal | undefined;
      return await new Promise((_, reject) => {
        externalFetchSignal?.addEventListener('abort', () => {
          const e = new Error('User cancelled');
          e.name = 'AbortError';
          reject(e);
        });
      });
    },
  });
  const pending = abortClient.request('/api/digby/transcribe', {
    method: 'POST',
    signal: ac.signal,
    timeoutMs: 5_000,
  });
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(() => pending, (err: unknown) => !(err instanceof ApiError && err.status === 408));
  assert.equal(externalFetchSignal?.aborted, true);
});

test('fetchVoice.transcribe proactively refreshes JWT, extracts JSON errors, and honors timeoutMs', async () => {
  const expired = makeJwt(Math.floor(Date.now() / 1000) - 30);
  const fresh = makeJwt(Math.floor(Date.now() / 1000) + 900);
  let authHeader = '';

  const client = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: expired,
    getRefreshToken: () => 'rt-1',
    fetch: async (url, init) => {
      if (url.endsWith('/api/auth/refresh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { accessToken: fresh } }),
          text: async () => '',
        };
      }
      if (url.endsWith('/api/digby/transcribe')) {
        authHeader = init?.headers?.Authorization ?? '';
        return {
          ok: true,
          status: 200,
          json: async () => ({ text: '  hello digby  ' }),
          text: async () => '',
        };
      }
      throw new Error(`unexpected ${url}`);
    },
  });

  const text = await fetchVoice(client).transcribe('AAAA', 'audio/mp4', 'voice.m4a', undefined, { timeoutMs: 2_000 });
  assert.equal(text, 'hello digby');
  assert.equal(authHeader, `Bearer ${fresh}`);

  const errClient = new DigbyApiClient({
    baseUrl: 'https://example.test',
    accessToken: fresh,
    fetch: async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Speech service busy' }),
      text: async () => JSON.stringify({ error: 'Speech service busy' }),
    }),
  });
  await assert.rejects(
    () => fetchVoice(errClient).transcribe('AAAA', 'audio/mp4', 'voice.m4a'),
    (err: unknown) => err instanceof ApiError && err.status === 503 && err.message === 'Speech service busy'
  );
});

test('queueMessageBehindLive handles queued, question_answered, started_immediately, and error frames', async () => {
  const enc = new TextEncoder();
  const makeClient = (sseFrame: string) =>
    new DigbyApiClient({
      baseUrl: 'https://example.test',
      accessToken: 'tok',
      fetch: async (url) => {
        if (url.endsWith('/api/digby/stream/register')) {
          return { ok: true, status: 200, json: async () => ({ streamToken: 'qtok-1' }), text: async () => '' };
        }
        if (url.includes('/api/digby/stream?streamToken=qtok-1')) {
          let sent = false;
          return {
            ok: true,
            status: 200,
            json: async () => ({}),
            text: async () => '',
            body: {
              getReader: () => ({
                read: async () =>
                  sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: enc.encode(sseFrame) }),
                cancel: async () => {},
              }),
            },
          };
        }
        throw new Error(`unexpected ${url}`);
      },
    });

  const queued = await queueMessageBehindLive(
    makeClient('data: {"type":"queued","data":{"id":"pend-42","position":2}}\n\n'),
    { message: 'follow up', chatId: 'c1', mode: 'auto' }
  );
  assert.deepEqual(queued, { outcome: 'queued', pendingId: 'pend-42', position: 2 });

  const answered = await queueMessageBehindLive(
    makeClient('data: {"type":"question_answered","data":{}}\n\n'),
    { message: 'yes', chatId: 'c1', mode: 'auto' }
  );
  assert.equal(answered.outcome, 'question_answered');

  const immediate = await queueMessageBehindLive(
    makeClient('data: {"type":"init","data":{"chatId":"c1"}}\n\n'),
    { message: 'just in time', chatId: 'c1', mode: 'auto' }
  );
  assert.equal(immediate.outcome, 'started_immediately');

  await assert.rejects(
    () =>
      queueMessageBehindLive(
        makeClient('data: {"type":"error","data":{"message":"Queue full","status":429}}\n\n'),
        { message: 'overflow', chatId: 'c1', mode: 'auto' }
      ),
    (err: unknown) => err instanceof ApiError && err.status === 429 && err.message === 'Queue full'
  );
});
