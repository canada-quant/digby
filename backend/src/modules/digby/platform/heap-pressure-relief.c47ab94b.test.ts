/**
 * Early-start V8 heap-pressure relief valve pins.
 *
 * Steady-state extension (ticket 1298647f): the valve now samples for the whole
 * process lifetime — 1.2 GiB inside the first 10 min, 1.8 GiB at any later uptime — with a
 * rolling-hour cap of 3 forced GCs (30 s apart); see heap-pressure-relief.1298647f.test.ts
 * for the mid-run high-water replay.
 *
 * Guards: the early-start threshold and window, the rolling budget, the before/after
 * `heap_pressure_relief` loop metric, and the no-op without `global.gc` or with
 * PRODUCT_WATCH_DISABLED=1. The compose pin keeps `--expose-gc` armed alongside the
 * 2560 MB heap cap on self-host backend containers.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// loop-metrics.service imports config/database → config/env, which calls process.exit on a
// test env — mock it (memory-high-water-watch.test.ts pattern).
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { loopMetric: { createMany: jest.fn(), findMany: jest.fn() } },
}));

import * as fs from 'fs';
import * as path from 'path';
import {
  startHeapPressureRelief,
  resolveGlobalGc,
  HEAP_PRESSURE_RELIEF_THRESHOLD_MB,
  HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB,
  HEAP_PRESSURE_RELIEF_MAX_GC,
  HEAP_PRESSURE_RELIEF_COOLDOWN_MS,
  HEAP_PRESSURE_RELIEF_WINDOW_MS,
  HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS,
  HEAP_PRESSURE_RELIEF_INTERVAL_MS,
} from './heap-pressure-relief';

const MB = 1024 * 1024;

const sample = (heapUsedMb: number, rssMb = heapUsedMb + 200) => ({
  heapUsedBytes: heapUsedMb * MB,
  rssBytes: rssMb * MB,
});

describe('ticket c47ab94b — early-start heap pressure relief', () => {
  it('defaults are the documented bounded ones', () => {
    expect(HEAP_PRESSURE_RELIEF_THRESHOLD_MB).toBe(1_200);
    expect(HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB).toBe(1_800);
    expect(HEAP_PRESSURE_RELIEF_MAX_GC).toBe(3);
    expect(HEAP_PRESSURE_RELIEF_COOLDOWN_MS).toBe(30_000);
    expect(HEAP_PRESSURE_RELIEF_WINDOW_MS).toBe(10 * 60_000);
    expect(HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS).toBe(60 * 60_000);
    expect(HEAP_PRESSURE_RELIEF_INTERVAL_MS).toBe(10_000);
  });

  it('resolveGlobalGc(): null when --expose-gc is absent, the function when present', () => {
    const g = globalThis as { gc?: unknown };
    const prev = g.gc;
    try {
      delete g.gc;
      expect(resolveGlobalGc()).toBeNull();
      const fake = jest.fn();
      g.gc = fake;
      expect(resolveGlobalGc()).toBe(fake);
    } finally {
      if (prev === undefined) delete g.gc;
      else g.gc = prev;
    }
  });

  it('no-ops without a gc function (no --expose-gc → null, no timer, no record)', () => {
    const g = globalThis as { gc?: unknown };
    const prev = g.gc;
    try {
      delete g.gc;
      const w = startHeapPressureRelief({ intervalMs: 60_000, record: () => { throw new Error('must not record'); } });
      expect(w).toBeNull();
    } finally {
      if (prev === undefined) delete g.gc;
      else g.gc = prev;
    }
  });

  it('is disabled when PRODUCT_WATCH_DISABLED=1 (no timer, no gc, no rows)', () => {
    const prev = process.env.PRODUCT_WATCH_DISABLED;
    process.env.PRODUCT_WATCH_DISABLED = '1';
    try {
      const w = startHeapPressureRelief({
        intervalMs: 60_000,
        gc: () => { throw new Error('must not gc'); },
        record: () => { throw new Error('must not record'); },
      });
      expect(w).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PRODUCT_WATCH_DISABLED;
      else process.env.PRODUCT_WATCH_DISABLED = prev;
    }
  });

  it('stays silent (no GC, no row) below the 1.2 GiB threshold', () => {
    const gc = jest.fn();
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(900),
      uptimeMs: () => 30_000,
      record: (i) => rows.push(i),
    })!;
    expect(w).not.toBeNull();
    expect(gc).not.toHaveBeenCalled();
    expect(w.tick()).toBe(false);
    expect(gc).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
    w.stop();
  });

  it('forces ONE full GC above the threshold and records heap_pressure_relief with before/after MB', () => {
    const gc = jest.fn();
    const rows: any[] = [];
    let heap = 2_127;
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: () => { gc(); heap = 192; }, // the forced GC reclaims the uncollected burst
      sample: () => sample(heap, 2_407),
      uptimeMs: () => 4 * 60_000,
      now: () => 1_000_000,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('heap_pressure_relief');
    expect(rows[0].unit).toBe('MB');
    expect(rows[0].value).toBe(2_127);
    expect(rows[0].meta.heapUsedMbBefore).toBe(2_127);
    expect(rows[0].meta.heapUsedMbAfter).toBe(192);
    expect(rows[0].meta.rssMbAfter).toBe(2_407);
    expect(rows[0].meta.call).toBe(1);
    expect(rows[0].meta.maxCalls).toBe(3);
    expect(rows[0].meta.uptimeMin).toBe(4);
    expect(w.calls()).toBe(1);
    // heap is now 192 MB — the next tick does nothing
    expect(w.tick()).toBe(false);
    expect(gc).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('obeys the 30 s cooldown and the rolling-hour cap of 3 forced GCs', () => {
    let now = 5_000_000;
    const gc = jest.fn();
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(1_500), // stays high — a genuine live heap
      uptimeMs: () => 60_000,
      now: () => now,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1); // the immediate pass
    expect(w.tick()).toBe(false); // within cooldown
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(true);
    expect(gc).toHaveBeenCalledTimes(2);
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(true);
    expect(gc).toHaveBeenCalledTimes(3);
    now += HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
    expect(w.tick()).toBe(false); // budget exhausted (3/rolling hour) — never hammers the stop-the-world GC
    expect(gc).toHaveBeenCalledTimes(3);
    expect(rows).toHaveLength(3);
    expect(rows[2].meta.callsInBudget).toBe(3);
    expect(w.calls()).toBe(3);
    // The budget is rolling: once the oldest call ages out, the valve may fire again.
    now += HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS;
    expect(w.tick()).toBe(true);
    expect(gc).toHaveBeenCalledTimes(4);
    expect(rows[3].meta.call).toBe(4);
    w.stop();
  });

  it('does not GC after the early-start window below the 1.8 GiB steady-state bar', () => {
    const gc = jest.fn();
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(1_500), // past the 1.2 GiB early bar, under the 1.8 GiB steady bar
      uptimeMs: () => HEAP_PRESSURE_RELIEF_WINDOW_MS + 1,
      record: () => { throw new Error('must not record'); },
    })!;
    expect(gc).not.toHaveBeenCalled();
    expect(w.tick()).toBe(false);
    expect(gc).not.toHaveBeenCalled();
    w.stop();
  });

  it('fires at the steady-state bar once the early-start window has elapsed', () => {
    const gc = jest.fn();
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc,
      sample: () => sample(2_085),
      uptimeMs: () => 72 * 60_000,
      record: (i) => rows.push(i),
    })!;
    expect(gc).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].meta.phase).toBe('steady');
    expect(rows[0].meta.heapUsedMbBefore).toBe(2_085);
    w.stop();
  });

  it('a throwing gc is non-fatal and does not burn a call', () => {
    const rows: any[] = [];
    const w = startHeapPressureRelief({
      intervalMs: 60_000,
      gc: () => { throw new Error('boom'); },
      sample: () => sample(1_800),
      uptimeMs: () => 30_000,
      record: (i) => rows.push(i),
    })!;
    expect(w.calls()).toBe(0);
    expect(rows).toHaveLength(0);
    expect(w.tick()).toBe(false);
    w.stop();
  });

  it('self-host backend NODE_OPTIONS keeps --expose-gc armed alongside the 2560 MB cap', () => {
    for (const file of ['docker-compose.selfhost.yml', 'docker-compose.selfhost.published.yml']) {
      const compose = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', file), 'utf8');
      const start = compose.indexOf('\n  backend:\n');
      const end = compose.indexOf('\n  frontend:\n', start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const block = compose.slice(start, end);
      const m = block.match(/^\s*-\s*NODE_OPTIONS=(.+)$/m);
      expect(m).not.toBeNull();
      const opts = (m as RegExpMatchArray)[1];
      expect(opts).toContain('--max-old-space-size=2560');
      expect(opts).toContain('--expose-gc');
      const cap = opts.match(/--max-old-space-size=(\d+)/);
      expect(cap && Number(cap[1])).toBe(2560);
    }
  });
});
