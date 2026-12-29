/**
 * ENG-12 — the client-workspace ADAPTER (client-workspace.ts) against an
 * in-memory Redis stand-in: ops reach ONLY the opted-in, connected client the
 * run was started by; a lost client latches DISCONNECTED and stops the run; ops
 * are bounded; the web-side reply delivery checks session + client; and the
 * run-start gate never lets a client-workspace session fall back to a server
 * workspace (or a server session take a client binding).
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  ClientWorkspace, ClientOpError, clientWorkspaceGate, deliverClientOpReply, parseClientWorkspaceBinding,
  registerClientPresence, readClientPresence, releaseClientPresence, CLIENT_UNAVAILABLE_TOOLS,
  type ClientWorkspaceBinding, type ClientWorkspaceStore, type ClientOpRequest, type ClientWorkspaceFlag,
} from './client-workspace';

/** A tiny in-memory stand-in for the node-redis calls the adapter makes. */
function memoryStore(): ClientWorkspaceStore & { keys: () => string[] } {
  const kv = new Map<string, { v: string; exp: number | null }>();
  const lists = new Map<string, string[]>();
  const alive = (k: string) => {
    const e = kv.get(k);
    if (e && e.exp !== null && e.exp <= Date.now()) { kv.delete(k); return undefined; }
    return e;
  };
  return {
    async set(k, v, o) { kv.set(k, { v, exp: o?.EX ? Date.now() + o.EX * 1000 : null }); return 'OK'; },
    async get(k) { return alive(k)?.v ?? null; },
    async del(k) { kv.delete(k); lists.delete(k); return 1; },
    async rPush(k, v) { const l = lists.get(k) ?? []; l.push(v); lists.set(k, l); return l.length; },
    async lPop(k) { const l = lists.get(k); return l?.length ? l.shift()! : null; },
    async expire(k, s) { const e = kv.get(k); if (e) e.exp = Date.now() + s * 1000; return 1; },
    keys: () => [...kv.keys()].filter((k) => alive(k)),
  };
}

const CLIENT = 'cli0123456789abcdef';
const SESSION = 'sess-eng12-0001';
const binding = (over: Partial<ClientWorkspaceBinding> = {}): ClientWorkspaceBinding => ({
  v: 1, clientId: CLIENT, root: '~/src/app', name: 'app', platform: 'linux', permissionAck: 'ask', opTimeoutMs: 1_000, ...over,
});

function harness(over: Partial<ConstructorParameters<typeof ClientWorkspace>[0]> = {}) {
  const store = memoryStore();
  const emitted: Array<{ type: string; data: any }> = [];
  const onDisconnect = jest.fn();
  const ws = new ClientWorkspace({
    binding: binding(), sessionId: SESSION, worktree: '/srv/scratch/sess', store,
    emit: (type, data) => emitted.push({ type, data }), onDisconnect, pollMs: 5, presenceCheckMs: 30,
    ...over,
  });
  const ops = () => emitted.filter((e) => e.type === 'workspace_op').map((e) => e.data as ClientOpRequest);
  /** Play the CLI: answer every op addressed to CLIENT via the web-side delivery. */
  const autoReply = (answer: (op: ClientOpRequest) => { ok: boolean; result?: any; error?: string; code?: string }) => {
    const seen = new Set<string>();
    const t = setInterval(() => {
      for (const op of ops()) {
        if (seen.has(op.opId)) continue;
        seen.add(op.opId);
        void deliverClientOpReply(SESSION, op.clientId, op.opId, answer(op), store);
      }
    }, 2);
    return () => clearInterval(t);
  };
  return { ws, store, emitted, ops, onDisconnect, autoReply };
}

describe('routing: ops go only to the opted-in, connected client', () => {
  it('sends nothing when no client is present — and stops the run', async () => {
    const h = harness();
    await expect(h.ws.readFile('a.ts')).rejects.toMatchObject({ code: 'disconnected' });
    expect(h.ops()).toEqual([]);
    expect(h.onDisconnect).toHaveBeenCalledTimes(1);
    // Latched: a later op is refused without even looking.
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    await expect(h.ws.readFile('a.ts')).rejects.toMatchObject({ code: 'disconnected' });
    expect(h.ops()).toEqual([]);
  });

  it('sends nothing to a DIFFERENT client attached to the session', async () => {
    const h = harness();
    await registerClientPresence(SESSION, 'someone-else-12345', 20, h.store);
    await expect(h.ws.exec('ls')).rejects.toMatchObject({ code: 'disconnected' });
    expect(h.ops()).toEqual([]);
  });

  it('sends nothing when the presence did not opt into local mode', async () => {
    const h = harness();
    await h.store.set(`coding:clientws:presence:${SESSION}`, JSON.stringify({ clientId: CLIENT, local: false }), { EX: 20 });
    expect(await readClientPresence(SESSION, h.store)).toBeNull();
    await expect(h.ws.listDir('.')).rejects.toMatchObject({ code: 'disconnected' });
    expect(h.ops()).toEqual([]);
  });

  it('round-trips an op to the connected client and returns its result', async () => {
    const h = harness();
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const stop = h.autoReply((op) => ({ ok: true, result: { content: `content of ${op.params.path}`, sha256: 'abc', bytes: 3 } }));
    try {
      const r = await h.ws.readFile('src/app.ts');
      expect(r).toEqual({ content: 'content of src/app.ts', sha256: 'abc', bytes: 3 });
      expect(h.ops()).toHaveLength(1);
      expect(h.ops()[0]).toMatchObject({ protocol: 1, clientId: CLIENT, method: 'read', params: { path: 'src/app.ts' } });
      expect(h.ws.stats).toMatchObject({ sent: 1, answered: 1, failed: 0 });
      // The pending marker is cleaned up after the reply.
      expect(h.store.keys().filter((k) => k.startsWith('coding:clientws:op:'))).toEqual([]);
    } finally { stop(); }
  });

  it('a client error reply surfaces as a ClientOpError with its code', async () => {
    const h = harness();
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const stop = h.autoReply(() => ({ ok: false, code: 'symlink_escape', error: '"leak" resolves outside the checkout root' }));
    try {
      await expect(h.ws.readFile('leak')).rejects.toMatchObject({ code: 'symlink_escape' });
    } finally { stop(); }
  });
});

describe('disconnect and bounds', () => {
  it('a client that disappears mid-op fails the op, stops the run once, and gets no further ops', async () => {
    const h = harness({ binding: binding({ opTimeoutMs: 5_000 }) });
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const pending = h.ws.exec('npm test');
    await new Promise((r) => setTimeout(r, 20));
    await releaseClientPresence(SESSION, CLIENT, 0, h.store);
    await expect(pending).rejects.toMatchObject({ code: 'disconnected' });
    expect(h.onDisconnect).toHaveBeenCalledTimes(1);
    expect(h.emitted.some((e) => e.type === 'progress' && /disconnected/.test(e.data.message))).toBe(true);
    const before = h.ops().length;
    await expect(h.ws.readFile('x')).rejects.toBeInstanceOf(ClientOpError);
    expect(h.ops().length).toBe(before);
  });

  it('an unanswered op times out (op timeout + grace), without disconnecting', async () => {
    const h = harness({ replyGraceMs: 50 });
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const t0 = Date.now();
    await expect(h.ws.exec('sleep 999', '.', 60_000)).rejects.toMatchObject({ code: 'timeout' });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1_000); // capped by the binding's opTimeoutMs (1 s), not the requested 60 s
    expect(took).toBeLessThan(4_000);
    expect(h.ops()[0].timeoutMs).toBe(1_000);
    expect(h.onDisconnect).not.toHaveBeenCalled();
  });

  it('Stop releases the waiting op at once', async () => {
    let cancelled = false;
    const h = harness({ isCancelled: () => cancelled, binding: binding({ opTimeoutMs: 30_000 }) });
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const p = h.ws.exec('long');
    cancelled = true;
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('the presence watchdog stops a run that is only thinking, and retires when the run ends', async () => {
    let active = true;
    const h = harness({ isActive: () => active });
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    h.ws.startPresenceWatch();
    await new Promise((r) => setTimeout(r, 80));
    expect(h.onDisconnect).not.toHaveBeenCalled();
    await releaseClientPresence(SESSION, CLIENT, 0, h.store);
    await new Promise((r) => setTimeout(r, 120));
    expect(h.onDisconnect).toHaveBeenCalledTimes(1);

    const h2 = harness({ isActive: () => active });
    await registerClientPresence(SESSION, CLIENT, 20, h2.store);
    h2.ws.startPresenceWatch();
    active = false;
    await releaseClientPresence(SESSION, CLIENT, 0, h2.store);
    await new Promise((r) => setTimeout(r, 120));
    expect(h2.onDisconnect).not.toHaveBeenCalled();
  });

  it('execShell keeps the exec-wrapper contract and never throws', async () => {
    const h = harness();
    await registerClientPresence(SESSION, CLIENT, 20, h.store);
    const answers: any[] = [
      { ok: true, result: { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false } },
      { ok: true, result: { stdout: '', stderr: 'boom', exitCode: 2, timedOut: false } },
      { ok: true, result: { stdout: 'partial', stderr: '', exitCode: 124, timedOut: true } },
      { ok: false, code: 'policy_denied', error: 'blocked' },
    ];
    const stop = h.autoReply(() => answers.shift());
    try {
      expect(await h.ws.execShell('a')).toEqual({ stdout: 'ok', stderr: '' });
      expect(await h.ws.execShell('b')).toEqual({ stdout: '', stderr: 'boom\n[exit: 2]' });
      expect((await h.ws.execShell('c')).stderr).toMatch(/timed out[\s\S]*\[exit: 124\]$/);
      expect((await h.ws.execShell('d')).stderr).toMatch(/^\[local checkout\] blocked/);
    } finally { stop(); }
  });
});

describe('reply delivery (web side)', () => {
  it('accepts one reply per op, and only from the session + client it was sent to', async () => {
    const store = memoryStore();
    await store.set('coding:clientws:op:op-1', JSON.stringify({ sessionId: SESSION, clientId: CLIENT }), { EX: 60 });
    expect(await deliverClientOpReply('other-session', CLIENT, 'op-1', { ok: true }, store)).toBe('forbidden');
    expect(await deliverClientOpReply(SESSION, 'other-client-1234', 'op-1', { ok: true }, store)).toBe('forbidden');
    expect(await deliverClientOpReply(SESSION, CLIENT, 'op-unknown', { ok: true }, store)).toBe('unknown');
    expect(await deliverClientOpReply(SESSION, CLIENT, 'op-1', { ok: true, result: { a: 1 } }, store)).toBe('ok');
    expect(await deliverClientOpReply(SESSION, CLIENT, 'op-1', { ok: true }, store)).toBe('unknown');
    expect(JSON.parse((await store.lPop('coding:clientws:res:op-1'))!)).toEqual({ ok: true, result: { a: 1 } });
  });

  it('only the owning client can shorten its presence', async () => {
    const store = memoryStore();
    await registerClientPresence(SESSION, CLIENT, 20, store);
    await releaseClientPresence(SESSION, 'intruder-123456', 0, store);
    expect(await readClientPresence(SESSION, store)).toMatchObject({ clientId: CLIENT });
    await releaseClientPresence(SESSION, CLIENT, 0, store);
    expect(await readClientPresence(SESSION, store)).toBeNull();
  });
});

describe('path semantics (ctx.worktree ⇄ checkout-relative)', () => {
  const ws = new ClientWorkspace({ binding: binding({ root: '/Users/me/app' }), sessionId: SESSION, worktree: '/srv/scratch/sess', emit: () => undefined, store: memoryStore() });
  it('maps relative, server-worktree and client-root paths; refuses escapes', () => {
    expect(ws.toRelative('src/a.ts')).toBe('src/a.ts');
    expect(ws.toRelative('./src/../src/a.ts')).toBe('src/a.ts');
    expect(ws.toRelative('/srv/scratch/sess/src/a.ts')).toBe('src/a.ts');
    expect(ws.toRelative('/srv/scratch/sess')).toBe('.');
    expect(ws.toRelative('/Users/me/app/README.md')).toBe('README.md');
    expect(ws.toRelative('')).toBe('.');
    expect(() => ws.toRelative('../etc/passwd')).toThrow(ClientOpError);
    expect(() => ws.toRelative('src/../../x')).toThrow(/escapes/);
    expect(() => ws.toRelative('/etc/passwd')).toThrow(/outside the local checkout/);
    expect(() => ws.toRelative('/Users/me/application/x')).toThrow(/outside/);
  });

  it('withholds the server-workspace tools and documents the local doctrine', () => {
    for (const t of ['git_push', 'open_pull_request', 'start_background_process', 'lsp_rename', 'verify']) expect(ws.offersTool(t)).toBe(false);
    for (const t of ['read_file', 'edit_file', 'run_command', 'git_commit', 'update_plan', 'ask_user']) expect(ws.offersTool(t)).toBe(true);
    expect(CLIENT_UNAVAILABLE_TOOLS.has('web_pipe')).toBe(true);
    expect(ws.systemNote()).toMatch(/\[LOCAL CHECKOUT\][\s\S]*\/Users\/me\/app[\s\S]*with the user's permissions/);
  });
});

describe('the run-start gate', () => {
  const flag: ClientWorkspaceFlag = { v: 1, root: '~/src/app', name: 'app', platform: 'linux', fingerprint: 'f'.repeat(64), createdAt: '2026-11-20T00:00:00Z' };
  const session = { id: SESSION, permissionMode: 'ask' };
  it('a server session without a binding runs as before', async () => {
    expect(await clientWorkspaceGate(session, {}, { readFlag: async () => null, store: memoryStore() })).toEqual({ kind: 'none' });
  });
  it('a server session refuses a client binding', async () => {
    const g = await clientWorkspaceGate(session, { clientWorkspace: binding() }, { readFlag: async () => null, store: memoryStore() });
    expect(g).toMatchObject({ kind: 'refuse' });
  });
  it('a client-workspace session refuses any run the CLI did not start (browser, schedule, hook, continuation)', async () => {
    const g = await clientWorkspaceGate(session, { clientWorkspace: undefined }, { readFlag: async () => flag, store: memoryStore() });
    expect(g.kind).toBe('refuse');
    expect((g as any).message).toContain(`digby code --local --resume ${SESSION}`);
  });
  it('refuses when the session mode changed after the CLI approved it', async () => {
    const store = memoryStore();
    await registerClientPresence(SESSION, CLIENT, 20, store);
    const g = await clientWorkspaceGate({ id: SESSION, permissionMode: 'auto' }, { clientWorkspace: binding({ permissionAck: 'ask' }) }, { readFlag: async () => flag, store });
    expect(g).toMatchObject({ kind: 'refuse' });
    expect((g as any).message).toMatch(/now "auto".*approved "ask"/);
  });
  it('refuses when the CLI is not connected; admits it when it is', async () => {
    const store = memoryStore();
    expect((await clientWorkspaceGate(session, { clientWorkspace: binding() }, { readFlag: async () => flag, store })).kind).toBe('refuse');
    await registerClientPresence(SESSION, CLIENT, 20, store);
    const g = await clientWorkspaceGate(session, { clientWorkspace: binding() }, { readFlag: async () => flag, store });
    expect(g).toMatchObject({ kind: 'client', binding: { clientId: CLIENT }, flag });
  });
});

describe('binding validation', () => {
  it('rejects malformed bindings and caps the op timeout', () => {
    expect(parseClientWorkspaceBinding(null)).toBeNull();
    expect(parseClientWorkspaceBinding({ ...binding(), clientId: 'short' })).toBeNull();
    expect(parseClientWorkspaceBinding({ ...binding(), clientId: 'bad id with spaces' })).toBeNull();
    expect(parseClientWorkspaceBinding({ ...binding(), permissionAck: 'yolo' })).toBeNull();
    expect(parseClientWorkspaceBinding({ ...binding(), root: '' })).toBeNull();
    expect(parseClientWorkspaceBinding({ ...binding(), opTimeoutMs: 10 ** 9 })?.opTimeoutMs).toBe(600_000);
    expect(parseClientWorkspaceBinding({ ...binding(), opTimeoutMs: undefined })?.opTimeoutMs).toBe(300_000);
  });

  it('accepts every guide and skill-root hint the CLI probes, and drops anything else', () => {
    const b = parseClientWorkspaceBinding({
      ...binding(),
      localHints: {
        guideFiles: [
          'AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.gemini/GEMINI.md',
          '.github/copilot-instructions.md', '.digby/notes/learnings.md', '.digby/rules', '../etc/passwd',
        ],
        skillRoots: [
          '.digby/skills', '.claude/skills', '.agents/skills', '.gemini/skills', '.cursor/skills',
          '.codex/skills', '.opencode/skills', '.windsurf/skills', '.github/skills', '../../root/skills',
        ],
      },
    });
    expect(b?.localHints?.guideFiles).toEqual([
      'AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.gemini/GEMINI.md',
      '.github/copilot-instructions.md', '.digby/notes/learnings.md', '.digby/rules',
    ]);
    expect(b?.localHints?.skillRoots).toEqual([
      '.digby/skills', '.claude/skills', '.agents/skills', '.gemini/skills', '.cursor/skills',
      '.codex/skills', '.opencode/skills', '.windsurf/skills', '.github/skills',
    ]);
  });

  it('stays in parity with the CLI local-hints probe lists', () => {
    const hintsSrc = readFileSync(path.resolve(__dirname, '../../../../../packages/digby-cli/src/local/hints.ts'), 'utf8');
    for (const m of hintsSrc.matchAll(/rel:\s*'([^']+)'/g)) {
      expect(parseClientWorkspaceBinding({ ...binding(), localHints: { guideFiles: [m[1]] } })?.localHints?.guideFiles).toEqual([m[1]]);
    }
    const skillBlock = hintsSrc.match(/SKILL_ROOT_CANDIDATES[^[]*\[([\s\S]*?)\]/);
    expect(skillBlock).not.toBeNull();
    for (const m of skillBlock![1].matchAll(/'([^']+)'/g)) {
      expect(parseClientWorkspaceBinding({ ...binding(), localHints: { skillRoots: [m[1]] } })?.localHints?.skillRoots).toEqual([m[1]]);
    }
  });
});
