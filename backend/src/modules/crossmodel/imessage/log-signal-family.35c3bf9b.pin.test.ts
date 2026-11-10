/**
 * REPLAY — ticket 35c3bf9b (log-signal family bba09037), 2026-11-10.
 *
 * THE DEFECT THIS REPLAYS. One line in the brokered-session store carried TWO
 * defects, and the hourly log-signal sweep filed them as one 67-rows/24h class:
 *
 *   try { (await log()).warn('brokered-session: could not read grant', e); } catch { … }
 *
 *  1. SPLAT — the Error was passed as a winston SPLAT argument, so
 *     `winston.format.splat()` formatted it INTO the message. Prod rows read
 *     `brokered-session: could not read grant loadBrokeredSession timed out
 *     after 750ms`: two sentences fused, which is diagnostic gibberish, AND
 *     every meta key was destroyed — including `source`, so the transport fell
 *     back to the stack frame and the row's source became the compiled path
 *     `/app/dist/modules/crossmodel/imessage/brokered-session.store.js:130:49`.
 *     A compiled line number as `source` makes the fingerprint meaningless and
 *     unmatchable against the source tree. (Same trap utils/log-level.ts
 *     documents for logExternal — family 5ae52ca3.)
 *  2. NO COALESCING — the call sits on the RELAY POLL path, so a Redis wedge
 *     (the D4 750 ms timeout firing, which is designed) wrote one warn PER
 *     POLL. Measured prod timestamps come in bursts seconds apart
 *     (03:01:13 / 02:56:15 / 01:32:42 / 01:32:38 / 23:28:44 / 23:26:30) with
 *     1–2 quiet hours between: a few short wedges, each flooding the table.
 *
 * WHAT IS PINNED HERE:
 *   1. the FIRST failure of an episode is a persisted warn (the degradation is
 *      still visible and still files);
 *   2. repeats inside the same episode are demoted to info and carry the
 *      coalesced count — so an outage produces a bounded heartbeat, never a
 *      per-poll flood, and never silence;
 *   3. the episode re-arms after GRANT_WARN_EPISODE_MS of quiet;
 *   4. the emit is OBJECT-form with an explicit `source`, so the tag survives a
 *      printf token and the row is greppable by name rather than by a compiled
 *      line number;
 *   5. RECALL: the failure is still a fail-CLOSED read (null = "no session"),
 *      which is the security-relevant half — a store we cannot read must never
 *      authorize anything.
 */

const kv = new Map<string, string>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
    setEx: jest.fn(async (k: string, _s: number, v: string) => { kv.set(k, v); return 'OK'; }),
    set: jest.fn(async (k: string, v: string) => { kv.set(k, v); return 'OK'; }),
    del: jest.fn(async (k: string) => (kv.delete(k) ? 1 : 0)),
  },
}));

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() },
}));

import {
  GRANT_WARN_EPISODE_MS,
  shouldWarnGrantFailure,
  __resetGrantWarnCoalescingForTests,
  loadBrokeredSession,
} from './brokered-session.store';

const logger = require('../../../utils/logger').default;

beforeEach(() => {
  __resetGrantWarnCoalescingForTests();
  kv.clear();
  jest.clearAllMocks();
});

describe('35c3bf9b — shouldWarnGrantFailure coalesces a poll-path flood into one episode', () => {
  it('the FIRST failure warns; repeats in the same episode do not, and count', () => {
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_000)).toEqual({ warn: true, suppressed: 0 });
    // 67 rows in 24h were bursts of these — every one used to be a warn.
    expect(shouldWarnGrantFailure('loadBrokeredSession', 2_000)).toEqual({ warn: false, suppressed: 1 });
    expect(shouldWarnGrantFailure('loadBrokeredSession', 3_000)).toEqual({ warn: false, suppressed: 2 });
    expect(shouldWarnGrantFailure('loadBrokeredSession', 4_000)).toEqual({ warn: false, suppressed: 3 });
  });

  it('the episode re-arms after the quiet window — a sustained outage still heartbeats', () => {
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_000).warn).toBe(true);
    expect(shouldWarnGrantFailure('loadBrokeredSession', 2_000).warn).toBe(false);
    // Just inside the window: still the same episode.
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_000 + GRANT_WARN_EPISODE_MS - 1).warn).toBe(false);
    // Past it: a new episode announces, and reports what it swallowed.
    const rearmed = shouldWarnGrantFailure('loadBrokeredSession', 1_000 + GRANT_WARN_EPISODE_MS);
    expect(rearmed.warn).toBe(true);
    expect(rearmed.suppressed).toBe(2); // the two demoted repeats
    // …and the counter resets for the new episode.
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_001 + GRANT_WARN_EPISODE_MS)).toEqual({ warn: false, suppressed: 1 });
  });

  it('operations are coalesced INDEPENDENTLY (a read flood cannot mute a persist failure)', () => {
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_000).warn).toBe(true);
    expect(shouldWarnGrantFailure('loadBrokeredSession', 1_500).warn).toBe(false);
    // A DIFFERENT operation still gets its own first warn.
    expect(shouldWarnGrantFailure('createBrokeredSession', 1_600).warn).toBe(true);
  });
});

describe('35c3bf9b — the emit itself is object-form, sourced, and fail-closed', () => {
  it('a store failure emits ONE warn with an explicit source and the error in the MESSAGE', async () => {
    // Force the read to throw (no `get` on the mock client for this key).
    const redis = require('../../../config/redis').default;
    const realGet = redis.get;
    redis.get = jest.fn(async () => { throw new Error('loadBrokeredSession timed out after 750ms'); });
    try {
      const out = await loadBrokeredSession('agent-abcdef123456');
      // RECALL / SECURITY: an unreadable store reads as NO SESSION — fail closed.
      expect(out).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message, meta] = (logger.warn as jest.Mock).mock.calls[0];
      // The diagnostic is IN the message, not splatted in from an Error object…
      expect(message).toContain('timed out after 750ms');
      expect(message).toContain('loadBrokeredSession');
      // …and the meta is an OBJECT carrying the source explicitly, so the row
      // is greppable by name and NOT by a compiled `dist/...js:130:49` frame.
      expect(meta).toMatchObject({ source: 'brokered-session', operation: 'loadBrokeredSession' });
      expect(typeof meta).toBe('object');
    } finally {
      redis.get = realGet;
    }
  });

  it('a second failure inside the episode is demoted to info, not dropped', async () => {
    const redis = require('../../../config/redis').default;
    const realGet = redis.get;
    redis.get = jest.fn(async () => { throw new Error('loadBrokeredSession timed out after 750ms'); });
    try {
      await loadBrokeredSession('agent-1');
      await loadBrokeredSession('agent-1');
      expect(logger.warn).toHaveBeenCalledTimes(1);  // the episode announced once
      expect(logger.info).toHaveBeenCalledTimes(1);  // the repeat is still recorded
      expect((logger.info as jest.Mock).mock.calls[0][0]).toContain('1 further failure(s) coalesced');
    } finally {
      redis.get = realGet;
    }
  });

  it('a HEALTHY store emits nothing at all (the coalescer cannot invent noise)', async () => {
    kv.set('imsg:brokered:agent-ok', JSON.stringify({ nope: true }));
    await loadBrokeredSession('agent-ok');
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('a PRINTF TOKEN in the store error cannot splat the meta away (review F7)', async () => {
    // winston's splat transform scans the MESSAGE for %[scdjifoO%]. A node-redis
    // error like "ERR wrong number of arguments for 'get' command" arriving with
    // a %s in it would consume the meta object on a two-arg call and destroy
    // source/operation again — the exact defect this ticket closes. The fix
    // escapes the interpolated detail, so the row stays sourced.
    const redis = require('../../../config/redis').default;
    const realGet = redis.get;
    redis.get = jest.fn(async () => { throw new Error("ERR wrong number of arguments for %s command (key chat:pending:100%)"); });
    try {
      expect(await loadBrokeredSession('agent-1')).toBeNull();
      const [message, meta] = (logger.warn as jest.Mock).mock.calls[0];
      // The raw token is neutralised in the message…
      expect(message).toContain('%%s');
      expect(message).toContain('100%%');
      // …and the meta object SURVIVED (this is the assertion that fails pre-fix).
      expect(meta).toMatchObject({ source: 'brokered-session', operation: 'loadBrokeredSession' });
    } finally {
      redis.get = realGet;
    }
  });
});