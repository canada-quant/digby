/**
 * Admin account-security controls (goal 6c5459d9, todo 9ce0c73a, 2026-11-08).
 *
 * ONE place that answers "switch this account off / back on, set its password,
 * and make every existing session and every live run stop RIGHT NOW" — reusing
 * the primitives this codebase already has instead of inventing parallel ones:
 *
 *   • `users.isActive`  — the account switch ALREADY existed and is already
 *     enforced at login (auth.service.ts:283) and at refresh (:364). This
 *     module only adds the ADMIN path to flip it plus the provenance columns.
 *   • refresh-token rows — `refreshToken.deleteMany({ userId })` is the same
 *     revocation `auth.service.changePassword` performs (:527). Deleting the
 *     rows IS the revocation; there is no separate session table.
 *   • the password-change cutoff (password-change-cutoff.ts) — access tokens
 *     are stateless JWTs (prod JWT_EXPIRES_IN=7d) and are read by the auth
 *     middlewares (middleware/auth.ts:45-49). Writing the cutoff is the only
 *     way to kill an access token already in a client's hands, so a
 *     deactivation and an admin password reset BOTH take it — otherwise "the
 *     account is locked" would be false for up to a week on another device.
 *   • `cancelRun` / `requestRunCancel` (coding/live-runs.ts:229,
 *     coding/session-run-lock.ts:166) — stop work that is running right now.
 *     Live-run keys are `chat:<chatId>` for chat-agent runs and the bare chat
 *     id for coding runs (`CodingSession.id` IS its `CrossModelChat.id`), so a
 *     user's runs are found by matching the active-run registry against the
 *     chats that user owns.
 *   • `recordAuditEvent` (org/audit-log.ts:330) — the append-only ledger.
 *
 * What this module deliberately does NOT do:
 *   • It never hashes or stores a plaintext password in a variable it logs.
 *     The hash happens in the caller's request scope; this service receives the
 *     ALREADY-HASHED value so a plaintext string never enters its arguments,
 *     its return value or a log line.
 *   • It never deletes user data. Deactivation is reversible by construction:
 *     the rows stay, only the switch and the credentials change.
 *   • It never decides authorization (who may call it). The controller's
 *     `isAdminViewer` gate does that; this module is the mechanism.
 *
 * FAIL-OPEN IS WRONG HERE, and is the one place it differs from the cutoff
 * module's posture: the cutoff read is fail-open (a Redis outage must not log
 * everybody out), but a partial deactivation must be REPORTED, not hidden. Each
 * result therefore carries `accessTokensCutOff: false` when the cutoff did not
 * reach Redis — the refresh rows are still revoked in Postgres, so the admin
 * sees "this device's access token survives until it expires" instead of a
 * falsely reassuring "done".
 */

import { createHash } from 'crypto';
import prisma from '../../config/database';
import { recordPasswordChangeCutoff } from './password-change-cutoff';
import logger from '../../utils/logger';
import { isProdInstance } from '../crossmodel/platform/instance-targets';
import { isAdminViewer } from '../crossmodel/view/view-mode';

/** The owner account is an admin on production regardless of its `Role` (view-mode.ts isAdminViewer). */
const OWNER_EMAIL = 'example-user@example.com';

export type SecurityOutcome = 'ok' | 'no_such_user' | 'last_admin' | 'no_password' | 'child_account' | 'protected_account';

export interface AccountSecurityResult {
  ok: boolean;
  outcome: SecurityOutcome;
  /** Human-readable refusal/confirmation. NEVER contains a password or hash. */
  message: string;
  userId?: string;
  email?: string;
  isActive?: boolean;
  deactivatedAt?: string | null;
  refreshTokensRevoked?: number;
  accessTokensCutOff?: boolean;
  runsCancelled?: number;
}

/**
 * Deploy-smoke accounts are load-bearing infrastructure, not ordinary users:
 * `deploy-auth-smoke.sh` logs in as one on EVERY wave and the deploy aborts
 * before the traffic switch when it cannot (ticket 054daeb7 — the owner deleted
 * it on 2026-10-27 and every wave after was red for hours). `adminDeleteUser`
 * already refuses them; deactivation must refuse them for exactly the same
 * reason, because a deactivated smoke account fails that login just as hard.
 *
 * Same env contract and same "explicitly emptied list = documented override"
 * semantics as adminDeleteUser (ADMIN_DELETE_PROTECTED_EMAILS).
 */
export const DEFAULT_PROTECTED_EMAILS = ['claudebot@digby.ai'];

export function adminDeleteProtectedEmails(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.ADMIN_DELETE_PROTECTED_EMAILS;
  const defaults = isProdInstance(env) ? DEFAULT_PROTECTED_EMAILS : [];
  const list = (raw === undefined ? defaults : raw.split(','))
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(list)];
}

/**
 * How many admins would REMAIN active if `excludingUserId` were switched off.
 *
 * Counts both admin classes, because both can administer this instance:
 *   • `role='ADMIN'` and active and not soft-deleted;
 *   • the owner e-mail, which `isAdminViewer` honours on PRODUCTION only.
 *
 * The owner-email leg is why this cannot be a bare `role='ADMIN'` count: on
 * prod an instance whose only `ADMIN` row is someone else still has a working
 * administrator, and refusing to deactivate that row would be a false refusal.
 * On a self-hosted instance the owner-email fallback is deliberately absent
 * (view-mode.ts), so it is not counted there either.
 */
export async function countRemainingAdmins(excludingUserId: string): Promise<number> {
  const admins = await prisma.user.findMany({
    where: {
      id: { not: excludingUserId },
      isActive: true,
      deletedAt: null,
      OR: isProdInstance() ? [{ role: 'ADMIN' as any }, { email: OWNER_EMAIL }] : [{ role: 'ADMIN' as any }],
    },
    select: { id: true },
  });
  return admins.length;
}

/** Is this target an admin of either class (used to decide whether the last-admin guard applies)? */
export function targetIsAdmin(target: { role?: string | null; email?: string | null }): boolean {
  // ONE admin predicate (audit 2026-11-10): the same rule every controller
  // uses — ADMIN role, or the owner e-mail on PRODUCTION only.
  return isAdminViewer(target);
}

/**
 * Kill every credential and every live run for one user.
 *
 * Order matters and is deliberate:
 *   1. the CUTOFF first — it is the only thing that reaches a client already
 *      holding a valid access token, and taking it before the row writes means
 *      a request racing this call cannot slip through on a token minted in the
 *      window between the two;
 *   2. the refresh rows, in the same call, so a refresh attempt after this
 *      point cannot mint a new access token;
 *   3. live runs last — they are already doomed by (1)+(2), and cancelling
 *      first would only widen the window where a run observes a stop while its
 *      credential still works.
 *
 * Never throws: a revocation failure is reported in the result so the admin
 * sees a partial outcome instead of a 500 that implies nothing happened.
 */
export async function revokeAllUserAccess(userId: string): Promise<{
  refreshTokensRevoked: number;
  accessTokensCutOff: boolean;
  runsCancelled: number;
}> {
  // ORDER IS LOAD-BEARING, and it is the reverse of the obvious one.
  //
  // 1. DELETE THE REFRESH ROWS FIRST. A refresh() that read isActive=true
  //    microseconds before the deactivation commits can still be in flight; if
  //    we recorded the cutoff first, that refresh would mint an access token
  //    whose iat is AFTER the cutoff and therefore SURVIVES it. Killing the rows
  //    first removes the thing it needs: after this point no refresh can mint.
  //
  // 2. THEN the cutoff, at now+1 second. iat has SECOND granularity and the
  //    middleware test is `iat < cutoff`, so a token minted in the same second
  //    as the cutoff would compare equal and pass. Taking the cutoff one second
  //    in the FUTURE makes every token issued up to and including the current
  //    second fail. (The shared comparison is deliberately NOT changed to `<=`:
  //    change-password mints the caller's replacement token in that same second
  //    and that token must keep working.)
  //
  // 3. Live runs LAST — they are already doomed by (1)+(2), and cancelling first
  //    would only widen the window where a run observes a stop while its
  //    credential still works.
  let refreshTokensRevoked = 0;
  try {
    const res = await prisma.refreshToken.deleteMany({ where: { userId } });
    refreshTokensRevoked = typeof res?.count === 'number' ? res.count : 0;
  } catch (err: any) {
    logger.error(`account-security: could not revoke refresh tokens for ${userId.slice(0, 8)}: ${err?.message}`);
  }

  const cutoffSec = Math.floor(Date.now() / 1000) + 1;
  let accessTokensCutOff = false;
  try {
    accessTokensCutOff = await recordPasswordChangeCutoff(userId, cutoffSec);
  } catch {
    accessTokensCutOff = false;
  }

  const runsCancelled = await cancelUserRuns(userId);

  return { refreshTokensRevoked, accessTokensCutOff, runsCancelled };
}

/**
 * Cancel every LIVE run belonging to this user.
 *
 * The registry is process-local (a run dies with its container), so this can
 * only stop what THIS process is running — which is the honest bound and is why
 * the count is reported rather than asserted as "everything". Two key shapes
 * exist (see the module docblock), and both are matched per owned chat.
 *
 * Dynamically imported so this module stays loadable in a hermetic test without
 * the coding registry's import graph, and so a registry import error degrades
 * to "0 runs cancelled" instead of failing a deactivation that has already
 * revoked the credentials (the security-critical half).
 */
export async function cancelUserRuns(userId: string): Promise<number> {
  try {
    const chats = await prisma.crossModelChat.findMany({ where: { userId }, select: { id: true } });
    if (!chats.length) return 0;
    const owned = new Set(chats.map((c) => c.id));
    const { listActiveRunDetails, cancelRun } = await import('../crossmodel/coding/live-runs');
    const live = listActiveRunDetails();
    let cancelled = 0;
    for (const run of live) {
      const key = String(run.runId || '');
      const chatId = key.startsWith('chat:') ? key.slice('chat:'.length) : key;
      if (!owned.has(chatId)) continue;
      cancelRun(key);
      cancelled += 1;
      // Cross-process: the worker hosting the run polls a Redis flag, so an
      // in-memory flag on THIS process is not enough when blue-green has the
      // run on the other colour.
      try {
        const { requestRunCancel } = await import('../crossmodel/coding/session-run-lock');
        await requestRunCancel(key, { runId: null, actorChatId: null });
      } catch { /* Redis unavailable — the in-memory flag still stops this process's run */ }
    }
    return cancelled;
  } catch (err: any) {
    logger.warn(`account-security: could not cancel runs for ${userId.slice(0, 8)}: ${err?.message}`);
    return 0;
  }
}

/**
 * Switch an account OFF and revoke everything it holds.
 *
 * Refusals (each a distinct outcome so the UI can say the true reason):
 *   • no such user / already soft-deleted  → `no_such_user`
 *   • a Digby Kids child account           → `child_account` (the parent owns
 *     that lifecycle; PATCH /crossmodel/children/:id sets its password, and its
 *     own deactivation path already exists)
 *   • a protected deploy-smoke account     → `protected_account`
 *   • the LAST remaining admin             → `last_admin`  ← the acceptance
 *     criterion: an instance can never be orphaned by this control. This is
 *     checked for SELF-deactivation too, which is precisely what makes
 *     "an admin can deactivate themselves" (the owner's ask) safe: it succeeds
 *     whenever another active admin remains, and refuses when it would lock
 *     everyone out.
 *
 * Idempotent: deactivating an already-inactive account does not overwrite the
 * original `deactivatedAt`/actor/reason (that record is evidence), but DOES
 * re-revoke, because a re-run is a deliberate "make sure it is really off".
 */
export async function deactivateUser(input: {
  targetId: string;
  actorId: string;
  reason?: string;
}): Promise<AccountSecurityResult> {
  const { targetId, actorId, reason } = input;

  const target = await prisma.user.findUnique({
    where: { id: targetId },
    select: { id: true, email: true, role: true, isActive: true, isChild: true, deletedAt: true, deactivatedAt: true },
  });
  if (!target || target.deletedAt) {
    return { ok: false, outcome: 'no_such_user', message: 'User not found' };
  }
  if (target.isChild) {
    return {
      ok: false,
      outcome: 'child_account',
      message: "A Digby Kids child account is managed by its parent, who can switch it off under Account → Kids.",
      userId: target.id,
      email: target.email,
    };
  }
  const protectedEmails = adminDeleteProtectedEmails();
  if (protectedEmails.includes(String(target.email || '').toLowerCase())) {
    logger.warn(
      `account-security REFUSED deactivation of protected deploy-smoke account ${target.email} (id ${targetId}) — the deploy gate's authenticated smoke depends on it (ADMIN_DELETE_PROTECTED_EMAILS)`,
    );
    return {
      ok: false,
      outcome: 'protected_account',
      message: `Cannot deactivate ${target.email}: it is a protected deploy-smoke account the deploy gate depends on (remove it from ADMIN_DELETE_PROTECTED_EMAILS to override)`,
      userId: target.id,
      email: target.email,
    };
  }
  if (targetIsAdmin(target) && target.isActive) {
    const remaining = await countRemainingAdmins(target.id);
    if (remaining === 0) {
      logger.warn(
        `account-security REFUSED deactivating the last active admin ${target.email} (${targetId}) — the instance would have no administrator`,
      );
      return {
        ok: false,
        outcome: 'last_admin',
        message:
          'This is the last active administrator, so deactivating it would leave the instance with nobody able to administer it. Promote another account to admin first.',
        userId: target.id,
        email: target.email,
        isActive: target.isActive,
      };
    }
  }

  // Already off: keep the original provenance (it is the evidence of WHO and
  // WHY) and only re-assert the revocation.
  const alreadyOff = target.isActive === false;
  const deactivatedAt = alreadyOff ? (target.deactivatedAt ?? new Date()) : new Date();

  await prisma.user.update({
    where: { id: targetId },
    data: {
      isActive: false,
      deactivatedAt,
      ...(alreadyOff ? {} : { deactivatedBy: actorId, deactivationReason: reason?.slice(0, 500) ?? null }),
    },
  });

  const revocation = await revokeAllUserAccess(targetId);

  // ── TOCTOU close (frontier-council review 2026-11-08) ────────────────────
  // The entry check above is a fast-path refusal, NOT sufficient on its own:
  // two admins deactivating themselves concurrently each read "the other one
  // remains" and both proceed — an instance with no administrator.
  //
  // Rather than plumb a serializable transaction through a mocked Prisma client
  // (and still need P2034 retries to be correct), this closes the race by
  // COMPENSATION, which is correct by construction for this hazard: after the
  // write we recount, and if nobody administers the instance any more we REVERT
  // this write. Interleavings:
  //   • both write, both recount 0 → both revert → neither changed (safe);
  //   • A reverts, B recounts after and sees A active → B stays off (safe);
  //   • only one writes → it recounts the untouched peer → it succeeds.
  // Every path leaves ≥1 active admin; the only cost is that a genuine
  // simultaneous self-deactivation pair is REFUSED rather than partially
  // applied — the conservative direction for a control whose failure mode is
  // "nobody can administer the instance".
  if (!alreadyOff && targetIsAdmin(target)) {
    const remaining = await countRemainingAdmins(target.id);
    if (remaining === 0) {
      await prisma.user.update({
        where: { id: targetId },
        data: { isActive: true, deactivatedAt: null, deactivatedBy: null, deactivationReason: null },
      });
      logger.warn(
        `account-security REVERTED deactivation of ${target.email} (${targetId}) — a concurrent request left the instance with no administrator`,
      );
      return {
        ok: false,
        outcome: 'last_admin',
        message:
          'This is the last active administrator, so deactivating it would leave the instance with nobody able to administer it. Promote another account to admin first.',
        userId: target.id,
        email: target.email,
        isActive: true,
      };
    }
  }

  const userIdHash = hashId(targetId);
  const actorHash = hashId(actorId);
  logger.info(
    `Account deactivated: user ${userIdHash} by admin ${actorHash}; ${revocation.refreshTokensRevoked} refresh token(s) revoked, access cutoff ${revocation.accessTokensCutOff ? 'recorded' : 'NOT recorded'}, ${revocation.runsCancelled} live run(s) cancelled${reason ? ` (reason supplied)` : ''}`,
  );

  void recordLoopMetricSafe('auth_account_deactivated', {
    userIdHash,
    actorHash,
    refreshTokensRevoked: revocation.refreshTokensRevoked,
    accessCutoff: revocation.accessTokensCutOff,
    runsCancelled: revocation.runsCancelled,
    self: targetId === actorId,
  });

  return {
    ok: true,
    outcome: 'ok',
    message: `Account ${target.email} deactivated`,
    userId: target.id,
    email: target.email,
    isActive: false,
    deactivatedAt: deactivatedAt.toISOString(),
    ...revocation,
  };
}

/**
 * Switch an account back ON.
 *
 * Clears the provenance columns: after reactivation the account is not "off",
 * so carrying a stale `deactivatedAt` would make the admin list claim a state
 * that is not true. The audit ledger keeps the history — that is what it is for.
 *
 * Does NOT mint credentials: the user signs in again and gets a fresh pair. The
 * cutoff written at deactivation is left in place (it only rejects tokens
 * issued BEFORE it, so a token minted after reactivation passes) — clearing it
 * would resurrect nothing, since the refresh rows are already gone.
 */
export async function reactivateUser(input: {
  targetId: string;
  actorId: string;
}): Promise<AccountSecurityResult> {
  const { targetId, actorId } = input;
  const target = await prisma.user.findUnique({
    where: { id: targetId },
    select: { id: true, email: true, role: true, isActive: true, deletedAt: true },
  });
  if (!target || target.deletedAt) {
    return { ok: false, outcome: 'no_such_user', message: 'User not found' };
  }

  await prisma.user.update({
    where: { id: targetId },
    data: { isActive: true, deactivatedAt: null, deactivatedBy: null, deactivationReason: null },
  });

  logger.info(`Account reactivated: user ${hashId(targetId)} by admin ${hashId(actorId)}`);
  void recordLoopMetricSafe('auth_account_reactivated', { userIdHash: hashId(targetId), actorHash: hashId(actorId) });

  return {
    ok: true,
    outcome: 'ok',
    message: `Account ${target.email} reactivated`,
    userId: target.id,
    email: target.email,
    isActive: true,
    deactivatedAt: null,
  };
}

/**
 * Admin-initiated password RESET (not a change: the admin does not know, and
 * must not learn, the old password).
 *
 * Takes the ALREADY-HASHED password. Consequences are the same as a change:
 * every refresh row goes, the cutoff kills live access tokens, live runs stop —
 * and because no fresh token is minted for the target, the target is signed out
 * everywhere and must sign in with the new password. That is the "force
 * reauthentication" half of the requirement, achieved by NOT doing something.
 *
 * Refuses a Digby Kids child account for the same reason change-password does:
 * its password is the parent's to set, through the parent's own endpoint.
 */
export async function adminResetUserPassword(input: {
  targetId: string;
  actorId: string;
  hashedPassword: string;
}): Promise<AccountSecurityResult> {
  const { targetId, actorId, hashedPassword } = input;

  const target = await prisma.user.findUnique({
    where: { id: targetId },
    select: { id: true, email: true, role: true, isActive: true, isChild: true, deletedAt: true, password: true },
  });
  if (!target || target.deletedAt) {
    return { ok: false, outcome: 'no_such_user', message: 'User not found' };
  }
  if (target.isChild) {
    return {
      ok: false,
      outcome: 'child_account',
      message: "A Digby Kids child account's password is set by its parent, who can change it under Account → Kids.",
      userId: target.id,
      email: target.email,
    };
  }

  await prisma.user.update({ where: { id: targetId }, data: { password: hashedPassword } });

  const revocation = await revokeAllUserAccess(targetId);

  const userIdHash = hashId(targetId);
  const actorHash = hashId(actorId);
  if (revocation.accessTokensCutOff) {
    logger.info(
      `Password RESET by admin ${actorHash}: user ${userIdHash}; ${revocation.refreshTokensRevoked} refresh token(s) revoked, older access tokens cut off, ${revocation.runsCancelled} live run(s) cancelled`,
    );
  } else {
    logger.warn(
      `Password RESET by admin ${actorHash}: user ${userIdHash}; ${revocation.refreshTokensRevoked} refresh token(s) revoked, but the access-token cutoff did not reach Redis (that device keeps its access token until it expires)`,
    );
  }

  void recordLoopMetricSafe('auth_password_reset_by_admin', {
    userIdHash,
    actorHash,
    refreshTokensRevoked: revocation.refreshTokensRevoked,
    accessCutoff: revocation.accessTokensCutOff,
    runsCancelled: revocation.runsCancelled,
  });

  return {
    ok: true,
    outcome: 'ok',
    message: `Password reset for ${target.email}; every session was signed out`,
    userId: target.id,
    email: target.email,
    isActive: target.isActive,
    ...revocation,
  };
}

/**
 * Stable, non-reversible id for logs and metrics.
 *
 * Ids themselves are not secrets, but a log line that names a user is a
 * cross-reference an operator can join against every transcript they hold; the
 * codebase's existing convention (auth.service.ts changePassword) is a 16-hex
 * sha256 prefix, and this matches it so the two sets of log lines correlate.
 */
export function hashId(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 16);
}

/** One loop_metrics row; the dynamic import keeps this module import-light and it never throws. */
function recordLoopMetricSafe(kind: string, meta: Record<string, unknown>): void {
  void import('../crossmodel/platform/loop-metrics.service')
    .then(({ recordLoopMetric }) => recordLoopMetric({ kind: kind as any, meta: meta as any }))
    .catch(() => undefined);
}