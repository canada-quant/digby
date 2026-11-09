/**
 * Per-organization LICENCE client (Phase 3 Enterprise, todo 63514e72).
 *
 * Mirrors `backend/src/modules/crossmodel/org/licence.routes.ts`:
 *
 *   GET    /crossmodel/orgs/:orgId/licence                     summary (licence:read)
 *   GET    /crossmodel/orgs/:orgId/licence/entitlements        held vs known (licence:read)
 *   POST   /crossmodel/orgs/:orgId/licence/preview             verify, do NOT install (licence:manage)
 *   PUT    /crossmodel/orgs/:orgId/licence                     install / replace (licence:manage)
 *   DELETE /crossmodel/orgs/:orgId/licence                     uninstall (licence:manage)
 *
 * TWO RULES FROM THE SERVER THAT THIS CLIENT MUST NOT "IMPROVE":
 *
 *   1. `unlicensed` is a 200, not a 404. An instance with no licence is a
 *      COMPLETE product — every entitlement allowed, unlimited seats, nothing
 *      gated. A client that treats "no licence" as an error state would tell a
 *      perfectly healthy self-hosted operator that their instance is broken.
 *      That inversion is the single most expensive mistake available on this
 *      surface, so the type keeps `unlicensed` as a first-class state.
 *
 *   2. Preview and install are SEPARATE calls on purpose. `preview` answers
 *      "does this token verify for this tenant?" and writes nothing but an audit
 *      row when it FAILS; `put` is the irreversible one. The UI flow is
 *      paste → preview → install, and this client exposes no combined helper
 *      because collapsing them is how a wrong-tenant token gets installed.
 *
 * The token is a bearer document for commercial terms. It is passed straight
 * through and never cached, logged or stashed in state beyond the input field.
 */

import apiClient from '@/lib/api-client';

export type LicenceState = 'unlicensed' | 'licensed' | 'degraded';

/** Stable strings from `licence.token.ts` — the UI maps them to sentences. */
export type LicenceVerdictCode =
  | 'valid'
  | 'malformed'
  | 'unsupported_version'
  | 'bad_signature'
  | 'not_yet_valid'
  | 'expired'
  | 'tenant_mismatch';

export type SupportTier = 'none' | 'standard' | 'priority' | 'premium';

/** Every entitlement this BUILD knows. A token may grant a subset. */
export type LicenceEntitlement =
  | 'sso.saml'
  | 'sso.oidc'
  | 'scim.provisioning'
  | 'audit.siem'
  | 'audit.export'
  | 'rbac.advanced'
  | 'branding.whitelabel'
  | 'deployment.airgap'
  | string;

export interface SeatState {
  /** The licensed cap, or null when unlicensed (unlimited). */
  limit: number | null;
  used: number;
  overage: number;
  /** False only when a licence is in force AND used >= limit. */
  canAddSeat: boolean;
}

export interface SupportState {
  tier: SupportTier;
  contractRef: string | null;
  /** Support end (contract) — may differ from licence expiry. */
  until: string | null;
  slaHours: number | null;
  /** Is the support window still open AT THE QUERY INSTANT? */
  active: boolean;
}

/** What a read returns. No token, no key material. */
export interface LicenceSummary {
  state: LicenceState;
  code: LicenceVerdictCode;
  licenceId: string | null;
  edition: string | null;
  orgSlug: string | null;
  seats: SeatState;
  entitlements: LicenceEntitlement[];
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

export interface LicenceEntitlementsView {
  state: LicenceState;
  /**
   * 'unlicensed' — nothing installed, so nothing is gated and every entitlement
   *                is available (the complete-product rule).
   * 'licence'    — granted by the verified token.
   * 'grace'      — expired but still inside the grace window.
   */
  source: 'unlicensed' | 'licence' | 'grace';
  held: LicenceEntitlement[];
  known: readonly LicenceEntitlement[];
  missing: LicenceEntitlement[];
  degradedReason: string | null;
}

export interface LicencePreview {
  ok: boolean;
  code: LicenceVerdictCode;
  /** Does the token's orgSlug match THIS tenant? */
  tenantMatches: boolean;
  /** Null only when the signature did not hold — never render terms we could
   *  not authenticate. */
  licence: LicenceSummary | null;
}

export class OrgLicenceRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'OrgLicenceRequestError';
    this.status = status;
    this.code = code;
  }
}

function fail(e: any, fallback: string): never {
  const status = e?.response?.status ?? 0;
  const message = e?.response?.data?.error?.message ?? e?.response?.data?.message ?? fallback;
  const code = e?.response?.data?.error?.code ?? null;
  throw new OrgLicenceRequestError(message, status, code);
}

export const orgLicenceApi = {
  /** Current state. A tenant with no licence returns `state:'unlicensed'` — a
   *  normal 200, never an error. */
  async get(orgId: string): Promise<LicenceSummary> {
    try {
      const { data } = await apiClient.get(`/crossmodel/orgs/${orgId}/licence`);
      return data.data;
    } catch (e) {
      fail(e, 'Could not read the licence for this workspace.');
    }
  },

  /** Which of the known entitlements this tenant actually holds — the answer an
   *  admin needs when a feature is refused. */
  async entitlements(orgId: string): Promise<LicenceEntitlementsView> {
    try {
      const { data } = await apiClient.get(`/crossmodel/orgs/${orgId}/licence/entitlements`);
      return data.data;
    } catch (e) {
      fail(e, 'Could not read the licence entitlements for this workspace.');
    }
  },

  /** Verify a candidate token WITHOUT installing it. Writes nothing on success
   *  (only a denial is audited). */
  async preview(orgId: string, token: string): Promise<LicencePreview> {
    try {
      const { data } = await apiClient.post(`/crossmodel/orgs/${orgId}/licence/preview`, { token });
      return data.data;
    } catch (e) {
      fail(e, 'Could not verify that licence token.');
    }
  },

  /** Install or replace. OWNER-only server-side (`licence:manage`). Refuses any
   *  token that does not fully verify — a stored-but-invalid token would put the
   *  tenant in `degraded`, which refuses configuration changes they may hold a
   *  valid contract for. */
  async install(orgId: string, token: string): Promise<LicenceSummary> {
    try {
      const { data } = await apiClient.put(`/crossmodel/orgs/${orgId}/licence`, { token });
      return data.data;
    } catch (e) {
      fail(e, 'Could not install that licence.');
    }
  },

  /** Uninstall, returning the tenant to the complete unlicensed product. */
  async remove(orgId: string): Promise<LicenceSummary> {
    try {
      const { data } = await apiClient.delete(`/crossmodel/orgs/${orgId}/licence`);
      return data.data;
    } catch (e) {
      fail(e, 'Could not uninstall the licence.');
    }
  },
};

/** Human sentences for the verdict codes. Kept next to the type so a new code
 *  cannot ship without an explanation an operator can act on. */
export const VERDICT_COPY: Record<LicenceVerdictCode, string> = {
  valid: 'This licence is valid for this workspace.',
  malformed: 'This is not a well-formed licence token — check nothing was cut off when it was copied.',
  unsupported_version:
    'This token uses a newer licence format than this build understands. The INSTANCE is fine — upgrade the instance, not the licence.',
  bad_signature: 'The signature does not verify. The token is damaged or was not issued by Digby.',
  not_yet_valid: 'This licence is not valid yet — check the contract start date.',
  expired: 'This licence has expired. Entitlements continue only inside the grace window.',
  tenant_mismatch: 'This licence was issued to a DIFFERENT workspace and cannot be installed here.',
};

/** Support tiers, in the order an operator reads them. */
export const SUPPORT_TIER_LABELS: Record<SupportTier, string> = {
  none: 'No support contract',
  standard: 'Standard',
  priority: 'Priority',
  premium: 'Premium',
};