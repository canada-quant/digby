/**
 * Registration telemetry helper (ticket a36dc5dc, 2026-11-13).
 *
 * The signup path is the ONE unauthenticated write on the platform, and before
 * this leaf it produced no signal on ANY outcome: a blocked registration and a
 * successful one were both invisible to every telemetry view, so the owner's
 * "did the attacker re-register as admin@digby.ai" question was unanswerable
 * from data. This leaf emits two loop-metric kinds so both halves are one
 * get_fleet_telemetry view 'metrics' read:
 *
 *  • `registration_attempt`  — every attempt that REACHED the service
 *    (outcome created | already_exists | terms_refused), emitted from
 *    auth.service register().
 *  • `registration_blocked`  — every refusal BEFORE the service (reason
 *    denylist_ip | rate_limited | validation_error), emitted from the
 *    denylist ip guard, the authRateLimit 429 branch and the zod catch.
 *
 * HASH DISCIPLINE (the auth_login_failed pattern, error-handler.ts): the row
 * carries a sha256[:16] of the attempted EMAIL and of the caller IPs — never
 * the address, never the raw IP, never the password. An unauthenticated writer
 * controls every input here, so the row must not become a log-injection or
 * PII surface. Emitting is fire-and-forget and never throws.
 *
 * Why a leaf and not an inline emit in each site: all three emit sites share
 * the hash helpers and the path matcher, and the dynamic import keeps the
 * emit import-light exactly like recordLoginFailure / AUTH_PASSWORD_CHANGED
 * (loop-metrics.service pulls config/database; auth code must not, statically).
 */

import { createHash } from 'crypto';
import { Request } from 'express';
import { peelClientIp } from './client-ip';

/**
 * The request context the registration emits read. Deliberately the PICKED
 * halves of Express's Request (the attribution + routing fields), so a test
 * can hand-build one without booting an app — the same trick error-handler's
 * `Pick<Request, 'method' | 'originalUrl' | 'url'>` matchers use.
 */
export type RegistrationRequestContext = Pick<
  Request,
  'ip' | 'headers' | 'socket' | 'method' | 'originalUrl' | 'url'
> & { body?: any };

/** Pure helper (exported for tests): sha256(value)[:16]. Same shape as error-handler.ts shortHash. */
export function shortHashOf(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

const REGISTER_PATH = /^\/api\/auth\/register(?:[/?#]|$)/;

/** POST /api/auth/register — the one route whose rows these are. Mirrors isLoginAttempt. */
export function isRegisterAttempt(req: Pick<Request, 'method' | 'originalUrl' | 'url'>): boolean {
  if (String(req.method || '').toUpperCase() !== 'POST') return false;
  return REGISTER_PATH.test(String(req.originalUrl || req.url || ''));
}

/** The attribution half of a row (never raw values). Mirrors loginFailureMeta. */
export function registrationMetaFrom(
  req: Pick<Request, 'ip' | 'headers' | 'socket'>,
  email: unknown,
): { emailHash: string | null; ipHash: string | null; clientIpHash?: string } {
  const address = typeof email === 'string' ? String(email).trim().toLowerCase() : '';
  const clientIp = peelClientIp(req);
  return {
    emailHash: address ? shortHashOf(address) : null,
    ipHash: req.ip ? shortHashOf(req.ip) : null,
    ...(clientIp ? { clientIpHash: shortHashOf(clientIp) } : {}),
  };
}

/**
 * ONE registration_attempt row. Fire-and-forget; never throws (the loop-metrics
 * contract). Called from auth.service register() on every service-reached
 * outcome. `outcome` must be created | already_exists | terms_refused.
 */
export function recordRegistrationAttempt(
  req: RegistrationRequestContext,
  email: unknown,
  outcome: 'created' | 'already_exists' | 'terms_refused',
): void {
  void import('../modules/crossmodel/platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) =>
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.REGISTRATION_ATTEMPT,
        meta: { outcome, ...registrationMetaFrom(req, email) },
      }),
    )
    .catch(() => undefined);
}

export type RegistrationBlockReason =
  | 'denylist_ip'
  | 'rate_limited'
  | 'validation_error'
  | 'denylist_email'
  | 'reserved_address'
  | 'ip_frequency';

/**
 * ONE registration_blocked row. Fire-and-forget; never throws. Called from the
 * pre-service refusal points (denylist ip guard, authRateLimit 429, zod catch)
 * and the signup-gate refusals inside auth.service register() (denylist_email,
 * reserved_address, ip_frequency — ticket 883344f2). `email` is whatever the
 * (untrusted) body offered; it is hashed, never stored.
 *
 * `quotaReason` (ip_frequency rows only, review finding 5): the signup-guard's
 * own discriminator — 'quota_exhausted' (a real cap was hit: an attacker, or a
 * shared NAT) vs 'quota_unavailable' (Redis down, fail-closed: EVERY signup is
 * being refused and the operator must see that in telemetry, not on the forum).
 * A code-controlled enum, never body input, so it is emitted as-is.
 */
export function recordRegistrationBlocked(
  req: RegistrationRequestContext,
  reason: RegistrationBlockReason,
  email?: unknown,
  quotaReason?: 'quota_exhausted' | 'quota_unavailable',
): void {
  void import('../modules/crossmodel/platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) =>
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.REGISTRATION_BLOCKED,
        meta: {
          reason,
          ...(quotaReason ? { quota: quotaReason } : {}),
          ...registrationMetaFrom(req, email),
        },
      }),
    )
    .catch(() => undefined);
}
