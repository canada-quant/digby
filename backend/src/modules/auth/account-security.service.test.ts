/**
 * Admin account-security controls — deterministic regression tests
 * (goal 6c5459d9, todo 9ce0c73a, 2026-11-08).
 *
 * WHAT THESE PIN, and why each one is a tripwire rather than a description:
 *
 *  1. LAST-ADMIN: the owner asked to be able to deactivate THEMSELVES. That is
 *     safe only because the guard is evaluated on the TARGET regardless of the
 *     actor — so the pair of tests (last admin refused / self-deactivation with
 *     another admin present succeeds) is the whole safety argument. Removing the
 *     count makes the first test fail, not merely stale.
 *  2. REVOCATION IS UNIVERSAL: "deactivated" must mean every credential is dead,
 *     not just the row flag. A stale access token is the actual risk (stateless
 *     JWT, prod 7d), so the cutoff is asserted — and its FAILURE is asserted to
 *     be reported rather than swallowed, because a half-done lockout that reports
 *     success is worse than a refusal.
 *  3. NO PLAINTEXT ANYWHERE: the password reset takes a HASH; these tests assert
 *     a plaintext string never appears in the return value or in a log call.
 *  4. REFUSALS ARE DISTINCT: protected deploy-smoke accounts and child accounts
 *     each have their own reason, so the UI can tell the operator the truth.
 *  5. The demotion path closes the same last-admin hole from the other side.
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    refreshToken: { deleteMany: jest.fn() },
    crossModelChat: { findMany: jest.fn() },
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('./password-change-cutoff', () => ({
  __esModule: true,
  recordPasswordChangeCutoff: jest.fn(),
}));
jest.mock('../crossmodel/platform/instance-targets', () => ({
  __esModule: true,
  isProdInstance: jest.fn(() => true),
}));
jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
}));

import prisma from '../../config/database';
import logger from '../../utils/logger';
import { recordPasswordChangeCutoff } from './password-change-cutoff';
import { isProdInstance } from '../crossmodel/platform/instance-targets';
import {
  deactivateUser,
  reactivateUser,
  adminResetUserPassword,
  countRemainingAdmins,
  targetIsAdmin,
  cancelUserRuns,
  hashId,
} from './account-security.service';

const db = prisma as unknown as {
  user: { findUnique: jest.Mock; update: jest.Mock; findMany: jest.Mock };
  refreshToken: { deleteMany: jest.Mock };
  crossModelChat: { findMany: jest.Mock };
};
const mockedCutoff = recordPasswordChangeCutoff as jest.Mock;
const mockedIsProd = isProdInstance as jest.Mock;
const mockedLogger = logger as unknown as Record<'info' | 'warn' | 'error', jest.Mock>;

const ADMIN_ID = 'admin-0000-1111';
const TARGET_ID = 'target-2222-3333';
const OTHER_ADMIN_ID = 'admin-4444-5555';

const isActiveTarget = (over: Record<string, unknown> = {}) => ({
  id: TARGET_ID,
  email: 'someone@example.com',
  role: 'USER',
  isActive: true,
  isChild: false,
  deletedAt: null,
  deactivatedAt: null,
  password: 'old-hash',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ADMIN_DELETE_PROTECTED_EMAILS;
  mockedIsProd.mockReturnValue(true);
  mockedCutoff.mockResolvedValue(true);
  db.user.update.mockResolvedValue({});
  db.refreshToken.deleteMany.mockResolvedValue({ count: 3 });
  db.crossModelChat.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
});

// ── 1. The last-admin guard ────────────────────────────────────────────────

describe('last-admin protection', () => {
  it('REFUSES to deactivate the last active admin and writes nothing', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'ADMIN' }));
    db.user.findMany.mockResolvedValue([]); // nobody else can administer

    const res = await deactivateUser({ targetId: TARGET_ID, actorId: TARGET_ID });

    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('last_admin');
    // The load-bearing assertions: the account is NOT switched off and no
    // credential was revoked, because the guard runs BEFORE any write.
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(mockedCutoff).not.toHaveBeenCalled();
  });

  it('ALLOWS an admin to deactivate THEMSELF when another active admin remains (the owner ask)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'ADMIN' }));
    db.user.findMany.mockResolvedValue([{ id: OTHER_ADMIN_ID }]);

    const res = await deactivateUser({ targetId: TARGET_ID, actorId: TARGET_ID });

    expect(res.ok).toBe(true);
    expect(db.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TARGET_ID },
        data: expect.objectContaining({ isActive: false, deactivatedBy: TARGET_ID }),
      }),
    );
  });

  it('counts BOTH admin classes on production (ADMIN role and the owner e-mail)', async () => {
    await countRemainingAdmins(TARGET_ID);
    const where = db.user.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ role: 'ADMIN' }, { email: 'example-user@example.com' }]);
    expect(where.isActive).toBe(true);
    expect(where.deletedAt).toBeNull();
    expect(where.id).toEqual({ not: TARGET_ID });
  });

  it('does NOT honour the owner e-mail fallback off production (self-host hardening)', async () => {
    mockedIsProd.mockReturnValue(false);
    await countRemainingAdmins(TARGET_ID);
    expect(db.user.findMany.mock.calls[0][0].where.OR).toEqual([{ role: 'ADMIN' }]);
  });

  it('a NON-admin user is never last-admin-gated (guard targets admins only)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'USER' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);
    // No admin count was even taken — the guard is scoped to admins.
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('an ALREADY-INACTIVE admin is not re-gated on a re-run (idempotent re-revoke)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'ADMIN', isActive: false, deactivatedAt: new Date('2026-11-01') }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('targetIsAdmin detects both classes on prod and only the role off prod', () => {
    expect(targetIsAdmin({ role: 'ADMIN', email: 'x@y.z' })).toBe(true);
    expect(targetIsAdmin({ role: 'USER', email: 'example-user@example.com' })).toBe(true);
    mockedIsProd.mockReturnValue(false);
    expect(targetIsAdmin({ role: 'USER', email: 'example-user@example.com' })).toBe(false);
  });
});

// ── 2. Universal revocation ────────────────────────────────────────────────

describe('deactivation revokes every credential and stops live work', () => {
  it('deletes every refresh row, records the cutoff and cancels runs, in that order', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    db.crossModelChat.findMany.mockResolvedValue([{ id: 'chat-1' }]);

    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID, reason: 'abuse report' });

    expect(res.ok).toBe(true);
    expect(res.refreshTokensRevoked).toBe(3);
    expect(res.accessTokensCutOff).toBe(true);
    // The cutoff is what kills an access token already in a client's hands.
    expect(mockedCutoff).toHaveBeenCalledWith(TARGET_ID, expect.any(Number));
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: TARGET_ID } });
    expect(db.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isActive: false,
          deactivatedBy: ADMIN_ID,
          deactivationReason: 'abuse report',
        }),
      }),
    );
  });

  it('REPORTS a cutoff that did not reach Redis instead of claiming success', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    mockedCutoff.mockResolvedValue(false);

    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });

    // Refresh rows are still revoked (Postgres), so the honest answer is a
    // partial one: the account is off, but a live access token may survive.
    expect(res.ok).toBe(true);
    expect(res.accessTokensCutOff).toBe(false);
    expect(res.refreshTokensRevoked).toBe(3);
  });

  it('keeps the ORIGINAL provenance on a repeat deactivation', async () => {
    const originalAt = new Date('2026-11-01T10:00:00Z');
    db.user.findUnique.mockResolvedValue(
      isActiveTarget({ isActive: false, deactivatedAt: originalAt, deactivatedBy: 'first-admin' }),
    );

    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID, reason: 'second attempt' });

    const data = db.user.update.mock.calls[0][0].data;
    // Evidence of WHO and WHY must not be overwritten by a later re-run…
    expect(data.deactivatedBy).toBeUndefined();
    expect(data.deactivationReason).toBeUndefined();
    // …but the re-revoke still happens (a re-run means "make sure it is off").
    expect(db.refreshToken.deleteMany).toHaveBeenCalled();
    expect(mockedCutoff).toHaveBeenCalled();
  });

  // ── deactivatedAt: the "WHEN" the 20261108220000 migration exists for ─────
  // `deactivatedBy`/`deactivationReason` were pinned above but `deactivatedAt`
  // was asserted NOWHERE — the column whose whole justification is anchoring the
  // access-token cutoff. It is the load-bearing one: access tokens are stateless
  // JWTs (prod JWT_EXPIRES_IN=7d), so "the account is locked" is false for up to
  // a week on another device unless the deactivation is timestamped. These two
  // cover the write and the freeze; without them a refactor that stops writing
  // it, or starts overwriting it, would leave the suite green.

  it('records deactivatedAt on the FIRST deactivation (it anchors the cutoff)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    const before = Date.now();

    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID, reason: 'abuse report' });

    const data = db.user.update.mock.calls[0][0].data;
    expect(data.isActive).toBe(false);
    expect(data.deactivatedAt).toBeInstanceOf(Date);
    // A real timestamp, not the NULL it was carrying — and taken NOW, not
    // copied from some other field.
    expect((data.deactivatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect((data.deactivatedAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('does NOT overwrite deactivatedAt on a repeat deactivation', async () => {
    // The original timestamp is evidence of when the lockout began; a second
    // admin clicking again must not move it, exactly like actor/reason. Moving
    // it would also silently widen the window an old access token survives.
    const originalAt = new Date('2026-11-01T10:00:00Z');
    db.user.findUnique.mockResolvedValue(
      isActiveTarget({ isActive: false, deactivatedAt: originalAt, deactivatedBy: 'first-admin' }),
    );

    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID, reason: 'second attempt' });

    const data = db.user.update.mock.calls[0][0].data;
    expect(data.deactivatedAt).toBeInstanceOf(Date);
    expect((data.deactivatedAt as Date).getTime()).toBe(originalAt.getTime());
  });

  it('a PRE-MIGRATION row (deactivated, deactivatedAt NULL) gets a timestamp on re-run', async () => {
    // Rows switched off before 20261108220000 existed carry NULL here — that is
    // the migration's stated starting state, not a defect. Re-running a
    // deactivation on such a row must FILL the anchor rather than write NULL
    // back, or those accounts stay "locked" with no cutoff behind the claim.
    // (The `?? new Date()` branch in deactivateUser.)
    db.user.findUnique.mockResolvedValue(
      isActiveTarget({ isActive: false, deactivatedAt: null, deactivatedBy: null }),
    );

    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID, reason: 'adopt legacy lock' });

    const data = db.user.update.mock.calls[0][0].data;
    expect(data.isActive).toBe(false);
    expect(data.deactivatedAt).toBeInstanceOf(Date);
    // Legacy provenance stays absent rather than being invented retroactively.
    expect(data.deactivatedBy).toBeUndefined();
    expect(data.deactivationReason).toBeUndefined();
    // …and the revocation is re-applied.
    expect(db.refreshToken.deleteMany).toHaveBeenCalled();
  });

  it('cancelUserRuns only cancels runs on the target user’s OWN chats', async () => {
    db.crossModelChat.findMany.mockResolvedValue([{ id: 'chat-mine' }]);
    // Two key shapes exist: `chat:<id>` for chat-agent runs, the bare id for coding.
    const cancelled = await cancelUserRuns(TARGET_ID);
    expect(cancelled).toBe(0); // no live registry populated in this hermetic test
    expect(db.crossModelChat.findMany).toHaveBeenCalledWith({
      where: { userId: TARGET_ID },
      select: { id: true },
    });
  });

  it('a user with no chats short-circuits (never touches the live registry)', async () => {
    db.crossModelChat.findMany.mockResolvedValue([]);
    expect(await cancelUserRuns(TARGET_ID)).toBe(0);
  });

  it('a revocation failure is logged and reported, never thrown as a 500', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    db.refreshToken.deleteMany.mockRejectedValue(new Error('db down'));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);
    expect(res.refreshTokensRevoked).toBe(0);
    expect(mockedLogger.error).toHaveBeenCalled();
  });

  // ── Frontier-council review (2026-11-08): the two races that make
  //    "deactivated" a lie if left open. ──

  it('deletes refresh rows BEFORE recording the cutoff (a racing refresh must not mint)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    const order: string[] = [];
    db.refreshToken.deleteMany.mockImplementation(async () => { order.push('refresh'); return { count: 1 }; });
    mockedCutoff.mockImplementation(async () => { order.push('cutoff'); return true; });

    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });

    // Cutoff first would let an in-flight refresh mint a token whose iat is
    // AFTER the cutoff — i.e. one that survives the deactivation entirely.
    expect(order).toEqual(['refresh', 'cutoff']);
  });

  it('records the cutoff ONE SECOND in the future (closes the same-second iat window)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    const before = Math.floor(Date.now() / 1000);
    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    const cutoffArg = mockedCutoff.mock.calls[0][1] as number;
    // The middleware test is `iat < cutoff`, so a cutoff equal to now leaves a
    // token minted in this very second valid. +1 makes it strictly later.
    expect(cutoffArg).toBeGreaterThanOrEqual(before + 1);
    expect(cutoffArg).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1);
  });

  it('REVERTS the write when a concurrent deactivation left zero admins (TOCTOU close)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'ADMIN' }));
    // Entry check passes (a peer admin appears to remain)…
    db.user.findMany
      .mockResolvedValueOnce([{ id: OTHER_ADMIN_ID }])
      // …but by the compensation recount the peer is gone.
      .mockResolvedValueOnce([]);

    const res = await deactivateUser({ targetId: TARGET_ID, actorId: TARGET_ID });

    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('last_admin');
    expect(res.isActive).toBe(true);
    // The revert is a second write restoring the account, not a silent leave-off.
    const calls = db.user.update.mock.calls.map((c) => c[0].data);
    expect(calls[0]).toMatchObject({ isActive: false });
    expect(calls[1]).toMatchObject({
      isActive: true,
      deactivatedAt: null,
      deactivatedBy: null,
      deactivationReason: null,
    });
    expect(mockedLogger.warn).toHaveBeenCalled();
  });

  it('does NOT revert a NON-admin deactivation via the compensation path', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ role: 'USER' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);
    // Exactly one write: the status flip. No recount, no revert.
    expect(db.user.update).toHaveBeenCalledTimes(1);
  });
});

// ── 3. Reactivation ────────────────────────────────────────────────────────

describe('reactivation', () => {
  it('switches the account back on and CLEARS the provenance columns', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ isActive: false, deactivatedAt: new Date() }));
    const res = await reactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });

    expect(res.ok).toBe(true);
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: TARGET_ID },
      data: { isActive: true, deactivatedAt: null, deactivatedBy: null, deactivationReason: null },
    });
    // Reactivation must NOT mint credentials — the user signs in again.
    expect(db.refreshToken.deleteMany).not.toHaveBeenCalled();
    expect(res.refreshTokensRevoked).toBeUndefined();
  });

  it('404s an unknown or soft-deleted user', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await reactivateUser({ targetId: 'nope', actorId: ADMIN_ID })).outcome).toBe('no_such_user');
    db.user.findUnique.mockResolvedValue(isActiveTarget({ deletedAt: new Date() }));
    expect((await reactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID })).outcome).toBe('no_such_user');
  });
});

// ── 4. Password reset ──────────────────────────────────────────────────────

describe('admin password reset', () => {
  const HASH = '$2b$10$abcdefghijklmnopqrstuv';

  it('writes the HASH, revokes every session, and mints nothing for the target', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());

    const res = await adminResetUserPassword({ targetId: TARGET_ID, actorId: ADMIN_ID, hashedPassword: HASH });

    expect(res.ok).toBe(true);
    expect(db.user.update).toHaveBeenCalledWith({ where: { id: TARGET_ID }, data: { password: HASH } });
    expect(db.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: TARGET_ID } });
    expect(mockedCutoff).toHaveBeenCalledWith(TARGET_ID, expect.any(Number));
    // Forced reauthentication is achieved by NOT minting: the reset path has no
    // path to a generateRefreshToken/generateAccessToken call at all.
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('$2b$');
    expect(res).not.toHaveProperty('accessToken');
    expect(res).not.toHaveProperty('refreshToken');
  });

  it('never returns or logs a plaintext password', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    const plaintext = 'Sup3rSecretPlaintext!';
    const res = await adminResetUserPassword({ targetId: TARGET_ID, actorId: ADMIN_ID, hashedPassword: HASH });

    expect(JSON.stringify(res)).not.toContain(plaintext);
    expect(JSON.stringify(res)).not.toContain(HASH);
    for (const line of [...mockedLogger.info.mock.calls, ...mockedLogger.warn.mock.calls]) {
      expect(JSON.stringify(line)).not.toContain(plaintext);
      expect(JSON.stringify(line)).not.toContain(HASH);
    }
  });

  it('REFUSES a Digby Kids child account (its parent owns that lifecycle)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ isChild: true }));
    const res = await adminResetUserPassword({ targetId: TARGET_ID, actorId: ADMIN_ID, hashedPassword: HASH });
    expect(res.outcome).toBe('child_account');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('404s an unknown user', async () => {
    db.user.findUnique.mockResolvedValue(null);
    const res = await adminResetUserPassword({ targetId: TARGET_ID, actorId: ADMIN_ID, hashedPassword: HASH });
    expect(res.outcome).toBe('no_such_user');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('logs the ACTOR and TARGET as stable hashes, never raw ids', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    await adminResetUserPassword({ targetId: TARGET_ID, actorId: ADMIN_ID, hashedPassword: HASH });
    const logged = mockedLogger.info.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain(hashId(TARGET_ID));
    expect(logged).not.toContain(TARGET_ID);
  });
});

// ── 5. Refusal classes ─────────────────────────────────────────────────────

describe('deactivation refusals are distinct and write nothing', () => {
  it('refuses a protected deploy-smoke account with its own outcome', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ email: 'claudebot@digby.ai' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('protected_account');
    expect(db.user.update).not.toHaveBeenCalled();
    expect(mockedLogger.warn).toHaveBeenCalled();
  });

  it('honours a custom protected list and its case-insensitive match', async () => {
    process.env.ADMIN_DELETE_PROTECTED_EMAILS = 'Smoke-One@digby.ai';
    db.user.findUnique.mockResolvedValue(isActiveTarget({ email: 'smoke-one@digby.ai' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.outcome).toBe('protected_account');
  });

  it('an EXPLICITLY EMPTIED protected list is the documented override', async () => {
    process.env.ADMIN_DELETE_PROTECTED_EMAILS = '';
    db.user.findUnique.mockResolvedValue(isActiveTarget({ email: 'claudebot@digby.ai' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);
  });

  it('does not protect the hosted smoke email by default on self-hosted instances', async () => {
    mockedIsProd.mockReturnValue(false);
    delete process.env.ADMIN_DELETE_PROTECTED_EMAILS;
    db.user.findUnique.mockResolvedValue(isActiveTarget({ email: 'claudebot@digby.ai' }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.ok).toBe(true);

    // Explicit ADMIN_DELETE_PROTECTED_EMAILS still works on self-host.
    process.env.ADMIN_DELETE_PROTECTED_EMAILS = 'ops@selfhost.example';
    db.user.findUnique.mockResolvedValue(isActiveTarget({ email: 'ops@selfhost.example' }));
    const blocked = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(blocked.outcome).toBe('protected_account');
  });

  it('refuses a child account', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget({ isChild: true }));
    const res = await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    expect(res.outcome).toBe('child_account');
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('404s an unknown or already-deleted user', async () => {
    db.user.findUnique.mockResolvedValue(null);
    expect((await deactivateUser({ targetId: 'nope', actorId: ADMIN_ID })).outcome).toBe('no_such_user');
    db.user.findUnique.mockResolvedValue(isActiveTarget({ deletedAt: new Date() }));
    expect((await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID })).outcome).toBe('no_such_user');
  });

  it('preserves user DATA on deactivation (never deletes the account)', async () => {
    db.user.findUnique.mockResolvedValue(isActiveTarget());
    await deactivateUser({ targetId: TARGET_ID, actorId: ADMIN_ID });
    // The only user write is the status flip — no delete anywhere in this path.
    expect(db.user.update).toHaveBeenCalledTimes(1);
    expect((db.user as any).delete).toBeUndefined();
  });
});