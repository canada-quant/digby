/**
 * CrossModelController — admin user management (list, delete, role, status, password reset) and the security
 * denylist, with their audit-ledger helpers. Split out of crossmodel.controller.ts (SEC-10, 2026-11-20; a pure
 * move); mixed onto CrossModelController there.
 */

import { Request, Response } from 'express';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { isAdminViewer } from './view/view-mode';
import logger from '../../utils/logger';
import prisma from '../../config/database';
// The register password floor — the admin password reset enforces the same rule
// (goal 6c5459d9). Imported from the validation leaf so the two can never drift.
import { PASSWORD_MIN_LENGTH } from '../auth/auth.validation';
import { isProdInstance } from '../digby/platform/instance-targets';

// Ticket 054daeb7 (2026-10-27): accounts the DEPLOY GATE depends on —
// deploy-auth-smoke.sh logs in as the canonical user on every wave
// (SMOKE_CANON_EMAIL); deleting it makes every subsequent deploy fail the
// authenticated smoke with a bare 401 the CI log does not even surface.
// Default protects the documented canonical account (AGENTS.md); override with
// a comma-separated ADMIN_DELETE_PROTECTED_EMAILS (empty string = unprotected).
const ADMIN_DELETE_PROTECTED_EMAILS_DEFAULT = 'claudebot@digby.ai';
const adminDeleteProtectedEmails = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const raw = env.ADMIN_DELETE_PROTECTED_EMAILS !== undefined
    ? env.ADMIN_DELETE_PROTECTED_EMAILS
    : (isProdInstance(env) ? ADMIN_DELETE_PROTECTED_EMAILS_DEFAULT : '');
  return String(raw)
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
};

/**
 * Append one admin security-control event to the acting admin's tenant ledger
 * (goal 6c5459d9).
 *
 * MODULE-LEVEL ON PURPOSE, exactly like the ffbf1315 busy-queue helpers above:
 * the 9ea25082 invariant forbids `this.` in a route-wired handler, because
 * Express invokes those as BARE callbacks where `this` is undefined — a class
 * method touched from a handler throws at runtime while every unit test that
 * calls it on the instance still passes. Keeping it here makes that impossible
 * by construction.
 *
 * Never throws and never blocks the response: the status/password change has
 * already committed, and failing the request because an audit insert hiccuped
 * would trade a missing record for a broken product (recordAuditEvent's own
 * documented posture).
 */
export async function recordSecurityAuditEvent(input: {
  actorId: string;
  action: 'account.deactivated' | 'account.reactivated' | 'account.password_reset';
  targetUserId: string;
  detail: Record<string, unknown>;
  req: Request;
}): Promise<void> {
  try {
    // Attribution: the ACTING ADMIN's default org is the tenant they were
    // demonstrably acting for — never an id from the request body, which would
    // let a caller name an arbitrary tenant (the instances-service rule).
    const membership = await prisma.membership.findFirst({
      where: { userId: input.actorId, isDefault: true },
      select: { organizationId: true },
    });
    if (!membership?.organizationId) {
      logger.info(`admin security control ${input.action}: actor has no default org — no tenant ledger to write`);
      return;
    }
    const { recordAuditEvent } = await import('./org/audit-log');
    await recordAuditEvent({
      organizationId: membership.organizationId,
      action: input.action,
      category: 'auth' as any,
      actor: { userId: input.actorId, type: 'user' },
      target: { type: 'user', id: input.targetUserId },
      detail: input.detail,
      ipAddress: (input.req as any).ip ?? null,
      userAgent: input.req.headers?.['user-agent'] ?? null,
    });
  } catch (err: any) {
    logger.error(`admin security control ${input.action}: could not write the tenant ledger row: ${err?.message}`);
  }
}

/**
 * Where a denylist subject is named in the TENANT LEDGER (goal 6c5459d9).
 *
 * `ip`, `cidr` and `email` are recorded verbatim: they are the attribution facts
 * an incident review joins on, and an operator who banned an address expects the
 * ledger to name it.
 *
 * A `guest` value is NOT. The guest session id is what the open /stream router
 * accepts as the identity of an anonymous chat session, so it is a live handle
 * rather than a label — and the ledger is the one place this data LEAVES the
 * instance (a tenant with a SIEM sink receives every event). The full value stays
 * in `security_denylists`, which never leaves; the ledger carries a correlation
 * prefix that is enough to tie the row to the ban and too short to replay.
 */
function ledgerSubject(type: string, value: string): string {
  if (type === 'guest') return `guest:${String(value).slice(0, 8)}…`;
  return String(value);
}

/**
 * Append a denylist lifecycle action to the acting admin's tenant ledger.
 *
 * MODULE-LEVEL for the same 9ea25082 reason as `recordSecurityAuditEvent` above:
 * route-wired handlers run as BARE callbacks, so no handler may reach a helper
 * through `this`.
 *
 * Never throws and never fails the request. The ban has already committed by the
 * time this runs, and `recordAuditEvent`'s own documented posture is that a
 * missing ledger row must not become a broken product. The failure is logged so
 * the gap is visible rather than silent.
 */
async function recordDenylistAuditEvent(input: {
  actorId: string;
  action: 'security.denylist.banned' | 'security.denylist.unbanned';
  subjectType: string;
  subjectValue: string;
  banId: string;
  detail: Record<string, unknown>;
  req: Request;
}): Promise<void> {
  try {
    // Attribution rule (same as the instances service and the account controls):
    // the ACTING ADMIN's default org is the tenant they were demonstrably acting
    // for — never an org id from the request body, which would let a caller name
    // an arbitrary tenant.
    const membership = await prisma.membership.findFirst({
      where: { userId: input.actorId, isDefault: true },
      select: { organizationId: true },
    });
    if (!membership?.organizationId) {
      logger.info(`security denylist ${input.action}: actor has no default org — no tenant ledger to write`);
      return;
    }
    const { recordAuditEvent } = await import('./org/audit-log');
    await recordAuditEvent({
      organizationId: membership.organizationId,
      action: input.action,
      category: 'authz',
      actor: { userId: input.actorId, type: 'user' },
      target: {
        // An account ban names a real user row, so it is joinable to the other
        // account events. The rest are subjects with no user row at all.
        type: input.subjectType === 'account' ? 'user' : `security_${input.subjectType}`,
        id: ledgerSubject(input.subjectType, input.subjectValue),
      },
      detail: input.detail,
      ipAddress: (input.req as any).ip ?? null,
      userAgent: input.req.headers?.['user-agent'] ?? null,
    });
  } catch (err: any) {
    logger.error(`security denylist ${input.action}: could not write the tenant ledger row: ${err?.message}`);
  }
}

export class CrossModelAdminUsersHandlers {
  /**
   * GET /api/crossmodel/admin/users
   * Returns all users with role, status, chat count, message count, last active.
   * Admin only (example-user@example.com or ADMIN role).
   */
  async getAdminUsers(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const users = await prisma.user.findMany({
        select: {
          id: true, email: true, name: true, role: true,
          isActive: true, isChild: true, createdAt: true, updatedAt: true,
          _count: { select: { crossModelChats: true, featureRequests: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      // lastActive — HUMAN-shaped activity, not machine traffic (ticket feae4828).
      // The old shape was MAX(crossmodel_chats.updatedAt) over ALL chats, which
      // scheduled/hook/agent runs bump constantly (supervisor lanes idle-
      // heartbeats alone): prod probe 2026-10-26 showed 15/21 users "active
      // <24h" when the human truth was 4/21, worst overstatement ~30 days, all
      // driven by supervisor-chat updatedAt. Align with the Traffic tab's
      // trafficUsers last_active (visitor-analytics.service.ts): the user's
      // last HUMAN message (role='user' + metadata.origin absent or 'user'),
      // else the latest human-shaped chat row (non-supervisor, non-project-
      // supervisor, not a spawned sub-session), floored by createdAt so a
      // never-active user shows their join date (lastActive is therefore never
      // null now — the frontend's `—` branch is dead but harmless).
      // Known residual (same as the Traffic tab, by alignment): parentless
      // machine-spawned lanes (ticket/batch/family coding sessions carry no
      // parentChatId) and late machine writes on a human chat can still bump
      // the chat leg — bounded overstatement, machine WAKES on supervisor
      // lanes (the reported symptom) no longer count at all.
      const msgCounts = await prisma.$queryRaw<Array<{
        userId: string; messageCount: bigint;
      }>>`
        SELECT c."userId", COUNT(m.id) as "messageCount"
        FROM crossmodel_chats c
        JOIN crossmodel_messages m ON m."chatId" = c.id
        WHERE m.role = 'assistant'
        GROUP BY c."userId"
      `;
      // Human-chat rows only: supervisor / project-supervisor / spawned
      // sub-session lanes are machine traffic and never count as user activity.
      const humanChats = await prisma.$queryRaw<Array<{ userId: string; lastActiveAt: Date | null }>>`
        SELECT c."userId", MAX(c."updatedAt") as "lastActiveAt"
        FROM crossmodel_chats c
        WHERE c."isSupervisor" = false AND c."isProjectSupervisor" = false AND c."parentChatId" IS NULL
        GROUP BY c."userId"
      `;
      const msgMap = new Map(msgCounts.map(m => [m.userId, Number(m.messageCount)]));
      const humanChatMap = new Map(humanChats.map(h => [h.userId, h.lastActiveAt]));
      // The human message leg: the user's own last message, machine-origin
      // rows ('agent'/'schedule'/'hook'/'webhook'/'machine') excluded.
      const humanMsgRows = await prisma.$queryRaw<Array<{ userId: string; lastActiveAt: Date | null }>>`
        SELECT c."userId", MAX(m."createdAt") as "lastActiveAt"
        FROM crossmodel_chats c
        JOIN crossmodel_messages m ON m."chatId" = c.id
        WHERE m.role = 'user' AND COALESCE(m."metadata"->>'origin', 'user') = 'user'
        GROUP BY c."userId"
      `;
      const humanMsgMap = new Map(humanMsgRows.map(h => [h.userId, h.lastActiveAt]));
      const data = users.map(u => {
        const legs = [
          humanMsgMap.get(u.id) || null,   // last human-authored message
          humanChatMap.get(u.id) || null,  // last human-shaped chat touch (rename/archive)
          u.createdAt,                     // floor: never before the account existed
        ].filter((d): d is Date => !!d);
        const lastActive = legs.length ? new Date(Math.max(...legs.map(d => d.getTime()))) : null;
        return {
          id: u.id, email: u.email, name: u.name, role: u.role,
          isActive: u.isActive, createdAt: u.createdAt.toISOString(),
          lastActive: lastActive ? lastActive.toISOString() : null,
          chatCount: u._count.crossModelChats,
          messageCount: msgMap.get(u.id) || 0,
          ticketCount: u._count.featureRequests,
        };
      });
      return res.json({ success: true, data });
    } catch (error: any) {
      logger.error('getAdminUsers error:', error.message);
      return res.status(500).json({ error: 'Failed to get users' });
    }
  }

  /**
   * DELETE /api/crossmodel/admin/users/:id
   * Hard-delete a user and all their related data (cascade).
   * Admin only (example-user@example.com or ADMIN role).
   * Cannot delete yourself.
   */
  async adminDeleteUser(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const targetId = req.params.id;
    if (!targetId) {
      return res.status(400).json({ error: 'User ID is required' });
    }
    // Prevent self-deletion
    if (targetId === user?.id) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }
    try {
      const target = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true, email: true } });
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }
      // Ticket 054daeb7 (2026-10-27): the canonical deploy-smoke account is
      // load-bearing infrastructure, not just a test row — deploy-auth-smoke.sh
      // logs in as it on EVERY wave and the deploy aborts before the traffic
      // switch when it cannot (owner deleted it 2026-10-27 04:13:43Z; every
      // wave after was red for hours with a 401 the CI log did not even show).
      // Refuse here unless the operator explicitly empties the protected list.
      const protectedEmails = adminDeleteProtectedEmails();
      if (protectedEmails.includes(String(target.email || '').toLowerCase())) {
        logger.warn(
          `adminDeleteUser REFUSED protected deploy-smoke account ${target.email} (id ${targetId}) — the deploy gate's authenticated smoke depends on it (ADMIN_DELETE_PROTECTED_EMAILS)`,
        );
        return res.status(400).json({
          error: `Cannot delete ${target.email}: it is a protected deploy-smoke account the deploy gate depends on (remove it from ADMIN_DELETE_PROTECTED_EMAILS to override)`,
        });
      }
      // Review 2026-10-23: the FK cascade alone left the FK-less rows behind
      // (memory facts, the user's store namespace, thread summaries, the
      // supervisor ledger's cold archive of owner directives and its memory
      // mirror) — the same cleanup the self-service delete runs.
      const { purgeUserAccount } = await import('../auth/auth.service');
      await purgeUserAccount(targetId);
      logger.info(`Admin ${user.email} deleted user ${target.email} (${targetId})`);
      return res.json({ success: true, message: `User ${target.email} deleted` });
    } catch (error: any) {
      logger.error('adminDeleteUser error:', error.message);
      return res.status(500).json({ error: 'Failed to delete user' });
    }
  }

  /**
   * PATCH /api/crossmodel/admin/users/:id/role  { role: 'ADMIN' | 'USER' }
   * Owner 2026-10-16: "the ability to edit users as an admin to upgrade them to an admin". Admin only; an admin
   * never changes their own role (no self-lockout), the owner account is never demoted, a Digby Kids account is
   * never an admin. The new role reaches the user's session at its next token refresh (≤ 15 min) or sign-in.
   */
  async adminSetUserRole(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const targetId = String(req.params.id || '');
    const role = String((req.body as any)?.role || '').toUpperCase();
    if (!targetId) return res.status(400).json({ error: 'User ID is required' });
    if (role !== 'ADMIN' && role !== 'USER') return res.status(400).json({ error: "role must be 'ADMIN' or 'USER'" });
    if (targetId === user?.id) return res.status(400).json({ error: 'You cannot change your own role' });
    try {
      const target = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true, email: true, role: true, isChild: true } });
      if (!target) return res.status(404).json({ error: 'User not found' });
      if (role === 'USER' && target.email.toLowerCase() === 'example-user@example.com') {
        return res.status(400).json({ error: 'The owner account is always an admin' });
      }
      if (role === 'ADMIN' && target.isChild) return res.status(400).json({ error: 'A Digby Kids account cannot be an admin' });
      if (target.role === role) return res.json({ success: true, data: { id: target.id, email: target.email, role } });
      // Goal 6c5459d9: DEMOTION is the second half of the last-admin guard. The
      // deactivation path refuses to switch the last admin off; without this, an
      // admin could reach the identical end state — an instance with no
      // administrator — by demoting themselves to USER instead.
      if (role === 'USER') {
        const security = await import('../auth/account-security.service');
        if (security.targetIsAdmin(target) && (await security.countRemainingAdmins(target.id)) === 0) {
          return res.status(409).json({
            error: 'This is the last active administrator, so demoting it would leave the instance with nobody able to administer it. Promote another account to admin first.',
            outcome: 'last_admin',
          });
        }
      }
      const updated = await prisma.user.update({ where: { id: targetId }, data: { role: role as any }, select: { id: true, email: true, role: true } });
      logger.info(`Admin ${user.email} changed the role of ${target.email} (${targetId}) ${target.role} → ${role}`);
      return res.json({ success: true, data: updated });
    } catch (error: any) {
      logger.error('adminSetUserRole error:', error.message);
      return res.status(500).json({ error: 'Failed to change role' });
    }
  }

  /**
   * PATCH /api/crossmodel/admin/users/:id/status  { isActive: boolean, reason?: string }
   *
   * Switch an account OFF or back ON (goal 6c5459d9, todo 9ce0c73a — the owner's
   * "let me deactivate users, including myself"). Admin only.
   *
   * Deactivation is the security control, so it carries the full weight:
   *  - `isActive:false` is enforced at login (auth.service.ts:283) and refresh (:364) already;
   *  - every refresh-token row is deleted, so no device can mint a new access token;
   *  - the access-token cutoff is recorded, which is the ONLY thing that stops a
   *    stateless JWT already in a client's hands (middleware/auth.ts:45-49);
   *  - the user's live runs are cancelled.
   *
   * Refuses: the last remaining active admin (an instance must never end up with
   * no administrator), a Digby Kids child account (its parent owns that
   * lifecycle), and a protected deploy-smoke account (the deploy gate logs in as
   * it on every wave — ticket 054daeb7).
   *
   * SELF-deactivation is deliberately ALLOWED — that is the owner's explicit ask —
   * and it is safe precisely because the last-admin guard is evaluated for the
   * target regardless of who the actor is: it succeeds only when someone else can
   * still administer the instance.
   *
   * Data is preserved: nothing is deleted, so reactivation restores the account.
   */
  async adminSetUserStatus(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const targetId = String(req.params.id || '');
    if (!targetId) return res.status(400).json({ error: 'User ID is required' });

    const body = (req.body || {}) as { isActive?: unknown; reason?: unknown };
    if (typeof body.isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive must be true or false' });
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : undefined;
    const activating = body.isActive === true;

    try {
      const security = await import('../auth/account-security.service');
      const result = activating
        ? await security.reactivateUser({ targetId, actorId: String(user.id) })
        : await security.deactivateUser({ targetId, actorId: String(user.id), reason });

      if (!result.ok) {
        const status =
          result.outcome === 'no_such_user' ? 404
            : result.outcome === 'last_admin' ? 409
              : 400;
        return res.status(status).json({ error: result.message, outcome: result.outcome });
      }

      // Best-effort tenant ledger row. Attribution follows the same rule the
      // instances service uses: the ADMIN's default org is the tenant they were
      // demonstrably acting for (never an org id from the request body, which
      // would let a caller name an arbitrary tenant).
      void recordSecurityAuditEvent({
        actorId: String(user.id),
        action: activating ? 'account.reactivated' : 'account.deactivated',
        targetUserId: targetId,
        detail: {
          isActive: result.isActive,
          refreshTokensRevoked: result.refreshTokensRevoked ?? 0,
          accessTokensCutOff: result.accessTokensCutOff ?? false,
          runsCancelled: result.runsCancelled ?? 0,
          selfAction: targetId === user.id,
          reason: reason ?? null,
        },
        req,
      });

      return res.json({ success: true, data: result });
    } catch (error: any) {
      logger.error('adminSetUserStatus error:', error.message);
      return res.status(500).json({ error: 'Failed to update user status' });
    }
  }

  /**
   * POST /api/crossmodel/admin/users/:id/password  { password: string }
   *
   * Admin password RESET (the owner's "change passwords when I want to"). Admin
   * only. The admin never sees or supplies the current password, which is what
   * separates a reset from a change.
   *
   * The plaintext password lives only in THIS request scope: it is hashed
   * immediately (the same bcrypt helper register/change-password use) and the
   * service receives the HASH, so no plaintext ever reaches the service, a log
   * line, or the response. The response carries only counts.
   *
   * Every session is signed out — all refresh rows deleted + the access-token
   * cutoff recorded + live runs cancelled — and no fresh token is minted for the
   * target, so the target must sign in again with the new password (the
   * "force reauthentication" half of the requirement, achieved by omission).
   */
  async adminResetUserPassword(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const targetId = String(req.params.id || '');
    if (!targetId) return res.status(400).json({ error: 'User ID is required' });

    const raw = (req.body || {}) as { password?: unknown };
    const password = typeof raw.password === 'string' ? raw.password.trim() : '';
    if (password.length < PASSWORD_MIN_LENGTH) {
      return res.status(400).json({ error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters` });
    }

    try {
      const { hashPassword } = await import('../../utils/password');
      const hashed = await hashPassword(password);
      const security = await import('../auth/account-security.service');
      const result = await security.adminResetUserPassword({
        targetId,
        actorId: String(user.id),
        hashedPassword: hashed,
      });

      if (!result.ok) {
        return res.status(result.outcome === 'no_such_user' ? 404 : 400).json({
          error: result.message,
          outcome: result.outcome,
        });
      }

      void recordSecurityAuditEvent({
        actorId: String(user.id),
        action: 'account.password_reset',
        targetUserId: targetId,
        detail: {
          refreshTokensRevoked: result.refreshTokensRevoked ?? 0,
          accessTokensCutOff: result.accessTokensCutOff ?? false,
          runsCancelled: result.runsCancelled ?? 0,
          selfAction: targetId === user.id,
        },
        req,
      });

      // Deliberately NO password and NO token in the response.
      return res.json({ success: true, data: result });
    } catch (error: any) {
      logger.error('adminResetUserPassword error:', error.message);
      return res.status(500).json({ error: 'Failed to reset password' });
    }
  }

  /**
   * GET /api/crossmodel/admin/security/denylist
   *
   * List the instance's bans (goal 6c5459d9, todo 055b00d4). Admin only.
   *
   * `?includeRevoked=true` includes lifted bans, because the useful question
   * after an incident is usually "was this address banned before, and who let it
   * back in" — a list that can only show LIVE bans silently answers "no".
   *
   * The response is the OPERATOR view, so it carries the full subject value and
   * the actor ids: an admin who cannot see which address is banned cannot decide
   * whether to lift it. Nothing here is a credential.
   */
  async adminListSecurityDenylist(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const denylist = await import('../auth/security-denylist.service');
      const includeRevoked = String(req.query.includeRevoked ?? '') === 'true';
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ''), 10) || 100, 1), 500);
      const entries = await denylist.listBans({ includeRevoked, limit });
      return res.json({ success: true, data: { entries, includeRevoked, limit } });
    } catch (error: any) {
      logger.error('adminListSecurityDenylist error:', error.message);
      return res.status(500).json({ error: 'Failed to list the denylist' });
    }
  }

  /**
   * POST /api/crossmodel/admin/security/denylist  { subjectType, subjectValue, reason, permanent, expiresAt?, source? }
   *
   * Record a durable ban. Admin only.
   *
   * The SERVICE owns every validation that matters — normalization, the expiry
   * contract, the one-active-ban-per-subject invariant — and returns a typed
   * outcome. This handler deliberately does not re-implement those checks: two
   * copies of "a temporary ban needs a date" is exactly how they drift apart.
   * What it does own is the HTTP mapping, so an operator sees WHICH rule refused
   * (`outcome`) instead of a bare 400.
   *
   * `permanent` must be stated explicitly. A temporary ban with no `expiresAt`
   * is REFUSED by the service rather than defaulted to forever — the shape that
   * reads as "short" and behaves as "forever" is how a temporary ban on a shared
   * NAT address becomes a permanent outage for an office.
   */
  async adminCreateSecurityBan(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      const denylist = await import('../auth/security-denylist.service');

      // `expiresAt` arrives as an ISO string over the wire; the service wants a
      // Date. An unparseable value becomes an invalid Date so the service's own
      // expiry contract reports it as such, rather than this handler inventing a
      // second, differently-worded refusal.
      const rawExpires = body.expiresAt;
      let expiresAt: Date | null = null;
      if (rawExpires !== undefined && rawExpires !== null && rawExpires !== '') {
        expiresAt = new Date(String(rawExpires));
      }

      const result = await denylist.createBan({
        subjectType: String(body.subjectType ?? '') as any,
        subjectValue: String(body.subjectValue ?? ''),
        reason: typeof body.reason === 'string' ? body.reason : '',
        source: body.source === 'confirmed_attack' ? 'confirmed_attack' : 'admin',
        permanent: body.permanent === true,
        expiresAt,
        createdBy: String(user.id),
      });

      if (!result.ok) {
        const status =
          result.outcome === 'already_banned' ? 409
            : result.outcome === 'invalid_subject' || result.outcome === 'invalid_expiry' || result.outcome === 'invalid_permanent_source' ? 400
              : 400;
        return res.status(status).json({ error: result.message, outcome: result.outcome });
      }

      // The ban is committed; the ledger row is best-effort (see the helper).
      void recordDenylistAuditEvent({
        actorId: String(user.id),
        action: 'security.denylist.banned',
        subjectType: result.entry!.subjectType,
        subjectValue: result.entry!.subjectValue,
        banId: result.entry!.id,
        detail: {
          banId: result.entry!.id,
          subjectType: result.entry!.subjectType,
          source: result.entry!.source,
          permanent: result.entry!.permanent,
          expiresAt: result.entry!.expiresAt ? result.entry!.expiresAt.toISOString() : null,
          reason: result.entry!.reason,
        },
        req,
      });

      return res.status(201).json({ success: true, data: result.entry });
    } catch (error: any) {
      logger.error('adminCreateSecurityBan error:', error.message);
      return res.status(500).json({ error: 'Failed to record the ban' });
    }
  }

  /**
   * DELETE /api/crossmodel/admin/security/denylist/:id  { reason? }
   *
   * Lift a ban. Admin only — and it is a LIFT, never a delete.
   *
   * The row SURVIVES with `revokedAt`/`revokedBy`/`revokeReason` set, because
   * "this ban existed and was lifted, by whom and why" is the history an incident
   * review needs. A hard DELETE would also let an attacker's own unblock erase
   * itself from the record — which is precisely the row an investigation looks
   * for. The `DELETE` verb is the REST shape callers expect; the storage is a
   * soft revoke.
   *
   * A second lift is `already_revoked` (409), NOT a silent 200: re-stamping the
   * timestamp would move the evidence, and answering "done" to a no-op teaches an
   * operator that the state they see is the state they set.
   */
  async adminRevokeSecurityBan(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Ban ID is required' });

    const body = (req.body || {}) as { reason?: unknown };
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : null;

    try {
      const denylist = await import('../auth/security-denylist.service');
      const result = await denylist.revokeBan({ id, revokedBy: String(user.id), reason });

      if (!result.ok) {
        const status = result.outcome === 'not_found' ? 404 : result.outcome === 'already_revoked' ? 409 : 400;
        return res.status(status).json({ error: result.message, outcome: result.outcome });
      }

      void recordDenylistAuditEvent({
        actorId: String(user.id),
        action: 'security.denylist.unbanned',
        subjectType: result.entry!.subjectType,
        subjectValue: result.entry!.subjectValue,
        banId: result.entry!.id,
        detail: {
          banId: result.entry!.id,
          subjectType: result.entry!.subjectType,
          // The revoke metadata the lift itself wrote, so the ledger answers
          // "who lifted it, when and why" from the event alone — without it the
          // only record of the lift would be the denylist row's own columns.
          revokedBy: result.entry!.revokedBy ?? String(user.id),
          revokedAt: result.entry!.revokedAt ? result.entry!.revokedAt.toISOString() : null,
          revokeReason: result.entry!.revokeReason ?? reason,
          // The request's own reason, preserved verbatim even if the stored
          // column was defaulted to 'lifted' by the service.
          reason,
          // The ban's justification travels with the lift so a reviewer reads
          // "why it was on" and "why it came off" in one row.
          banReason: result.entry!.reason,
          source: result.entry!.source,
        },
        req,
      });

      return res.json({ success: true, data: result.entry });
    } catch (error: any) {
      logger.error('adminRevokeSecurityBan error:', error.message);
      return res.status(500).json({ error: 'Failed to lift the ban' });
    }
  }
}
