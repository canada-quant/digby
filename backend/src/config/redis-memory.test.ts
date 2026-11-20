/**
 * The in-process Redis (Digby Lite, roadmap SEC-5): every command backend/src
 * calls, in node-redis v4's argument and reply shapes, with Redis' own TTL,
 * type, MULTI/WATCH and pub/sub semantics. Fake timers drive the clock.
 */
import { ClientClosedError, ErrorReply, MultiErrorReply, WatchError } from 'redis';
import { createMemoryRedisClient, globToRegExp, MemoryRedisStore, MemoryRedisClient, type MemoryRedisClientApi } from './redis-memory';

const T0 = new Date('2026-11-20T12:00:00.000Z').getTime();
let c: MemoryRedisClientApi;

beforeEach(async () => {
  jest.useFakeTimers({ now: T0 });
  c = createMemoryRedisClient();
  await c.connect();
});
afterEach(() => {
  c.store.close();
  jest.useRealTimers();
});

const advance = (ms: number) => jest.advanceTimersByTime(ms);

describe('strings', () => {
  it('get / set / overwrite, number values stringified like node-redis SET', async () => {
    expect(await c.get('k')).toBeNull();
    expect(await c.set('k', 'v')).toBe('OK');
    expect(await c.get('k')).toBe('v');
    expect(await c.set('n', 5 as any)).toBe('OK');
    expect(await c.get('n')).toBe('5');
  });

  it('SET NX / XX / GET', async () => {
    expect(await c.set('k', 'a', { NX: true })).toBe('OK');
    expect(await c.set('k', 'b', { NX: true })).toBeNull();
    expect(await c.get('k')).toBe('a');
    expect(await c.set('missing', 'x', { XX: true })).toBeNull();
    expect(await c.exists('missing')).toBe(0);
    expect(await c.set('k', 'c', { XX: true })).toBe('OK');
    expect(await c.set('k', 'd', { GET: true })).toBe('c');
    expect(await c.set('fresh', 'd', { GET: true })).toBeNull();
    expect(await c.get('fresh')).toBe('d');
  });

  it('SET EX / PX set a TTL; a plain SET clears it; KEEPTTL keeps it', async () => {
    await c.set('k', 'v', { EX: 10 });
    expect(await c.ttl('k')).toBe(10);
    await c.set('k', 'v2');
    expect(await c.ttl('k')).toBe(-1);
    await c.set('p', 'v', { PX: 1500 });
    expect(await c.pTTL('p')).toBe(1500);
    advance(400);
    await c.set('p', 'v2', { KEEPTTL: true });
    expect(await c.pTTL('p')).toBe(1100);
    expect(await c.get('p')).toBe('v2');
  });

  it('SET EXAT / PXAT are absolute; a past one leaves no key', async () => {
    await c.set('a', 'v', { EXAT: Math.floor(T0 / 1000) + 30 });
    expect(await c.ttl('a')).toBe(30);
    await c.set('b', 'v', { PXAT: T0 + 250 });
    expect(await c.pTTL('b')).toBe(250);
    await c.set('past', 'v', { PXAT: T0 - 1 });
    expect(await c.exists('past')).toBe(0);
  });

  it('SET refuses a non-positive expire like Redis', async () => {
    await expect(c.set('k', 'v', { EX: 0 })).rejects.toThrow("invalid expire time in 'set' command");
    await expect(c.set('k', 'v', { PX: -5 })).rejects.toBeInstanceOf(ErrorReply);
  });

  it('setEx sets value + TTL and refuses a non-positive TTL', async () => {
    expect(await c.setEx('k', 60, 'v')).toBe('OK');
    expect(await c.get('k')).toBe('v');
    expect(await c.ttl('k')).toBe(60);
    await expect(c.setEx('k', 0, 'v')).rejects.toThrow("invalid expire time in 'setex' command");
  });

  it('getDel returns and deletes', async () => {
    await c.set('k', 'v');
    expect(await c.getDel('k')).toBe('v');
    expect(await c.getDel('k')).toBeNull();
    expect(await c.exists('k')).toBe(0);
  });

  it('incr / decr / incrBy: create at 0, keep the TTL, refuse non-integers and overflow', async () => {
    expect(await c.incr('n')).toBe(1);
    expect(await c.incr('n')).toBe(2);
    expect(await c.decr('n')).toBe(1);
    expect(await c.incrBy('n', 10)).toBe(11);
    expect(await c.incrBy('n', -20)).toBe(-9);
    expect(await c.decr('fresh')).toBe(-1);
    await c.expire('n', 100);
    await c.incr('n');
    expect(await c.ttl('n')).toBe(100);
    await c.set('s', 'abc');
    await expect(c.incr('s')).rejects.toThrow('value is not an integer or out of range');
    await expect(c.incrBy('n', 1.5)).rejects.toThrow('value is not an integer or out of range');
    await c.set('big', '9223372036854775807');
    await expect(c.incr('big')).rejects.toThrow('increment or decrement would overflow');
  });

  it('strLen counts UTF-8 bytes; mGet answers null for missing and non-string keys', async () => {
    await c.set('k', 'héllo');
    expect(await c.strLen('k')).toBe(6);
    expect(await c.strLen('missing')).toBe(0);
    await c.rPush('list', 'x');
    expect(await c.mGet(['k', 'missing', 'list'])).toEqual(['héllo', null, null]);
    await expect(c.mGet([])).rejects.toThrow('wrong number of arguments');
  });
});

describe('keys and TTLs', () => {
  it('del / exists take one key or an array and count', async () => {
    await c.set('a', '1');
    await c.set('b', '2');
    expect(await c.exists(['a', 'b', 'c', 'a'])).toBe(3);
    expect(await c.del(['a', 'c'])).toBe(1);
    expect(await c.del('b')).toBe(1);
    expect(await c.exists('a')).toBe(0);
  });

  it('ttl / pTTL: -2 missing, -1 persistent, TTL rounds to the nearest second', async () => {
    expect(await c.ttl('nope')).toBe(-2);
    expect(await c.pTTL('nope')).toBe(-2);
    await c.set('k', 'v');
    expect(await c.ttl('k')).toBe(-1);
    await c.pExpire('k', 1499);
    expect(await c.ttl('k')).toBe(1);
    await c.pExpire('k', 1500);
    expect(await c.ttl('k')).toBe(2);
  });

  it('a key expires once now passes its expiry (lazy, on access)', async () => {
    await c.set('k', 'v', { EX: 2 });
    advance(2000);
    expect(await c.get('k')).toBe('v'); // now == expiry: Redis keeps it (expired only when now > when)
    advance(1);
    expect(await c.get('k')).toBeNull();
    expect(await c.ttl('k')).toBe(-2);
  });

  it('the background sweep purges expired keys without an access', async () => {
    await c.setEx('k', 1, 'v');
    await c.set('keep', 'v');
    advance(2500);
    expect(c.store.dbSize()).toBe(1);
  });

  it('expire / pExpire answer booleans; a non-positive TTL deletes the key', async () => {
    expect(await c.expire('missing', 10)).toBe(false);
    await c.set('k', 'v');
    expect(await c.expire('k', 10)).toBe(true);
    expect(await c.pExpire('k', 500)).toBe(true);
    expect(await c.pTTL('k')).toBe(500);
    expect(await c.expire('k', 0)).toBe(true);
    expect(await c.exists('k')).toBe(0);
  });

  it('expire modes NX / XX / GT / LT', async () => {
    await c.set('k', 'v');
    expect(await c.expire('k', 100, 'XX')).toBe(false);
    expect(await c.expire('k', 100, 'NX')).toBe(true);
    expect(await c.expire('k', 50, 'NX')).toBe(false);
    expect(await c.ttl('k')).toBe(100);
    expect(await c.expire('k', 50, 'GT')).toBe(false);
    expect(await c.expire('k', 200, 'GT')).toBe(true);
    expect(await c.expire('k', 300, 'LT')).toBe(false);
    expect(await c.expire('k', 20, 'LT')).toBe(true);
    expect(await c.ttl('k')).toBe(20);
    await c.set('p', 'v');
    expect(await c.expire('p', 20, 'GT')).toBe(false); // persistent = infinite TTL
    expect(await c.expire('p', 20, 'LT')).toBe(true);
  });

  it('scan: MATCH globs, TYPE, COUNT pages, cursor 0 at the end', async () => {
    for (let i = 0; i < 25; i++) await c.set(`rl:auth:${i}`, '1');
    await c.set('other', '1');
    await c.rPush('rl:list', 'x');
    const seen: string[] = [];
    let cursor = 0;
    let pages = 0;
    do {
      const page = await c.scan(cursor, { MATCH: 'rl:auth:*', COUNT: 10 });
      cursor = page.cursor;
      seen.push(...page.keys);
      pages++;
    } while (cursor !== 0);
    expect(seen.sort()).toEqual(Array.from({ length: 25 }, (_, i) => `rl:auth:${i}`).sort());
    expect(pages).toBe(3);
    const lists = await c.scan(0, { TYPE: 'list', COUNT: 100 });
    expect(lists).toEqual({ cursor: 0, keys: ['rl:list'] });
  });

  it('scan returns every key that lives through the scan exactly once, despite deletes and inserts', async () => {
    for (let i = 0; i < 30; i++) await c.set(`k${i}`, '1');
    const seen: string[] = [];
    let cursor = 0;
    let round = 0;
    do {
      const page = await c.scan(cursor, { COUNT: 7 });
      cursor = page.cursor;
      seen.push(...page.keys);
      await c.del(`k${round}`); // deletes behind and ahead of the cursor
      await c.set(`new${round}`, '1');
      round++;
    } while (cursor !== 0);
    for (let i = round; i < 30; i++) expect(seen.filter((k) => k === `k${i}`)).toHaveLength(1);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('scanIterator yields keys across pages', async () => {
    for (let i = 0; i < 12; i++) await c.set(`cm:wt-snap:${i}`, 'x');
    await c.set('unrelated', 'x');
    const keys: string[] = [];
    for await (const k of c.scanIterator({ MATCH: 'cm:wt-snap:*', COUNT: 5 })) keys.push(k);
    expect(keys).toHaveLength(12);
  });

  it('globs: ? [abc] [^a] [a-z] and escapes', () => {
    expect(globToRegExp('h?llo').test('hello')).toBe(true);
    expect(globToRegExp('h[ae]llo').test('hallo')).toBe(true);
    expect(globToRegExp('h[^e]llo').test('hello')).toBe(false);
    expect(globToRegExp('h[a-b]llo').test('hbllo')).toBe(true);
    expect(globToRegExp('a\\*b').test('a*b')).toBe(true);
    expect(globToRegExp('a\\*b').test('axb')).toBe(false);
    expect(globToRegExp('x.y').test('xzy')).toBe(false);
  });
});

describe('lists', () => {
  it('rPush / lPush (one or many), lLen, lRange with negative indexes', async () => {
    expect(await c.rPush('l', 'a')).toBe(1);
    expect(await c.rPush('l', ['b', 'c'])).toBe(3);
    expect(await c.lPush('l', ['y', 'z'])).toBe(5); // LPUSH l y z → z y a b c
    expect(await c.lRange('l', 0, -1)).toEqual(['z', 'y', 'a', 'b', 'c']);
    expect(await c.lRange('l', -2, -1)).toEqual(['b', 'c']);
    expect(await c.lRange('l', 3, 100)).toEqual(['b', 'c']);
    expect(await c.lRange('l', 4, 2)).toEqual([]);
    expect(await c.lRange('missing', 0, -1)).toEqual([]);
    expect(await c.lLen('l')).toBe(5);
  });

  it('lPop pops from the head and deletes the emptied key', async () => {
    await c.rPush('l', ['a', 'b']);
    expect(await c.lPop('l')).toBe('a');
    expect(await c.lPop('l')).toBe('b');
    expect(await c.lPop('l')).toBeNull();
    expect(await c.exists('l')).toBe(0);
  });

  it('lTrim keeps the range (and deletes an emptied list)', async () => {
    await c.rPush('l', ['1', '2', '3', '4', '5']);
    expect(await c.lTrim('l', -3, -1)).toBe('OK');
    expect(await c.lRange('l', 0, -1)).toEqual(['3', '4', '5']);
    await c.lTrim('l', 5, 10);
    expect(await c.exists('l')).toBe(0);
  });

  it('lRem: count > 0 from the head, < 0 from the tail, 0 all', async () => {
    await c.rPush('l', ['x', 'a', 'x', 'b', 'x']);
    expect(await c.lRem('l', 1, 'x')).toBe(1);
    expect(await c.lRange('l', 0, -1)).toEqual(['a', 'x', 'b', 'x']);
    expect(await c.lRem('l', -1, 'x')).toBe(1);
    expect(await c.lRange('l', 0, -1)).toEqual(['a', 'x', 'b']);
    await c.rPush('l', ['x', 'x']);
    expect(await c.lRem('l', 0, 'x')).toBe(3);
    expect(await c.lRange('l', 0, -1)).toEqual(['a', 'b']);
  });

  it('a push keeps the list TTL', async () => {
    await c.rPush('l', 'a');
    await c.expire('l', 30);
    await c.rPush('l', 'b');
    expect(await c.ttl('l')).toBe(30);
  });
});

describe('sets, sorted sets, hashes', () => {
  it('sAdd counts new members; sMembers / sCard', async () => {
    expect(await c.sAdd('s', ['a', 'b', 'a'])).toBe(2);
    expect(await c.sAdd('s', 'b')).toBe(0);
    expect((await c.sMembers('s')).sort()).toEqual(['a', 'b']);
    expect(await c.sCard('s')).toBe(2);
    expect(await c.sCard('missing')).toBe(0);
  });

  it('zAdd / zCard / zRange (by index, ordered by score then member) / zRemRangeByScore', async () => {
    expect(await c.zAdd('z', [{ score: 3, value: 'c' }, { score: 1, value: 'b' }, { score: 1, value: 'a' }])).toBe(3);
    expect(await c.zAdd('z', { score: 5, value: 'a' })).toBe(0); // update, not new
    expect(await c.zRange('z', 0, -1)).toEqual(['b', 'c', 'a']);
    expect(await c.zCard('z')).toBe(3);
    expect(await c.zRemRangeByScore('z', 0, 3)).toBe(2);
    expect(await c.zRange('z', 0, -1)).toEqual(['a']);
    await c.zAdd('z', [{ score: 10, value: 'x' }, { score: 20, value: 'y' }]);
    expect(await c.zRemRangeByScore('z', '(5', '+inf')).toBe(2);
    expect(await c.zRemRangeByScore('z', '-inf', '(5')).toBe(0);
    expect(await c.zRemRangeByScore('z', -Infinity, Infinity)).toBe(1);
    expect(await c.exists('z')).toBe(0);
  });

  it('zAdd / zRange options are refused rather than ignored', async () => {
    await expect(c.zAdd('z', { score: 1, value: 'a' }, { NX: true })).rejects.toThrow('not implemented');
    await expect(c.zRange('z', 0, 1, { REV: true })).rejects.toThrow('not implemented');
  });

  it('hSet (field/value, object, Map, flat tuples) / hGetAll (null-prototype record) / hDel', async () => {
    expect(await c.hSet('h', 'f1', 'v1')).toBe(1);
    expect(await c.hSet('h', { f1: 'v1b', f2: 2 } as any)).toBe(1);
    expect(await c.hSet('h', new Map([['f3', 'v3']]) as any)).toBe(1);
    expect(await c.hSet('h', ['f4', 'v4'] as any)).toBe(1);
    const all = await c.hGetAll('h');
    expect(Object.getPrototypeOf(all)).toBeNull();
    expect({ ...all }).toEqual({ f1: 'v1b', f2: '2', f3: 'v3', f4: 'v4' });
    expect(await c.hDel('h', ['f1', 'nope'])).toBe(1);
    expect(await c.hDel('h', 'f2')).toBe(1);
    await c.hDel('h', ['f3', 'f4']);
    expect(await c.exists('h')).toBe(0);
    expect({ ...(await c.hGetAll('h')) }).toEqual({});
  });

  it('WRONGTYPE across types', async () => {
    await c.rPush('l', 'x');
    await expect(c.get('l')).rejects.toThrow('WRONGTYPE');
    await expect(c.sAdd('l', 'x')).rejects.toThrow('WRONGTYPE');
    await expect(c.hSet('l', 'f', 'v')).rejects.toThrow('WRONGTYPE');
    await expect(c.incr('l')).rejects.toThrow('WRONGTYPE');
    expect(await c.set('l', 'now-a-string')).toBe('OK'); // SET overwrites any type
    expect(await c.get('l')).toBe('now-a-string');
  });
});

describe('MULTI / EXEC', () => {
  it('runs in order and returns node-redis-transformed replies (the rate-limit INCR + PTTL shape)', async () => {
    const [hits, ttl] = await c.multi().incr('rl:x').pTTL('rl:x').exec();
    expect(hits).toBe(1);
    expect(ttl).toBe(-1);
    await c.pExpire('rl:x', 60_000);
    const [hits2, ttl2] = await c.multi().incr('rl:x').pTTL('rl:x').exec();
    expect([hits2, ttl2]).toEqual([2, 60_000]);
  });

  it('INCR + EXPIRE NX (the login-lockout shape) never extends the window', async () => {
    const r1 = await c.multi().incr('login:fail').expire('login:fail', 900, 'NX').exec();
    expect(r1).toEqual([1, true]);
    advance(100_000);
    const r2 = await c.multi().incr('login:fail').expire('login:fail', 900, 'NX').exec();
    expect(r2).toEqual([2, false]);
    expect(await c.ttl('login:fail')).toBe(800);
  });

  it('GET + DEL in one transaction (run-control take-once)', async () => {
    await c.set('k', 'v');
    expect(await c.multi().get('k').del('k').exec()).toEqual(['v', 1]);
    expect(await c.multi().get('k').del('k').exec()).toEqual([null, 0]);
  });

  it('a failing command does not stop the others; exec throws MultiErrorReply', async () => {
    await c.rPush('l', 'x');
    const p = c.multi().set('a', '1').incr('l').set('b', '2').exec();
    await expect(p).rejects.toBeInstanceOf(MultiErrorReply);
    const e = (await p.catch((x: unknown) => x)) as MultiErrorReply;
    expect(e.errorIndexes).toEqual([1]);
    expect(e.replies[0]).toBe('OK');
    expect(await c.get('a')).toBe('1');
    expect(await c.get('b')).toBe('2');
  });

  it('an empty transaction answers []', async () => {
    expect(await c.multi().exec()).toEqual([]);
  });
});

describe('WATCH', () => {
  it('unchanged watched key → EXEC runs', async () => {
    await c.set('k', 'v');
    await c.watch('k');
    expect(await c.get('k')).toBe('v');
    expect(await c.multi().set('k', 'w').exec()).toEqual(['OK']);
    expect(await c.get('k')).toBe('w');
  });

  it('another connection writes the watched key → WatchError, nothing applied', async () => {
    const other = c.duplicate();
    await other.connect();
    await c.set('k', 'v');
    await c.watch('k');
    await other.set('k', 'theirs');
    await expect(c.multi().set('k', 'mine').exec()).rejects.toBeInstanceOf(WatchError);
    expect(await c.get('k')).toBe('theirs');
  });

  it('a write by the same connection also invalidates (Redis semantics)', async () => {
    await c.watch('k');
    await c.set('k', 'x');
    await expect(c.multi().get('k').exec()).rejects.toBeInstanceOf(WatchError);
  });

  it('creating, deleting or expiring a watched key invalidates', async () => {
    await c.watch('created');
    await c.duplicate().connect().then((o) => o.set('created', '1'));
    await expect(c.multi().get('created').exec()).rejects.toBeInstanceOf(WatchError);

    await c.set('gone', '1');
    await c.watch('gone');
    await c.del('gone');
    await expect(c.multi().get('gone').exec()).rejects.toBeInstanceOf(WatchError);

    await c.set('ttl', '1', { PX: 100 });
    await c.watch('ttl');
    advance(101);
    await expect(c.multi().get('ttl').exec()).rejects.toBeInstanceOf(WatchError);
  });

  it('EXEC and UNWATCH clear the watch', async () => {
    await c.watch('k');
    await c.multi().get('k').exec();
    await c.set('k', 'later');
    expect(await c.multi().get('k').exec()).toEqual(['later']); // no longer watched
    await c.watch('k');
    await c.unwatch();
    await c.set('k', 'again');
    expect(await c.multi().get('k').exec()).toEqual(['again']);
  });

  it('the spawn-claim reclaim pattern (config/redis.ts): compare-and-set wins once', async () => {
    const reclaim = async (client: MemoryRedisClientApi, expected: string, next: string) => {
      await client.watch('claim');
      const cur = await client.get('claim');
      if (cur !== expected) { await client.unwatch(); return false; }
      try {
        const res = await client.multi().set('claim', next, { EX: 60 }).exec();
        return Array.isArray(res) && res.length > 0;
      } catch (e) {
        if (e instanceof WatchError) return false;
        throw e;
      }
    };
    await c.set('claim', 'stale', { EX: 60 });
    expect(await reclaim(c, 'stale', 'mine')).toBe(true);
    expect(await reclaim(c, 'stale', 'again')).toBe(false);
    expect(await c.get('claim')).toBe('mine');
  });
});

describe('pub/sub', () => {
  it('publish counts receivers and delivers asynchronously; pSubscribe matches globs', async () => {
    const sub = c.duplicate();
    await sub.connect();
    const got: Array<[string, string]> = [];
    await sub.subscribe('chat-events', (m: string, ch: string) => { got.push([ch, m]); });
    const psub = c.duplicate();
    await psub.connect();
    await psub.pSubscribe('reply:*', (m: string, ch: string) => { got.push([ch, m]); });
    expect(await c.publish('chat-events', 'hello')).toBe(1);
    expect(await c.publish('reply:42', 'r')).toBe(1);
    expect(await c.publish('nobody', 'x')).toBe(0);
    expect(got).toEqual([]); // not synchronous
    jest.runOnlyPendingTimers();
    expect(got).toEqual([['chat-events', 'hello'], ['reply:42', 'r']]);
  });

  it('a subscribed connection refuses regular commands; unsubscribe leaves subscriber mode', async () => {
    const sub = c.duplicate();
    await sub.connect();
    const fn = jest.fn();
    await sub.subscribe('ch', fn);
    await expect(sub.get('k')).rejects.toThrow("Can't execute 'get'");
    expect(await sub.ping()).toBe('PONG');
    await sub.unsubscribe('ch');
    expect(await sub.get('k')).toBeNull();
    expect(await c.publish('ch', 'x')).toBe(0);
  });

  it('quit drops the subscriptions; a closed client rejects with ClientClosedError', async () => {
    const sub = c.duplicate();
    await sub.connect();
    await sub.subscribe('ch', jest.fn());
    await sub.quit();
    expect(await c.publish('ch', 'x')).toBe(0);
    await expect(sub.get('k')).rejects.toBeInstanceOf(ClientClosedError);
  });
});

describe('client lifecycle and argument types', () => {
  it('commands before connect() reject with ClientClosedError; a second connect() throws', async () => {
    const fresh = createMemoryRedisClient();
    expect(fresh.isOpen).toBe(false);
    await expect(fresh.get('k')).rejects.toBeInstanceOf(ClientClosedError);
    await fresh.connect();
    expect(fresh.isOpen && fresh.isReady).toBe(true);
    await expect(fresh.connect()).rejects.toThrow('Socket already opened');
    fresh.store.close();
  });

  it('emits connect / ready like node-redis (config/redis.ts logs on connect)', async () => {
    const fresh = createMemoryRedisClient();
    const events: string[] = [];
    fresh.on('connect', () => events.push('connect'));
    fresh.on('ready', () => events.push('ready'));
    await fresh.connect();
    expect(events).toEqual(['connect', 'ready']);
    expect(await fresh.ping()).toBe('PONG');
  });

  it('a duplicate shares the keyspace', async () => {
    const d = c.duplicate();
    await d.connect();
    await c.set('shared', '1');
    expect(await d.get('shared')).toBe('1');
    expect(d).toBeInstanceOf(MemoryRedisClient);
  });

  it('refuses non-string arguments where node-redis does (TypeError: Invalid argument type)', async () => {
    await expect(c.get(undefined as any)).rejects.toThrow('Invalid argument type');
    await expect(c.rPush('l', 5 as any)).rejects.toThrow('Invalid argument type');
    await expect(c.set('k', { a: 1 } as any)).rejects.toThrow('Invalid argument type');
    // numbers where node-redis stringifies them first are fine
    expect(await c.setEx('k', 10, 'v')).toBe('OK');
    expect(await c.lRange('k2', 0, -1)).toEqual([]);
  });
});

describe('memory cap', () => {
  it('evicts the least recently used keys past maxMemoryBytes (allkeys-lru)', async () => {
    const small = new MemoryRedisClient(new MemoryRedisStore({ maxMemoryBytes: 50_000 })) as MemoryRedisClientApi;
    await small.connect();
    await small.set('hot', 'x');
    for (let i = 0; i < 100; i++) {
      await small.set(`cold:${i}`, 'y'.repeat(500));
      advance(1);
      if (i % 10 === 0) await small.get('hot'); // keep it recently used
    }
    advance(1000); // the sweep runs
    const left = small.store.dbSize();
    expect(left).toBeLessThan(101);
    expect(await small.get('hot')).toBe('x');
    expect(await small.exists('cold:0')).toBe(0);
    expect(await small.exists('cold:99')).toBe(1);
    small.store.close();
  });
});
