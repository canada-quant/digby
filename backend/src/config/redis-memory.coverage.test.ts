/**
 * Drift guard for the in-process Redis (Digby Lite, roadmap SEC-5).
 *
 * The memory store implements EXACTLY the node-redis subset backend/src calls.
 * This suite greps backend/src (non-test) and fails when code starts calling a
 * Redis method, or ships a Lua script, that config/redis-memory.ts does not
 * implement — so Lite cannot silently break (a refused command makes the
 * caller fail open, which on a lock or a rate limit means "no lock / no limit").
 *
 * Two nets:
 *   1. STRICT: calls on identifiers bound to the shared client (the default
 *      import of config/redis, the dynamic-import idioms, and the .multi() /
 *      .duplicate() results derived from them) must use an implemented method.
 *   2. BROAD: in every file that mentions Redis, a call whose name is a
 *      node-redis command (the installed client's own command table) must be
 *      implemented — or be listed in NOT_REDIS with the non-Redis receiver it
 *      is really called on (Array#sort, express res.type(), fs.unlink, …).
 *      A NOT_REDIS name called on a strict receiver still fails.
 *   3. LUA: every string literal containing `redis.call(` must be one of the
 *      scripts the store reimplements (MEMORY_LUA_SCRIPTS), and every
 *      reimplemented script must still be shipped somewhere.
 *
 * When this fails: implement the command (with its node-redis argument/reply
 * shape) in redis-memory.ts and test it in redis-memory.test.ts — or, for a
 * false positive on a non-Redis object, add the name + receiver to NOT_REDIS.
 */
import fs from 'fs';
import path from 'path';
import { luaScriptName, MEMORY_LUA_SCRIPTS, MEMORY_REDIS_METHODS } from './redis-memory';

const SRC = path.resolve(__dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$|\.d\.ts$|\.testkit\.ts$/.test(e.name) && !p.split(path.sep).includes('__tests__')) out.push(p);
  }
  return out;
}

/** The adapter itself (and its pure mode switch) is what is being checked against. */
const ADAPTER = new Set([path.join('config', 'redis-memory.ts'), path.join('config', 'redis-mode.ts')]);
const FILES = walk(SRC)
  .map((f) => ({ rel: path.relative(SRC, f), text: fs.readFileSync(f, 'utf8') }))
  .filter((f) => !ADAPTER.has(f.rel));

// node-redis' own command vocabulary (camelCase methods), plus its client-level methods.
const NODE_REDIS_COMMANDS: string[] = Object.keys(require('@redis/client/dist/lib/client/commands').default).filter((k) => /[a-z]/.test(k));
const CLIENT_LEVEL = ['multi', 'exec', 'execAsPipeline', 'discard', 'duplicate', 'connect', 'quit', 'disconnect', 'subscribe', 'pSubscribe', 'sSubscribe',
  'unsubscribe', 'pUnsubscribe', 'sUnsubscribe', 'scanIterator', 'hScanIterator', 'sScanIterator', 'zScanIterator', 'executeIsolated', 'sendCommand', 'ping'];
const REDIS_VOCAB = new Set<string>([...NODE_REDIS_COMMANDS, ...CLIENT_LEVEL]);
const EMITTER = new Set(['on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners', 'emit', 'listenerCount']);

/**
 * node-redis command names that backend/src only calls on NON-Redis objects.
 * `receivers` is what they are actually called on (`)` = a call/expression result).
 */
const NOT_REDIS: Record<string, { why: string; receivers: RegExp }> = {
  info: { why: 'winston logger.info', receivers: /^(logger|log|console|l)$/ },
  keys: { why: 'Object.keys / Map#keys / Set#keys', receivers: /.*/ },
  sort: { why: 'Array#sort', receivers: /.*/ },
  type: { why: "express res.type('html')", receivers: /^\)$/ },
  unlink: { why: 'fs.unlink / fs.promises.unlink', receivers: /^(fs|fsp|promises|fsPromises)$/ },
  rename: { why: 'fs.rename', receivers: /^(fs|fsp|promises|fsPromises)$/ },
  dump: { why: 'a parsed file object, not DUMP', receivers: /^file$/ },
  append: { why: 'URLSearchParams / FormData / Headers#append', receivers: /^(params|form|fd|body|qs|search|headers|h|url|u|searchParams|\))$/ },
  shutdown: { why: "the Lite supervisor's own stop method (lite/supervisor.ts)", receivers: /^(this|sup)$/ },
};

type Hit = { rel: string; line: number; receiver: string; method: string };

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** Identifiers bound to the shared Redis client in this file (see header, net 1). */
function strictReceivers(text: string): Set<string> {
  const out = new Set<string>();
  const redisMod = String.raw`['"](?:\.\.?\/)+(?:config\/)?redis['"]`;
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(\w+)\s*(?:,\s*\{[^}]*\})?\s*from\s*${redisMod}`, 'g'))) out.add(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`\{\s*default\s*:\s*(\w+)\s*\}\s*=\s*await\s+import\(\s*${redisMod}`, 'g'))) out.add(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)?\s*(\w+)\s*(?::[^=\n]+)?=\s*[^;\n]*?import\(\s*${redisMod}\s*\)[^;\n]*\.default`, 'g'))) out.add(m[1]);
  if (new RegExp(String.raw`import\(\s*${redisMod}\s*\)`).test(text)) out.add('default'); // mod.default.get(…)
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of text.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?\(?\s*(\w+)\s*(?:as\s+any\s*)?\)?\s*\.(?:multi|duplicate)\(\)/g)) {
      if (out.has(m[2]) && !out.has(m[1])) { out.add(m[1]); grew = true; }
    }
  }
  return out;
}

function callsIn(text: string): Array<{ index: number; receiver: string; method: string }> {
  const out: Array<{ index: number; receiver: string; method: string }> = [];
  // `x.m(`, `x?.m(`, `(x as any).m(`, `).m(`
  for (const m of text.matchAll(/(?:\(\s*([A-Za-z_$][\w$]*)\s+as\s+any\s*\)|([A-Za-z_$][\w$]*)|(\)))\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    out.push({ index: m.index ?? 0, receiver: m[1] ?? m[2] ?? m[3], method: m[4] });
  }
  return out;
}

const mentionsRedis = (text: string) => /redis/i.test(text);

describe('in-process Redis covers every Redis call in backend/src', () => {
  it('sanity: the scan sees the code it is guarding', () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect(NODE_REDIS_COMMANDS).toEqual(expect.arrayContaining(['get', 'set', 'zAdd', 'hGetAll', 'eval']));
    const lockout = FILES.find((f) => f.rel === path.join('modules', 'auth', 'login-lockout.ts'));
    expect(lockout && strictReceivers(lockout.text).has('redisClient')).toBe(true);
    const runControl = FILES.find((f) => f.rel.endsWith(path.join('browser-agent', 'run-control.ts')));
    expect(runControl && strictReceivers(runControl.text).has('redis')).toBe(true);
  });

  it('STRICT: every method called on the shared client is implemented', () => {
    const missing: Hit[] = [];
    let checked = 0;
    for (const f of FILES) {
      const strict = strictReceivers(f.text);
      if (!strict.size) continue;
      for (const call of callsIn(f.text)) {
        if (!strict.has(call.receiver)) continue;
        checked++;
        if (MEMORY_REDIS_METHODS.has(call.method) || EMITTER.has(call.method)) continue;
        if (call.receiver === 'default' && !REDIS_VOCAB.has(call.method)) continue; // `mod.default` is generic
        missing.push({ rel: f.rel, line: lineOf(f.text, call.index), receiver: call.receiver, method: call.method });
      }
    }
    expect(checked).toBeGreaterThan(300);
    expect(missing).toEqual([]);
  });

  it('BROAD: every node-redis command name called in a Redis-touching file is implemented (or provably not Redis)', () => {
    const missing: Hit[] = [];
    const usedAllowances = new Set<string>();
    for (const f of FILES) {
      if (!mentionsRedis(f.text)) continue;
      const strict = strictReceivers(f.text);
      for (const call of callsIn(f.text)) {
        if (!REDIS_VOCAB.has(call.method) || MEMORY_REDIS_METHODS.has(call.method)) continue;
        const allowed = NOT_REDIS[call.method];
        if (allowed && !strict.has(call.receiver) && allowed.receivers.test(call.receiver)) { usedAllowances.add(call.method); continue; }
        missing.push({ rel: f.rel, line: lineOf(f.text, call.index), receiver: call.receiver, method: call.method });
      }
    }
    expect(missing).toEqual([]);
    // keep the allowlist honest: an entry nothing needs any more is removed
    expect(Object.keys(NOT_REDIS).filter((k) => !usedAllowances.has(k))).toEqual([]);
  });

  it('LUA: every shipped Lua script has a TS reimplementation, and every reimplementation is still shipped', () => {
    const ts = require('typescript') as typeof import('typescript');
    const shipped: Array<{ rel: string; name: string | null; head: string }> = [];
    for (const f of FILES) {
      if (!f.text.includes('redis.call(')) continue;
      const sf = ts.createSourceFile(f.rel, f.text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
      const visit = (n: import('typescript').Node): void => {
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text.includes('redis.call(')) {
          shipped.push({ rel: f.rel, name: luaScriptName(n.text), head: n.text.slice(0, 60) });
        } else if (ts.isTemplateExpression(n) && n.getText(sf).includes('redis.call(')) {
          shipped.push({ rel: f.rel, name: null, head: `(interpolated) ${n.getText(sf).slice(0, 50)}` });
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(shipped.length).toBeGreaterThanOrEqual(MEMORY_LUA_SCRIPTS.size);
    expect(shipped.filter((s) => s.name === null)).toEqual([]);
    expect([...MEMORY_LUA_SCRIPTS.keys()].filter((name) => !shipped.some((s) => s.name === name))).toEqual([]);
  });

  it('no module opens its own Redis connection (everything shares config/redis)', () => {
    const own = FILES.filter((f) => f.rel !== path.join('config', 'redis.ts'))
      .filter((f) => /from\s+['"](?:redis|ioredis|@redis\/client)['"]/.test(f.text) && /\bcreateClient\s*\(|new\s+Redis\s*\(/.test(f.text))
      .map((f) => f.rel);
    expect(own).toEqual([]);
  });
});
