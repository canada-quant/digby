/**
 * Provider cooldown — a process-local circuit breaker for a rate-limited or
 * overloaded model PROVIDER (autonomy loop #3, 2026-09-19).
 *
 * THE COST WITHOUT IT: the lead-seat fallback (owner 2026-09-17) moves a 429 /
 * 5xx turn to a sibling seat and retries the CHOSEN seat on the very next
 * step. Under a sustained provider rate limit that means EVERY step pays one
 * rejected round trip before the fallback answers — Z.AI 2026-09-19
 * 00:00–03:10Z: 210 rejected glm-5.3 turns across 16 sessions (41 in one
 * ten-minute slot), each a wasted request that itself counts against the
 * provider's per-minute budget, so the storm fed itself.
 *
 * THE RULE: THRESHOLD rejections from one provider inside WINDOW_MS trip a
 * COOLDOWN_MS cooldown for that provider. While it holds, a lead seat on that
 * provider does not probe it — the run starts on (or stays on) its fallback
 * seat; the first step after the cooldown probes the primary again exactly as
 * the revert path always did. Rejections are 429 and 5xx (the provider
 * answering "not now"); billing suspensions are sticky per run and never
 * counted here; 400/401/403 never reach this module.
 *
 * Process-local by design: each web/worker process sees its own share of the
 * storm; the breaker bounds THIS process's contribution and needs no shared
 * state. Pure leaf — no imports. (RSW-1 cluster 29, 2026-11-02: the
 * PROVIDER_COOLDOWN_DISABLED=1 kill switch was deleted — the breaker is
 * unconditional; it had no reader left outside this module.)
 */

export const PROVIDER_COOLDOWN_WINDOW_MS = 120_000;
/**
 * The window for a SLOW rejection class (2026-11-12 Cloudflare-524 incident,
 * measured on prod). A rejection that takes ~120 s to arrive — the edge's Proxy
 * Read Timeout, a gateway timeout, a first-byte expiry — lands OUTSIDE the 120 s
 * window above BY CONSTRUCTION: prod's 524 rows had a median inter-arrival of
 * 181 s (min 22 s, max 5 129 s), so `filter(now - t < 120 000)` could never see
 * two of them, the breaker never tripped (zero provider_cooldown rows for that
 * class in 72 h), and one coding lane paid 22 consecutive 120 s stalls in an hour.
 * A slow class is remembered for 10 min instead: three 524-class rejections that
 * each take two minutes now accumulate and latch the provider off at the next run
 * start. Fast rejections (429, an immediate 5xx) keep the 120 s window unchanged.
 */
export const PROVIDER_COOLDOWN_SLOW_WINDOW_MS = 600_000;
export const PROVIDER_COOLDOWN_THRESHOLD = 3;
export const PROVIDER_COOLDOWN_MS = 180_000;
/** Adaptive ladder (2026-09-19 15:55Z: Z.AI re-tripped 15× in 2.5 h at a FIXED
 *  180 s — the breaker released, runs went back, the concurrency limit (code
 *  1302) hit again; 76 of 97 lead fallbacks still paid a rejected turn). Each
 *  trip that follows the previous cooldown within RESET_MS doubles the hold:
 *  180 → 360 → 720 → 900 s (cap). A quiet RESET_MS after a cooldown ends
 *  returns the ladder to the base. */
export const PROVIDER_COOLDOWN_MAX_MS = 900_000;
export const PROVIDER_COOLDOWN_RESET_MS = 600_000;

const strikes = new Map<string, number[]>();
const coolingUntil = new Map<string, number>();
const ladder = new Map<string, { consecutive: number; lastEnd: number }>();
/** fed575f9: providers whose current hold is a PLAN-WINDOW QUOTA verdict (not
 *  a per-minute storm) — the run-start notice words them differently ("a
 *  spent plan quota", not "repeated rejections") while staying inside the
 *  log-signal exemption's exact phrases. */
const quotaHolds = new Set<string>();

/** The hold a trip at `now` would impose, given the provider's recent trip history. Pure. */
export function providerCooldownDurationMs(consecutiveTrips: number): number {
  return Math.min(PROVIDER_COOLDOWN_MS * 2 ** Math.max(0, consecutiveTrips - 1), PROVIDER_COOLDOWN_MAX_MS);
}



/** Normalize a provider identity (the ProviderConfig label, e.g. "ZAI direct"). */
export function providerCooldownKey(label: string | undefined | null): string {
  return String(label ?? '').trim().toLowerCase() || 'unknown';
}

/**
 * Record one rejection. Returns whether THIS strike tripped a (new) cooldown,
 * the strike count inside the window, and the cooldown end when one holds.
 */
export function noteProviderRejection(
  label: string | undefined | null,
  now: number = Date.now(),
  opts?: { slow?: boolean },
): { tripped: boolean; strikes: number; until: number | null; consecutive?: number; durationMs?: number; windowMs?: number } {
  const key = providerCooldownKey(label);
  // A slow rejection class (a 524/gateway/first-byte timeout that itself took
  // ~120 s) is counted over a window longer than its own cadence — see
  // PROVIDER_COOLDOWN_SLOW_WINDOW_MS. Everything else keeps the fast window.
  const windowMs = opts?.slow ? Math.max(PROVIDER_COOLDOWN_WINDOW_MS, PROVIDER_COOLDOWN_SLOW_WINDOW_MS) : PROVIDER_COOLDOWN_WINDOW_MS;
  const list = (strikes.get(key) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  strikes.set(key, list);
  const existing = coolingUntil.get(key);
  if (existing && existing > now) return { tripped: false, strikes: list.length, until: existing, windowMs };
  if (list.length >= PROVIDER_COOLDOWN_THRESHOLD) {
    const prev = ladder.get(key);
    const consecutive = prev && now - prev.lastEnd < PROVIDER_COOLDOWN_RESET_MS ? prev.consecutive + 1 : 1;
    const durationMs = providerCooldownDurationMs(consecutive);
    const until = now + durationMs;
    coolingUntil.set(key, until);
    ladder.set(key, { consecutive, lastEnd: until });
    strikes.set(key, []); // the next window starts clean after the cooldown
    quotaHolds.delete(key); // review finding 6: a STORM hold replaces a lapsed quota verdict — the class flag must not outlive its hold
    return { tripped: true, strikes: list.length, until, consecutive, durationMs, windowMs };
  }
  return { tripped: false, strikes: list.length, until: null, windowMs };
}

/** Cooldown end (epoch ms) when the provider is cooling down right now, else null. */
export function providerCooldownUntil(label: string | undefined | null, now: number = Date.now()): number | null {
  const key = providerCooldownKey(label);
  const until = coolingUntil.get(key);
  if (!until) return null;
  if (until <= now) { coolingUntil.delete(key); quotaHolds.delete(key); return null; }
  return until;
}

/**
 * A PLAN-WINDOW quota verdict imposed as a cooldown hold (ticket fed575f9,
 * 2026-11-18). The 3-strike ladder above is the right tool for a per-minute
 * rate limit — a throttle can un-throttle any second, so re-probing after
 * 180–900 s is honest. A spent plan window CANNOT un-spend: the provider
 * itself stamps the reset (moonshot "weekly (7-day) usage limit … quota will
 * reset when the current 7-day window ends", Z.AI 1310 "resets at
 * 2026-11-19 02:33:09"), and against that multi-day outage the ladder is a
 * trip→lapse→re-probe loop that paid 461 rejected lead turns + 134 breaker
 * trips in 24 h (log-signal cddb0ebf). So a quota verdict trips IMMEDIATELY
 * (no strike window) and holds until the caller-computed epoch (the
 * provider's own reset stamp read as UTC and capped, else a 24 h TTL —
 * quotaObservationHoldUntil is the ONE shared interpretation). Never SHORTENS
 * an existing hold (a ladder hold already longer stands); extends a shorter
 * one. Not a ladder step: `ladder` is untouched, so a later per-minute storm
 * starts at 180 s as always. Pure leaf.
 */
export function noteProviderQuotaHoldUntil(
  label: string | undefined | null,
  holdUntil: number,
  now: number = Date.now(),
): { tripped: boolean; until: number } | null {
  if (!Number.isFinite(holdUntil) || holdUntil <= now) return null;
  const key = providerCooldownKey(label);
  const existing = coolingUntil.get(key) ?? 0;
  if (existing >= holdUntil) return { tripped: false, until: existing };
  coolingUntil.set(key, holdUntil);
  strikes.set(key, []); // the quota class never feeds the strike ladder
  quotaHolds.add(key);
  return { tripped: true, until: holdUntil };
}

/** fed575f9: is the provider's CURRENT hold a plan-window quota verdict? (A
 *  run-start notice words a quota hold differently from a storm hold.) Pure. */
export function providerCooldownIsQuotaHold(label: string | undefined | null): boolean {
  return quotaHolds.has(providerCooldownKey(label));
}

/** f4a1e285 (2026-12-04): the seat_fallback row / warn / transcript notice a
 *  run-start quota consult emits when its pick is the SAME spec on its plan
 *  row's pay-as-you-go leg is per-HOLD, not per-TURN. The incident: the
 *  dashscope 1-month plan hold (stamped to 2026-12-23) re-reported a full
 *  "HTTP 429 (provider cooldown — plan quota)" seat_fallback row + warn +
 *  ⚠︎ SEAT FAILOVER note on EVERY chat turn that resolved the plan leg first
 *  — 55 rows in 6 h across chat_orchestrator / project_supervisor /
 *  coding_default — for runs that STAYED on the same model via the direct
 *  leg. TRUE = this (label, hold) has not been reported by this process yet
 *  (the row/warn/notice fire once); false = already reported (the provider
 *  swap still happens, silently). A LONGER hold re-arms it. Process-local,
 *  like every state in this module. Pure leaf. */
const quotaNoticeReported = new Map<string, number>();
export function seatQuotaFallbackNoticeDue(
  label: string | undefined | null,
  holdUntil: number,
  now: number = Date.now(),
): boolean {
  if (!Number.isFinite(holdUntil) || holdUntil <= now) return true; // a bogus or lapsed stamp never silences an honest report
  const key = providerCooldownKey(label);
  const prev = quotaNoticeReported.get(key) ?? 0;
  if (prev >= holdUntil) return false;
  quotaNoticeReported.set(key, holdUntil);
  return true;
}

/** Test seam. */
export function __resetProviderCooldownForTests(): void {
  strikes.clear();
  coolingUntil.clear();
  ladder.clear();
  quotaHolds.clear();
  quotaNoticeReported.clear();
}
