/**
 * ENTERPRISE LICENCE STATE — seats, entitlements, support (todo 0c7fedb5).
 *
 * The token module (`licence.token.ts`) answers "are these bytes authentic".
 * This file answers the questions the PRODUCT asks: who is this tenant, how many
 * seats do they have, which surfaces may they configure, and what support are
 * they owed.
 *
 * ── THE THREE STATES, AND WHY THE MIDDLE ONE IS THE IMPORTANT ONE ──────────
 *   unlicensed — no row. NOTHING is gated. This is deliberate and load-bearing:
 *                the public tree is a complete AGPL product (README: "nothing in
 *                the table above is a crippled demo"), so shipping this feature
 *                must not dark a single existing self-hosted or Cloud instance.
 *                An operator who never buys Enterprise notices no change at all.
 *   licensed   — a valid token. Its entitlements are honoured; its seat cap is
 *                enforced for NEW seats; its support terms are surfaced.
 *   degraded   — a row exists but the token no longer verifies (expired, or the
 *                trust anchor rotated under it). The tenant is TOLD, loudly and
 *                on every read, and loses the ability to CONFIGURE unentitled
 *                surfaces — but nothing already configured is torn down.
 *
 * ── THE ENFORCEMENT BOUNDARY IS CONFIGURATION, NOT SESSION ─────────────────
 * `requireLicenceEntitlement` is called from ADMIN MUTATION paths — enabling a
 * SAML IdP, minting a SCIM token, pointing the audit sink at a collector. It is
 * NEVER called from a login, a token refresh, or a message send. That is not a
 * softening of enforcement; it is the difference between a licence and a hostage
 * mechanism. Consider an Enterprise tenant with SAML federation and an expired
 * support contract: gating LOGIN on the licence would lock every employee out of
 * the product on the expiry date, an outage we would have caused with our own
 * billing system. The same tenant refused a NEW IdP change is merely told to
 * renew — a commercial conversation, which is what a lapsed contract is.
 * Already-configured integrations keep running; see `degraded` above.
 *
 * ── SEAT OVERAGE NEVER REMOVES A PERSON ───────────────────────────────────
 * The cap is enforced when a membership is ADDED (invite/SCIM create). An
 * existing member is never deactivated, downgraded or hidden because a licence
 * shrank. Silently cutting a customer's staff off mid-quarter to satisfy a
 * counter would be a worse outcome than the unbilled seats, and it would make the
 * feature unsafe to enable. Overage is DETECTED and SURFACED, and the tenant is
 * left to reconcile — which is exactly what an accounting control should do.
 */
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import { recordAuditEvent, type AuditActor } from './audit-log';
import {
  LICENCE_ENTITLEMENTS,
  type LicenceEntitlement,
  type LicencePayload,
  type LicenceVerdict,
  type LicenceVerdictCode,
  type SupportTier,
  grantedEntitlements,
  payloadGrants,
  resolveLicencePublicKeyKeyPem,
  verifyLicenceToken,
} from './licence.token';

/**
 * How long an EXPIRED licence keeps its entitlements before they stop being
 * honoured.
 *
 * WHY NOT ZERO: a contract that lapses at midnight must not refuse the tenant's
 * next IdP change at 09:00 — the renewal is almost always in flight, and the
 * difference between "we are telling you" and "we have already broken your
 * workflow" is a support incident. 30 days is generous on purpose: the cost of
 * the grace window is a few weeks of unbilled configuration, the cost of no grace
 * window is a customer locked out of their own admin panel on the expiry date.
 *
 * The window is HONOURED IN ONE DIRECTION ONLY: entitlements keep granting. Seat
 * caps keep enforcing (a lapsed tenant does not get to grow for free).
 */
export const EXPIRY_GRACE_DAYS = 30;

/** The state the UI, the audit trail and the enforcement checks all read. */
export type LicenceState = 'unlicensed' | 'licensed' | 'degraded';

export interface SeatState {
  /** The licensed cap, or null when unlicensed (unlimited). */
  limit: number | null;
  /** Active seats counted from real membership rows. */
  used: number;
  /** `used - limit` when positive, else 0. */
  overage: number;
  /**
   * May a NEW member be added? False only when a licence is in force (licensed
   * or in its grace window) AND used >= limit. Always true when unlicensed.
   */
  canAddSeat: boolean;
}

export interface SupportState {
  tier: SupportTier;
  contractRef: string | null;
  /** Support end (contract), which may differ from licence expiry. */
  until: string | null;
  slaHours: number | null;
  /** Is the support window still open AT THE QUERY INSTANT? */
  active: boolean;
}

export interface ResolvedLicence {
  state: LicenceState;
  /** Verdict code from THIS read (re-verified every time, never cached). */
  code: LicenceVerdictCode;
  /** The authenticated payload when the signature held — even if expired. */
  payload: LicencePayload | null;
  entitlements: LicenceEntitlement[];
  seats: SeatState;
  support: SupportState;
  /** ISO instant of the licence expiry, when known. */
  expiresAt: string | null;
  /** Whole days until expiry (negative once past). Null when unlicensed. */
  daysUntilExpiry: number | null;
  /** True when a licence row exists but its token no longer verifies. */
  degraded: boolean;
  /** Human-readable reason when degraded; null otherwise. */
  degradedReason: string | null;
}

const NO_LICENCE: ResolvedLicence = {
  state: 'unlicensed',
  code: 'malformed', // never surfaced: `state` is what callers branch on
  payload: null,
  entitlements: [],
  seats: { limit: null, used: 0, overage: 0, canAddSeat: true },
  support: { tier: 'none', contractRef: null, until: null, slaHours: null, active: false },
  expiresAt: null,
  daysUntilExpiry: null,
  degraded: false,
  degradedReason: null,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ACTIVE seats for a tenant: memberships that are not deprovisioned.
 *
 * Reads `createdAt`-less count on the (organizationId, deactivatedAt) shape the
 * `@@index([organizationId])` covers. A deprovisioned membership is not a seat —
 * it holds no capability (see resolveMembership), so billing for it would charge
 * for access nobody has. A personal org still counts: its single member is a
 * user of the licensed product.
 */
export async function activeSeatCount(organizationId: string): Promise<number> {
  return prisma.membership.count({
    where: { organizationId, deactivatedAt: null },
  });
}

function daysBetween(from: Date, to: Date): number {
  return Math.ceil((to.getTime() - from.getTime()) / DAY_MS);
}

function supportActive(until: string | null, now: Date): boolean {
  if (!until) return false;
  const end = Date.parse(until);
  return !Number.isNaN(end) && now.getTime() < end;
}

/**
 * Resolve a tenant's licence AT `now`.
 *
 * ALWAYS RE-VERIFIES. The row's cached columns (seats/expiresAt/supportTier) are
 * an index for operator sweeps, never an authority: trusting them would mean a
 * database write could grant seats, and it would hide a token that stopped
 * verifying after a trust-anchor rotation. One Ed25519 verify per org-scoped
 * licence read is microseconds and buys the guarantee that what the product
 * enforces is exactly the bytes the customer was issued.
 */
export async function resolveLicence(
  organizationId: string,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<ResolvedLicence> {
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;

  const row = await prisma.orgLicence.findUnique({
    where: { organizationId },
    select: {
      token: true,
      licenceId: true,
      seats: true,
      expiresAt: true,
      supportTier: true,
      supportContractRef: true,
      supportUntil: true,
    },
  });

  const used = await activeSeatCount(organizationId);

  if (!row) {
    // Unlicensed: the complete-product state. Seats unlimited, nothing gated.
    return { ...NO_LICENCE, seats: { ...NO_LICENCE.seats, used } };
  }

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { slug: true },
  });

  const verdict: LicenceVerdict = verifyLicenceToken(row.token, {
    publicKeyPem: resolveLicencePublicKeyKeyPem(env),
    now,
    expectedOrgSlug: org?.slug ?? null,
  });

  // ── Authentic and current ──
  if (verdict.ok && verdict.payload) {
    const p = verdict.payload;
    const overage = Math.max(0, used - p.seats);
    return {
      state: 'licensed',
      code: verdict.code,
      payload: p,
      entitlements: grantedEntitlements(p),
      seats: { limit: p.seats, used, overage, canAddSeat: used < p.seats },
      support: {
        tier: p.support.tier,
        contractRef: p.support.contractRef,
        until: p.support.until,
        slaHours: p.support.slaHours,
        active: supportActive(p.support.until, now),
      },
      expiresAt: p.expiresAt,
      daysUntilExpiry: daysBetween(now, new Date(p.expiresAt)),
      degraded: false,
      degradedReason: null,
    };
  }

  // ── A row exists but does not verify ──
  //
  // `verdict.payload` is present for `expired`, `not_yet_valid` and
  // `tenant_mismatch` — the signature held, so we still know the terms and can
  // render them. `bad_signature`/`malformed` leave it null: we genuinely do not
  // know what this tenant bought, so we fall back to the CACHED columns for
  // DISPLAY only and grant no entitlements beyond a grace window that we can
  // date (expiry column). Never invent terms from a token we cannot authenticate.
  const authentic = verdict.payload !== null;
  const effectiveExpiry = authentic ? verdict.payload!.expiresAt : row.expiresAt.toISOString();
  const cachedSeats = authentic ? verdict.payload!.seats : row.seats;
  const daysPast = -daysBetween(now, new Date(effectiveExpiry));
  const inGrace = verdict.code === 'expired' && daysPast <= EXPIRY_GRACE_DAYS;

  const reason = (() => {
    switch (verdict.code) {
      case 'expired':
        return inGrace
          ? `Licence expired ${daysPast} day(s) ago — entitlements continue until the ${EXPIRY_GRACE_DAYS}-day grace window ends (${graceEnd(effectiveExpiry)}).`
          : `Licence expired ${daysPast} day(s) ago and the ${EXPIRY_GRACE_DAYS}-day grace window has ended.`;
      case 'tenant_mismatch':
        return `Licence was issued for a different tenant ("${verdict.payload?.orgSlug ?? 'unknown'}").`;
      case 'not_yet_valid':
        return 'Licence is not valid yet (notBefore is in the future).';
      case 'bad_signature':
        return 'Licence signature does not verify against this instance\u2019s public key (expired key rotation, or a token minted by a different authority).';
      default:
        return 'Licence token is unreadable.';
    }
  })();

  // Entitlements survive ONLY inside the grace window, and only from an
  // authenticated payload — an unreadable token grants nothing.
  const entitlements = inGrace && authentic ? grantedEntitlements(verdict.payload) : [];
  const overage = Math.max(0, used - cachedSeats);

  return {
    state: 'degraded',
    code: verdict.code,
    payload: verdict.payload,
    entitlements,
    seats: {
      limit: cachedSeats,
      used,
      overage,
      // A lapsed tenant does not get to GROW for free: the cap keeps enforcing
      // even though entitlements are in their grace window.
      canAddSeat: used < cachedSeats,
    },
    support: {
      tier: (authentic ? verdict.payload!.support.tier : (row.supportTier as SupportTier)) ?? 'none',
      contractRef: authentic ? verdict.payload!.support.contractRef : row.supportContractRef,
      until: authentic ? verdict.payload!.support.until : row.supportUntil?.toISOString() ?? null,
      slaHours: authentic ? verdict.payload!.support.slaHours : null,
      active: supportActive(
        authentic ? verdict.payload!.support.until : row.supportUntil?.toISOString() ?? null,
        now,
      ),
    },
    expiresAt: effectiveExpiry,
    daysUntilExpiry: daysBetween(now, new Date(effectiveExpiry)),
    degraded: true,
    degradedReason: reason,
  };
}

function graceEnd(expiresAtIso: string): string {
  const t = Date.parse(expiresAtIso);
  if (Number.isNaN(t)) return 'unknown';
  return new Date(t + EXPIRY_GRACE_DAYS * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Does this tenant hold `entitlement` right now?
 *
 * Returns TRUE when unlicensed — the complete-product rule again, stated as a
 * function so it cannot be forgotten at a call site.
 */
export function holdsEntitlement(state: ResolvedLicence, entitlement: LicenceEntitlement): boolean {
  if (state.state === 'unlicensed') return true;
  return state.entitlements.includes(entitlement);
}

/**
 * Optional context for a REFUSAL emission, so the ledger can name who asked for
 * something the contract does not cover. Deliberately optional: an internal
 * caller (a sweep, a test) may refuse without a human, and `recordAuditEvent`
 * already renders a null actor as `system`.
 */
export interface LicenceRefusalContext {
  actorUserId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Which surface refused, e.g. 'sso.config'. Recorded for triage. */
  surface?: string;
}

/**
 * Emit a refusal WITHOUT letting an audit failure change the refusal itself.
 *
 * `recordAuditEvent` swallows its own errors by default (only `required: true`
 * rethrows), and we deliberately do not pass `required` here: if the ledger is
 * unavailable, the caller must still be REFUSED. Failing open because we could
 * not write the audit row would make the ledger a way to bypass the licence.
 *
 * Emission is best-effort by design and this is the honest caveat: a lost audit
 * row is a lost record, not an allowed action.
 */
async function emitRefusal(input: {
  organizationId: string;
  action: string;
  detail: Record<string, unknown>;
  ctx?: LicenceRefusalContext;
}): Promise<void> {
  try {
    await recordAuditEvent({
      organizationId: input.organizationId,
      action: input.action,
      category: 'licence',
      actor: {
        userId: input.ctx?.actorUserId ?? null,
        type: input.ctx?.actorUserId ? 'user' : 'system',
      } satisfies AuditActor,
      target: { type: 'organization', id: input.organizationId },
      detail: input.detail,
      ipAddress: input.ctx?.ipAddress ?? null,
      userAgent: input.ctx?.userAgent ?? null,
    });
  } catch (err) {
    logger.warn('licence refusal audit failed (refusal stands)', {
      organizationId: input.organizationId,
      action: input.action,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * THE ENFORCEMENT GATE for an admin mutation.
 *
 * Call this from CONFIGURATION paths only (never login/message paths — see the
 * file header). Throws 403 naming the entitlement and the remedy, because the
 * operator needs to know which thing to buy or which line of the contract to
 * quote to their procurement team.
 *
 * A REFUSAL IS RECORDED (`licence.entitlement.denied`). That is the point of the
 * event: a tenant repeatedly prodding a surface their contract does not cover is
 * either misconfigured or bypassing, and both are worth a row. Pass `ctx` from
 * the route so the ledger names the actor and the surface.
 */
export async function requireLicenceEntitlement(
  organizationId: string,
  entitlement: LicenceEntitlement,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } & LicenceRefusalContext = {},
): Promise<ResolvedLicence> {
  const state = await resolveLicence(organizationId, opts);
  if (holdsEntitlement(state, entitlement)) return state;

  const why =
    state.state === 'degraded'
      ? state.degradedReason ?? 'the installed licence is not currently valid'
      : `this tenant\u2019s licence does not include "${entitlement}"`;

  await emitRefusal({
    organizationId,
    action: 'licence.entitlement.denied',
    ctx: opts,
    detail: {
      entitlement,
      surface: opts.surface ?? null,
      licenceState: state.state,
      code: state.code,
      held: state.entitlements,
    },
  });

  throw new AppError(
    403,
    `Enterprise entitlement required: "${entitlement}" is not available because ${why}. ` +
      'Contact your administrator to install a licence that covers it (Account \u2192 Enterprise \u2192 Licence).',
  );
}

/**
 * Refuse a NEW seat when the tenant is at its cap.
 *
 * Called by EVERY path that turns a person into an active seat: the human invite,
 * SCIM create, SCIM re-activate (PUT/PATCH active:true) and SSO JIT provisioning.
 * Missing one of those doors would make the cap walkable, which is why the
 * reactivate path in particular is gated — a deprovision-then-reprovision cycle
 * is otherwise a free seat.
 *
 * It deliberately has no counterpart that removes anyone — see the file header:
 * overage is a reconciliation problem, not grounds for cutting staff off.
 *
 * A REFUSAL IS RECORDED (`licence.seat.limit_reached`): that event is how the
 * company learns it has more people than seats without us reading their HR data.
 */
export async function assertSeatAvailable(
  organizationId: string,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } & LicenceRefusalContext = {},
): Promise<void> {
  const state = await resolveLicence(organizationId, opts);
  if (state.seats.limit === null) return; // unlicensed: unlimited
  if (state.seats.canAddSeat) return;

  await emitRefusal({
    organizationId,
    action: 'licence.seat.limit_reached',
    ctx: opts,
    detail: {
      surface: opts.surface ?? null,
      limit: state.seats.limit,
      used: state.seats.used,
      overage: state.seats.overage,
      licenceState: state.state,
      code: state.code,
    },
  });

  throw new AppError(
    403,
    `Licence seat limit reached: this tenant is licensed for ${state.seats.limit} active ` +
      `seat(s) and already has ${state.seats.used}. Deactivate a member or extend the ` +
      'licence to add more (Account \u2192 Enterprise \u2192 Licence). Existing members keep their access.',
  );
}

/** What a read returns to the client. No token, no key material. */
export interface LicenceSummary {
  state: LicenceState;
  code: LicenceVerdictCode;
  licenceId: string | null;
  edition: string | null;
  orgSlug: string | null;
  seats: SeatState;
  entitlements: LicenceEntitlement[];
  /** Every entitlement this BUILD knows, so the UI can grey out the rest. */
  knownEntitlements: readonly LicenceEntitlement[];
  support: SupportState;
  issuedAt: string | null;
  expiresAt: string | null;
  daysUntilExpiry: number | null;
  issuer: string | null;
  notes: string | null;
  degraded: boolean;
  degradedReason: string | null;
  graceDays: number;
}

export function summarise(state: ResolvedLicence): LicenceSummary {
  const p = state.payload;
  return {
    state: state.state,
    code: state.code,
    licenceId: p?.id ?? null,
    edition: p?.edition ?? null,
    orgSlug: p?.orgSlug ?? null,
    seats: state.seats,
    entitlements: state.entitlements,
    knownEntitlements: LICENCE_ENTITLEMENTS,
    support: state.support,
    issuedAt: p?.issuedAt ?? null,
    expiresAt: state.expiresAt,
    daysUntilExpiry: state.daysUntilExpiry,
    issuer: p?.issuer ?? null,
    notes: p?.notes ?? null,
    degraded: state.degraded,
    degradedReason: state.degradedReason,
    graceDays: EXPIRY_GRACE_DAYS,
  };
}

/**
 * Verify a candidate token WITHOUT installing it — the "paste and check" step the
 * admin UI needs before a tenant commits to a licence it cannot easily undo.
 */
export async function previewLicence(
  organizationId: string,
  token: string,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<{ verdict: LicenceVerdict; summary: LicenceSummary | null; tenantMatches: boolean }> {
  const now = opts.now ?? new Date();
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { slug: true },
  });
  const verdict = verifyLicenceToken(token, {
    publicKeyPem: resolveLicencePublicKeyKeyPem(opts.env ?? process.env),
    now,
    expectedOrgSlug: org?.slug ?? null,
  });

  // A preview still shows the terms when only the TENANT was wrong (the operator
  // pasted the right token from the wrong customer file and needs to see which).
  if (!verdict.payload) return { verdict, summary: null, tenantMatches: false };

  const used = await activeSeatCount(organizationId);
  const p = verdict.payload;
  const summary: LicenceSummary = {
    state: verdict.ok ? 'licensed' : 'degraded',
    code: verdict.code,
    licenceId: p.id,
    edition: p.edition,
    orgSlug: p.orgSlug,
    seats: {
      limit: p.seats,
      used,
      overage: Math.max(0, used - p.seats),
      canAddSeat: used < p.seats,
    },
    entitlements: verdict.ok ? grantedEntitlements(p) : [],
    knownEntitlements: LICENCE_ENTITLEMENTS,
    support: {
      tier: p.support.tier,
      contractRef: p.support.contractRef,
      until: p.support.until,
      slaHours: p.support.slaHours,
      active: supportActive(p.support.until, now),
    },
    issuedAt: p.issuedAt,
    expiresAt: p.expiresAt,
    daysUntilExpiry: daysBetween(now, new Date(p.expiresAt)),
    issuer: p.issuer,
    notes: p.notes,
    degraded: !verdict.ok,
    degradedReason: verdict.ok ? null : `Token verdict: ${verdict.code}`,
    graceDays: EXPIRY_GRACE_DAYS,
  };

  return {
    verdict,
    summary,
    tenantMatches: verdict.code !== 'tenant_mismatch',
  };
}

/**
 * Install (or replace) a tenant's licence.
 *
 * REFUSES ANYTHING THAT DOES NOT FULLY VERIFY. A stored-but-invalid token is
 * worse than no token: it puts the tenant in `degraded`, which *refuses*
 * configuration changes they may hold a perfectly good contract for. So the write
 * only lands for `valid` — expiry, tenant mismatch and bad signatures are all
 * rejected with their specific verdict code, and the row is left untouched.
 *
 * No `env` option: installation must use the anchor the RUNNING SERVER uses, or a
 * token could be accepted here and fail every subsequent read.
 */
export async function installLicence(input: {
  organizationId: string;
  token: string;
  installedByUserId: string | null;
  now?: Date;
}): Promise<{ state: ResolvedLicence; previous: LicencePayload | null }> {
  const now = input.now ?? new Date();
  const previousRow = await prisma.orgLicence.findUnique({
    where: { organizationId: input.organizationId },
    select: { token: true },
  });
  const previous = previousRow
    ? verifyLicenceToken(previousRow.token, {
        publicKeyPem: resolveLicencePublicKeyKeyPem(),
        now,
      }).payload
    : null;

  const org = await prisma.organization.findUnique({
    where: { id: input.organizationId },
    select: { slug: true },
  });
  if (!org) throw new AppError(404, 'Workspace not found');

  const verdict = verifyLicenceToken(input.token.trim(), {
    publicKeyPem: resolveLicencePublicKeyKeyPem(),
    now,
    expectedOrgSlug: org.slug,
  });

  if (!verdict.ok || !verdict.payload) {
    // Deliberately NOT a 400-blanket: the operator needs the code to know whether
    // to renew (expired), fetch the right customer's token (tenant_mismatch) or
    // ask us for a re-issue under the current key (bad_signature).
    const messages: Record<string, string> = {
      expired: 'This licence has expired. Install a current token.',
      tenant_mismatch: `This licence was issued for a different tenant ("${verdict.payload?.orgSlug ?? 'unknown'}"), not "${org.slug}".`,
      not_yet_valid: 'This licence is not valid yet (notBefore is in the future).',
      bad_signature:
        'This licence\u2019s signature does not verify against this instance\u2019s public key — it was minted by a different authority, or the anchor rotated.',
      unsupported_version: 'This licence was issued for a newer product version than this build understands.',
      malformed: 'This licence token is malformed or truncated.',
    };
    throw new AppError(400, messages[verdict.code] ?? `Licence refused (${verdict.code}).`);
  }

  const p = verdict.payload;
  await prisma.orgLicence.upsert({
    where: { organizationId: input.organizationId },
    create: {
      organizationId: input.organizationId,
      token: input.token.trim(),
      installVerdict: verdict.code,
      licenceId: p.id,
      edition: p.edition,
      seats: p.seats,
      expiresAt: new Date(p.expiresAt),
      supportTier: p.support.tier,
      supportContractRef: p.support.contractRef,
      supportUntil: p.support.until ? new Date(p.support.until) : null,
      installedByUserId: input.installedByUserId,
    },
    update: {
      token: input.token.trim(),
      installVerdict: verdict.code,
      licenceId: p.id,
      edition: p.edition,
      seats: p.seats,
      expiresAt: new Date(p.expiresAt),
      supportTier: p.support.tier,
      supportContractRef: p.support.contractRef,
      supportUntil: p.support.until ? new Date(p.support.until) : null,
      installedByUserId: input.installedByUserId,
      installedAt: now,
    },
  });

  logger.info('licence installed', {
    organizationId: input.organizationId,
    licenceId: p.id,
    seats: p.seats,
    entitlements: p.entitlements.length,
  });

  const state = await resolveLicence(input.organizationId, { now });
  return { state, previous };
}

/**
 * Remove the tenant's licence, returning them to `unlicensed` (complete product).
 *
 * WHY REMOVAL IS ALLOWED AT ALL: a licence can be installed against the wrong
 * tenant by a support engineer with two customer files open. Without a removal
 * path the only remedy is a database edit, which is exactly the kind of manual
 * intervention that turns a mistake into an incident.
 */
export async function removeLicence(input: {
  organizationId: string;
}): Promise<{ removed: LicencePayload | null }> {
  const row = await prisma.orgLicence.findUnique({
    where: { organizationId: input.organizationId },
    select: { token: true },
  });
  if (!row) return { removed: null };

  // Best-effort: the payload may not verify any more (expired/rotated anchor), in
  // which case we still remove and return null rather than refusing.
  const removed = verifyLicenceToken(row.token, {
    publicKeyPem: resolveLicencePublicKeyKeyPem(),
    now: new Date(),
  }).payload;

  await prisma.orgLicence.delete({ where: { organizationId: input.organizationId } });
  logger.info('licence removed', {
    organizationId: input.organizationId,
    licenceId: removed?.id ?? null,
  });
  return { removed };
}

/**
 * Operator sweep target: every installed licence expiring before `before`.
 *
 * Reads the CACHE columns on purpose — this is a worklist for a human ("call
 * these customers"), not an authorisation decision, so one indexed query beats
 * N verifications. Anything acting on the result must go through
 * `resolveLicence` first.
 */
export async function licencesExpiringBefore(before: Date): Promise<
  Array<{ organizationId: string; licenceId: string; seats: number; expiresAt: Date; supportTier: string }>
> {
  return prisma.orgLicence.findMany({
    where: { expiresAt: { lt: before } },
    select: {
      organizationId: true,
      licenceId: true,
      seats: true,
      expiresAt: true,
      supportTier: true,
    },
    orderBy: { expiresAt: 'asc' },
  });
}