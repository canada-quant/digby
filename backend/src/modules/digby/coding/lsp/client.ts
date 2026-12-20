/**
 * A minimal LSP client over a child process's stdio (ENG-13): JSON-RPC 2.0
 * requests with timeouts, notifications, answers to the server's own requests,
 * and a bounded store of `textDocument/publishDiagnostics`.
 *
 * No dependency beyond framing.ts: the protocol surface the coding tools need is
 * small (initialize, didOpen / didChange / didClose, definition, references,
 * prepareRename / rename, shutdown / exit) and a library would bring a second
 * event loop model for little gain.
 *
 * Failure model:
 *   - a request that is not answered in time rejects with LspError('timeout')
 *     and sends `$/cancelRequest`;
 *   - the process exiting (or its stdin breaking) rejects every pending request
 *     with LspError('exited'), naming the exit code and the stderr tail;
 *   - an error response rejects with LspError('response') carrying the server's
 *     message.
 * Nothing here throws synchronously into the caller after construction.
 *
 * Bounded: the decoder caps one message; diagnostics are kept for at most
 * LSP_MAX_DIAGNOSTIC_FILES files and LSP_MAX_DIAGNOSTICS_PER_FILE entries each;
 * stderr keeps an 8 KB tail.
 */

import { encodeMessage, MessageDecoder } from './framing';
import type { LspRange } from './positions';
import { documentKey } from './uri';

export const LSP_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const LSP_MAX_DIAGNOSTIC_FILES = 500;
export const LSP_MAX_DIAGNOSTICS_PER_FILE = 200;
export const LSP_STDERR_TAIL_BYTES = 8 * 1024;
/** In-flight requests one client may hold. */
export const LSP_MAX_PENDING_REQUESTS = 64;

/** The process surface the client needs — a child_process.ChildProcess satisfies it. */
export interface LspProcessLike {
  stdin: { write(chunk: Buffer, cb?: (err?: Error | null) => void): boolean; end(): void; on(event: 'error', cb: (err: Error) => void): unknown } | null;
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): unknown } | null;
  stderr?: { on(event: 'data', cb: (chunk: Buffer) => void): unknown } | null;
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export type LspErrorKind = 'timeout' | 'exited' | 'response' | 'closed' | 'busy';
/** How long a broken stdin waits for the process 'exit' event to name the failure. */
export const STDIN_EXIT_GRACE_MS = 250;

export class LspError extends Error {
  constructor(message: string, readonly kind: LspErrorKind, readonly code?: number) {
    super(message);
    this.name = 'LspError';
  }
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface PublishedDiagnostics {
  uri: string;
  version?: number;
  diagnostics: LspDiagnostic[];
  /** Diagnostics the server sent beyond the per-file cap. */
  dropped: number;
  /** Monotonic publish counter (client-wide) — "arrived after X" without clocks. */
  seq: number;
}

export interface LspClientOptions {
  /** For messages ("typescript language server exited…"). */
  name: string;
  requestTimeoutMs?: number;
  /** Answers `workspace/configuration` items. */
  configuration?: (section: string | undefined) => unknown;
  /** Answers `workspace/workspaceFolders`. */
  workspaceFolders?: () => Array<{ uri: string; name: string }>;
  /** Protocol noise (bad frames, unknown messages) — never thrown. */
  onProtocolError?: (line: string) => void;
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: LspError) => void;
  timer: NodeJS.Timeout;
}

type DiagnosticsWaiter = { uri: string; afterSeq: number; minVersion?: number; resolve: (p: PublishedDiagnostics | null) => void; timer: NodeJS.Timeout };

export class LspClient {
  private readonly decoder = new MessageDecoder();
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly diags = new Map<string, PublishedDiagnostics>();
  private waiters: DiagnosticsWaiter[] = [];
  private pubSeq = 0;
  private stderrBuf = '';
  private exitListeners: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  private exitInfo: { code: number | null; signal: string | null } | null = null;
  private closedReason: string | null = null;
  private stdinFailTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly proc: LspProcessLike, private readonly opts: LspClientOptions) {
    proc.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    proc.stdin?.on('error', (err: Error) => this.failOnStdin(String((err as any)?.code || err.message)));
    proc.on('error', (err: Error) => this.fail(`process error (${(err as any)?.code || err.message})`));
    proc.on('exit', (code, signal) => {
      const info = { code, signal: signal ?? null };
      this.exitInfo = info;
      this.clearStdinFailTimer();
      this.fail(`exited${code !== null ? ` with code ${code}` : ''}${signal ? ` on ${signal}` : ''}`);
      for (const cb of this.exitListeners.splice(0)) { try { cb(info); } catch { /* listener errors never escape */ } }
    });
  }

  /** True once the process exited or the stream broke; every later request rejects at once. */
  get closed(): boolean { return this.closedReason !== null; }
  get exit(): { code: number | null; signal: string | null } | null { return this.exitInfo; }
  get pendingCount(): number { return this.pending.size; }
  /** The client-wide publishDiagnostics counter (read it BEFORE a change, wait for one after). */
  get publishSeq(): number { return this.pubSeq; }

  /** The last ~8 KB the server wrote to stderr (startup failures explain themselves here). */
  stderrTail(max = 600): string {
    return this.stderrBuf.slice(-max).trim();
  }

  onExit(cb: (info: { code: number | null; signal: string | null }) => void): void {
    if (this.exitInfo) cb(this.exitInfo);
    else this.exitListeners.push(cb);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closedReason) return Promise.reject(new LspError(`${this.opts.name} language server ${this.closedReason}`, 'exited'));
    if (this.pending.size >= LSP_MAX_PENDING_REQUESTS) return Promise.reject(new LspError(`${this.opts.name} language server has ${this.pending.size} requests in flight`, 'busy'));
    const id = this.nextId++;
    const ms = timeoutMs ?? this.opts.requestTimeoutMs ?? LSP_DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.notify('$/cancelRequest', { id });
        reject(new LspError(`${this.opts.name} language server did not answer ${method} within ${Math.round(ms / 100) / 10}s`, 'timeout'));
      }, ms);
      timer.unref?.();
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedReason) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  diagnosticsFor(uri: string): PublishedDiagnostics | undefined {
    return this.diags.get(documentKey(uri));
  }

  /**
   * The first publish for `uri` with seq > afterSeq (and, when the server
   * versions its publishes, version >= minVersion), or null after timeoutMs or
   * when the server exits.
   */
  waitForDiagnostics(uri: string, afterSeq: number, timeoutMs: number, minVersion?: number): Promise<PublishedDiagnostics | null> {
    const key = documentKey(uri);
    const have = this.diags.get(key);
    if (have && have.seq > afterSeq && (minVersion === undefined || have.version === undefined || have.version >= minVersion)) return Promise.resolve(have);
    if (this.closedReason || timeoutMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter: DiagnosticsWaiter = {
        uri: key, afterSeq, minVersion, resolve,
        timer: setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== waiter); resolve(null); }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  /** Forget diagnostics for a closed document. */
  dropDiagnostics(uri: string): void { this.diags.delete(documentKey(uri)); }

  /** Kill the process (no graceful protocol — LspServer.shutdown does that first). */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    try { this.proc.kill(signal); } catch { /* already gone */ }
  }

  // ── internals ──

  private write(message: unknown): void {
    try {
      this.proc.stdin?.write(encodeMessage(message), (err) => { if (err) this.failOnStdin(String((err as any)?.code || err.message)); });
    } catch (err: any) {
      this.failOnStdin(String(err?.code || err?.message || err));
    }
  }

  /**
   * A crashing server usually breaks the pipe (EPIPE on our next write) a beat
   * BEFORE Node delivers its 'exit' event. Failing at once rejected every
   * pending request with "stdin closed (EPIPE)" and lost the exit code and the
   * stderr tail that explain the crash; which reason won depended on event
   * order (it flaked in CI). So give 'exit' a short grace to name the reason;
   * only if no exit arrives does the pipe error stand.
   */
  private failOnStdin(detail: string): void {
    if (this.closedReason || this.stdinFailTimer) return;
    this.stdinFailTimer = setTimeout(() => {
      this.stdinFailTimer = null;
      this.fail(`stdin closed (${detail})`);
    }, STDIN_EXIT_GRACE_MS);
    this.stdinFailTimer.unref?.();
  }

  private clearStdinFailTimer(): void {
    if (this.stdinFailTimer) { clearTimeout(this.stdinFailTimer); this.stdinFailTimer = null; }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuf = (this.stderrBuf + chunk.toString('utf8')).slice(-LSP_STDERR_TAIL_BYTES);
  }

  private onData(chunk: Buffer): void {
    const { messages, errors } = this.decoder.push(chunk);
    for (const e of errors) this.opts.onProtocolError?.(e);
    for (const m of messages) {
      try { this.dispatch(m); } catch (err: any) { this.opts.onProtocolError?.(`message handler failed: ${err?.message ?? err}`); }
    }
  }

  private dispatch(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as { id?: number | string | null; method?: string; params?: any; result?: unknown; error?: { code?: number; message?: string } };
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) this.answerServerRequest(msg.id, msg.method, msg.params);
      else this.onNotification(msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== 'number') return; // our ids are numbers; anything else is not ours
    const p = this.pending.get(msg.id);
    if (!p) return; // late answer to a timed-out request
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new LspError(String(msg.error.message ?? 'request failed').slice(0, 500), 'response', msg.error.code));
    else p.resolve(msg.result ?? null);
  }

  private answerServerRequest(id: number | string, method: string, params: any): void {
    let result: unknown = null;
    let error: { code: number; message: string } | null = null;
    switch (method) {
      case 'workspace/configuration': {
        const items: Array<{ section?: string }> = Array.isArray(params?.items) ? params.items : [];
        result = items.map((it) => this.opts.configuration?.(it?.section) ?? null);
        break;
      }
      case 'workspace/workspaceFolders':
        result = this.opts.workspaceFolders?.() ?? null;
        break;
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
      case 'workspace/codeLens/refresh':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/diagnostic/refresh':
        result = null;
        break;
      case 'workspace/applyEdit':
        // Edits reach the worktree only through lsp_rename's own checked, checkpointed path.
        result = { applied: false, failureReason: 'this client applies edits itself' };
        break;
      default:
        error = { code: -32601, message: `method not supported by this client: ${method}` };
    }
    this.write(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result });
  }

  private onNotification(method: string, params: any): void {
    if (method !== 'textDocument/publishDiagnostics') return; // logMessage / progress / telemetry: not needed
    const uri = typeof params?.uri === 'string' ? params.uri : '';
    if (!uri) return;
    const all: LspDiagnostic[] = Array.isArray(params.diagnostics) ? params.diagnostics.filter((d: any) => d && typeof d.message === 'string' && d.range) : [];
    const kept = all.slice(0, LSP_MAX_DIAGNOSTICS_PER_FILE).map((d) => ({
      range: d.range, severity: d.severity, code: d.code, source: d.source, message: String(d.message).slice(0, 2000),
    }));
    const pub: PublishedDiagnostics = {
      uri, diagnostics: kept, dropped: all.length - kept.length, seq: ++this.pubSeq,
      ...(typeof params.version === 'number' ? { version: params.version } : {}),
    };
    const key = documentKey(uri);
    this.diags.delete(key); // re-insert: Map order = recency, so the oldest file is first to go
    this.diags.set(key, pub);
    while (this.diags.size > LSP_MAX_DIAGNOSTIC_FILES) {
      const oldest = this.diags.keys().next().value;
      if (oldest === undefined) break;
      this.diags.delete(oldest);
    }
    const ready = this.waiters.filter((w) => w.uri === key && pub.seq > w.afterSeq && (w.minVersion === undefined || pub.version === undefined || pub.version >= w.minVersion));
    if (!ready.length) return;
    this.waiters = this.waiters.filter((w) => !ready.includes(w));
    for (const w of ready) { clearTimeout(w.timer); w.resolve(pub); }
  }

  private fail(reason: string): void {
    if (this.closedReason) return;
    this.clearStdinFailTimer();
    this.closedReason = reason;
    const tail = this.stderrTail(300);
    const err = new LspError(`${this.opts.name} language server ${reason}${tail ? ` — stderr: ${tail.replace(/\s+/g, ' ')}` : ''}`, 'exited');
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    for (const w of this.waiters) { clearTimeout(w.timer); w.resolve(null); }
    this.waiters = [];
  }
}
