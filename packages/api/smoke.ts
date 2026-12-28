/**
 * SMOKE TEST (scratch — not committed): exercises @digby/api against a stub
 * transport. Verifies: login sets Bearer; 401 → refresh → retry; single-flight
 * (N concurrent 401s = ONE refresh); no-refresh on auth endpoints; /me unwrap;
 * SSE frame parsing (chunked mid-frame splits); the register→stream send flow
 * with Bearer on BOTH legs; upload base64; attach.
 */
import {
  DigbyApiClient,
  ApiError,
  fetchAuth,
  fetchChats,
  fetchCrossModelChats,
  fetchDigbyChats,
  SseParser,
  openStream,
  sendMessageStream,
  queueMessageBehindLive,
  attachChatStream,
  DEFAULT_STREAM_POST_TIMEOUT_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  uploadAttachment,
  uploadImage,
  steerCodingSession,
} from './src/index';
import type { SseEvent } from './src/index';

// Scratch-file ambient globals (the package lib is ES2022-only on purpose;
// this file runs under tsx/node, which provides these).
declare const console: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
declare const process: { exit(code?: number): void };
declare const TextEncoder: { new (): { encode(s: string): Uint8Array } };
declare function setTimeout(cb: () => void, ms: number): unknown;

// ── §streaming: SseParser (pure unit checks — no transport) ─────────────────
{
  const p = new SseParser();
  // Single frame, heartbeats, id lines, multi-line data, CRLF, split chunks.
  const out1 = p.push('data: {"type":"chunk","data":{"content":"Hel"}}\n\n: hb\n\n');
  if (out1.length !== 1) throw new Error(`parser frame count ${out1.length} ≠ 1`);
  if ((out1[0].event as any).type !== 'chunk' || (out1[0].event as any).data?.content !== 'Hel') throw new Error('chunk parse');
  const out2 = p.push('data: {"type":"chunk","data":{"content":"lo"}}\r\n\r\ndata: {"type":"complete","data":{"totalTime":5}}\n\n');
  if (out2.length !== 2) throw new Error(`crlf/multi frame count ${out2.length} ≠ 2`);
  if ((out2[0].event as any).data?.content !== 'lo') throw new Error('crlf chunk');
  if ((out2[1].event as any).type !== 'complete') throw new Error('complete parse');
  // id: line (coding resume cursor)
  const out3 = p.push('id: run-1:42\ndata: {"type":"progress","data":{"message":"working","stage":"agent"}}\n\n');
  if (out3[0].id !== 'run-1:42' || out3[0].frameId !== 'run-1:42') throw new Error(`id/frameId line: ${out3[0].id}/${out3[0].frameId}`);
  if ((out3[0].event as any).data?.stage !== 'agent') throw new Error('progress parse');
  // mid-frame split: half a frame now, rest later
  const out4 = p.push('data: {"type":"chunk","data":{"content":"spl');
  if (out4.length !== 0) throw new Error('partial frame must not emit');
  const out5 = p.push('it"}}\n\n');
  if (out5.length !== 1 || (out5[0].event as any).data?.content !== 'split') throw new Error('split frame reassembly');
  // non-JSON data → raw event, never throws
  const out6 = p.push('data: not-json\n\n');
  if (out6[0].event.type !== 'raw') throw new Error('raw fallback');
  console.log('✓ SseParser: frames, heartbeats, CRLF, id:, mid-frame splits, raw fallback');
}

// ── §streaming: register→stream send flow over a stub streaming fetch ───────
async function streamingChecks() {
  let sawRegisterAuth: string | undefined;
  let sawStreamAuth: string | undefined;
  let sawAccept: string | undefined;
  let registerBody: any;

  const SSE_SCRIPT = [
    'data: {"type":"init","data":{"engine":"agent"}}\n\n',
    'data: {"type":"chat-title","data":{"chatId":"chat-42","title":"New chat"}}\n\n',
    'data: {"type":"chunk","data":{"content":"Hi "}}\n\n',
    'data: {"type":"chunk","data":{"content":"there"}}\n\n',
    'data: {"type":"complete","data":{"totalTime":3}}\n\n',
  ].join('');

  // Byte-level split test (review B1): encode FIRST, then slice the BYTE
  // array at an offset INSIDE a multi-byte char — a fresh per-chunk decoder
  // would emit U+FFFD twice; the stream decoder must bridge the halves.
  const mbScript = 'data: {"type":"chunk","data":{"content":"你ok"}}\n\n';
  const mbBytes = new TextEncoder().encode(mbScript);
  // 你 = E4 BD A0 (3 bytes). Find it and cut between byte 1 and 2.
  const mbCut = mbBytes.indexOf(0xe4) + 1;
  if (mbBytes[mbCut] === 0xbd) {
    // sanity: the cut lands inside the char as expected
  }

  const stubFetch = async (url: string, init?: any) => {
    if (url.endsWith('/api/auth/refresh')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { accessToken: 'T9' } }), text: async () => '', headers: undefined };
    }
    if (url.endsWith('/api/digby/stream/register')) {
      sawRegisterAuth = init?.headers?.Authorization;
      registerBody = init?.body ? JSON.parse(init.body) : {};
      return { ok: true, status: 200, json: async () => ({ streamToken: 'st-1' }), text: async () => '', headers: undefined };
    }
    if (url.includes('/api/digby/stream?streamToken=st-1')) {
      sawStreamAuth = init?.headers?.Authorization;
      sawAccept = init?.headers?.Accept;
      // A Response-like with a streaming body: emits the script in 3 chunks,
      // including one mid-frame split.
      const parts = [
        SSE_SCRIPT.slice(0, 80),
        SSE_SCRIPT.slice(80, 160), // splits a frame across reads
        SSE_SCRIPT.slice(160),
      ];
      let i = 0;
      return {
        ok: true, status: 200,
        json: async () => ({}), text: async () => '',
        headers: undefined,
        body: {
          getReader: () => ({
            read: async () =>
              i < parts.length
                ? { done: false, value: enc.encode(parts[i++]) }
                : { done: true, value: undefined },
            cancel: async () => { disposed = true; },
          }),
        },
      };
    }
    if (url.includes('/api/digby/chats/chat-42/stream')) {
      // attach leg
      sawStreamAuth = init?.headers?.Authorization;
      const parts = ['data: {"type":"chunk","data":{"content":"tail"}}\n\n', 'data: {"type":"complete","data":{}}\n\n'];
      let i = 0;
      return {
        ok: true, status: 200, json: async () => ({}), text: async () => '', headers: undefined,
        body: { getReader: () => ({ read: async () => i < parts.length ? { done: false, value: enc.encode(parts[i++]) } : { done: true, value: undefined }, cancel: async () => {} }) },
      };
    }
    if (url.endsWith('/api/digby/upload')) {
      return { ok: true, status: 200, json: async () => ({ uploadId: 'up-1', type: 'image', filename: 'a.jpg' }), text: async () => '', headers: undefined };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'nope' };
  };

  const enc = new TextEncoder();
  let disposed = false;

  const client = new DigbyApiClient({
    baseUrl: 'https://digby.ai',
    fetch: stubFetch as any,
    getRefreshToken: async () => 'R1',
  });

  const events: SseEvent[] = [];
  const { stream, chatId } = await sendMessageStream(
    client,
    { message: 'hello mobile', uploadIds: ['up-1'] },
    (ev) => events.push(ev)
  );
  await stream.done;

  // Bearer on BOTH legs (register ownership check requires the same identity)
  if (sawRegisterAuth !== 'Bearer T9') throw new Error(`register auth: ${sawRegisterAuth}`);
  if (sawStreamAuth !== 'Bearer T9') throw new Error(`stream auth: ${sawStreamAuth}`);
  if (sawAccept !== 'text/event-stream') throw new Error(`accept: ${sawAccept}`);
  // register body shape
  if (registerBody.message !== 'hello mobile' || registerBody.uploadId?.[0] !== 'up-1' || registerBody.mode !== 'single_thinking') throw new Error('register body shape');
  // chat-title revealed the chatId
  if ((await chatId) !== 'chat-42') throw new Error(`chatId: ${await chatId}`);
  // events in order, complete terminal
  const types = events.map((e) => e.type);
  if (JSON.stringify(types) !== JSON.stringify(['init', 'chat-title', 'chunk', 'chunk', 'complete']))
    throw new Error(`event order: ${types.join(',')}`);
  const answer = events.filter((e) => e.type === 'chunk').map((e: any) => e.data.content).join('');
  if (answer !== 'Hi there') throw new Error(`assembled answer: ${answer}`);
  console.log('✓ sendMessageStream: Bearer on register+stream, chat-title→chatId, chunk assembly, complete terminal');

  // attach: viewer tail
  const attachEvents: SseEvent[] = [];
  const handle = await attachChatStream(client, 'chat-42', (ev) => attachEvents.push(ev));
  await handle.done;
  if (attachEvents.map((e) => e.type).join(',') !== 'chunk,complete') throw new Error('attach events');
  console.log('✓ attachChatStream: Bearer attach tails the run');

  // upload
  const up = await uploadImage(client, { filename: 'a.jpg', mimeType: 'image/jpeg', base64: 'AAAA' });
  if (up.uploadId !== 'up-1') throw new Error('upload id');
  console.log('✓ uploadImage: base64 JSON → uploadId');

  // non-2xx stream → error event (not a throw), dispose works
  const errEvents: SseEvent[] = [];
  const badHandle = await attachChatStream(
    new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: stubFetch as any, accessToken: 'T9' }),
    'missing-chat',
    (ev) => errEvents.push(ev)
  );
  await badHandle.done; // /chats/missing-chat/stream isn't stubbed → 404
  if (errEvents[0]?.type !== 'error') throw new Error('non-2xx must surface error event');
  console.log('✓ non-2xx stream → error event surfaced to caller');

  // Byte-level UTF-8 split across reads (review B1): the reader emits the
  // frame's bytes cut INSIDE the 3-byte 你 — a per-chunk decoder yields
  // U+FFFD×2; the connection-scoped stream decoder must bridge to "你ok".
  {
    const parts = [mbBytes.slice(0, mbCut), mbBytes.slice(mbCut)];
    let i = 0;
    const mbFetch = async (): Promise<any> => ({
      ok: true, status: 200, json: async () => ({}), text: async () => '', headers: undefined,
      body: { getReader: () => ({ read: async () => i < parts.length ? { done: false, value: parts[i++] } : { done: true, value: undefined }, cancel: async () => {} }) },
    });
    const mbClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: mbFetch as any, accessToken: 'T9' });
    const mbEvents: SseEvent[] = [];
    const mbHandle = await attachChatStream(mbClient, 'any', (ev) => mbEvents.push(ev));
    await mbHandle.done;
    const chunk = mbEvents.find((e) => e.type === 'chunk') as { data?: { content?: string } } | undefined;
    if (!chunk) throw new Error('multi-byte: no chunk event');
    if (chunk.data?.content !== '你ok') throw new Error(`multi-byte bridging failed: ${JSON.stringify(chunk.data?.content)}`);
    if (chunk.data?.content.includes('\uFFFD')) throw new Error('multi-byte: replacement char leaked');
    console.log('✓ UTF-8 char split across reads bridges correctly (no U+FFFD)');
  }
}

async function main() {
  let calls: { method: string; url: string; auth?: string; body?: string }[] = [];
  let refreshCount = 0;
  let meResponses = 0;

  function ok(data: unknown, setCookie?: string) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data }),
      text: async () => '',
      headers: setCookie ? { get: (n: string) => (n.toLowerCase() === 'set-cookie' ? setCookie : null) } : undefined,
    };
  }
  function err(status: number) {
    return { ok: false, status, json: async () => ({}), text: async () => `HTTP ${status}` };
  }

  // Rotation state: the backend deletes the presented token and issues R<n+1>.
  let currentRefreshToken = 'R-STOREED-1';

  const stub = async (url: string, init?: any) => {
    const auth = init?.headers?.Authorization;
    calls.push({ method: init?.method ?? 'GET', url, auth, body: init?.body });
    if (url.endsWith('/api/auth/register')) {
      currentRefreshToken = 'R-REG-1';
      return ok({ user: { id: 'u-reg', email: 'new@b.c', role: 'user' }, accessToken: 'T-REG' },
        `refreshToken=${currentRefreshToken}; HttpOnly; Path=/; Max-Age=604800`);
    }
    if (url.endsWith('/api/auth/login')) {
      // login issues R2 via Set-Cookie (backend: httpOnly cookie only)
      currentRefreshToken = 'R2';
      return ok({ user: { id: 'u1', email: 'a@b.c', role: 'user' }, accessToken: 'T1' },
        `refreshToken=${currentRefreshToken}; HttpOnly; Path=/; Max-Age=604800`);
    }
    if (url.endsWith('/api/auth/refresh')) {
      refreshCount++;
      const body = init?.body ? JSON.parse(init.body) : {};
      // ROTATION: the presented token is DELETED server-side; only the newest survives
      if (body.refreshToken !== currentRefreshToken) return err(401);
      currentRefreshToken = `R${currentRefreshToken === 'R2' ? 3 : parseInt(currentRefreshToken.slice(1), 10) + 1}`;
      return ok({ accessToken: 'T2' },
        `refreshToken=${currentRefreshToken}; HttpOnly; Path=/; Max-Age=604800`);
    }
    if (url.endsWith('/api/auth/me')) {
      meResponses++;
      // STRICT: any auth other than a valid Bearer → 401 (catches missing-header bugs)
      if (auth !== 'Bearer T2') return err(401);
      return ok({ id: 'u1', email: 'a@b.c', role: 'user' });
    }
    if (url.includes('/api/ai-chats')) {
      if (auth !== 'Bearer T2') return err(401); // stale token 401s
      return ok({ chats: [{ id: 'c1', title: 'Hello', messages: [], createdAt: '', updatedAt: '' }], pagination: { page: 1, limit: 50, total: 1, pages: 1 } });
    }
    return err(404);
  };

  const expired: string[] = [];
  const rotations: string[] = [];
  let storedRefreshToken: string | undefined;
  const client = new DigbyApiClient({
    baseUrl: 'https://digby.ai',
    fetch: stub as any,
    getRefreshToken: async () => storedRefreshToken,
    onRefreshToken: (t) => { rotations.push(t); storedRefreshToken = t; },
    onSessionExpired: () => expired.push('expired'),
  });
  const auth = fetchAuth(client);
  const chats = fetchChats(client);

  // 0. register — access token set; refresh token surfaced from Set-Cookie
  const reg = await auth.register({ email: 'new@b.c', password: 'password123', acceptedTerms: true });
  if (reg.accessToken !== 'T-REG') throw new Error('register token');
  if (reg.refreshToken !== 'R-REG-1') throw new Error(`register refreshToken: ${reg.refreshToken}`);
  if (rotations.at(-1) !== 'R-REG-1') throw new Error('onRefreshToken not fired on register');
  console.log('✓ register → T-REG + refreshToken R-REG-1 captured from Set-Cookie');

  // 1. login — access token set; refresh token surfaced from Set-Cookie
  const login = await auth.login({ email: 'a@b.c', password: 'pw' });
  if (login.accessToken !== 'T1') throw new Error('login token');
  if (login.refreshToken !== 'R2') throw new Error(`login refreshToken: ${login.refreshToken} (expected R2 from Set-Cookie)`);
  if (rotations.at(-1) !== 'R2') throw new Error('onRefreshToken not fired on login');
  console.log('✓ login → T1 + refreshToken R2 captured from Set-Cookie (onRefreshToken fired)');

  // 2. me() with expired T1 → 401 → refresh (body token) → retry → user
  const me = await auth.me();
  if (me.id !== 'u1') throw new Error('me failed');
  if (refreshCount !== 1) throw new Error(`refreshCount ${refreshCount} ≠ 1`);
  console.log('✓ me: 401 → refresh(body refreshToken) → retry → user');

  // 3. chats.list uses T2 (post-refresh)
  const list = await chats.list({ page: 1, limit: 50 });
  if (list.chats.length !== 1) throw new Error('list failed');
  console.log('✓ chats.list with refreshed token');

  // 4. single-flight: expire token, fire 3 concurrent list() calls
  client.setAccessToken('T1');
  const before = refreshCount;
  const results = await Promise.all([chats.list(), chats.list(), chats.list()]);
  if (results.length !== 3) throw new Error('concurrent failed');
  if (refreshCount !== before + 1) throw new Error(`single-flight violated: ${refreshCount - before} refreshes for 3 calls`);
  console.log(`✓ single-flight: 3 concurrent 401s → ${refreshCount - before} refresh`);

  // 5. auth-endpoint 401 must NOT trigger refresh
  refreshCount = 0;
  const stub401 = async () => err(401);
  const c2 = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: stub401 as any, getRefreshToken: async () => 'R-STORED', onSessionExpired: () => expired.push('expired2') });
  const auth2 = fetchAuth(c2);
  await auth2.logout(); // must not throw, must not refresh
  if (refreshCount !== 0) throw new Error('logout triggered refresh');
  console.log('✓ auth endpoints skip refresh; logout never throws');

  // 6. definitive failure: refresh token invalid → ApiError + onSessionExpired
  const c3 = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: stub as any, getRefreshToken: async () => 'WRONG', onSessionExpired: () => expired.push('expired3') });
  const chats3 = fetchChats(c3);
  c3.setAccessToken('T1');
  let threw = false;
  try { await chats3.list(); } catch (e) { threw = true; if ((e as any).status !== 401) throw new Error('wrong error'); }
  if (!threw) throw new Error('should have thrown');
  if (!expired.includes('expired3')) throw new Error('onSessionExpired not fired');
  console.log('✓ definitive auth failure → ApiError(401) + onSessionExpired');

  await streamingChecks();

  // 7. queueMessageBehindLive: ignores pre-admission routing/keepalive frames,
  //    settles queued / question_answered / started_immediately cleanly, and
  //    steerCodingSession posts to /coding/sessions/:id/steer.
  {
    const makeQueueClient = (sseFrames: string[]) => {
      let steerCall: { url: string; body: unknown } | null = null;
      const qFetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        if (url.endsWith('/api/digby/stream/register')) {
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ streamToken: 'tok-q1' }), text: async () => '' };
        }
        if (url.includes('/api/digby/stream?streamToken=tok-q1')) {
          const enc = new TextEncoder();
          const chunks = sseFrames.map((f) => enc.encode(f));
          let idx = 0;
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({}),
            text: async () => '',
            body: {
              getReader: () => ({
                read: async () => (idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true, value: undefined }),
                cancel: async () => {},
              }),
            },
          };
        }
        if (url.includes('/api/digby/coding/sessions/sess-1/steer')) {
          steerCall = { url, body: init?.body ? JSON.parse(init.body) : null };
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ success: true, data: { steered: true } }), text: async () => '' };
        }
        return { ok: false, status: 404, headers: new Map(), json: async () => ({}), text: async () => 'not found' };
      };
      const c = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: qFetch as any });
      c.setAccessToken('T2');
      return { client: c, getSteerCall: () => steerCall };
    };

    // (a) routing + keepalive BEFORE queued → MUST ignore pre-admission frames and settle 'queued'!
    const cQueued = makeQueueClient([
      'data: {"type":"routing","data":{"level":"thinking"}}\n\n',
      'data: {"type":"keepalive","data":{}}\n\n',
      'data: {"type":"queued","data":{"id":"pq-42","position":2}}\n\n',
    ]);
    const rQueued = await queueMessageBehindLive(cQueued.client, { chatId: 'c1', message: 'wait my turn' });
    if (rQueued.outcome !== 'queued' || rQueued.pendingId !== 'pq-42' || rQueued.position !== 2) {
      throw new Error(`unexpected queue result after routing: ${JSON.stringify(rQueued)}`);
    }
    console.log('✓ queueMessageBehindLive ignores routing/keepalive and settles queued');

    // (b) question_answered returns messageId + questionId
    const cQa = makeQueueClient([
      'data: {"type":"question_answered","data":{"messageId":"m-qa-1","questionId":"q-1"}}\n\n',
    ]);
    const rQa = await queueMessageBehindLive(cQa.client, { chatId: 'c1', message: 'yes, here is the photo', uploadIds: ['up-1'] });
    if (rQa.outcome !== 'question_answered' || rQa.messageId !== 'm-qa-1' || rQa.questionId !== 'q-1') {
      throw new Error(`unexpected question_answered result: ${JSON.stringify(rQa)}`);
    }
    console.log('✓ queueMessageBehindLive handles question_answered with messageId + questionId');

    // (c) genuine run-execution frame (user_message) settles started_immediately
    const cStarted = makeQueueClient([
      'data: {"type":"routing","data":{"level":"thinking"}}\n\n',
      'data: {"type":"user_message","data":{"id":"m-2","role":"user","content":"go"}}\n\n',
    ]);
    const rStarted = await queueMessageBehindLive(cStarted.client, { chatId: 'c1', message: 'go' });
    if (rStarted.outcome !== 'started_immediately') {
      throw new Error(`expected started_immediately on user_message, got ${JSON.stringify(rStarted)}`);
    }
    console.log('✓ queueMessageBehindLive settles started_immediately on run-execution frames');

    // (d) steerCodingSession helper
    const rSteer = await steerCodingSession(cQueued.client, 'sess-1', 'also check tests', { uploadIds: ['up-s1'] });
    if (!rSteer.steered) throw new Error('steerCodingSession expected steered=true');
    const sc = cQueued.getSteerCall() as any;
    if (!sc || sc.body?.message !== 'also check tests' || sc.body?.uploadIds?.[0] !== 'up-s1') {
      throw new Error(`unexpected steerCodingSession call: ${JSON.stringify(sc)}`);
    }
    console.log('✓ steerCodingSession POSTs message + uploadIds cleanly');
  }

  // 8. Wave 9C: read-idle SSE watchdog, heartbeat reset, attachChatStream afterSeq + frameId,
  //    uploadAttachment + /stream/register 401 retry & timeout, promoteQueueItem { interrupt: true }.
  {
    const enc = new TextEncoder();

    // (a) Half-open stalled stream triggers stream_idle_timeout and aborts fetch signal
    let abortedOnIdle = false;
    const stallFetch = async (_url: string, init?: any) => {
      init?.signal?.addEventListener?.('abort', () => { abortedOnIdle = true; });
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        body: {
          getReader: () => ({
            read: () => new Promise<{ done: boolean; value?: Uint8Array }>(() => { /* never resolves */ }),
            cancel: async () => {},
          }),
        },
      };
    };
    const stallClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: stallFetch as any, accessToken: 'T-STALL' });
    const stallEvents: SseEvent[] = [];
    const stallHandle = await openStream(
      stallClient,
      '/api/digby/chats/c-stall/stream',
      { onEvent: (ev) => stallEvents.push(ev) },
      { readIdleTimeoutMs: 40 }
    );
    await stallHandle.done;
    const stallErr = stallEvents.find((e) => e.type === 'error') as any;
    if (!stallErr || stallErr.data?.transport !== true || stallErr.data?.reason !== 'stream_idle_timeout') {
      throw new Error(`expected stream_idle_timeout error event, got ${JSON.stringify(stallEvents)}`);
    }
    if (!abortedOnIdle) throw new Error('expected AbortController to abort on idle timeout');
    console.log('✓ openStream read-idle watchdog aborts half-open sockets and emits stream_idle_timeout');

    // (b) Heartbeat comment chunks (`: hb\n\n`) reset the idle watchdog so healthy streams stay alive
    const hbSteps = [
      { delayMs: 25, chunk: ': hb\n\n' },
      { delayMs: 25, chunk: ': keepalive\n\n' },
      { delayMs: 25, chunk: 'id: run-9:7\ndata: {"type":"chunk","data":{"content":"alive"}}\n\n' },
      { delayMs: 10, chunk: 'data: {"type":"complete","data":{}}\n\n' },
    ];
    let hbIdx = 0;
    let sawAttachUrl = '';
    const hbFetch = async (url: string) => {
      sawAttachUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        body: {
          getReader: () => ({
            read: () =>
              new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
                if (hbIdx >= hbSteps.length) {
                  resolve({ done: true, value: undefined });
                  return;
                }
                const step = hbSteps[hbIdx++];
                setTimeout(() => resolve({ done: false, value: enc.encode(step.chunk) }), step.delayMs);
              }),
            cancel: async () => {},
          }),
        },
      };
    };
    const hbClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: hbFetch as any, accessToken: 'T-HB' });
    const hbSeen: Array<{ type: string; frameId?: string }> = [];
    const hbHandle = await attachChatStream(
      hbClient,
      'chat-9',
      (ev, frameId) => hbSeen.push({ type: ev.type, frameId }),
      { afterSeq: 'run-9:6', readIdleTimeoutMs: 60 }
    );
    await hbHandle.done;
    if (!sawAttachUrl.includes('/api/digby/chats/chat-9/stream?after_seq=run-9%3A6')) {
      throw new Error(`attachChatStream missing after_seq param: ${sawAttachUrl}`);
    }
    if (hbSeen.length !== 2 || hbSeen[0].type !== 'chunk' || hbSeen[0].frameId !== 'run-9:7' || hbSeen[1].type !== 'complete') {
      throw new Error(`unexpected heartbeat/afterSeq stream events: ${JSON.stringify(hbSeen)}`);
    }
    console.log('✓ SSE comment heartbeats reset read-idle watchdog; attachChatStream sends after_seq + forwards frameId');

    // (c) uploadAttachment retries once on 401 via single-flight refresh, and bounds hung requests via timeoutMs
    let uploadAttempts = 0;
    let uploadRefreshCount = 0;
    const uploadFetch = async (url: string, init?: any) => {
      if (url.endsWith('/api/auth/refresh')) {
        uploadRefreshCount++;
        return { ok: true, status: 200, json: async () => ({ success: true, data: { accessToken: 'T-FRESH' } }), text: async () => '' };
      }
      if (url.endsWith('/api/digby/upload')) {
        uploadAttempts++;
        if (init?.headers?.Authorization !== 'Bearer T-FRESH') {
          return { ok: false, status: 401, json: async () => ({}), text: async () => 'unauthorized' };
        }
        return { ok: true, status: 200, json: async () => ({ uploadId: 'up-401-ok', type: 'image', filename: 'p.png' }), text: async () => '' };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => 'nope' };
    };
    const upClient = new DigbyApiClient({
      baseUrl: 'https://digby.ai',
      fetch: uploadFetch as any,
      accessToken: 'T-STALE',
      getRefreshToken: async () => 'R-UP',
    });
    const upOk = await uploadAttachment(upClient, { filename: 'p.png', mimeType: 'image/png', base64: 'AAAA' });
    if (upOk.uploadId !== 'up-401-ok' || uploadAttempts !== 2 || uploadRefreshCount !== 1) {
      throw new Error(`uploadAttachment 401 retry mismatch: ${JSON.stringify({ upOk, uploadAttempts, uploadRefreshCount })}`);
    }
    console.log('✓ uploadAttachment retries once on 401 via single-flight refresh');

    let uploadAborted = false;
    const hungUploadFetch = async (_url: string, init?: any) => {
      init?.signal?.addEventListener?.('abort', () => { uploadAborted = true; });
      return new Promise<any>(() => { /* never resolves */ });
    };
    const hungClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: hungUploadFetch as any, accessToken: 'T-HUNG' });
    let upTimedOutStatus: number | null = null;
    try {
      await uploadAttachment(hungClient, { filename: 'p.png', mimeType: 'image/png', base64: 'AAAA' }, { timeoutMs: 30 });
    } catch (e) {
      if (e instanceof ApiError) upTimedOutStatus = e.status;
    }
    if (upTimedOutStatus !== 408 || !uploadAborted) {
      throw new Error(`expected ApiError(408) + abort on uploadAttachment timeout, got ${upTimedOutStatus} aborted=${uploadAborted}`);
    }
    let regTimedOutStatus: number | null = null;
    try {
      await sendMessageStream(hungClient, { message: 'hello', timeoutMs: 30 }, () => {});
    } catch (e) {
      if (e instanceof ApiError) regTimedOutStatus = e.status;
    }
    if (regTimedOutStatus !== 408) {
      throw new Error(`expected ApiError(408) on sendMessageStream register timeout, got ${regTimedOutStatus}`);
    }
    console.log('✓ uploadAttachment and sendMessageStream /stream/register enforce bounded timeoutMs (ApiError 408)');

    // (c2) uploadAttachment and uploadImage use generous DEFAULT_UPLOAD_TIMEOUT_MS (120s), NOT 30s JSON POST timeout
    if (DEFAULT_UPLOAD_TIMEOUT_MS !== 120_000 || DEFAULT_UPLOAD_TIMEOUT_MS <= DEFAULT_STREAM_POST_TIMEOUT_MS) {
      throw new Error(`expected DEFAULT_UPLOAD_TIMEOUT_MS=120000 > ${DEFAULT_STREAM_POST_TIMEOUT_MS}, got ${DEFAULT_UPLOAD_TIMEOUT_MS}`);
    }
    {
      const g = globalThis as any;
      const origSetTimeout = g.setTimeout;
      const seenDelays: number[] = [];
      g.setTimeout = (cb: () => void, ms: number) => {
        seenDelays.push(ms);
        return origSetTimeout(cb, ms);
      };
      try {
        const fastFetch = async (url: string) => {
          if (url.endsWith('/api/digby/upload')) {
            return { ok: true, status: 200, json: async () => ({ uploadId: 'up-big', type: 'document', filename: 'big.pdf' }), text: async () => '' };
          }
          if (url.endsWith('/api/digby/stream/register')) {
            return { ok: true, status: 200, json: async () => ({ streamToken: 'st-big' }), text: async () => '' };
          }
          return {
            ok: true, status: 200, json: async () => ({}), text: async () => '',
            body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }), cancel: async () => {} }) },
          };
        };
        const tClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: fastFetch as any, accessToken: 'T-UP' });
        await uploadAttachment(tClient, { filename: 'big.pdf', mimeType: 'application/pdf', base64: 'AAAA' });
        await uploadImage(tClient, { filename: 'big.jpg', mimeType: 'image/jpeg', base64: 'BBBB' });
        await uploadImage(tClient, { filename: 'custom.jpg', mimeType: 'image/jpeg', base64: 'CCCC' }, { timeoutMs: 45_000 });
        const s = await sendMessageStream(tClient, { message: 'hi' }, () => {});
        await s.stream.done;
      } finally {
        g.setTimeout = origSetTimeout;
      }
      // First two POSTs are uploadAttachment + uploadImage (default 120s), third is custom 45s, fourth is /stream/register (30s)
      if (seenDelays[0] !== DEFAULT_UPLOAD_TIMEOUT_MS || seenDelays[1] !== DEFAULT_UPLOAD_TIMEOUT_MS) {
        throw new Error(`uploads inherited wrong default timeout: ${JSON.stringify(seenDelays)}`);
      }
      if (seenDelays[2] !== 45_000) {
        throw new Error(`uploadImage caller timeoutMs override ignored: ${JSON.stringify(seenDelays)}`);
      }
      if (seenDelays[3] !== DEFAULT_STREAM_POST_TIMEOUT_MS) {
        throw new Error(`sendMessageStream register timeout changed unexpectedly: ${JSON.stringify(seenDelays)}`);
      }
      console.log('✓ uploadAttachment / uploadImage default to 120s upload timeout (not 30s POST timeout) and honor timeoutMs override');
    }

    // (d) promoteQueueItem / promoteChatQueueItem forwards { interrupt: true } when requested
    const promoteBodies: unknown[] = [];
    const promoteFetch = async (url: string, init?: any) => {
      if (url.includes('/queue/pq-7/promote')) {
        promoteBodies.push(init?.body ? JSON.parse(init.body) : null);
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { queue: [{ id: 'pq-7', position: 1, content: 'hi', createdAt: 't', attachmentCount: 0 }] } }),
          text: async () => '',
        };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => 'nope' };
    };
    const promoteClient = new DigbyApiClient({ baseUrl: 'https://digby.ai', fetch: promoteFetch as any, accessToken: 'T-PROM' });
    if (fetchDigbyChats !== fetchCrossModelChats) {
      throw new Error('fetchDigbyChats alias must equal fetchCrossModelChats');
    }
    const digbyChats = fetchDigbyChats(promoteClient);
    await digbyChats.promoteQueueItem('c1', 'pq-7');
    await digbyChats.promoteChatQueueItem('c1', 'pq-7', { interrupt: true });
    if (JSON.stringify(promoteBodies) !== JSON.stringify([{}, { interrupt: true }])) {
      throw new Error(`unexpected promote bodies: ${JSON.stringify(promoteBodies)}`);
    }
    console.log('✓ promoteQueueItem / promoteChatQueueItem sends { interrupt: true } when requested');
  }

  console.log('\nALL SMOKE CHECKS PASSED');
}

main().catch((e) => { console.error('SMOKE FAILED:', e); process.exit(1); });
