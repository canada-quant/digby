/**
 * TENANT branding overlay — the PER-ORGANIZATION layer (Phase 3 Enterprise,
 * todo 9a19e00a).
 *
 * Three layers can influence what a user sees, and their precedence is deliberate:
 *
 *   1. the SERVER SNAPSHOT   — env overrides or the shipped Digby identity,
 *                              resolved at build time and correct for no-JS
 *                              visitors and the first paint;
 *   2. the INSTANCE PACK     — the operator's seasonal skin (`applyPack`), the
 *                              same for every tenant on the install;
 *   3. the TENANT BRANDING   — this file. ONE organization's own identity.
 *
 * Tenant WINS over instance. That ordering is the whole point of white-label: an
 * Enterprise customer who has uploaded their own logo must not have it replaced
 * by the operator's holiday skin, and a tenant that has configured nothing must
 * keep seeing the instance skin exactly as before. So this merge is applied LAST,
 * and it is presence-driven at the provider: no active tenant branding ⇒ the
 * value passed in comes back untouched.
 *
 * WHY A SEPARATE MERGE FUNCTION AND NOT A `source` FLAG ON `applyPack`. The asset
 * URL differs (a tenant asset is resolved from the caller's membership —
 * `/branding/me/asset/:slot` — with no pack id in the path, because there is no
 * org id the client could be trusted with), and the two failures are unrelated: a
 * broken tenant payload must not discard a good instance pack. Two small pure
 * functions keep each one independently testable and independently failable.
 */
import type { Branding, BrandingAssets } from './index';
import { PACK_SLOTS, type PackManifest, type PackSlot } from './pack';

/** The payload of `GET /api/crossmodel/branding/me`. */
export interface ActiveOrgBranding {
  revisionId: string;
  manifest: PackManifest;
  assets: Array<{ slot: PackSlot; mimeType?: string; width?: number | null; height?: number | null; sha256?: string; sizeBytes?: number }>;
  activatedAt: string | null;
}

/**
 * The URL for one slot of the CALLER'S OWN org branding.
 *
 * No org id, and no revision id, in the path — the server derives the org from
 * the authenticated caller and serves only its ACTIVE revision. That is not a
 * convenience: it means there is no caller-controlled identifier here to tamper
 * with, so a client cannot even attempt a cross-tenant asset read.
 */
export function orgBrandingAssetUrl(slot: PackSlot): string {
  return `/api/crossmodel/branding/me/asset/${encodeURIComponent(slot)}`;
}

/**
 * Parse the untrusted payload into `ActiveOrgBranding`, or null.
 *
 * Same defensive posture as `parseActivePack`: this is network input, so a proxy
 * error page, an HTML 502 or a half-migrated shape must all degrade to "no tenant
 * branding" and leave whatever is already showing. Never throws — it is called
 * inside a provider that wraps the whole app.
 */
export function parseActiveOrgBranding(raw: unknown): ActiveOrgBranding | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = (raw as Record<string, unknown>).data;
  if (!data || typeof data !== 'object') return null;
  const b = (data as Record<string, unknown>).branding;
  if (!b || typeof b !== 'object') return null;
  const p = b as Record<string, unknown>;
  if (typeof p.revisionId !== 'string' || !p.revisionId) return null;
  const manifest = p.manifest;
  if (!manifest || typeof manifest !== 'object') return null;

  const assets = Array.isArray(p.assets) ? p.assets : [];
  const refs: ActiveOrgBranding['assets'] = [];
  for (const a of assets) {
    if (!a || typeof a !== 'object') continue;
    const slot = (a as Record<string, unknown>).slot;
    // Unknown slots are dropped on the way in rather than written into the assets
    // map — an unrecognised key would be an unreachable-but-live entry the type
    // system could not catch.
    if (typeof slot !== 'string' || !(PACK_SLOTS as readonly string[]).includes(slot)) continue;
    refs.push({
      slot: slot as PackSlot,
      mimeType: typeof (a as any).mimeType === 'string' ? (a as any).mimeType : 'application/octet-stream',
      width: typeof (a as any).width === 'number' ? (a as any).width : null,
      height: typeof (a as any).height === 'number' ? (a as any).height : null,
      sha256: typeof (a as any).sha256 === 'string' ? (a as any).sha256 : '',
      sizeBytes: typeof (a as any).sizeBytes === 'number' ? (a as any).sizeBytes : 0,
    });
  }

  const m = manifest as Record<string, unknown>;
  const theme = (m.theme && typeof m.theme === 'object' ? m.theme : {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    revisionId: p.revisionId,
    manifest: {
      name: text(m.name),
      shortName: text(m.shortName),
      tagline: text(m.tagline),
      description: text(m.description),
      logoAlt: text(m.logoAlt),
      titleSuffix: text(m.titleSuffix),
      theme: {
        light: text(theme.light),
        dark: text(theme.dark),
        backgroundLight: text(theme.backgroundLight),
        backgroundDark: text(theme.backgroundDark),
      },
    },
    assets: refs,
    activatedAt: typeof p.activatedAt === 'string' ? p.activatedAt : null,
  };
}

/**
 * Merge the tenant's branding over whatever is already resolved. PURE and total:
 * never throws, never returns a field the shipped defaults cannot back.
 *
 * A field the tenant supplies wins; everything else keeps the input. The two
 * fallback ladders are the SAME ones the shared core applies (and that
 * `applyPack` applies), on purpose — a reduced-motion user must never land on an
 * empty frame, and a compact mark the tenant did not draw should follow the logo
 * they did:
 *
 *   spinnerStatic missing  → the tenant's own logo (else the incoming static twin)
 *   logoCompact missing    → the tenant's own logo (else the incoming compact)
 */
export function applyOrgBranding(base: Branding, org: ActiveOrgBranding | null | undefined): Branding {
  if (!org || !org.manifest) return base;

  const m = org.manifest;
  const assets: BrandingAssets = { ...base.assets };
  for (const a of org.assets ?? []) {
    if ((PACK_SLOTS as readonly string[]).includes(a.slot)) {
      assets[a.slot] = orgBrandingAssetUrl(a.slot);
    }
  }

  // Reduced-motion twin: only synthesise when the tenant actually supplied an
  // animated spinner. If they supplied neither, the incoming value (shipped mark or
  // instance pack) stays — that is the "presence-driven" rule at asset level.
  if (assets.spinner !== base.assets.spinner && assets.spinnerStatic === base.assets.spinnerStatic) {
    assets.spinnerStatic = assets.logo;
  }
  if (assets.logo !== base.assets.logo && assets.logoCompact === base.assets.logoCompact) {
    assets.logoCompact = assets.logo;
  }

  const name = m.name || base.name;
  return {
    ...base,
    name,
    shortName: m.shortName || base.shortName,
    tagline: m.tagline || base.tagline,
    description: m.description || base.description,
    logoAlt: m.logoAlt || name,
    titleSuffix: m.titleSuffix || base.titleSuffix,
    // Same single derivation as the core: a tenant that changes only its name still
    // gets a coherent <title>.
    title: `${name} — ${m.titleSuffix || base.titleSuffix}`,
    assets,
    theme: {
      light: m.theme?.light || base.theme.light,
      dark: m.theme?.dark || base.theme.dark,
      backgroundLight: m.theme?.backgroundLight || base.theme.backgroundLight,
      backgroundDark: m.theme?.backgroundDark || base.theme.backgroundDark,
    },
    // Tenant branding in force is a rebrand by definition.
    isDefault: false,
  };
}