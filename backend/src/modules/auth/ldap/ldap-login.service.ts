/**
 * Directory (LDAP / Active Directory) sign-in → a normal Digby session
 * (roadmap SEC-7, docs/LDAP.md).
 *
 * ORDER OF CHECKS — each one before anything it could leak:
 *   1. off unless LDAP_URL is set (404), misconfiguration is a 503 that names
 *      no setting to the browser (the operator log has the detail)
 *   2. an empty password is refused before the lockout, the directory or the DB
 *   3. the per-account lockout (./login-lockout — the SAME rule as the password
 *      login), keyed on `ldap:<username>`
 *   4. the directory decides the password (./ldap-auth). Wrong password, no
 *      such user and an ambiguous user all answer the same 401 and all count
 *      toward the lockout; an unreachable directory is a 503 and does not
 *      count (the user did nothing wrong)
 *   5. LDAP_ALLOWED_GROUP_DN, then the Digby account:
 *
 * WHICH DIGBY ACCOUNT — the SSO rules (org-sso.service.ts), adapted:
 *   - A LINK is the primary key: an `accounts` row { type: 'ldap', provider:
 *     'ldap:' + sha256(directory subject) }, where the subject is objectGUID /
 *     entryUUID / the DN. A linked entry signs into its account even if its
 *     `mail` later changes — an email change at the directory never moves an
 *     account (SSO invariant 1).
 *   - No link and no Digby account for the entry's `mail`: JIT creates one
 *     (LDAP_JIT_PROVISION, default on), only for an allowed email domain when
 *     LDAP_ALLOWED_EMAIL_DOMAINS is set. Unlike a tenant IdP, this directory is
 *     the operator's own, configured by env, so an empty domain list does not
 *     close JIT: the search base and the allowed group already bound who can
 *     authenticate at all.
 *   - No link but a Digby account with that `mail` exists: it is linked ONLY
 *     when LDAP_LINK_EXISTING_ACCOUNTS=true. Off by default, because a
 *     directory that lets users edit their own `mail` (OpenLDAP's common
 *     `by self write` ACL) would otherwise let any directory user take over any
 *     local account, the admin's included. The same reason SSO refuses email
 *     adoption.
 *   - Never a Digby Kids account: a child account is created by its parent and
 *     signs in with its own password. A directory login can neither create,
 *     link nor use one.
 *   - A deactivated account stays out (401, the same answer as the password
 *     login gives).
 *
 * ADMIN: with LDAP_ADMIN_GROUP_DN set, the directory is the source of truth for
 * the instance ADMIN role of directory-linked accounts — granted on sign-in for
 * a member, removed on sign-in for a non-member, except that the last usable
 * admin is never demoted (that would lock the instance out of its own admin
 * panel; the operator log says so instead). Unset, roles are never touched.
 *
 * Every account creation, link and role move is written to the user's default
 * org audit ledger, and the session is issued by authService.issueSession —
 * the same tokens and cookies as a password login.
 */

import { createHash, randomBytes } from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/error-handler';
import logger from '../../../utils/logger';
import authService, { type SessionUser } from '../auth.service';
import { assertNotLockedOut, clearLoginFailures, lockoutKeys, recordLoginFailure } from '../login-lockout';
import { DirectoryAuthError, DirectoryUser, authenticateDirectoryUser, type DirectoryAuthDeps } from './ldap-auth';
import { LdapConfig, LdapConfigError, ldapEnabled, loadLdapConfig } from './ldap-config';

export const LDAP_ACCOUNT_TYPE = 'ldap';

/** What the login page needs to decide whether to offer directory sign-in. */
export function ldapStatus(env: NodeJS.ProcessEnv = process.env): { enabled: boolean } {
  return { enabled: ldapEnabled(env) };
}

/** The `accounts.provider` value that links a directory subject. A hash: the DN is not copied into Digby's DB. */
export function ldapProviderKey(subject: string): string {
  return `ldap:${createHash('sha256').update(subject).digest('hex')}`;
}

const USABLE_ADMIN_WHERE = { role: 'ADMIN' as const, isActive: true, deletedAt: null };

const USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  isActive: true,
  deletedAt: true,
  isChild: true,
  parentId: true,
  childAge: true,
} as const;

type LoginUser = SessionUser & { isActive: boolean; deletedAt: Date | null };

export interface LdapLoginInput {
  username: string;
  password: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface LdapLoginResult extends Awaited<ReturnType<typeof authService.issueSession>> {
  ldap: { created: boolean; linked: boolean; roleChanged: 'granted' | 'revoked' | null };
}

interface Ctx {
  ipAddress: string | null;
  userAgent: string | null;
}

/** Append to the user's default-org ledger. Never throws (recordAuditEvent's own posture). */
async function audit(
  userId: string,
  action: 'ldap.login.succeeded' | 'ldap.jit.provisioned' | 'ldap.account.linked' | 'ldap.admin.granted' | 'ldap.admin.revoked',
  ctx: Ctx,
  detail: Record<string, unknown> = {},
): Promise<void> {
  try {
    const membership = await prisma.membership.findFirst({
      where: { userId, isDefault: true },
      select: { organizationId: true },
    });
    if (!membership?.organizationId) {
      logger.info(`ldap: ${action} for ${userId} — no default org, no ledger to write`);
      return;
    }
    const { recordAuditEvent } = await import('../../crossmodel/org/audit-log');
    await recordAuditEvent({
      organizationId: membership.organizationId,
      action,
      category: 'auth',
      // A directory login is the user proving who they are; JIT/link/role
      // moves happen BECAUSE of that login, under the operator's env rules.
      actor: action === 'ldap.login.succeeded' ? { userId, type: 'user' } : { userId: null, type: 'system', label: 'ldap' },
      target: { type: 'user', id: userId },
      detail: { ...detail, method: 'ldap' },
      ipAddress: ctx.ipAddress,
      userAgent: ctx.userAgent,
    });
  } catch (err: any) {
    logger.error(`ldap: could not write the ${action} ledger row: ${err?.message ?? err}`);
  }
}

function domainAllowed(cfg: LdapConfig, email: string): boolean {
  if (cfg.allowedEmailDomains.length === 0) return true;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return cfg.allowedEmailDomains.includes(domain);
}

/** An unusable random password: a directory account has no local credential. */
function unusablePassword(): string {
  return `!ldap!${randomBytes(32).toString('hex')}`;
}

async function findUserByEmail(email: string): Promise<LoginUser | null> {
  const exact = await prisma.user.findUnique({ where: { email }, select: USER_SELECT });
  if (exact) return exact as LoginUser;
  // Legacy mixed-case rows, the same fallback the password login uses.
  return (await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: USER_SELECT,
  })) as LoginUser | null;
}

const lockKey = (provider: string) => `ldap-link:${provider}`;

/**
 * Resolve (or create, or link) the Digby account for an authenticated
 * directory user. Throws AppError for every refusal.
 */
async function resolveAccount(
  cfg: LdapConfig,
  dir: DirectoryUser,
  ctx: Ctx,
): Promise<{ user: LoginUser; created: boolean; linked: boolean }> {
  const provider = ldapProviderKey(dir.subject);

  // Path A: an existing link.
  const link = await prisma.account.findFirst({ where: { type: LDAP_ACCOUNT_TYPE, provider }, select: { userId: true } });
  if (link) {
    const user = (await prisma.user.findUnique({ where: { id: link.userId }, select: USER_SELECT })) as LoginUser | null;
    if (user) return { user, created: false, linked: false };
  }

  // No link. Everything below creates or adopts an account, so it needs a
  // trustworthy address.
  if (!dir.email) {
    throw new AppError(403, 'Your directory account has no email address. Ask your administrator to add one.');
  }
  if (!domainAllowed(cfg, dir.email)) {
    logger.warn(`ldap: refused ${dir.email.slice(dir.email.lastIndexOf('@'))} — not in LDAP_ALLOWED_EMAIL_DOMAINS`);
    throw new AppError(403, 'Your directory account is not permitted to sign in here.');
  }

  const existing = await findUserByEmail(dir.email);
  if (existing) {
    // Path B: adopt an existing account — only where the operator opted in.
    if (existing.isChild) {
      throw new AppError(403, 'Digby Kids accounts sign in with their own password, not a directory account.');
    }
    if (!cfg.linkExistingAccounts) {
      logger.warn(`ldap: ${existing.id} exists for the directory entry's email but LDAP_LINK_EXISTING_ACCOUNTS is off`);
      throw new AppError(
        409,
        'An account with this email already exists. Sign in with your password, or ask your administrator to allow linking it to your directory account.',
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(provider)})::bigint)`;
      const taken = await tx.account.findFirst({ where: { type: LDAP_ACCOUNT_TYPE, provider }, select: { userId: true } });
      if (taken && taken.userId !== existing.id) {
        throw new AppError(409, 'This directory account is already linked to a different Digby account.');
      }
      const other = await tx.account.findFirst({
        where: { userId: existing.id, type: LDAP_ACCOUNT_TYPE, NOT: { provider } },
        select: { id: true },
      });
      if (other) {
        throw new AppError(409, 'This Digby account is already linked to a different directory account.');
      }
      if (!taken) await tx.account.create({ data: { userId: existing.id, type: LDAP_ACCOUNT_TYPE, provider } });
    });
    logger.info(`ldap: linked an existing account ${existing.id} to a directory entry`);
    await audit(existing.id, 'ldap.account.linked', ctx, { subjectKind: dir.subject.split(':')[0] });
    return { user: existing, created: false, linked: true };
  }

  // Path C: just-in-time provisioning.
  if (!cfg.jitProvision) {
    throw new AppError(403, 'Your directory account does not have a Digby account yet. Ask your administrator to create one.');
  }
  const role = cfg.adminGroupDn && dir.isAdmin ? ('ADMIN' as const) : ('USER' as const);
  let created: LoginUser;
  try {
    created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(provider)})::bigint)`;
      const raced = await tx.account.findFirst({ where: { type: LDAP_ACCOUNT_TYPE, provider }, select: { userId: true } });
      if (raced) {
        const row = await tx.user.findUnique({ where: { id: raced.userId }, select: USER_SELECT });
        if (row) return row as LoginUser;
      }
      const row = await tx.user.create({
        data: {
          email: dir.email!,
          password: unusablePassword(),
          firstName: dir.firstName,
          lastName: dir.lastName,
          // The directory proved the person; mailing them a link would be a
          // downgrade, not a check (the SSO JIT rule).
          emailVerifiedAt: new Date(),
          role,
          accounts: { create: { type: LDAP_ACCOUNT_TYPE, provider } },
        },
        select: USER_SELECT,
      });
      return row as LoginUser;
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      // A concurrent sign-in with the same email won the race; retry once
      // through the link/adopt paths rather than failing a valid login.
      const again = await prisma.account.findFirst({ where: { type: LDAP_ACCOUNT_TYPE, provider }, select: { userId: true } });
      const row = again ? ((await prisma.user.findUnique({ where: { id: again.userId }, select: USER_SELECT })) as LoginUser | null) : null;
      if (row) return { user: row, created: false, linked: false };
      throw new AppError(409, 'An account with this email already exists. Sign in with your password.');
    }
    throw err;
  }

  try {
    const { ensurePersonalOrg } = await import('../../crossmodel/org/org.service');
    await ensurePersonalOrg(created.id, created.email, created.firstName);
  } catch (err: any) {
    logger.warn(`ldap: personal org creation failed for ${created.id} (send path will self-heal): ${err?.message ?? err}`);
  }
  logger.info(`ldap: provisioned ${created.id} from the directory (role=${created.role})`);
  await audit(created.id, 'ldap.jit.provisioned', ctx, { role: created.role, subjectKind: dir.subject.split(':')[0] });
  return { user: created, created: true, linked: false };
}

/** LDAP_ADMIN_GROUP_DN → the instance ADMIN role, never demoting the last usable admin. */
async function syncAdminRole(
  cfg: LdapConfig,
  dir: DirectoryUser,
  user: LoginUser,
  ctx: Ctx,
): Promise<{ user: LoginUser; changed: 'granted' | 'revoked' | null }> {
  if (!cfg.adminGroupDn) return { user, changed: null };
  const want = dir.isAdmin ? 'ADMIN' : 'USER';
  if (user.role === want) return { user, changed: null };

  if (want === 'USER') {
    const others = await prisma.user.count({ where: { ...USABLE_ADMIN_WHERE, NOT: { id: user.id } } });
    if (others === 0) {
      logger.warn(`ldap: ${user.id} is not in LDAP_ADMIN_GROUP_DN but is the last usable admin — role kept`);
      return { user, changed: null };
    }
  }
  const row = (await prisma.user.update({ where: { id: user.id }, data: { role: want }, select: USER_SELECT })) as LoginUser;
  const changed = want === 'ADMIN' ? 'granted' : 'revoked';
  logger.info(`ldap: ${user.id} admin role ${changed} by LDAP_ADMIN_GROUP_DN`);
  await audit(user.id, changed === 'granted' ? 'ldap.admin.granted' : 'ldap.admin.revoked', ctx, { from: user.role, to: want });
  return { user: row, changed };
}

/**
 * Sign in with a directory account. Resolves to the same session shape as the
 * password login; throws AppError (401/403/404/409/429/503) otherwise.
 */
export async function ldapLogin(
  input: LdapLoginInput,
  opts: { env?: NodeJS.ProcessEnv; deps?: DirectoryAuthDeps } = {},
): Promise<LdapLoginResult> {
  const env = opts.env ?? process.env;
  if (!ldapEnabled(env)) throw new AppError(404, 'Directory sign-in is not enabled on this instance.');

  let cfg: LdapConfig;
  try {
    cfg = loadLdapConfig(env);
  } catch (err) {
    const msg = err instanceof LdapConfigError ? err.message : String((err as Error)?.message ?? err);
    logger.error(`ldap: configuration error — ${msg}`);
    throw new AppError(503, 'Directory sign-in is misconfigured. Ask your administrator.');
  }

  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (!username) throw new AppError(400, 'Enter your directory username.');
  // Before the lockout, the directory and the DB: an empty password is an
  // unauthenticated bind, never a credential (see ldap-auth.ts).
  if (password.length === 0) throw new AppError(400, 'Enter your directory password.');

  const keys = lockoutKeys(`ldap:${username.toLowerCase()}`);
  await assertNotLockedOut(keys);

  const ctx: Ctx = { ipAddress: input.ipAddress ?? null, userAgent: input.userAgent ?? null };
  let dir: DirectoryUser;
  try {
    dir = await authenticateDirectoryUser(cfg, username, password, opts.deps);
  } catch (err) {
    if (err instanceof DirectoryAuthError) {
      switch (err.kind) {
        case 'invalid_credentials':
        case 'not_found':
        case 'multiple':
          if (err.kind === 'multiple') logger.warn(`ldap: ${err.message}`);
          await recordLoginFailure(keys);
          throw new AppError(401, 'Invalid credentials');
        case 'empty_password':
          throw new AppError(400, 'Enter your directory password.');
        case 'misconfigured':
          logger.error(`ldap: configuration error — ${err.message}`);
          throw new AppError(503, 'Directory sign-in is misconfigured. Ask your administrator.');
        default:
          logger.warn(`ldap: directory unavailable — ${err.message}`);
          throw new AppError(503, 'The directory is not reachable right now. Try again shortly.');
      }
    }
    throw err;
  }

  // The directory accepted the password: the lockout window resets, exactly as
  // a successful password login resets it.
  await clearLoginFailures(keys);

  if (!dir.isAllowed) {
    logger.warn('ldap: a directory user outside LDAP_ALLOWED_GROUP_DN was refused');
    throw new AppError(403, 'Your directory account is not permitted to sign in here.');
  }

  const resolved = await resolveAccount(cfg, dir, ctx);
  let user = resolved.user;
  if (user.isChild) {
    throw new AppError(403, 'Digby Kids accounts sign in with their own password, not a directory account.');
  }
  if (!user.isActive || user.deletedAt) {
    throw new AppError(401, 'Invalid credentials');
  }

  const role = await syncAdminRole(cfg, dir, user, ctx);
  user = role.user;

  const session = await authService.issueSession(user);
  await audit(user.id, 'ldap.login.succeeded', ctx, { created: resolved.created, linked: resolved.linked });
  return { ...session, ldap: { created: resolved.created, linked: resolved.linked, roleChanged: role.changed } };
}
