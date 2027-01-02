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
 *
 * FLEET-WIDE LAYER (todo acf6d3a8, 2027-01-01). The cap above is PER PROCESS:
 * `inFlight` is module state, and the gate's embed pool is shared — the embed gate
 * carries 2 slots (`embed_reserved: 1` only caps rerank to 1) and WAIT_SLOT_S
 * is 4.0 s, while one 6,400-char (2-chunk) outbound batch measured 2.8–4.2 s
 * at the gate (rag_embed_call attempt rows: 17:19:39Z 3,403 ms; 17:24:28Z
 * 3,211 ms; 17:26:11Z 4,164 ms). One batch IS one slot-hold, so a THIRD waiter
 * at the gate expires its 4.0 s wait with 429 "Embed/rerank nodes busy or
 * draining — retry shortly". With web + worker processes on each of two boxes
 * each admitting 2, up to ~4–8 requests are in flight against 2 slots: the
 * 16:00Z bucket closed at 6 unified_memory_embed_failed rows and the two
 * 17:00Z rows (17:00:57Z rows=5, 17:01:35Z rows=6, 429, rateLimitRetries=2,
 * rateLimitRecovered=0) landed OUTSIDE any deploy wave — baseline saturation,
 * not the retry path.
 *
 * When a fleet slot store is registered (config/redis.ts registers the Redis
 * implementation at load; hermetic suites and processes that never load it
 * keep the per-process behaviour byte-for-byte), a caller that holds a local
 * slot must also claim ONE fleet-wide slot (indices 0..cap-1, atomic
 * SET NX PX lease) before sending, and releases both together. A Redis error
 * FAILS OPEN (proceed without a fleet slot; fleet gating is suspended for
 * EMBED_FLEET_FAIL_OPEN_MS) so an unhealthy Redis can never stop embeddings.
 *
 * The gate file itself (deploy/sovereign-gate/digby-embed-gate.py — WAIT_SLOT_S
 * / slot pool) is NOT referenced by .github/workflows: a change there does not
 * ship on merge. This app-side layer is the shippable lever.
 */
export const EMBED_OUTBOUND_CONCURRENCY_DEFAULT = 2;

export function embedOutboundMaxConcurrency(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.RAG_EMBED_OUTBOUND_CONCURRENCY || '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : EMBED_OUTBOUND_CONCURRENCY_DEFAULT;
}

/** ————— FLEET-WIDE (CROSS-PROCESS) SLOT LAYER (todo acf6d3a8) ————— */

/**
 * Cross-process slot store contract (production: config/redis.ts registers the
 * Redis implementation; zero-import leaf so hermetic suites never pull
 * config/redis / config/env).
 *
 * `tryClaim(index, leaseMs)` must be ATOMIC: return an owner token when the
 * slot `index` was free and is now held by this caller for `leaseMs`, else
 * null. `release(index, token)` must only delete the key while it still holds
 * `token` (a lease that expired and was re-claimed by another process must
 * never be released by its stale owner).
 */
export interface EmbedOutboundFleetSlotStore {
  tryClaim(index: number, leaseMs: number): Promise<string | null>;
  release(index: number, token: string): Promise<void>;
}

/** Lease must outlast the longest attempt (EMBED_ATTEMPT_TIMEOUT_MS = 14 s) so
 *  a slot can never be re-claimed while its HTTP request is still in flight. */
export const EMBED_FLEET_SLOT_LEASE_MS = 20_000;
/** Poll interval range while every fleet slot is held elsewhere. */
export const EMBED_FLEET_POLL_MS = 60;
export const EMBED_FLEET_POLL_JITTER_MS = 60;
/** After a store error, skip fleet gating for this long (fail-open window). */
export const EMBED_FLEET_FAIL_OPEN_MS = 15_000;

let fleetSlotStore: EmbedOutboundFleetSlotStore | null = null;
let fleetFailOpenUntil = 0;
/** One entry per successful acquire while gating is on: the claim, or null
 *  when the acquire failed open. Popped in FIFO order on release so every
 *  acquire pairs with exactly one release (claims are interchangeable). */
const fleetHeld: Array<{ index: number; token: string } | null> = [];

/** Register the fleet slot store (production: config/redis.ts). Pass null to clear. */
export function registerEmbedOutboundFleetSlotStore(store: EmbedOutboundFleetSlotStore | null): void {
  fleetSlotStore = store;
}

let inFlight = 0;
const waiters: Array<{ resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];

function waitForLocalSlot(deadline: number): Promise<boolean> {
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

/** Release the LOCAL slot only; hands it straight to the oldest waiter (FIFO). */
function releaseLocalSlot(): void {
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(true);
    return;
  }
  inFlight = Math.max(0, inFlight - 1);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll the fleet store for a free slot until `deadline`. Returns:
 *  - { granted: true, claim } — a fleet slot is held;
 *  - { granted: true, claim: null } — fail-open (Redis error / cooldown), send anyway;
 *  - { granted: false } — deadline expired with every fleet slot held elsewhere. */
async function waitForFleetSlot(
  store: EmbedOutboundFleetSlotStore,
  deadline: number,
): Promise<{ granted: boolean; claim: { index: number; token: string } | null }> {
  if (Date.now() < fleetFailOpenUntil) return { granted: true, claim: null };
  const cap = embedOutboundMaxConcurrency();
  for (;;) {
    try {
      for (let i = 0; i < cap; i++) {
        const token = await store.tryClaim(i, EMBED_FLEET_SLOT_LEASE_MS);
        if (token) return { granted: true, claim: { index: i, token } };
      }
    } catch {
      fleetFailOpenUntil = Date.now() + EMBED_FLEET_FAIL_OPEN_MS;
      return { granted: true, claim: null };
    }
    const left = deadline - Date.now();
    if (left <= 0) return { granted: false, claim: null };
    await sleep(Math.min(left, EMBED_FLEET_POLL_MS + Math.floor(Math.random() * EMBED_FLEET_POLL_JITTER_MS)));
  }
}

/** Acquire one outbound embed slot, waiting at most until `deadline` (ms
 *  epoch). Resolves false when the deadline expires first — the caller then
 *  aborts the attempt (caller_timeout) instead of sending into a saturated
 *  gate queue. */
export function acquireEmbedOutboundSlot(deadline: number): Promise<boolean> {
  const cap = embedOutboundMaxConcurrency();
  let local: Promise<boolean>;
  if (inFlight < cap) {
    inFlight++;
    local = Promise.resolve(true);
  } else {
    local = waitForLocalSlot(deadline);
  }
  const store = fleetSlotStore;
  if (!store) return local;
  return local.then((got) => {
    if (!got) return false;
    return waitForFleetSlot(store, deadline).then((fleet) => {
      if (!fleet.granted) {
        releaseLocalSlot();
        return false;
      }
      fleetHeld.push(fleet.claim);
      return true;
    });
  });
}

/** Release a slot; hands it straight to the oldest waiter (FIFO) when any. */
export function releaseEmbedOutboundSlot(): void {
  const claim = fleetHeld.shift();
  const store = fleetSlotStore;
  if (claim && store) {
    void store.release(claim.index, claim.token).catch(() => undefined);
  }
  releaseLocalSlot();
}

/** Test-only: clear the module-level slot state between cases. */
export function __resetEmbedOutboundAdmissionForTests(): void {
  inFlight = 0;
  fleetHeld.length = 0;
  fleetFailOpenUntil = 0;
  while (waiters.length) clearTimeout(waiters.shift()!.timer);
}

/** Test-only: current in-flight count. */
export function __embedOutboundInFlightForTests(): number {
  return inFlight;
}

/** Test-only: number of fleet claims currently held (non-null entries). */
export function __embedOutboundFleetHeldForTests(): number {
  return fleetHeld.reduce((n, c) => n + (c ? 1 : 0), 0);
}
