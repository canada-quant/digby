/**
 * The Lua scripts backend/src ships, as the in-process store runs them (TS
 * reimplementations in redis-memory.ts), checked against what Redis does with
 * the same script. The shipped text is matched quote- and whitespace-
 * insensitively; redis-memory.coverage.test.ts proves every Lua literal in
 * backend/src is one of these.
 */
import { ErrorReply } from 'redis';
import { createMemoryRedisClient, luaScriptName, MEMORY_LUA_SCRIPTS, normalizeLua, type MemoryRedisClientApi } from './redis-memory';

const T0 = new Date('2026-10-09T19:20:00Z').getTime();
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

const script = (name: string): string => {
  const s = MEMORY_LUA_SCRIPTS.get(name);
  if (!s) throw new Error(`no script ${name}`);
  return s;
};
const run = (name: string, keys: string[], args: string[]) => c.eval(script(name), { keys, arguments: args });

// The exact literals as the code ships them (both quote styles occur).
const PROJECT_LOCK_RELEASE = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
const TICKET_DISPATCH_RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const PROJECT_LOCK_REFRESH = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';

describe('script matching', () => {
  it('matches the shipped literals regardless of quote style / spacing', () => {
    expect(luaScriptName(PROJECT_LOCK_RELEASE)).toBe('release-if-owner');
    expect(luaScriptName(TICKET_DISPATCH_RELEASE)).toBe('release-if-owner');
    expect(luaScriptName(`  ${PROJECT_LOCK_REFRESH.replace(/ /g, '\n  ')}  `)).toBe('refresh-if-owner');
    expect(normalizeLua('a  "b"\n c')).toBe("a 'b' c");
  });

  it('refuses a script it has no TS reimplementation for (callers fail open on the error)', async () => {
    await expect(c.eval("return redis.call('flushall')", { keys: [], arguments: [] })).rejects.toBeInstanceOf(ErrorReply);
    await expect(c.eval("return redis.call('flushall')", { keys: [], arguments: [] })).rejects.toThrow('no TS reimplementation');
  });
});

describe('release-if-owner (project-lock, use-lock, ticket-dispatch drain lock)', () => {
  it('deletes the key only while it still holds our token → 1', async () => {
    await c.set('lock', 'tok-A', { NX: true, PX: 60_000 });
    expect(await c.eval(PROJECT_LOCK_RELEASE, { keys: ['lock'], arguments: ['tok-A'] })).toBe(1);
    expect(await c.exists('lock')).toBe(0);
  });

  it('a stale holder (lock expired and re-acquired by another) touches nothing → 0', async () => {
    await c.set('lock', 'tok-B');
    expect(await c.eval(TICKET_DISPATCH_RELEASE, { keys: ['lock'], arguments: ['tok-A'] })).toBe(0);
    expect(await c.get('lock')).toBe('tok-B');
  });

  it('a missing key → 0 (Lua nil ~= the token)', async () => {
    expect(await c.eval(PROJECT_LOCK_RELEASE, { keys: ['nope'], arguments: ['tok'] })).toBe(0);
  });

  it('a non-string key raises WRONGTYPE from the inner GET, as the script would', async () => {
    await c.rPush('lock', 'x');
    await expect(c.eval(PROJECT_LOCK_RELEASE, { keys: ['lock'], arguments: ['x'] })).rejects.toThrow('WRONGTYPE');
  });
});

describe('refresh-if-owner (project-lock heartbeat)', () => {
  it('re-arms the TTL only for the holder → 1', async () => {
    await c.set('lock', 'tok', { PX: 60_000 });
    jest.advanceTimersByTime(50_000);
    expect(await c.pTTL('lock')).toBe(10_000);
    expect(await c.eval(PROJECT_LOCK_REFRESH, { keys: ['lock'], arguments: ['tok', '60000'] })).toBe(1);
    expect(await c.pTTL('lock')).toBe(60_000);
  });

  it('another holder / no key → 0, TTL untouched', async () => {
    await c.set('lock', 'other', { PX: 5_000 });
    expect(await c.eval(PROJECT_LOCK_REFRESH, { keys: ['lock'], arguments: ['tok', '60000'] })).toBe(0);
    expect(await c.pTTL('lock')).toBe(5_000);
    expect(await c.eval(PROJECT_LOCK_REFRESH, { keys: ['gone'], arguments: ['tok', '60000'] })).toBe(0);
  });

  it('the lock expires when the holder stops refreshing', async () => {
    await c.set('lock', 'tok', { NX: true, PX: 60_000 });
    jest.advanceTimersByTime(60_001);
    expect(await c.set('lock', 'next', { NX: true, PX: 60_000 })).toBe('OK');
  });
});

// ── verify-container-slots: the cross-process verify semaphore ───────────────
const KEYS = ['verify-slots:{box}:holders', 'verify-slots:{box}:queue', 'verify-slots:{box}:seen'];
const [H, Q, S] = KEYS;
const LEASE = 120_000;
const STALE = 30_000;
const KEY_TTL = 3_600_000;
const acquire = (token: string, limit: number, enqueue = true, lease = LEASE, stale = STALE, keyTtl = KEY_TTL) =>
  run('verify-slot:acquire', KEYS, [token, String(limit), String(lease), String(stale), String(keyTtl), enqueue ? '1' : '0']);
const renew = (token: string, lease = LEASE, keyTtl = KEY_TTL) => run('verify-slot:renew', KEYS, [token, String(lease), String(keyTtl)]);
const release = (token: string) => run('verify-slot:release', KEYS, [token]);

describe('verify-slot scripts', () => {
  it('admits up to the limit: {1, holders, 0}; holders get now+lease; the key TTL is set', async () => {
    expect(await acquire('a', 2)).toEqual([1, 1, 0]);
    expect(await acquire('b', 2)).toEqual([1, 2, 0]);
    expect(await c.zRange(H, 0, -1)).toEqual(['a', 'b']);
    expect(c.store.zScore(H, 'a')).toBe(T0 + LEASE);
    expect(await c.pTTL(H)).toBe(KEY_TTL);
  });

  it('past the limit a waiter queues: {0, held, position}; the line is FIFO by arrival', async () => {
    await acquire('a', 1);
    expect(await acquire('w1', 1)).toEqual([0, 1, 1]);
    jest.advanceTimersByTime(10);
    expect(await acquire('w2', 1)).toEqual([0, 1, 2]);
    expect(await acquire('w1', 1)).toEqual([0, 1, 1]); // re-poll keeps its place (ZSCORE guard: arrival not reset)
    expect(c.store.zScore(Q, 'w1')).toBe(T0);
    expect(await c.pTTL(Q)).toBe(KEY_TTL);
    expect(await c.pTTL(S)).toBe(KEY_TTL);
  });

  it('enqueue=0 polls without joining the line', async () => {
    await acquire('a', 1);
    expect(await acquire('peek', 1, false)).toEqual([0, 1, 1]);
    expect(await c.exists(Q)).toBe(0);
  });

  it('release frees the slot and the head of the line is admitted next', async () => {
    await acquire('a', 1);
    await acquire('w1', 1);
    await acquire('w2', 1);
    expect(await release('a')).toBe(1);
    expect(await acquire('w2', 1)).toEqual([0, 0, 2]); // w1 is ahead: held 0 + ahead 1 = 1, not < 1
    expect(await acquire('w1', 1)).toEqual([1, 1, 0]);
    expect(await c.zRange(Q, 0, -1)).toEqual(['w2']);
  });

  it('an expired lease no longer counts (ZREMRANGEBYSCORE -inf now is inclusive)', async () => {
    await acquire('a', 1, true, 1_000);
    jest.advanceTimersByTime(999);
    expect(await acquire('b', 1)).toEqual([0, 1, 1]);
    jest.advanceTimersByTime(1); // now == a's lease expiry → pruned
    expect(await acquire('b', 1)).toEqual([1, 1, 0]);
  });

  it('a waiter that stops polling is dropped after waiterStaleMs', async () => {
    await acquire('a', 1);
    await acquire('ghost', 1);
    jest.advanceTimersByTime(5_000);
    await acquire('w', 1);
    expect(await c.zRange(Q, 0, -1)).toEqual(['ghost', 'w']);
    jest.advanceTimersByTime(STALE - 5_000); // ghost last seen exactly STALE ago → stale (inclusive)
    expect(await acquire('w', 1)).toEqual([0, 1, 1]);
    expect(await c.zRange(Q, 0, -1)).toEqual(['w']);
  });

  it('renew re-asserts the lease unconditionally (even after it lapsed)', async () => {
    await acquire('a', 1, true, 1_000);
    jest.advanceTimersByTime(5_000);
    expect(await renew('a')).toBe(1);
    expect(c.store.zScore(H, 'a')).toBe(T0 + 5_000 + LEASE);
    expect(await acquire('b', 1)).toEqual([0, 1, 1]);
  });

  it('the three keys expire with their key TTL when nothing touches them', async () => {
    await acquire('a', 1, true, LEASE, STALE, 10_000);
    await acquire('w', 1, true, LEASE, STALE, 10_000);
    jest.advanceTimersByTime(10_001);
    expect(await c.exists(KEYS)).toBe(0);
  });

  // Differential check against the oracle verify-container-slots.test.ts uses
  // (its FakeSlotRedis — "the scripts themselves were run against a real Lua
  // interpreter — fakeredis + lupa — when written"), copied verbatim in shape:
  // a long pseudo-random run of acquire / renew / release with the clock moving
  // must give identical replies and identical holders / line.
  it('matches the validated oracle over a long random schedule', async () => {
    class Oracle {
      z = new Map<string, Map<string, number>>();
      zset(k: string) { let m = this.z.get(k); if (!m) { m = new Map(); this.z.set(k, m); } return m; }
      eval(kind: string, a: string[]): unknown {
        const now = Date.now();
        const [Hz, Qz, Sz] = KEYS.map((k) => this.zset(k));
        if (kind === 'acquire') {
          const [token, limit, lease, stale, , enqueue] = a;
          for (const [m, s] of [...Hz]) if (s <= now) Hz.delete(m);
          for (const [m, s] of [...Sz]) if (s <= now - Number(stale)) { Qz.delete(m); Sz.delete(m); }
          const held = Hz.size;
          const line = [...Qz.entries()].sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1)).map((e) => e[0]);
          let ahead = line.indexOf(token);
          if (ahead < 0) ahead = line.length;
          if (held + ahead < Number(limit)) { Qz.delete(token); Sz.delete(token); Hz.set(token, now + Number(lease)); return [1, held + 1, 0]; }
          if (enqueue === '1') { if (!Qz.has(token)) Qz.set(token, now); Sz.set(token, now); }
          return [0, held, ahead + 1];
        }
        if (kind === 'renew') { Hz.set(a[0], now + Number(a[1])); return 1; }
        Hz.delete(a[0]); Qz.delete(a[0]); Sz.delete(a[0]); return 1;
      }
    }
    const oracle = new Oracle();
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    const tokens = ['t0', 't1', 't2', 't3', 't4', 't5'];
    for (let step = 0; step < 600; step++) {
      jest.advanceTimersByTime(rnd(4) === 0 ? rnd(40_000) : rnd(3)); // includes same-millisecond ties
      const token = tokens[rnd(tokens.length)];
      const op = rnd(10);
      const limit = 1 + rnd(3);
      const lease = String(5_000 + rnd(60_000));
      if (op < 6) {
        const args = [token, String(limit), lease, String(STALE), String(KEY_TTL), rnd(5) === 0 ? '0' : '1'];
        expect([step, await run('verify-slot:acquire', KEYS, args)]).toEqual([step, oracle.eval('acquire', args)]);
      } else if (op < 8) {
        const args = [token, lease, String(KEY_TTL)];
        expect(await run('verify-slot:renew', KEYS, args)).toEqual(oracle.eval('renew', args));
      } else {
        expect(await run('verify-slot:release', KEYS, [token])).toEqual(oracle.eval('release', [token]));
      }
      for (const k of KEYS) {
        const mine = new Map(c.store.zRangeByScore(k, '-inf', '+inf').map((m) => [m, c.store.zScore(k, m)]));
        expect([step, k, [...mine].sort()]).toEqual([step, k, [...oracle.zset(k)].sort()]);
      }
    }
  });
});

describe('chat-busy:refresh-if-owner and session-run-lock:take-cancel scripts', () => {
  it('chat-busy:refresh-if-owner refreshes owner TTL (1), NX re-acquires absent key when ARGV[2]=="1" (2), refuses foreign owner or ARGV[2]=="0" (0)', async () => {
    await c.set('cm:liverun:c1', 'tok-A', { EX: 10 });
    expect(await run('chat-busy:refresh-if-owner', ['cm:liverun:c1'], ['tok-A', '1', '60'])).toBe(1);
    expect(await c.ttl('cm:liverun:c1')).toBe(60);

    // Foreign owner is never overwritten
    expect(await run('chat-busy:refresh-if-owner', ['cm:liverun:c1'], ['tok-B', '1', '60'])).toBe(0);
    expect(await c.get('cm:liverun:c1')).toBe('tok-A');

    // Absent key: ARGV[2]=='0' refuses, ARGV[2]=='1' re-acquires via NX (return 2)
    await c.del('cm:liverun:c1');
    expect(await run('chat-busy:refresh-if-owner', ['cm:liverun:c1'], ['tok-A', '0', '60'])).toBe(0);
    expect(await c.get('cm:liverun:c1')).toBeNull();
    expect(await run('chat-busy:refresh-if-owner', ['cm:liverun:c1'], ['tok-A', '1', '60'])).toBe(2);
    expect(await c.get('cm:liverun:c1')).toBe('tok-A');
    expect(await c.ttl('cm:liverun:c1')).toBe(60);
  });

  it('session-run-lock:take-cancel matches empty expected (any), matching runId, or legacy "1"/"*" while refusing mismatched runId', async () => {
    // Mismatched runId must NOT consume or delete
    await c.set('coding:session:cancel:s1', 'run-A', { EX: 600 });
    expect(await run('session-run-lock:take-cancel', ['coding:session:cancel:s1'], ['run-B'])).toBeNull();
    expect(await c.get('coding:session:cancel:s1')).toBe('run-A');

    // Matching runId consumes and deletes
    expect(await run('session-run-lock:take-cancel', ['coding:session:cancel:s1'], ['run-A'])).toBe('run-A');
    expect(await c.get('coding:session:cancel:s1')).toBeNull();

    // Legacy '1' matches any expected runId
    await c.set('coding:session:cancel:s1', '1', { EX: 600 });
    expect(await run('session-run-lock:take-cancel', ['coding:session:cancel:s1'], ['run-Z'])).toBe('1');
    expect(await c.get('coding:session:cancel:s1')).toBeNull();

    // Empty expected consumes any value (old-worker / bare run-cancel key)
    await c.set('coding:run:cancel:run-X', '1', { EX: 600 });
    expect(await run('session-run-lock:take-cancel', ['coding:run:cancel:run-X'], [''])).toBe('1');
    expect(await c.get('coding:run:cancel:run-X')).toBeNull();
  });
});
