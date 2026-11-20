/**
 * ENG-11 — `pods/exec` over the `v4.channel.k8s.io` websocket subprotocol,
 * implemented directly (the `ws` package is the only transport; no Kubernetes
 * client library).
 *
 * FRAMING (v4.channel.k8s.io): every binary websocket message starts with ONE
 * channel byte, then the payload.
 *   0  stdin   (client → server)
 *   1  stdout  (server → client)
 *   2  stderr  (server → client)
 *   3  error   (server → client): a JSON metav1.Status when the command ends —
 *              {"status":"Success"} or {"status":"Failure","reason":"NonZeroExitCode",
 *              "details":{"causes":[{"reason":"ExitCode","message":"<n>"}]}}; any
 *              other Failure is an exec/infrastructure error.
 *   4  resize  (unused — no TTY)
 * A message holding only the channel byte (servers send one per stream at
 * start) carries no data. v4 has no stdin half-close, so the remote program
 * must not wait for EOF: every exec runs remote-base HEADER_READER, which reads
 * an exact byte count (`head -c`), and the command itself gets /dev/null.
 *
 * WHY NOT `kubectl exec`: a pinned kubectl binary would have to ship in the
 * backend image and be kept in step with the cluster; the websocket protocol is
 * small, stable (v4 is supported by every maintained Kubernetes release) and
 * testable against a fake server (k8s-exec.eng11.test.ts).
 */

import WebSocket from 'ws';
import { EventEmitter } from 'events';
import type { K8sConnection } from './k8s-client';
import type { InteractiveProcess } from './types';

export const K8S_EXEC_PROTOCOL = 'v4.channel.k8s.io';
export const CH_STDIN = 0;
export const CH_STDOUT = 1;
export const CH_STDERR = 2;
export const CH_ERROR = 3;
const STDIN_CHUNK = 32 * 1024;

/** Encode one client→server stdin frame. Pure. */
export function encodeStdinFrame(data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([CH_STDIN]), data]);
}

/** Decode a server frame into (channel, payload). Pure. */
export function decodeFrame(msg: Buffer): { channel: number; payload: Buffer } | null {
  if (!msg || msg.length < 1) return null;
  return { channel: msg[0], payload: msg.subarray(1) };
}

/** The exit code a v4 Status object reports; `error` when it is an infrastructure failure. Pure. */
export function exitFromStatus(raw: string): { code: number } | { error: string } {
  let s: any;
  try { s = JSON.parse(raw); } catch { return { error: `unreadable exec status: ${raw.slice(0, 200)}` }; }
  if (s?.status === 'Success') return { code: 0 };
  if (s?.reason === 'NonZeroExitCode') {
    const cause = (s?.details?.causes || []).find((c: any) => c?.reason === 'ExitCode');
    const n = Number(cause?.message);
    if (Number.isInteger(n)) return { code: n };
  }
  return { error: String(s?.message || s?.reason || 'exec failed').slice(0, 300) };
}

/** The exec URL (websocket scheme) for a pod command. Pure. */
export function execUrl(server: string, namespace: string, pod: string, container: string, command: string[], stdin: boolean): string {
  const u = new URL(`/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/exec`, server);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.searchParams.append('container', container);
  u.searchParams.append('stdout', 'true');
  u.searchParams.append('stderr', 'true');
  if (stdin) u.searchParams.append('stdin', 'true');
  for (const c of command) u.searchParams.append('command', c);
  return u.toString();
}

function openSocket(conn: K8sConnection, url: string): WebSocket {
  const isTls = url.startsWith('wss:');
  return new WebSocket(url, [K8S_EXEC_PROTOCOL], {
    headers: conn.token ? { Authorization: `Bearer ${conn.token}` } : {},
    ...(isTls ? { ca: conn.ca || undefined, cert: conn.cert || undefined, key: conn.key || undefined, rejectUnauthorized: true } : {}),
    handshakeTimeout: 30_000,
    perMessageDeflate: false,
  });
}

export interface K8sExecResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  transportError?: string;
}

/** Run a command in a pod, send `stdin` bytes, collect the output and the exit code. Never throws. */
export function k8sExec(
  conn: K8sConnection, target: { namespace: string; pod: string; container: string },
  command: string[], stdin: Buffer | null,
  opts: { timeoutMs: number; onStdout?: (b: Buffer) => void; onStderr?: (b: Buffer) => void },
): Promise<K8sExecResult> {
  return new Promise((resolve) => {
    const out: Buffer[] = []; const errb: Buffer[] = [];
    let status: { code: number } | { error: string } | null = null;
    let settled = false; let timedOut = false; let transportError: string | undefined;
    let ws: WebSocket;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = status && 'code' in status ? status.code : null;
      const err = transportError ?? (status && 'error' in status ? status.error : (status ? undefined : 'the exec stream closed without an exit status'));
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(errb), timedOut, ...(err ? { transportError: err } : {}) });
    };
    const timer = setTimeout(() => { timedOut = true; transportError = 'timed out'; try { ws.terminate(); } catch { /* */ } finish(); }, opts.timeoutMs);
    try {
      ws = openSocket(conn, execUrl(conn.server, target.namespace, target.pod, target.container, command, !!stdin));
    } catch (err: any) {
      transportError = `exec could not start (${err?.message ?? err})`;
      finish();
      return;
    }
    ws.on('open', () => {
      if (ws.protocol && ws.protocol !== K8S_EXEC_PROTOCOL) {
        transportError = `the API server chose the unsupported subprotocol "${ws.protocol}"`;
        ws.terminate(); return;
      }
      if (stdin && stdin.length) {
        for (let i = 0; i < stdin.length; i += STDIN_CHUNK) ws.send(encodeStdinFrame(stdin.subarray(i, i + STDIN_CHUNK)));
      }
    });
    ws.on('message', (data: WebSocket.RawData) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      const f = decodeFrame(buf);
      if (!f || !f.payload.length) return;
      if (f.channel === CH_STDOUT) { out.push(f.payload); opts.onStdout?.(f.payload); }
      else if (f.channel === CH_STDERR) { errb.push(f.payload); opts.onStderr?.(f.payload); }
      else if (f.channel === CH_ERROR) status = exitFromStatus(f.payload.toString('utf8'));
    });
    ws.on('unexpected-response', (_req, res) => {
      transportError = `the API server refused the exec (HTTP ${res.statusCode})`;
      res.resume();
      finish();
    });
    ws.on('error', (err) => { if (!status) transportError = transportError ?? `exec stream error (${err.message})`; finish(); });
    ws.on('close', () => finish());
  });
}

/** A language-server process over an exec stream: stdin → channel 0, channels 1/2 → stdout/stderr. */
export function k8sInteractive(conn: K8sConnection, target: { namespace: string; pod: string; container: string }, command: string[]): InteractiveProcess {
  const ws = openSocket(conn, execUrl(conn.server, target.namespace, target.pod, target.container, command, true));
  const proc = new EventEmitter() as EventEmitter & InteractiveProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdinEvents = new EventEmitter();
  const queue: Buffer[] = [];
  let open = false; let exited = false;
  const exit = (code: number | null) => { if (exited) return; exited = true; proc.emit('exit', code, null); };
  (proc as any).stdout = stdout;
  (proc as any).stderr = stderr;
  (proc as any).stdin = {
    write(chunk: Buffer, cb?: (err?: Error | null) => void) {
      const frame = encodeStdinFrame(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (open) ws.send(frame, (err) => cb?.(err ?? null)); else { queue.push(frame); cb?.(null); }
      return true;
    },
    end() { /* v4 has no half-close — kill() ends the stream */ },
    on(event: 'error', cb: (err: Error) => void) { stdinEvents.on(event, cb); return this; },
  };
  (proc as any).kill = () => { try { ws.close(); } catch { /* */ } return true; };
  ws.on('open', () => { open = true; for (const f of queue.splice(0)) ws.send(f); });
  ws.on('message', (data: WebSocket.RawData) => {
    const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    const f = decodeFrame(buf);
    if (!f || !f.payload.length) return;
    if (f.channel === CH_STDOUT) stdout.emit('data', f.payload);
    else if (f.channel === CH_STDERR) stderr.emit('data', f.payload);
    else if (f.channel === CH_ERROR) { const s = exitFromStatus(f.payload.toString('utf8')); exit('code' in s ? s.code : 1); }
  });
  ws.on('error', (err) => { stdinEvents.emit('error', err); proc.emit('error', err); });
  ws.on('close', () => exit(null));
  return proc;
}
