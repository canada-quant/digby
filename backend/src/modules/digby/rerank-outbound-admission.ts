/**
 * OUTBOUND RERANK ADMISSION (G4 capacity lever, 2026-12-31 02:2xZ).
 *
 * MEASURED (get_fleet_telemetry view=metrics, 02:17–02:24Z):
 *   - rag_rerank_call 24 h: 3,730 rows / 2,499 ok (67.0%); provider_error 525
 *     rows at p50 4,037 ms, embed attempt provider_error 623 rows at p50
 *     4,025 ms / p95 4,035 ms = the sovereign gate's WAIT_SLOT_S 4.0 s
 *     slot-wait expiry — the gate had NO eligible slot for 4.0 s; zero
 *     node-5xx rows in the window.
 *   - Gate slots: one rerank-only node (1 slot, serialized) + a shared node
 *     with 2 slots and embed_reserved=1 -> rerank cap 1, embed cap 2 (the two
 *     paths share that node's 2 slots). Total rerank concurrency = 2.
 *   - Arrival shape: hourly volume is 60–242 rows/h (1–4/min) = ~5–10 %
 *     utilization at the measured 1.5–2.5 s service time, yet the 02:06–02:22Z
 *     sample shows clusters of 4–6 concurrent rerank calls within 1–2 s from
 *     ONE process — a chat turn's fan-out across RAG + unified-memory +
 *     user-facts + coding retrieval. The burst tail exceeds the 2 rerank slots
 *     and the gate 429s at its 4.0 s wait expiry.
 *   - Retry shape: a 429 sleeps Retry-After (~2 s + jitter) and retries once
 *     (RERANK_429_RETRY_MAX=1); 6 of the 7 sampled 429s were followed by a
 *     successful retry at the same flush timestamp — the retry works but adds
 *     a second queue ticket into the same saturated window.
 *   - The embed lane already has this exact caller-shape lever
 *     (embed-outbound-admission.ts) — the rerank lane has NONE.
 *
 * FIX: a process-wide FIFO admission cap on outbound rerank HTTP requests,
 * default = the gate's rerank slot count (2). A burst of concurrent rerank
 * calls now queues locally — the wait is bounded by the rung's own budget — and
 * is dispatched into the gate as slots free instead of piling 4–6 tickets into
 * the gate's 4.0 s slot-wait window (429) and re-entering 2 s later on retry.
 * A wait that would leave less than RAG_MIN_ATTEMPT_MS for the request itself
 * never sends: the attempt is recorded as a 0 ms `caller_budget_skip` and the
 * caller keeps its own order (never a rung strike).
 *
 * KILL SWITCH: RAG_RERANK_OUTBOUND_CONCURRENCY (1..8; default 2). Setting it
 * to 8 — the clamp — restores effectively-unlimited dispatch; 0 / invalid /
 * unset falls back to the default (same parse/clamp contract as the embed
 * lane's RAG_EMBED_OUTBOUND_CONCURRENCY).
 */
export const RERANK_OUTBOUND_CONCURRENCY_DEFAULT = 2;

export function rerankOutboundMaxConcurrency(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.RAG_RERANK_OUTBOUND_CONCURRENCY || '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : RERANK_OUTBOUND_CONCURRENCY_DEFAULT;
}

let inFlight = 0;
const waiters: Array<{ resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];

/** Acquire one outbound rerank slot, waiting at most until `deadline` (ms
 *  epoch). Resolves false when the deadline expires first — the caller then
 *  records a clean caller-budget skip instead of sending into a saturated gate
 *  queue. */
export function acquireRerankOutboundSlot(deadline: number): Promise<boolean> {
  const cap = rerankOutboundMaxConcurrency();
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
export function releaseRerankOutboundSlot(): void {
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(true);
    return;
  }
  inFlight = Math.max(0, inFlight - 1);
}

/** Test-only: clear the module-level slot state between cases. */
export function __resetRerankOutboundAdmissionForTests(): void {
  inFlight = 0;
  while (waiters.length) clearTimeout(waiters.shift()!.timer);
}

/** Test-only: current in-flight count. */
export function __rerankOutboundInFlightForTests(): number {
  return inFlight;
}
