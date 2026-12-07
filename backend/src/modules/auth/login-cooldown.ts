/**
 * Per-ACCOUNT soft login cooldown (2026-11-20; ported from the public repo's
 * 6a51fd8 / PR #58 — the exponential-cooldown half ONLY).
 *
 * WHY. The express-rate-limit gate on /api/auth/login (app.ts authRateLimit) is
 * per CLIENT (20 / 15 min), so a botnet gets 20 guesses per address against one
 * account, and a fast loop from one address spends its 20 at full speed. This
 * layer counts failures per ACCOUNT in Redis (shared by every replica, blue and
 * green) and, from the LOGIN_COOL_START-th failure inside the window, makes each
 * further attempt wait 2^(n - LOGIN_COOL_START) seconds, capped at
 * LOGIN_COOL_MAX_SEC — refused with a 429 BEFORE any user lookup or password
 * work, with the remaining seconds in the message.
 *
 * WHAT IS DELIBERATELY NOT PORTED: the public commit's hard lockout (10 failures
 * / 15 min refuses even a CORRECT password). Failed logins are forgeable by
 * anyone who knows an address, so a hard lockout is a free denial-of-service
 * lever against any named user — exactly what platform/security-attack-detector.ts
 * rules out ("no lockout lever"; an admin decides by hand). The cooldown is
 * bounded instead: one wait of at most LOGIN_COOL_MAX_SEC, never extended by a
 * later failure (SET NX), after which the real owner's correct password signs
 * in and clears everything. Residual lever (stated, not hidden): an attacker who
 * re-arms the cooldown the moment it lapses can keep an account's sign-in
 * delayed, at the price of one guess per window per account through the per-
 * client limiter — the breadth detector sees exactly that shape.
 *
 * INVARIANTS (pinned by login-cooldown.test.ts):
 *   - keys are sha256(normalized email)-prefixed — no raw address in Redis;
 *   - the failure window is set with EXPIRE NX, so later failures never
 *     extend it, and the cooldown key with SET NX, so a failure inside an
 *     active cooldown never lengthens it;
 *   - unknown / inactive addresses count exactly like a wrong password, so the
 *     cooldown is not an account-existence oracle (a 429 on the 5th try must
 *     not mean "this address has an account");
 *   - a successful sign-in deletes both keys;
 *   - EVERY Redis error fails OPEN (warn + proceed): a cooldown that cannot read
 *     or write its counter must never block a real user.
 *
 * Release switch LOGIN_COOLDOWN_DISABLED=1 restores the pre-2026-11-20 login
 * (no per-account counting, no cooldown refusal).
 *
 * Import-light (config/redis + utils + the AppError leaf), like signup-guard.ts:
 * auth.service imports it statically.
 */
import { createHash } from 'crypto';
import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { AppError } from '../../middleware/error-handler';

/** The failure-count window: failures older than this stop counting. */
export const LOGIN_FAIL_WINDOW_SEC = 15 * 60;
/** The failure count (inside the window) at which the cooldown starts. */
export const LOGIN_COOL_START = 4;
/** The longest single cooldown. */
export const LOGIN_COOL_MAX_SEC = 60;

// ── Fail-open warn throttling (log-signal 5e25a0e1, 2026-11-26) ──────────────
// The fail-open warns used to fire once per CONCURRENT REQUEST: during a Redis
// restart ("Error: LOADING Redis is loading the dataset in memory", 2026-11-24
// 13:10:11.137Z→11.144Z) 11 simultaneous sign-ins landed 11 warn rows in 7 ms —
// one per in-flight ttl(), all rejecting in the same event-loop tick. Now: ONE
// row per failure EPISODE — at most one per window while the failures continue
// (a long outage stays visible at 1/min, the fleet-event-rollup idiom), and a
// SUCCESSFUL read/write re-arms the latch so a fresh outage always announces
// itself. Fail-open behavior is unchanged (pinned in login-cooldown.test.ts).
let cooldownReadWarnAt = 0;
let cooldownWriteWarnAt = 0;
const COOLDOWN_WARN_WINDOW_MS = 60_000;

/** Test seam: reset the warn latches (jest.clearAllMocks() cannot touch module state). */
export function __resetLoginCooldownWarnForTest(): void {
  cooldownReadWarnAt = 0;
  cooldownWriteWarnAt = 0;
}

export function loginCooldownDisabled(): boolean {
  return process.env.LOGIN_COOLDOWN_DISABLED === '1';
}

export interface LoginCooldownKeys {
  failKey: string;
  coolKey: string;
}

/** The account's Redis keys: sha256(normalized email) prefix, never the address. */
export function loginCooldownKeys(normalizedEmail: string): LoginCooldownKeys {
  const id = createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 32);
  return { failKey: `login:fail:${id}`, coolKey: `login:cool:${id}` };
}

/** The cooldown (seconds) the n-th failure in the window arms; 0 below the start. */
export function cooldownSecondsFor(failures: number): number {
  if (!Number.isFinite(failures) || failures < LOGIN_COOL_START) return 0;
  return Math.min(2 ** (failures - LOGIN_COOL_START), LOGIN_COOL_MAX_SEC);
}

/**
 * Refuse (429) a sign-in attempt for an account inside its cooldown. Called
 * BEFORE the user lookup and the password comparison. Fails open on Redis errors.
 */
export async function assertLoginNotCoolingDown(keys: LoginCooldownKeys): Promise<void> {
  let remaining = 0;
  let failed = 0;
  try {
    remaining = Number(await redisClient.ttl(keys.coolKey)) || 0;
    if (typeof (redisClient as any).get === 'function') {
      failed = Number((await redisClient.get(keys.failKey)) ?? 0) || 0;
    }
    cooldownReadWarnAt = 0; // a successful read re-arms the warn (once per episode)
  } catch (err) {
    const now = Date.now();
    if (now - cooldownReadWarnAt >= COOLDOWN_WARN_WINDOW_MS) {
      cooldownReadWarnAt = now;
      logger.warn(`login cooldown: read failed (failing open): ${String(err).slice(0, 120)}`);
    }
    return;
  }
  if (remaining > 0) {
    throw new AppError(
      429,
      `Too many failed sign-in attempts. Try again in ${remaining} second${remaining === 1 ? '' : 's'}.`,
    );
  }
  if (failed >= 10) {
    throw new AppError(
      429,
      `Too many failed login attempts for this account. Try again in ${Math.round(LOGIN_FAIL_WINDOW_SEC / 60)} minutes.`,
    );
  }
}

/**
 * Count one failed sign-in for the account and arm the cooldown once the count
 * reaches LOGIN_COOL_START. INCR + EXPIRE NX (the window starts at the first
 * failure and is never extended); the cooldown is SET NX (never lengthened).
 * Never throws.
 */
export async function recordLoginFailure(keys: LoginCooldownKeys): Promise<void> {
  try {
    const res = await redisClient.multi().incr(keys.failKey).expire(keys.failKey, LOGIN_FAIL_WINDOW_SEC, 'NX').exec();
    // exec() returns the replies in order: [incr, expire].
    const count = Number(Array.isArray(res) ? res[0] : 0) || 0;
    const cool = cooldownSecondsFor(count);
    if (cool > 0) await redisClient.set(keys.coolKey, '1', { EX: cool, NX: true });
    cooldownWriteWarnAt = 0; // a successful write re-arms the warn (once per episode)
  } catch (err) {
    const now = Date.now();
    if (now - cooldownWriteWarnAt >= COOLDOWN_WARN_WINDOW_MS) {
      cooldownWriteWarnAt = now;
      logger.warn(`login cooldown: counter write failed (failing open): ${String(err).slice(0, 120)}`);
    }
  }
}

/** A successful sign-in clears the account's window and cooldown. Never throws. */
export async function clearLoginFailures(keys: LoginCooldownKeys): Promise<void> {
  try {
    await redisClient.del([keys.failKey, keys.coolKey]);
  } catch {
    /* fail open: the TTLs expire both keys anyway */
  }
}
