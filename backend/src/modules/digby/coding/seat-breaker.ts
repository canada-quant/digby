/**
 * Seat breaker — a cross-process QUARANTINE for a seat's model spec after K
 * consecutive HARD provider failures (ticket d2fc5c52, 2026-12-03).
 *
 * The incident: the Fleet Supervisor seat's primary (gemini:models/gemini-4-neon)
 * was hard-down provider-side for hours — HTTP 503 "This model is currently
 * experiencing high demand" and first-byte timeouts. The lead-seat fallback
 * absorbed every turn (the supervisor kept running), but EVERY wake paid one
 * dead-primary round trip before failing over: 21 real seat_fallback rows in
 * 6 h, one wasted first-byte wait per supervision wake, and the provider-watch
 * storm bar (≥ 15 real rows / 6 h) stayed tripped.
 *
 * Why the existing mechanisms did not catch it (and are deliberately not bent):
 *   - provider-cooldown.ts counts strikes per PROVIDER LABEL inside a 120 s
 *     (fast) / 10 min (slow class) window and holds 180 s → 900 s — tuned for
 *     a BURST. A dead primary surfacing once per wake (median inter-arrival
 *     ~20 min) never accumulates three-in-window, so it never trips: a
 *     persistent-but-slow-cadence outage is invisible to it by construction.
 *   - seat-invalid-request.ts latches deterministic 4xx fingerprints only.
 *   - provider-quota.ts / the serving-plans ladder own plan-window quota holds
 *     and their own reprobe (upstream PR) — a 429 is a provider ANSWERING, not a
 *     dead one, and is not a hard failure here.
 *
 * THE RULE: SEAT_BREAKER_THRESHOLD consecutive hard failures — the classes
 * leadSeatHttpFailure words as `HTTP 503` (any 5xx) or `FBTIMEOUT (no first
 * byte)` (deliberately NOT its clamped sibling `FBTIMEOUT (clamped at N ms)`,
 * fdd7796f 2026-12-04: a caller-supplied first-byte bound expiring is budget
 * evidence, not dead-primary evidence) — on one (seat role, model spec)
 * quarantine that spec for
 * SEAT_BREAKER_QUARANTINE_MS, doubling per consecutive trip up to a cap.
 * While the hold stands, a lead seat on that spec does not probe it: the run
 * STARTS on its fallback (agent.ts run-start consult — the same swap the
 * provider cooldown performs) and the mid-run revert is gated. The quarantine
 * is HEALTH-GATED: the first attempt after the hold lapses IS the re-probe
 * (half-open — no background probe loop; the serving-plans ladder reprobe
 * owns that surface), a SUCCESS on the spec resets the breaker (escalation
 * ladder included), and the next hard failure re-quarantines at the escalated
 * window. Failures are counted per (role, spec), so a mid-run failover that
 * hard-kills the FALLBACK tracks the fallback's own key.
 *
 * Cross-process by design (one store row per key — the fed575f9 lesson: N
 * process-local breakers each pay their own discovery against the same dead
 * primary, and supervisor wakes land on whichever worker is free). Last write
 * wins on a concurrent read-modify-write: two processes recording the same
 * failure may lose one strike — acceptable, the next failure still trips.
 * Fail-open everywhere: a store error reads as "no quarantine" and a failed
 * note is dropped — telemetry and the run are never blocked by the breaker.
 *
 * Pure leaf classifiers (isSeatBreakerHardFailure, isSeatFallbackBreakerHold)
 * import nothing; the store IO (note/consult/list) imports only
 * memory/context-store.
 */

import { storeGet, storePut, storeListNamespace } from '../../crossmodel/memory/context-store';

export const SEAT_BREAKER_THRESHOLD_DEFAULT = 3;
export const SEAT_BREAKER_QUARANTINE_MS_DEFAULT = 15 * 60_000;
export const SEAT_BREAKER_QUARANTINE_MAX_MS_DEFAULT = 60 * 60_000;
/** Rows self-clean after a week — a spec that recovered without a reset (its
 *  resetting run landed on another process) starts the next outage fresh. */
const SEAT_BREAKER_ROW_TTL_MS = 7 * 24 * 3_600_000;

/** K consecutive hard failures before a trip. ≥ 1; 1 trips on the first hard
 *  failure (a owner wanting maximum protection can set it). */
export function seatBreakerThreshold(): number {
  const raw = Number(process.env.SEAT_BREAKER_THRESHOLD);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : SEAT_BREAKER_THRESHOLD_DEFAULT;
}

/** Base quarantine window (ms). Clamped to ≥ 60 s so a fat-fingered env value
 *  cannot turn the breaker into a per-turn probe loop. */
export function seatBreakerQuarantineBaseMs(): number {
  const raw = Number(process.env.SEAT_BREAKER_QUARANTINE_MS);
  if (Number.isFinite(raw) && raw >= 60_000) return Math.floor(raw);
  return SEAT_BREAKER_QUARANTINE_MS_DEFAULT;
}

/** Quarantine cap (ms) — the escalation ladder's ceiling. */
export function seatBreakerQuarantineMaxMs(): number {
  const raw = Number(process.env.SEAT_BREAKER_QUARANTINE_MAX_MS);
  const base = seatBreakerQuarantineBaseMs();
  if (Number.isFinite(raw) && raw >= base) return Math.floor(raw);
  return Math.max(SEAT_BREAKER_QUARANTINE_MAX_MS_DEFAULT, base);
}

/** The window a trip at ladder position `trips` (1-based) imposes. Pure. */
export function seatBreakerWindowMs(trips: number, base = seatBreakerQuarantineBaseMs(), max = seatBreakerQuarantineMaxMs()): number {
  const n = Math.max(1, Math.floor(Number.isFinite(trips) ? trips : 1));
  return Math.min(base * 2 ** (n - 1), max);
}

/**
 * Is a leadSeatHttpFailure class a HARD failure (dead-primary evidence)?
 * 5xx (incl. the incident's HTTP 503) and the first-byte timeout. NOT: 429
 * (the provider answering "not now" — provider-cooldown's strike ladder owns
 * it), billing (its own sticky lane + owner ticket), 402/403 quota shapes
 * (the serving-plans family owns them), and — fdd7796f (2026-12-04) — the
 * CLAMPED first-byte class `FBTIMEOUT (clamped at N ms)`: a caller-supplied
 * bound (the chat foreground budget's clamp, 8e81002f) expiring before the
 * provider started says the BUDGET ran out, not that the seat is dead. A
 * healthy-but-slow seat (7–36 s documented TTFT) cut at 10–20 s of a spent
 * budget must not count toward cross-process quarantine of the (role, spec)
 * — the responsiveness fix must not shrink the effective seat pool during a
 * slow-provider window. The provider cooldown still counts the strike (its
 * slow window matches the FBTIMEOUT family). Pure.
 */
export function isSeatBreakerHardFailure(leadHttp: string | null | undefined): boolean {
  if (!leadHttp) return false;
  // Stated explicitly (the exact-match below already excludes it): a clamped
  // class stays soft even if the wording drifts, and a reader sees the contract.
  if (leadHttp.startsWith('FBTIMEOUT (clamped at ')) return false;
  if (leadHttp === 'FBTIMEOUT (no first byte)') return true;
  return /^HTTP 5\d\d$/.test(leadHttp);
}

/**
 * Every reason marker a quarantined-START seat_fallback row carries. The
 * consult writes the marker at the reason's START (agent.ts), so the
 * classifier is ^-anchored — a provider body echoing the phrase mid-string
 * does not classify. Pure.
 */
const SEAT_FALLBACK_BREAKER_HOLD_MARKER_RE = /^seat breaker: quarantined/;

/**
 * Is this seat_fallback row a BREAKER hold (ticket d2fc5c52)? Such a row
 * records a run that STARTED on the seat's fallback because the primary's
 * spec was already quarantined — NO dead-primary round trip was paid. The
 * provider-watch storm bar counts it as a breaker hold (recorded, never a
 * real failure), exactly the TFS-3 (0275a0e6) doctrine quota holds follow.
 * Pure.
 */
export function isSeatFallbackBreakerHold(meta: { reason?: unknown } | null | undefined): boolean {
  const reason = String(meta?.reason ?? '').slice(0, 400);
  return SEAT_FALLBACK_BREAKER_HOLD_MARKER_RE.test(reason);
}

// ── State (one store row per key) ───────────────────────────────────────────

const STORE_NS = ['instance', 'seat-breaker'];

export interface SeatBreakerEntry {
  /** Consecutive hard failures since the last observed SUCCESS on the spec. */
  consecutiveHard: number;
  /** Epoch ms — while `now < quarantineUntil` the seat skips this spec. 0 = none. */
  quarantineUntil: number;
  /** Trip ladder position (1 = first trip); a SUCCESS resets it to 0. */
  trips: number;
  /** The class that last failed hard (`HTTP 503`, `FBTIMEOUT (no first byte)`). */
  lastHardReason?: string;
  lastHardAt?: number;
  lastTripAt?: number;
  lastResetAt?: number;
}

/** What a run-start consult needs: the live hold + why it exists. */
export interface SeatBreakerConsult {
  until: number;
  consecutiveHard: number;
  trips: number;
  lastHardReason?: string;
  /** The numeric HTTP status of the last hard failure when its class words
   *  one (`HTTP 503` → 503) — stamped on the consult's leadSeatFallback
   *  record and seat_fallback row so they carry the SAME httpStatus shape
   *  the provider-cooldown consult's row does (pin 1ece90ad asserts it). */
  lastHttpStatus?: number;
}

/** The quarantine snapshot the providers telemetry view surfaces. */
export interface SeatBreakerSnapshot extends SeatBreakerConsult {
  role: string;
  spec: string;
  lastHardAt?: number;
  lastTripAt?: number;
}

const breakerKey = (role: string, spec: string): string => `${String(role).slice(0, 64)}::${String(spec).slice(0, 300)}`;

function normalizeEntry(v: unknown): SeatBreakerEntry | null {
  if (!v || typeof v !== 'object') return null;
  const e = v as Partial<SeatBreakerEntry>;
  const consecutiveHard = Math.max(0, Math.floor(Number(e.consecutiveHard ?? 0)) || 0);
  const quarantineUntil = Number(e.quarantineUntil) > 0 ? Math.floor(Number(e.quarantineUntil)) : 0;
  const trips = Math.max(0, Math.floor(Number(e.trips ?? 0)) || 0);
  return {
    consecutiveHard,
    quarantineUntil,
    trips,
    ...(typeof e.lastHardReason === 'string' && e.lastHardReason ? { lastHardReason: e.lastHardReason.slice(0, 80) } : {}),
    ...(Number(e.lastHardAt) > 0 ? { lastHardAt: Math.floor(Number(e.lastHardAt)) } : {}),
    ...(Number(e.lastTripAt) > 0 ? { lastTripAt: Math.floor(Number(e.lastTripAt)) } : {}),
    ...(Number(e.lastResetAt) > 0 ? { lastResetAt: Math.floor(Number(e.lastResetAt)) } : {}),
  };
}

export interface SeatBreakerTripResult {
  tripped: boolean;
  until: number;
  consecutiveHard: number;
  trips: number;
}

/**
 * Record one hard failure on (role, spec). Consecutive counting: a success
 * resets the counter (noteSeatBreakerSuccess); non-hard failures leave it
 * untouched. Returns the live state — `tripped: true` when THIS note crossed
 * the threshold and a (new) quarantine started. Fail-open: a store error
 * returns null (the run's own failover lanes have already fired).
 */
export async function noteSeatBreakerFailure(
  role: string,
  spec: string,
  leadHttp: string | null | undefined,
  now: number = Date.now(),
): Promise<SeatBreakerTripResult | null> {
  if (!role || !spec || !isSeatBreakerHardFailure(leadHttp)) return null;
  const key = breakerKey(role, spec);
  try {
    const prev = normalizeEntry(await storeGet(STORE_NS, breakerKey(role, spec))) ?? { consecutiveHard: 0, quarantineUntil: 0, trips: 0 };
    const consecutiveHard = prev.consecutiveHard + 1;
    const alreadyQuarantined = prev.quarantineUntil > now;
    let trips = prev.trips;
    let quarantineUntil = prev.quarantineUntil;
    let tripped = false;
    if (!alreadyQuarantined && consecutiveHard >= seatBreakerThreshold()) {
      trips = prev.trips + 1;
      quarantineUntil = now + seatBreakerWindowMs(trips);
      tripped = true;
    }
    const entry: SeatBreakerEntry = {
      consecutiveHard,
      quarantineUntil,
      trips,
      lastHardReason: String(leadHttp).slice(0, 80),
      lastHardAt: now,
      ...(tripped ? { lastTripAt: now } : {}),
    };
    await storePut(STORE_NS, key, entry as unknown as Record<string, unknown>, { ttlMs: SEAT_BREAKER_ROW_TTL_MS });
    return { tripped, until: quarantineUntil, consecutiveHard, trips };
  } catch {
    return null; // fail-open — never block the run on the breaker's own state
  }
}

/**
 * A turn SUCCEEDED on (role, spec) — the spec is healthy. Resets the breaker
 * (counter + ladder + hold). This is the health-gated re-probe's success
 * path: the first attempt after a lapsed quarantine IS the probe, and its
 * success returns the provider to full rotation. Cheap no-op when no row
 * exists (one indexed read). Returns true when a row was reset. Fail-open.
 */
export async function noteSeatBreakerSuccess(role: string, spec: string, now: number = Date.now()): Promise<boolean> {
  if (!role || !spec) return false;
  const key = breakerKey(role, spec);
  try {
    const prev = normalizeEntry(await storeGet(STORE_NS, key));
    if (!prev || (prev.consecutiveHard === 0 && prev.quarantineUntil === 0 && prev.trips === 0)) return false;
    await storePut(
      STORE_NS,
      key,
      { consecutiveHard: 0, quarantineUntil: 0, trips: 0, lastResetAt: now } as unknown as Record<string, unknown>,
      { ttlMs: SEAT_BREAKER_ROW_TTL_MS },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The live quarantine for (role, spec), as a run-start consult reads it.
 * Null when nothing holds (no row, hold lapsed, or store unreadable —
 * fail-open). A LAPSED hold is returned as null so the very next attempt
 * re-probes the spec (half-open).
 */
export async function seatBreakerConsult(role: string, spec: string, now: number = Date.now()): Promise<SeatBreakerConsult | null> {
  if (!role || !spec) return null;
  try {
    const e = normalizeEntry(await storeGet(STORE_NS, breakerKey(role, spec)));
    if (!e || e.quarantineUntil <= now) return null;
    const statusMatch = /^HTTP (\d{3})$/.exec(e.lastHardReason ?? '');
    return {
      until: e.quarantineUntil,
      consecutiveHard: e.consecutiveHard,
      trips: e.trips,
      ...(e.lastHardReason ? { lastHardReason: e.lastHardReason } : {}),
      ...(statusMatch ? { lastHttpStatus: Number(statusMatch[1]) } : {}),
    };
  } catch {
    return null;
  }
}

/** Every ACTIVE quarantine (for the providers telemetry view). Fail-open []. */
export async function listSeatBreakerQuarantines(now: number = Date.now()): Promise<SeatBreakerSnapshot[]> {
  try {
    const rows = await storeListNamespace<SeatBreakerEntry>(STORE_NS, { limit: 200 });
    const out: SeatBreakerSnapshot[] = [];
    for (const r of rows) {
      const e = normalizeEntry(r.value);
      if (!e || e.quarantineUntil <= now) continue;
      const sep = r.key.indexOf('::');
      if (sep <= 0) continue;
      out.push({
        role: r.key.slice(0, sep),
        spec: r.key.slice(sep + 2),
        until: e.quarantineUntil,
        consecutiveHard: e.consecutiveHard,
        trips: e.trips,
        ...(e.lastHardReason ? { lastHardReason: e.lastHardReason } : {}),
        ...(e.lastHardAt ? { lastHardAt: e.lastHardAt } : {}),
        ...(e.lastTripAt ? { lastTripAt: e.lastTripAt } : {}),
      });
    }
    return out.sort((a, b) => a.until - b.until);
  } catch {
    return [];
  }
}
