/**
 * PIN — ticket f4a1e285 seam 3 (2026-12-04): the empty-burst /
 * non-consecutive-FBTIMEOUT audit. The incident measured 10 FBTIMEOUT
 * (no first byte, 90 s on the dashscope-plan pay-as-you-go leg) + 4 empty
 * responses in 6 h on chat_orchestrator with breakerHolds: 0 — this file
 * pins that ZERO as the DESIGNED outcome, not a defect: the seat breaker
 * (d2fc5c52) quarantines only strictly-consecutive HARD failures, an empty
 * response is not a hard failure (the chat layer's own empty-retry and
 * finalize lanes own it), and a flapping PAYG leg (timeout, one good turn,
 * empty, timeout…) stays in rotation by design. Bending this (counting
 * non-consecutive failures or empties) would collide with the in-flight
 * fdd7796f work (budget-clamped first-byte cuts excluded from the breaker)
 * and shrink the effective seat pool during a slow-provider window; the
 * responsiveness mitigation is budget-clamped first-byte waits, the
 * storm-count mitigation is this ticket's seams 1–2.
 *
 * Deliberately NOT pinned: the `FBTIMEOUT (clamped at N ms)` class — that
 * seam is owned by lane 280f3658 / ticket fdd7796f.
 */

jest.mock('../../crossmodel/memory/context-store', () => {
  const _store = new Map<string, unknown>();
  return {
    __esModule: true,
    storeGet: jest.fn(async (ns: string[], key: string) => _store.get(ns.join('/') + '::' + key) ?? null),
    storePut: jest.fn(async (ns: string[], key: string, value: unknown) => { _store.set(ns.join('/') + '::' + key, value); }),
    storeListNamespace: jest.fn(async () => [] as Array<{ key: string; value: unknown }>),
    __resetBreakerStoreForTests: () => { _store.clear(); },
  };
});

import { isSeatBreakerHardFailure, noteSeatBreakerFailure, noteSeatBreakerSuccess, seatBreakerConsult } from './seat-breaker';
const { __resetBreakerStoreForTests } = jest.requireMock('../../crossmodel/memory/context-store');

const ROLE = 'chat_orchestrator';
const SPEC = 'dashscope-plan:deepseek-v4.1-flash-1017';
const FB = 'FBTIMEOUT (no first byte)';

beforeEach(() => {
  __resetBreakerStoreForTests();
  delete process.env.SEAT_BREAKER_THRESHOLD;
});

describe('f4a1e285 seam 3 — empty / non-consecutive FBTIMEOUT classes and the breaker (audit pin)', () => {
  it('an EMPTY response is not hard-failure evidence: the breaker is never fed one, directly or classified', async () => {
    // leadSeatHttpFailure never words an empty response (the chat layer's
    // firstIsEmpty / no-tool retry and the finalize empty lanes own it), so
    // the breaker input for an empty turn is null / absent.
    expect(isSeatBreakerHardFailure(null)).toBe(false);
    expect(isSeatBreakerHardFailure(undefined)).toBe(false);
    expect(isSeatBreakerHardFailure('')).toBe(false);
    // And a note with nothing hard in it is a no-op — nothing is even written.
    expect(await noteSeatBreakerFailure(ROLE, SPEC, null)).toBeNull();
    expect(await noteSeatBreakerFailure(ROLE, SPEC, undefined)).toBeNull();
    expect(await seatBreakerConsult(ROLE, SPEC)).toBeNull();
  });

  it('the classes the incident interleaved with the FBTIMEOUTs are not hard: 429, quota shapes, billing, 4xx', () => {
    expect(isSeatBreakerHardFailure('HTTP 429')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 402')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 403')).toBe(false);
    expect(isSeatBreakerHardFailure('HTTP 400')).toBe(false);
    expect(isSeatBreakerHardFailure('billing')).toBe(false);
    // The hard classes (unchanged by this ticket; the clamped sibling is fdd7796f's seam, deliberately unpinned).
    expect(isSeatBreakerHardFailure(FB)).toBe(true);
    expect(isSeatBreakerHardFailure('HTTP 503')).toBe(true);
  });

  it('PIN — the incident shape (10 FBTIMEOUT + 4 empty, never strictly consecutive) holds breakerHolds: 0 BY DESIGN', async () => {
    // The measured 6h window: every hard failure was followed by a healthy
    // turn (the PAYG leg answered, sometimes empty — also not hard) before
    // the next stall. Replay that exact shape for many cycles.
    const t0 = Date.parse('2026-12-04T04:59:51Z');
    let t = t0;
    let last: Awaited<ReturnType<typeof noteSeatBreakerFailure>> = null;
    for (let cycle = 0; cycle < 14; cycle++) {
      t += 60_000 * (cycle % 3) + 1_000; // minutes apart, like the real inter-arrival
      last = await noteSeatBreakerFailure(ROLE, SPEC, FB, t); // a 90 s no-first-byte stall
      // The turn AFTER the stall answered (a healthy PAYG answer, or an empty
      // that is not hard evidence either way) — the streak resets.
      t += 90_000;
      await noteSeatBreakerSuccess(ROLE, SPEC, t);
    }
    // 14 hard failures, never two in a row: the counter holds at 1, no trip.
    expect(last).toMatchObject({ tripped: false, consecutiveHard: 1, trips: 0 });
    expect(await seatBreakerConsult(ROLE, SPEC)).toBeNull(); // breakerHolds: 0 — the audit's answer
  });

  it('contrast — three CONSECUTIVE hard failures DO quarantine (the breaker still owns the dead-primary class)', async () => {
    const t0 = Date.now(); // a real clock: the consult compares the quarantine window against now
    const a = await noteSeatBreakerFailure(ROLE, SPEC, FB, t0);
    const b = await noteSeatBreakerFailure(ROLE, SPEC, 'HTTP 503', t0 + 1);
    const c = await noteSeatBreakerFailure(ROLE, SPEC, FB, t0 + 2);
    expect(a).toMatchObject({ tripped: false, consecutiveHard: 1 });
    expect(b).toMatchObject({ tripped: false, consecutiveHard: 2 });
    expect(c).toMatchObject({ tripped: true, consecutiveHard: 3, trips: 1 });
    const hold = await seatBreakerConsult(ROLE, SPEC, t0 + 3);
    expect(hold).toMatchObject({ consecutiveHard: 3 });
    expect(hold?.until ?? 0).toBeGreaterThan(t0 + 3);
  });
});
