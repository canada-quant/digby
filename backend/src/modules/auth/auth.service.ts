import { createHash, randomBytes } from 'crypto';
import prisma from '../../config/database';
import {
  assertLoginNotCoolingDown,
  clearLoginFailures,
  loginCooldownDisabled,
  loginCooldownKeys,
  recordLoginFailure,
} from './login-cooldown';
import { reserveSignupQuota, refundSignupQuota } from './signup-guard';
import { isDenied } from './security-denylist.service';
import { recordRegistrationAttempt, recordRegistrationBlocked } from '../../middleware/registration-signal';
import { reservedSignupDomains } from '../digby/platform/instance-identity';
import { hashPassword, comparePassword } from '../../utils/password';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../../utils/jwt';
import { AppError } from '../../middleware/error-handler';
// Self-host setup hardening (2026-10-20): SELFHOST_ADMIN_EMAIL bootstraps the first
// administrator on a NON-production instance (pure leaf; never acts on production).
// Audit 2026-11-10 (P0): promotion is ONE-TIME — it happens only while the
// instance has no USABLE ADMIN, checked + applied in one locked transaction.
// Audit 2026-11-11 (P0 follow-up, independent review PR #15 B1): FAIL CLOSED —
// an unset SELFHOST_ADMIN_EMAIL no longer promotes anyone unless the operator
// opted in with SELFHOST_ADMIN_FIRST_SIGNUP=1.
import {
  selfhostAdminEmailFor,
  selfhostAdminCandidateFor,
  selfhostAdminBootstrapMode,
} from '../digby/platform/instance-setup';
import { isProdInstance } from '../digby/platform/instance-targets';
import {
  SETUP_CLAIM_SETTING_KEY,
  verifySetupClaimHash,
} from '../digby/platform/selfhost-setup-claim';
import logger from '../../utils/logger';
import { recordPasswordChangeCutoff } from './password-change-cutoff';
// Prisma-only leaf (the store table): chat-keyed rows of the account's chats (2026-10-23).
import { storeDeleteChatScoped, type StoreDeleteClient } from '../digby/memory/context-store';
// Phase 2 Cloud: the auto-created personal org (todo ea95fa0b leg 1 item 2).
import { ensurePersonalOrg } from '../digby/org/org.service';
// Phase 2 Cloud: email verification on self-serve signup (leg 1 item 1).
import { issueEmailVerification, resendEmailVerification } from '../digby/org/email-verification.service';
// Phase 2 Cloud: ToS/AUP acceptance at signup (leg 1 item 5).
import { evaluateTermsAcceptance, recordTermsAcceptance } from '../digby/org/terms.service';

const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Postgres advisory-lock key for the ONE-TIME first-admin bootstrap (audit
 * 2026-11-10, P0). `pg_advisory_xact_lock` is held until the surrounding
 * transaction ends, so two concurrent registrations cannot both read "no admin
 * yet" and both promote themselves (READ COMMITTED alone allows exactly that).
 * The value is arbitrary and used nowhere else.
 */
const SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY = 742019331;

/**
 * What counts as an administrator for the ONE-TIME bootstrap gate (review
 * 2026-11-11, M1). A `role='ADMIN'` row that is deactivated (`isActive:false`)
 * or soft-deleted (`deletedAt` set) cannot administer anything, so counting it
 * would strand the instance with no way in: every bootstrap path would decline
 * ("an admin exists") while no usable admin actually does.
 *
 * Same USABILITY predicate (isActive + deletedAt) as
 * account-security.service.countRemainingAdmins. It is the usability half only,
 * NOT the whole of that function: countRemainingAdmins also excludes the acting
 * user and adds a prod-only `email: OWNER_EMAIL` arm. Neither applies here —
 * bootstrap never runs on prod (selfhostAdminBootstrapMode returns 'off' there),
 * and there is no acting user to exclude on a fresh instance.
 */
const USABLE_ADMIN_WHERE = { role: 'ADMIN' as const, isActive: true, deletedAt: null };

/** Why an account was auto-promoted — recorded on the row and in the log line. */
type BootstrapReason = 'configured-email' | 'first-signup' | 'sole-user' | 'setup-code';

/**
 * Record a self-host admin promotion (review 2026-11-11: "log/audit every
 * promotion with actor/reason"). Deliberately non-fatal and fire-and-
 * forgetable: a promotion that already committed must not be rolled back by
 * logging, but an unaudited promotion must not be silent either.
 *
 * `actor` says who caused it: 'system' for the register path (nobody was
 * signed in — the operator's env opted in), or the promoted user id for the
 * sign-in path (they proved the password).
 */
function logAdminBootstrap(input: {
  userId: string;
  email: string;
  reason: BootstrapReason;
  actor: string;
}): void {
  const email = input.email;
  logger.info(
    `selfhost admin bootstrap: ${email} promoted to ADMIN (reason=${input.reason}, actor=${input.actor}, mode=${selfhostAdminBootstrapMode()})`,
  );
  // A counter next to the log line: the log is a human surface, this is the one
  // that answers "how often does a stranger bootstrap an instance?" without a
  // log dive.
  void import('../digby/platform/loop-metrics.service')
    .then(async ({ recordLoopMetric }) => {
      const { LOOP_METRIC_KINDS } = await import('../digby/platform/loop-metric-kinds');
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SELFHOST_ADMIN_BOOTSTRAP,
        meta: {
          reason: input.reason,
          actorKind: input.actor === 'system' ? 'system' : 'user',
          userIdHash: createHash('sha256').update(input.userId).digest('hex').slice(0, 16),
        },
      } as any);
    })
    .catch(() => undefined);
}

// Per-account login lockout (2026-11-17): 10 failures in 15 minutes, with an
// exponential cooldown after the 4th, counted in Redis so every replica sees the
// same window. The constants and the rule live in ./login-lockout, shared with
// directory (LDAP) sign-in. See login() for the per-IP-vs-per-account rationale.

/** The user fields a session is minted from (a Prisma User row satisfies it). */
export interface SessionUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: 'ADMIN' | 'USER';
  isChild: boolean;
  parentId: string | null;
  childAge: number | null;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export interface ChangePasswordResult {
  accessToken: string;
  refreshToken: string;
  /** Refresh-token rows deleted: every device's, the caller's old one included. */
  refreshTokensRevoked: number;
  /** True when the access-token cutoff reached Redis, so other devices' access tokens stop working. */
  accessTokensCutOff: boolean;
}

export interface DeleteAccountInput {
  password: string;
}

/**
 * The account purge's interactive-transaction options (integration recheck
 * 2026-10-23). Explicit and generous: the cascade (user → chats → messages →
 * coding sessions → runs → events …) runs inside the transaction, atomic with
 * the FK-less sweep, and Prisma's DEFAULT 5 s timeout failed a large
 * account's delete — the admin path ran it as a bare statement (no client
 * timeout) before it shared this purge. maxWait covers the pool's connection
 * acquisition (default 2 s). No env knob: a value, not a policy switch.
 */
export const ACCOUNT_PURGE_TX_OPTIONS = Object.freeze({ maxWait: 10_000, timeout: 10 * 60_000 });

/**
 * Hard-delete a user AND the rows the FK cascade cannot reach — the ONE
 * cleanup both delete paths share (review 2026-10-23: the admin hard delete,
 * digby.controller adminDeleteUser, was a bare `prisma.user.delete`, so
 * it left user_memory_facts, the user's context-store namespace, the
 * chat-keyed store rows — thread summaries and the supervisor ledger's cold
 * archive of closed owner directives — and the supervisor chats' memory
 * mirror behind, ownerless, forever). Throws only if the transaction fails;
 * the post-commit passes are best-effort.
 *
 * Tickets (user_feature_requests) SURVIVE the purge as ANONYMIZED records: the
 * row (type, status, priority, timestamps, the operator's own adminNote) stays
 * so a fix's history and links don't dangle, but everything the filer or an
 * agent wrote about them is erased — the title becomes a fixed notice, the
 * description is emptied and the context is replaced by a content-free
 * `purgedFiler` tombstone (the purge time only, never the deleted user's id).
 * Their foreign key is ON DELETE SET NULL; the purge detaches and erases them
 * itself, inside the transaction, so nothing personal outlives the account.
 */
/** The title a purged filer's tickets carry once their free text is erased. */
export const PURGED_TICKET_TITLE = "Removed with the reporter's account";

export async function purgeUserAccount(userId: string): Promise<void> {
  // FK-less cleanup BEFORE the cascade (inside the transaction). The
  // context store's namespace is ":"-joined — [userId, 'memory'] rows live
  // under "userId:memory"; a prefix match can only hit this user's
  // namespaces (UUIDs contain no ':').
  let supervisorChatIds: string[] = [];
  let chatIds: string[] = [];
  let projectIds: string[] = [];
  let documentIds: string[] = [];
  await prisma.$transaction(async (tx) => {
    await tx.userMemoryFact.deleteMany({ where: { userId } });
    // 2026-10-20: the fact value history (memory/fact-versions.ts) — FK-less like user_memory_facts.
    await tx.userMemoryFactVersion.deleteMany({ where: { userId } });
    await tx.contextStoreEntry.deleteMany({
      where: { namespacePath: { startsWith: `${userId}:` } },
    });
    const projects = (await (tx as any).crossModelProject?.findMany?.({ where: { userId }, select: { id: true } })) ?? [];
    projectIds = projects.map((p: { id: string }) => p.id);
    const docs = (await (tx as any).projectDocument?.findMany?.({ where: { project: { userId } }, select: { id: true } })) ?? [];
    documentIds = docs.map((d: { id: string }) => d.id);
    // 2026-10-23 (fs-durable-memory review): the store also keys rows by
    // CHAT id — the thread summary [chatId,'thread'] and a supervisor's
    // cold closed-row archive [chatId,'supervisor-archive'] (owner
    // directive text + evidence). The chats cascade below; their rows
    // would not. Exact namespace paths (primary-key lookups, chunked).
    const chats = await tx.crossModelChat.findMany({ where: { userId }, select: { id: true } });
    chatIds = chats.map((c) => c.id);
    await storeDeleteChatScoped(chatIds, tx as unknown as StoreDeleteClient);
    supervisorChatIds = (await tx.supervisorState.findMany({ where: { userId }, select: { chatId: true } })).map((r) => r.chatId);
    // Detach the account's tickets (they survive — see above) in ONE atomic
    // jsonb merge: the tombstone and userId = NULL land together, and a
    // concurrent context writer is never clobbered. Survival therefore does
    // not rest on the foreign key's ON DELETE rule alone.
    const tombstone = JSON.stringify({ purgedFiler: { purgedAt: new Date().toISOString() } });
    await tx.$executeRaw`UPDATE "user_feature_requests" SET "title" = ${PURGED_TICKET_TITLE}, "description" = '', "context" = ${tombstone}::jsonb, "userId" = NULL WHERE "userId" = ${userId}`;
    await tx.user.delete({ where: { id: userId } });
  }, ACCOUNT_PURGE_TX_OPTIONS);

  // Second pass AFTER the commit (fs-durable-memory re-review, 2026-10-23):
  // the in-tx sweep runs before the cascade, so a supervisor write whose
  // cold-archive puts land after it — and whose hot write still beats the
  // user delete — would leave rows behind. Past this point a supervisor
  // write fails on the chat FK and purges its own rows (upsertDoc).
  // Best-effort: the account is already gone.
  if (chatIds.length) {
    await storeDeleteChatScoped(chatIds).catch((err: any) => {
      logger.warn(`purgeUserAccount: post-commit chat-keyed store sweep failed: ${err?.message ?? err}`);
    });
  }

  // AGT-8: work-sync sources, items, ACLs and chunks cascade with the user;
  // the cached source principals (Redis, short TTL) go now. Best-effort.
  await import('../digby/work-sync/work-sync.service').then((m) => m.purgeForAccountDeletion(userId)).catch(() => {});

  // The supervisor ledger's memory mirror lives in the chat scope of
  // digby_memory (FK-less, outside Prisma's schema): cleared after the
  // commit, best-effort — a failure never un-deletes the account.
  if (supervisorChatIds.length) {
    try {
      const { memClear } = await import('../digby/memory/unified-memory.service');
      for (const id of supervisorChatIds) await memClear({ type: 'chat', id }).catch(() => {});
    } catch (err: any) {
      logger.warn(`purgeUserAccount: supervisor chat-scope memory cleanup failed: ${err?.message ?? err}`);
    }
  }

  // FK-less Knowledge Graph, procedural learnings, writing style, project
  // context-store rows, and document outlines cleanup (post-commit, best-effort).
  await import('../digby/memory/knowledge-graph.service')
    .then((m) => m.clearUserGraph(userId))
    .catch((err: any) => {
      logger.warn(`purgeUserAccount: knowledge-graph cleanup failed: ${err?.message ?? err}`);
    });
  try {
    const { storeDeleteNamespaces } = await import('../digby/memory/context-store');
    const extraNamespaces: string[][] = [
      ['procedural-learnings', 'user', userId],
      ['writing-style', 'user', userId],
      ...projectIds.flatMap((pid) => [
        [pid, 'context'],
        [pid, 'settings'],
        [pid, 'code-index'],
        [pid, 'coding-project'],
        ['procedural-learnings', 'project', pid],
      ]),
      ...documentIds.map((docId) => ['doc-outline', docId]),
    ];
    await storeDeleteNamespaces(extraNamespaces);
  } catch (err: any) {
    logger.warn(`purgeUserAccount: extra context-store cleanup failed: ${err?.message ?? err}`);
  }
}

export interface RegisterInput {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
  /** Phase 2 Cloud leg 1 item 5 — the client's ToS/AUP checkbox. */
  acceptedTerms?: boolean;
}

export interface LoginInput {
  email: string;
  password: string;
}

export class AuthService {
  async register(data: RegisterInput, req?: unknown) {
    // Normalize email to lowercase — prevents case-sensitive duplicates
    const normalizedEmail = data.email.toLowerCase().trim();

    // M1: mirror the signup denylist + reserved-domain + IP-frequency gate and
    // registration telemetry on the password-registration door (same order as
    // authenticateWithGoogle).
    try {
      const emailDenied = await isDenied({ email: normalizedEmail });
      if (emailDenied.denied) {
        if (req) recordRegistrationBlocked(req as any, 'denylist_email', normalizedEmail);
        throw new AppError(403, 'Access to this service is not available from your location or account.');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      /* fail open on denylist lookup errors */
    }

    const domain = normalizedEmail.split('@')[1] ?? '';
    const isConfiguredBootstrapEmail = selfhostAdminEmailFor(normalizedEmail);
    if (!isConfiguredBootstrapEmail && reservedSignupDomains().some((d) => domain === d)) {
      if (req) recordRegistrationBlocked(req as any, 'reserved_address', normalizedEmail);
      throw new AppError(403, 'This email address cannot be used to create an account.');
    }

    // Check if user already exists (case-insensitive for legacy accounts)
    let existingUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });
    if (!existingUser) {
      // Fallback: case-insensitive search for legacy accounts with mixed-case emails
      existingUser = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      });
    }

    if (existingUser) {
      if (req) recordRegistrationAttempt(req as any, normalizedEmail, 'already_exists');
      throw new AppError(400, 'User already exists');
    }

    // ToS/AUP acceptance (Phase 2 Cloud leg 1 item 5). Evaluated BEFORE the user
    // row exists so a policy refusal cannot leave an account behind. Recording is
    // unconditional when the client sent `acceptedTerms: true` (evidence must
    // exist even while enforcement is still OFF); refusing is policy-gated.
    const terms = await evaluateTermsAcceptance(data.acceptedTerms);
    if (!terms.allowed) {
      if (req) recordRegistrationAttempt(req as any, normalizedEmail, 'terms_refused');
      throw new AppError(400, terms.message ?? 'Terms acceptance is required');
    }

    let quotaReserved = false;
    if (req) {
      const quota = await reserveSignupQuota(req as any);
      if (!quota.allowed) {
        recordRegistrationBlocked(req as any, 'ip_frequency', normalizedEmail, quota.reason);
        throw new AppError(
          429,
          quota.reason === 'quota_unavailable'
            ? 'Registration is temporarily unavailable. Please try again shortly.'
            : 'Too many accounts created from your network. Please try again later.',
        );
      }
      quotaReserved = true;
    }

    // Hash password
    const hashedPassword = await hashPassword(data.password);

    // Self-host first-admin bootstrap (2026-10-20; hardened 2026-11-10; FAIL-
    // CLOSED 2026-11-11). The rule, in one place:
    //   • SELFHOST_ADMIN_EMAIL names the one address that may bootstrap; or
    //   • that variable is unset AND the operator opted in with
    //     SELFHOST_ADMIN_FIRST_SIGNUP=1 ⇒ the instance's very first account; or
    //   • neither ⇒ NOBODY is auto-promoted (the default; promote by hand).
    // An unset variable used to mean "any address", so on a published install —
    // Caddy on 0.0.0.0:8080, anonymous install — the first stranger to POST
    // /api/auth/register became ADMIN. That is the P0 this closes (independent
    // review 2026-11-11, PR #15 B1).
    // Promotion is ONE-TIME: only while the instance has no USABLE admin. The
    // count + create share one transaction under an advisory lock so two
    // concurrent registrations cannot both win.
    const bootstrapMode = selfhostAdminBootstrapMode();
    const bootstrapCandidate = selfhostAdminCandidateFor(normalizedEmail);
    const configuredAdminEmail = selfhostAdminEmailFor(normalizedEmail);

    // Create user and account — always store email as lowercase
    let created: { row: any; reason: BootstrapReason | null };
    try {
      created = await prisma.$transaction(async (tx) => {
        let promote = false;
        let reason: BootstrapReason | null = null;
        if (bootstrapCandidate) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;
          // USABLE admins only: a deactivated or soft-deleted ADMIN row cannot
          // administer anything, so counting it would leave this instance with no
          // way in (review 2026-11-11, M1 — same predicate as
          // account-security.service.countRemainingAdmins).
          if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) === 0) {
            // configured-email → only that address; first-signup → only the
            // instance's very first account.
            if (bootstrapMode === 'configured-email') {
              promote = configuredAdminEmail;
              if (promote) reason = 'configured-email';
            } else if (bootstrapMode === 'first-signup' && (await tx.user.count()) === 0) {
              promote = true;
              reason = 'first-signup';
            }
          }
        }

        const row = await tx.user.create({
          data: {
            email: normalizedEmail,
            password: hashedPassword,
            firstName: data.firstName,
            lastName: data.lastName,
            // AUTO-VERIFIED AT CREATION (owner directive 2026-11-07T06:40Z: "we dont
            // want to limit usage by email verfication at all … people need to freely
            // use digby.ai logged in or not"). Every NEW account is stamped verified
            // the same way the 94 grandfathered pre-existing accounts were backfilled,
            // so all 94 + every new signup share ONE posture. The verification gate
            // itself is a permanent no-op (org/email-verification.service.ts), so this
            // is belt AND braces: even a stale build that still consulted the setting
            // cannot block a new signup, and the "verify your email" prompt never
            // appears because the account is already verified.
            emailVerifiedAt: new Date(),
            ...(promote ? { role: 'ADMIN' as const } : {}),
            accounts: {
              create: {
                type: 'local',
                provider: 'email',
              },
            },
          },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            emailVerifiedAt: true,
            createdAt: true,
          },
        });
        return { row, reason };
      });
    } catch (err) {
      if (quotaReserved && req) void refundSignupQuota(req as any);
      throw err;
    }

    const user = created.row;
    if (req) {
      try { recordRegistrationAttempt(req as any, normalizedEmail, 'created'); } catch { /* telemetry best-effort */ }
    }

    // Every self-host promotion is logged with its actor and reason (review
    // 2026-11-11). Outside the transaction on purpose: the row is committed, so
    // a logging failure must not undo a signup — but silence would leave an
    // admin-granting event with no trail at all.
    if (created.reason) {
      logAdminBootstrap({ userId: user.id, email: user.email, reason: created.reason, actor: 'system' });
    }

    // Personal org (Phase 2 Cloud, todo ea95fa0b leg 1 item 2): every account
    // gets exactly one auto-created org + OWNER membership, so "signup with or
    // without a team" is ONE code path downstream. Deliberately NOT fatal: the
    // send guard self-heals a missing org lazily (org.service.ts), and refusing
    // a registration that otherwise succeeded over org bookkeeping would be the
    // worse failure. A throw here is logged, not surfaced.
    try {
      await ensurePersonalOrg(user.id, user.email, user.firstName);
    } catch (err: any) {
      logger.warn(`register: personal org creation failed for ${user.id} (send path will self-heal): ${err?.message ?? err}`);
    }

    // ToS/AUP acceptance recording (Phase 2 Cloud leg 1 item 5). Non-fatal like
    // the org above: a bookkeeping failure must not fail a registration that
    // otherwise succeeded. Only recorded when the client actually accepted —
    // terms.service decides that, and returns recorded:false otherwise, so this
    // never fabricates an acceptance timestamp.
    if (terms.recorded && terms.version) {
      await recordTermsAcceptance(user.id, terms.version);
    }

    // Email verification (Phase 2 Cloud leg 1 item 1) — NO LONGER ISSUED AT
    // SIGNUP (owner 2026-11-07T06:40Z). The account is created already verified
    // (see `emailVerifiedAt: new Date()` above), so mailing a "verify your
    // email" link would be a prompt with nothing left to do — exactly the
    // friction the owner's directive removes. `issueEmailVerification` stays
    // exported and is still reachable from the resend surface (a user who WANTS
    // to confirm an address, or an operator whose account predates the
    // backfill), and the one guard here is the verification state itself rather
    // than a hard-coded skip, so the export cannot silently drift out of use.
    // Non-fatal posture unchanged: nothing in this block may fail a signup.
    let verificationMailed = false;
    if (!user.emailVerifiedAt) {
      try {
        const issued = await issueEmailVerification(user.id, user.email);
        verificationMailed = issued.mailed;
      } catch (err: any) {
        logger.warn(`register: verification issue failed for ${user.id}: ${err?.message ?? err}`);
      }
    }

    // Generate tokens
    const accessToken = generateAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
    });

    const refreshToken = generateRefreshToken({
      userId: user.id,
      email: user.email,
      role: user.role,
    });

    // Store refresh token in database
    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      },
    });

    return {
      user,
      accessToken,
      refreshToken,
    };
  }

  async login(data: LoginInput) {
    // Normalize email to lowercase
    const normalizedEmail = data.email.toLowerCase().trim();

    // Per-ACCOUNT brute-force lockout (2026-11-17). The express-rate-limit gate
    // in app.ts is per-IP (20/15 min), so a botnet gets 20 guesses per IP
    // against one account. Count failures per account in Redis (shared across
    // replicas), short window, fail OPEN on a Redis outage — a lockout that
    // Per-account login cooldown + lockout gate (login-cooldown.ts). Runs before
    // any DB lookup or password work; fails open on Redis errors.
    const cooldown = loginCooldownDisabled() ? null : loginCooldownKeys(normalizedEmail);
    if (cooldown) await assertLoginNotCoolingDown(cooldown);

    // Find user (case-insensitive for legacy accounts with mixed-case emails)
    let user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });
    if (!user) {
      // Fallback: case-insensitive search for legacy accounts
      user = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      });
    }

    if (!user || !user.isActive) {
      if (cooldown) await recordLoginFailure(cooldown);
      throw new AppError(401, 'Invalid credentials');
    }

    // Verify password
    const isValidPassword = await comparePassword(data.password, user.password);

    if (!isValidPassword) {
      if (cooldown) await recordLoginFailure(cooldown);
      throw new AppError(401, 'Invalid credentials');
    }

    // A successful sign-in clears the account's failure window and cooldown.
    if (cooldown) await clearLoginFailures(cooldown);

    // Self-host first-admin bootstrap (2026-10-20; hardened 2026-11-10; FAIL-
    // CLOSED 2026-11-11). An already-registered SELFHOST_ADMIN_EMAIL account is
    // promoted at sign-in on a non-production instance — and, with the variable
    // unset, only the instance's sole user and only when the operator opted in
    // with SELFHOST_ADMIN_FIRST_SIGNUP=1. Never while a USABLE admin exists.
    // The count + update share one locked transaction (a failed promotion never
    // blocks the login; the setup page names the variable).
    if (user.role !== 'ADMIN' && selfhostAdminCandidateFor(user.email)) {
      const current = user;
      const mode = selfhostAdminBootstrapMode();
      let promotedReason: BootstrapReason | null = null;
      try {
        const outcome = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;
          if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) > 0) return { user: current, reason: null };
          // Same rule as register: a configured address matches directly; on the
          // first-signup opt-in only the instance's sole user may be promoted.
          const eligible = mode === 'configured-email'
            ? selfhostAdminEmailFor(current.email)
            : (await tx.user.count()) === 1;
          if (!eligible) return { user: current, reason: null };
          const row = await tx.user.update({ where: { id: current.id }, data: { role: 'ADMIN' } });
          const reason: BootstrapReason = mode === 'configured-email' ? 'configured-email' : 'sole-user';
          return { user: row, reason };
        });
        user = outcome.user;
        promotedReason = outcome.reason;
      } catch { /* promotion is best-effort; the setup page names the variable */ }

      // Audited with actor + reason (review 2026-11-11). The actor IS the
      // promoted account: they proved the password, so this is a
      // self-service promotion under the operator's env rule, not a silent grant.
      if (promotedReason) {
        logAdminBootstrap({ userId: user.id, email: user.email, reason: promotedReason, actor: user.id });
      }
    }

    return this.issueSession(user);
  }

  /**
   * Mint the access + refresh token pair for an authenticated user, store the
   * refresh token, and return the public user shape the login response carries.
   * Shared by the password login and directory (LDAP) sign-in so both issue the
   * identical session.
   */
  async issueSession(user: SessionUser) {
    // Generate tokens (carry Digby Kids flags so the client + middleware can
    // lock a child session down without an extra DB round-trip)
    const accessToken = generateAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      isChild: user.isChild,
      parentId: user.parentId,
    });

    const refreshToken = generateRefreshToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      isChild: user.isChild,
      parentId: user.parentId,
    });

    // Store refresh token
    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: refreshToken,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      },
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isChild: user.isChild,
        parentId: user.parentId,
        childAge: user.childAge,
      },
      accessToken,
      refreshToken,
    };
  }

  async refresh(token: string) {
    // Verify refresh token signature and claims before opening a transaction
    const payload = verifyRefreshToken(token);

    return prisma.$transaction(async (tx) => {
      const now = new Date();

      // Re-verify active, non-deleted user inside the transaction before
      // consuming and replacing credentials.
      const user = await tx.user.findUnique({
        where: { id: payload.userId },
      });

      if (!user || !user.isActive || user.deletedAt) {
        throw new AppError(401, 'User not found');
      }

      // Atomically consume the old refresh token inside the same transaction as
      // the replacement create.
      // deleteMany (not delete): when a concurrent refresh, logout, or
      // revokeAllUserAccess() removes the row, single-record delete threw
      // Prisma P2025 (logged as a 500 error). Requiring count > 0 turns that
      // race cleanly into an operational 401 (stale-session info, never 500),
      // and keeping deleteMany + create in one transaction preserves single-use
      // rotation and closes the delete-to-create revocation race window.
      const consumed = await tx.refreshToken.deleteMany({
        where: {
          token,
          userId: user.id,
          expiresAt: { gte: now },
        },
      });

      if (consumed.count === 0) {
        throw new AppError(401, 'Invalid refresh token');
      }

      // Generate new tokens only after the old token has been atomically consumed
      const accessToken = generateAccessToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        isChild: user.isChild,
        parentId: user.parentId,
      });

      const newRefreshToken = generateRefreshToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        isChild: user.isChild,
        parentId: user.parentId,
      });

      await tx.refreshToken.create({
        data: {
          userId: user.id,
          token: newRefreshToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      return {
        accessToken,
        refreshToken: newRefreshToken,
      };
    });
  }


  async logout(token: string) {
    // Delete refresh token from database
    await prisma.refreshToken.deleteMany({
      where: { token },
    });
  }

  /**
   * Delete an account permanently (App Store 5.1.1(v) / Play Data-deletion
   * — the mobile Settings screen's "Delete account" action, M2-prep).
   *
   * HARD DELETE (not the admin soft-delete): store review requires the data
   * to actually go. The User row's FKs cascade (no Restrict anywhere in the
   * schema; tickets are the SetNull exception below), so `user.delete` tears down chats →
   * messages, coding sessions → runs → events → receipts, refresh tokens,
   * push tokens, OAuth tokens, memory, projects, etc. in one Postgres
   * cascade. FK-less surfaces need MANUAL cleanup (they would otherwise
   * be orphaned): the memory-fact retrieval index (user_memory_facts + its
   * version history), the context store's user-scoped namespace ([userId, …]
   * rows in "store"), its CHAT-keyed rows of the user's chats (thread summary
   * + supervisor cold archive — 2026-10-23) and, after the commit, the
   * chat-scope memory mirror of the user's supervisor chats.
   *
   * Tickets and reports (user_feature_requests.userId, ON DELETE SET NULL)
   * survive as ANONYMIZED records: purgeUserAccount detaches them and erases
   * their title, description and context, keeping only type, status,
   * priority, timestamps and the operator's adminNote. Message feedback
   * (message_feedback.userId) is SetNull-or-nullable by design.
   *
   * Access tokens are stateless JWTs (15-min TTL): hard-deleting the user
   * kills every refresh immediately; a live access token can survive up to
   * its TTL, which the store reviewers accept as standard JWT practice.
   * Password re-auth closes the drive-by window: a stolen bearer token
   * alone cannot delete the account.
   */
  async deleteAccount(userId: string, data: DeleteAccountInput) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true, email: true, deletedAt: true },
    });

    if (!user) {
      // Already gone (double-tap on the confirm dialog) — idempotent success.
      return { deleted: true };
    }

    const isValidPassword = await comparePassword(data.password, user.password);
    if (!isValidPassword) {
      throw new AppError(401, 'Invalid credentials');
    }

    await purgeUserAccount(userId);

    logger.info(`User account deleted: ${user.email}`);

    return { deleted: true };
  }

  /**
   * Change the signed-in user's password (2026-10-12; after the 2026-10-11
   * security incident, signed-in users had no way to do this).
   *
   * Re-auths with the current password and hashes the new one exactly like
   * register (utils/password, bcrypt cost 10). Then ONE transaction writes the
   * hash, deletes EVERY refresh-token row of the user (all devices, the
   * caller's old one included) and stores a freshly minted refresh token for
   * the caller. The controller hands the new pair back the way login does, so
   * the tab that changed the password stays signed in. Access tokens are
   * stateless JWTs: the password-change cutoff (./password-change-cutoff)
   * makes the auth middlewares reject every access token issued before now.
   *
   * Refusals: a Digby Kids child account (the parent sets its password via
   * PATCH /crossmodel/children/:id) → 403; an account with no password hash →
   * 400; a wrong current password → 400, NOT 401, because the web client's
   * axios interceptor treats a 401 as an expired session and would refresh
   * and retry. Never logs a password or a hash.
   */
  async changePassword(userId: string, data: ChangePasswordInput): Promise<ChangePasswordResult> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        password: true,
        isActive: true,
        deletedAt: true,
        isChild: true,
        parentId: true,
      },
    });

    if (!user || !user.isActive || user.deletedAt) {
      throw new AppError(401, 'Unauthorized');
    }
    if (user.isChild) {
      throw new AppError(403, "A child account's password is set by the parent, who can change it under Account → Kids.");
    }
    if (!user.password) {
      throw new AppError(400, 'This account has no password set, so there is no password to change.');
    }

    const isValidPassword = await comparePassword(data.currentPassword, user.password);
    if (!isValidPassword) {
      throw new AppError(400, 'Current password is incorrect');
    }

    const hashedPassword = await hashPassword(data.newPassword);

    // The cutoff is taken BEFORE the caller's new tokens are minted, so their
    // iat is ≥ the cutoff and they pass; every older access token fails.
    const cutoffSec = Math.floor(Date.now() / 1000);
    const tokenPayload = {
      userId: user.id,
      email: user.email,
      role: user.role,
      isChild: user.isChild,
      parentId: user.parentId,
    };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    const [, revoked] = await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { password: hashedPassword } }),
      prisma.refreshToken.deleteMany({ where: { userId: user.id } }),
      prisma.refreshToken.create({
        data: {
          userId: user.id,
          token: refreshToken,
          expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        },
      }),
    ]);
    const refreshTokensRevoked = typeof revoked?.count === 'number' ? revoked.count : 0;

    const accessTokensCutOff = await recordPasswordChangeCutoff(user.id, cutoffSec);
    const userIdHash = createHash('sha256').update(user.id).digest('hex').slice(0, 16);
    if (accessTokensCutOff) {
      logger.info(`Password changed: user ${userIdHash}; ${refreshTokensRevoked} refresh token(s) revoked, older access tokens cut off`);
    } else {
      logger.warn(`Password changed: user ${userIdHash}; ${refreshTokensRevoked} refresh token(s) revoked, but the access-token cutoff did not reach Redis (other devices keep their access token until it expires)`);
    }

    // One loop_metrics row (the auth_login_failed pattern). The dynamic import
    // keeps this service import-light; it never throws.
    void import('../digby/platform/loop-metrics.service')
      .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) => recordLoopMetric({
        kind: LOOP_METRIC_KINDS.AUTH_PASSWORD_CHANGED,
        meta: { userIdHash, refreshTokensRevoked, accessCutoff: accessTokensCutOff },
      }))
      .catch(() => undefined);

    return { accessToken, refreshToken, refreshTokensRevoked, accessTokensCutOff };
  }

  async authenticateWithGoogle(data: { email: string; emailVerified?: boolean; firstName?: string; lastName?: string; avatar?: string }, req?: unknown) {
    if (data.emailVerified !== true) {
      throw new AppError(403, 'Google account email must be verified to sign in.');
    }
    const normalizedEmail = typeof data.email === 'string' ? data.email.toLowerCase().trim() : '';
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      throw new AppError(400, 'A valid email address is required.');
    }

    const emailDenied = await isDenied({ email: normalizedEmail });
    if (emailDenied.denied) {
      if (req) recordRegistrationBlocked(req as any, 'denylist_email', normalizedEmail);
      throw new AppError(403, 'Access to this service is not available from your location or account.');
    }

    let existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!existingUser) {
      existingUser = await prisma.user.findFirst({ where: { email: { equals: normalizedEmail, mode: 'insensitive' } } });
    }
    if (existingUser) {
      if (!existingUser.isActive || existingUser.deletedAt) {
        throw new AppError(403, 'This account is no longer active.');
      }
      if (existingUser.isChild) {
        throw new AppError(403, 'Child accounts cannot sign in with Google.');
      }
      const accountDenied = await isDenied({ userId: existingUser.id, email: existingUser.email });
      if (accountDenied.denied) {
        throw new AppError(403, 'Access to this service is not available from your location or account.');
      }
      if (!existingUser.emailVerifiedAt) {
        try {
          existingUser = await prisma.user.update({
            where: { id: existingUser.id },
            data: { emailVerifiedAt: new Date() },
          });
        } catch { /* best-effort */ }
      }
      // M2: Google sign-in follows the EXACT same one-time advisory-locked
      // bootstrap rule + audit trail as password login — never re-promoting a
      // demoted account while another usable ADMIN exists.
      if (existingUser.role !== 'ADMIN' && selfhostAdminCandidateFor(existingUser.email)) {
        const current = existingUser;
        const mode = selfhostAdminBootstrapMode();
        let promotedReason: BootstrapReason | null = null;
        try {
          const outcome = await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;
            if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) > 0) return { user: current, reason: null };
            const eligible = mode === 'configured-email'
              ? selfhostAdminEmailFor(current.email)
              : (await tx.user.count()) === 1;
            if (!eligible) return { user: current, reason: null };
            const row = await tx.user.update({ where: { id: current.id }, data: { role: 'ADMIN' } });
            const reason: BootstrapReason = mode === 'configured-email' ? 'configured-email' : 'sole-user';
            return { user: row, reason };
          });
          existingUser = outcome.user;
          promotedReason = outcome.reason;
        } catch { /* promotion is best-effort */ }
        if (promotedReason) {
          logAdminBootstrap({ userId: existingUser.id, email: existingUser.email, reason: promotedReason, actor: existingUser.id });
        }
      }
      const tokenPayload = {
        userId: existingUser.id,
        email: existingUser.email,
        role: existingUser.role,
        isChild: existingUser.isChild,
        parentId: existingUser.parentId,
      };
      const accessToken = generateAccessToken(tokenPayload);
      const refreshToken = generateRefreshToken(tokenPayload);
      await prisma.refreshToken.create({
        data: { userId: existingUser.id, token: refreshToken, expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS) },
      });
      return {
        user: {
          id: existingUser.id,
          email: existingUser.email,
          firstName: existingUser.firstName,
          lastName: existingUser.lastName,
          role: existingUser.role,
          isChild: existingUser.isChild,
          parentId: existingUser.parentId,
          childAge: existingUser.childAge,
        },
        accessToken,
        refreshToken,
        created: false,
      };
    }

    const domain = normalizedEmail.split('@')[1] ?? '';
    const isSelfhostBootstrapEmail = selfhostAdminEmailFor(normalizedEmail);
    if (!isSelfhostBootstrapEmail && reservedSignupDomains().some((d) => domain === d)) {
      if (req) recordRegistrationBlocked(req as any, 'reserved_address', normalizedEmail);
      throw new AppError(403, 'This email address cannot be used to create an account.');
    }

    if (req) {
      const quota = await reserveSignupQuota(req as any);
      if (!quota.allowed) {
        recordRegistrationBlocked(req as any, 'ip_frequency', normalizedEmail, quota.reason);
        throw new AppError(
          429,
          quota.reason === 'quota_unavailable'
            ? 'Registration is temporarily unavailable. Please try again shortly.'
            : 'Too many accounts created from your network. Please try again later.',
        );
      }
    }

    const hashedPassword = await hashPassword(randomBytes(32).toString('hex'));
    const bootstrapMode = selfhostAdminBootstrapMode();
    const bootstrapCandidate = selfhostAdminCandidateFor(normalizedEmail);
    let user: any;
    let createdBootstrapReason: BootstrapReason | null = null;
    try {
      // M2: one-time advisory-locked bootstrap check inside the creation transaction.
      const created = await prisma.$transaction(async (tx) => {
        let promote = false;
        let reason: BootstrapReason | null = null;
        if (bootstrapCandidate) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;
          if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) === 0) {
            if (bootstrapMode === 'configured-email') {
              promote = isSelfhostBootstrapEmail;
              if (promote) reason = 'configured-email';
            } else if (bootstrapMode === 'first-signup' && (await tx.user.count()) === 0) {
              promote = true;
              reason = 'first-signup';
            }
          }
        }
        const row = await tx.user.create({
          data: {
            email: normalizedEmail,
            password: hashedPassword,
            firstName: data.firstName?.trim() || undefined,
            lastName: data.lastName?.trim() || undefined,
            avatar: data.avatar?.trim() || undefined,
            emailVerifiedAt: new Date(),
            ...(promote ? { role: 'ADMIN' as const } : {}),
            accounts: { create: { type: 'google', provider: 'google' } },
          },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            emailVerifiedAt: true,
            isChild: true,
            parentId: true,
            childAge: true,
            createdAt: true,
          },
        });
        return { row, reason };
      });
      user = created.row;
      createdBootstrapReason = created.reason;
    } catch (err) {
      if (req) void refundSignupQuota(req as any);
      throw err;
    }
    if (createdBootstrapReason) {
      logAdminBootstrap({ userId: user.id, email: user.email, reason: createdBootstrapReason, actor: 'system' });
    }
    if (req) {
      try { recordRegistrationAttempt(req as any, normalizedEmail, 'created'); } catch { /* telemetry best-effort */ }
    }
    try {
      await ensurePersonalOrg(user.id, user.email, user.firstName);
    } catch (err: any) {
      logger.warn(`google-signin: personal org creation failed for ${user.id}: ${err?.message ?? err}`);
    }
    const tokenPayload = {
      userId: user.id,
      email: user.email,
      role: user.role,
      isChild: user.isChild,
      parentId: user.parentId,
    };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);
    await prisma.refreshToken.create({
      data: { userId: user.id, token: refreshToken, expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS) },
    });
    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isChild: user.isChild,
        parentId: user.parentId,
        childAge: user.childAge,
      },
      accessToken,
      refreshToken,
      created: true,
    };
  }

  /**
   * Best-effort one-time promotion check for an already-signed-in user whose
   * operator just configured `SELFHOST_ADMIN_EMAIL` (or `SELFHOST_ADMIN_FIRST_SIGNUP`)
   * and restarted the server — eliminates the confusing "log out and log back in"
   * dance on fresh self-hosted installs while keeping the exact same fail-closed,
   * advisory-locked `USABLE_ADMIN_WHERE === 0` invariant as `login()`.
   */
  async trySelfhostAdminBootstrapForUser(userId: string) {
    const mode = selfhostAdminBootstrapMode();
    if (mode === 'off') return null;

    let promoted: { id: string; email: string; role: 'ADMIN' | 'USER' } | null = null;
    let promotedReason: BootstrapReason | null = null;
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;
        if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) > 0) return null;
        const current = await tx.user.findUnique({ where: { id: userId } });
        if (!current || !current.isActive || current.deletedAt || current.isChild || current.role === 'ADMIN') {
          return null;
        }
        const eligible = mode === 'configured-email'
          ? selfhostAdminEmailFor(current.email)
          : (await tx.user.count()) === 1;
        if (!eligible) return null;
        const row = await tx.user.update({
          where: { id: current.id },
          data: { role: 'ADMIN' },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            role: true,
            avatar: true,
            createdAt: true,
            isChild: true,
            parentId: true,
            childAge: true,
          },
        });
        const reason: BootstrapReason = mode === 'configured-email' ? 'configured-email' : 'sole-user';
        return { user: row, reason };
      });
      if (outcome) {
        promoted = outcome.user;
        promotedReason = outcome.reason;
      }
      if (promoted && promotedReason) {
        logAdminBootstrap({ userId: promoted.id, email: promoted.email, reason: promotedReason, actor: promoted.id });
      }
      return outcome?.user ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Claim the first Administrator seat on a freshly unpacked self-hosted
   * instance using the one-time Setup Code printed in the server startup logs.
   *
   * Fail-closed invariants:
   *   - Refused on production (`isProdInstance()`).
   *   - Refused for child accounts or inactive/deleted users.
   *   - Runs under `pg_advisory_xact_lock` so two callers cannot both win.
   *   - Refused (`409`) once ANY usable admin exists.
   *   - Constant-time SHA-256 verification against `system_settings`; deletes
   *     the hash atomically on success so the code is strictly single-use.
   *   - Returns a fresh `issueSession()` token pair with `role: 'ADMIN'` so
   *     the browser immediately enters `/setup` with zero logout/login dance.
   */
  async claimFirstAdmin(userId: string, rawCode: string) {
    if (isProdInstance()) {
      throw new AppError(403, 'First-admin claim is only available on self-hosted instances.');
    }
    if (!rawCode || !rawCode.trim()) {
      throw new AppError(400, 'Setup code is required.');
    }

    const promoted = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SELFHOST_ADMIN_BOOTSTRAP_LOCK_KEY}::bigint)`;

      const current = await tx.user.findUnique({ where: { id: userId } });
      if (!current || !current.isActive || current.deletedAt) {
        throw new AppError(401, 'User not found');
      }
      if (current.isChild) {
        throw new AppError(403, 'Child accounts cannot claim administrator access.');
      }

      if ((await tx.user.count({ where: USABLE_ADMIN_WHERE })) > 0) {
        await tx.systemSetting.deleteMany({ where: { key: SETUP_CLAIM_SETTING_KEY } });
        throw new AppError(409, 'An administrator already exists on this instance.');
      }

      const setting = await tx.systemSetting.findUnique({
        where: { key: SETUP_CLAIM_SETTING_KEY },
      });
      if (!setting?.value || !verifySetupClaimHash(rawCode, setting.value)) {
        throw new AppError(
          403,
          'Invalid setup code. Check your server startup logs for the latest one-time Setup code.',
        );
      }

      const updated = await tx.user.update({
        where: { id: current.id },
        data: { role: 'ADMIN' },
      });
      await tx.systemSetting.deleteMany({ where: { key: SETUP_CLAIM_SETTING_KEY } });
      return updated;
    });

    logAdminBootstrap({
      userId: promoted.id,
      email: promoted.email,
      reason: 'setup-code',
      actor: promoted.id,
    });

    return this.issueSession(promoted);
  }

  async me(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        avatar: true,
        createdAt: true,
        isChild: true,
        parentId: true,
        childAge: true,
      },
    });

    if (!user) {
      throw new AppError(404, 'User not found');
    }

    return user;
  }
}

export default new AuthService();
