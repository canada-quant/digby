/**
 * OUTBOUND EMBED ADMISSION (G4, 2026-12-30 19:00Z burst).
 *
 * MEASURED (get_fleet_telemetry view=metrics, 19:00Z bucket):
 *   - rag_embed_call attempt 101/150 = 67.33%, call roll-ups 29/78 = 37.18%
 *     (18:00Z 92.00% / 78.57%; 20:00Z recovered 97.26%).
 *   - Every failed attempt (49) is a gate 429 at p50 4,024 ms = the sovereign
 *     gate's WAIT_SLOT_S 4.0 s slot-wait expiry.
 *   - The failures land in one 80 s cluster 19:03:57–19:05:18Z: eight
 *     concurrent unified-memory store calls (web_pipe 11/14/9/12/4/10 rows,
 *     orchestrator 5, code 19 = 84 rows, stored keyword-only) while a
 *     web-research burst was running.
 *   - Each store call splits its rows with splitEmbedBatches (<=3 rows AND
 *     <=6,500 chars): unified-memory rows were ~3,500 chars (CHUNK_CHARS), so
 *     2 x 3,500 > 6,500 -> ONE row per outbound HTTP request. An 11-row store
 *     call is 11 sequential requests, and 6-8 concurrent store calls flood the
 *     gate's 2 slots past the 4.0 s slot wait.
 *     (2026-12-31: CHUNK_CHARS lowered to 3,200 in unified-memory.service.ts so
 *     two chunks fit one 6,500-char outbound batch — halving the serial batch
 *     count; the admission cap below still bounds concurrency across calls.)
 *
 * FIX: a process-wide FIFO admission cap on outbound embed HTTP requests
 * (default = the gate's 2 embed slots). A burst of concurrent store calls now
 * queues locally (the wait is bounded by the call's own deadline) instead of
 * piling requests into the gate's 4.0 s slot-wait window and 429ing.
 */
export const EMBED_OUTBOUND_CONCURRENCY_DEFAULT = 2;

export function embedOutboundMaxConcurrency(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.RAG_EMBED_OUTBOUND_CONCURRENCY || '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : EMBED_OUTBOUND_CONCURRENCY_DEFAULT;
}

let inFlight = 0;
const waiters: Array<{ resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];

/** Acquire one outbound embed slot, waiting at most until `deadline` (ms
 *  epoch). Resolves false when the deadline expires first — the caller then
 *  aborts the attempt (caller_timeout) instead of sending into a saturated
 *  gate queue. */
export function acquireEmbedOutboundSlot(deadline: number): Promise<boolean> {
  const cap = embedOutboundMaxConcurrency();
  if (inFlight < cap) {
    inFlight++;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const waiter = { resolve, timer: null as unknown as ReturnType<typeof setTimeout> };
    const waitMs = Math.max(0, deadline - Date.now());
    waiter.timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) {
        waiters.splice(i, 1);
        resolve(false);
      }
    }, waitMs);
    waiters.push(waiter);
  });
}

/** Release a slot; hands it straight to the oldest waiter (FIFO) when any. */
export function releaseEmbedOutboundSlot(): void {
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(true);
    return;
  }
  inFlight = Math.max(0, inFlight - 1);
}

/** Test-only: clear the module-level slot state between cases. */
export function __resetEmbedOutboundAdmissionForTests(): void {
  inFlight = 0;
  while (waiters.length) clearTimeout(waiters.shift()!.timer);
}

/** Test-only: current in-flight count. */
export function __embedOutboundInFlightForTests(): number {
  return inFlight;
}
