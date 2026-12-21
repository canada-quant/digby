/**
 * `digby acp` — the Agent Client Protocol adapter (public 3e95242 #80, ported
 * 2026-11-20) end to end against a FAKE code-cli server and a fake editor on
 * stdio: initialize → session/new (the editor's cwd becomes a local-checkout
 * session) → session/prompt streams run events as session/update and asks the
 * EDITOR for permission (session/request_permission), workspace ops run in the
 * temp checkout, and the token only ever rides the Authorization header.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { DigbyApi } from '../src/api';
import { acpCommand, acpToolKind, promptText, nullStream } from '../src/commands/acp';
import { parseCommandLine, UsageError } from '../src/args';
import { AuthError, type Io } from '../src/commands/common';

let root: string;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'digby-acp-')));
  await fsp.writeFile(path.join(root, 'app.ts'), 'export const answer = 41;\n');
});
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); });

type Frame = { id?: string; type: string; data: unknown };

function fakeServer(script: (push: (f: Frame) => void, close: () => void) => void, onReply: (opId: string, body: any, push: (f: Frame) => void, close: () => void) => void) {
  const calls: Array<{ method: string; url: string; path: string; body?: any; headers: Record<string, string> }> = [];
  let current: { push: (f: Frame) => void; close: () => void } | null = null;
  const enc = new TextEncoder();
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/api\/(?:digby|crossmodel)\/platform\/code/, '');
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', url, path: p + u.search, body, headers });
    if (p === '/sessions' && init.method === 'POST') return new Response(JSON.stringify({ id: 'sess-acp-1', title: 'x', status: 'ready', permissionMode: body.permissionMode }), { status: 201 });
    const getSess = /^\/sessions\/([^/]+)$/.exec(p);
    if (getSess && (!init.method || init.method === 'GET')) {
      const id = decodeURIComponent(getSess[1]);
      return new Response(JSON.stringify({ id, title: 'loaded', status: 'ready', permissionMode: id.includes('auto') ? 'auto' : 'ask' }), { status: 200 });
    }
    if (p.endsWith('/run')) return new Response(JSON.stringify({ started: true, runId: 'run-1' }), { status: 202 });
    if (p.endsWith('/stream')) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const push = (f: Frame) => { if (!closed) controller.enqueue(enc.encode(`${f.id ? `id: ${f.id}\n` : ''}data: ${JSON.stringify({ type: f.type, data: f.data })}\n\n`)); };
          const close = () => { if (!closed) { closed = true; controller.close(); } };
          current = { push, close };
          script(push, close);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const op = /\/ops\/([^/]+)$/.exec(p);
    if (op) {
      onReply(decodeURIComponent(op[1]), body, (f) => current?.push(f), () => current?.close());
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (p.endsWith('/stop')) {
      current?.push({ id: 'run-1:90', type: 'stopped', data: {} });
      current?.push({ id: 'run-1:91', type: 'complete', data: { interrupted: true } });
      current?.close();
    }
    if (p.startsWith('/approvals/')) {
      setTimeout(() => {
        current?.push({ id: 'run-1:9', type: 'text', data: { delta: 'Done — bumped it.' } });
        current?.push({ id: 'run-1:10', type: 'complete', data: { finalText: 'Done — bumped it.' } });
        current?.close();
      }, 5);
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  return { fetch, calls };
}

/** A fake editor: writes requests to the adapter's stdin, collects its stdout lines. */
function editor() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out: any[] = [];
  const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
  let buf = '';
  stdout.on('data', (c) => {
    buf += String(c);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      out.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    }
  });
  const send = (m: any) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const waitFor = (pred: (m: any) => boolean) => new Promise<any>((resolve) => {
    const hit = out.find(pred);
    if (hit) resolve(hit); else waiters.push({ pred, resolve });
  });
  return { stdin, stdout, out, send, waitFor };
}

const io = (ed: ReturnType<typeof editor>): Io => ({ stdin: ed.stdin as any, stdout: ed.stdout as any, stderr: nullStream() as any, env: { NO_COLOR: '1' }, cwd: root });

describe('digby acp — protocol round trip', () => {
  it('initialize → session/new on the editor cwd → prompt events → cancel; the token only rides the header', async () => {
    const srv = fakeServer(
      (push) => {
        push({ id: 'run-1:1', type: 'tool_call', data: { name: 'read_file', args: { path: 'app.ts' } } });
        // An op addressed to ANOTHER client is never executed by the adapter.
        push({ id: 'run-1:2', type: 'workspace_op', data: { protocol: 1, opId: 'op-foreign', clientId: 'someone-else-0000', method: 'write', params: { path: 'app.ts', content: 'HIJACK' }, timeoutMs: 10_000 } });
        push({ id: 'run-1:3', type: 'tool_result', data: { name: 'read_file', result: 'export const answer = 41;' } });
      },
      () => undefined,
    );
    const api = new DigbyApi('https://digby.test', 'dgt_secret', srv.fetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_secret' }),
    });

    ed.send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    const init = await ed.waitFor((m) => m.id === 1);
    expect(init.result).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'digby' }, authMethods: [] });

    ed.send({ id: 2, method: 'session/new', params: { cwd: root, mcpServers: [] } });
    const created = await ed.waitFor((m) => m.id === 2);
    expect(created.result).toMatchObject({
      sessionId: 'sess-acp-1',
      modes: { currentModeId: 'ask', availableModes: expect.arrayContaining([expect.objectContaining({ id: 'ask' }), expect.objectContaining({ id: 'plan' })]) },
    });
    const availCmds = await ed.waitFor((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'available_commands_update');
    expect(availCmds.params.update.availableCommands.map((c: any) => c.name)).toEqual(expect.arrayContaining(['diff', 'status']));
    const create = srv.calls.find((c) => c.path === '/sessions' && c.method === 'POST');
    expect(create?.body).toMatchObject({ permissionMode: 'ask', local: { name: path.basename(root), platform: process.platform } });

    ed.send({ id: 3, method: 'session/prompt', params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'bump the answer' }, { type: 'resource', resource: { uri: 'file:///x/app.ts', text: 'export const answer = 41;' } }] } });
    const toolCall = await ed.waitFor((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call');
    expect(toolCall.params).toMatchObject({ sessionId: 'sess-acp-1', update: { kind: 'read', status: 'pending', title: expect.stringContaining('read_file') } });
    const update = await ed.waitFor((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call_update');
    expect(update.params.update).toMatchObject({ toolCallId: toolCall.params.update.toolCallId, status: 'completed' });
    const run = srv.calls.find((c) => c.path.endsWith('/run'));
    expect(run?.body.message).toContain('bump the answer');
    expect(run?.body.message).toContain('[context: file:///x/app.ts]');
    expect(run?.body.client).toMatchObject({ permissionAck: 'ask' });
    expect(srv.calls.some((c) => c.path.includes('/ops/'))).toBe(false);
    expect(await fsp.readFile(path.join(root, 'app.ts'), 'utf8')).toBe('export const answer = 41;\n');

    ed.send({ id: 'x', method: 'unknown/method' });
    expect((await ed.waitFor((m) => m.id === 'x')).error.code).toBe(-32601);

    // Cancel: the run is stopped on the server, and the prompt ends `cancelled`.
    ed.send({ method: 'session/cancel', params: { sessionId: 'sess-acp-1' } });
    const cancelled = await ed.waitFor((m) => m.id === 3);
    expect(cancelled.result).toEqual({ stopReason: 'cancelled' });
    expect(srv.calls.some((c) => c.path === '/sessions/sess-acp-1/stop' && c.method === 'POST')).toBe(true);

    ed.stdin.end();
    expect(await done).toBe(0);
    expect(srv.calls.every((c) => c.headers.authorization === 'Bearer dgt_secret')).toBe(true);
    expect(srv.calls.some((c) => /token=/i.test(c.url) || c.url.includes('dgt_secret'))).toBe(false);
    // On exit the adapter drops its presence (DELETE …/client) — nothing keeps running locally.
    expect(srv.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/sessions/sess-acp-1/client'))).toBe(true);
  }, 20_000);

  it('asks the EDITOR for each permission and runs the approved edit in the checkout', async () => {
    let clientId = '';
    const srv = fakeServer(
      (push) => {
        push({ id: 'run-1:1', type: 'workspace_op', data: { protocol: 1, opId: 'op-read', clientId, method: 'read', params: { path: 'app.ts' }, timeoutMs: 10_000 } });
      },
      (opId, body, push) => {
        if (opId === 'op-read') {
          push({ id: 'run-1:2', type: 'permission_request', data: { approvalId: 'ap-1', tool: 'edit_file', args: { path: 'app.ts' } } });
          push({ id: 'run-1:3', type: 'workspace_op', data: { protocol: 1, opId: 'op-write', clientId, method: 'write', params: { path: 'app.ts', content: 'export const answer = 42;\n', ifMatchSha256: body.result.sha256 }, timeoutMs: 10_000 } });
        }
      },
    );
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/run')) clientId = JSON.parse(String(init.body)).client.clientId;
      return srv.fetch(url, init);
    };
    const api = new DigbyApi('https://digby.test', 'dgt_t', fetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });
    ed.send({ id: 1, method: 'session/new', params: { cwd: root } });
    await ed.waitFor((m) => m.id === 1);
    ed.send({ id: 2, method: 'session/prompt', params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'bump it' }] } });
    const perm = await ed.waitFor((m) => m.method === 'session/request_permission');
    expect(perm.params).toMatchObject({ sessionId: 'sess-acp-1', toolCall: { kind: 'edit', title: expect.stringContaining('edit_file') } });
    expect(perm.params.options.map((o: any) => o.kind)).toEqual(['allow_once', 'allow_always', 'reject_once']);
    ed.send({ id: perm.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    const reply = await ed.waitFor((m) => m.id === 2);
    expect(reply.result).toEqual({ stopReason: 'end_turn' });
    expect(srv.calls.find((c) => c.path === '/approvals/ap-1')?.body).toEqual({ decision: 'allow' });
    expect(await fsp.readFile(path.join(root, 'app.ts'), 'utf8')).toBe('export const answer = 42;\n');
    const chunks = ed.out.filter((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk');
    expect(chunks.map((m) => m.params.update.content.text).join('')).toContain('Done — bumped it.');
    ed.stdin.end();
    await done;
  }, 20_000);

  it('a cancelled / dismissed permission is a DENY, never an implicit approval', async () => {
    const srv = fakeServer((push) => {
      push({ id: 'run-1:1', type: 'permission_request', data: { approvalId: 'ap-2', tool: 'run_command', args: { command: 'rm -rf build' } } });
    }, () => undefined);
    const api = new DigbyApi('https://digby.test', 'dgt_t', srv.fetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });
    ed.send({ id: 1, method: 'session/new', params: { cwd: root } });
    await ed.waitFor((m) => m.id === 1);
    ed.send({ id: 2, method: 'session/prompt', params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'clean' }] } });
    const perm = await ed.waitFor((m) => m.method === 'session/request_permission');
    expect(perm.params.toolCall.kind).toBe('execute');
    ed.send({ id: perm.id, result: { outcome: { outcome: 'cancelled' } } });
    await ed.waitFor((m) => m.id === 2);
    expect(srv.calls.find((c) => c.path === '/approvals/ap-2')?.body).toEqual({ decision: 'deny' });
    ed.stdin.end();
    await done;
  }, 20_000);

  it('refuses --mode auto without --yes, and a relative or missing cwd (-32602), and maps AuthError to -32001', async () => {
    const ed = editor();
    await expect(acpCommand({ mode: 'auto', yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed))).rejects.toBeInstanceOf(UsageError);
    const srv = fakeServer(() => undefined, () => undefined);
    const api = new DigbyApi('https://digby.test', 'dgt_t', srv.fetch);
    const ed2 = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed2), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });
    ed2.send({ id: 1, method: 'session/new', params: { cwd: 'relative/dir' } });
    const r = await ed2.waitFor((m) => m.id === 1);
    expect(r.error.code).toBe(-32602);
    ed2.send({ id: 2, method: 'session/new', params: { cwd: path.join(root, 'does-not-exist') } });
    const r2 = await ed2.waitFor((m) => m.id === 2);
    expect(r2.error.code).toBe(-32602);
    expect(srv.calls.some((c) => c.path === '/sessions')).toBe(false);
    ed2.stdin.end();
    await done;

    const ed3 = editor();
    const done3 = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed3), {
      connect: async () => { throw new AuthError('not logged in'); },
    });
    ed3.send({ id: 1, method: 'session/new', params: { cwd: root } });
    const r3 = await ed3.waitFor((m) => m.id === 1);
    expect(r3.error.code).toBe(-32001);
    ed3.stdin.end();
    await done3;
  });

  it('session/cancel while a permission request is pending cancels immediately without sending a stale approval', async () => {
    const srv = fakeServer((push) => {
      push({ id: 'run-1:1', type: 'permission_request', data: { approvalId: 'ap-hang', tool: 'run_command', args: { command: 'npm test' } } });
    }, () => undefined);
    const api = new DigbyApi('https://digby.test', 'dgt_t', srv.fetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });
    ed.send({ id: 1, method: 'session/new', params: { cwd: root } });
    await ed.waitFor((m) => m.id === 1);
    ed.send({ id: 2, method: 'session/prompt', params: { sessionId: 'sess-acp-1', prompt: [{ type: 'text', text: 'run tests' }] } });
    const perm = await ed.waitFor((m) => m.method === 'session/request_permission');
    const t0 = Date.now();
    // Editor cancels without answering session/request_permission
    ed.send({ method: 'session/cancel', params: { sessionId: 'sess-acp-1' } });
    const cancelled = await ed.waitFor((m) => m.id === 2);
    expect(cancelled.result).toEqual({ stopReason: 'cancelled' });
    // Must not stall for the 5-second inFlight grace period
    expect(Date.now() - t0).toBeLessThan(2_000);
    // Even if a late editor response arrives after cancel, no approval POST is sent
    ed.send({ id: perm.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    await new Promise((r) => setTimeout(r, 30));
    expect(srv.calls.some((c) => c.path.startsWith('/approvals/'))).toBe(false);
    ed.stdin.end();
    await done;
  }, 10_000);

  it('supports session/load and session/set_mode while guarding auto mode behind --yes', async () => {
    const srv = fakeServer(() => undefined, () => undefined);
    const api = new DigbyApi('https://digby.test', 'dgt_t', srv.fetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });

    ed.send({ id: 1, method: 'session/load', params: { sessionId: 'sess-existing-1', cwd: root } });
    const loaded = await ed.waitFor((m) => m.id === 1);
    expect(loaded.result).toMatchObject({ sessionId: 'sess-existing-1', modes: { currentModeId: 'ask' } });

    ed.send({ id: 2, method: 'session/load', params: { sessionId: 'sess-auto-9', cwd: root } });
    const deniedAutoLoad = await ed.waitFor((m) => m.id === 2);
    expect(deniedAutoLoad.error.code).toBe(-32602);

    ed.send({ id: 3, method: 'session/set_mode', params: { sessionId: 'sess-existing-1', modeId: 'plan' } });
    const switched = await ed.waitFor((m) => m.id === 3);
    expect(switched.result).toEqual({});
    const modeUpdate = await ed.waitFor((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'current_mode_update');
    expect(modeUpdate.params.update.currentModeId).toBe('plan');

    ed.send({ id: 4, method: 'session/set_mode', params: { sessionId: 'sess-existing-1', modeId: 'auto' } });
    const deniedAutoSwitch = await ed.waitFor((m) => m.id === 4);
    expect(deniedAutoSwitch.error.code).toBe(-32602);

    ed.stdin.end();
    await done;
  }, 10_000);
});

describe('digby acp — helpers and argv', () => {
  it('maps Digby tools onto ACP tool kinds', () => {
    expect(acpToolKind('read_file')).toBe('read');
    expect(acpToolKind('edit_file')).toBe('edit');
    expect(acpToolKind('apply_patch')).toBe('edit');
    expect(acpToolKind('grep')).toBe('search');
    expect(acpToolKind('run_command')).toBe('execute');
    expect(acpToolKind('search_memory')).toBe('search');
    expect(acpToolKind('something_else')).toBe('other');
  });
  it('builds the prompt from text, embedded resources and resource links', () => {
    expect(promptText([{ type: 'text', text: 'fix it' }, { type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' }, { type: 'image', data: 'x' }]))
      .toBe('fix it\n\n[file: file:///a.ts (a.ts)]');
    expect(promptText(null)).toBe('');
  });
  it('parses `digby acp` flags', () => {
    expect(parseCommandLine(['acp'])).toMatchObject({ kind: 'acp', yes: false, allow: [], deny: [] });
    expect(parseCommandLine(['acp', '--mode', 'auto', '--yes', '--deny', 'git push*'])).toMatchObject({ kind: 'acp', mode: 'auto', yes: true, deny: ['git push*'] });
    expect(() => parseCommandLine(['acp', 'extra'])).toThrow(UsageError);
    expect(() => parseCommandLine(['acp', '--mode', 'yolo'])).toThrow(UsageError);
  });
});
