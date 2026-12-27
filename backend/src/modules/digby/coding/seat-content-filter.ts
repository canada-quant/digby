/**
 * Per-CHAT content-filter latch (ticket f4a1e285, 2026-12-04).
 *
 * The incident: chat anon-9d4 tripped DashScope's data_inspection_failed
 * FOUR times in eleven minutes (05:10:03Z, 05:13:13Z, 05:15:00Z, 05:21:42Z,
 * after two empty turns on the same chat). The content_filter lane
 * (agent.ts, audit 2026-10-08 W2-4) fails the RUN over to the seat's
 * fallback on the first hit — but every SUBSEQUENT TURN in that chat
 * carries the same history, and the same inspection deterministically
 * refuses it again BEFORE the lane fires: each turn pays a full rejected
 * round trip, a provider_rejected row, a seat_fallback row, a transcript
 * note and the failover swap, for a verdict that cannot change.
 *
 * The rule now: the FIRST content-filter classification on a
 * (role, chat, spec) latches that trio for SEAT_CONTENT_FILTER_LATCH_MIN
 * minutes (default 30, 0 = off). Later runs in the SAME chat start
 * DIRECTLY on the seat's fallback (the run-start consult in agent.ts,
 * mirroring seat-invalid-request.ts) instead of paying the rejection
 * first. Bounded TTL, not permanent — a chat can age the flagged material
 * out of its window (it is usually a scraped / fetched tool result), and
 * the latch expiry re-admits the primary for a later turn.
 *
 * Keyed by (role, chatId, spec) — deliberately NOT the spec-only key of
 * the invalid-request latch: a content-filter verdict is about THIS
 * transcript's content, so the seat stays the first choice for every
 * OTHER chat (a chat-agnostic latch would evict a healthy seat for
 * everyone on one chat's refusal), and per-role because the same chat
 * runs different seats (lead, double_checker, council colleagues) whose
 * specs differ.
 *
 * Cross-process since 46e12ad6 (2026-12-05): the process-local Map let
 * load-balanced web boxes (box-a/web + box-b/web) each pay their own
 * data_inspection_failed discovery refusal on the SAME chat (proven live:
 * anon-371 at 07:16:23Z + 07:24:26Z, anon-26b at 05:16:52Z + 05:30:19Z —
 * the fed575f9 lesson again). The (role, chatId, spec) latch now ALSO
 * lives in the shared context store (one row per key, mirroring
 * seat-breaker.ts): the run-start consult (seatContentFilterLatchConsult)
 * reads the store when the local Map misses, so the SECOND box starts
 * directly on the fallback too. The process-local Map stays the fast path
 * and the fail-open fallback — a store error reads as "no latch" and the
 * turn re-pays one refusal at worst, exactly the pre-fix behavior. Rows
 * self-clean after a day. The DB surface is the seat_fallback
 * loop_metrics row the consult records (meta.latchedUntil), which the
 * admin Model roles page, the owner briefing and the project status card
 * read (loop-metrics listActiveSeatLatches — which deliberately does NOT
 * surface the per-chat content_filter rows as seat-wide latches, same
 * ticket). Kill switch: SEAT_CONTENT_FILTER_LATCH_MIN=0 (governs stored
 * rows too — a flipped env retires the latch immediately).
 *
 * Leaf split mirrors seat-breaker.ts — with one refinement: the latch math
 * and the hold classifier (isSeatFallbackContentFilterLatchHold) are pure
 * and import NOTHING; the cross-process consult IO resolves
 * memory/context-store LAZILY (a dynamic import inside the IO functions),
 * so importing this module stays side-effect-free — a unit test or any
 * consumer without the DB env still loads the latch math alone, and only a
 * call that actually touches the shared store pays the module load (that
 * path is fail-open by contract).
 */

export interface SeatContentFilterLatch {
  /** The model-roles seat the refused run was on ('chat_orchestrator', …). */
  role: string;
  /** The chat (or coding session) whose transcript was refused. */
  chatId: string;
  /** The seat spec that was refused ('<label>:<modelId>'). */
  spec: string;
  status: number;
  /** The provider's own words, whitespace-collapsed, bounded. */
  reason: string;
  since: number;
  until: number;
  strikes: number;
}

export const SEAT_CONTENT_FILTER_LATCH_MIN_DEFAULT = 30;

/** env SEAT_CONTENT_FILTER_LATCH_MIN (minutes, default 30; 0 = no latch). */
export function seatContentFilterLatchMs(): number {
  const raw = String(process.env.SEAT_CONTENT_FILTER_LATCH_MIN ?? '').trim();
  const n = raw ? Number(raw) : SEAT_CONTENT_FILTER_LATCH_MIN_DEFAULT;
  if (!Number.isFinite(n) || n < 0) return SEAT_CONTENT_FILTER_LATCH_MIN_DEFAULT * 60_000;
  return Math.floor(n * 60_000);
}

const latches = new Map<string, SeatContentFilterLatch>();

/** Short-TTL (15 s) negative-miss cache for `seatContentFilterLatchConsult`
 *  (ticket 86e91b5e): unlatched chats skip repeat Postgres `storeGet` reads
 *  across consecutive turns within 15 s. Bounded LRU (max 4,096 entries),
 *  invalidated immediately on latch/clear, and bypassed under `JEST_WORKER_ID`
 *  unless explicitly opted in via test seam. */
export const SEAT_CONTENT_FILTER_NEGATIVE_CACHE_TTL_MS = 15_000;
const NEGATIVE_MISS_MAX_ENTRIES = 4_096;
const negativeMisses = new Map<string, number>();
let enableNegativeCacheInJest = false;

function negativeCacheEnabled(): boolean {
  return enableNegativeCacheInJest || !process.env.JEST_WORKER_ID;
}

function recordNegativeMiss(key: string, now: number): void {
  if (!negativeCacheEnabled()) return;
  if (negativeMisses.has(key)) {
    negativeMisses.delete(key);
  } else if (negativeMisses.size >= NEGATIVE_MISS_MAX_ENTRIES) {
    const oldest = negativeMisses.keys().next().value;
    if (oldest !== undefined) negativeMisses.delete(oldest);
  }
  negativeMisses.set(key, now + SEAT_CONTENT_FILTER_NEGATIVE_CACHE_TTL_MS);
}

function hasFreshNegativeMiss(key: string, now: number): boolean {
  if (!negativeCacheEnabled()) return false;
  const exp = negativeMisses.get(key);
  if (exp === undefined) return false;
  if (exp <= now) {
    negativeMisses.delete(key);
    return false;
  }
  return true;
}

// ── Cross-process state (ticket 46e12ad6, mirroring seat-breaker.ts) ────────
const STORE_NS = ['instance', 'seat-content-filter'];
/** Rows self-clean after a day — a latch window is minutes; the TTL is the
 *  bound, `until` is the authority. */
const SEAT_CONTENT_FILTER_ROW_TTL_MS = 24 * 3_600_000;

/**
 * Every reason marker a latched-consult seat_fallback row carries. The
 * consult writes the marker at the reason's START (agent.ts), so the
 * classifier is ^-anchored — a provider body echoing the phrase mid-string
 * does not classify. Pure.
 */
const SEAT_FALLBACK_CONTENT_FILTER_HOLD_MARKER_RE = /^content_filter \(latched\)/;

/**
 * Is this seat_fallback row a CONTENT-FILTER latch consult (ticket
 * 46e12ad6)? Such a row records a run that STARTED directly on the seat's
 * fallback because this (role, chat, spec) was already latched for a
 * content-filter refusal — ZERO rejected primary round trips were paid
 * (that is the latch working). The provider-watch storm bar counts it as a
 * content-filter hold (recorded, never a real failure), exactly the TFS-3
 * (0275a0e6) quota and d2fc5c52 breaker doctrine. Pure.
 */
export function isSeatFallbackContentFilterLatchHold(meta: { reason?: unknown } | null | undefined): boolean {
  const reason = String(meta?.reason ?? '').slice(0, 400);
  return SEAT_FALLBACK_CONTENT_FILTER_HOLD_MARKER_RE.test(reason);
}

const REASON_CAP = 300;

function latchKey(role: string | undefined | null, chatId: string | undefined | null, spec: string | undefined | null): string {
  return `${String(role ?? '').trim()}::${String(chatId ?? '').trim()}::${String(spec ?? '').trim()}`;
}

/** The classification the lane already made (seat-invalid-request.ts). */
export interface ContentFilterClassRef {
  status: number;
  detail: string;
}

/** Latch (role, chatId, spec) for the window. Re-latching extends the window and counts the strike. */
export function latchSeatContentFilter(
  role: string | undefined | null,
  chatId: string | undefined | null,
  spec: string | undefined | null,
  cls: ContentFilterClassRef,
  now: number = Date.now(),
): SeatContentFilterLatch | null {
  const roleKey = String(role ?? '').trim();
  const chatKey = String(chatId ?? '').trim();
  const specKey = String(spec ?? '').trim();
  if (!roleKey || !chatKey || !specKey) return null;
  const windowMs = seatContentFilterLatchMs();
  if (windowMs <= 0) return null;
  const key = latchKey(roleKey, chatKey, specKey);
  const prev = latches.get(key);
  const detail = String(cls.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, REASON_CAP);
  const entry: SeatContentFilterLatch = {
    role: roleKey,
    chatId: chatKey,
    spec: specKey,
    status: cls.status,
    reason: `content filter refused this conversation — ${detail}`,
    since: prev && prev.until > now ? prev.since : now,
    until: now + windowMs,
    strikes: prev && prev.until > now ? prev.strikes + 1 : 1,
  };
  latches.set(key, entry);
  negativeMisses.delete(key);
  // Cross-process (46e12ad6): mirror the row for the other boxes' consults.
  // Fire-and-forget, fail-open — the local Map already stands for THIS
  // process; a store error costs at most one re-discovery refusal elsewhere.
  // The store module resolves lazily so this leaf imports nothing at load.
  void (async () => {
    try {
      const { storePut } = await import('../memory/context-store');
      await storePut(STORE_NS, key, entry as unknown as Record<string, unknown>, { ttlMs: SEAT_CONTENT_FILTER_ROW_TTL_MS });
    } catch { /* fail-open */ }
  })();
  return entry;
}

/** The live latch for a (role, chatId, spec), or null (expired entries are dropped). */
export function seatContentFilterLatch(
  role: string | undefined | null,
  chatId: string | undefined | null,
  spec: string | undefined | null,
  now: number = Date.now(),
): SeatContentFilterLatch | null {
  const key = latchKey(role, chatId, spec);
  if (key.endsWith('::')) return null; // empty role/chat/spec never latched
  const e = latches.get(key);
  if (!e) return null;
  if (e.until <= now) { latches.delete(key); return null; }
  return e;
}

/** Stored-row shape guard (seat-breaker normalizeEntry doctrine): every
 *  field bounded, numbers floored — a malformed or cleared row reads as no
 *  latch. */
function normalizeLatchEntry(v: unknown): SeatContentFilterLatch | null {
  if (!v || typeof v !== 'object') return null;
  const e = v as Partial<SeatContentFilterLatch>;
  const role = String(e.role ?? '').trim().slice(0, 64);
  const chatId = String(e.chatId ?? '').trim().slice(0, 80);
  const spec = String(e.spec ?? '').trim().slice(0, 300);
  const until = Number(e.until) > 0 ? Math.floor(Number(e.until)) : 0;
  if (!role || !chatId || !spec || until <= 0) return null;
  return {
    role, chatId, spec,
    status: Math.floor(Number(e.status ?? 0)) || 0,
    reason: String(e.reason ?? '').slice(0, REASON_CAP),
    since: Number(e.since) > 0 ? Math.floor(Number(e.since)) : until,
    until,
    strikes: Math.max(1, Math.floor(Number(e.strikes ?? 1)) || 1),
  };
}

/**
 * The run-start consult, cross-process (ticket 46e12ad6): the local Map
 * first (fast path), then the shared store — a latch another box wrote
 * rehydrates THIS process's cache, so a load-balanced pair stops paying one
 * discovery refusal per box per chat. Fail-open to the process-local answer
 * on a store error; the kill switch governs STORED rows too (a flipped
 * SEAT_CONTENT_FILTER_LATCH_MIN=0 must retire existing latches immediately).
 */
export async function seatContentFilterLatchConsult(
  role: string | undefined | null,
  chatId: string | undefined | null,
  spec: string | undefined | null,
  now: number = Date.now(),
): Promise<SeatContentFilterLatch | null> {
  if (seatContentFilterLatchMs() <= 0) return null; // kill switch — even stored rows
  const key = latchKey(role, chatId, spec);
  if (key.endsWith('::')) return null; // empty role/chat/spec never latched
  const local = seatContentFilterLatch(role, chatId, spec, now);
  if (local) return local;
  if (hasFreshNegativeMiss(key, now)) return null;
  try {
    // Lazy: the store module resolves only on an actual cross-process miss —
    // importing this leaf never pulls the DB env chain.
    const { storeGet } = await import('../memory/context-store');
    const e = normalizeLatchEntry(await storeGet(STORE_NS, key));
    if (!e || e.until <= now) {
      recordNegativeMiss(key, now);
      return null;
    }
    negativeMisses.delete(key);
    latches.set(key, e); // rehydrate the process-local cache
    return e;
  } catch {
    return null; // fail-open: the process-local answer already stood (never negative-cached)
  }
}

export function listSeatContentFilterLatches(now: number = Date.now()): SeatContentFilterLatch[] {
  const out: SeatContentFilterLatch[] = [];
  for (const [key, e] of latches) {
    if (e.until <= now) { latches.delete(key); continue; }
    out.push(e);
  }
  return out.sort((a, b) => a.since - b.since);
}

/** The primary served a chat turn without a refusal — the conversation moved past the flagged
 *  material. Clears the local Map and zeroes the shared row (seat-breaker reset doctrine: no
 *  storeDelete — a zeroed/cleared row normalizes to no latch), fail-open. */
export function clearSeatContentFilterLatch(role: string | undefined | null, chatId: string | undefined | null, spec: string | undefined | null): void {
  const key = latchKey(role, chatId, spec);
  latches.delete(key);
  negativeMisses.delete(key);
  if (key.endsWith('::')) return;
  void (async () => {
    try {
      const { storePut } = await import('../memory/context-store');
      await storePut(STORE_NS, key, { clearedAt: Date.now() } as unknown as Record<string, unknown>, { ttlMs: SEAT_CONTENT_FILTER_ROW_TTL_MS });
    } catch { /* fail-open */ }
  })();
}

/** Test seams. */
export function __resetSeatContentFilterLatchesForTests(): void {
  latches.clear();
  negativeMisses.clear();
  enableNegativeCacheInJest = false;
}

export function __setSeatContentFilterNegativeCacheInTests(enabled: boolean): void {
  enableNegativeCacheInJest = enabled;
  if (!enabled) negativeMisses.clear();
}
