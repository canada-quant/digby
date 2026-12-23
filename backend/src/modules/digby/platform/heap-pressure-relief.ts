/**
 * EARLY-START HEAP PRESSURE RELIEF.
 *
 * Fresh web processes can see a transient ~2.2–2.4 GB `memory_high_water` burst 3–5 minutes
 * after startup that releases in-process once V8 runs a major GC (~192 MB live heap). Under a
 * tight 3 GiB container limit (`--max-old-space-size=2560`), that transient uncollected boot
 * garbage can hit V8's heap limit before V8 triggers a full collection on its own.
 *
 * Why not raise the heap cap: container memory limits leave little headroom for a larger V8
 * heap, and V8's heap-growing heuristic simply lets the same transient garbage accumulate
 * closer to the higher limit (moving the cliff rather than reclaiming it).
 *
 * This valve is the bounded mitigation: during the EARLY-START WINDOW (first
 * `HEAP_PRESSURE_RELIEF_WINDOW_MS` of process uptime) sample heapUsed every
 * `HEAP_PRESSURE_RELIEF_INTERVAL_MS`; once it crosses `HEAP_PRESSURE_RELIEF_THRESHOLD_MB`
 * (the same 1.2 GiB bar `memory_high_water` reports at), invoke V8's full GC (`global.gc()`,
 * requires `--expose-gc` in NODE_OPTIONS) — at most `HEAP_PRESSURE_RELIEF_MAX_GC` times per
 * process, `HEAP_PRESSURE_RELIEF_COOLDOWN_MS` apart — and record a `heap_pressure_relief`
 * loop_metrics row with the before/after heapUsed. A full GC at the threshold reclaims the
 * uncollected boot garbage BEFORE it can reach 2560 MB.
 *
 * Bounded by construction: it stops itself at `maxGc` calls or when the window elapses, is a
 * complete no-op when `global.gc` is absent (no `--expose-gc`), and is gated by the existing
 * ops switch PRODUCT_WATCH_DISABLED=1 (same family as the memory_high_water watch). Never
 * throws into the boot path.
 */
import { LOOP_METRIC_KINDS } from './loop-metric-kinds';
import { recordLoopMetric, type LoopMetricInput } from './loop-metrics.service';
import logger from '../../../utils/logger';

/** Sample cadence while the valve is armed. */
export const HEAP_PRESSURE_RELIEF_INTERVAL_MS = 10_000;
/** Force a full GC when heapUsed is at/above this — the same 1.2 GiB bar as the high-water watch. */
export const HEAP_PRESSURE_RELIEF_THRESHOLD_MB = 1_200;
/** Hard cap on forced GCs per process (the valve stops itself after this). */
export const HEAP_PRESSURE_RELIEF_MAX_GC = 3;
/** Minimum gap between two forced GCs (a still-high heap must not hammer the stop-the-world GC). */
export const HEAP_PRESSURE_RELIEF_COOLDOWN_MS = 30_000;
/** The early-start window: the observed peaks all occur 3–5 min after process start. */
export const HEAP_PRESSURE_RELIEF_WINDOW_MS = 10 * 60_000;

const MB = 1024 * 1024;

export interface HeapPressureSample {
  heapUsedBytes: number;
  rssBytes: number;
}

export interface HeapPressureReliefOptions {
  intervalMs?: number;
  thresholdBytes?: number;
  maxGc?: number;
  cooldownMs?: number;
  windowMs?: number;
  uptimeMs?: () => number;
  now?: () => number;
  sample?: () => HeapPressureSample;
  gc?: () => void;
  record?: (input: LoopMetricInput) => void;
  log?: (message: string) => void;
}

export interface HeapPressureReliefHandle {
  stop(): void;
  /** Run one check now (tests + the immediate first pass). True when a GC fired. */
  tick(): boolean;
  /** How many forced GCs this handle has issued. */
  calls(): number;
}

/** The runtime's `global.gc` when `--expose-gc` was passed to node, else null. */
export function resolveGlobalGc(): (() => void) | null {
  const fn = (globalThis as { gc?: unknown }).gc;
  return typeof fn === 'function' ? (fn as () => void) : null;
}

/**
 * Start the early-start heap pressure relief valve. Returns null when disabled
 * (PRODUCT_WATCH_DISABLED=1, no `global.gc` / missing --expose-gc, or intervalMs <= 0).
 * Never throws into the boot path.
 */
export function startHeapPressureRelief(
  opts: HeapPressureReliefOptions = {},
): HeapPressureReliefHandle | null {
  if (process.env.PRODUCT_WATCH_DISABLED === '1') return null;
  const gc = opts.gc ?? resolveGlobalGc();
  if (typeof gc !== 'function') return null;
  const intervalMs = opts.intervalMs ?? HEAP_PRESSURE_RELIEF_INTERVAL_MS;
  if (!(intervalMs > 0)) return null;

  const thresholdBytes = opts.thresholdBytes ?? HEAP_PRESSURE_RELIEF_THRESHOLD_MB * MB;
  const maxGc = opts.maxGc ?? HEAP_PRESSURE_RELIEF_MAX_GC;
  const cooldownMs = opts.cooldownMs ?? HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
  const windowMs = opts.windowMs ?? HEAP_PRESSURE_RELIEF_WINDOW_MS;
  const uptimeMs = opts.uptimeMs ?? (() => process.uptime() * 1000);
  const now = opts.now ?? (() => Date.now());
  const sample = opts.sample ?? (() => {
    const m = process.memoryUsage();
    return { heapUsedBytes: m.heapUsed, rssBytes: m.rss };
  });
  const record = opts.record ?? ((input: LoopMetricInput) => recordLoopMetric(input));
  const log = opts.log ?? ((message: string) => logger.info(message));

  let calls = 0;
  let lastGcAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = (): void => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const tick = (): boolean => {
    try {
      if (stopped || calls >= maxGc) return false;
      if (uptimeMs() > windowMs) {
        // The early-start window is over — disarm for good.
        stop();
        return false;
      }
      const t = now();
      if (t - lastGcAt < cooldownMs) return false;
      let before: HeapPressureSample;
      try {
        before = sample();
      } catch {
        return false;
      }
      if (!Number.isFinite(before.heapUsedBytes) || before.heapUsedBytes < thresholdBytes) return false;

      const beforeMb = Math.round(before.heapUsedBytes / MB);
      try {
        gc();
      } catch (err: any) {
        log(`heap-pressure-relief: forced GC failed (non-fatal): ${err?.message || err}`);
        return false;
      }
      calls += 1;
      lastGcAt = t;

      let afterMb: number | undefined;
      let rssMb: number | undefined;
      try {
        const after = sample();
        afterMb = Math.round(after.heapUsedBytes / MB);
        rssMb = Math.round(after.rssBytes / MB);
      } catch { /* post-GC sample is optional telemetry */ }

      const uptimeMin = Math.round(uptimeMs() / 60_000);
      const meta: Record<string, unknown> = {
        heapUsedMbBefore: beforeMb,
        call: calls,
        maxCalls: maxGc,
        uptimeMin,
      };
      if (afterMb !== undefined) meta.heapUsedMbAfter = afterMb;
      if (rssMb !== undefined) meta.rssMbAfter = rssMb;
      try {
        record({
          kind: LOOP_METRIC_KINDS.HEAP_PRESSURE_RELIEF,
          value: beforeMb,
          unit: 'MB',
          meta,
        });
      } catch { /* telemetry never breaks the valve */ }

      log(
        `heap-pressure-relief: forced GC #${calls}/${maxGc} at heapUsed ${beforeMb} MB (uptime ${uptimeMin} min)` +
          (afterMb !== undefined ? ` → ${afterMb} MB after` : ''),
      );
      if (calls >= maxGc) stop();
      return true;
    } catch {
      return false;
    }
  };

  timer = setInterval(tick, intervalMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  // ONE immediate pass: a fresh process's boot heap is often ALREADY past the
  // threshold by the time the valve starts (the observed peaks sit at boot end).
  tick();

  return { stop, tick, calls: () => calls };
}
