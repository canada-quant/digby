/**
 * Per-account login lockout (2026-11-17), shared by the password login and
 * directory (LDAP) sign-in.
 *
 * 10 failures in 15 minutes lock the account's window; after 4 failures every
 * further attempt waits 2^(n-4) seconds (capped at 60 s) first. Counted in
 * Redis so every replica sees the same window. FAIL OPEN on a Redis outage: a
 * lockout that cannot read its counter must never lock a real user out (the
 * per-IP express-rate-limit gate still applies).
 *
 * Moved out of auth.service.ts unchanged so LDAP sign-in applies the SAME rule
 * rather than a copy that could drift. The password login keys on the
 * normalized email; LDAP keys on `ldap:<username>` — a different credential,
 * so a different counter (and the directory applies its own lockout policy).
 */

import { createHash } from 'crypto';
import redisClient from '../../config/redis';
import { AppError } from '../../middleware/error-handler';
import logger from '../../utils/logger';

export const LOGIN_FAIL_MAX = 10;
export const LOGIN_FAIL_WINDOW_SEC = 15 * 60;
export const LOGIN_COOL_START = 4;
export const LOGIN_COOL_MAX_SEC = 60;

export interface LockoutKeys {
  failKey: string;
  coolKey: string;
}

/** Redis keys for one login identifier (already normalized by the caller). */
export function lockoutKeys(identifier: string): LockoutKeys {
  const digest = createHash('sha256').update(identifier).digest('hex').slice(0, 32);
  return { failKey: `login:fail:${digest}`, coolKey: `login:cool:${digest}` };
}

/**
 * Throw 429 when the identifier is inside a cooldown or past the threshold.
 * Runs BEFORE any password work, so a correct password during a lockout is
 * still refused — that is the point.
 */
export async function assertNotLockedOut(keys: LockoutKeys): Promise<void> {
  let failed = 0;
  try {
    failed = Number((await redisClient.get(keys.failKey)) ?? 0) || 0;
    const cool = await redisClient.ttl(keys.coolKey);
    if (cool > 0) {
      throw new AppError(429, `Too many failed login attempts. Try again in ${cool} seconds.`);
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.warn(`login lockout: counter read failed (failing open): ${String(err).slice(0, 120)}`);
  }
  if (failed >= LOGIN_FAIL_MAX) {
    throw new AppError(
      429,
      `Too many failed login attempts for this account. Try again in ${Math.round(LOGIN_FAIL_WINDOW_SEC / 60)} minutes.`,
    );
  }
}

/**
 * Count one failure without resetting the window: INCR, then set the TTL only
 * when the key has none (NX), so the tenth failure in a burst cannot extend the
 * lockout indefinitely. Fail open.
 */
export async function recordLoginFailure(keys: LockoutKeys): Promise<void> {
  try {
    const res = await redisClient.multi().incr(keys.failKey).expire(keys.failKey, LOGIN_FAIL_WINDOW_SEC, 'NX').exec();
    // `exec()` returns the command results in order: [incr, expire].
    const count = Number(Array.isArray(res) ? res[0] : 0) || 0;
    if (count >= LOGIN_COOL_START) {
      const ttl = Math.min(2 ** (count - LOGIN_COOL_START), LOGIN_COOL_MAX_SEC);
      // NX: a later failure must not extend an active cooldown.
      await redisClient.set(keys.coolKey, '1', { EX: ttl, NX: true });
    }
  } catch (err) {
    logger.warn(`login lockout: counter write failed (failing open): ${String(err).slice(0, 120)}`);
  }
}

/** A successful sign-in clears the window and the cooldown. */
export async function clearLoginFailures(keys: LockoutKeys): Promise<void> {
  try {
    await redisClient.del([keys.failKey, keys.coolKey]);
  } catch {
    /* fail open: the TTL expires the counter anyway */
  }
}
