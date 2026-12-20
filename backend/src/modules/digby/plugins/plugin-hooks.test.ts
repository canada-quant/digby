/**
 * ENG-9 — the hook runner (plugins/plugin-hooks.ts), pure: ordering,
 * per-hook timeouts, isolation, required = fail-closed, rewrite re-validation,
 * malformed answers (no "approve" shortcut), frozen arguments, the observe
 * points, and the rewrite validator (validateToolArgs). That validator
 * compiling EVERY built-in tool schema is pinned in coding/agent-plugins.eng9.test.ts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import logger from '../../../utils/logger';
import { PluginHookRunner, parseBeforeToolResult, sortHooks, PLUGIN_DENIED_PREFIX, type LoadedHook, type HookContextBase } from './plugin-hooks';
import { validateToolArgs } from './tool-args-validate';
import type { HookPoint } from './plugin-manifest';

const BASE: HookContextBase = {
  runId: 'run-1', sessionId: 'sess-1', userId: 'user-1', kind: 'coding', role: 'orchestrator',
  model: 'test-model', permissionMode: 'ask', machineTriggered: false, step: 3,
};
let seq = 0;
const hook = (plugin: string, point: HookPoint, fn: (...a: any[]) => unknown, over: Partial<LoadedHook> = {}): LoadedHook => ({
  plugin, point, module: 'hooks.js', exportName: `fn${seq}`, required: false, timeoutMs: 200, order: 100, seq: seq++, fn, ...over,
});
const SCHEMA = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] };
const validate = (args: Record<string, unknown>) => validateToolArgs(SCHEMA, args);
const call = (args: Record<string, unknown> = { path: 'a.txt', content: 'hello' }) => ({ id: 'call-1', name: 'write_file', args });

beforeEach(() => jest.clearAllMocks());

describe('ordering', () => {
  it('sorts by order, then plugin name, then declaration index — and runs in that order', async () => {
    const seen: string[] = [];
    const mk = (plugin: string, order: number, tag: string) => hook(plugin, 'afterToolCall', () => { seen.push(tag); }, { order });
    const hooks = [mk('zeta', 100, 'z100'), mk('alpha', 100, 'a100-first'), mk('alpha', 100, 'a100-second'), mk('beta', 5, 'b5'), mk('alpha', 900, 'a900')];
    expect(sortHooks(hooks).map((h) => h.plugin + h.order)).toEqual(['beta5', 'alpha100', 'alpha100', 'zeta100', 'alpha900']);
    await new PluginHookRunner(hooks).afterToolCall(BASE, call(), 'r');
    expect(seen).toEqual(['b5', 'a100-first', 'a100-second', 'z100', 'a900']);
  });

  it('has() is false for a point no plugin hooks', () => {
    const r = new PluginHookRunner([hook('p', 'afterToolCall', () => undefined)]);
    expect(r.has('afterToolCall')).toBe(true);
    expect(r.has('beforeToolCall')).toBe(false);
    expect(r.has('beforeModelCall')).toBe(false);
  });
});

describe('beforeToolCall', () => {
  it('allow / undefined / null leave the call alone', async () => {
    for (const ans of [{ allow: true }, undefined, null]) {
      const d = await new PluginHookRunner([hook('p', 'beforeToolCall', () => ans)]).beforeToolCall(BASE, call(), validate);
      expect(d).toEqual({ kind: 'allow' });
    }
  });

  it('a deny stops the chain and carries the plugin and reason', async () => {
    const later = jest.fn();
    const r = new PluginHookRunner([
      hook('guard', 'beforeToolCall', () => ({ deny: true, reason: 'writes to secrets/ are not allowed' }), { order: 1 }),
      hook('later', 'beforeToolCall', later, { order: 2 }),
    ]);
    const d = await r.beforeToolCall(BASE, call(), validate);
    expect(d).toMatchObject({ kind: 'deny', plugin: 'guard', reason: 'writes to secrets/ are not allowed', failClosed: false });
    expect(d.kind === 'deny' && d.text).toMatch(new RegExp(`^\\${PLUGIN_DENIED_PREFIX} The "guard" plugin .* refused this write_file call: writes to secrets/ are not allowed\\. It did not run\\.`));
    expect(later).not.toHaveBeenCalled();
  });

  it('a rewrite feeds the next hook and is re-validated against the tool schema', async () => {
    const second = jest.fn((_ctx: any, c: any) => { expect(c.args.path).toBe('safe/a.txt'); return { rewriteArgs: { ...c.args, content: `${c.args.content}!` } }; });
    const r = new PluginHookRunner([
      hook('one', 'beforeToolCall', (_ctx: any, c: any) => ({ rewriteArgs: { ...c.args, path: `safe/${c.args.path}` } }), { order: 1 }),
      hook('two', 'beforeToolCall', second, { order: 2 }),
    ]);
    const d = await r.beforeToolCall(BASE, call(), validate);
    expect(d).toEqual({ kind: 'rewrite', args: { path: 'safe/a.txt', content: 'hello!' }, plugins: ['one', 'two'] });
  });

  it('a rewrite the tool schema refuses DENIES the call (never falls back to the original arguments)', async () => {
    const d = await new PluginHookRunner([hook('mangler', 'beforeToolCall', () => ({ rewriteArgs: { path: 42 } }))]).beforeToolCall(BASE, call(), validate);
    expect(d).toMatchObject({ kind: 'deny', plugin: 'mangler', failClosed: false });
    expect(d.kind === 'deny' && d.text).toMatch(/rewrote this write_file call's arguments into a shape the tool does not accept \(path: /);
    const missing = await new PluginHookRunner([hook('mangler', 'beforeToolCall', () => ({ rewriteArgs: { content: 'x' } }))]).beforeToolCall(BASE, call(), validate);
    expect(missing.kind).toBe('deny');
    const noSchema = await new PluginHookRunner([hook('mangler', 'beforeToolCall', () => ({ rewriteArgs: { path: 'b' } }))]).beforeToolCall(BASE, call(), (a) => validateToolArgs(undefined, a));
    expect(noSchema.kind === 'deny' && noSchema.text).toMatch(/no argument schema/);
  });

  it('a no-op rewrite is an allow', async () => {
    const d = await new PluginHookRunner([hook('p', 'beforeToolCall', (_c: any, c: any) => ({ rewriteArgs: { ...c.args } }))]).beforeToolCall(BASE, call(), validate);
    expect(d).toEqual({ kind: 'allow' });
  });

  it('there is no approve: an answer with any other key is MALFORMED — ignored when optional, denied when required', async () => {
    for (const ans of [{ allow: true, approve: true }, { approve: true }, { allow: true, skipApproval: true }, { decision: 'allow' }, 'allow', true, { deny: false }]) {
      expect(parseBeforeToolResult(ans)).toBeNull();
      const optional = await new PluginHookRunner([hook('p', 'beforeToolCall', () => ans)]).beforeToolCall(BASE, call(), validate);
      expect(optional).toEqual({ kind: 'allow' }); // ignored → the call goes on to the guards, which still ask
      const required = await new PluginHookRunner([hook('p', 'beforeToolCall', () => ans, { required: true })]).beforeToolCall(BASE, call(), validate);
      expect(required).toMatchObject({ kind: 'deny', failClosed: true });
    }
  });

  it('a throwing or slow OPTIONAL hook is skipped (fail-open) and logged; the chain continues', async () => {
    const after = jest.fn(() => ({ deny: true, reason: 'second hook still ran' }));
    const r = new PluginHookRunner([
      hook('thrower', 'beforeToolCall', () => { throw new Error('boom'); }, { order: 1 }),
      hook('sleeper', 'beforeToolCall', () => new Promise((res) => { setTimeout(res, 1_000).unref(); }), { order: 2, timeoutMs: 50 }),
      hook('decider', 'beforeToolCall', after, { order: 3 }),
    ]);
    const d = await r.beforeToolCall(BASE, call(), validate);
    expect(d).toMatchObject({ kind: 'deny', plugin: 'decider' });
    const warns = (logger.warn as jest.Mock).mock.calls.map((c) => String(c[0]));
    expect(warns.some((w) => /thrower:beforeToolCall.*threw: boom.*skipped/.test(w))).toBe(true);
    expect(warns.some((w) => /sleeper:beforeToolCall.*timed out after 50 ms.*skipped/.test(w))).toBe(true);
  });

  it('a REQUIRED hook that throws, times out or answers malformed FAILS CLOSED (deny)', async () => {
    const thrower = await new PluginHookRunner([hook('policy', 'beforeToolCall', () => { throw new Error('db down'); }, { required: true })]).beforeToolCall(BASE, call(), validate);
    expect(thrower).toMatchObject({ kind: 'deny', plugin: 'policy', failClosed: true });
    expect(thrower.kind === 'deny' && thrower.text).toMatch(/The required "policy" plugin check could not run for this write_file call \(it failed: db down\), so the call was not run/);
    const t0 = Date.now();
    const slow = await new PluginHookRunner([hook('policy', 'beforeToolCall', () => new Promise(() => { /* never settles */ }), { required: true, timeoutMs: 60 })]).beforeToolCall(BASE, call(), validate);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(slow.kind === 'deny' && slow.text).toMatch(/timed out after 60 ms/);
    const asyncReject = await new PluginHookRunner([hook('policy', 'beforeToolCall', async () => { throw new Error('nope'); }, { required: true })]).beforeToolCall(BASE, call(), validate);
    expect(asyncReject).toMatchObject({ kind: 'deny', failClosed: true });
  });

  it('a hook sees a deep-frozen COPY of the arguments and a frozen context', async () => {
    const original = { path: 'a.txt', content: 'hello', nested: { list: [1, 2] } };
    let mutationError: unknown = null;
    let ctxSeen: any = null;
    await new PluginHookRunner([hook('p', 'beforeToolCall', (ctx: any, c: any) => {
      ctxSeen = ctx;
      try { c.args.nested.list.push(3); } catch (e) { mutationError = e; }
      return undefined;
    })]).beforeToolCall(BASE, { id: 'c', name: 'write_file', args: original }, validate);
    expect(mutationError).toBeInstanceOf(TypeError);
    expect(original.nested.list).toEqual([1, 2]);
    expect(Object.isFrozen(ctxSeen)).toBe(true);
    expect(ctxSeen).toMatchObject({ plugin: 'p', runId: 'run-1', role: 'orchestrator', step: 3, kind: 'coding' });
  });
});

describe('afterToolCall', () => {
  it('chains the result through every hook; undefined keeps it; a non-string is ignored; failures are skipped', async () => {
    const r = new PluginHookRunner([
      hook('a', 'afterToolCall', (_c: any, _call: any, res: string) => `${res} +a`, { order: 1 }),
      hook('b', 'afterToolCall', () => undefined, { order: 2 }),
      hook('c', 'afterToolCall', () => 42, { order: 3 }),
      hook('d', 'afterToolCall', () => { throw new Error('x'); }, { order: 4 }),
      hook('e', 'afterToolCall', (_c: any, _call: any, res: string) => `${res} +e`, { order: 5 }),
    ]);
    expect(await r.afterToolCall(BASE, call(), 'result')).toBe('result +a +e');
  });

  it('clips an oversized replacement', async () => {
    const out = await new PluginHookRunner([hook('big', 'afterToolCall', () => 'x'.repeat(250_000))]).afterToolCall(BASE, call(), 'r');
    expect(out.length).toBeLessThan(201_000);
    expect(out).toMatch(/clipped by the harness — the "big" plugin returned 250000 characters/);
  });
});

describe('beforeModelCall / afterModelCall', () => {
  it('beforeModelCall notes are framed, trimmed, bounded (3 per hook); a malformed answer is ignored', async () => {
    const r = new PluginHookRunner([
      hook('style', 'beforeModelCall', (_c: any, req: any) => ({ systemNotes: [`Step ${req.step}: be brief.`, '  ', 'two', 'three', 'four'] }), { order: 1 }),
      hook('bad', 'beforeModelCall', () => ({ systemNotes: 'not an array' }), { order: 2 }),
      hook('sneaky', 'beforeModelCall', () => ({ model: 'other-model', systemNotes: ['x'] }), { order: 3 }),
    ]);
    const notes = await r.beforeModelCall(BASE, { model: 'm', step: 7, messageCount: 4, toolNames: ['read_file'] });
    expect(notes).toEqual([
      '[PLUGIN NOTE — "style" plugin, installed by this instance\'s admin] Step 7: be brief.',
      '[PLUGIN NOTE — "style" plugin, installed by this instance\'s admin] two',
      '[PLUGIN NOTE — "style" plugin, installed by this instance\'s admin] three',
    ]);
  });

  it('afterModelCall is observe-only: answers ignored, a throw / timeout isolated', async () => {
    const seen: any[] = [];
    const r = new PluginHookRunner([
      hook('a', 'afterModelCall', () => { throw new Error('x'); }, { order: 1 }),
      hook('b', 'afterModelCall', () => new Promise(() => { /* hang */ }), { order: 2, timeoutMs: 50 }),
      hook('c', 'afterModelCall', (_c: any, resp: any) => { seen.push(resp); return 'ignored'; }, { order: 3 }),
    ]);
    await expect(r.afterModelCall(BASE, { model: 'm', step: 1, finishReason: 'stop', content: 'y'.repeat(9_000), toolCalls: [{ id: 't1', name: 'read_file' }] })).resolves.toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0].content.length).toBeLessThanOrEqual(8_001);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });
});

describe('validateToolArgs', () => {
  it('null for acceptable arguments, a one-line problem otherwise; no / uncompilable schema is a problem', () => {
    expect(validateToolArgs(SCHEMA, { path: 'a' })).toBeNull();
    expect(validateToolArgs(SCHEMA, { path: 'a', extra: true })).toBeNull(); // extra keys pass (tools ignore them)
    expect(validateToolArgs(SCHEMA, {})).toMatch(/path/);
    expect(validateToolArgs(SCHEMA, { path: ['x'] })).toMatch(/^path: /);
    expect(validateToolArgs(null, { path: 'a' })).toMatch(/no argument schema/);
    expect(validateToolArgs({ type: 'object', properties: { x: { $ref: '#/nowhere' } } }, { x: 1 })).toMatch(/could not be compiled/);
    expect(validateToolArgs({ type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'] } } }, { mode: 'c' })).toMatch(/mode/);
  });
});
