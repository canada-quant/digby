/**
 * HEAP PRESSURE RELIEF.
 *
 * Fresh web processes can see a transient ~2.2–2.4 GB `memory_high_water` burst 3–5 minutes
 * after startup that releases in-process once V8 runs a major GC (~192 MB live heap). Under a
 * tight 3 GiB container limit (`--max-old-space-size=2560`), that transient uncollected boot
 * garbage can hit V8's heap limit before V8 triggers a full collection on its own.
 *
 * The same uncollected heap can also climb mid-run, well after the startup window: mid-run
 * high-water rows at heapUsed 2085–2110 MB (uptime 72–449 min, live heap ~192 MB after a
 * forced GC) sat outside an early-start-only window and went unrelieved.
 *
 * Why not raise the heap cap: container memory limits leave little headroom for a larger V8
 * heap, and V8's heap-growing heuristic simply lets the same transient garbage accumulate
 * closer to the higher limit (moving the cliff rather than reclaiming it).
 *
 * This valve is the bounded mitigation, and it samples for the WHOLE process lifetime with
 * two thresholds:
 *  - EARLY-START WINDOW (uptime ≤ `HEAP_PRESSURE_RELIEF_WINDOW_MS`, 10 min): force a full GC
 *    once heapUsed crosses `HEAP_PRESSURE_RELIEF_THRESHOLD_MB` (1.2 GiB — the same bar
 *    `memory_high_water` reports at). The boot bursts recur 3–5 min after a fresh start.
 *  - STEADY STATE (any later uptime): force a full GC once heapUsed crosses
 *    `HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB` (1.8 GiB, ~760 MB below the 2560 MB limit).
 *
 * Every forced GC calls V8's `global.gc()` (requires `--expose-gc` in NODE_OPTIONS) and
 * records a `heap_pressure_relief` loop_metrics row with the before/after heapUsed.
 *
 * Bounded by construction: at most `HEAP_PRESSURE_RELIEF_MAX_GC` forced GCs in any rolling
 * `HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS` (one hour), `HEAP_PRESSURE_RELIEF_COOLDOWN_MS`
 * (30 s) apart, so a genuinely live heap cannot hammer the stop-the-world GC; a complete
 * no-op when `global.gc` is absent (no `--expose-gc`), and gated by the existing ops switch
 * PRODUCT_WATCH_DISABLED=1 (same family as the memory_high_water watch). Never throws.
 */
import { LOOP_METRIC_KINDS } from './loop-metric-kinds';
import { recordLoopMetric, type LoopMetricInput } from './loop-metrics.service';
import logger from '../../../utils/logger';

/** Sample cadence across the process lifetime — one `process.memoryUsage()` call, cheap. */
export const HEAP_PRESSURE_RELIEF_INTERVAL_MS = 10_000;
/** Early-start bar: force a full GC when heapUsed is at/above this — the same 1.2 GiB bar as the high-water watch. */
export const HEAP_PRESSURE_RELIEF_THRESHOLD_MB = 1_200;
/** Steady-state bar (after the early-start window): ~760 MB below the 2560 MB V8 heap limit. */
export const HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB = 1_800;
/** Hard cap on forced GCs inside any rolling budget window (never hammers the stop-the-world GC). */
export const HEAP_PRESSURE_RELIEF_MAX_GC = 3;
/** Minimum gap between two forced GCs (a still-high heap must not hammer the stop-the-world GC). */
export const HEAP_PRESSURE_RELIEF_COOLDOWN_MS = 30_000;
/** The early-start window: the observed boot peaks all occur 3–5 min after process start. */
export const HEAP_PRESSURE_RELIEF_WINDOW_MS = 10 * 60_000;
/** Rolling budget window for HEAP_PRESSURE_RELIEF_MAX_GC (one hour, reset by elapsed time). */
export const HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS = 60 * 60_000;

const MB = 1024 * 1024;

export interface HeapPressureSample {
  heapUsedBytes: number;
  rssBytes: number;
}

export interface HeapPressureReliefOptions {
  intervalMs?: number;
  thresholdBytes?: number;
  steadyThresholdBytes?: number;
  maxGc?: number;
  cooldownMs?: number;
  windowMs?: number;
  budgetWindowMs?: number;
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
 * Start the heap pressure relief valve (early-start + steady-state thresholds, rolling
 * budget). Returns null when disabled (PRODUCT_WATCH_DISABLED=1, no `global.gc` / missing
 * --expose-gc, or intervalMs <= 0). Never throws into the boot path.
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
  const steadyThresholdBytes = opts.steadyThresholdBytes ?? HEAP_PRESSURE_RELIEF_STEADY_THRESHOLD_MB * MB;
  const maxGc = opts.maxGc ?? HEAP_PRESSURE_RELIEF_MAX_GC;
  const cooldownMs = opts.cooldownMs ?? HEAP_PRESSURE_RELIEF_COOLDOWN_MS;
  const windowMs = opts.windowMs ?? HEAP_PRESSURE_RELIEF_WINDOW_MS;
  const budgetWindowMs = opts.budgetWindowMs ?? HEAP_PRESSURE_RELIEF_BUDGET_WINDOW_MS;
  const uptimeMs = opts.uptimeMs ?? (() => process.uptime() * 1000);
  const now = opts.now ?? (() => Date.now());
  const sample = opts.sample ?? (() => {
    const m = process.memoryUsage();
    return { heapUsedBytes: m.heapUsed, rssBytes: m.rss };
  });
  const record = opts.record ?? ((input: LoopMetricInput) => recordLoopMetric(input));
  const log = opts.log ?? ((message: string) => logger.info(message));

  let calls = 0;
  const gcTimes: number[] = [];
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
      if (stopped) return false;
      const t = now();
      // Rolling budget: a forced GC older than the budget window no longer counts.
      while (gcTimes.length > 0 && t - gcTimes[0] >= budgetWindowMs) gcTimes.shift();
      if (gcTimes.length >= maxGc) return false;
      if (t - lastGcAt < cooldownMs) return false;
      let before: HeapPressureSample;
      try {
        before = sample();
      } catch {
        return false;
      }
      const uptime = uptimeMs();
      const early = uptime <= windowMs;
      const bar = early ? thresholdBytes : steadyThresholdBytes;
      if (!Number.isFinite(before.heapUsedBytes) || before.heapUsedBytes < bar) return false;

      const beforeMb = Math.round(before.heapUsedBytes / MB);
      try {
        gc();
      } catch (err: any) {
        log(`heap-pressure-relief: forced GC failed (non-fatal): ${err?.message || err}`);
        return false;
      }
      calls += 1;
      gcTimes.push(t);
      lastGcAt = t;

      let afterMb: number | undefined;
      let rssMb: number | undefined;
      try {
        const after = sample();
        afterMb = Math.round(after.heapUsedBytes / MB);
        rssMb = Math.round(after.rssBytes / MB);
      } catch { /* post-GC sample is optional telemetry */ }

      const uptimeMin = Math.round(uptime / 60_000);
      const meta: Record<string, unknown> = {
        heapUsedMbBefore: beforeMb,
        call: calls,
        callsInBudget: gcTimes.length,
        maxCalls: maxGc,
        budgetWindowMin: Math.round(budgetWindowMs / 60_000),
        phase: early ? 'early' : 'steady',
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
        `heap-pressure-relief: forced GC #${calls} (${gcTimes.length}/${maxGc} in ${Math.round(budgetWindowMs / 60_000)} min) at heapUsed ${beforeMb} MB` +
          ` (${early ? 'early-start' : 'steady-state'}, uptime ${uptimeMin} min)` +
          (afterMb !== undefined ? ` → ${afterMb} MB after` : ''),
      );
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
