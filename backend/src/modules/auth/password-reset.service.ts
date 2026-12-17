/**
 * Forgot-password / password-reset recovery service.
 *
 * THREAT MODEL & INVARIANTS (mirrors org/email-verification.service.ts +
 * auth.service.ts changePassword + login-cooldown.ts):
 *  - Raw token NEVER touches the database, logs, or metrics: we store only
 *    `sha256(raw)` (32 random bytes → 64 hex chars). A database read cannot
 *    mint a working reset link.
 *  - Short-lived (1 hour) and single-use (`consumedAt`), claimed atomically
 *    inside the reset transaction (`updateMany ... where consumedAt: null`
 *    checking `count === 1`) so concurrent double-submits cannot replay a
 *    token. Requesting a new link supersedes every earlier unconsumed token
 *    for that user.
 *  - No account-enumeration oracle: `requestPasswordReset` returns the SAME
 *    generic success message whether the email exists, is inactive/deleted,
 *    is a Digby Kids child account, is on the denylist, or is cooling down.
 *    The only pre-lookup error is 503 when this instance has no outbound SMTP
 *    or public URL configured at all (identical for every address, zero leak).
 *  - Per-email Redis cooldown (60 s, SET NX, fails open on Redis error) stops
 *    repeated clicks or distributed spraying from email-bombing one mailbox
 *    or burning the instance SMTP budget.
 *  - Completing a reset hashes the new password identically to register /
 *    change-password, revokes EVERY refresh token of the user across all
 *    devices, records the Redis access-token cutoff (+1 s so every live JWT
 *    issued up to now is rejected immediately), and clears any active login
 *    cooldown so a user who locked themselves into a cooldown trying to guess
 *    their forgotten password can sign in right away.
 *  - Zero secrets in logs/metrics: only a 16-hex-char sha256 prefix of userId
 *    is ever logged or telemetered.
 */
import { createHash, randomBytes } from 'crypto';
import prisma from '../../config/database';
import redisClient from '../../config/redis';
import logger from '../../utils/logger';
import { hashPassword } from '../../utils/password';
import { AppError } from '../../middleware/app-error';
import { recordPasswordChangeCutoff } from './password-change-cutoff';
import { clearLoginFailures, loginCooldownKeys } from './login-cooldown';
import { isDenied } from './security-denylist.service';
import { isConfigured as isDigbyEmailConfigured, sendDigbyEmail } from '../crossmodel/email/digby-email.service';
import { instancePublicUrl } from '../crossmodel/platform/instance-setup';

/** How long a password reset link stays valid (1 hour). */
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

/** Per-email cooldown between reset emails (seconds). */
export const PASSWORD_RESET_COOLDOWN_SEC = 60;

/** Uniform response text — never reveals whether an email has an account. */
export const PASSWORD_RESET_GENERIC_MESSAGE =
  "If an account exists for that email address, we've sent a password reset link.";

const INVALID_OR_EXPIRED_MESSAGE =
  'This password reset link is invalid or has expired. Please request a new one.';

const ALREADY_USED_MESSAGE =
  'This password reset link has already been used. Please request a new one.';

const EXPIRED_MESSAGE =
  'This password reset link has expired. Please request a new one.';

const sha256 = (raw: string): string => createHash('sha256').update(raw).digest('hex');

/** Redis cooldown key: sha256(normalized email) prefix, never the raw address. */
export function passwordResetCooldownKey(normalizedEmail: string): string {
  const id = sha256(normalizedEmail).slice(0, 32);
  return `pwreset:cool:${id}`;
}

/** Where the emailed reset link points. Null when the instance has no public URL. */
export function passwordResetLinkFor(rawToken: string): string | null {
  const base = instancePublicUrl();
  if (!base) return null;
  return `${base}/reset-password?token=${encodeURIComponent(rawToken)}`;
}

/**
 * Acquire the per-email send cooldown slot. Returns `true` when we may send,
 * `false` when a reset email was already requested inside the cooldown window.
 * Fails open on Redis errors so a Redis blip never breaks password recovery.
 */
async function tryAcquireResetCooldown(normalizedEmail: string): Promise<boolean> {
  try {
    const key = passwordResetCooldownKey(normalizedEmail);
    const set = await redisClient.set(key, '1', { EX: PASSWORD_RESET_COOLDOWN_SEC, NX: true });
    return set === 'OK';
  } catch (err) {
    logger.warn(`password-reset: cooldown check failed (failing open): ${String(err).slice(0, 120)}`);
    return true;
  }
}

/**
 * Request a password reset email for `rawEmail`.
 *
 * Pre-lookup capability check: if outbound email or public URL is unconfigured
 * on this instance (e.g., a fresh self-host without SMTP), fail honestly with
 * 503 BEFORE any user lookup — never leaks whether an address exists.
 *
 * After that point, EVERY outcome returns the exact same generic message.
 */
const DEFAULT_MIN_RESET_RESPONSE_MS = 150;

async function padResetResponseTiming(startedAtMs: number, minResponseMs: number): Promise<void> {
  if (minResponseMs <= 0) return;
  const elapsed = Date.now() - startedAtMs;
  const jitter = randomBytes(1)[0] % 30;
  const remaining = minResponseMs + jitter - elapsed;
  if (remaining > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export async function requestPasswordReset(
  rawEmail: string,
  opts?: { minResponseMs?: number },
): Promise<{ message: string }> {
  const normalizedEmail = String(rawEmail ?? '').toLowerCase().trim();

  if (!isDigbyEmailConfigured() || !instancePublicUrl()) {
    throw new AppError(
      503,
      'Password reset emails are not configured on this instance. Please contact your administrator.',
    );
  }

  const startedAtMs = Date.now();
  const minResponseMs = opts?.minResponseMs !== undefined
    ? opts.minResponseMs
    : (process.env.JEST_WORKER_ID ? 0 : DEFAULT_MIN_RESET_RESPONSE_MS);

  try {
    // Per-email cooldown runs BEFORE the DB lookup so unknown and real addresses
    // behave identically and one address cannot be email-bombed.
    const canSend = await tryAcquireResetCooldown(normalizedEmail);
    if (!canSend) {
      return { message: PASSWORD_RESET_GENERIC_MESSAGE };
    }

    // Respect email denylist silently (never leak ban or existence status).
    const denied = await isDenied({ email: normalizedEmail }).catch(() => ({ denied: false }));
    if (denied.denied) {
      return { message: PASSWORD_RESET_GENERIC_MESSAGE };
    }

    // Case-insensitive fallback for legacy mixed-case accounts (mirrors authService.login).
    let user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, email: true, isActive: true, deletedAt: true, isChild: true },
    });
    if (!user) {
      user = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
        select: { id: true, email: true, isActive: true, deletedAt: true, isChild: true },
      });
    }

    // Non-existent, deactivated, soft-deleted, or Digby Kids child accounts:
    // return the exact same message without sending mail (no enumeration oracle;
    // child passwords are managed by the parent under Account → Kids).
    if (!user || !user.isActive || user.deletedAt || user.isChild) {
      return { message: PASSWORD_RESET_GENERIC_MESSAGE };
    }

    const raw = randomBytes(32).toString('hex');
    const tokenHash = sha256(raw);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MS);

    // Supersede earlier live tokens so only the newest link works.
    await prisma.passwordResetToken.updateMany({
      where: { userId: user.id, consumedAt: null },
      data: { consumedAt: now },
    }).catch((err: any) => {
      logger.warn(`password-reset: supersede failed: ${err?.message ?? err}`);
    });

    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt },
    });

    const link = passwordResetLinkFor(raw);
    if (!link) {
      return { message: PASSWORD_RESET_GENERIC_MESSAGE };
    }

    // Dispatch SMTP off the HTTP response path so mail-server latency cannot
    // act as an account-existence timing oracle.
    const userIdHash = sha256(user.id).slice(0, 16);
    void Promise.resolve()
      .then(() =>
        sendDigbyEmail({
          to: user.email,
          subject: 'Reset your Digby password',
          text: [
            'We received a request to reset your Digby password.',
            '',
            'Open the link below to choose a new password:',
            link,
            '',
            'This link expires in 1 hour and can only be used once.',
            "If you didn't request a password reset, you can safely ignore this email — your password will stay unchanged.",
          ].join('\n'),
        }, { sessionId: user.id }),
      )
      .then((mailResult) => {
        if (!mailResult.ok) {
          logger.warn(`password-reset: email send failed for user ${userIdHash}: ${mailResult.error}`);
        } else {
          logger.info(`password-reset: email sent for user ${userIdHash}`, { source: 'auth' });
        }
      })
      .catch((err: any) => {
        logger.warn(`password-reset: email dispatch threw for user ${userIdHash}: ${err?.message ?? err}`);
      });

    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  } finally {
    await padResetResponseTiming(startedAtMs, minResponseMs);
  }
}

export interface ResetPasswordResult {
  /** Refresh-token rows deleted across all devices. */
  refreshTokensRevoked: number;
  /** True when the Redis access-token cutoff succeeded. */
  accessTokensCutOff: boolean;
}

/**
 * Consume a reset token and set a new password.
 *
 * Atomically claims the token (`consumedAt: null` → `now`), supersedes any
 * other live tokens for the account, updates the password hash, and revokes
 * every refresh token. Then records the Redis access-token cutoff (+1 s) and
 * clears any login cooldown so the user can immediately sign in.
 */
export async function resetPasswordWithToken(
  rawToken: string,
  newPassword: string,
): Promise<ResetPasswordResult> {
  const token = String(rawToken ?? '').trim();
  if (!token) throw new AppError(400, 'Reset token is required');

  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: sha256(token) },
    select: { id: true, userId: true, expiresAt: true, consumedAt: true },
  });
  if (!row) throw new AppError(400, INVALID_OR_EXPIRED_MESSAGE);
  if (row.consumedAt) throw new AppError(400, ALREADY_USED_MESSAGE);
  if (row.expiresAt.getTime() < Date.now()) throw new AppError(400, EXPIRED_MESSAGE);

  const user = await prisma.user.findUnique({
    where: { id: row.userId },
    select: { id: true, email: true, isActive: true, deletedAt: true, isChild: true },
  });
  if (!user || !user.isActive || user.deletedAt) {
    throw new AppError(400, INVALID_OR_EXPIRED_MESSAGE);
  }
  if (user.isChild) {
    throw new AppError(403, "A child account's password is set by the parent, who can change it under Account → Kids.");
  }

  const hashedPassword = await hashPassword(newPassword);
  const now = new Date();

  const { refreshTokensRevoked } = await prisma.$transaction(async (tx) => {
    // Atomic single-use claim: prevents a concurrent replay from succeeding twice.
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: row.id, consumedAt: null },
      data: { consumedAt: now },
    });
    if (claimed.count !== 1) {
      throw new AppError(400, ALREADY_USED_MESSAGE);
    }

    // Retire any other live reset tokens for this account.
    await tx.passwordResetToken.updateMany({
      where: { userId: user.id, consumedAt: null },
      data: { consumedAt: now },
    });

    await tx.user.update({
      where: { id: user.id },
      data: { password: hashedPassword },
    });

    const revoked = await tx.refreshToken.deleteMany({
      where: { userId: user.id },
    });

    return { refreshTokensRevoked: typeof revoked?.count === 'number' ? revoked.count : 0 };
  });

  // +1 s cutoff: no fresh session is minted here, so every access JWT minted
  // up to and including this second is cut off immediately across all devices.
  const cutoffSec = Math.floor(Date.now() / 1000) + 1;
  const accessTokensCutOff = await recordPasswordChangeCutoff(user.id, cutoffSec);

  // Clear any active per-account login cooldown so the user can sign in right away.
  await clearLoginFailures(loginCooldownKeys(user.email.toLowerCase().trim()));

  const userIdHash = sha256(user.id).slice(0, 16);
  if (accessTokensCutOff) {
    logger.info(`Password reset: user ${userIdHash}; ${refreshTokensRevoked} refresh token(s) revoked, older access tokens cut off`);
  } else {
    logger.warn(`Password reset: user ${userIdHash}; ${refreshTokensRevoked} refresh token(s) revoked, but the access-token cutoff did not reach Redis (other devices keep their access token until it expires)`);
  }

  // Telemetry: reuses AUTH_PASSWORD_CHANGED with via='password_reset' and hashed user id only.
  void import('../crossmodel/platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) => recordLoopMetric({
      kind: LOOP_METRIC_KINDS.AUTH_PASSWORD_CHANGED,
      meta: { userIdHash, refreshTokensRevoked, accessCutoff: accessTokensCutOff, via: 'password_reset' },
    }))
    .catch(() => undefined);

  return { refreshTokensRevoked, accessTokensCutOff };
}
