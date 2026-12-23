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
import {
  acpCommand, acpToolKind, promptText, extractPromptBlocks, nullStream,
  buildEditDiffContent, isSensitiveAutoApprovePath, shouldAutoApproveEdit,
  clientSupportsFormElicitation, buildElicitationRequest, parseElicitationResponse,
} from '../src/commands/acp';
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

  it('guards sensitive auto-approve paths literally AND through symlinks (fail-closed)', async () => {
    const sshDir = path.join(root, '.ssh');
    await fsp.mkdir(sshDir, { recursive: true });
    await fsp.writeFile(path.join(sshDir, 'id_ed25519'), 'PRIVATE');
    await fsp.writeFile(path.join(root, '.env.production'), 'SECRET=1');
    // Symlink with innocuous name pointing to .ssh/id_ed25519
    await fsp.symlink(path.join(sshDir, 'id_ed25519'), path.join(root, 'notes.txt'));
    // Symlinked directory pointing to .ssh
    await fsp.symlink(sshDir, path.join(root, 'docs'));
    // Dangling symlink
    await fsp.symlink(path.join(root, 'nonexistent-target'), path.join(root, 'dangling.txt'));

    expect(isSensitiveAutoApprovePath('app.ts', root)).toBe(false);
    expect(isSensitiveAutoApprovePath('src/new-file.ts', root)).toBe(false);
    expect(isSensitiveAutoApprovePath('.env', root)).toBe(true);
    expect(isSensitiveAutoApprovePath('.env.production', root)).toBe(true);
    expect(isSensitiveAutoApprovePath('.git/config', root)).toBe(true);
    expect(isSensitiveAutoApprovePath('.ssh/id_rsa', root)).toBe(true);
    expect(isSensitiveAutoApprovePath('notes.txt', root)).toBe(true); // symlink → .ssh/id_ed25519
    expect(isSensitiveAutoApprovePath('docs/authorized_keys', root)).toBe(true); // symlinked parent dir
    expect(isSensitiveAutoApprovePath('dangling.txt', root)).toBe(true); // dangling symlink fails closed

    expect(shouldAutoApproveEdit({ tool: 'edit_file', args: { path: 'app.ts' } }, 'auto', root)).toBe(true);
    expect(shouldAutoApproveEdit({ tool: 'write_file', args: { path: 'notes.txt', content: 'x' } }, 'auto', root)).toBe(false);
    expect(shouldAutoApproveEdit({ tool: 'edit_file', args: { path: '.env' } }, 'accept_edits', root)).toBe(false);
    expect(shouldAutoApproveEdit({ tool: 'edit_file', args: { path: 'app.ts' } }, 'ask', root)).toBe(false);
  });

  it('builds pre-edit inline diff payloads for write_file and edit_file', () => {
    const editDiff = buildEditDiffContent('edit_file', { path: 'app.ts', old_string: '41', new_string: '42' }, root);
    expect(editDiff).toEqual({
      type: 'diff',
      path: path.join(root, 'app.ts'),
      oldText: 'export const answer = 41;\n',
      newText: 'export const answer = 42;\n',
    });

    const writeNew = buildEditDiffContent('write_file', { path: 'fresh.ts', content: 'export const ok = true;\n' }, root);
    expect(writeNew).toEqual({
      type: 'diff',
      path: path.join(root, 'fresh.ts'),
      oldText: null,
      newText: 'export const ok = true;\n',
    });

    expect(buildEditDiffContent('run_command', { command: 'ls' }, root)).toBeNull();
  });

  it('detects form elicitation capability and builds/parses JSON Schema elicitation', () => {
    expect(clientSupportsFormElicitation({ clientCapabilities: { elicitation: { form: {} } } })).toBe(true);
    expect(clientSupportsFormElicitation({ capabilities: { elicitation: { form: {} } } })).toBe(true);
    expect(clientSupportsFormElicitation({ clientCapabilities: {} })).toBe(false);
    const req = buildElicitationRequest('s1', { questionId: 'q1', question: 'Pick env', options: ['staging', 'prod'] });
    expect(req).toMatchObject({
      sessionId: 's1',
      mode: 'form',
      message: 'Pick env',
      requestedSchema: { type: 'object', properties: { answer: { type: 'string', enum: ['staging', 'prod'] } }, required: ['answer'] },
    });
    expect(parseElicitationResponse({ action: 'accept', content: { answer: 'staging' } })).toBe('staging');
    expect(parseElicitationResponse({ action: 'decline' })).toBe('');
    expect(parseElicitationResponse({ action: 'unknown' })).toBeNull();
  });

  it('extracts image content blocks alongside text', () => {
    const res = extractPromptBlocks([
      { type: 'text', text: 'check screenshot' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ]);
    expect(res.text).toBe('check screenshot');
    expect(res.images).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
  });
});

describe('digby acp — Wave 3D full-spec lifecycle, diffs, elicitation, images & prompt queueing', () => {
  it('supports session/list (cursor pagination + cwd filter), session/resume, session/fork, session/set_model, and session/close', async () => {
    let createdCount = 0;
    const otherDir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'digby-acp-other-')));
    try {
      const srv = fakeServer(() => undefined, () => undefined);
      const customFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
        const u = new URL(url);
        const p = u.pathname.replace('/api/digby/platform/code', '');
        if (p === '/sessions' && init.method === 'POST') {
          createdCount++;
          const body = JSON.parse(String(init.body));
          return new Response(JSON.stringify({
            id: `sess-w3d-${createdCount}`,
            title: body.title,
            status: 'ready',
            permissionMode: body.permissionMode,
            model: body.model || 'glm-5.3',
            updatedAt: new Date(Date.now() + createdCount * 1000).toISOString(),
          }), { status: 201 });
        }
        if (p.startsWith('/sessions') && (!init.method || init.method === 'GET') && !/^\/sessions\/[^/?]+$/.test(p)) {
          return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
        }
        return srv.fetch(url, init);
      };
      const api = new DigbyApi('https://digby.test', 'dgt_t', customFetch);
      const ed = editor();
      const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
        connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
      });

      ed.send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } });
      const initRes = await ed.waitFor((m) => m.id === 1);
      expect(initRes.result.agentCapabilities.promptCapabilities).toEqual({ image: false, audio: false, embeddedContext: true });
      expect(initRes.result.agentCapabilities.sessionCapabilities).toMatchObject({ list: {}, resume: {}, fork: {}, close: {} });

      ed.send({ id: 2, method: 'session/new', params: { cwd: root } });
      const s1 = await ed.waitFor((m) => m.id === 2);
      expect(s1.result.sessionId).toBe('sess-w3d-1');
      const cmds = await ed.waitFor((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'available_commands_update');
      expect(cmds.params.update.availableCommands.map((c: any) => c.name)).toEqual(
        expect.arrayContaining(['help', 'model', 'mode', 'diff', 'rewind', 'status', 'steer', 'queue']),
      );

      ed.send({ id: 3, method: 'session/new', params: { cwd: otherDir } });
      await ed.waitFor((m) => m.id === 3);

      // Fork session 1
      ed.send({ id: 4, method: 'session/fork', params: { sessionId: 'sess-w3d-1' } });
      const forked = await ed.waitFor((m) => m.id === 4);
      expect(forked.result).toMatchObject({ sessionId: 'sess-w3d-3', parentSessionId: 'sess-w3d-1' });

      // session/list with cwd filter & cursor pagination (limit 1)
      ed.send({ id: 5, method: 'session/list', params: { cwd: root, limit: 1 } });
      const page1 = await ed.waitFor((m) => m.id === 5);
      expect(page1.result.sessions).toHaveLength(1);
      expect(page1.result.nextCursor).toBe('1');

      ed.send({ id: 6, method: 'session/list', params: { cwd: root, limit: 1, cursor: page1.result.nextCursor } });
      const page2 = await ed.waitFor((m) => m.id === 6);
      expect(page2.result.sessions).toHaveLength(1);
      expect(page2.result.nextCursor).toBeUndefined();

      // session/set_model
      ed.send({ id: 7, method: 'session/set_model', params: { sessionId: 'sess-w3d-1', modelId: 'kimi-k3' } });
      const setModel = await ed.waitFor((m) => m.id === 7);
      expect(setModel.result).toEqual({ modelId: 'kimi-k3' });
      const modelUpd = await ed.waitFor((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'current_model_update');
      expect(modelUpd.params.update.currentModelId).toBe('kimi-k3');

      // session/resume
      ed.send({ id: 8, method: 'session/resume', params: { sessionId: 'sess-resumed-9', cwd: root } });
      const resumed = await ed.waitFor((m) => m.id === 8);
      expect(resumed.result.sessionId).toBe('sess-resumed-9');

      // session/close
      ed.send({ id: 9, method: 'session/close', params: { sessionId: 'sess-w3d-3' } });
      const closedRes = await ed.waitFor((m) => m.id === 9);
      expect(closedRes.result).toEqual({ closed: true });

      ed.stdin.end();
      await done;
    } finally {
      await fsp.rm(otherDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('sends pre-edit inline diff on permission_request, uses elicitation/create when supported, emits usage_update, accepts images, and queues concurrent prompts', async () => {
    let runCount = 0;
    const activeStreams: Array<{ push: (f: Frame) => void; close: () => void }> = [];
    const receivedMessages: string[] = [];
    const answeredQuestions: any[] = [];
    const enc = new TextEncoder();

    const customFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
      const u = new URL(url);
      const p = u.pathname.replace('/api/digby/platform/code', '');
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (p === '/sessions' && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'sess-q-1', title: 'q', status: 'ready', permissionMode: 'ask', model: 'glm-5.3' }), { status: 201 });
      }
      if (p.endsWith('/run')) {
        runCount++;
        receivedMessages.push(body.message);
        return new Response(JSON.stringify({ started: true, runId: `run-${runCount}` }), { status: 202 });
      }
      if (p.endsWith('/stream')) {
        const idx = runCount;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const push = (f: Frame) => { if (!closed) controller.enqueue(enc.encode(`${f.id ? `id: ${f.id}\n` : ''}data: ${JSON.stringify({ type: f.type, data: f.data })}\n\n`)); };
            const close = () => { if (!closed) { closed = true; controller.close(); } };
            activeStreams.push({ push, close });
            if (idx === 1) {
              push({ id: '1:1', type: 'permission_request', data: { approvalId: 'ap-diff', tool: 'edit_file', args: { path: 'app.ts', old_string: '41', new_string: '42' } } });
            } else {
              push({ id: `${idx}:1`, type: 'context', data: { usedTokens: 1200, contextSize: 128000 } });
              push({ id: `${idx}:2`, type: 'complete', data: { finalText: `Reply #${idx}` } });
              close();
            }
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (p.startsWith('/approvals/')) {
        setTimeout(() => {
          activeStreams[0].push({ id: '1:2', type: 'ask_user', data: { questionId: 'q-elic', question: 'Confirm branch?', options: ['main', 'dev'] } });
        }, 5);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (p.startsWith('/questions/')) {
        answeredQuestions.push(body);
        setTimeout(() => {
          activeStreams[0].push({ id: '1:3', type: 'complete', data: { finalText: 'Turn 1 done', usage: { inputTokens: 400, outputTokens: 100, contextSize: 128000 } } });
          activeStreams[0].close();
        }, 5);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const api = new DigbyApi('https://digby.test', 'dgt_t', customFetch);
    const ed = editor();
    const done = acpCommand({ yes: false, allow: [], deny: [], noDefaultDeny: false, verbose: false }, io(ed), {
      connect: async () => ({ api, config: {}, file: '', url: 'https://digby.test', token: 'dgt_t' }),
    });

    ed.send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } } });
    await ed.waitFor((m) => m.id === 1);
    ed.send({ id: 2, method: 'session/new', params: { cwd: root } });
    await ed.waitFor((m) => m.id === 2);

    // Send prompt #1 with image block
    ed.send({
      id: 10,
      method: 'session/prompt',
      params: {
        sessionId: 'sess-q-1',
        prompt: [
          { type: 'text', text: 'turn one' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        ],
      },
    });

    const perm = await ed.waitFor((m) => m.method === 'session/request_permission');
    expect(perm.params.toolCall.content).toEqual([
      { type: 'diff', path: path.join(root, 'app.ts'), oldText: 'export const answer = 41;\n', newText: 'export const answer = 42;\n' },
    ]);

    // While turn 1 is blocked on permission, send prompt #2 (queued) AND prompt #3 (/steer → prioritized ahead of #2!)
    ed.send({ id: 11, method: 'session/prompt', params: { sessionId: 'sess-q-1', prompt: [{ type: 'text', text: 'turn two normal' }] } });
    ed.send({ id: 12, method: 'session/prompt', params: { sessionId: 'sess-q-1', prompt: [{ type: 'text', text: '/steer urgent fix' }] } });

    // Approve permission → triggers elicitation/create
    ed.send({ id: perm.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    const elic = await ed.waitFor((m) => m.method === 'elicitation/create');
    expect(elic.params).toMatchObject({ sessionId: 'sess-q-1', mode: 'form', message: 'Confirm branch?' });
    ed.send({ id: elic.id, result: { action: 'accept', content: { answer: 'dev' } } });

    const r10 = await ed.waitFor((m) => m.id === 10);
    const r12 = await ed.waitFor((m) => m.id === 12);
    const r11 = await ed.waitFor((m) => m.id === 11);
    expect(r10.result).toEqual({ stopReason: 'end_turn' });
    expect(r12.result).toEqual({ stopReason: 'end_turn' });
    expect(r11.result).toEqual({ stopReason: 'end_turn' });
    expect(answeredQuestions).toEqual([{ answer: 'dev' }]);
    // Verify image was carried in turn 1, and /steer ran BEFORE queued normal turn 2!
    expect(receivedMessages[0]).toContain('[image 1: image/png');
    expect(receivedMessages[1]).toBe('[Steering note] urgent fix');
    expect(receivedMessages[2]).toBe('turn two normal');

    const usageUpdates = ed.out.filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'usage_update');
    expect(usageUpdates.length).toBeGreaterThanOrEqual(2);
    expect(usageUpdates[0].params.update).toMatchObject({ used: 500, size: 128000 });

    ed.stdin.end();
    await done;
  }, 15_000);
});
