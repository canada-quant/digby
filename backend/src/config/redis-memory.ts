/**
 * In-process Redis for Digby Lite (REDIS_URL=memory://) — roadmap SEC-5.
 *
 * WHAT IT IS
 *   A typed stand-in for the node-redis v4 client that config/redis.ts exports,
 *   implementing EXACTLY the command subset backend/src uses (and nothing
 *   else), with node-redis's own argument and reply shapes:
 *     strings  get set(EX|PX|EXAT|PXAT|KEEPTTL|NX|XX|GET) setEx getDel incr incrBy
 *              decr strLen mGet
 *     keys     del exists expire(NX|XX|GT|LT) pExpire ttl pTTL scan scanIterator
 *     lists    rPush lPush lPop lRange lTrim lRem lLen
 *     sets     sAdd sRem sMembers sCard
 *     zsets    zAdd zCard zRange zRemRangeByScore
 *     hashes   hSet hGetAll hDel
 *     tx       multi/exec, watch, unwatch (WatchError, MultiErrorReply)
 *     scripts  eval — ONLY the Lua scripts the code ships, reimplemented in TS
 *              (MEMORY_LUA_SCRIPTS); any other script is refused
 *     pub/sub  publish, duplicate + subscribe/pSubscribe/unsubscribe/pUnsubscribe
 *     client   connect quit disconnect ping isOpen isReady on/once/off
 *   The guard test (redis-memory.coverage.test.ts) greps backend/src for Redis
 *   method calls and Lua literals and fails when one is not implemented here.
 *
 * WHY IT IS CORRECT IN LITE (and only there)
 *   Lite runs the web tier and the cron tier in ONE Node process
 *   (lite/supervisor.ts). Every lock, counter, dedupe key and pub/sub message
 *   the code keeps in Redis exists to coordinate processes on other boxes or
 *   other colors; with one process the in-memory copy IS the shared copy. It
 *   is not shared across processes, so the full stack (backend + worker +
 *   relay) must keep a real Redis — redis-mode.ts only selects this store for
 *   an explicit `memory://` URL.
 *
 * SEMANTICS KEPT
 *   - TTLs: a key is gone once now > its expiry (Redis' own rule), checked on
 *     every access and swept every second; TTL rounds to the nearest second,
 *     PTTL is exact; -2 = no key, -1 = no expiry. The clock is Date.now(), so
 *     jest fake timers drive it.
 *   - Types: WRONGTYPE on a mismatched command; an emptied list/set/zset/hash
 *     is deleted, as in Redis.
 *   - Atomicity: JS is single-threaded and every command runs synchronously,
 *     so a command, an EXEC and an EVAL are atomic like on the server.
 *   - WATCH: per client (a duplicate() is its own connection); any write,
 *     delete, expiry or eviction of a watched key between WATCH and EXEC makes
 *     exec() throw node-redis's WatchError. EXEC and UNWATCH clear the watch.
 *   - MULTI: a command error inside EXEC does not stop the others; exec()
 *     then throws node-redis's MultiErrorReply, as node-redis does.
 *   - Closed client: commands reject with ClientClosedError.
 *   - Memory cap: past maxMemoryBytes the least recently used keys are evicted
 *     (the full stack's allkeys-lru), so nothing can grow without bound.
 *   - Argument types: node-redis refuses anything but string/Buffer (numbers
 *     only where its transformer stringifies them) with TypeError('Invalid
 *     argument type'); so does this store.
 */

import { EventEmitter } from 'events';
import { ClientClosedError, ErrorReply, MultiErrorReply, WatchError } from 'redis';
import { MEMORY_REDIS_DEFAULT_MAX_BYTES } from './redis-mode';

// ── values ──────────────────────────────────────────────────────────────────

type Value =
  | { t: 'string'; v: string }
  | { t: 'list'; v: string[] }
  | { t: 'set'; v: Set<string> }
  | { t: 'zset'; v: Map<string, number> }
  | { t: 'hash'; v: Map<string, string> };

type ValueType = Value['t'];

interface Entry {
  value: Value;
  /** Absolute expiry (ms since epoch), or null. */
  exp: number | null;
  /** Creation sequence — SCAN's cursor order (stable for keys that live through a scan). */
  seq: number;
  /** Last access (ms) — the LRU order eviction uses. */
  at: number;
}

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';
const NOT_INT = 'ERR value is not an integer or out of range';
const NOT_FLOAT = 'ERR value is not a valid float';
const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

const err = (msg: string): ErrorReply => new ErrorReply(msg);

/** An argument node-redis passes through untouched: string or Buffer only. */
function str(x: unknown): string {
  if (typeof x === 'string') return x;
  if (Buffer.isBuffer(x)) return x.toString('utf8');
  throw new TypeError('Invalid argument type');
}

/** An argument node-redis stringifies first (`x.toString()`): numbers allowed. */
function numStr(x: unknown): string {
  if (typeof x === 'number') return x.toString();
  return str(x);
}

/** node-redis' transformNumberInfinityArgument / transformStringNumberInfinityArgument. */
function infStr(x: unknown): string {
  if (x === Infinity) return '+inf';
  if (x === -Infinity) return '-inf';
  return numStr(x);
}

/** A Redis integer argument ("12", "-3"); ERR otherwise. */
function parseInt64(s: string, msg = NOT_INT): bigint {
  if (!/^[+-]?\d+$/.test(s.trim()) || s.trim() !== s) throw err(msg);
  const n = BigInt(s);
  if (n > INT64_MAX || n < INT64_MIN) throw err(msg);
  return n;
}

function parseScore(s: string): number {
  const t = s.trim().toLowerCase();
  if (t === '+inf' || t === 'inf' || t === 'infinity' || t === '+infinity') return Infinity;
  if (t === '-inf' || t === '-infinity') return -Infinity;
  const n = Number(t);
  if (t === '' || Number.isNaN(n)) throw err(NOT_FLOAT);
  return n;
}

/** A ZRANGEBYSCORE-style bound: "-inf", "+inf", "5", "(5" (exclusive). */
function parseScoreBound(raw: unknown): { v: number; excl: boolean } {
  const s = infStr(raw);
  if (s.startsWith('(')) return { v: parseScore(s.slice(1)), excl: true };
  return { v: parseScore(s), excl: false };
}

/** Redis glob (stringmatchlen): * ? [abc] [^a] [a-z] and \x escapes → RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') re += '[\\s\\S]*';
    else if (c === '?') re += '[\\s\\S]';
    else if (c === '\\' && i + 1 < pattern.length) re += escapeRe(pattern[++i]);
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end < 0) { re += '\\['; continue; }
      let body = pattern.slice(i + 1, end);
      let neg = false;
      if (body.startsWith('^')) { neg = true; body = body.slice(1); }
      let cls = '';
      for (let j = 0; j < body.length; j++) {
        if (body[j] === '\\' && j + 1 < body.length) { cls += escapeRe(body[++j]); continue; }
        if (body[j + 1] === '-' && j + 2 < body.length) { cls += `${escapeRe(body[j])}-${escapeRe(body[j + 2])}`; j += 2; continue; }
        cls += escapeRe(body[j]);
      }
      re += `[${neg ? '^' : ''}${cls}]`;
      i = end;
    } else re += escapeRe(c);
  }
  return new RegExp(re + '$');
}

function escapeRe(c: string): string {
  return c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
}

/** Redis index normalisation for LRANGE/LTRIM/ZRANGE: [start, stop] inclusive, or null when empty. */
function rangeIndexes(len: number, startRaw: unknown, stopRaw: unknown): [number, number] | null {
  let start = Number(parseInt64(numStr(startRaw)));
  let stop = Number(parseInt64(numStr(stopRaw)));
  if (start < 0) start = len + start;
  if (stop < 0) stop = len + stop;
  if (start < 0) start = 0;
  if (start > stop || start >= len) return null;
  if (stop >= len) stop = len - 1;
  return [start, stop];
}

function sortedZ(z: Map<string, number>): Array<[string, number]> {
  return [...z.entries()].sort((a, b) => (a[1] - b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function entryBytes(key: string, e: Entry): number {
  const v = e.value;
  let n = key.length + 64;
  switch (v.t) {
    case 'string': n += v.v.length; break;
    case 'list': for (const x of v.v) n += x.length + 16; break;
    case 'set': for (const x of v.v) n += x.length + 32; break;
    case 'zset': for (const x of v.v.keys()) n += x.length + 40; break;
    case 'hash': for (const [f, x] of v.v) n += f.length + x.length + 48; break;
  }
  return n * 2; // JS strings are UTF-16
}

// ── pub/sub ─────────────────────────────────────────────────────────────────

type PubSubListener = (message: any, channel: string) => unknown;
interface ListenerSpec { fn: PubSubListener; buffer: boolean }

class PubSubHub {
  private channels = new Map<string, Map<MemoryRedisClient, ListenerSpec[]>>();
  private patterns = new Map<string, { re: RegExp; subs: Map<MemoryRedisClient, ListenerSpec[]> }>();

  add(kind: 'channel' | 'pattern', name: string, client: MemoryRedisClient, spec: ListenerSpec): void {
    let subs: Map<MemoryRedisClient, ListenerSpec[]>;
    if (kind === 'channel') {
      subs = this.channels.get(name) ?? new Map();
      this.channels.set(name, subs);
    } else {
      const p = this.patterns.get(name) ?? { re: globToRegExp(name), subs: new Map() };
      this.patterns.set(name, p);
      subs = p.subs;
    }
    const list = subs.get(client) ?? [];
    list.push(spec);
    subs.set(client, list);
  }

  remove(kind: 'channel' | 'pattern', client: MemoryRedisClient, names?: string[], fn?: PubSubListener): void {
    const table = kind === 'channel' ? this.channels : this.patterns;
    const targets = names && names.length ? names : [...table.keys()];
    for (const name of targets) {
      const subs = kind === 'channel' ? this.channels.get(name) : this.patterns.get(name)?.subs;
      if (!subs) continue;
      const list = subs.get(client);
      if (!list) continue;
      const kept = fn ? list.filter((s) => s.fn !== fn) : [];
      if (kept.length) subs.set(client, kept);
      else subs.delete(client);
      if (subs.size === 0) table.delete(name);
    }
  }

  countFor(client: MemoryRedisClient): number {
    let n = 0;
    for (const subs of this.channels.values()) if (subs.has(client)) n++;
    for (const p of this.patterns.values()) if (p.subs.has(client)) n++;
    return n;
  }

  /** PUBLISH: the receiver count Redis replies (a client counted once per matching channel/pattern); delivery is async. */
  publish(channel: string, message: string): number {
    const deliveries: Array<[MemoryRedisClient, ListenerSpec]> = [];
    let receivers = 0;
    const direct = this.channels.get(channel);
    if (direct) for (const [client, list] of direct) { receivers++; for (const s of list) deliveries.push([client, s]); }
    for (const p of this.patterns.values()) {
      if (!p.re.test(channel)) continue;
      for (const [client, list] of p.subs) { receivers++; for (const s of list) deliveries.push([client, s]); }
    }
    if (deliveries.length) {
      setImmediate(() => {
        for (const [client, s] of deliveries) {
          try {
            s.fn(s.buffer ? Buffer.from(message) : message, channel);
          } catch (e) {
            if (client.listenerCount('error') > 0) client.emit('error', e);
          }
        }
      });
    }
    return receivers;
  }
}

// ── the keyspace ────────────────────────────────────────────────────────────

export interface MemoryRedisStoreOptions {
  /** Evict least-recently-used keys past this many (approximate) bytes. */
  maxMemoryBytes?: number;
}

export class MemoryRedisStore {
  readonly pubsub = new PubSubHub();
  readonly maxMemoryBytes: number;
  private data = new Map<string, Entry>();
  /**
   * Write versions of WATCHED keys only (bounded by what clients watch): bumped on
   * every write, delete, expiry and eviction of the key while any client watches it.
   */
  private versions = new Map<string, number>();
  private watchRefs = new Map<string, number>();
  private seq = 0;
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(opts: MemoryRedisStoreOptions = {}) {
    this.maxMemoryBytes = opts.maxMemoryBytes ?? MEMORY_REDIS_DEFAULT_MAX_BYTES;
  }

  now(): number {
    return Date.now();
  }

  /** Stop the background sweep (tests, shutdown). The data stays readable. */
  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** Number of live keys (expired ones are purged first). */
  dbSize(): number {
    this.sweep();
    return this.data.size;
  }

  /** The key's current write version (expiry applied first). Meaningful while the key is watched. */
  version(key: string): number {
    this.live(key);
    return this.versions.get(key) ?? 0;
  }

  /** WATCH bookkeeping: start tracking the key's version; returns the version now. */
  watchKey(key: string): number {
    this.watchRefs.set(key, (this.watchRefs.get(key) ?? 0) + 1);
    if (!this.versions.has(key)) this.versions.set(key, 0);
    return this.version(key);
  }

  unwatchKey(key: string): void {
    const n = (this.watchRefs.get(key) ?? 0) - 1;
    if (n > 0) { this.watchRefs.set(key, n); return; }
    this.watchRefs.delete(key);
    this.versions.delete(key);
  }

  private bump(key: string): void {
    const v = this.versions.get(key);
    if (v !== undefined) this.versions.set(key, v + 1);
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), 1000);
    this.sweeper.unref?.();
  }

  /** Active expiry + LRU eviction past the memory cap. */
  sweep(): void {
    const now = this.now();
    let bytes = 0;
    for (const [key, e] of this.data) {
      if (e.exp !== null && now > e.exp) { this.data.delete(key); this.bump(key); continue; }
      bytes += entryBytes(key, e);
    }
    if (bytes <= this.maxMemoryBytes) {
      if (this.data.size === 0) this.close();
      return;
    }
    const target = this.maxMemoryBytes * 0.9;
    const byAge = [...this.data.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [key, e] of byAge) {
      if (bytes <= target) break;
      bytes -= entryBytes(key, e);
      this.data.delete(key);
      this.bump(key);
    }
  }

  /** The live entry (lazy expiry), touching its LRU clock. */
  private live(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (!e) return undefined;
    const now = this.now();
    if (e.exp !== null && now > e.exp) {
      this.data.delete(key);
      this.bump(key);
      return undefined;
    }
    e.at = now;
    return e;
  }

  private typed<T extends ValueType>(key: string, t: T): (Entry & { value: Extract<Value, { t: T }> }) | undefined {
    const e = this.live(key);
    if (!e) return undefined;
    if (e.value.t !== t) throw err(WRONGTYPE);
    return e as Entry & { value: Extract<Value, { t: T }> };
  }

  private create(key: string, value: Value, exp: number | null = null): Entry {
    this.data.delete(key);
    const e: Entry = { value, exp, seq: ++this.seq, at: this.now() };
    this.data.set(key, e);
    this.bump(key);
    this.startSweeper();
    return e;
  }

  private dropIfEmpty(key: string, e: Entry): void {
    const v = e.value;
    const empty = v.t === 'list' ? v.v.length === 0 : v.t === 'string' ? false : v.v.size === 0;
    if (empty) this.data.delete(key);
  }

  private deleteKey(key: string): boolean {
    if (!this.live(key)) return false;
    this.data.delete(key);
    this.bump(key);
    return true;
  }

  private stringValue(key: string): string | null {
    const e = this.typed(key, 'string');
    return e ? e.value.v : null;
  }

  private incrBy(key: string, by: bigint): number {
    const e = this.typed(key, 'string');
    const cur = e ? parseInt64(e.value.v) : 0n;
    const next = cur + by;
    if (next > INT64_MAX || next < INT64_MIN) throw err('ERR increment or decrement would overflow');
    if (e) { e.value.v = next.toString(); this.bump(key); } else this.create(key, { t: 'string', v: next.toString() });
    return Number(next);
  }

  private setExpiry(key: string, whenMs: number, mode?: unknown): boolean {
    const e = this.live(key);
    if (!e) return false;
    if (mode !== undefined && mode !== null) {
      const m = str(mode).toUpperCase();
      if (m === 'NX' && e.exp !== null) return false;
      if (m === 'XX' && e.exp === null) return false;
      if (m === 'GT' && (e.exp === null || whenMs <= e.exp)) return false;
      if (m === 'LT' && e.exp !== null && whenMs >= e.exp) return false;
      if (!['NX', 'XX', 'GT', 'LT'].includes(m)) throw err(`ERR Unsupported option ${m}`);
    }
    if (whenMs <= this.now()) { this.deleteKey(key); return true; }
    e.exp = whenMs;
    this.bump(key);
    return true;
  }

  // ── commands (synchronous; replies in node-redis' transformed shapes) ────

  get(key: unknown): string | null {
    return this.stringValue(str(key));
  }

  set(keyRaw: unknown, valueRaw: unknown, opts?: Record<string, unknown>): string | null {
    const key = str(keyRaw);
    const value = typeof valueRaw === 'number' ? valueRaw.toString() : str(valueRaw);
    const now = this.now();
    let exp: number | null = null;
    let keepTtl = false;
    const ttlArg = (raw: unknown, ms: boolean, abs: boolean): number => {
      const n = parseInt64(numStr(raw), "ERR invalid expire time in 'set' command");
      if (n <= 0n) throw err("ERR invalid expire time in 'set' command");
      const v = Number(n) * (ms ? 1 : 1000);
      return abs ? v : now + v;
    };
    if (opts?.EX !== undefined) exp = ttlArg(opts.EX, false, false);
    else if (opts?.PX !== undefined) exp = ttlArg(opts.PX, true, false);
    else if (opts?.EXAT !== undefined) exp = ttlArg(opts.EXAT, false, true);
    else if (opts?.PXAT !== undefined) exp = ttlArg(opts.PXAT, true, true);
    else if (opts?.KEEPTTL) keepTtl = true;
    const existing = this.live(key);
    let old: string | null = null;
    if (opts?.GET && existing) {
      if (existing.value.t !== 'string') throw err(WRONGTYPE);
      old = existing.value.v;
    }
    if (opts?.NX && existing) return opts?.GET ? old : null;
    if (!opts?.NX && opts?.XX && !existing) return opts?.GET ? old : null;
    const nextExp = keepTtl ? (existing?.exp ?? null) : exp;
    if (existing && existing.value.t === 'string') {
      existing.value.v = value;
      existing.exp = nextExp;
      this.bump(key);
    } else {
      this.create(key, { t: 'string', v: value }, nextExp);
    }
    if (nextExp !== null && nextExp <= now) this.deleteKey(key);
    return opts?.GET ? old : 'OK';
  }

  setEx(keyRaw: unknown, seconds: unknown, valueRaw: unknown): string {
    const key = str(keyRaw);
    const n = parseInt64(numStr(seconds), "ERR invalid expire time in 'setex' command");
    if (n <= 0n) throw err("ERR invalid expire time in 'setex' command");
    this.create(key, { t: 'string', v: str(valueRaw) }, this.now() + Number(n) * 1000);
    return 'OK';
  }

  getDel(keyRaw: unknown): string | null {
    const key = str(keyRaw);
    const v = this.stringValue(key);
    if (v !== null) this.deleteKey(key);
    return v;
  }

  incr(key: unknown): number { return this.incrBy(str(key), 1n); }
  decr(key: unknown): number { return this.incrBy(str(key), -1n); }
  incrByCmd(key: unknown, by: unknown): number { return this.incrBy(str(key), parseInt64(numStr(by))); }

  strLen(key: unknown): number {
    const v = this.stringValue(str(key));
    return v === null ? 0 : Buffer.byteLength(v, 'utf8');
  }

  mGet(keys: unknown): Array<string | null> {
    if (!Array.isArray(keys)) throw new TypeError('Invalid argument type');
    if (keys.length === 0) throw err("ERR wrong number of arguments for 'mget' command");
    return keys.map((k) => {
      const e = this.live(str(k));
      return e && e.value.t === 'string' ? e.value.v : null;
    });
  }

  del(keys: unknown): number {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.length === 0) throw err("ERR wrong number of arguments for 'del' command");
    let n = 0;
    for (const k of list) if (this.deleteKey(str(k))) n++;
    return n;
  }

  exists(keys: unknown): number {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.length === 0) throw err("ERR wrong number of arguments for 'exists' command");
    let n = 0;
    for (const k of list) if (this.live(str(k))) n++;
    return n;
  }

  expire(key: unknown, seconds: unknown, mode?: unknown): boolean {
    const n = parseInt64(numStr(seconds));
    return this.setExpiry(str(key), this.now() + Number(n) * 1000, mode);
  }

  pExpire(key: unknown, ms: unknown, mode?: unknown): boolean {
    const n = parseInt64(numStr(ms));
    return this.setExpiry(str(key), this.now() + Number(n), mode);
  }

  pTTL(key: unknown): number {
    const e = this.live(str(key));
    if (!e) return -2;
    if (e.exp === null) return -1;
    return Math.max(0, e.exp - this.now());
  }

  ttl(key: unknown): number {
    const p = this.pTTL(key);
    return p < 0 ? p : Math.floor((p + 500) / 1000);
  }

  scan(cursorRaw: unknown, opts?: { MATCH?: string; COUNT?: number; TYPE?: string }): { cursor: number; keys: string[] } {
    const cursor = Number(parseInt64(numStr(cursorRaw)));
    const count = opts?.COUNT !== undefined ? Number(parseInt64(numStr(opts.COUNT))) : 10;
    if (count < 1) throw err('ERR syntax error');
    const re = opts?.MATCH !== undefined ? globToRegExp(str(opts.MATCH)) : null;
    const type = opts?.TYPE !== undefined ? str(opts.TYPE).toLowerCase() : null;
    const now = this.now();
    const keys: string[] = [];
    let examined = 0;
    let last = cursor;
    for (const [key, e] of this.data) {
      if (e.seq <= cursor) continue;
      if (examined >= count) return { cursor: last, keys };
      examined++;
      last = e.seq;
      if (e.exp !== null && now > e.exp) { this.data.delete(key); this.bump(key); continue; }
      if (re && !re.test(key)) continue;
      if (type && e.value.t !== type) continue;
      keys.push(key);
    }
    return { cursor: 0, keys };
  }

  // lists
  private pushList(keyRaw: unknown, elements: unknown, head: boolean): number {
    const key = str(keyRaw);
    const items = (Array.isArray(elements) ? elements : [elements]).map(str);
    if (items.length === 0) throw err("ERR wrong number of arguments for 'push' command");
    const e = this.typed(key, 'list') ?? this.create(key, { t: 'list', v: [] });
    const list = (e.value as { t: 'list'; v: string[] }).v;
    for (const x of items) {
      if (head) list.unshift(x);
      else list.push(x);
    }
    this.bump(key);
    return list.length;
  }

  rPush(key: unknown, elements: unknown): number { return this.pushList(key, elements, false); }
  lPush(key: unknown, elements: unknown): number { return this.pushList(key, elements, true); }

  lPop(keyRaw: unknown): string | null {
    const key = str(keyRaw);
    const e = this.typed(key, 'list');
    if (!e) return null;
    const v = e.value.v.shift() ?? null;
    this.bump(key);
    this.dropIfEmpty(key, e);
    return v;
  }

  lRange(keyRaw: unknown, start: unknown, stop: unknown): string[] {
    const e = this.typed(str(keyRaw), 'list');
    const len = e ? e.value.v.length : 0;
    const r = rangeIndexes(len, start, stop);
    return e && r ? e.value.v.slice(r[0], r[1] + 1) : [];
  }

  lTrim(keyRaw: unknown, start: unknown, stop: unknown): string {
    const key = str(keyRaw);
    const e = this.typed(key, 'list');
    const r = rangeIndexes(e ? e.value.v.length : 0, start, stop);
    if (!e) return 'OK';
    e.value.v = r ? e.value.v.slice(r[0], r[1] + 1) : [];
    this.bump(key);
    this.dropIfEmpty(key, e);
    return 'OK';
  }

  lRem(keyRaw: unknown, countRaw: unknown, elementRaw: unknown): number {
    const key = str(keyRaw);
    const count = Number(parseInt64(numStr(countRaw)));
    const element = str(elementRaw);
    const e = this.typed(key, 'list');
    if (!e) return 0;
    const list = e.value.v;
    let removed = 0;
    const limit = count === 0 ? Infinity : Math.abs(count);
    if (count >= 0) {
      for (let i = 0; i < list.length && removed < limit;) {
        if (list[i] === element) { list.splice(i, 1); removed++; } else i++;
      }
    } else {
      for (let i = list.length - 1; i >= 0 && removed < limit; i--) {
        if (list[i] === element) { list.splice(i, 1); removed++; }
      }
    }
    if (removed) this.bump(key);
    this.dropIfEmpty(key, e);
    return removed;
  }

  lLen(key: unknown): number {
    const e = this.typed(str(key), 'list');
    return e ? e.value.v.length : 0;
  }

  // sets
  sAdd(keyRaw: unknown, members: unknown): number {
    const key = str(keyRaw);
    const items = (Array.isArray(members) ? members : [members]).map(str);
    if (items.length === 0) throw err("ERR wrong number of arguments for 'sadd' command");
    const e = this.typed(key, 'set') ?? this.create(key, { t: 'set', v: new Set() });
    const set = (e.value as { t: 'set'; v: Set<string> }).v;
    let n = 0;
    for (const x of items) if (!set.has(x)) { set.add(x); n++; }
    if (n) this.bump(key);
    this.dropIfEmpty(key, e);
    return n;
  }

  sRem(keyRaw: unknown, members: unknown): number {
    const key = str(keyRaw);
    const items = (Array.isArray(members) ? members : [members]).map(str);
    if (items.length === 0) throw err("ERR wrong number of arguments for 'srem' command");
    const e = this.typed(key, 'set');
    if (!e) return 0;
    const set = (e.value as { t: 'set'; v: Set<string> }).v;
    let n = 0;
    for (const x of items) if (set.delete(x)) n++;
    if (n) this.bump(key);
    this.dropIfEmpty(key, e);
    return n;
  }

  sMembers(key: unknown): string[] {
    const e = this.typed(str(key), 'set');
    return e ? [...e.value.v] : [];
  }

  sCard(key: unknown): number {
    const e = this.typed(str(key), 'set');
    return e ? e.value.v.size : 0;
  }

  // sorted sets
  zAdd(keyRaw: unknown, members: unknown, opts?: Record<string, unknown>): number {
    if (opts && Object.values(opts).some(Boolean)) throw err('ERR memory store: ZADD options are not implemented (config/redis-memory.ts)');
    const key = str(keyRaw);
    const list = (Array.isArray(members) ? members : [members]) as Array<{ score: unknown; value: unknown }>;
    const parsed = list.map((m) => {
      if (!m || typeof m !== 'object') throw new TypeError('Invalid argument type');
      return [str(m.value), parseScore(infStr(m.score))] as const;
    });
    if (parsed.length === 0) throw err("ERR wrong number of arguments for 'zadd' command");
    const e = this.typed(key, 'zset') ?? this.create(key, { t: 'zset', v: new Map() });
    const z = (e.value as { t: 'zset'; v: Map<string, number> }).v;
    let added = 0;
    for (const [member, score] of parsed) {
      if (!z.has(member)) added++;
      z.set(member, score);
    }
    this.bump(key);
    this.dropIfEmpty(key, e);
    return added;
  }

  zCard(key: unknown): number {
    const e = this.typed(str(key), 'zset');
    return e ? e.value.v.size : 0;
  }

  zRange(keyRaw: unknown, min: unknown, max: unknown, opts?: Record<string, unknown>): string[] {
    if (opts && Object.values(opts).some(Boolean)) throw err('ERR memory store: ZRANGE BY/REV/LIMIT are not implemented (config/redis-memory.ts)');
    const e = this.typed(str(keyRaw), 'zset');
    const sorted = e ? sortedZ(e.value.v) : [];
    const r = rangeIndexes(sorted.length, infStr(min), infStr(max));
    return r ? sorted.slice(r[0], r[1] + 1).map(([m]) => m) : [];
  }

  zRemRangeByScore(keyRaw: unknown, min: unknown, max: unknown): number {
    const key = str(keyRaw);
    const lo = parseScoreBound(min);
    const hi = parseScoreBound(max);
    const e = this.typed(key, 'zset');
    if (!e) return 0;
    let n = 0;
    for (const [m, s] of [...e.value.v]) {
      const aboveLo = lo.excl ? s > lo.v : s >= lo.v;
      const belowHi = hi.excl ? s < hi.v : s <= hi.v;
      if (aboveLo && belowHi) { e.value.v.delete(m); n++; }
    }
    if (n) this.bump(key);
    this.dropIfEmpty(key, e);
    return n;
  }

  /** ZRANGEBYSCORE (Lua-internal). */
  zRangeByScore(key: string, min: unknown, max: unknown): string[] {
    const lo = parseScoreBound(min);
    const hi = parseScoreBound(max);
    const e = this.typed(key, 'zset');
    if (!e) return [];
    return sortedZ(e.value.v)
      .filter(([, s]) => (lo.excl ? s > lo.v : s >= lo.v) && (hi.excl ? s < hi.v : s <= hi.v))
      .map(([m]) => m);
  }

  /** ZREM one member (Lua-internal). */
  zRem(key: string, member: string): number {
    const e = this.typed(key, 'zset');
    if (!e || !e.value.v.delete(member)) return 0;
    this.bump(key);
    this.dropIfEmpty(key, e);
    return 1;
  }

  /** ZRANK (Lua-internal): 0-based position by (score, member), or null. */
  zRank(key: string, member: string): number | null {
    const e = this.typed(key, 'zset');
    if (!e || !e.value.v.has(member)) return null;
    return sortedZ(e.value.v).findIndex(([m]) => m === member);
  }

  /** ZSCORE (Lua-internal). */
  zScore(key: string, member: string): number | null {
    const e = this.typed(key, 'zset');
    return e && e.value.v.has(member) ? (e.value.v.get(member) as number) : null;
  }

  // hashes
  hSet(keyRaw: unknown, a: unknown, b?: unknown): number {
    const key = str(keyRaw);
    const conv = (x: unknown) => (typeof x === 'number' ? x.toString() : str(x));
    const pairs: Array<[string, string]> = [];
    if (typeof a === 'string' || typeof a === 'number' || Buffer.isBuffer(a)) pairs.push([conv(a), conv(b)]);
    else if (a instanceof Map) for (const [f, v] of a) pairs.push([conv(f), conv(v)]);
    else if (Array.isArray(a)) {
      const flat: unknown[] = [];
      const walk = (xs: unknown[]): void => {
        for (const x of xs) {
          if (Array.isArray(x)) walk(x);
          else flat.push(x);
        }
      };
      walk(a);
      if (flat.length % 2 !== 0) throw err("ERR wrong number of arguments for 'hset' command");
      for (let i = 0; i < flat.length; i += 2) pairs.push([conv(flat[i]), conv(flat[i + 1])]);
    } else if (a && typeof a === 'object') for (const [f, v] of Object.entries(a)) pairs.push([f, conv(v)]);
    else throw new TypeError('Invalid argument type');
    if (pairs.length === 0) throw err("ERR wrong number of arguments for 'hset' command");
    const e = this.typed(key, 'hash') ?? this.create(key, { t: 'hash', v: new Map() });
    const h = (e.value as { t: 'hash'; v: Map<string, string> }).v;
    let added = 0;
    for (const [f, v] of pairs) { if (!h.has(f)) added++; h.set(f, v); }
    this.bump(key);
    return added;
  }

  hGetAll(key: unknown): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    const e = this.typed(str(key), 'hash');
    if (e) for (const [f, v] of e.value.v) out[f] = v;
    return out;
  }

  hDel(keyRaw: unknown, fields: unknown): number {
    const key = str(keyRaw);
    const list = (Array.isArray(fields) ? fields : [fields]).map(str);
    if (list.length === 0) throw err("ERR wrong number of arguments for 'hdel' command");
    const e = this.typed(key, 'hash');
    if (!e) return 0;
    let n = 0;
    for (const f of list) if (e.value.v.delete(f)) n++;
    if (n) this.bump(key);
    this.dropIfEmpty(key, e);
    return n;
  }

  /** Raw GET for Lua (`redis.call('get', k)`): null for a missing key, WRONGTYPE for a non-string. */
  luaGet(key: string): string | null {
    return this.stringValue(key);
  }
}

// ── the Lua scripts the code ships, reimplemented in TS ─────────────────────

/** Whitespace- and quote-insensitive form a script is matched by. */
export function normalizeLua(src: string): string {
  return src.replace(/"/g, "'").replace(/\s+/g, ' ').trim();
}

interface LuaScript {
  name: string;
  /** The script text exactly as the code ships it (any quote style / spacing). */
  source: string;
  run: (s: MemoryRedisStore, keys: string[], argv: string[]) => unknown;
}

/** Lua's tonumber() on an ARGV string (nil → NaN; used only on numeric ARGV). */
const tonumber = (x: string | undefined): number => Number(x);

const LUA_SCRIPTS: LuaScript[] = [
  {
    // coding/project-lock.ts RELEASE_IF_OWNER_LUA, computer-agent/use-lock.ts RELEASE_LUA,
    // feedback/ticket-dispatch.service.ts RELEASE_IF_HOLDER_LUA: delete only while we hold it.
    name: 'release-if-owner',
    source: 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
    run: (s, keys, argv) => (s.luaGet(keys[0]) === argv[0] ? s.del([keys[0]]) : 0),
  },
  {
    // coding/project-lock.ts REFRESH_IF_OWNER_LUA: extend only while we hold it.
    name: 'refresh-if-owner',
    source: 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end',
    run: (s, keys, argv) => (s.luaGet(keys[0]) === argv[0] ? (s.pExpire(keys[0], argv[1]) ? 1 : 0) : 0),
  },
  {
    // coding/verify-container-slots.ts VERIFY_SLOT_ACQUIRE_LUA.
    // KEYS = holders, queue, seen; ARGV = token, limit, leaseMs, waiterStaleMs, keyTtlMs, enqueue.
    name: 'verify-slot:acquire',
    source: `-- verify-slot:acquire
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local limit = tonumber(ARGV[2])
local keyTtl = tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local stale = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now - tonumber(ARGV[4]))
for _, w in ipairs(stale) do
  redis.call('ZREM', KEYS[2], w)
  redis.call('ZREM', KEYS[3], w)
end
local held = redis.call('ZCARD', KEYS[1])
local ahead = redis.call('ZRANK', KEYS[2], ARGV[1])
if not ahead then ahead = redis.call('ZCARD', KEYS[2]) end
if held + ahead < limit then
  redis.call('ZREM', KEYS[2], ARGV[1])
  redis.call('ZREM', KEYS[3], ARGV[1])
  redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
  redis.call('PEXPIRE', KEYS[1], keyTtl)
  return {1, held + 1, 0}
end
if ARGV[6] == '1' then
  if not redis.call('ZSCORE', KEYS[2], ARGV[1]) then redis.call('ZADD', KEYS[2], now, ARGV[1]) end
  redis.call('ZADD', KEYS[3], now, ARGV[1])
  redis.call('PEXPIRE', KEYS[2], keyTtl)
  redis.call('PEXPIRE', KEYS[3], keyTtl)
end
return {0, held, ahead + 1}`,
    run: (s, [H, Q, S], argv) => {
      const [token, limitS, leaseS, staleS, keyTtlS, enqueue] = argv;
      const now = s.now();
      const limit = tonumber(limitS);
      const keyTtl = String(Math.trunc(tonumber(keyTtlS)));
      s.zRemRangeByScore(H, '-inf', String(now));
      for (const w of s.zRangeByScore(S, '-inf', String(now - tonumber(staleS)))) {
        s.zRem(Q, w);
        s.zRem(S, w);
      }
      const held = s.zCard(H);
      const rank = s.zRank(Q, token);
      const ahead = rank === null ? s.zCard(Q) : rank;
      if (held + ahead < limit) {
        s.zRem(Q, token);
        s.zRem(S, token);
        s.zAdd(H, [{ score: now + tonumber(leaseS), value: token }]);
        s.pExpire(H, keyTtl);
        return [1, held + 1, 0];
      }
      if (enqueue === '1') {
        if (s.zScore(Q, token) === null) s.zAdd(Q, [{ score: now, value: token }]);
        s.zAdd(S, [{ score: now, value: token }]);
        s.pExpire(Q, keyTtl);
        s.pExpire(S, keyTtl);
      }
      return [0, held, ahead + 1];
    },
  },
  {
    // coding/verify-container-slots.ts VERIFY_SLOT_RENEW_LUA. ARGV = token, leaseMs, keyTtlMs.
    name: 'verify-slot:renew',
    source: `-- verify-slot:renew
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1`,
    run: (s, [H], [token, leaseS, keyTtlS]) => {
      s.zAdd(H, [{ score: s.now() + tonumber(leaseS), value: token }]);
      s.pExpire(H, String(Math.trunc(tonumber(keyTtlS))));
      return 1;
    },
  },
  {
    // coding/verify-container-slots.ts VERIFY_SLOT_RELEASE_LUA. ARGV = token.
    name: 'verify-slot:release',
    source: `-- verify-slot:release
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
return 1`,
    run: (s, [H, Q, S], [token]) => {
      s.zRem(H, token);
      s.zRem(Q, token);
      s.zRem(S, token);
      return 1;
    },
  },
  {
    // modules/digby/confirm-pending.ts CLEAR_IF_ID_MATCHES_LUA. ARGV = expectedId.
    name: 'confirm-pending:clear-if-id-matches',
    source: "local raw = redis.call('get', KEYS[1]); if not raw then return 0 end; local ok, obj = pcall(cjson.decode, raw); if ok and type(obj) == 'table' and obj.id == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    run: (s, [key], [expectedId]) => {
      const raw = s.get(key);
      if (!raw) return 0;
      try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.id === expectedId) {
          return s.del(key);
        }
      } catch { /* non-JSON value — match Lua pcall(cjson.decode) returning ok=false */ }
      return 0;
    },
  },
  {
    // modules/digby/chat-agent/chat-busy.ts REFRESH_IF_OWNER_LUA.
    // ARGV = owner value, createIfAbsent ('1'|'0'), ttlSec.
    // Returns 1 on owner TTL refresh, 2 on NX re-acquire of absent key, 0 on mismatch/denied.
    name: 'chat-busy:refresh-if-owner',
    source: "local v = redis.call('get', KEYS[1]); if v == ARGV[1] then redis.call('set', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3])); return 1 elseif not v and ARGV[2] == '1' then if redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[3])) then return 2 end end; return 0",
    run: (s, [key], [token, createIfAbsent, ttlS]) => {
      const v = s.luaGet(key);
      const ttl = Math.trunc(tonumber(ttlS));
      if (v === token) {
        s.set(key, token, { EX: ttl });
        return 1;
      }
      if (v === null && createIfAbsent === '1') {
        return s.set(key, token, { NX: true, EX: ttl }) === 'OK' ? 2 : 0;
      }
      return 0;
    },
  },
  {
    // modules/digby/chat-agent/chat-busy.ts GET_DEL_LUA.
    name: 'chat-busy:get-del',
    source: "local v = redis.call('get', KEYS[1]); if v then redis.call('del', KEYS[1]) end; return v",
    run: (s, [key]) => {
      const v = s.luaGet(key);
      if (v !== null) s.del([key]);
      return v;
    },
  },
  {
    // modules/digby/chat-agent/chat-busy.ts TAKE_STOP_IF_MATCH_LUA. ARGV = expectedToken.
    name: 'chat-busy:take-stop-if-match',
    source: "local v = redis.call('get', KEYS[1]); if not v then return 0 end; if v == ARGV[1] or v == '*' or v == '1' or ARGV[1] == '' then redis.call('del', KEYS[1]); return 1 else return 0 end",
    run: (s, [key], [expectedToken]) => {
      const v = s.luaGet(key);
      if (v === null) return 0;
      if (v === expectedToken || v === '*' || v === '1' || expectedToken === '') {
        s.del([key]);
        return 1;
      }
      return 0;
    },
  },
  {
    // modules/digby/chat-agent/run-event-mirror.ts MIRROR_PUSH_IF_GEN_LUA.
    // KEYS = listKey, genKey; ARGV = marker, payload, maxEvents, ttlSec.
    name: 'run-event-mirror:push-if-gen',
    source: "local cur = redis.call('get', KEYS[2]); if cur and cur ~= ARGV[1] then return 0 end; if not cur then redis.call('set', KEYS[2], ARGV[1], 'EX', tonumber(ARGV[4])) end; redis.call('rpush', KEYS[1], ARGV[2]); redis.call('ltrim', KEYS[1], -tonumber(ARGV[3]), -1); redis.call('expire', KEYS[1], tonumber(ARGV[4])); return 1",
    run: (s, [listKey, genKey], [marker, payload, maxS, ttlS]) => {
      const cur = s.luaGet(genKey);
      if (cur !== null && cur !== marker) return 0;
      const ttl = Math.trunc(tonumber(ttlS));
      if (cur === null) s.set(genKey, marker, { EX: ttl });
      s.rPush(listKey, payload);
      s.lTrim(listKey, -Math.trunc(tonumber(maxS)), -1);
      s.expire(listKey, ttl);
      return 1;
    },
  },
  {
    // modules/digby/coding/session-run-lock.ts REFRESH_LOCK_LUA. ARGV = token, ttlSec.
    name: 'session-run-lock:refresh',
    source: "local cur = redis.call('GET', KEYS[1]); if not cur then redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2])); return {'reacquired'} end; if cur == ARGV[1] then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])); return {'refreshed'} end; return {'mismatch', cur}",
    run: (s, [key], [token, ttlS]) => {
      const cur = s.luaGet(key);
      const ttl = Math.trunc(tonumber(ttlS));
      if (cur === null) {
        s.set(key, token, { EX: ttl });
        return ['reacquired'];
      }
      if (cur === token) {
        s.expire(key, ttl);
        return ['refreshed'];
      }
      return ['mismatch', cur];
    },
  },
  {
    // modules/digby/coding/session-run-lock.ts RELEASE_LOCK_LUA. ARGV = token.
    name: 'session-run-lock:release',
    source: "local cur = redis.call('GET', KEYS[1]); if not cur then return {'missing'} end; if cur == ARGV[1] then redis.call('DEL', KEYS[1]); return {'released'} end; return {'mismatch', cur}",
    run: (s, [key], [token]) => {
      const cur = s.luaGet(key);
      if (cur === null) return ['missing'];
      if (cur === token) {
        s.del([key]);
        return ['released'];
      }
      return ['mismatch', cur];
    },
  },
  {
    // modules/digby/coding/session-run-lock.ts TAKE_CANCEL_LUA. ARGV = expectedRunId ('' = any).
    name: 'session-run-lock:take-cancel',
    source: "local v = redis.call('GET', KEYS[1]); if not v then return nil end; if (not ARGV[1]) or ARGV[1] == '' or v == ARGV[1] or v == '1' or v == '*' then redis.call('DEL', KEYS[1]); return v end; return nil",
    run: (s, [key], [expected]) => {
      const v = s.luaGet(key);
      if (v === null) return null;
      if (!expected || v === expected || v === '1' || v === '*') {
        s.del([key]);
        return v;
      }
      return null;
    },
  },
];

const LUA_BY_SOURCE = new Map(LUA_SCRIPTS.map((sc) => [normalizeLua(sc.source), sc]));

/** name → normalized source, for the coverage guard and the tests. */
export const MEMORY_LUA_SCRIPTS: ReadonlyMap<string, string> = new Map(LUA_SCRIPTS.map((sc) => [sc.name, normalizeLua(sc.source)]));

/** The registered script a Lua source matches, or null (the store refuses it). */
export function luaScriptName(src: string): string | null {
  return LUA_BY_SOURCE.get(normalizeLua(src))?.name ?? null;
}

function evalScript(s: MemoryRedisStore, script: unknown, opts?: { keys?: unknown[]; arguments?: unknown[] }): unknown {
  const sc = LUA_BY_SOURCE.get(normalizeLua(str(script)));
  if (!sc) throw err('NOSCRIPT memory store: this Lua script has no TS reimplementation (add it to MEMORY_LUA_SCRIPTS in config/redis-memory.ts)');
  const keys = (opts?.keys ?? []).map(str);
  const argv = (opts?.arguments ?? []).map(str);
  return sc.run(s, keys, argv);
}

// ── the client ──────────────────────────────────────────────────────────────

type CommandImpl = (s: MemoryRedisStore, ...args: any[]) => unknown;

/** Data commands — callable on the client and inside multi(). Names are node-redis' camelCase methods. */
const COMMANDS = {
  get: (s: MemoryRedisStore, key: unknown) => s.get(key),
  set: (s: MemoryRedisStore, key: unknown, value: unknown, opts?: Record<string, unknown>) => s.set(key, value, opts),
  setEx: (s: MemoryRedisStore, key: unknown, seconds: unknown, value: unknown) => s.setEx(key, seconds, value),
  getDel: (s: MemoryRedisStore, key: unknown) => s.getDel(key),
  incr: (s: MemoryRedisStore, key: unknown) => s.incr(key),
  incrBy: (s: MemoryRedisStore, key: unknown, by: unknown) => s.incrByCmd(key, by),
  decr: (s: MemoryRedisStore, key: unknown) => s.decr(key),
  strLen: (s: MemoryRedisStore, key: unknown) => s.strLen(key),
  mGet: (s: MemoryRedisStore, keys: unknown) => s.mGet(keys),
  del: (s: MemoryRedisStore, keys: unknown) => s.del(keys),
  exists: (s: MemoryRedisStore, keys: unknown) => s.exists(keys),
  expire: (s: MemoryRedisStore, key: unknown, seconds: unknown, mode?: unknown) => s.expire(key, seconds, mode),
  pExpire: (s: MemoryRedisStore, key: unknown, ms: unknown, mode?: unknown) => s.pExpire(key, ms, mode),
  ttl: (s: MemoryRedisStore, key: unknown) => s.ttl(key),
  pTTL: (s: MemoryRedisStore, key: unknown) => s.pTTL(key),
  scan: (s: MemoryRedisStore, cursor: unknown, opts?: { MATCH?: string; COUNT?: number; TYPE?: string }) => s.scan(cursor, opts),
  rPush: (s: MemoryRedisStore, key: unknown, elements: unknown) => s.rPush(key, elements),
  lPush: (s: MemoryRedisStore, key: unknown, elements: unknown) => s.lPush(key, elements),
  lPop: (s: MemoryRedisStore, key: unknown) => s.lPop(key),
  lRange: (s: MemoryRedisStore, key: unknown, start: unknown, stop: unknown) => s.lRange(key, start, stop),
  lTrim: (s: MemoryRedisStore, key: unknown, start: unknown, stop: unknown) => s.lTrim(key, start, stop),
  lRem: (s: MemoryRedisStore, key: unknown, count: unknown, element: unknown) => s.lRem(key, count, element),
  lLen: (s: MemoryRedisStore, key: unknown) => s.lLen(key),
  sAdd: (s: MemoryRedisStore, key: unknown, members: unknown) => s.sAdd(key, members),
  sRem: (s: MemoryRedisStore, key: unknown, members: unknown) => s.sRem(key, members),
  sMembers: (s: MemoryRedisStore, key: unknown) => s.sMembers(key),
  sCard: (s: MemoryRedisStore, key: unknown) => s.sCard(key),
  zAdd: (s: MemoryRedisStore, key: unknown, members: unknown, opts?: Record<string, unknown>) => s.zAdd(key, members, opts),
  zCard: (s: MemoryRedisStore, key: unknown) => s.zCard(key),
  zRange: (s: MemoryRedisStore, key: unknown, min: unknown, max: unknown, opts?: Record<string, unknown>) => s.zRange(key, min, max, opts),
  zRemRangeByScore: (s: MemoryRedisStore, key: unknown, min: unknown, max: unknown) => s.zRemRangeByScore(key, min, max),
  hSet: (s: MemoryRedisStore, key: unknown, a: unknown, b?: unknown) => s.hSet(key, a, b),
  hGetAll: (s: MemoryRedisStore, key: unknown) => s.hGetAll(key),
  hDel: (s: MemoryRedisStore, key: unknown, fields: unknown) => s.hDel(key, fields),
  eval: (s: MemoryRedisStore, script: unknown, opts?: { keys?: unknown[]; arguments?: unknown[] }) => evalScript(s, script, opts),
  publish: (s: MemoryRedisStore, channel: unknown, message: unknown) => s.pubsub.publish(str(channel), str(message)),
} satisfies Record<string, CommandImpl>;

type Commands = typeof COMMANDS;
type DropFirst<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
type CommandName = keyof Commands;

/** The data-command half of the client API, typed from the implementations. */
export type MemoryRedisCommands = {
  [K in CommandName]: (...args: DropFirst<Parameters<Commands[K]>>) => Promise<ReturnType<Commands[K]>>;
};
export type MemoryRedisMultiCommands = {
  [K in CommandName]: (...args: DropFirst<Parameters<Commands[K]>>) => MemoryRedisMulti;
};

/** Client-level methods (not queued in MULTI). */
export const MEMORY_REDIS_CLIENT_METHODS = [
  'connect', 'quit', 'disconnect', 'duplicate', 'multi', 'exec', 'watch', 'unwatch', 'ping',
  'subscribe', 'pSubscribe', 'unsubscribe', 'pUnsubscribe', 'scanIterator',
] as const;

/** Every data command the store implements (node-redis camelCase names). */
export const MEMORY_REDIS_COMMANDS: readonly string[] = Object.keys(COMMANDS);

/** Everything a caller may call on the memory client (the coverage guard checks backend/src against this). */
export const MEMORY_REDIS_METHODS: ReadonlySet<string> = new Set<string>([...MEMORY_REDIS_COMMANDS, ...MEMORY_REDIS_CLIENT_METHODS]);

export interface MemoryRedisMulti extends MemoryRedisMultiCommands {
  exec(): Promise<unknown[]>;
}

class MemoryMultiImpl {
  private queue: Array<{ name: CommandName; args: unknown[] }> = [];
  constructor(private readonly client: MemoryRedisClient) {}
  push(name: CommandName, args: unknown[]): this {
    this.queue.push({ name, args });
    return this;
  }
  async exec(): Promise<unknown[]> {
    return this.client.execQueued(this.queue.splice(0));
  }
}
for (const name of MEMORY_REDIS_COMMANDS as CommandName[]) {
  Object.defineProperty(MemoryMultiImpl.prototype, name, {
    value: function (this: MemoryMultiImpl, ...args: unknown[]) { return this.push(name, args); },
  });
}

export class MemoryRedisClient extends EventEmitter {
  /** Marker (isMemoryRedisClient). */
  readonly isMemoryStore = true;
  private open = false;
  private watched = new Map<string, number>();

  constructor(readonly store: MemoryRedisStore) {
    super();
  }

  get isOpen(): boolean { return this.open; }
  get isReady(): boolean { return this.open; }

  async connect(): Promise<this> {
    if (this.open) throw new Error('Socket already opened');
    this.open = true;
    this.emit('connect');
    this.emit('ready');
    return this;
  }

  async quit(): Promise<string> {
    if (!this.open) throw new ClientClosedError();
    this.close();
    return 'OK';
  }

  async disconnect(): Promise<void> {
    if (!this.open) throw new ClientClosedError();
    this.close();
  }

  private close(): void {
    this.open = false;
    this.clearWatch();
    this.store.pubsub.remove('channel', this);
    this.store.pubsub.remove('pattern', this);
    this.emit('end');
  }

  /** A new, unconnected client on the same keyspace (its own WATCH state / subscriber mode). */
  duplicate(): MemoryRedisClient & MemoryRedisCommands {
    return new MemoryRedisClient(this.store) as MemoryRedisClient & MemoryRedisCommands;
  }

  private inSubscriberMode(): boolean {
    return this.store.pubsub.countFor(this) > 0;
  }

  /** Run one data command with node-redis' closed-client / subscriber-mode refusals. */
  run(name: CommandName, args: unknown[]): Promise<unknown> {
    if (!this.open) return Promise.reject(new ClientClosedError());
    if (this.inSubscriberMode()) {
      return Promise.reject(err(`ERR Can't execute '${name.toLowerCase()}': only (P|S)SUBSCRIBE / (P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context`));
    }
    try {
      return Promise.resolve((COMMANDS[name] as CommandImpl)(this.store, ...args));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  async ping(message?: string): Promise<string> {
    if (!this.open) throw new ClientClosedError();
    return message === undefined ? 'PONG' : str(message);
  }

  async watch(keys: unknown): Promise<string> {
    if (!this.open) throw new ClientClosedError();
    for (const k of (Array.isArray(keys) ? keys : [keys]).map(str)) {
      if (!this.watched.has(k)) this.watched.set(k, this.store.watchKey(k));
    }
    return 'OK';
  }

  async unwatch(): Promise<string> {
    if (!this.open) throw new ClientClosedError();
    this.clearWatch();
    return 'OK';
  }

  private clearWatch(): void {
    for (const k of this.watched.keys()) this.store.unwatchKey(k);
    this.watched.clear();
  }

  multi(): MemoryRedisMulti {
    return new MemoryMultiImpl(this) as unknown as MemoryRedisMulti;
  }

  /** EXEC: WatchError when a watched key changed; otherwise run all, MultiErrorReply if any failed. */
  async execQueued(queue: Array<{ name: CommandName; args: unknown[] }>): Promise<unknown[]> {
    if (!this.open) throw new ClientClosedError();
    const dirty = [...this.watched].some(([k, v]) => this.store.version(k) !== v);
    this.clearWatch();
    if (dirty) throw new WatchError();
    const replies: unknown[] = [];
    const errorIndexes: number[] = [];
    queue.forEach(({ name, args }, i) => {
      try {
        replies.push((COMMANDS[name] as CommandImpl)(this.store, ...args));
      } catch (e) {
        if (!(e instanceof ErrorReply)) throw e;
        replies.push(e);
        errorIndexes.push(i);
      }
    });
    if (errorIndexes.length) throw new MultiErrorReply(replies as any, errorIndexes);
    return replies;
  }

  async *scanIterator(opts?: { MATCH?: string; COUNT?: number; TYPE?: string }): AsyncIterableIterator<string> {
    let cursor = 0;
    do {
      const page = (await this.run('scan', [cursor, opts])) as { cursor: number; keys: string[] };
      cursor = page.cursor;
      for (const k of page.keys) yield k;
    } while (cursor !== 0);
  }

  private async sub(kind: 'channel' | 'pattern', names: unknown, listener: PubSubListener, bufferMode?: boolean): Promise<void> {
    if (!this.open) throw new ClientClosedError();
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    for (const n of (Array.isArray(names) ? names : [names]).map(str)) {
      this.store.pubsub.add(kind, n, this, { fn: listener, buffer: !!bufferMode });
    }
  }

  private async unsub(kind: 'channel' | 'pattern', names?: unknown, listener?: PubSubListener): Promise<void> {
    if (!this.open) throw new ClientClosedError();
    const list = names === undefined ? undefined : (Array.isArray(names) ? names : [names]).map(str);
    this.store.pubsub.remove(kind, this, list, listener);
  }

  subscribe(channels: unknown, listener: PubSubListener, bufferMode?: boolean): Promise<void> {
    return this.sub('channel', channels, listener, bufferMode);
  }
  pSubscribe(patterns: unknown, listener: PubSubListener, bufferMode?: boolean): Promise<void> {
    return this.sub('pattern', patterns, listener, bufferMode);
  }
  unsubscribe(channels?: unknown, listener?: PubSubListener): Promise<void> {
    return this.unsub('channel', channels, listener);
  }
  pUnsubscribe(patterns?: unknown, listener?: PubSubListener): Promise<void> {
    return this.unsub('pattern', patterns, listener);
  }
}
for (const name of MEMORY_REDIS_COMMANDS as CommandName[]) {
  Object.defineProperty(MemoryRedisClient.prototype, name, {
    value: function (this: MemoryRedisClient, ...args: unknown[]) { return this.run(name, args); },
  });
}

export type MemoryRedisClientApi = MemoryRedisClient & MemoryRedisCommands;

/** A fresh store + its first client (unconnected, like createClient()). */
export function createMemoryRedisClient(opts: MemoryRedisStoreOptions = {}): MemoryRedisClientApi {
  return new MemoryRedisClient(new MemoryRedisStore(opts)) as MemoryRedisClientApi;
}

export function isMemoryRedisClient(x: unknown): x is MemoryRedisClientApi {
  return !!x && typeof x === 'object' && (x as { isMemoryStore?: unknown }).isMemoryStore === true;
}
