/**
 * web-pipe-batch.ts — batched/parallel web_pipe execution for independent
 * research queries (ticket b2cdf1a6, follow-up to the Breanne latency audit
 * lane 7c719e5f / upstream PR: a deep-research leg ran 91–115 SERIAL web_pipe
 * calls at p50 25 s — the remaining ~20.8 min after the page-recall fix is
 * dominated by serial execution itself: the agent loop awaits one tool per
 * iteration, so N independent ingestions cost N × p50).
 *
 * THE SHAPE: web_pipe grows a `queries` array — K independent sub-pipes, each
 * a FULL pipe (its own search → scrape → store → digest), sharing ONE
 * cross-sub-pipe per-host gate so politeness is NEVER relaxed compared to the
 * serial form. Per-query quality is byte-identical by construction (each
 * sub-pipe IS today's pipe), which is the ticket's "speed without quality
 * loss" constraint. The batch mode is the fan-out answer to the audit's
 * "p50 × ceil(N/fanout)" target; the loop-level fan-out alternative (N
 * concurrent tool calls in the dispatch loop) was rejected because that loop
 * is order-dependent by design (write-ahead checkpoints per call, a shared
 * ctx.receiptId, streak breakers keyed on result order) — batching INSIDE one
 * call changes none of it.
 *
 * THE MODES (same tri-state family as SAA-1.6 platform/async-tool-calls.ts):
 *   'apply'   — the sub-pipes run under a bounded fan-out (WEB_PIPE_BATCH_CAP,
 *     default 4, clamp 1..8) and the shared host gate. THE DEFAULT since
 *     2026-11-24 (see below).
 *   'observe' — the batch runs SERIALLY (behaviour identical to N separate
 *     calls) and one timing row per batch records what a parallel run would
 *     have saved. Reached by WEB_PIPE_BATCH='observe' / 'serial', or by the
 *     kill switch WEB_PIPE_BATCH_PARALLEL_DISABLED=1 (which wins over
 *     WEB_PIPE_BATCH='apply' — a box can go back to serial without a deploy).
 *   'off'     — WEB_PIPE_BATCH_DISABLED=1: a `queries` call is refused with a
 *     one-line note steering back to N serial `query` calls (the mode var is
 *     then moot).
 *
 * WHY APPLY IS THE DEFAULT (2026-11-24, owner: "turn on parallel web
 * lookups"). The batch shipped observe-first on 2026-11-14 — measurement
 * before any timing change. Ten days on, the serial run was the measured
 * cost of the chat foreground budget's hand-off: an 8-query lookup took
 * ~200 s on production (one web_pipe call, "mode: observe — serial"), so the
 * complete answer of a handed-off request landed ~5 minutes after the ask
 * with or without the earlier turn's lookup reused (290 s before
 * late-lookups.ts, 301 s after). The fan-out is the same bounded one the
 * batch was built with; nothing about per-query quality changes (each leg IS
 * the pipe). The cost is load: up to WEB_PIPE_BATCH_CAP searches at once from
 * one call, where there was one.
 *
 * Bright Data respect: parallelism is bounded by the batch cap AND the shared
 * host gate (one scrape per hostname at a time ACROSS sub-pipes, with a
 * minimum same-host separation — strictly more polite than K serial pipes
 * each scraping a host with only their own in-call gap). The SERP side stays
 * per-sub-pipe with a small start stagger: K concurrent search_engine calls
 * are the same load as K turns issuing one each, and the provider's
 * per-request throttle classes are handled by the existing retry ladder.
 *
 * Leaf module (mode/cap resolution + the gate class): no imports, no I/O
 * beyond timers — same discipline as async-tool-calls.ts, so the web-pipe
 * test suites' partial-mock rule is never at risk.
 */

/** The three states — same shape and same fail-safe floor as SAA-1.6. */
export type WebPipeBatchMode = 'observe' | 'apply' | 'off';

export function webPipeBatchDisabled(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  return env.WEB_PIPE_BATCH_DISABLED === '1';
}

/** Kill switch for the PARALLEL run only: batches still work, serially (2026-11-24). */
export function webPipeBatchParallelDisabled(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  return String(env.WEB_PIPE_BATCH_PARALLEL_DISABLED ?? '').trim() === '1';
}

/**
 * Resolve the batch mode. The batch kill switch → off. The parallel kill
 * switch → observe (serial), whatever the mode var says. Otherwise the mode
 * var decides when it names a mode ('apply' / 'parallel', 'observe' /
 * 'serial'); unset / '0' / junk → apply (the default since 2026-11-24 — it
 * was observe).
 */
export function webPipeBatchMode(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): WebPipeBatchMode {
  if (webPipeBatchDisabled(env)) return 'off';
  if (webPipeBatchParallelDisabled(env)) return 'observe';
  const v = String(env.WEB_PIPE_BATCH ?? '').trim().toLowerCase();
  if (v === 'observe' || v === 'serial') return 'observe';
  return 'apply';
}

/** Parallel fan-out cap. Default 4, clamp 1..8 (tuning knob, not a switch). */
export const WEB_PIPE_BATCH_CAP_DEFAULT = 4;
export const WEB_PIPE_BATCH_CAP_MAX = 8;

export function webPipeBatchCap(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
  const n = Number(env.WEB_PIPE_BATCH_CAP);
  if (!Number.isFinite(n) || n < 1) return WEB_PIPE_BATCH_CAP_DEFAULT;
  return Math.min(Math.floor(n), WEB_PIPE_BATCH_CAP_MAX);
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/**
 * Shared per-host gate for ONE batch. Serializes scrapes on the same hostname
 * ACROSS every sub-pipe (each sub-pipe's own same-host queue still applies
 * WITHIN it — this closes the cross-sub-pipe hole K independent pipes would
 * open), FIFO, with a minimum same-host separation measured from the previous
 * holder's END so a cross-sub-pipe scrape is never LESS polite than an
 * in-pipe one. `acquire` resolves once every earlier holder on that host has
 * released and the separation has elapsed; the returned release() must be
 * called (the caller wraps its scrape in try/finally). A batch holds exactly
 * one gate for its lifetime; entries are bounded (≤ queries × sources hosts)
 * and die with it.
 */
export class BatchHostGate {
  private readonly tail = new Map<string, Promise<void>>();
  private readonly lastEnd = new Map<string, number>();

  async acquire(host: string, minGapMs = 0): Promise<() => void> {
    const prev = this.tail.get(host) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    // The tail advances only once THIS holder's turn resolves — later
    // acquirers queue behind this holder's entire scrape.
    this.tail.set(host, prev.then(() => turn));
    await prev; // FIFO: every earlier holder on this host has released
    const earliest = (this.lastEnd.get(host) ?? 0) + Math.max(0, minGapMs);
    const wait = earliest - Date.now();
    if (wait > 0) await sleep(wait);
    return () => {
      this.lastEnd.set(host, Date.now());
      release();
    };
  }

  /** Hosts this gate has seen (test observability only). */
  hosts(): string[] {
    return [...new Set([...this.tail.keys()])];
  }
}
