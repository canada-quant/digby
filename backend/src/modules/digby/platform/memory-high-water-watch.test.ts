/**
 * Regression suite: web-process memory high-water watch.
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
  decideMemoryHighWater,
  parseCgroupAnonBytes,
  startMemoryHighWaterWatch,
  MEMORY_HIGH_WATER_THRESHOLD_MB,
  MEMORY_HIGH_WATER_STEP_MB,
  type MemorySample,
} from './memory-high-water-watch';

const MB = 1024 * 1024;
const sample = (rssMb: number, extra: Partial<MemorySample> = {}): MemorySample => ({
  rssBytes: rssMb * MB,
  heapTotalBytes: Math.round(rssMb * 0.6) * MB,
  heapUsedBytes: Math.round(rssMb * 0.4) * MB,
  externalBytes: Math.round(rssMb * 0.05) * MB,
  arrayBuffersBytes: Math.round(rssMb * 0.03) * MB,
  anonBytes: rssMb * MB,
  ...extra,
});

describe('memory high-water watch', () => {
  it('parses the cgroup v2 anon line and tolerates missing/garbage text', () => {
    expect(parseCgroupAnonBytes('anon 288227328\nfile 50016256\nkernel 14270464\n')).toBe(288227328);
    expect(parseCgroupAnonBytes('file 1\n')).toBe(null);
    expect(parseCgroupAnonBytes('')).toBe(null);
    expect(parseCgroupAnonBytes('anon notanumber\n')).toBe(null);
  });

  it('stays silent below 1.2 GiB, reports first crossing, and requires >= 200 MB step for re-report', () => {
    expect(MEMORY_HIGH_WATER_THRESHOLD_MB).toBe(1_200);
    expect(MEMORY_HIGH_WATER_STEP_MB).toBe(200);
    expect(decideMemoryHighWater(0, 1_150 * MB)).toEqual({ report: false, nextReportedBytes: 0 });
    expect(decideMemoryHighWater(0, 1_300 * MB)).toEqual({ report: true, nextReportedBytes: 1_300 * MB });
    expect(decideMemoryHighWater(1_300 * MB, 1_450 * MB)).toEqual({ report: false, nextReportedBytes: 1_300 * MB });
    expect(decideMemoryHighWater(1_300 * MB, 1_600 * MB)).toEqual({ report: true, nextReportedBytes: 1_600 * MB });
  });

  it('emits breakdown metadata on new peaks and stays quiet when PRODUCT_WATCH_DISABLED=1', () => {
    const prev = process.env.PRODUCT_WATCH_DISABLED;
    process.env.PRODUCT_WATCH_DISABLED = '1';
    expect(startMemoryHighWaterWatch()).toBeNull();
    if (prev === undefined) delete process.env.PRODUCT_WATCH_DISABLED;
    else process.env.PRODUCT_WATCH_DISABLED = prev;

    const recorded: any[] = [];
    let current = sample(900);
    const watch = startMemoryHighWaterWatch({
      intervalMs: 60_000,
      sample: () => current,
      activeRuns: () => ['r1', 'r2', 'r3', 'r4'],
      record: (row) => recorded.push(row),
    });
    expect(watch).not.toBeNull();
    try {
      expect(watch!.tick()).toBe(false);
      expect(recorded).toHaveLength(0);

      current = sample(1_350);
      expect(watch!.tick()).toBe(true);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        kind: 'memory_high_water',
        value: 1_350,
        unit: 'MB',
        meta: expect.objectContaining({
          rssMb: 1_350,
          activeRuns: 4,
          runIds: ['r1', 'r2', 'r3'],
          anonMb: 1_350,
        }),
      });

      // Small bump stays silent
      current = sample(1_450);
      expect(watch!.tick()).toBe(false);
      expect(recorded).toHaveLength(1);

      // >= 200 MB jump reports again
      current = sample(1_600);
      expect(watch!.tick()).toBe(true);
      expect(recorded).toHaveLength(2);
    } finally {
      watch!.stop();
    }
  });
});
