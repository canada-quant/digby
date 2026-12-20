/**
 * ENTERPRISE LICENCE TOKEN — the offline, air-gap-safe half (todo 0c7fedb5).
 *
 * ── WHY A SIGNED TOKEN AND NOT A PHONE-HOME ────────────────────────────────
 * An Enterprise customer may run this with ZERO egress: the air-gapped bundle
 * (todo e1578987) is installed on a network whose whole point is that it cannot
 * reach us. So a licence cannot be "ask the vendor whether this is allowed" —
 * the check has to be decidable from bytes the customer already has. That is
 * what an asymmetric signature buys: ONE public key compiled into the build,
 * and a token the customer pastes in. No network, no clock server, no callout.
 *
 * ── WHY Ed25519 AND NOT AN HMAC ────────────────────────────────────────────
 * An HMAC (what audit-sink signing uses) takes a SHARED secret. Shipping that
 * secret in the product would let any customer mint their own licences, which
 * defeats the entire feature. Ed25519 splits it: the PRIVATE half never leaves
 * the issuer (§ "KEY CUSTODY" in docs/ENTERPRISE_LICENSING.md), the PUBLIC half
 * is compiled in and is worthless to forge against. Node 20 has it natively
 * (`sign(null, data, key)`), so this adds no dependency.
 *
 * ── PURITY ─────────────────────────────────────────────────────────────────
 * This file is a LEAF: no prisma, no express, no logger, no I/O, and `now` is
 * always passed in. Every rule about what a licence means is therefore provable
 * in a unit test with an ephemeral key pair generated at runtime — which is also
 * why no private key is ever committed (see BUILT_IN_LICENCE_PUBLIC_KEY).
 *
 * ── WHAT THIS CANNOT DO (stated here, not hidden) ──────────────────────────
 * This is contractual/accounting enforcement, NOT DRM. The product is AGPL and
 * the customer has the source; anyone willing to edit the binary can remove the
 * check. It exists so that a compliant customer has a machine-readable
 * entitlement record (seats, support tier, expiry, audit trail) and so that
 * accidental drift — an unbudgeted 400th seat, an expired support contract —
 * is visible and loud instead of silently free. Pretending offline enforcement
 * resists a determined operator with source access would be the dishonest
 * version of this document.
 */
import { createPublicKey, sign, verify } from 'node:crypto';

/** Wire-format discriminator. Bump only for an incompatible payload shape. */
export const LICENCE_TOKEN_PREFIX = 'DGL1';

/** The only edition this build knows how to honour. */
export const LICENCE_EDITIONS = ['ENTERPRISE'] as const;
export type LicenceEdition = (typeof LICENCE_EDITIONS)[number];

/**
 * Support tiers we can honour. Deliberately a closed enum: a support tier is a
 * promise about response time, and "whatever string the issuer typed" would let
 * a typo ship a tier nobody has agreed to staff.
 */
export const SUPPORT_TIERS = ['none', 'standard', 'priority', 'premium'] as const;
export type SupportTier = (typeof SUPPORT_TIERS)[number];

/**
 * The entitlements a licence may grant. THE registry — an unknown name in a
 * token is IGNORED (not an error), because a newer issuer may know entitlements
 * this build does not implement yet; refusing the whole licence then would make
 * a customer's valid contract unusable on an older release.
 *
 * Each name maps to a real surface where one exists TODAY. `licence.service.ts`
 * `requireLicenceEntitlement` is the single gate, and its call sites are the SSO
 * config route, the SCIM token-mint route, the audit sink route, the audit export
 * route and every white-label MUTATION in `org-branding.routes.ts`. The last two
 * names below (`deployment.airgap`, `rbac.advanced`) are REGISTERED BUT UNWIRED —
 * sellable, not enforced. `branding.whitelabel` WAS in that set and is now wired
 * (todo 9a19e00a). docs/ENTERPRISE_LICENSING.md §3 marks each YES/NO and is the
 * authority.
 */
export const LICENCE_ENTITLEMENTS = [
  /** SAML 2.0 service-provider federation (todo 3ad2b010). */
  'sso.saml',
  /** OIDC federation (todo 3ad2b010). */
  'sso.oidc',
  /** SCIM 2.0 user/group provisioning (todo 76113a98). */
  'scim.provisioning',
  /** SIEM/webhook audit-log export (todo 39002154). */
  'audit.siem',
  /** Audit-log read + retention control (todo 39002154). */
  'audit.export',
  /** Org-scoped roles beyond MEMBER (todo c45f065e). */
  'rbac.advanced',
  /** Offline air-gapped deployment artefacts (todo e1578987). */
  'deployment.airgap',
  /** Per-organization white-label branding (todo 9a19e00a). */
  'branding.whitelabel',
] as const;
export type LicenceEntitlement = (typeof LICENCE_ENTITLEMENTS)[number];

/** Narrow a string from a token to a known entitlement, or null. */
export function asLicenceEntitlement(value: string): LicenceEntitlement | null {
  return (LICENCE_ENTITLEMENTS as readonly string[]).includes(value)
    ? (value as LicenceEntitlement)
    : null;
}

/** The signed body. ISO-8601 strings, never Date objects — this crosses a wire. */
export interface LicencePayload {
  /** Schema version. Checked before anything else. */
  v: 1;
  /** Stable licence id, quoted in support tickets and in the audit trail. */
  id: string;
  /**
   * The TENANT this licence is for, by slug. Slug and not the uuid because the
   * issuer does not know (and should not need to know) a database id that only
   * exists on the customer's instance — a licence is minted before install.
   * `Organization.slug` is `@unique`, so this is a real binding, and a licence
   * installed on a different tenant is refused (tenant_mismatch).
   */
  orgSlug: string;
  edition: LicenceEdition;
  /** MAXIMUM ACTIVE SEATS. Over this the tenant is in overage — see licence.ts. */
  seats: number;
  entitlements: string[];
  support: {
    tier: SupportTier;
    /** Contract / PO reference. Free text; quoted in admin UI and audit. */
    contractRef: string | null;
    /** Support EXPIRY, which is independent of the licence expiry on purpose. */
    until: string | null;
    /** Response-time promise, in business hours. Null when tier is 'none'. */
    slaHours: number | null;
  };
  issuedAt: string;
  /** Optional future start (a licence issued before its term begins). */
  notBefore: string | null;
  expiresAt: string;
  issuer: string;
  notes: string | null;
}

/** Why a token was accepted or refused. Stable strings — the UI maps them. */
export type LicenceVerdictCode =
  | 'valid'
  | 'malformed'
  | 'unsupported_version'
  | 'bad_signature'
  | 'not_yet_valid'
  | 'expired'
  | 'tenant_mismatch';

export interface LicenceVerdict {
  ok: boolean;
  code: LicenceVerdictCode;
  /** Present whenever the SIGNATURE was good, even if another rule refused it —
   *  an expired licence still has to render its seats/support in the UI. */
  payload: LicencePayload | null;
}

/**
 * THE TRUST ANCHOR.
 *
 * Read from `DIGBY_LICENCE_PUBLIC_KEY` (PEM) when set; otherwise this built-in.
 *
 * WHY THE BUILT-IN IS A DELIBERATE DEAD END: its private half was generated and
 * then destroyed, so no licence can ever be minted that verifies against it. An
 * instance with no configured anchor therefore accepts NO licence — it fails
 * CLOSED, and it ships no usable secret. The authoritative pair is generated by
 * the licence issuer (`npm run licence:keygen`) and its public half is either
 * baked into a release build or set in the operator's env. See
 * docs/ENTERPRISE_LICENSING.md § Key custody.
 *
 * WHY AN ENV OVERRIDE EXISTS AT ALL: a company that licenses Digby internally
 * (issuing to its own subsidiaries) must be able to be its own authority. The
 * override is that door. It is a real trust decision, documented as such: an
 * operator who sets it is re-anchoring the instance, so it is deliberately NOT
 * something a routine deploy changes.
 */
export const BUILT_IN_LICENCE_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\n' +
  'MCowBQYDK2VwAyEA+p1sf4ZsYrWeRFLyreSHsOkU5xn1vl/Zy2/QGoLj6nw=\n' +
  '-----END PUBLIC KEY-----\n';

/** Resolve the anchor without touching anything but `env` (injectable in tests). */
export function resolveLicencePublicKeyKeyPem(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DIGBY_LICENCE_PUBLIC_KEY;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    // Compose env cannot carry real newlines through every path, so accept the
    // common "\n"-escaped form and normalise it once here.
    return configured.includes('\\n') ? configured.replace(/\\n/g, '\n') : configured;
  }
  return BUILT_IN_LICENCE_PUBLIC_KEY;
}

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(text: string): Buffer {
  return Buffer.from(text, 'base64url');
}

/**
 * Serialise a payload for signing. Key order is fixed by this function rather
 * than by object literal insertion order, so a payload rebuilt by a caller with
 * a different construction order still signs to the same bytes.
 *
 * NOTE: verification does NOT re-serialise — it verifies the base64 segment that
 * arrived and then parses it. That is what makes the signature cover the exact
 * bytes on the wire with no canonical-JSON edge cases at all.
 */
export function serialiseLicencePayload(payload: LicencePayload): string {
  return JSON.stringify({
    v: payload.v,
    id: payload.id,
    orgSlug: payload.orgSlug,
    edition: payload.edition,
    seats: payload.seats,
    entitlements: [...payload.entitlements],
    support: {
      tier: payload.support.tier,
      contractRef: payload.support.contractRef,
      until: payload.support.until,
      slaHours: payload.support.slaHours,
    },
    issuedAt: payload.issuedAt,
    notBefore: payload.notBefore,
    expiresAt: payload.expiresAt,
    issuer: payload.issuer,
    notes: payload.notes,
  });
}

/**
 * Mint a token. Issuer-side only — the private key is supplied by the caller and
 * never read from the environment here, so the server process has no way to
 * become a licensing authority by accident.
 */
export function signLicenceToken(payload: LicencePayload, privateKeyPem: string): string {
  const body = serialiseLicencePayload(payload);
  const bodySegment = b64url(Buffer.from(body, 'utf8'));
  const signature = sign(null, Buffer.from(bodySegment, 'utf8'), privateKeyPem);
  return `${LICENCE_TOKEN_PREFIX}.${bodySegment}.${b64url(signature)}`;
}

/** Loose structural validation of a parsed payload. Returns a reason or null. */
function payloadProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return 'payload is not an object';
  const p = raw as Record<string, unknown>;
  if (p.v !== 1) return 'unsupported version';
  if (typeof p.id !== 'string' || p.id.trim() === '') return 'missing id';
  if (typeof p.orgSlug !== 'string' || p.orgSlug.trim() === '') return 'missing orgSlug';
  if (!(LICENCE_EDITIONS as readonly unknown[]).includes(p.edition)) return 'unknown edition';
  if (typeof p.seats !== 'number' || !Number.isInteger(p.seats) || p.seats < 1) return 'bad seats';
  if (!Array.isArray(p.entitlements)) return 'bad entitlements';
  const s = p.support as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object') return 'missing support';
  if (!(SUPPORT_TIERS as readonly unknown[]).includes(s.tier)) return 'unknown support tier';
  for (const key of ['issuedAt', 'expiresAt'] as const) {
    if (typeof p[key] !== 'string' || Number.isNaN(Date.parse(p[key] as string))) return `bad ${key}`;
  }
  return null;
}

/**
 * Verify a token against an explicit public key, tenant and instant.
 *
 * ORDER IS LOAD-BEARING: signature first. Every rule after it is a statement
 * about a payload we have PROVEN was written by the issuer; checking expiry
 * before the signature would let an attacker learn our policy by watching which
 * reason comes back for forged bytes.
 *
 * `expectedOrgSlug` omitted ⇒ no tenant binding (used by the issuance CLI to
 * sanity-check its own output before it is sent to a customer).
 */
export function verifyLicenceToken(
  token: string,
  opts: { publicKeyPem: string; now: Date; expectedOrgSlug?: string | null },
): LicenceVerdict {
  const refuse = (code: LicenceVerdictCode, payload: LicencePayload | null = null): LicenceVerdict => ({
    ok: false,
    code,
    payload,
  });

  if (typeof token !== 'string') return refuse('malformed');
  const trimmed = token.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3) return refuse('malformed');
  const [prefix, bodySegment, signatureSegment] = parts as [string, string, string];
  if (prefix !== LICENCE_TOKEN_PREFIX) return refuse('malformed');
  if (!bodySegment || !signatureSegment) return refuse('malformed');

  let payload: LicencePayload;
  try {
    const decoded = JSON.parse(fromB64url(bodySegment).toString('utf8'));
    if (decoded && typeof decoded === 'object' && (decoded as Record<string, unknown>).v !== 1) {
      // A future version we cannot interpret. Named separately from 'malformed'
      // so the operator gets "upgrade the product", not "your token is garbage".
      return refuse('unsupported_version');
    }
    const problem = payloadProblem(decoded);
    if (problem) return refuse('malformed');
    payload = decoded as LicencePayload;
  } catch {
    return refuse('malformed');
  }

  let signatureOk = false;
  try {
    signatureOk = verify(
      null,
      Buffer.from(bodySegment, 'utf8'),
      createPublicKey(opts.publicKeyPem),
      fromB64url(signatureSegment),
    );
  } catch {
    // An unparsable anchor is an operational fault, not a forged token, but from
    // here they are indistinguishable — refuse, and let the caller surface it.
    return refuse('bad_signature');
  }
  if (!signatureOk) return refuse('bad_signature');

  // ── From here the payload is authentic. ──
  const nowMs = opts.now.getTime();
  if (payload.notBefore) {
    const from = Date.parse(payload.notBefore);
    if (!Number.isNaN(from) && nowMs < from) return refuse('not_yet_valid', payload);
  }
  const expires = Date.parse(payload.expiresAt);
  if (Number.isNaN(expires) || nowMs >= expires) return refuse('expired', payload);

  if (opts.expectedOrgSlug) {
    // Case-insensitive: slugs are lowercased on write, but a token that differs
    // only in case is the same tenant and refusing it would be a support ticket.
    if (payload.orgSlug.trim().toLowerCase() !== opts.expectedOrgSlug.trim().toLowerCase()) {
      return refuse('tenant_mismatch', payload);
    }
  }

  return { ok: true, code: 'valid', payload };
}

/** The entitlements a payload actually grants, narrowed to ones this build knows. */
export function grantedEntitlements(payload: LicencePayload | null): LicenceEntitlement[] {
  if (!payload) return [];
  const out: LicenceEntitlement[] = [];
  for (const name of payload.entitlements) {
    const known = asLicenceEntitlement(name);
    if (known && !out.includes(known)) out.push(known);
  }
  return out;
}

/** Did the payload grant `entitlement`? Unknown names are simply never granted. */
export function payloadGrants(payload: LicencePayload | null, entitlement: LicenceEntitlement): boolean {
  return grantedEntitlements(payload).includes(entitlement);
}