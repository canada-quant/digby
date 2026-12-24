/**
 * Ticket 1298647f — steady-state heap pressure relief replay (backend-heap-oom).
 *
 * Replay pin for the mid-run recurrence rows that fell OUTSIDE the original early-start
 * valve window (ticket c47ab94b): `memory_high_water` recorded peaks long after process
 * start with `activeRuns 0`, e.g.
 *
 *   rss 2428 MB  heapUsed 2110  heapTotal 2236  uptimeMin 449
 *   rss 2386 MB  heapUsed 2085  heapTotal 2213  uptimeMin  72
 *
 * The early-start rows (uptimeMin ~9, heapUsed 2098/2047 MB) were relieved by the
 * early-start valve (heapUsed 2098 → 220 and 2047 → 183). The uptimeMin-449 and
 * uptimeMin-72 rows were NOT: the valve disarmed for good once the first 10 minutes
 * elapsed (`if (uptimeMs() > windowMs) stop()`), so a mid-run heapUsed of 2085–2110 MB —
 * ~450 MB below the 2560 MB `--max-old-space-size` limit — went unrelieved.
 *
 * Fix replayed here: the valve samples for the whole process lifetime with two bars —
 * 1.2 GiB inside the first 10 min, 1.8 GiB at any later uptime — and a rolling-hour cap
 * of 3 forced GCs (30 s cooldown) instead of a lifetime cap, so a mid-run climb is
 * relieved while a genuinely live heap still cannot hammer the stop-the-world GC.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { loopMetric: { createMany: jest.fn(), findMany: jest.fn() } },
}));

import {
  startHeapPressureRelief,
  HEAP_PRESSURE_RELIEF_THRESHOLD_MB,
  HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB,
  HEAP_PRESSURE_RELIEF_WINDOW_MS,
  HEAP_PRESSURE_RELIEF_COOLDOWN_MS,
  HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS,
  HEAP_PRESSURE_RELIEF_MAX_GC,
} from './heap-pressure-relief';

const MB = 1024 * 1024;
const V8_HEAP_LIMIT_MB = 2_560; // --max-old-space-size=2560 (backend container)

const sample = (heapUsedMb: number, rssMb = heapUsedMb + 300) => ({
  heapUsedBytes: heapUsedMb * MB,
  rssBytes: rssMb * MB,
});

describe('ticket 1298647f — steady-state heap pressure relief replays the mid-run high-water rows', () => {
  it('steady bar sits between the early bar and the 2560 MB limit with ~760 MB of headroom', () => {
    expect(HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB).toBe(1_800);
    expect(HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB).toBeGreaterThan(HEAP_PRESSURE_RELIEF_THRESHOLD_MB);
    expect(V8_HEAP_LIMIT_MB - HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB).toBe(760);
    // Both observed mid-run heapUsed values are above the steady bar.
    expect(2_110).toBeGreaterThan(HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB);
    expect(2_085).toBeGreaterThan(HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB);
  });

  it('replays the uptimeMin 449 row (heapUsed 2110 MB) — valve now forces a full GC', () => {
    const gc = jest.fn();
    const rows: any[] = [];
    let heap = 2_110;
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: () => { gc(); heap = 198; }, // the post-GC live heap is ~192-200 MB
      sample: () => sample(heap, 2_428),
      uptimeMs: () => 449 * 60_000,
      now: () => 1_798_063_503_865,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('heap_pressure_relief');
    expect(rows[0].value).toBe(2_110);
    expect(rows[0].meta.heapUsedMbBefore).toBe(2_110);
    expect(rows[0].meta.heapUsedMbAfter).toBe(198);
    expect(rows[0].meta.phase).toBe('steady');
    expect(rows[0].meta.uptimeMin).toBe(449);
    expect(rows[0].meta.call).toBe(1);
    expect(rows[0].meta.callsInBudget).toBe(1);
    expect(rows[0].meta.maxCalls).toBe(3);
    expect(rows[0].meta.budgetWindowMin).toBe(60);
    // heap is back to ~198 MB — the next tick does nothing
    expect(w.tick()).toBe(false);
    expect(gc).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('replays the uptimeMin 72 row (heapUsed 2085 MB) — valve now forces a full GC', () => {
    const gc = jest.fn();
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(2_085, 2_386),
      uptimeMs: () => 72 * 60_000,
      now: () => 1_798_272_529_778,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBe(2_085);
    expect(rows[0].meta.phase).toBe('steady');
    expect(rows[0].meta.uptimeMin).toBe(72);
    w.stop();
  });

  it('replays the early-start rows at the 1.2 GiB bar', () => {
    const cases: Array<{ uptimeMin: number; heapUsedMb: number }> = [
      { uptimeMin: 5, heapUsedMb: 2_054 },
      { uptimeMin: 9, heapUsedMb: 2_098 }, // relieved 2098 → 220 by the early-start valve
      { uptimeMin: 9, heapUsedMb: 2_047 }, // relieved 2047 → 183 by the early-start valve
    ];
    for (const c of cases) {
      const gc = jest.fn();
      const rows: any[] = [];
      const w = startHeapPressureRelief({
        intervalMs: 60_000,
        gc,
        sample: () => sample(c.heapUsedMb),
        uptimeMs: () => c.uptimeMin * 60_000,
        record: (i) => rows.push(i),
      })!;
      expect(gc).toHaveBeenCalledTimes(1);
      expect(rows[0].meta.phase).toBe('early');
      expect(rows[0].meta.heapUsedMbBefore).toBe(c.heapUsedMb);
      w.stop();
    }
  });

  it('uses the 1.2 GiB bar up to the exact end of the early window, then the 1.8 GiB bar', () => {
    // At the window boundary a 1.5 GiB heap still triggers the early-start bar.
    const earlyGc = jest.fn();
    const early = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: earlyGc,
      sample: () => sample(1_500),
      uptimeMs: () => HEAP_PRESSURE_RELIEF_WINDOW_MS,
      record: () => {},
    })!;
    expect(earlyGc).toHaveBeenCalledTimes(1);
    early.stop();

    // One millisecond later 1.5 GiB is below the steady-state bar → no GC.
    const steadyGc = jest.fn();
    const steady = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: steadyGc,
      sample: () => sample(1_500),
      uptimeMs: () => HEAP_PRESSURE_RELIEF_WINDOW_MS + 1,
      record: () => { throw new Error('must not record'); },
    })!;
    expect(steadyGc).not.toHaveBeenCalled();
    expect(steady.tick()).toBe(false);
    steady.stop();
  });

  it('does not fire just under the 1.8 GiB steady bar, and fires at it', () => {
    const under = jest.fn();
    const w1 = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: under,
      sample: () => sample(1_799),
      uptimeMs: () => 120 * 60_000,
      record: () => { throw new Error('must not record'); },
    })!;
    expect(under).not.toHaveBeenCalled();
    w1.stop();

    const at = jest.fn();
    const w2 = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: at,
      sample: () => sample(1_800),
      uptimeMs: () => 120 * 60_000,
      record: () => {},
    })!;
    expect(at).toHaveBeenCalledTimes(1);
    w2.stop();
  });

  it('bounds steady-state forced GCs to 3 per rolling hour, 30 s apart, then recovers', () => {
    let now = 10_000_000;
    const gc = jest.fn();
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(2_100), // genuinely live high heap — the GC does not lower it
      uptimeMs: () => 449 * 60_000,
      now: () => now,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1); // immediate pass
    expect(w.tick()).toBe(false); // 30 s cooldown
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(true);
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(true);
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(false); // 3/rolling hour exhausted — bounded, never hammers GC
    expect(gc).toHaveBeenCalledTimes(HEAP_PRESSURE_RELIEF_MAX_GC);
    expect(rows).toHaveLength(HEAP_PRESSURE_RELIEF_MAX_GC);
    expect(rows[rows.length - 1].meta.callsInBudget).toBe(HEAP_PRESSURE_RELIEF_MAX_GC);
    // Once the oldest forced GC ages out of the rolling window, the valve may fire again.
    now += HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS;
    expect(w.tick()).toBe(true);
    expect(gc).toHaveBeenCalledTimes(HEAP_PRESSURE_RELIEF_MAX_GC + 1);
    expect(rows[rows.length - 1].meta.call).toBe(HEAP_PRESSURE_RELIEF_MAX_GC + 1);
    w.stop();
  });

  it('stays a no-op without --expose-gc or under PRODUCT_WATCH_DISABLED=1', () => {
    const g = globalThis as { gc?: unknown };
    const prev = g.gc;
    const prevDisabled = process.env.PRODUCT_WATCH_DISABLED;
    try {
      delete g.gc;
      expect(startHeapPressureRelief({ intervalMs: 60_000, record: () => { throw new Error('must not record'); } })).toBeNull();
      process.env.PRODUCT_WATCH_DISABLED = '1';
      expect(
        startHeapPressureRelief({
          intervalMs: 60_000,
          gc: () => { throw new Error('must not gc'); },
          record: () => { throw new Error('must not record'); },
        }),
      ).toBeNull();
    } finally {
      if (prev === undefined) delete g.gc;
      else g.gc = prev;
      if (prevDisabled === undefined) delete process.env.PRODUCT_WATCH_DISABLED;
      else process.env.PRODUCT_WATCH_DISABLED = prevDisabled;
    }
  });
});
