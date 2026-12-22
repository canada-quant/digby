/**
 * Web-process memory HIGH-WATER watch.
 *
 * Samples `process.memoryUsage()` (plus cgroup v2 `memory.stat` `anon` when
 * readable) every `MEMORY_HIGH_WATER_SAMPLE_MS` (15 s) and writes ONE
 * `memory_high_water` loop_metrics row per NEW peak at or above
 * `MEMORY_HIGH_WATER_THRESHOLD_MB` (1200 MB) that rises at least
 * `MEMORY_HIGH_WATER_STEP_MB` (200 MB) above the last reported peak.
 * A quiet process writes nothing.
 *
 * Gated by the existing ops switch `PRODUCT_WATCH_DISABLED=1`.
 */
import * as fs from 'fs';
import { LOOP_METRIC_KINDS } from './loop-metric-kinds';
import { recordLoopMetric } from './loop-metrics.service';
import logger from '../../../utils/logger';

/** Sample cadence. Cheap enough (one syscall) to run at 15 s in the web process. */
export const MEMORY_HIGH_WATER_SAMPLE_MS = 15_000;
/** Below this the process is not a high-water candidate — stay silent. */
export const MEMORY_HIGH_WATER_THRESHOLD_MB = 1_200;
/** Re-report only when a new peak is at least this far above the last reported peak. */
export const MEMORY_HIGH_WATER_STEP_MB = 200;

const MB = 1024 * 1024;

export interface MemorySample {
  rssBytes: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  anonBytes: number | null;
}

/** Parse cgroup v2 `memory.stat` text -> the `anon` line in bytes (null when absent). */
export function parseCgroupAnonBytes(text: string): number | null {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('anon ')) continue;
    const n = Number(t.slice('anon '.length).trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

/** Read the cgroup `memory.stat` anon value (null when the file is unreadable). */
export function readCgroupAnonBytes(file = '/sys/fs/cgroup/memory.stat'): number | null {
  try {
    return parseCgroupAnonBytes(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Take ONE sample of the current process + (when available) its cgroup anon. */
export function sampleProcessMemory(anonFile = '/sys/fs/cgroup/memory.stat'): MemorySample {
  const m = process.memoryUsage() as NodeJS.MemoryUsage & { arrayBuffers?: number };
  return {
    rssBytes: m.rss,
    heapTotalBytes: m.heapTotal,
    heapUsedBytes: m.heapUsed,
    externalBytes: m.external,
    arrayBuffersBytes: typeof m.arrayBuffers === 'number' ? m.arrayBuffers : 0,
    anonBytes: readCgroupAnonBytes(anonFile),
  };
}

/**
 * Pure high-water decision: report when RSS is at/above the threshold AND is a
 * NEW peak at least `stepBytes` above the last REPORTED peak (the first report
 * always fires once the threshold is crossed).
 */
export function decideMemoryHighWater(
  lastReportedBytes: number,
  sampleRssBytes: number,
  opts: { thresholdBytes?: number; stepBytes?: number } = {},
): { report: boolean; nextReportedBytes: number } {
  const threshold = opts.thresholdBytes ?? MEMORY_HIGH_WATER_THRESHOLD_MB * MB;
  const step = opts.stepBytes ?? MEMORY_HIGH_WATER_STEP_MB * MB;
  if (!Number.isFinite(sampleRssBytes) || sampleRssBytes < threshold) {
    return { report: false, nextReportedBytes: lastReportedBytes };
  }
  const bump = lastReportedBytes > 0 ? sampleRssBytes - lastReportedBytes : Infinity;
  if (bump < step) return { report: false, nextReportedBytes: lastReportedBytes };
  return { report: true, nextReportedBytes: sampleRssBytes };
}

function mb(bytes: number | null): number | undefined {
  if (bytes === null || !Number.isFinite(bytes)) return undefined;
  return Math.round(bytes / MB);
}

export interface MemoryHighWaterWatchOptions {
  intervalMs?: number;
  thresholdBytes?: number;
  stepBytes?: number;
  sample?: () => MemorySample;
  activeRuns?: () => string[];
  record?: (input: {
    kind: string;
    value?: number;
    unit?: string;
    meta?: Record<string, unknown>;
  }) => void;
}

export interface MemoryHighWaterWatchHandle {
  stop(): void;
  /** Run one sampling tick now (tests). */
  tick(): boolean;
}

/**
 * Start the watch. Returns null when disabled (`PRODUCT_WATCH_DISABLED=1` or
 * `intervalMs <= 0`). Never throws into the boot path.
 */
export function startMemoryHighWaterWatch(
  opts: MemoryHighWaterWatchOptions = {},
): MemoryHighWaterWatchHandle | null {
  if (process.env.PRODUCT_WATCH_DISABLED === '1') return null;
  const intervalMs = opts.intervalMs ?? MEMORY_HIGH_WATER_SAMPLE_MS;
  if (!(intervalMs > 0)) return null;

  const thresholdBytes = opts.thresholdBytes ?? MEMORY_HIGH_WATER_THRESHOLD_MB * MB;
  const stepBytes = opts.stepBytes ?? MEMORY_HIGH_WATER_STEP_MB * MB;
  const sample = opts.sample ?? (() => sampleProcessMemory());
  const activeRuns = opts.activeRuns ?? (() => []);
  const record = opts.record ?? ((input) => recordLoopMetric(input as never));

  let lastReportedBytes = 0;
  let warnedAt = 0;

  const tick = (): boolean => {
    try {
      const s = sample();
      const d = decideMemoryHighWater(lastReportedBytes, s.rssBytes, { thresholdBytes, stepBytes });
      if (!d.report) return false;
      lastReportedBytes = d.nextReportedBytes;
      let runs: string[] = [];
      try { runs = activeRuns(); } catch { /* registry must never break the watch */ }
      const meta: Record<string, unknown> = {
        rssMb: mb(s.rssBytes) ?? 0,
        heapTotalMb: mb(s.heapTotalBytes) ?? 0,
        heapUsedMb: mb(s.heapUsedBytes) ?? 0,
        externalMb: mb(s.externalBytes) ?? 0,
        arrayBuffersMb: mb(s.arrayBuffersBytes) ?? 0,
        uptimeMin: Math.round(process.uptime() / 60),
        activeRuns: runs.length,
      };
      if (s.anonBytes !== null) meta.anonMb = mb(s.anonBytes);
      if (runs.length) meta.runIds = runs.slice(0, 3);
      record({
        kind: LOOP_METRIC_KINDS.MEMORY_HIGH_WATER,
        value: mb(s.rssBytes) ?? 0,
        unit: 'MB',
        meta,
      });
      return true;
    } catch (e) {
      const now = Date.now();
      if (now - warnedAt > 60_000) {
        warnedAt = now;
        try {
          logger.warn(`memory-high-water-watch: sample failed: ${(e as Error)?.message || e}`);
        } catch { /* logger must not break the watch */ }
      }
      return false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    stop() { clearInterval(timer); },
    tick,
  };
}
