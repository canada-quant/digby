/**
 * ORG ACCESS — the ONE place a `memberships.role` value is interpreted
 * (Phase 3 Enterprise RBAC, todo c45f065e).
 *
 * THE GAP THIS CLOSES. `Membership` and the `OrgRole` enum shipped with the
 * Phase 2 Cloud migration, and since then the role column has been written
 * exactly once (org.service.ts ensurePersonalOrg stamps the creator OWNER) and
 * READ BY NO AUTHORIZATION DECISION ANYWHERE. A role nobody consults is a
 * comment, not a permission system: any authenticated user who learns an org id
 * could act on it. This file turns the column into the authority.
 *
 * WHY ONE TABLE AND NOT `role === 'OWNER'` CHECKS AT EACH CALL SITE. Every
 * hand-written role comparison is a place the four roles and the growing set of
 * capabilities can disagree with each other; the first bug is "the billing route
 * forgot that ADMIN also means no billing:update". So the mapping lives here as
 * DATA, `roleCan` is a set lookup with no branching, and a structural test
 * (org-members.routes.test.ts) fails the suite if a new ad-hoc role comparison
 * appears anywhere else under this directory. Adding a capability therefore
 * fails LOUDLY — the exhaustive capability-table test pins every
 * role × capability pair, so a new one cannot be silently unhandled.
 *
 * WHY NON-MEMBERSHIP IS 404 AND NEVER 403 — the isolation property. A 403 means
 * "you asked for something that exists and you may not have it", which confirms
 * the org id is real. Org ids are uuids in URLs that leak through browser
 * history, screenshots, support tickets and copied links, so a 403 here would
 * hand an outsider a cross-tenant EXISTENCE ORACLE: probe ids, distinguish
 * "exists but not mine" (403) from "does not exist" (404), enumerate an
 * arbitrary number of other tenants. Collapsing both into 404 means a tenant the
 * caller is not in is INDISTINGUISHABLE from a tenant that was never created,
 * which is the property the whole endpoint family rests on. The same reasoning
 * is why a member who lacks a capability DOES get a 403: at that point the
 * caller has already proven they belong to the org, so there is no tenancy fact
 * left to hide.
 *
 * WHY MEMBER'S org:read IS NOT A HOLE. Every user is placed in exactly one
 * personal org and bills against it, so "which org am I in" has to be readable
 * by everyone or the tenant switcher cannot render. org:read exposes the org
 * itself — never the roster: member:read is a separate capability precisely so
 * a plain member cannot enumerate their colleagues, which is a privacy decision
 * rather than a convenience one.
 *
 * SERVER-SIDE BY CONSTRUCTION: `req.user` carries no org claim (middleware/auth
 * .ts builds it from the JWT: id/userId/email/role/isChild/parentId). The org a
 * request acts on is always the `:orgId` in its path, resolved against the
 * database here — a client cannot assert membership by putting a claim in a
 * token, and revoking a member takes effect on their very next request instead
 * of at token expiry.
 */
import type { OrgRole } from '@prisma/client';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { recordAuthzRefusal } from './audit-log';

/**
 * Every role the enum defines, in RANK ORDER (highest first). Kept as a runtime
 * array so the capability-table test can iterate it and fail when a role is
 * added to the schema but not to the table below (a `Record<OrgRole, …>` forces
 * the type error; this array is what forces the TEST).
 */
export const ORG_ROLES = ['OWNER', 'ADMIN', 'BILLING', 'MEMBER'] as const;

export type OrgRoleName = (typeof ORG_ROLES)[number];

/**
 * What a role may DO. Named `verb:noun` and deliberately coarse: a capability is
 * a user-visible power ("may add staff"), not an endpoint. Several routes share
 * one capability (all five member operations are covered by three), which is
 * what keeps the table readable and makes "what can an ADMIN do?" answerable
 * without reading any route.
 */
export type OrgCapability =
  /** See the org itself (name, slug, plan). Held by every member. */
  | 'org:read'
  /** Change org-wide settings (name/slug). Never suspending — that is an operator lever. */
  | 'org:update'
  /** See the member roster. Deliberately NOT implied by org:read (privacy). */
  | 'member:read'
  /** Add an existing user to the org. */
  | 'member:invite'
  /** Change another member's role. */
  | 'member:role'
  /** Remove another member from the org. */
  | 'member:remove'
  /** See billing details (plan, spend, invoices). */
  | 'billing:read'
  /** Change billing details (payment method, billing contact, plan purchase). NOT member management. */
  | 'billing:update'
  /**
   * Grant or revoke a SENIOR role (OWNER or ADMIN) on another member. Held by
   * OWNER ALONE — not by ADMIN, which holds member:role. Two capabilities
   * instead of one because "may reshuffle the staff" and "may mint a peer of
   * the owner" are different powers: with a single capability an ADMIN could
   * promote a second account to OWNER and then act through it, which is the
   * escalation chain this split breaks. Expressed as data rather than a
   * `role === 'OWNER'` branch so the routes stay literal-free (structural test).
   */
  | 'member:grant-senior'
  /**
   * Configure the tenant's identity provider (Phase 3 SSO/SAML, todo 3ad2b010).
   *
   * OWNER ALONE, and deliberately NOT folded into `org:update` (which ADMIN
   * holds): the IdP config decides who may authenticate INTO this tenant at all.
   * An ADMIN who could point the org at an IdP they control, plus an allowed
   * domain, could mint accounts for outsiders — every one of them a MEMBER, but
   * a MEMBER can read the org and its own data. Widening the tenant's membership
   * boundary is an ownership act, not day-to-day operation.
   *
   * Expressing it as its own capability (rather than an `role === 'OWNER'`
   * branch in the route) keeps the routes literal-free, which the structural
   * test in org-members.routes.test.ts enforces.
   */
  | 'sso:manage'
  /**
   * Mint, rotate and revoke the tenant's SCIM 2.0 provisioning tokens
   * (Phase 3 Enterprise SCIM, todo 76113a98).
   *
   * OWNER ALONE, for the same reason as `sso:manage` — and one step sharper. A
   * SCIM token can CREATE ACCOUNTS in this tenant, so whoever holds one can add
   * people at will. If an ADMIN could mint one, an ADMIN would have found the
   * path around `member:grant-senior`: they cannot mint a peer OWNER through the
   * member routes, but they could issue themselves a provisioning credential and
   * provision accounts with it. Withholding minting from ADMIN keeps the
   * escalation chain broken at the same link the member routes break it.
   */
  | 'scim:manage'
  /**
   * Read the tenant's AUDIT LEDGER (Phase 3 Enterprise audit-log export, todo
   * 39002154).
   *
   * ADMIN and OWNER both hold it, and that is a deliberate departure from the
   * OWNER-alone pattern `sso:manage` / `scim:manage` follow. Reading history is
   * not a way to WIDEN access: an ADMIN who can read the ledger sees what already
   * happened and gains no new power over the tenant. Withholding it would mean
   * the person expected to investigate an incident (the admin on call) cannot see
   * the evidence, which makes the feature useless to the team that needs it most.
   *
   * It is still NOT implied by `org:read`: a plain MEMBER must not enumerate the
   * tenant's security history — the same privacy split as `member:read`.
   */
  | 'audit:read'
  /**
   * Configure the audit EXPORT CHANNEL and the retention policy (todo 39002154).
   *
   * OWNER ALONE, for the same reason as `sso:manage`: the sink's signing secret
   * is where the tenant's security evidence is delivered, and retention decides
   * how long evidence survives. An ADMIN who could point the sink at an endpoint
   * they control would receive every security event of the tenant; one who could
   * set retention to 1 day would erase the record of their own actions after 24
   * hours. Both are ownership acts, not day-to-day operation.
   */
  | 'audit:manage'
  /**
   * See the tenant's installed licence: edition, seat count vs cap, expiry,
   * support tier and which entitlements are active (todo 0c7fedb5).
   *
   * Held by OWNER, ADMIN and BILLING. Seats and support terms are commercial
   * facts the person paying the invoice must be able to read — withholding them
   * from BILLING would mean the accountant cannot see the contract they are
   * being billed under. It grants no configuration power and exposes no secret:
   * the token itself is never returned by this capability (see licence.routes.ts).
   */
  | 'licence:read'
  /**
   * Install, replace or remove the tenant's licence (todo 0c7fedb5).
   *
   * OWNER ALONE, following the `sso:manage` / `scim:manage` / `audit:manage`
   * pattern, and for a sharper reason than any of them: installing a token
   * changes which ENTERPRISE SURFACES the tenant may configure at all. An ADMIN
   * who could swap the licence could also install one minted for a different
   * tenant or silently downgrade the org's entitlements — actions that reach
   * beyond day-to-day operation and bind the company commercially.
   */
  | 'licence:manage'
  /**
   * SEE the tenant's branding revisions and preview a candidate (todo 9a19e00a).
   *
   * Held by OWNER and ADMIN. A branding preview is a read of the tenant's own
   * identity — it confers no power, and the person expected to sign off a rebrand
   * needs to look at it before it goes live. Withheld from BILLING (money, not the
   * company's visual identity) and from MEMBER (a preview of an unannounced
   * rebrand is often commercially sensitive: the new company name, a new tagline,
   * a merger that has not been announced).
   */
  | 'branding:read'
  /**
   * Create/update/activate/roll back/delete the tenant's branding (todo 9a19e00a).
   *
   * Held by OWNER **and ADMIN**, following `org:update` rather than
   * `sso:manage`/`scim:manage`/`licence:manage`. The distinction is deliberate
   * and is the whole reason those three are OWNER-alone: they widen WHO MAY GET
   * IN (an IdP, a provisioning token, a seat cap). Branding widens nobody's
   * access — it changes what the tenant looks like to the people already in it,
   * which is the same class of power as `org:update` (rename the workspace, change
   * its slug). An ADMIN trusted to rename the tenant and manage its roster is
   * trusted to swap its logo; withholding that would just push every rebrand
   * through the owner's calendar.
   *
   * The residual risk is real and is an audit problem, not a capability problem:
   * an ADMIN can set a logo that impersonates another company, and the login
   * surface is where credential phishing lands. So activation is a `critical`
   * audit action (`branding.activated`) — the ledger names the actor and the
   * asset sha256, which is what an incident review actually needs. See
   * audit-log.ts.
   */
  | 'branding:manage'
  /**
   * SEE the team agents published to the org and UNPUBLISH any of them
   * (SUP-6 team agents, named-agents/team/team-access.ts).
   *
   * Held by OWNER and ADMIN, following `org:update`: it removes access (an
   * unpublish only ever narrows who may use an agent) and grants none — an
   * admin never gains a role on the agent, never uses it, and never sees its
   * conversations, memory or analytics. A plain MEMBER sees only the team
   * agents someone granted them (or that the org-wide default opens to them).
   */
  | 'agents:manage';

/**
 * The capability table — THE authority for this whole module family.
 *
 * Read it as an answer to "what can each role do", not as an endpoint list:
 *   - OWNER   everything, including granting/revoking OWNER itself;
 *   - ADMIN   runs the tenant day to day but may only READ billing. A member
 *             manager who can also redirect payments is a single compromised
 *             account away from taking the money with them, so billing:update
 *             stays out of ADMIN deliberately;
 *   - BILLING the mirror image: money, no people. It cannot invite, promote or
 *             remove anyone, so an accountant account cannot grant itself more
 *             access (a BILLING member promoting themselves to OWNER is exactly
 *             the escalation this table makes impossible);
 *   - MEMBER  org:read only. They may see the tenant they belong to (the
 *             switcher needs it) and nothing about its people.
 */
const CAPABILITIES: Record<OrgRoleName, ReadonlySet<OrgCapability>> = {
  OWNER: new Set<OrgCapability>([
    'org:read',
    'org:update',
    'member:read',
    'member:invite',
    'member:role',
    'member:remove',
    'billing:read',
    'billing:update',
    // OWNER alone can mint/strip seniority — see the capability's doc comment.
    'member:grant-senior',
    // OWNER alone may repoint the tenant's identity provider — see `sso:manage`.
    'sso:manage',
    // OWNER alone may issue provisioning credentials — see `scim:manage`.
    'scim:manage',
    // Reading history is not a power-widening act, so ADMIN shares it — but the
    // export channel and the retention window stay OWNER-alone (`audit:manage`).
    'audit:read',
    'audit:manage',
    // OWNER alone may install/replace the tenant's licence — see `licence:manage`.
    'licence:read',
    'licence:manage',
    // White-label (9a19e00a) tracks `org:update`, not `licence:manage`: it
    // widens nobody's access, it changes what the tenant looks like to people
    // already inside it. Activation is `critical` in the audit ledger.
    'branding:read',
    'branding:manage',
    // SUP-6: unpublishing a team agent only removes access — see `agents:manage`.
    'agents:manage',
  ]),
  ADMIN: new Set<OrgCapability>([
    'org:read',
    'org:update',
    'member:read',
    'member:invite',
    'member:role',
    'member:remove',
    // Read-only billing — see the table's comment for why update is withheld.
    'billing:read',
    // NOT member:grant-senior: an ADMIN may reshuffle MEMBER/BILLING seats but
    // may not mint an OWNER (or a peer ADMIN) — that is how a single admin
    // account would otherwise escalate itself into ownership.
    // Audit history IS readable: investigating an incident is an admin's job and
    // reading what already happened confers no new access. The CHANNEL and the
    // retention window (`audit:manage`) stay OWNER-alone.
    'audit:read',
    // Seats and expiry are visible (an admin needs to know when the tenant is
    // near its cap); INSTALLING a licence is OWNER-alone (`licence:manage`).
    'licence:read',
    // An ADMIN may rename the workspace (org:update) and runs its roster, so it
    // is already trusted with the tenant's identity — see `branding:manage` for
    // why this does NOT follow the sso/scim/licence ownership pattern.
    'branding:read',
    'branding:manage',
    // SUP-6: an admin may see the org's team agents and unpublish one; it gains no role on them.
    'agents:manage',
  ]),
  BILLING: new Set<OrgCapability>(['org:read', 'billing:read', 'billing:update', 'licence:read']),
  MEMBER: new Set<OrgCapability>(['org:read']),
};

/** Every capability, for the exhaustive table test and for future admin UIs. */
export const ORG_CAPABILITIES: readonly OrgCapability[] = [
  'org:read',
  'org:update',
  'member:read',
  'member:invite',
  'member:role',
  'member:remove',
  'billing:read',
  'billing:update',
  'member:grant-senior',
  'sso:manage',
  'scim:manage',
  'audit:read',
  'audit:manage',
  'licence:read',
  'licence:manage',
  'branding:read',
  'branding:manage',
  'agents:manage',
];

/** The capabilities of one role. Returns an empty set for an unknown value — deny by default. */
export function capabilitiesOf(role: string | null | undefined): ReadonlySet<OrgCapability> {
  const key = String(role ?? '').toUpperCase() as OrgRoleName;
  return CAPABILITIES[key] ?? new Set<OrgCapability>();
}

/**
 * Canonicalize a role value, or null when this code does not recognize it.
 *
 * WHY null AND NOT A MEMBER DEFAULT: `memberships.role` is an enum in the
 * database, so a value outside this set can only arrive if the schema gains a
 * role this build does not know yet (a blue/green window), or the column was
 * edited by hand. Silently treating that as MEMBER would grant org:read on a
 * guess; null holds ZERO capabilities (deny by default) and ranks below everyone,
 * so an unreadable role can never outrank an admin. The failure is loud in
 * exactly the right direction — the affected member is refused and asks, rather
 * than being handed powers nobody intended.
 */
export function normalizeOrgRole(role: string | null | undefined): OrgRoleName | null {
  const key = String(role ?? '').toUpperCase();
  return (ORG_ROLES as readonly string[]).includes(key) ? (key as OrgRoleName) : null;
}

/** Does `role` hold `capability`? Pure, total, and the ONLY role→power decision. */
export function roleCan(role: string | null | undefined, capability: OrgCapability): boolean {
  return capabilitiesOf(role).has(capability);
}

/**
 * Seniority, used ONLY for the "you may not act on someone at or above your own
 * rank" rule. BILLING and MEMBER deliberately share rank 1: neither may touch
 * the other, and neither may touch an ADMIN — equal-or-higher is refused, so a
 * shared rank is exactly the intended "peers cannot act on each other" outcome.
 */
export function roleRank(role: string | null | undefined): number {
  switch (String(role ?? '').toUpperCase()) {
    case 'OWNER':
      return 3;
    case 'ADMIN':
      return 2;
    case 'BILLING':
    case 'MEMBER':
      return 1;
    default:
      // Unknown/garbage role: least privilege. A row written by a future
      // migration this code does not understand must never outrank an ADMIN.
      return 0;
  }
}

/** Human label for error text and UI ("a BILLING member"). Falls back to MEMBER's text. */
export function orgRoleLabel(role: string | null | undefined): OrgRoleName {
  const key = String(role ?? '').toUpperCase();
  return ((ORG_ROLES as readonly string[]).includes(key) ? key : 'MEMBER') as OrgRoleName;
}

/**
 * Is this one of the TWO senior roles (OWNER or ADMIN)? Kept as a true
 * predicate rather than two literal comparisons at each call site so the set of
 * senior roles is stated once — the same reason the capability table exists.
 */
export function isSeniorRole(role: string | null | undefined): boolean {
  const key = String(role ?? '').toUpperCase();
  return key === 'OWNER' || key === 'ADMIN';
}

/** The single role that may never be removed while it is the last of its kind. */
export function isOwnerRole(role: string | null | undefined): boolean {
  return String(role ?? '').toUpperCase() === 'OWNER';
}

/**
 * The role every newly added member starts at. Exported (rather than a literal at
 * the insert site) so "an invite grants the LEAST power" is stated in the module
 * that owns role semantics — and so the structural test can hold the whole
 * directory to the one-place rule.
 */
export const DEFAULT_MEMBER_ORG_ROLE = 'MEMBER' as const;

/**
 * Does this role change require the OWNER-only `member:grant-senior` capability?
 * True the moment SENIORITY is on either side of the change: granting a senior
 * role is minting power, and revoking one is disarming someone. A change between
 * two non-senior seats (MEMBER ⇄ BILLING) is ordinary `member:role` work.
 */
export function requiresSeniorGrant(currentRole: string | null | undefined, nextRole: string | null | undefined): boolean {
  return isSeniorRole(currentRole) || isSeniorRole(nextRole);
}

/**
 * May `actorRole` act on a member who currently holds `targetRole`?
 *
 * The rule is "not on someone at or above your own rank", with ONE deliberate
 * exception: two OWNERs may act on each other. Without it, an owner could never
 * remove or demote another owner, so the LAST-OWNER 400 guard below would be
 * unreachable dead code — and every owner who ever leaves a workspace would
 * need a database edit to do it. The top rank has no superior to appeal to, so
 * the orphan guard (not the rank rule) is what protects the workspace; an ADMIN
 * (rank 2) still never outranks an OWNER (rank 3), which is the case that
 * actually matters.
 */
export function outranksForMemberAction(
  actorRole: string | null | undefined,
  targetRole: string | null | undefined,
): boolean {
  if (isOwnerRole(actorRole) && isOwnerRole(targetRole)) return true;
  return roleRank(actorRole) > roleRank(targetRole);
}

/** A resolved membership row — just what authorization needs, never the user's data. */
export interface OrgMembership {
  organizationId: string;
  userId: string;
  /**
   * The canonical role name, or the RAW stored value when this build does not
   * recognize it. Not narrowed to OrgRoleName on purpose: a role this build
   * cannot read must flow through to `capabilitiesOf` (empty set) and
   * `roleRank` (0) as an unknown, instead of being coerced into MEMBER — which
   * would grant org:read on a guess during a blue/green schema window.
   */
  role: OrgRoleName | string;
}

/**
 * The caller's membership of ONE org, or null. One indexed read on the
 * `@@unique([userId, organizationId])` pair, so it is a single-row lookup on the
 * hot path of every org-scoped request.
 */
export async function resolveMembership(userId: string, orgId: string): Promise<OrgMembership | null> {
  if (!userId || !orgId) return null;
  const row = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId, organizationId: orgId } },
    select: { organizationId: true, userId: true, role: true, deactivatedAt: true },
  });
  if (!row) return null;
  // A DEPROVISIONED membership is ABSENT, not merely powerless (SCIM 2.0,
  // todo 76113a98). This single filter is what makes `active:false` real: without
  // it the deprovision flag would be a column nothing consults — the exact
  // "role nobody reads" defect this module exists to prevent.
  //
  // It answers 404 through requireOrgCapability, which is the STRONGER of the two
  // arms: a deprovisioned insider is indistinguishable from a stranger, so
  // deprovisioning cannot be used to confirm tenancy, and the user keeps no
  // capability anywhere in the org (every org-scoped route funnels through here).
  //
  // Deliberately NOT a role downgrade: deprovisioning is not "become a MEMBER".
  // A MEMBER still holds org:read and can still see the tenant; a deprovisioned
  // identity must hold NOTHING.
  if (row.deactivatedAt) return null;
  return {
    organizationId: row.organizationId,
    userId: row.userId,
    // Canonical when known, raw when not — see OrgMembership.role.
    role: normalizeOrgRole(row.role) ?? String(row.role),
  };
}

/**
 * THE GATE every org-scoped handler calls first. Returns the membership on
 * success; throws on refusal.
 *   not a member        → 404 'Workspace not found'  (see the file header: a 403
 *                         would confirm the org id exists across tenants)
 *   member, no capability → 403, naming the capability but never the org's data
 *
 * Ordering is load-bearing: membership is resolved BEFORE the capability check,
 * and the non-member branch never mentions the org, so the two answers cannot be
 * distinguished by message, status or timing intent.
 */
export async function requireOrgCapability(
  userId: string,
  orgId: string,
  capability: OrgCapability,
): Promise<OrgMembership> {
  const membership = await resolveMembership(userId, orgId);
  if (!membership) {
    // RECORDED, THEN REFUSED — the 404 posture is unchanged and must stay that
    // way: the caller still learns nothing (the record is written for the org
    // they CLAIMED, readable only by that org's owners). What changes is that the
    // tenant now has a record that somebody probed them, which is the signal a
    // security team actually wants and which a log line nobody retains loses.
    //
    // Recorded only on the FAILURE branches, so the hot success path pays no
    // extra query. Both calls are best-effort by construction (see audit-log.ts:
    // a ledger failure never fails the request).
    await recordAuthzRefusal({
      organizationId: orgId,
      capability,
      actorUserId: userId,
      kind: 'tenant',
    });
    throw new AppError(404, 'Workspace not found');
  }
  if (!roleCan(membership.role, capability)) {
    // A member refused a capability: they already proved they belong, so this is
    // the insubordination / compromised-account signal rather than a tenancy
    // probe, and it carries the actor's real role via the membership above.
    await recordAuthzRefusal({
      organizationId: orgId,
      capability,
      actorUserId: userId,
      kind: 'capability',
    });
    throw new AppError(
      403,
      `Your ${orgRoleLabel(membership.role)} role in this workspace does not allow ${capability}`,
    );
  }
  return membership;
}

/** The Prisma column type, re-exported so routes never import @prisma/client directly. */
export type { OrgRole };