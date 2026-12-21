/**
 * AUDIT LEDGER — the append-only, per-tenant security event stream
 * (Phase 3 Enterprise audit-log export, todo 39002154).
 *
 * ── WHAT THIS IS, AND WHAT IT IS NOT ────────────────────────────────────────
 * This is not a debug logger and it does not replace `logger.info`. `logger` is
 * for operators reading a stream nobody retains; THIS is for a customer's SIEM
 * and a compliance auditor, which means three properties the logger never
 * promised:
 *
 *   1. IMMUTABLE. Rows are protected by a database trigger that rejects UPDATE
 *      and DELETE (see the migration). "We never call update" is a convention,
 *      and conventions lose to the first script, support query or migration
 *      nobody predicted. An audit trail whose rows can be edited is a log, not
 *      evidence.
 *   2. TENANT-SCOPED. Every row names exactly one organizationId and no query
 *      path crosses tenants. Reads go through the same 404-not-403 gate as the
 *      rest of the org family, so one tenant's stream is not even an existence
 *      oracle for another's.
 *   3. DELIVERABLE. When a tenant configures a SIEM sink, the delivery row is
 *      enqueued IN THE SAME TRANSACTION as the event, so "the ledger says it
 *      happened" and "the customer was told" cannot drift apart.
 *
 * ── FAILURE POSTURE: THIS MODULE NEVER BREAKS THE ACTION IT OBSERVES ───────
 * Recording an audit event is a SIDE EFFECT of a security-relevant act. If the
 * ledger write fails, the honest options are (a) fail the user's action or
 * (b) complete the action and lose the record. This module chooses (b) — and
 * says so loudly. Rationale: the alternative turns an audit-table problem into
 * a total outage of role changes, SSO login and provisioning, i.e. it lets a
 * broken audit table take the product down. The loss is NOT silent: every
 * failure is logged at error level with the event that was dropped, so a
 * monitoring rule can alert on it (and a `sink` category event records the
 * export channel's own health). Callers that need the stronger guarantee can
 * pass `required: true` — see the option's comment.
 *
 * ── WHY ALMOST EVERY CALLER *AWAITS* IT ANYWAY ─────────────────────────────
 * Awaited, not fire-and-forget: an un-awaited promise in a request handler can
 * outlive the response, and more importantly it makes ordering untestable and
 * hides the failure from the test that asserts capture. The cost is one indexed
 * INSERT on paths that are already writing (role change, token mint, login).
 */

import { randomUUID } from 'crypto';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';

// ── Taxonomy ────────────────────────────────────────────────────────────────

/**
 * Coarse family, for filtering and for the console's grouping.
 *
 * `authz` is deliberately separate from `auth`: auth is "did this identity
 * prove who it is", authz is "was this identity allowed to do that". A SIEM rule
 * usually alerts on them very differently (one is a login-failure burst, the
 * other is a privilege-probing pattern).
 */
export const AUDIT_CATEGORIES = ['auth', 'sso', 'scim', 'member', 'authz', 'billing', 'sink', 'licence', 'branding', 'instance'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

/**
 * Every action this build emits.
 *
 * DOTTED AND STABLE. A customer's detection rule keys on these strings, so
 * renaming one silently breaks their alerting — treat this list as a public
 * contract and ADD rather than rename. The test file pins the set so an
 * accidental edit is caught here rather than in a customer's SIEM.
 */
export const AUDIT_ACTIONS = [
  // ── SSO / federated identity (todo 3ad2b010 surface) ──
  'sso.login.succeeded',
  'sso.login.failed',
  'sso.jit.provisioned',
  'sso.idp.configured',
  'sso.idp.removed',
  // ── SCIM provisioning (todo 76113a98 surface) ──
  'scim.token.minted',
  'scim.token.rotated',
  'scim.token.revoked',
  'scim.user.created',
  'scim.user.updated',
  'scim.user.deprovisioned',
  'scim.user.reactivated',
  'scim.group.created',
  'scim.group.updated',
  'scim.group.deleted',
  // ── Membership (todo c45f065e surface) ──
  'member.invited',
  'member.reactivated',
  'member.role.changed',
  'member.removed',
  // ── Authorization refusals ──
  'authz.tenant.denied',
  'authz.capability.denied',
  // ── The export channel's own lifecycle ──
  'sink.configured',
  'sink.removed',
  'sink.delivery.failed',
  'sink.delivery.recovered',
  'audit.retention.pruned',
  'audit.retention.changed',
  // ── Enterprise licence lifecycle (todo 0c7fedb5) ──
  // Installing a licence decides which enterprise surfaces the tenant may
  // configure at all, and binds the company commercially — so these sit in the
  // critical class beside sso.idp.configured, not in the operational class.
  'licence.installed',
  'licence.replaced',
  'licence.removed',
  'licence.seat.limit_reached',
  'licence.entitlement.denied',
  // ── Per-organization white-label branding (todo 9a19e00a) ──
  // The tenant's visual identity. `activated` is the one that matters: it is the
  // moment a logo starts appearing on the LOGIN surface, so it is the shape of a
  // credential-phishing setup as well as of a legitimate rebrand. `upload.rejected`
  // is the refusal class — nothing changed, but somebody tried to put a file in
  // front of the org's users and the validator said no.
  'branding.revision.created',
  'branding.assets.updated',
  'branding.activated',
  'branding.rolled_back',
  'branding.revision.deleted',
  'branding.upload.rejected',
  'branding.entitlement.denied',
  // ── Edge ↔ cloud pairing (todo 257adaa4) ──
  // Pairing a MACHINE to a tenant is a privilege change: the resulting `dgi_`
  // token can proxy admin API calls down the tunnel and push messages into this
  // instance's chats. `paired` is therefore the sibling of `member.invited`, and
  // `revoked` is the sibling of `member.removed` — a reviewer asking "who
  // connected this edge, and when did we cut it off" gets an answer from the
  // ledger instead of from a log grepx. `revoked` is also emitted for the edge's
  // own self-revoke, so an attacker who unlinks to cover their tracks leaves a
  // row rather than erasing one.
  'instance.paired',
  'instance.revoked',
  // ── Admin account security controls (goal 6c5459d9, 2026-11-08) ──
  // Switching an account OFF is the sibling of `member.removed`: it takes away a
  // person's access to everything the tenant holds. `reactivated` is the
  // deliberate undo, and `password_reset` is the credential-takeover path — an
  // admin can impersonate the account by setting a password the user does not
  // know, so it is recorded whether or not the reset was requested by the user.
  'account.deactivated',
  'account.reactivated',
  'account.password_reset',
  // ── Durable security denylist (goal 6c5459d9, todo 055b00d4, 2026-11-09) ──
  // The instance-level sibling of `account.deactivated`: a ban removes a
  // subject's access. It is a SEPARATE action pair rather than folded into the
  // account ones because a ban reaches subjects with no account at all — an IP,
  // a CIDR, a guest session — and an incident review has to be able to
  // enumerate bans without filtering every deactivation out.
  //
  // `unbanned` is emitted for the LIFT, not just the ban: the ban row is kept
  // (soft revoke), but "who let this address back in, and why" is exactly the
  // question a review asks after an incident, and it must not depend on the
  // attacker's own unblock surviving in the denylist table alone.
  'security.denylist.banned',
  'security.denylist.unbanned',
  // ── Directory (LDAP / Active Directory) sign-in (roadmap SEC-7) ──
  // The instance-level sibling of the sso.* family: the operator's directory,
  // configured by env, authenticates the person. `jit.provisioned` and
  // `account.linked` are the moments a directory entry gains a Digby account;
  // `admin.granted` / `admin.revoked` are LDAP_ADMIN_GROUP_DN moving the
  // instance ADMIN role. Recorded in the signed-in user's default org ledger.
  'ldap.login.succeeded',
  'ldap.jit.provisioned',
  'ldap.account.linked',
  'ldap.admin.granted',
  'ldap.admin.revoked',
  // ── Enterprise Spend Budgets & Org DLP Policy (SOTA Phase 2B / 2C) ──
  'billing.spend_budget.updated',
  'billing.spend_budget.threshold_crossed',
  'org.dlp_policy.updated',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * Severity, and the rule that decides it.
 *
 * `critical` is the PRIVILEGE-CHANGE class — the acts that can widen who has
 * access to a tenant (granting a role, minting a credential, deprovisioning,
 * removing someone). `warn` is the REFUSAL class: nothing changed, but somebody
 * asked for something they may not have, which is the shape of an attack.
 * Everything else is `info`. A security team alerts on warn+critical, so this
 * mapping is the difference between a useful signal and an unreadable stream.
 */
export type AuditSeverity = 'info' | 'warn' | 'critical';

const CRITICAL_ACTIONS = new Set<string>([
  'sso.jit.provisioned',
  'sso.idp.configured',
  'sso.idp.removed',
  'scim.token.minted',
  'scim.token.rotated',
  'scim.token.revoked',
  'scim.user.created',
  'scim.user.deprovisioned',
  'scim.user.reactivated',
  'member.invited',
  'member.reactivated',
  'member.role.changed',
  'member.removed',
  // Licence lifecycle (todo 0c7fedb5): installing or swapping a licence changes
  // which enterprise surfaces the tenant may configure and binds the company
  // commercially — the same weight as repointing an IdP.
  'licence.installed',
  'licence.replaced',
  'licence.removed',
  // Branding activation (9a19e00a): this is the act that changes what the LOGIN
  // page looks like to every member of the tenant, which is simultaneously the
  // legitimate rebrand path and the shape of a credential-phishing setup. The
  // ledger records the actor and the asset sha256, so an incident review can
  // identify the exact bytes that were served.
  'branding.activated',
  // Pairing a MACHINE to a tenant (todo 257adaa4) is the same weight as inviting
  // a member: the resulting `dgi_` token can proxy admin API calls down the
  // tunnel and push messages into this instance's chats, and `revoked` is the
  // cut-off that a security review needs to see happened.
  'instance.paired',
  'instance.revoked',
  // Admin account security controls (goal 6c5459d9): deactivation removes a
  // person's access to everything the tenant holds; reactivation restores it;
  // a password RESET is the credential-takeover path — an admin setting a
  // password the user does not know could impersonate them, so all three are
  // privilege-change events a security review must be able to enumerate.
  'account.deactivated',
  'account.reactivated',
  'account.password_reset',
  // Durable security denylist (goal 6c5459d9): a ban takes access away from a
  // subject that may have no account at all, and a lift RESTORES access a
  // security decision had removed. Both are privilege-change acts, so both are
  // critical — a security team alerting on critical must see the lift too, not
  // only the ban.
  'security.denylist.banned',
  'security.denylist.unbanned',
  // Directory sign-in (SEC-7): an account created or adopted by a directory
  // login, and the directory moving the ADMIN role, are privilege changes.
  'ldap.jit.provisioned',
  'ldap.account.linked',
  'ldap.admin.granted',
  'ldap.admin.revoked',
  'billing.spend_budget.updated',
  'org.dlp_policy.updated',
]);

const WARN_ACTIONS = new Set<string>([
  'sso.login.failed',
  'authz.tenant.denied',
  'authz.capability.denied',
  'sink.delivery.failed',
  // Refusals: nothing changed, but somebody asked for something the contract does
  // not cover — the shape of an over-provisioning mistake or a bypass attempt.
  'licence.seat.limit_reached',
  'licence.entitlement.denied',
  // Refusals: an upload the validator refused, or a tenant whose licence does not
  // cover white-label. Nothing changed, but somebody asked for something they may
  // not have — the same class as a capability refusal.
  'branding.upload.rejected',
  'branding.entitlement.denied',
  'billing.spend_budget.threshold_crossed',
]);

/** The severity an action carries unless a caller overrides it explicitly. */
export function severityForAction(action: string): AuditSeverity {
  if (CRITICAL_ACTIONS.has(action)) return 'critical';
  if (WARN_ACTIONS.has(action)) return 'warn';
  return 'info';
}

// ── Redaction ───────────────────────────────────────────────────────────────

/**
 * Keys whose VALUE must never reach the ledger. Matched case-insensitively as a
 * substring, so `clientSecret`, `tokenHash`, `api_key`, `Authorization` and
 * `x-api-key` all match without enumerating spellings.
 *
 * WHY THIS RUNS ON WRITE AND NOT ON READ: a secret that reached the table has
 * already leaked — the point of redacting at write is that there is no window,
 * no backup copy and no replica that ever contained it. The same reason the SCIM
 * token hash is stored instead of the token.
 */
const SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|credential|authorization|api[-_]?key|private[-_]?key|client[-_]?secret|cookie|session)/i;

/** Depth cap: detail is metadata, not a document. Prevents a recursive write. */
const MAX_DETAIL_DEPTH = 4;

/** Per-string cap, so one field cannot become a payload dump. */
const MAX_STRING_LEN = 512;

/**
 * Strip credential-shaped values out of an arbitrary detail object.
 *
 * Returns a NEW value; never mutates the caller's object (a caller that reuses
 * its detail for a response must not find its own fields redacted).
 *
 * Arrays are walked, non-plain values are passed through after JSON-safe
 * coercion, and depth/length are bounded so a pathological input cannot turn one
 * audit write into an outage.
 */
export function sanitizeAuditDetail(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (depth >= MAX_DETAIL_DEPTH) return '[truncated]';

  if (typeof value === 'string') {
    return value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}…[truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    // Cap the array too — a 100k-element array is not "detail".
    return value.slice(0, 50).map((v) => sanitizeAuditDetail(v, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_PATTERN.test(key) ? '[redacted]' : sanitizeAuditDetail(val, depth + 1);
    }
    return out;
  }
  // Functions, symbols — not representable, and not worth a crash.
  return '[unsupported]';
}

// ── Record ──────────────────────────────────────────────────────────────────

export interface AuditActor {
  /** The human who acted, when a human acted. Soft reference (no FK). */
  userId?: string | null;
  /** user | scim_token | system. Answers "who" when there is no human. */
  type?: 'user' | 'scim_token' | 'system';
  /**
   * A non-identifying label for a machine actor ("Okta production",
   * "scim_ab12cd34…"). NEVER a secret, and it passes through the same
   * redaction as detail on the way in.
   */
  label?: string | null;
}

export interface AuditTarget {
  type?: string | null;
  id?: string | null;
}

export interface RecordAuditEventInput {
  organizationId: string;
  action: AuditAction | string;
  category: AuditCategory;
  severity?: AuditSeverity;
  actor?: AuditActor;
  target?: AuditTarget;
  /** Content-free structured detail. Sanitized before it can reach a row. */
  detail?: Record<string, unknown> | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Defaults to now; supplied explicitly by a replay path. */
  occurredAt?: Date;
  /**
   * When true, a ledger write failure is THROWN to the caller instead of
   * swallowed. Use it only where the event IS the deliverable (the retention
   * sweep's own record) — for an ordinary user action the default is correct,
   * because failing a role change because the audit insert failed trades a
   * missing record for a broken product.
   */
  required?: boolean;
}

/** A payload shape a receiver can depend on. Versioned so it can evolve. */
export interface AuditEventRecord {
  id: string;
  organizationId: string;
  occurredAt: string;
  action: string;
  category: string;
  severity: string;
  actorUserId: string | null;
  actorType: string;
  actorLabel: string | null;
  targetType: string | null;
  targetId: string | null;
  detail: unknown;
}

/**
 * Append one event to a tenant's ledger, and enqueue its delivery if the tenant
 * has a sink configured.
 *
 * THE ID IS GENERATED HERE, not by the database, for one reason: the delivery
 * payload must be built and signed from the SAME row that gets inserted, and
 * generating it up front is what lets the event + delivery land in one
 * transaction with no read-back.
 */
export async function recordAuditEvent(input: RecordAuditEventInput): Promise<void> {
  const occurredAt = input.occurredAt ?? new Date();

  try {
    // ── Inert by default ──
    // The sink lookup happens FIRST, because it decides whether this write needs
    // a transaction at all. With no sink (the overwhelmingly common case) an
    // event is a single INSERT: no delivery row, no retry machinery, and
    // crucially no network — the export module costs an unconfigured tenant
    // nothing but one indexed insert.
    const sink = await prisma.auditSink.findUnique({
      where: { organizationId: input.organizationId },
      select: { id: true, enabled: true },
    });

    const eventId = randomUUID();
    const sanitizedDetail = input.detail ? sanitizeAuditDetail(input.detail) : null;

    const data = {
      id: eventId,
      organizationId: input.organizationId,
      occurredAt,
      action: input.action,
      category: input.category,
      severity: input.severity ?? severityForAction(input.action),
      actorUserId: input.actor?.userId ?? null,
      actorType: input.actor?.type ?? 'user',
      actorLabel: input.actor?.label ? String(sanitizeAuditDetail(input.actor.label)) : null,
      targetType: input.target?.type ?? null,
      targetId: input.target?.id ?? null,
      detail: sanitizedDetail as never,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    };

    if (sink?.enabled) {
      // The signed body is snapshotted at enqueue: a retry must replay exactly
      // what was committed, never re-render something that could differ.
      const payload: AuditEventRecord = {
        id: eventId,
        organizationId: input.organizationId,
        occurredAt: occurredAt.toISOString(),
        action: data.action,
        category: data.category,
        severity: data.severity,
        actorUserId: data.actorUserId,
        actorType: data.actorType,
        actorLabel: data.actorLabel,
        targetType: data.targetType,
        targetId: data.targetId,
        detail: sanitizedDetail,
      };
      // ONE transaction: either the ledger records it AND the customer is queued
      // to be told, or neither happens. A crash between them would otherwise let
      // the ledger and the customer's copy disagree permanently.
      await prisma.$transaction([
        prisma.auditEvent.create({ data }),
        prisma.auditDelivery.create({
          data: {
            sinkId: sink.id,
            eventId,
            organizationId: input.organizationId,
            payload: payload as never,
          },
        }),
      ]);
      return;
    }

    await prisma.auditEvent.create({ data });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Loud, and with enough shape to alert on: which event, which tenant, why.
    // Deliberately NOT the detail (it may be the thing that made the write fail).
    logger.error('audit: failed to record event — the primary action was NOT failed', {
      source: 'audit',
      organizationId: input.organizationId,
      action: input.action,
      category: input.category,
      error: message,
    });
    if (input.required) throw err;
  }
}

/**
 * Best-effort extraction of client context for an audit row.
 *
 * Kept here (rather than each caller reaching into express) so every emit site
 * records the same fields. `x-forwarded-for` is taken as the FIRST hop because
 * the app sits behind a proxy — and truncated to the address, since a header a
 * client controls is otherwise an injection vector into a field an auditor reads.
 */
export function auditContextFromRequest(req: {
  ip?: string;
  headers?: Record<string, unknown>;
}): { ipAddress: string | null; userAgent: string | null } {
  const forwarded = req.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const forwardedIp = typeof first === 'string' ? first.split(',')[0].trim() : '';
  const ip = (req.ip || forwardedIp || '').slice(0, 64) || null;
  const ua = req.headers?.['user-agent'];
  const userAgent = (typeof ua === 'string' ? ua : '').slice(0, 400) || null;
  return { ipAddress: ip, userAgent };
}

// ── Refusal capture (authz) ─────────────────────────────────────────────────

/**
 * Dedupe window for repeated refusals of the same (actor, org, capability).
 *
 * WHY THIS EXISTS AT ALL: a refusal is the ONE event class an attacker can
 * trigger at will. Logging every 404/403 an unauthenticated prober produces turns
 * the ledger into a write amplifier — the attacker chooses the volume, and the
 * table that is supposed to be immutable evidence fills with noise a real
 * incident would drown in. So repeats inside the window collapse to one row.
 *
 * WHY IN-PROCESS AND BOUNDED: this is a best-effort volume guard, not a security
 * boundary — a multi-process deployment may emit at most one per process per
 * window, which is still bounded and still preserves "the first attempt happened".
 * An unbounded map would be a memory leak an attacker controls; this one is
 * capped and self-evicting.
 */
const REFUSAL_DEDUPE_WINDOW_MS = 60_000;
const REFUSAL_DEDUPE_MAX_ENTRIES = 5_000;
const recentRefusals = new Map<string, number>();

/** Test hook: clear the dedupe window (never used in prod paths). */
export function resetRefusalDedupeForTests(): void {
  recentRefusals.clear();
}

function shouldEmitRefusal(key: string, now: number): boolean {
  const last = recentRefusals.get(key);
  if (last !== undefined && now - last < REFUSAL_DEDUPE_WINDOW_MS) return false;
  // Bound the map: an attacker cycling keys must not grow it without limit.
  if (recentRefusals.size >= REFUSAL_DEDUPE_MAX_ENTRIES) {
    // Drop the oldest quarter — O(n) once per overflow, which is rare, and far
    // cheaper than a per-insert scan.
    const drop = Math.ceil(REFUSAL_DEDUPE_MAX_ENTRIES / 4);
    let i = 0;
    for (const k of recentRefusals.keys()) {
      recentRefusals.delete(k);
      if (++i >= drop) break;
    }
  }
  recentRefusals.set(key, now);
  return true;
}

/**
 * Record an authorization refusal, deduped.
 *
 * Use for the CROSS-TENANT / missing-capability class only. Deliberately does not
 * take a free-form message: the ledger records WHAT was refused (which capability
 * against which tenant), never the response body, because that body is written to
 * be deliberately uninformative and must stay that way.
 *
 * NEVER records the org id as a "verified" fact — a cross-tenant refusal means
 * the caller may not know that org exists, and the ledger is read by that
 * tenant's OWN owners, so writing it there is safe. But a refused request from a
 * tenant the caller does not belong to is recorded against the ORG THEY CLAIMED,
 * which is exactly the signal that tenant's security team wants to see.
 */
export async function recordAuthzRefusal(input: {
  organizationId: string;
  /** The capability or route that was refused. */
  capability: string;
  /** The authenticated caller, when there is one. */
  actorUserId?: string | null;
  actorType?: 'user' | 'scim_token' | 'system';
  actorLabel?: string | null;
  /** 'tenant' = not a member (404 class); 'capability' = member, insufficient (403). */
  kind: 'tenant' | 'capability';
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<void> {
  const now = Date.now();
  const key = `${input.organizationId}|${input.actorUserId ?? input.actorLabel ?? 'anon'}|${input.kind}|${input.capability}`;
  if (!shouldEmitRefusal(key, now)) return;

  await recordAuditEvent({
    organizationId: input.organizationId,
    action: input.kind === 'tenant' ? 'authz.tenant.denied' : 'authz.capability.denied',
    category: 'authz',
    actor: {
      userId: input.actorUserId ?? null,
      type: input.actorType ?? 'user',
      label: input.actorLabel ?? null,
    },
    detail: { capability: input.capability },
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  });
}