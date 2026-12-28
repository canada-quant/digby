/**
 * SSE streaming for @digby/api (M0 — roadmap §3.4).
 *
 * The mobile client cannot use EventSource with auth headers, so it streams
 * the SAME SSE endpoints the web client uses via an injectable streaming fetch
 * (expo/fetch on mobile — WinterCG-compliant with `resp.body.getReader()`):
 *
 *   SEND a message:   POST /api/digby/stream/register (Bearer)
 *                     → { streamToken }
 *                     GET  /api/digby/stream?streamToken=… (Bearer)
 *   ATTACH to a run:  GET  /api/digby/chats/:id/stream (Bearer)
 *
 * Both stream routes authenticate via optionalAuthenticate, which checks
 * `Authorization: Bearer` FIRST (middleware/auth.ts) — pinned by
 * route-posture.test.ts (mobile Bearer-on-SSE describe block).
 *
 * Frame grammar (identical to the web client's EventSource handling in
 * CodeSessionView.tsx / page.tsx):
 *   data: {"type":"chunk","data":{"content":"…"}}\n\n
 *   : hb\n\n                                        (heartbeat comment)
 *   id: <runId>:<seq>\ndata: {…}\n\n                 (coding frames — resume cursor)
 *
 * The parser below is a pure function over bytes→events so it is unit-testable
 * without a server (see smoke.ts §streaming).
 */

import type { DigbyApiClient, FetchLike, FetchResponse, StreamReader } from './client';
import { ApiError } from './client';

export type { StreamReader };

// ── Event vocabulary (backend chat-agent/sse-adapter.ts + coding streams) ───

/** Text deltas of the assistant answer. */
export interface SseChunkEvent { type: 'chunk'; data: { content: string } }
/** Progress/status lines ("Digby is searching…"). */
export interface SseProgressEvent { type: 'progress'; data: { message: string; stage: string } }
/** Model card (seat label + draft summary) at subagent end. */
export interface SseModelResponseEvent {
  type: 'model-response';
  data: { model: string; response: string; time: number; persona: string; modelUsed: string; webSearchUsed: boolean; error?: string };
}
/** A new/existing chat title — the ONLY event that reveals a chatless send's chatId. */
export interface SseChatTitleEvent { type: 'chat-title'; data: { chatId: string; title: string } }
/** Terminal success. */
export interface SseCompleteEvent {
  type: 'complete';
  data: {
    finalText?: string;
    models?: Record<string, unknown> | unknown[];
    modelLabels?: Record<string, string>;
    check?: { state: string; changed?: string[]; revisionId?: string };
    kind?: string;
    mode?: string;
    synthesisTime?: number;
    totalTime?: number;
    sources?: unknown[];
    followUps?: string[];
    autoTitle?: string;
    engine?: string;
    sessionId?: string | null;
    messageId?: string;
    queuedCount?: number;
    pendingCrossCheck?: boolean;
    handedOff?: boolean;
    interrupted?: boolean;
    [k: string]: unknown;
  };
}
/** Terminal failure (server SSE `error` frame OR client transport disconnect). */
export interface SseErrorEvent {
  type: 'error';
  data: {
    message: string;
    /** True when the client transport (network drop / read-idle timeout) synthesized this event. */
    transport?: boolean;
    /** HTTP status when the initial SSE GET returned a non-2xx status. */
    status?: number;
    code?: string;
    /** Machine-readable transport failure cause (e.g. `'stream_idle_timeout'`). */
    reason?: string;
  };
}
/** Coding-run init (mode/engine metadata). */
export interface SseInitEvent { type: 'init'; data: { mode?: string; engine?: string; webSearch?: boolean } }
/** Replay backlog marker (coding attach). */
export interface SseReplayEndEvent { type: 'replay_end'; data: { throughSeq: string | number } }
/** Coding/supervisor streamed text delta (`text`). */
export interface SseTextEvent { type: 'text'; data: { delta?: string } }
/** Interim narration streamed before the final answer (`interim_text`). */
export interface SseInterimTextEvent { type: 'interim_text'; data: { delta?: string } }
/** Coding/supervisor reasoning delta (`reasoning`). */
export interface SseReasoningEvent { type: 'reasoning'; data: { delta?: string; label?: string } }
/** Coding/supervisor tool invocation (`tool_call`). */
export interface SseToolCallEvent { type: 'tool_call'; data: { name?: string; label?: string; args?: unknown; concurrent?: boolean } }
/** Coding/supervisor tool result (`tool_result`). */
export interface SseToolResultEvent { type: 'tool_result'; data: { name?: string; label?: string; result?: unknown; concurrent?: boolean } }
/** Inline background task card update (`task_card` / `task`). */
export interface SseTaskCardEvent {
  type: 'task_card' | 'task';
  data: {
    taskId?: string;
    title?: string;
    status?: string;
    summary?: string;
    stage?: string;
    [k: string]: unknown;
  };
}
/** Parked user question (`ask-user` / `ask_user`). */
export interface SseAskUserEvent {
  type: 'ask-user' | 'ask_user';
  data: {
    questionId?: string;
    question?: string;
    options?: string[];
    optionDetails?: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
    expiresAt?: string;
    source?: 'chat' | 'coding';
  };
}
/** Resolved user question (`ask-user-resolved` / `ask_user_resolved`). */
export interface SseAskUserResolvedEvent {
  type: 'ask-user-resolved' | 'ask_user_resolved';
  data: { questionId?: string; answered?: boolean };
}
/** Live iMessage confirm-before-send draft (`imessage-draft`). */
export interface SseImessageDraftEvent {
  type: 'imessage-draft';
  data: { to?: string; displayName?: string; text: string; resolved?: boolean; decisionId?: string };
}
/** Canvas created/updated (`canvas`). */
export interface SseCanvasEvent {
  type: 'canvas';
  data: {
    id: string;
    title: string;
    type: string;
    language?: string | null;
    content: string;
    version: number;
    createdAt?: string;
    updatedAt?: string;
  };
}
/** Inline generated image or browser/computer screenshot (`image`). */
export interface SseImageEvent {
  type: 'image';
  data: {
    data?: string;
    fileId?: string;
    url?: string;
    mediaType?: string;
    name?: string;
    source?: 'browser' | 'computer' | 'generated' | string;
  };
}
/** Inline generated video (`video`). */
export interface SseVideoEvent {
  type: 'video';
  data: {
    fileId: string;
    mediaType?: string;
    name?: string;
    durationSec?: number;
    source?: string;
  };
}
/** Live coding tool approval prompt (`permission_request`). */
export interface SsePermissionRequestEvent {
  type: 'permission_request';
  data: { approvalId: string; tool: string; args?: unknown };
}
/** Live coding tool approval cleared (`permission_resolved`). */
export interface SsePermissionResolvedEvent {
  type: 'permission_resolved';
  data: { approvalId?: string; decision?: string };
}
/** Browser/computer agent observation (`browser-observation` / `browser_observation`). */
export interface SseBrowserObservationEvent {
  type: 'browser-observation' | 'browser_observation' | 'computer-observation';
  data: Record<string, unknown>;
}
/** Provisional interim reply (`interim`). */
export interface SseInterimEvent {
  type: 'interim';
  data: { phase?: 'start' | 'delta' | 'supersede'; delta?: string; content?: string };
}
/** Reasoning deltas (agent activity). */
export interface SseThinkingSummaryEvent { type: 'thinking-summary'; data: { summary: string } }
/** Subagent / checker / researcher lifecycle (`subagent_start` / `subagent_end`). */
export interface SseSubagentEvent {
  type: 'subagent_start' | 'subagent_end';
  data: { role?: string; title?: string; handle?: string; persona?: string; summary?: string; time?: number; cardKey?: string; model?: string };
}
/** Tool/agent activity rows. */
export interface SseAgentActivityEvent {
  type: 'agent-activity';
  data: { kind: string; label: string; delta?: string; name?: string; detail?: string; size?: number; time?: number };
}
/** Compute-policy Double Checker state pill (`check_state`). */
export interface SseCheckStateEvent {
  type: 'check_state';
  data: { state: string; changed?: string[]; revisionId?: string; messageId?: string };
}
/** Follow-up suggestions & Dig-deeper escalation chip (`followups` / `chips`). */
export interface SseFollowUpsEvent {
  type: 'followups' | 'chips';
  data: { followUps?: string[]; chips?: Array<{ kind?: string; label?: string; escalationOf?: string; nextRung?: string; etaText?: string }> };
}
/** Post-check revised answer content (`revision` / `answer-updated`). */
export interface SseRevisionEvent {
  type: 'revision' | 'answer-updated';
  data: { content?: string; revisedContent?: string; messageId?: string; changed?: string[] };
}
/** Busy-chat queue acknowledgement (`queued`). */
export interface SseQueuedEvent {
  type: 'queued';
  data: { id?: string; position?: number };
}
/** Parked ask_user question answered inline via send (`question_answered`). */
export interface SseQuestionAnsweredEvent {
  type: 'question_answered';
  data?: {
    messageId?: string;
    questionId?: string;
    [key: string]: unknown;
  };
}
/** Buffered Turn-2 drained user message handover (`user_message`). */
export interface SseUserMessageEvent {
  type: 'user_message';
  data: {
    id: string;
    pendingId?: string | null;
    role: 'user';
    content: string;
    createdAt: string;
    metadata?: Record<string, unknown>;
  };
}
/** Auto-router level announcement (`routing`). */
export interface SseRoutingEvent {
  type: 'routing';
  data: Record<string, unknown>;
}

/** The union the mobile client renders. Unknown types stay raw (forward-compat). */
export type SseEvent =
  | SseChunkEvent | SseProgressEvent | SseModelResponseEvent | SseChatTitleEvent
  | SseCompleteEvent | SseErrorEvent | SseInitEvent | SseReplayEndEvent
  | SseTextEvent | SseInterimTextEvent | SseInterimEvent | SseReasoningEvent
  | SseToolCallEvent | SseToolResultEvent | SseTaskCardEvent
  | SseAskUserEvent | SseAskUserResolvedEvent
  | SseImessageDraftEvent | SseCanvasEvent | SseImageEvent | SseVideoEvent
  | SsePermissionRequestEvent | SsePermissionResolvedEvent | SseBrowserObservationEvent
  | SseThinkingSummaryEvent | SseSubagentEvent | SseAgentActivityEvent
  | SseCheckStateEvent | SseFollowUpsEvent | SseRevisionEvent
  | SseQueuedEvent | SseQuestionAnsweredEvent | SseUserMessageEvent | SseRoutingEvent
  | { type: string; data?: unknown; raw: string };

// ── Frame parser (pure — unit-testable) ─────────────────────────────────────

export interface ParsedFrame {
  /** `data` payload parsed from JSON (unknown types keep `raw`). */
  event: SseEvent;
  /** The `id:` line, when present (coding resume cursor `<runId>:<seq>`). */
  id?: string;
  /** Alias of `id` for callers reading the parsed SSE frame identifier. */
  frameId?: string;
}

/**
 * Incremental SSE frame parser. Feed it decoded text chunks; it buffers until
 * a complete `\n\n`-terminated frame arrives. Handles: `data:` lines (multi-
 * line concatenated per the SSE spec), `id:` lines, `: comment` heartbeats
 * (ignored), and `\r\n` line endings.
 */
export class SseParser {
  private buffer = '';

  /** Feed a decoded text chunk; returns the complete frames it completed. */
  push(text: string): ParsedFrame[] {
    // Normalize \r\n → \n up front: a CRLF-terminated frame ends \r\n\r\n,
    // which contains no bare \n\n — without normalization CRLF frames never
    // emit (caught by the smoke test's CRLF case).
    this.buffer += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const frames: ParsedFrame[] = [];
    // Per the SSE spec the event terminator is a blank line.
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const frame = this.parseFrame(raw);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  private parseFrame(raw: string): ParsedFrame | null {
    let id: string | undefined;
    let sseEventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line || line.startsWith(':')) continue; // blank/comment
      if (line.startsWith('data:')) {
        // Spec: a single leading space after the colon is stripped.
        const v = line.slice(5);
        dataLines.push(v.startsWith(' ') ? v.slice(1) : v);
      } else if (line.startsWith('id:')) {
        const v = line.slice(3);
        id = v.startsWith(' ') ? v.slice(1) : v;
      } else if (line.startsWith('event:')) {
        const v = line.slice(6);
        sseEventName = (v.startsWith(' ') ? v.slice(1) : v).trim();
      }
    }
    if (dataLines.length === 0) return null;
    const data = dataLines.join('\n');
    let event: SseEvent;
    try {
      const parsed = JSON.parse(data) as { type?: string; data?: unknown };
      if (typeof parsed?.type === 'string' && parsed.type.length > 0) {
        event = { type: parsed.type, data: parsed.data } as SseEvent;
      } else if (sseEventName) {
        event = { type: sseEventName, data: parsed } as SseEvent;
      } else {
        event = { type: String(parsed?.type ?? ''), data: parsed?.data } as SseEvent;
      }
    } catch {
      event = { type: sseEventName || 'raw', raw: data };
    }
    return id !== undefined ? { event, id, frameId: id } : { event, id };
  }
}

// ── Streaming connection (transport-bound half) ─────────────────────────────

/** What the caller controls (abort + event sink). */
export interface StreamHandlers {
  onEvent(ev: SseEvent, frameId?: string): void;
  /** Cancellation. Call `dispose()` and the reader is cancelled + aborted. */
  signal?: { aborted: boolean; addEventListener?(t: 'abort', cb: () => void): void };
}

export interface StreamHandle {
  /** Resolves when the stream ends (terminal event, error, or abort). */
  done: Promise<void>;
  /** Tear down the connection (viewer-only disconnect; never cancels the run). */
  dispose(): void;
}

/** Byte-level fallback for hosts with no TextDecoder (latin-1 — degraded, see note). */
function byteFallback(v: Uint8Array): string {
  // NOTE: no TextDecoder host — this cannot bridge a UTF-8 sequence split
  // across reads. Every supported host (expo/RN, Node 18+, browsers) has
  // TextDecoder, so this is a last-resort degradation, not a supported path.
  let s = '';
  for (const b of v) s += String.fromCharCode(b);
  return s;
}

/** Default read-idle watchdog timeout for SSE connections (server sends `: hb` every 20s). */
export const DEFAULT_STREAM_READ_IDLE_TIMEOUT_MS = 45_000;
/** Default bounded timeout for register JSON POSTs. */
export const DEFAULT_STREAM_POST_TIMEOUT_MS = 30_000;
/** Default generous timeout for file/image base64 uploads on slow cellular links. */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

interface TimerGlobals {
  AbortController?: new () => { signal: unknown; abort(): void };
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

/**
 * Bounded-timeout JSON POST with single-flight 401 token refresh + one retry.
 * Used by `/stream/register` and `/upload` so stalled cellular sockets fail
 * cleanly with ApiError(408) and expired Bearer tokens recover seamlessly.
 */
async function postJsonWithTimeoutAndRetry(
  client: DigbyApiClient,
  path: string,
  serializedBody: string,
  timeoutMs: number = DEFAULT_STREAM_POST_TIMEOUT_MS
): Promise<FetchResponse> {
  const { baseUrl, doFetch } = client.transport;
  const g = globalThis as unknown as TimerGlobals;

  const postOnce = async (tok: string | undefined): Promise<FetchResponse> => {
    const needsTimer = typeof timeoutMs === 'number' && timeoutMs > 0;
    const ac = needsTimer && g.AbortController ? new g.AbortController() : undefined;
    let timedOut = false;
    let timer: unknown;

    const fetchPromise = doFetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      body: serializedBody,
      ...(ac ? { signal: ac.signal } : {}),
    });

    let racePromise: Promise<FetchResponse> = fetchPromise;
    if (needsTimer && g.setTimeout) {
      fetchPromise.catch(() => {});
      racePromise = Promise.race([
        fetchPromise,
        new Promise<FetchResponse>((_, reject) => {
          timer = g.setTimeout!(() => {
            timedOut = true;
            try { ac?.abort(); } catch { /* ignore */ }
            reject(new ApiError(408, 'Request timed out', path));
          }, timeoutMs);
        }),
      ]);
    }

    try {
      return await racePromise;
    } catch (err) {
      if (timedOut) {
        if (err instanceof ApiError && err.status === 408) throw err;
        throw new ApiError(408, 'Request timed out', path);
      }
      throw err;
    } finally {
      if (timer !== undefined) g.clearTimeout?.(timer);
    }
  };

  let token = await client.freshAccessToken();
  let res = await postOnce(token);
  if (res.status === 401) {
    try {
      token = await client.refresh();
      res = await postOnce(token);
    } catch {
      // keep original 401 response
    }
  }
  return res;
}

/**
 * Open a Bearer-authenticated SSE connection and pump events to `handlers`.
 * Works with any FetchLike whose responses expose `body.getReader()`
 * (expo/fetch, native fetch, undici). Passes an AbortSignal so `dispose()`
 * cancels the underlying native/fetch transport task instead of only cancelling
 * the JS reader, retries once after `client.refresh()` on an initial HTTP 401,
 * and guards against half-open TCP stalls with a configurable
 * `readIdleTimeoutMs` watchdog (default 45_000 ms, reset on every non-empty
 * chunk including `: hb` / `: keepalive` comments).
 */
export async function openStream(
  client: DigbyApiClient,
  path: string,
  handlers: StreamHandlers,
  opts?: { headers?: Record<string, string>; readIdleTimeoutMs?: number }
): Promise<StreamHandle> {
  const { baseUrl, doFetch } = client.transport;
  const makeHeaders = (tok: string | undefined): Record<string, string> => ({
    Accept: 'text/event-stream',
    ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
    ...opts?.headers,
  });

  // ONE decoder per CONNECTION with {stream:true}: a multi-byte UTF-8 char
  // split across two reads stays pending in the decoder until its tail bytes
  // arrive (a fresh decoder per chunk would emit U+FFFD twice — review B1).
  const TD = (globalThis as unknown as {
    TextDecoder?: new (enc: string) => { decode(u?: Uint8Array, o?: { stream?: boolean }): string };
  }).TextDecoder;
  const decoder = TD ? new TD('utf-8') : undefined;

  const g = globalThis as unknown as TimerGlobals;
  const abortController = g.AbortController ? new g.AbortController() : undefined;

  const rawIdleMs = opts?.readIdleTimeoutMs;
  const idleMs = rawIdleMs === undefined ? DEFAULT_STREAM_READ_IDLE_TIMEOUT_MS : rawIdleMs;
  let idleTimedOut = false;
  let idleTimer: unknown;
  let rejectIdle: ((err: Error) => void) | null = null;

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      g.clearTimeout?.(idleTimer);
      idleTimer = undefined;
    }
  };

  let disposed = false;
  let reader: StreamReader | undefined;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearIdleTimer();
    try { abortController?.abort(); } catch { /* already aborted */ }
    try { reader?.cancel?.(); } catch { /* already closed */ }
  };

  const armIdleTimer = (): void => {
    clearIdleTimer();
    if (!(idleMs > 0) || !g.setTimeout || disposed) return;
    idleTimer = g.setTimeout(() => {
      idleTimer = undefined;
      if (disposed) return;
      idleTimedOut = true;
      try { abortController?.abort(); } catch { /* already aborted */ }
      try { void reader?.cancel?.(); } catch { /* already closed */ }
      rejectIdle?.(new Error(`Stream idle timeout after ${idleMs}ms`));
    }, idleMs);
  };

  if (handlers.signal?.aborted) {
    dispose();
  } else {
    handlers.signal?.addEventListener?.('abort', dispose);
  }

  const done = (async () => {
    if (disposed) return;
    let token = await client.freshAccessToken();
    const fetchOnce = (tok: string | undefined) =>
      doFetch(`${baseUrl}${path}`, {
        headers: makeHeaders(tok),
        ...(abortController ? { signal: abortController.signal } : {}),
      });
    let res: FetchResponse;
    try {
      res = await fetchOnce(token);
      if (res.status === 401 && !disposed) {
        try {
          token = await client.refresh();
          if (!disposed) res = await fetchOnce(token);
        } catch {
          // keep original 401 response
        }
      }
    } catch (err) {
      if (!disposed) {
        handlers.onEvent({
          type: 'error',
          data: { message: err instanceof Error ? err.message : String(err), transport: true },
        });
      }
      return;
    }
    if (disposed) return;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (!disposed) {
        handlers.onEvent({
          type: 'error',
          data: {
            message: text || `Stream failed with status ${res.status}`,
            transport: res.status >= 500 || res.status === 408 || res.status === 429,
            status: res.status,
          },
        });
      }
      return;
    }
    if (!res.body?.getReader) {
      if (!disposed) {
        handlers.onEvent({
          type: 'error',
          data: { message: 'Transport does not support streaming responses (body.getReader missing)', transport: true },
        });
      }
      return;
    }
    const parser = new SseParser();
    reader = res.body.getReader();
    const idlePromise =
      idleMs > 0 && g.setTimeout
        ? new Promise<never>((_, rej) => {
            rejectIdle = rej;
          })
        : null;
    idlePromise?.catch(() => {});
    try {
      armIdleTimer();
      for (;;) {
        const readStep = reader.read();
        if (idlePromise) readStep.catch(() => {});
        const { done: rdDone, value } = idlePromise
          ? await Promise.race([readStep, idlePromise])
          : await readStep;
        if (rdDone || disposed || value == null) break;
        const nonEmpty = typeof value === 'string' ? value.length > 0 : value.byteLength > 0;
        if (nonEmpty) armIdleTimer();
        const text =
          typeof value === 'string'
            ? value
            : decoder
              ? decoder.decode(value, { stream: true })
              : byteFallback(value);
        for (const f of parser.push(text)) {
          if (disposed) break;
          handlers.onEvent(f.event, f.id);
        }
      }
      // End of stream: flush any UTF-8 tail still pending in the decoder (a
      // stream truncated mid-char yields U+FFFD here — the correct outcome).
      if (decoder && !disposed) {
        const tail = decoder.decode();
        if (tail) {
          for (const f of parser.push(tail)) {
            if (disposed) break;
            handlers.onEvent(f.event, f.id);
          }
        }
      }
    } catch (err) {
      // A dropped connection or half-open stall ends the stream; the RUN
      // survives server-side (detached runs) — the caller re-attaches via
      // attachChatStream().
      if (!disposed) {
        if (idleTimedOut) {
          handlers.onEvent({
            type: 'error',
            data: {
              message: `Stream idle timeout after ${idleMs}ms`,
              transport: true,
              reason: 'stream_idle_timeout',
            },
          });
        } else {
          handlers.onEvent({
            type: 'error',
            data: { message: err instanceof Error ? err.message : String(err), transport: true },
          });
        }
      }
    } finally {
      clearIdleTimer();
      try { await reader.cancel?.(); } catch { /* already closed */ }
    }
  })();

  return { done, dispose };
}

// ── Typed streaming endpoints ───────────────────────────────────────────────

export interface SendMessageParams {
  message: string;
  chatId?: string;
  mode?: 'single_thinking' | 'thinking' | 'deep_research' | 'auto';
  uploadIds?: string[];
  webSearch?: boolean;
  /** "Dig deeper" escalation against a prior assistant message id. */
  escalationOf?: string;
  /** Optional native client browser ID so browser tasks route to the active device. */
  browserClientId?: string;
  /** Originating surface ('ios' | 'ipados' | 'android' | 'mac_app' | 'web'). */
  clientSurface?: 'ios' | 'ipados' | 'android' | 'mac_app' | 'web';
  /** Optional friendly name of the originating device. */
  clientDeviceName?: string;
  /** Optional bounded timeout in ms for `/stream/register` (default 30_000). */
  timeoutMs?: number;
  /** Optional read-idle watchdog timeout in ms for the opened SSE stream (default 45_000). */
  readIdleTimeoutMs?: number;
}

export interface SendMessageResult {
  stream: StreamHandle;
  /** The chat id, once known (from a `chat-title` event — chatless first sends). */
  chatId: Promise<string | undefined>;
}

/**
 * Send a message and stream the response (the mobile twin of the web client's
 * register→EventSource flow). Uses the two-phase register (works for any
 * message length, keeps the SSE URL tiny) with the Bearer token on BOTH legs
 * — the register's ownership check binds the streamToken to this user.
 */
export async function sendMessageStream(
  client: DigbyApiClient,
  params: SendMessageParams,
  onEvent: (ev: SseEvent, frameId?: string) => void
): Promise<SendMessageResult> {
  // 1. Register (Bearer) — bounded timeout + retry once after single-flight refresh on 401.
  const body: Record<string, unknown> = { message: params.message, mode: params.mode ?? 'single_thinking' };
  if (params.chatId) body.chatId = params.chatId;
  if (params.uploadIds?.length) body.uploadId = params.uploadIds;
  if (params.webSearch !== undefined) body.webSearch = params.webSearch;
  if (params.escalationOf) body.escalationOf = params.escalationOf;
  if (params.browserClientId) body.browserClientId = params.browserClientId;
  if (params.clientSurface) body.clientSurface = params.clientSurface;
  if (params.clientDeviceName) body.clientDeviceName = params.clientDeviceName;

  const regRes = await postJsonWithTimeoutAndRetry(
    client,
    '/api/digby/stream/register',
    JSON.stringify(body),
    params.timeoutMs ?? DEFAULT_STREAM_POST_TIMEOUT_MS
  );
  if (!regRes.ok) {
    const text = await regRes.text().catch(() => '');
    throw new ApiError(regRes.status, text || `Register failed with status ${regRes.status}`, '/api/digby/stream/register');
  }
  const regJson = (await regRes.json()) as { streamToken?: string };
  if (!regJson.streamToken) throw new ApiError(500, 'Register response missing streamToken', '/api/digby/stream/register');

  // 2. Stream (Bearer) — the register's ownership check requires the SAME
  //    authenticated identity on both legs.
  let resolveChatId: (id: string | undefined) => void;
  const chatId = new Promise<string | undefined>((r) => { resolveChatId = r; });
  let chatIdResolved = false;

  const stream = await openStream(
    client,
    `/api/digby/stream?streamToken=${encodeURIComponent(regJson.streamToken)}`,
    {
      onEvent: (ev, frameId) => {
        if (ev.type === 'chat-title' && !chatIdResolved) {
          chatIdResolved = true;
          resolveChatId?.((ev as SseChatTitleEvent).data.chatId);
        }
        onEvent(ev, frameId);
      },
    },
    params.readIdleTimeoutMs !== undefined ? { readIdleTimeoutMs: params.readIdleTimeoutMs } : undefined
  );
  void stream.done.then(() => { if (!chatIdResolved) resolveChatId?.(undefined); });
  return { stream, chatId };
}

export interface QueueMessageResult {
  /**
   * - `queued`: server persisted the message into `pending_chat_messages` behind the live run.
   * - `question_answered`: the message resolved a live parked `ask_user` card on this chat.
   * - `started_immediately`: the prior turn ended in the race window and the server already started this run (caller should attach).
   */
  outcome: 'queued' | 'question_answered' | 'started_immediately';
  pendingId: string | null;
  position: number | null;
  /** Present when `outcome === 'question_answered'` and the server persisted the answer row. */
  messageId?: string | null;
  /** Present when `outcome === 'question_answered'` and the server reported the resolved question id. */
  questionId?: string | null;
}

/** Genuine run-execution SSE frames that prove a turn actually started (never pre-admission frames). */
const QUEUE_RUN_EXECUTION_FRAMES = new Set([
  'init',
  'progress',
  'chunk',
  'text',
  'interim',
  'interim_text',
  'tool_call',
  'thinking-summary',
  'agent-activity',
  'subagent_start',
  'chat-title',
  'user_message',
  'complete',
]);

/**
 * Queue a follow-up message behind a live chat run without disturbing the active
 * SSE stream (mobile twin of web's `queuePlainBehindLive` in CodeSessionView.tsx).
 *
 * Uses the same two-phase `/stream/register` → throwaway `/stream` SSE handshake
 * and immediately disposes the throwaway stream as soon as the first event lands
 * (`queued`, `question_answered`, `error`, or an early live-run event if the
 * prior turn ended in the race window).
 */
export async function queueMessageBehindLive(
  client: DigbyApiClient,
  params: SendMessageParams & { chatId: string; timeoutMs?: number }
): Promise<QueueMessageResult> {
  const body: Record<string, unknown> = {
    message: params.message,
    mode: params.mode ?? 'auto',
    chatId: params.chatId,
  };
  if (params.uploadIds?.length) body.uploadId = params.uploadIds;
  if (params.webSearch !== undefined) body.webSearch = params.webSearch;
  if (params.browserClientId) body.browserClientId = params.browserClientId;
  if (params.clientSurface) body.clientSurface = params.clientSurface;
  if (params.clientDeviceName) body.clientDeviceName = params.clientDeviceName;
  const serializedBody = JSON.stringify(body);
  const timeoutMs = params.timeoutMs ?? 20_000;

  const regRes = await postJsonWithTimeoutAndRetry(
    client,
    '/api/digby/stream/register',
    serializedBody,
    timeoutMs
  );
  if (!regRes.ok) {
    const text = await regRes.text().catch(() => '');
    throw new ApiError(
      regRes.status,
      text || `Queue register failed with status ${regRes.status}`,
      '/api/digby/stream/register'
    );
  }
  const regJson = (await regRes.json()) as { streamToken?: string };
  if (!regJson.streamToken) {
    throw new ApiError(500, 'Queue register response missing streamToken', '/api/digby/stream/register');
  }

  const g = globalThis as unknown as TimerGlobals;

  return new Promise<QueueMessageResult>((resolve, reject) => {
    let settled = false;
    let handle: StreamHandle | null = null;
    let timer: unknown;

    const finishOk = (result: QueueMessageResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) g.clearTimeout?.(timer);
      handle?.dispose();
      resolve(result);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) g.clearTimeout?.(timer);
      handle?.dispose();
      reject(err);
    };

    if (g.setTimeout && timeoutMs > 0) {
      timer = g.setTimeout(() => {
        finishErr(new ApiError(408, 'Timed out while queuing message', '/api/digby/stream'));
      }, timeoutMs);
    }

    void openStream(
      client,
      `/api/digby/stream?streamToken=${encodeURIComponent(regJson.streamToken!)}`,
      {
        onEvent: (ev) => {
          if (settled) return;
          // Explicitly ignore pre-admission frames — NEVER treat 'routing' or
          // 'keepalive' as proof that a new run started (older servers emitted
          // 'routing' before checking the busy/queue/parked-question gate).
          if (ev.type === 'routing' || ev.type === 'keepalive') return;
          if (ev.type === 'queued') {
            const d = (ev as SseQueuedEvent).data;
            finishOk({
              outcome: 'queued',
              pendingId: typeof d?.id === 'string' && d.id ? d.id : null,
              position: typeof d?.position === 'number' ? d.position : null,
            });
            return;
          }
          if (ev.type === 'question_answered') {
            const d = (ev as SseQuestionAnsweredEvent).data;
            finishOk({
              outcome: 'question_answered',
              pendingId: null,
              position: null,
              messageId: typeof d?.messageId === 'string' && d.messageId ? d.messageId : null,
              questionId: typeof d?.questionId === 'string' && d.questionId ? d.questionId : null,
            });
            return;
          }
          if (ev.type === 'error') {
            const d = (ev as SseErrorEvent).data;
            finishErr(new ApiError(d?.status ?? 500, d?.message || 'Could not queue message', '/api/digby/stream'));
            return;
          }
          // Only settle started_immediately on genuine run-execution frames.
          if (QUEUE_RUN_EXECUTION_FRAMES.has(ev.type)) {
            finishOk({ outcome: 'started_immediately', pendingId: null, position: null });
          }
        },
      }
    )
      .then((h) => {
        handle = h;
        if (settled) {
          h.dispose();
          return;
        }
        void h.done.then(() => {
          if (!settled) {
            finishErr(new ApiError(500, 'Stream closed before queue acknowledgement', '/api/digby/stream'));
          }
        });
      })
      .catch((err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

export interface AttachChatStreamOptions {
  /** Resume cursor (`<runId>:<seq>` from a prior SSE frame's `id:` line). */
  afterSeq?: string;
  /** Optional read-idle watchdog timeout in ms (defaults to 45_000). */
  readIdleTimeoutMs?: number;
  /** Optional caller AbortSignal. */
  signal?: StreamHandlers['signal'];
}

export interface UploadAttachmentOptions {
  /** Bounded upload timeout in ms (defaults to DEFAULT_UPLOAD_TIMEOUT_MS = 120_000). */
  timeoutMs?: number;
}

/**
 * Attach to a chat's ACTIVE run (viewer — a disconnect never cancels the run).
 * The mobile app uses this on app foreground / screen focus to resume a live
 * turn (roadmap §3.2 item 3: close on background, re-open on foreground).
 */
export function attachChatStream(
  client: DigbyApiClient,
  chatId: string,
  onEvent: (ev: SseEvent, frameId?: string) => void,
  opts?: AttachChatStreamOptions
): Promise<StreamHandle> {
  const base = `/api/digby/chats/${encodeURIComponent(chatId)}/stream`;
  const path = opts?.afterSeq
    ? `${base}${base.includes('?') ? '&' : '?'}after_seq=${encodeURIComponent(opts.afterSeq)}`
    : base;
  return openStream(
    client,
    path,
    { onEvent, signal: opts?.signal },
    opts?.readIdleTimeoutMs !== undefined ? { readIdleTimeoutMs: opts.readIdleTimeoutMs } : undefined
  );
}

/**
 * Open a Bearer-authenticated SSE stream directly from a pre-minted `streamToken`
 * (used by `regenerate`, `editMessage`, and escalation / Dig deeper handshakes).
 */
export function openStreamWithToken(
  client: DigbyApiClient,
  streamToken: string,
  onEvent: (ev: SseEvent, frameId?: string) => void,
  opts?: { readIdleTimeoutMs?: number; signal?: StreamHandlers['signal'] }
): Promise<StreamHandle> {
  return openStream(
    client,
    `/api/digby/stream?streamToken=${encodeURIComponent(streamToken)}`,
    { onEvent, signal: opts?.signal },
    opts?.readIdleTimeoutMs !== undefined ? { readIdleTimeoutMs: opts.readIdleTimeoutMs } : undefined
  );
}

/**
 * Upload a file attachment (image, PDF, or supported document as base64 JSON —
 * the browser path's exact body shape) through the /upload endpoint. Returns
 * the uploadId the stream registration accepts as `uploadId: [ … ]`.
 * Bounded by `timeoutMs` (default 120_000 ms for multi-MB cellular uploads)
 * and retries once on HTTP 401 via single-flight token refresh.
 */
export async function uploadAttachment(
  client: DigbyApiClient,
  file: { filename: string; mimeType: string; base64: string },
  opts?: UploadAttachmentOptions
): Promise<{ uploadId: string; type: string; filename: string; preview?: string; documentId?: string }> {
  const res = await postJsonWithTimeoutAndRetry(
    client,
    '/api/digby/upload',
    JSON.stringify(file),
    opts?.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ApiError(res.status, text || `Upload failed with status ${res.status}`, '/api/digby/upload');
  }
  return (await res.json()) as { uploadId: string; type: string; filename: string; preview?: string; documentId?: string };
}

/**
 * Upload an image (base64 JSON — the browser path's exact body shape) through
 * the existing /upload endpoint. Backwards-compatible alias of `uploadAttachment`.
 */
export async function uploadImage(
  client: DigbyApiClient,
  image: { filename: string; mimeType: string; base64: string },
  opts?: UploadAttachmentOptions
): Promise<{ uploadId: string; type: string; filename: string; preview?: string; documentId?: string }> {
  return uploadAttachment(client, image, opts);
}
