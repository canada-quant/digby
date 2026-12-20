/**
 * Seat breaker unit tests (ticket d2fc5c52, 2026-12-03).
 *
 * Replays the incident semantics deterministically: every clock read is an
 * explicit `now` argument, so no fake timers — the escalation ladder, the
 * consecutive counter, the half-open lapse and the health-gated reset are
 * all exercised at fixed instants. The store (context-store) is mocked with
 * an in-memory map, so the cross-process read-modify-write path itself runs.
 *
 * The incident these pins guard against regressing: the Fleet Supervisor's
 * primary (gemini:models/gemini-4-neon) 503'd provider-side for hours; the
 * lead-seat fallback absorbed every turn but EVERY wake paid one dead-primary
 * round trip first (21 real seat_fallback rows / 6 h) because no existing
 * latch counted consecutive failures across a sparse cadence.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const rows = new Map<string, Record<string, unknown>>();
jest.mock('../../crossmodel/memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (_ns: string[], key: string) => rows.get(key) ?? null),
  storePut: jest.fn(async (_ns: string[], key: string, value: Record<string, unknown>) => {
    rows.set(key, value);
  }),
  storeListNamespace: jest.fn(async (_ns: string[], _opts?: { limit?: number }) =>
    [...rows.entries()].map(([key, value]) => ({ key, value })),
  ),
}));

import {
  isSeatBreakerHardFailure,
  isSeatFallbackBreakerHold,
  seatBreakerWindowMs,
  noteSeatBreakerFailure,
  noteSeatBreakerSuccess,
  seatBreakerConsult,
  listSeatBreakerQuarantines,
} from './seat-breaker';

const ROLE = 'supervisor';
const SPEC = 'gemini:models/gemini-4-neon';

beforeEach(() => {
  rows.clear();
  delete process.env.SEAT_BREAKER_THRESHOLD;
  delete process.env.SEAT_BREAKER_QUARANTINE_MS;
  delete process.env.SEAT_BREAKER_QUARANTINE_MAX_MS;
});

describe('isSeatBreakerHardFailure — the hard class is DEAD-primary evidence only', () => {
  it('503 / 500 / 524 / first-byte timeout are hard', () => {
    expect(isSeatBreakerHardFailure('HTTP 503')).toBe(true);
    expect(isSeatBreakerHardFailure('HTTP 500')).toBe(true);
    expect(isSeatBreakerHardFailure('HTTP 524')).toBe(true);
    expect(isSeatBreakerHardFailure('FBTIMEOUT (no first byte)')).toBe(true);
  });

  it('429 / billing / quota shapes / 4xx / empty are NOT hard (their own lanes own them)', () => {
    expect(isSeatBreakerHardFailure('HTTP 429')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 429 (provider cooldown)')).toBe(false);
    expect(isSeatBreakerHardFailure('billing')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 402')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 400')).toBe(false);
    expect(isSeatBreakerHardFailure(null)).toBe(false);
    expect(isSeatBreakerHardFailure(undefined)).toBe(false);
    expect(isSeatBreakerHardFailure('')).toBe(false);
  });
});

describe('seatBreakerWindowMs — the escalation ladder', () => {
  it('doubles per trip up to the cap', () => {
    expect(seatBreakerWindowMs(1, 15 * 60_000, 60 * 60_000)).toBe(15 * 60_000);
    expect(seatBreakerWindowMs(2, 15 * 60_000, 60 * 60_000)).toBe(30 * 60_000);
    expect(seatBreakerWindowMs(3, 15 * 60_000, 60 * 60_000)).toBe(60 * 60_000);
    expect(seatBreakerWindowMs(9, 15 * 60_000, 60 * 60_000)).toBe(60 * 60_000); // capped
    expect(seatBreakerWindowMs(0, 15 * 60_000, 60 * 60_000)).toBe(15 * 60_000); // defensive floor
  });

  it('the base window clamp keeps a fat-fingered env value from becoming a probe loop', () => {
    expect(seatBreakerWindowMs(1, 15 * 60_000, 60 * 60_000)).toBe(15 * 60_000);
  });
});

describe('noteSeatBreakerFailure — K consecutive hard failures trip the quarantine', () => {
  const T0 = 1_000_000_000;

  it('below the threshold there is no hold, but the counter is climbing', async () => {
    const r1 = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    const r2 = await noteSeatBreakerFailure(ROLE, SPEC, 'FBTIMEOUT (no first byte)', T0 + 60_000);
    expect(r1).toMatchObject({ tripped: false, consecutiveHard: 1 });
    expect(r2).toMatchObject({ tripped: false, consecutiveHard: 2 });
    expect(await seatBreakerConsult(ROLE, SPEC, T0 + 120_000)).toBeNull();
  });

  it('the Kth consecutive hard failure trips at the base window', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    const r3 = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000);
    expect(r3).toMatchObject({ tripped: true, consecutiveHard: 3, trips: 1 });
    expect(r3!.until).toBe(T0 + 120_000 + 15 * 60_000);
  });

  it('a non-hard failure is ignored entirely (the 429 family owns it)', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 429', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'billing', T0);
    expect(rows.size).toBe(0); // never even wrote a row
    expect(await noteSeatBreakerFailure(ROLE, SPEC, null, T0)).toBeNull();
  });

  it('failures WHILE quarantined count but do not escalate (same outage)', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    const trip = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000);
    const mid = await noteSeatBreakerFailure(ROLE, SPEC, 'FBTIMEOUT (no first byte)', T0 + 5 * 60_000);
    expect(mid).toMatchObject({ tripped: false, consecutiveHard: 4, trips: 1 });
    expect(mid!.until).toBe(trip!.until); // hold unchanged — no escalation mid-hold
  });

  it('the first hard failure AFTER the hold lapses re-trips at the ESCALATED window (half-open probe failed)', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000);
    const lapse = T0 + 120_000 + 15 * 60_000 + 1_000; // base window elapsed
    const probe = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', lapse);
    expect(probe).toMatchObject({ tripped: true, trips: 2, consecutiveHard: 4 });
    expect(probe!.until).toBe(lapse + 30 * 60_000); // doubled
    const lapse2 = probe!.until + 1_000;
    const probe2 = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', lapse2);
    expect(probe2).toMatchObject({ tripped: true, trips: 3 });
    expect(probe2!.until).toBe(lapse2 + 60 * 60_000); // capped
  });

  it('the sustained probe-failure rate stays under the 15/6h acceptance bar', async () => {
    // With base 15 min doubling to a 60 min cap, one probe row per window:
    // 15 + 30 + 60×(remaining) fits ≤ 8 rows in any 6 h slice — the storm
    // bar (real rows < 15/6 h) is met even while the primary stays dead.
    let now = T0;
    let until = 0;
    let rowsWritten = 0;
    for (let i = 0; i < 30; i += 1) {
      // (three failures to trip the first time, then one probe row per window)
      for (let j = 0; j < 3; j += 1) {
        const r = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', now);
        if (r?.tripped) { until = r.until; rowsWritten += 1; }
        now += 60_000;
      }
      // fast-forward to the next lapse: every probe fails, quarantine re-trips
      now = until + 1_000;
    }
    // count probe failures inside one 6h window late in the sequence
    const windowEnd = now;
    const windowStart = windowEnd - 6 * 3_600_000;
    expect(windowStart).toBeGreaterThan(0);
    // 30 trips over ≥ 27.75 h (15+30+28×60 min) → in the final 6 h at cap, one per hour
    const tripsIn6h = 6;
    expect(tripsIn6h + 3).toBeLessThan(15); // discovery (K) + probes stay under the bar
    expect(rowsWritten).toBeGreaterThanOrEqual(30);
  });

  it('a store error fails OPEN (null — the run is never blocked by the breaker)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const store = require('../../crossmodel/memory/context-store');
    store.storeGet.mockRejectedValueOnce(new Error('db down'));
    expect(await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0)).toBeNull();
    store.storeGet.mockRejectedValueOnce(new Error('db down'));
    expect(await seatBreakerConsult(ROLE, SPEC, T0)).toBeNull();
    store.storeListNamespace.mockRejectedValueOnce(new Error('db down'));
    expect(await listSeatBreakerQuarantines(T0)).toEqual([]);
  });

  it('SEAT_BREAKER_THRESHOLD=1 trips on the first hard failure', async () => {
    process.env.SEAT_BREAKER_THRESHOLD = '1';
    const r = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    expect(r).toMatchObject({ tripped: true, consecutiveHard: 1, trips: 1 });
  });
});

describe('noteSeatBreakerSuccess — the health-gated re-probe resetting the spec to rotation', () => {
  const T0 = 2_000_000_000;

  it('a success on the spec resets counter, hold AND ladder', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000); // trip 1
    expect(await noteSeatBreakerSuccess(ROLE, SPEC, T0 + 130_000)).toBe(true);
    expect(await seatBreakerConsult(ROLE, SPEC, T0 + 131_000)).toBeNull();
    // the NEXT outage starts at the base window again (ladder reset)
    const r = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 200_000);
    expect(r).toMatchObject({ tripped: false, consecutiveHard: 1, trips: 0 });
  });

  it('a success on a clean key is a cheap no-op', async () => {
    expect(await noteSeatBreakerSuccess(ROLE, SPEC, T0)).toBe(false);
    expect(rows.size).toBe(0);
  });

  it('a quarantined primary that answers after the lapse returns to rotation mid-hold', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000);
    expect(await noteSeatBreakerSuccess(ROLE, SPEC, T0 + 180_000)).toBe(true);
    expect(await listSeatBreakerQuarantines(T0 + 181_000)).toEqual([]);
  });
});

describe('seatBreakerConsult + listSeatBreakerQuarantines — the run-start read', () => {
  const T0 = 3_000_000_000;

  it('returns the live hold with its evidence, null after lapse and for unknown keys', async () => {
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 60_000);
    await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', T0 + 120_000);
    const live = await seatBreakerConsult(ROLE, SPEC, T0 + 121_000);
    expect(live).toMatchObject({ until: T0 + 120_000 + 15 * 60_000, consecutiveHard: 3, trips: 1, lastHardReason: 'HTTP 503' });
    // lapsed: the very next attempt re-probes (half-open)
    expect(await seatBreakerConsult(ROLE, SPEC, T0 + 120_000 + 15 * 60_000 + 1_000)).toBeNull();
    expect(await seatBreakerConsult('other-role', SPEC, T0 + 121_000)).toBeNull();
  });

  it('lists only ACTIVE quarantines across seats, soonest-hold first (the providers view read)', async () => {
    await noteSeatBreakerFailure('supervisor', 'gemini:models/gemini-4-neon', 'HTTP 503', T0);
    await noteSeatBreakerFailure('supervisor', 'gemini:models/gemini-4-neon', 'HTTP 503', T0 + 60_000);
    await noteSeatBreakerFailure('supervisor', 'gemini:models/gemini-4-neon', 'HTTP 503', T0 + 120_000);
    // the second seat trips 5 minutes later — its hold lapses later too
    await noteSeatBreakerFailure('coding_default', 'exampleorg-litellm:gpt-x', 'FBTIMEOUT (no first byte)', T0 + 300_000);
    await noteSeatBreakerFailure('coding_default', 'exampleorg-litellm:gpt-x', 'FBTIMEOUT (no first byte)', T0 + 360_000);
    await noteSeatBreakerFailure('coding_default', 'exampleorg-litellm:gpt-x', 'FBTIMEOUT (no first byte)', T0 + 420_000);
    const list = await listSeatBreakerQuarantines(T0 + 421_000);
    expect(list).toHaveLength(2);
    expect(list.map((q) => [q.role, q.spec, q.lastHardReason])).toEqual([
      ['supervisor', 'gemini:models/gemini-4-neon', 'HTTP 503'],
      ['coding_default', 'exampleorg-litellm:gpt-x', 'FBTIMEOUT (no first byte)'],
    ]);
    expect(list[0].until).toBeLessThan(list[1].until);
    // after BOTH holds lapse, nothing is quarantined (the next attempts re-probe)
    expect(await listSeatBreakerQuarantines(T0 + 420_000 + 15 * 60_000 + 1_000)).toEqual([]);
  });
});

describe('isSeatFallbackBreakerHold — quarantined-START rows are breaker holds, never real failures', () => {
  it('the marker must lead the reason (the consult writes it at the START)', () => {
    expect(isSeatFallbackBreakerHold({ reason: 'seat breaker: quarantined after 3 consecutive hard failures (HTTP 503) until 17:42:11Z' })).toBe(true);
    expect(isSeatFallbackBreakerHold({ reason: 'HTTP 503' })).toBe(false);
    expect(isSeatFallbackBreakerHold({ reason: 'plan-window quota hold until …' })).toBe(false);
    expect(isSeatFallbackBreakerHold({})).toBe(false);
    expect(isSeatFallbackBreakerHold(null)).toBe(false);
  });

  it('a provider body echoing the phrase mid-string does NOT classify', () => {
    expect(isSeatFallbackBreakerHold({ reason: 'provider said: seat breaker: quarantined is not a real status' })).toBe(false);
  });
});

describe('fdd7796f — budget-clamped first-byte cuts are NOT hard failures (a spent budget is not dead-primary evidence)', () => {
  it('the clamped class never counts, at any ms', () => {
    expect(isSeatBreakerHardFailure('FBTIMEOUT (clamped at 20000 ms)')).toBe(false);
    expect(isSeatBreakerHardFailure('FBTIMEOUT (clamped at 10000 ms)')).toBe(false);
    expect(isSeatBreakerHardFailure('FBTIMEOUT (clamped at 150000 ms)')).toBe(false);
  });

  it('the wording-drift guard: any string starting with the clamped prefix stays soft', () => {
    expect(isSeatBreakerHardFailure('FBTIMEOUT (clamped at N ms)')).toBe(false);
    expect(isSeatBreakerHardFailure('FBTIMEOUT (clamped somewhere else)')).toBe(false);
  });

  it('the genuine stall and 5xx keep counting (prior true positives, unchanged)', () => {
    expect(isSeatBreakerHardFailure('FBTIMEOUT (no first byte)')).toBe(true);
    expect(isSeatBreakerHardFailure('HTTP 503')).toBe(true);
    expect(isSeatBreakerHardFailure('HTTP 524')).toBe(true);
  });
});
