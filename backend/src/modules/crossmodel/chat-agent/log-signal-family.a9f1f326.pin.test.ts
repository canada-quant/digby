/**
 * REPLAY — ticket a9f1f326 (log-signal family bba09037), 2026-11-10.
 *
 * THE DEFECT THIS REPLAYS. The queued-message drain bound has two legs:
 * `noteDrainAttempt` counts attempts, and past `MAX_DRAIN_ATTEMPTS` (3)
 * `tripDrainCooldown` puts the row in a quiet window. The pre-fix trip did:
 *
 *     localDrainLedger.set(id, { until: Date.now() + DRAIN_COOLDOWN_MS });  // fixed 60s
 *     await redisClient.del(drainAttemptKey(id));                            // counter reset
 *
 * Both counters reset, so a row that can NEVER be delivered (its persist fails
 * deterministically) re-earned 3 fresh run-starts, tripped again, and re-emitted
 * the SAME `exceeded 3 immediate deliveries` warn on EVERY 60 s cycle. Nothing
 * carried the trip count across the cooldown, so a level-triggered condition was
 * logged as if it were a fresh incident each cycle.
 *
 * MEASURED IN PRODUCTION (the ticket's own rows, re-read this run):
 *   — ONE queue row, cmw9qxzf5000101mee7cvseo3 for chat 1519e0ee-6067-417a-b1e8-
 *     25194f1fd64d, produced 64 warn rows in 24 h at 2–4 minute spacing. Every
 *     row's message was byte-identical, which is the proof it was ONE stuck row
 *     re-announcing, not 64 distinct deliveries failing.
 *
 * WHAT IS PINNED HERE:
 *   1. the window ESCALATES per consecutive trip (60 s → 2 m → 4 m …) and is
 *      capped, so a poisoned row costs ~1 run-start per 30 min, not per minute;
 *   2. only the FIRST trip announces itself (`announce: true`); later trips are
 *      reported to the caller as `announce: false` so the emit site can log the
 *      steady state at info instead of warn — the recurrence the sweep filed;
 *   3. the escalation is remembered ACROSS cooldowns (the pre-fix bug was that
 *      `isDrainCoolingDown` deletes the ledger entry on expiry, so history kept
 *      in that entry would be wiped exactly when it was needed);
 *   4. a CONSUMED row resets the escalation, so a transient fault still heals
 *      without operator action and announces itself once when it next fails;
 *   5. detection is NOT blunted — the row is still never dropped, and the bound
 *      still trips at the same MAX_DRAIN_ATTEMPTS.
 *
 * NOTE ON SCOPE: this file does NOT re-test `drainChatQueue`'s drop/consume
 * paths (message-queue.merge1-killwindow.test.ts owns those) nor the sweep's
 * own filing behaviour (log-signal-sweep.service.test.ts).
 */

const redisStore = new Map<string, string>();
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    incr: jest.fn(async (k: string) => {
      const n = Number(redisStore.get(k) ?? 0) + 1;
      redisStore.set(k, String(n));
      return n;
    }),
    expire: jest.fn(async () => 1),
    del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
  },
}));
// config/database boots config/env (parseEnv `process.exit(1)`s in a bare test
// env and reds the whole worker). message-queue.service imports it at module
// load, so the boundary has to be mocked even though these cases never touch a
// row — the same guard the sibling queue suites use.
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));

import {
  MAX_DRAIN_ATTEMPTS,
  isDrainCoolingDown,
  noteDrainAttempt,
  tripDrainCooldown,
  __resetDrainAttemptLedgerForTests,
} from './message-queue.service';

beforeEach(() => {
  __resetDrainAttemptLedgerForTests();
  redisStore.clear();
  jest.clearAllMocks();
});

/** Drive one full cycle: 3 counted attempts (each starts a run) then the trip. */
async function exhaustAndTrip(id: string) {
  let n = 0;
  for (let i = 0; i < MAX_DRAIN_ATTEMPTS; i++) n = await noteDrainAttempt(id);
  // The 4th note is what drains past the bound in the real caller; the bound is
  // `> MAX_DRAIN_ATTEMPTS`, so the trip follows it.
  n = await noteDrainAttempt(id);
  expect(n).toBeGreaterThan(MAX_DRAIN_ATTEMPTS);
  return tripDrainCooldown(id);
}

describe('a9f1f326 — the drain cooldown ESCALATES instead of re-announcing every minute', () => {
  it('the FIRST trip cools for 60s and announces; it is the only trip that does', async () => {
    const trip = await exhaustAndTrip('row-1');
    expect(trip.trips).toBe(1);
    expect(trip.cooldownMs).toBe(60_000);
    expect(trip.announce).toBe(true);
    expect(isDrainCoolingDown('row-1')).toBe(true);
  });

  it('consecutive trips double the window and STOP announcing — the ticket\'s recurrence', async () => {
    // Each cycle is what the pre-fix code did every ~2-4 min forever. The
    // escalation is the fix: the window grows, and only trip 1 is a warn.
    const windows: number[] = [];
    const announced: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      const trip = await exhaustAndTrip('row-1');
      windows.push(trip.cooldownMs);
      announced.push(trip.announce);
    }
    // 60s, 2m, 4m, 8m, 16m, then pinned at the 30m ceiling.
    expect(windows).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000]);
    // ONLY the first trip is a warn-class announcement; every later one is
    // steady state. Pre-fix this array was [true,true,true,true,true,true].
    expect(announced).toEqual([true, false, false, false, false, false]);
  });

  it('the window is CAPPED — it never grows without bound', async () => {
    for (let i = 0; i < 20; i++) {
      const trip = await exhaustAndTrip('row-cap');
      expect(trip.cooldownMs).toBeLessThanOrEqual(30 * 60_000);
    }
    const last = await tripDrainCooldown('row-cap');
    expect(last.cooldownMs).toBe(30 * 60_000);
  });

  it('escalation SURVIVES a cooldown expiring (the pre-fix history-loss bug)', async () => {
    // The ledger entry is deleted when the window lapses; escalation state must
    // live elsewhere or every cycle would restart at 60s and re-announce.
    const first = await exhaustAndTrip('row-2');
    expect(first.announce).toBe(true);
    // Simulate the window lapsing: isDrainCoolingDown is what clears it.
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + first.cooldownMs + 1;
      expect(isDrainCoolingDown('row-2')).toBe(false); // entry pruned
      const second = await exhaustAndTrip('row-2');
      expect(second.trips).toBe(2);
      expect(second.cooldownMs).toBe(120_000);
      expect(second.announce).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  it('RECALL: the bound still trips at the same MAX_DRAIN_ATTEMPTS — detection is not blunted', async () => {
    // A row must never start an unbounded number of runs. The count leg is
    // unchanged by this fix.
    let n = 0;
    for (let i = 0; i < MAX_DRAIN_ATTEMPTS; i++) {
      n = await noteDrainAttempt('row-3');
      expect(n).toBeLessThanOrEqual(MAX_DRAIN_ATTEMPTS);
    }
    n = await noteDrainAttempt('row-3');
    expect(n).toBe(MAX_DRAIN_ATTEMPTS + 1);
    // And the row is still never DROPPED — it is only made quiet.
    await tripDrainCooldown('row-3');
    expect(isDrainCoolingDown('row-3')).toBe(true);
  });

  it('a COOLED row is not "cooling down" once the window passes (it retries, never dies)', async () => {
    const trip = await exhaustAndTrip('row-4');
    const realNow = Date.now;
    try {
      // HALF the window, not window−1ms: `until` was stamped from a REAL clock
      // read inside the trip, so a 1 ms margin makes the assertion race the wall
      // clock (measured by adversarial review: ~5% flake, `Expected: true
      // Received: false`). Any margin well inside the window is deterministic.
      Date.now = () => realNow() + Math.floor(trip.cooldownMs / 2);
      expect(isDrainCoolingDown('row-4')).toBe(true);
      Date.now = () => realNow() + trip.cooldownMs * 2;
      expect(isDrainCoolingDown('row-4')).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });
});