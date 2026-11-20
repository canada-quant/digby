/**
 * The client side of the local-checkout protocol, end to end against a FAKE
 * server: run start → SSE stream carrying workspace_op / permission_request →
 * local execution in a temp checkout → replies POSTed back.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { DigbyApi, type ClientBinding } from '../src/api';
import { Renderer } from '../src/render';
import { Approver } from '../src/approvals';
import { runTurn } from '../src/session-runner';
import { LocalExecutor } from '../src/local/executor';
import { SseParser } from '../src/sse';

const CLIENT = 'client0123456789abcdef';
let root: string;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'digby-cli-proto-')));
  await fsp.writeFile(path.join(root, 'app.ts'), 'export const answer = 41;\n');
});
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); });

type Frame = { id?: string; type: string; data: unknown };

/** A scriptable fake of the code-cli API. `onRequest` may push more frames to the open stream. */
function fakeServer(opts: {
  streams: Array<(push: (f: Frame) => void, close: () => void, req: { lastEventId?: string; url: string }) => void>;
  onReply?: (opId: string, body: any, push: (f: Frame) => void, close: () => void) => void;
  onStop?: (push: (f: Frame) => void, close: () => void) => void;
}) {
  const calls: Array<{ method: string; path: string; body?: any; headers: Record<string, string> }> = [];
  let streamIdx = 0;
  let current: { push: (f: Frame) => void; close: () => void } | null = null;
  const enc = new TextEncoder();
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const p = u.pathname.replace('/api/crossmodel/platform/code', '');
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', path: p + u.search, body, headers });
    if (p.endsWith('/run')) return new Response(JSON.stringify({ started: true, runId: 'run-1' }), { status: 202 });
    if (p.endsWith('/stream')) {
      const script = opts.streams[streamIdx++];
      if (!script) return new Response(JSON.stringify({ error: 'no more streams' }), { status: 503 });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const push = (f: Frame) => {
            if (closed) return;
            controller.enqueue(enc.encode(`${f.id ? `id: ${f.id}\n` : ''}data: ${JSON.stringify({ type: f.type, data: f.data })}\n\n`));
          };
          const close = () => { if (!closed) { closed = true; controller.close(); } };
          current = { push, close };
          controller.enqueue(enc.encode(': hb\n\n'));
          script(push, close, { lastEventId: headers['last-event-id'], url });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const opMatch = /\/ops\/([^/]+)$/.exec(p);
    if (opMatch) {
      opts.onReply?.(decodeURIComponent(opMatch[1]), body, (f) => current?.push(f), () => current?.close());
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (p.endsWith('/stop')) opts.onStop?.((f) => current?.push(f), () => current?.close());
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  return { fetch, calls };
}

function renderer() {
  const out: string[] = [];
  const s = new Writable({ write(c, _e, cb) { out.push(String(c)); cb(); } });
  return { r: new Renderer({ out: s, err: s, env: { NO_COLOR: '1' } }), text: () => out.join('') };
}

const binding = (mode: 'ask' | 'auto' = 'ask'): ClientBinding => ({ v: 1, clientId: CLIENT, root: '~/proj', name: 'proj', platform: process.platform, permissionAck: mode, opTimeoutMs: 20_000 });
const opFrame = (id: string, opId: string, method: string, params: unknown, clientId = CLIENT): Frame =>
  ({ id, type: 'workspace_op', data: { protocol: 1, opId, clientId, method, params, timeoutMs: 10_000 } });

describe('SseParser', () => {
  it('handles ids, multi-line data, comments, CRLF and split chunks', () => {
    const p = new SseParser();
    expect(p.feed(': hb\r\n\r\nid: r:1\r\ndata: {"a":\r\n')).toEqual([]);
    expect(p.feed('data: 1}\r\n\r')).toEqual([]);
    expect(p.feed('\n')).toEqual([{ id: 'r:1', data: '{"a":\n1}' }]);
    expect(p.lastEventId).toBe('r:1');
  });
});

describe('runTurn — local checkout protocol round trip', () => {
  it('executes ops addressed to THIS client once, posts replies, answers approvals, ignores foreign ops', async () => {
    const srv = fakeServer({
      streams: [(push) => {
        push({ id: 'run-1:1', type: 'init', data: {} });
        push(opFrame('run-1:2', 'op-read', 'read', { path: 'app.ts' }));
        push(opFrame('run-1:3', 'op-foreign', 'write', { path: 'app.ts', content: 'HIJACK' }, 'someone-else-0000'));
        push({ id: 'run-1:4', type: 'permission_request', data: { approvalId: 'ap-1', tool: 'edit_file', args: { path: 'app.ts' } } });
      }],
      onReply: (opId, body, push, close) => {
        if (opId === 'op-read') {
          expect(body).toMatchObject({ clientId: CLIENT, ok: true, result: { content: 'export const answer = 41;\n' } });
          push(opFrame('run-1:5', 'op-write', 'write', { path: 'app.ts', content: 'export const answer = 42;\n', ifMatchSha256: body.result.sha256 }));
        } else if (opId === 'op-write') {
          push({ id: 'run-1:6', type: 'tool_result', data: { name: 'edit_file', result: 'Edited app.ts' } });
          push({ id: 'run-1:7', type: 'complete', data: { finalText: 'Bumped the answer.' } });
          close();
        }
      },
    });
    const executor = await LocalExecutor.create({ root, policy: { allow: [], deny: [] }, opTimeoutMs: 20_000 });
    const { r } = renderer();
    const answers = ['y'];
    const res = await runTurn({
      api: new DigbyApi('https://digby.test', 'dgt_t', srv.fetch), sessionId: 's1', message: 'bump it', render: r,
      approver: new Approver(r, { question: async () => answers.shift() ?? 'n' }),
      local: { executor, binding: binding() },
    });
    expect(res).toMatchObject({ ok: true, status: 'complete', opsExecuted: 2 });
    expect(await fsp.readFile(path.join(root, 'app.ts'), 'utf8')).toBe('export const answer = 42;\n');
    const run = srv.calls.find((c) => c.path.endsWith('/run'));
    expect(run?.body).toMatchObject({ message: 'bump it', client: { clientId: CLIENT, permissionAck: 'ask' } });
    const stream = srv.calls.find((c) => c.path.includes('/stream'));
    expect(stream?.path).toContain(`local=1`);
    expect(stream?.path).toContain(`clientId=${CLIENT}`);
    expect(srv.calls.filter((c) => c.path.includes('/ops/')).map((c) => c.path)).toEqual(['/sessions/s1/ops/op-read', '/sessions/s1/ops/op-write']);
    expect(srv.calls.find((c) => c.path === '/approvals/ap-1')?.body).toEqual({ decision: 'allow' });
    expect(srv.calls.every((c) => c.headers.authorization === 'Bearer dgt_t')).toBe(true);
  });

  it('never executes an op without --local (a server-workspace session)', async () => {
    const srv = fakeServer({
      streams: [(push, close) => {
        push(opFrame('run-1:1', 'op-x', 'write', { path: 'app.ts', content: 'NOPE' }));
        push({ id: 'run-1:2', type: 'complete', data: {} });
        close();
      }],
    });
    const { r } = renderer();
    const res = await runTurn({ api: new DigbyApi('https://digby.test', 'dgt_t', srv.fetch), sessionId: 's1', message: 'hi', render: r, approver: new Approver(r, null) });
    expect(res).toMatchObject({ ok: true, opsExecuted: 0 });
    expect(srv.calls.some((c) => c.path.includes('/ops/'))).toBe(false);
    expect(srv.calls.find((c) => c.path.includes('/stream'))?.path).not.toContain('local=1');
    expect(srv.calls.find((c) => c.path.endsWith('/run'))?.body.client).toBeUndefined();
    expect(await fsp.readFile(path.join(root, 'app.ts'), 'utf8')).toBe('export const answer = 41;\n');
  });

  it('resumes after a dropped stream with Last-Event-ID and never re-runs a replayed op', async () => {
    const srv = fakeServer({
      streams: [
        (push, close) => { push(opFrame('run-1:1', 'op-1', 'exec', { command: 'echo once >> log.txt' })); setTimeout(close, 300); },
        (push, close, req) => {
          expect(req.lastEventId).toBe('run-1:1');
          push(opFrame('run-1:1', 'op-1', 'exec', { command: 'echo once >> log.txt' })); // a replay
          push({ id: 'run-1:2', type: 'complete', data: {} });
          close();
        },
      ],
    });
    const executor = await LocalExecutor.create({ root, policy: { allow: [], deny: [] }, opTimeoutMs: 20_000 });
    const { r } = renderer();
    const res = await runTurn({
      api: new DigbyApi('https://digby.test', 'dgt_t', srv.fetch), sessionId: 's1', message: 'go', render: r,
      approver: new Approver(r, null), local: { executor, binding: binding('auto') }, reconnectDelayMs: 10,
    });
    expect(res).toMatchObject({ ok: true, opsExecuted: 1 });
    if (process.platform !== 'win32') expect(await fsp.readFile(path.join(root, 'log.txt'), 'utf8')).toBe('once\n');
  });

  it('denies a permission request when there is no terminal to ask', async () => {
    const srv = fakeServer({
      streams: [(push, close) => {
        push({ id: 'run-1:1', type: 'permission_request', data: { approvalId: 'ap-9', tool: 'run_command', args: { command: 'make' } } });
        setTimeout(() => { push({ id: 'run-1:2', type: 'complete', data: {} }); close(); }, 50);
      }],
    });
    const { r } = renderer();
    await runTurn({ api: new DigbyApi('https://digby.test', 'dgt_t', srv.fetch), sessionId: 's1', message: 'go', render: r, approver: new Approver(r, null) });
    expect(srv.calls.find((c) => c.path === '/approvals/ap-9')?.body).toEqual({ decision: 'deny' });
  });

  it.runIf(process.platform !== 'win32')('Ctrl-C stops the run on the server AND kills the local command', async () => {
    const srv = fakeServer({
      streams: [(push) => { push(opFrame('run-1:1', 'op-long', 'exec', { command: 'sleep 30' })); }],
      onStop: (push, close) => { push({ id: 'run-1:2', type: 'stopped', data: {} }); push({ id: 'run-1:3', type: 'complete', data: { interrupted: true } }); close(); },
    });
    const executor = await LocalExecutor.create({ root, policy: { allow: [], deny: [] }, opTimeoutMs: 60_000 });
    const { r } = renderer();
    const ac = new AbortController();
    const turn = runTurn({
      api: new DigbyApi('https://digby.test', 'dgt_t', srv.fetch), sessionId: 's1', message: 'go', render: r,
      approver: new Approver(r, null), local: { executor, binding: binding('auto') }, signal: ac.signal,
    });
    await new Promise((res) => setTimeout(res, 300));
    expect(executor.inFlight).toBe(1);
    ac.abort();
    await new Promise((res) => setTimeout(res, 300));
    expect(srv.calls.some((c) => c.path === '/sessions/s1/stop' && c.method === 'POST')).toBe(true);
    expect(executor.inFlight).toBe(0);
    // The server confirmed the stop: the turn ends as 'stopped'.
    expect(await turn).toMatchObject({ ok: false, status: 'stopped' });
  }, 20_000);

  it('gives up and kills everything local when the stream cannot be re-established', async () => {
    let started = 0;
    const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
      if (url.endsWith('/run')) return new Response(JSON.stringify({ started: true }), { status: 202 });
      if (url.includes('/stream')) { started++; throw new TypeError('fetch failed'); }
      void init;
      return new Response('{}', { status: 200 });
    };
    const executor = await LocalExecutor.create({ root, policy: { allow: [], deny: [] }, opTimeoutMs: 20_000 });
    let killed = 0;
    const orig = executor.killAll.bind(executor);
    executor.killAll = () => { killed++; orig(); };
    const { r } = renderer();
    const res = await runTurn({
      api: new DigbyApi('https://digby.test', 'dgt_t', fetch), sessionId: 's1', message: 'go', render: r,
      approver: new Approver(r, null), local: { executor, binding: binding('auto') }, maxReconnects: 2, reconnectDelayMs: 5,
    });
    expect(res).toMatchObject({ ok: false, status: 'disconnected' });
    expect(started).toBe(3);
    expect(killed).toBeGreaterThan(0);
  });

  it('surfaces a refused run start (e.g. a local session started without --local)', async () => {
    const fetch = async (url: string): Promise<Response> => {
      if (url.endsWith('/run')) return new Response(JSON.stringify({ code: 'LOCAL_SESSION', error: 'This session works on your local checkout' }), { status: 409 });
      return new Response('{}', { status: 200 });
    };
    const { r } = renderer();
    const res = await runTurn({ api: new DigbyApi('https://digby.test', 'dgt_t', fetch), sessionId: 's1', message: 'go', render: r, approver: new Approver(r, null) });
    expect(res).toMatchObject({ ok: false, status: 'error', message: 'This session works on your local checkout' });
  });
});
