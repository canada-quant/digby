/**
 * Signup abuse gate (ticket 883344f2, 2026-11-13) — the IP-frequency half.
 *
 * THE DEFECT THIS LEAF CLOSES. Registration had NO IP-frequency limit of its
 * own: the shared authRateLimit (20/15min across login+register+change-password
 * COMBINED) was the only cap, and its window is too short and too shared to
 * bound account farming — the attacker behind the 2026-11-13 incident created
 * 4 throwaway accounts in under 72h from one IP with no signal and no stop.
 * The owner's named remedy (2026-11-13, verbatim): "just a simple IP frequency
 * gate or something" — with email verification explicitly OUT (it would kill
 * registrations), so frequency is the gate.
 *
 * DESIGN (mirrors reserveAnonDeepResearchQuota, rate-limit.service.ts):
 *  • Two Redis windows per client — hourly and daily. An attacker can create
 *    at most REG_SIGNUP_IP_HOUR_LIMIT accounts per hour and REG_SIGNUP_IP_DAY_LIMIT
 *    per day from one address, regardless of how slow they go (the daily cap is
 *    what actually bounds farming; the hourly one stops a burst).
 *  • FAIL CLOSED on Redis errors: a cache outage must not become an open
 *    signup door. This is the ticket's explicit posture and the opposite of
 *    the fail-open denylist (which only ever DENIES, so failing open there is
 *    safe — here failing open would REMOVE the only gate).
 *  • Refund on refusal: a signup rejected for any downstream reason (duplicate
 *    email, denylist, reserved address) does not consume the caller's quota —
 *    only a CREATED account counts against the IP.
 *  • Keyed by the HMAC-hashed client IP (visitors/ip-hash.ts), never the raw
 *    address — the same rule every other Redis quota key follows ("ip addressed
 *    or unique hash", owner 2026-10-07). On a box where no client IP can be
 *    derived (QUOTA_TRUSTED_PROXY_HOPS unset) the gate STILL applies, keyed on
 *    a hash of the socket peer — better a coarse shared bucket than no gate.
 *
 * Import-light: config/redis + utils only. auth.service imports this module
 * statically; it must never pull prisma or config/env into the auth chain.
 */
import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { hashIp, normalizeIpForHash } from '../crossmodel/visitors/ip-hash';
import { peelClientIp } from '../../middleware/client-ip';
import type { RegistrationRequestContext } from '../../middleware/registration-signal';

/** Default per-IP signup caps. Overridable via env so an operator can tune without a deploy. */
export const DEFAULT_SIGNUP_IP_HOUR_LIMIT = 3;
export const DEFAULT_SIGNUP_IP_DAY_LIMIT = 10;

/** The hour/day windows (ms). Fixed, not env-tunable: they ARE the policy. */
const HOUR_WINDOW_MS = 60 * 60 * 1000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SignupQuotaDecision {
  allowed: boolean;
  /** Present only when refused: 'quota_exhausted' = over the cap; 'quota_unavailable' = Redis down (fail closed). */
  reason?: 'quota_exhausted' | 'quota_unavailable';
  /** The Redis key identity whose cap was hit (hashed — never a raw IP). */
  key: string | null;
  limit: number;
  window: 'hour' | 'day';
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  // Blank means UNSET — the classic `VAR=${VAR:-}` compose templating leaves
  // an empty string, and Number('') === 0 would arm a refuse-everything gate
  // (review finding, ticket 883344f2). Fall back instead.
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** The per-IP signup caps (env-tunable; negative/absent ⇒ default). */
export function signupIpHourLimit(): number {
  return intEnv('REG_SIGNUP_IP_HOUR_LIMIT', DEFAULT_SIGNUP_IP_HOUR_LIMIT);
}
export function signupIpDayLimit(): number {
  return intEnv('REG_SIGNUP_IP_DAY_LIMIT', DEFAULT_SIGNUP_IP_DAY_LIMIT);
}

/**
 * The identity a signup's quota is keyed on: the HMAC hash of the BEST client
 * IP we can derive for this request, lowercased and normalized. Never the raw
 * address. Falls back through: hop-anchored client IP → req.ip → socket peer
 * — a box that cannot derive a client IP still gets a (coarser, proxy-node-
 * keyed) bucket rather than no gate at all.
 */
export function signupQuotaKey(req: RegistrationRequestContext): string {
  // `||` (not `??`): normalizeIpForHash returns '' for a missing address — an
  // empty string must fall through to the next source, not short-circuit.
  const clientIp =
    peelClientIp(req) ||
    normalizeIpForHash(req.ip) ||
    normalizeIpForHash((req.socket as any)?.remoteAddress) ||
    'unknown';
  // hashIp NEVER returns its input (HMAC, or null for missing/'unknown') — so
  // a raw address can never land in a Redis key. When no address can be derived
  // at all, every such caller shares ONE coarse 'noip' bucket (the visit-events
  // limiter's idiom) — better a shared bucket than no gate.
  return hashIp(clientIp) ?? 'noip';
}

/** Key shapes: prefix + hashed identity + window. The prefix is unique to this gate. */
function hourKey(id: string): string { return `reg:signup:ip:h:${id}`; }
function dayKey(id: string): string { return `reg:signup:ip:d:${id}`; }

/**
 * Reserve ONE signup slot for the caller's IP. Returns the decision; on
 * refusal the caller must NOT create the account. Throws NEVER — a Redis
 * outage answers `{allowed:false, reason:'quota_unavailable'}` (fail closed).
 */
export async function reserveSignupQuota(req: RegistrationRequestContext): Promise<SignupQuotaDecision> {
  const hourLimit = signupIpHourLimit();
  const dayLimit = signupIpDayLimit();
  const id = signupQuotaKey(req);

  // A deliberately-unlimited gate (both limits explicitly 0) is an operator
  // opt-out; the denylist/reserved-address checks below still apply. A 0 on
  // ONE knob means "no cap of that kind" (the other window still governs) —
  // never "refuse everything" (review finding, ticket 883344f2).
  if (hourLimit === 0 && dayLimit === 0) return { allowed: true, key: null, limit: 0, window: 'hour' };

  try {
    const hKey = hourKey(id);
    const dKey = dayKey(id);
    const hourCount = (await redisClient.incr(hKey)) as number;
    if ((await redisClient.pTTL(hKey)) < 0) await redisClient.pExpire(hKey, HOUR_WINDOW_MS);
    const dayCount = (await redisClient.incr(dKey)) as number;
    if ((await redisClient.pTTL(dKey)) < 0) await redisClient.pExpire(dKey, DAY_WINDOW_MS);

    if (hourLimit > 0 && hourCount > hourLimit) {
      try { await redisClient.decr(hKey); } catch { /* best-effort refund */ }
      try { await redisClient.decr(dKey); } catch { /* best-effort refund */ }
      return { allowed: false, reason: 'quota_exhausted', key: id, limit: hourLimit, window: 'hour' };
    }
    if (dayLimit > 0 && dayCount > dayLimit) {
      try { await redisClient.decr(hKey); } catch { /* best-effort refund */ }
      try { await redisClient.decr(dKey); } catch { /* best-effort refund */ }
      return { allowed: false, reason: 'quota_exhausted', key: id, limit: dayLimit, window: 'day' };
    }
    return { allowed: true, key: id, limit: Math.max(hourLimit, dayLimit), window: 'hour' };
  } catch (err: any) {
    // FAIL CLOSED (the ticket's explicit posture): a Redis outage must not open
    // the signup door. The blast radius is bounded by authRateLimit (20/15min
    // shared) still running in front, and by the warn row below.
    logger.warn(`signup-guard: quota reserve failed (fail-closed): ${err?.message ?? err}`);
    return { allowed: false, reason: 'quota_unavailable', key: null, limit: 0, window: 'hour' };
  }
}

/**
 * Refund ONE signup slot (both windows) after a REFUSED signup — only a
 * CREATED account consumes the caller's quota. Best-effort; never throws.
 *
 * GUARDED (review finding, ticket 883344f2): when the gate is disabled
 * (both knobs 0) the reserve path never INCRs — a refund here would DECR
 * keys that do not exist, and Redis DECR creates a missing key at -1. After
 * the gate is re-enabled those negative counters would OVER-GRANT quota
 * (measured: 4 signups allowed against a cap of 3). The refund therefore
 * takes the same disabled-gate early-out as the reserve.
 */
export async function refundSignupQuota(req: RegistrationRequestContext): Promise<void> {
  if (signupIpHourLimit() === 0 && signupIpDayLimit() === 0) return;
  try {
    const id = signupQuotaKey(req);
    await redisClient.decr(hourKey(id));
    await redisClient.decr(dayKey(id));
  } catch { /* best-effort — a stuck counter errs toward refusing, never toward opening */ }
}
