/**
 * Shared branding core — Phase 1 of the Digby product family
 * (Self-Hosted → Cloud → Enterprise; todo d2d32b57, owner requirement
 * 2026-11-05).
 *
 * ONE pure resolver that every surface (browser metadata, PWA manifest, login,
 * loading/spinner, error, public-share pages, chat chrome) reads. An operator
 * rebrands a self-hosted instance with ENVIRONMENT VARIABLES + an asset
 * directory — never by editing source.
 *
 * Contract (pinned by lib/branding/branding.test.ts):
 *  - Unset / empty / invalid ⇒ today's Digby value, byte-for-byte. A bad value
 *    must never blank a logo, break metadata, or throw at boot.
 *  - Values are TEXT and SAME-ORIGIN PATHS only. A path with a scheme, a
 *    protocol-relative `//`, or a `..` segment is rejected (an operator value
 *    must never become an off-site script/image origin or escape a directory).
 *  - Every asset has a static twin so `prefers-reduced-motion` and a missing
 *    file both still render something (never a broken-image box).
 *
 * WHERE VALUES ARE READ: server-side `process.env` (var names below are the
 * contract — `DIGBY_BRAND_*`). Static routes bake them at BUILD time, which is
 * why docs/SELF_HOST.md tells operators to set them BEFORE `docker compose up
 * --build`. The only request-time read is the operator asset DIRECTORY
 * (app/branding/asset/[...path]/route.ts), so a logo file can be swapped
 * without a rebuild.
 */

import { isSelfHostedBuild } from '@/lib/site/instance';

/**
 * The address THIS instance offers its readers — the ONE resolver behind
 * `Branding.contactEmail`.
 *
 * Cloud ⇒ the shipped address, byte-for-byte. Self-host ⇒ only an EXPLICITLY
 * configured `DIGBY_OPERATOR_CONTACT_EMAIL`, and null when unset — never a
 * fallback to OUR mailbox, which is the false claim this exists to prevent.
 * A malformed value is refused for the same reason: a broken `mailto:` is worse
 * than none.
 *
 * `lib/site/legal.ts` resolves the SAME address for /privacy and /terms from the
 * same env var; the two must agree, because the footers and the legal pages are
 * read by the same person in the same visit.
 */
export function resolveContactEmail(env: BrandingEnv = {}): string | null {
  if (!isSelfHostedBuild(env)) return DEFAULT_CONTACT_EMAIL;
  // Markup (<>) and control chars are stripped and the result capped at the
  // RFC 5321 maximum — every other operator-supplied branding value is
  // length-capped and markup-stripped (cleanText); the one value that reaches
  // a mailto: href and a JSON-LD node must not be the exception (review
  // round 4). A stripped-then-invalid address is refused, not repaired.
  const raw = String(env.DIGBY_OPERATOR_CONTACT_EMAIL ?? '')
    .replace(/[<>\u0000-\u001f\u007f]/g, '')
    .trim();
  return raw && raw.length <= 254 && CONTACT_EMAIL_RE.test(raw) ? raw : null;
}

/** The shipped identity — every default below is what Digby renders today. */
export const DEFAULT_CONTACT_EMAIL = 'digby@digby.ai';

/**
 * A loose address shape — no whitespace, one @, a dotted domain.
 *
 * Kept HERE (not imported from lib/site/legal.ts) because the dependency runs
 * the other way: legal.ts imports `brandingFromEnv`, so importing back would be
 * a cycle. One predicate, used by the one resolver below.
 */
const CONTACT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The shipped Cloud identity — every default below is what Digby renders today.
 *
 * ⚠ NOT INSTANCE-SAFE ON ITS OWN (L2/R2b, todo 3c01f38c). This sentence makes
 * three factual claims about OUR production topology: Canadian hardware,
 * files stored in Canada, double-checked answers. All three are false or
 * unverifiable on a stranger's server, and this value reaches
 * `<meta name="description">` (app/layout.tsx) and the JSON-LD on EVERY page —
 * the front door, not just a card. A self-host must resolve
 * `defaultDescription(env)`, never this constant directly.
 */
export const CLOUD_DESCRIPTION =
  'Digby is a Canadian AI assistant: open-weight AI models running on Canadian hardware, your chats, memory and files stored in Canada, live web search, and double-checked answers.';

/** Back-compat alias: the shipped Cloud description (what production renders). */
export const DEFAULT_DESCRIPTION = CLOUD_DESCRIPTION;

/**
 * A self-host's default description. Deliberately makes NO residency claim and
 * NO capability claim: "double-checked answers" is FALSE on the usual
 * single-endpoint install, which renders no check pill at all
 * (docs/SELF_HOST.md § "A single-model instance gets no second opinion"). That
 * capability claim is the same defect class this gate exists to remove — see
 * the F1 finding on SELFHOST_OG_FOOTER.
 */
export const SELFHOST_DESCRIPTION =
  'Private AI you run yourself: open-weight models, live web search, and your data on hardware you control.';

/**
 * The description a build defaults to. PURE and env-parameterized so a test can
 * execute both halves. Production is the floor: unset/prod ⇒ CLOUD_DESCRIPTION
 * byte-for-byte.
 */
export function defaultDescription(env: BrandingEnv = {}): string {
  return isSelfHostedBuild(env) ? SELFHOST_DESCRIPTION : CLOUD_DESCRIPTION;
}

/**
 * The title suffix a build defaults to — INSTANCE-AWARE like the description
 * (L2/R2b review round 4, the public port): the shipped "Private, Canadian AI
 * Assistant" is a residency claim on a stranger's server, and it reached the
 * <title> of every unbranded self-host. Cloud ⇒ byte-for-byte the shipped
 * suffix; an operator who sets DIGBY_BRAND_TITLE_SUFFIX keeps theirs.
 */
export const SELFHOST_TITLE_SUFFIX = 'Private AI you run yourself';

export function defaultTitleSuffix(env: BrandingEnv = {}): string {
  return isSelfHostedBuild(env) ? SELFHOST_TITLE_SUFFIX : DEFAULT_BRANDING.titleSuffix;
}

export interface BrandingAssets {
  /** Full horizontal/mark logo — login panel, error page, share headers, site chrome. */
  logo: string;
  /** Compact mark — the sidebar brand row, install prompt, small chrome. */
  logoCompact: string;
  /** Optional per-scheme overrides; absent ⇒ `logo` is used in both. */
  logoLight: string | null;
  logoDark: string | null;
  /** The animated loader (a GIF/SVG/APNG) and its static twin. */
  spinner: string;
  spinnerStatic: string;
  favicon16: string;
  favicon32: string;
  icon192: string;
  icon512: string;
  appleTouchIcon: string;
}

export interface BrandingTheme {
  /** Browser-chrome / PWA theme colour per scheme. */
  light: string;
  dark: string;
  /** PWA splash background per scheme. */
  backgroundLight: string;
  backgroundDark: string;
}

export interface Branding {
  /** Display name — "Digby" unless the operator set DIGBY_BRAND_NAME. */
  name: string;
  /** Home-screen / tight-space name (≤ 16 chars). Defaults to `name`. */
  shortName: string;
  /** One-line promise (login panel, site meta). */
  tagline: string;
  /** Meta description / manifest description. */
  description: string;
  /**
   * The address THIS instance offers its readers, or null when it offers none.
   *
   * Added by the L2/R2–R7 review (round 3, blocking finding): the login footer
   * and the chat-home footer each hardcoded `mailto:digby@digby.ai`, so on every
   * self-hosted install the operator's own users were routed to OUR mailbox —
   * the precise false claim /privacy and /terms had just stopped making, still
   * asserted two inches below them. Carrying the address on the branding
   * snapshot is what lets those CLIENT surfaces resolve it without reading
   * `process.env` (a client bundle cannot see `DIGBY_OPERATOR_CONTACT_EMAIL`).
   * Cloud ⇒ 'digby@digby.ai'; a self-host ⇒ the operator's own, or null.
   */
  contactEmail: string | null;
  /** Accessible text for logo imagery (alt / aria-label). */
  logoAlt: string;
  /** `<title>` default: `${name} — ${titleSuffix}`. */
  title: string;
  titleSuffix: string;
  assets: BrandingAssets;
  theme: BrandingTheme;
  /** True when nothing was overridden (lets a surface skip work). */
  isDefault: boolean;
}

/** The brand name's hard cap — a 200-char name destroys every header layout. */
export const NAME_MAX = 40;
export const SHORT_NAME_MAX = 16;
export const TAGLINE_MAX = 140;
export const DESCRIPTION_MAX = 400;
export const ALT_MAX = 120;
export const TITLE_SUFFIX_MAX = 80;

/** Hex colours only — anything else could break the manifest / meta tag. */
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** A same-origin absolute path: one leading slash, no scheme, no `//`, no `..`. */
const LOCAL_PATH = /^\/(?!\/)[A-Za-z0-9._~\-/ %]+$/;

/** Text sanitiser: trims, collapses whitespace, drops control chars and angle
 *  brackets (never let an operator value inject markup), enforces a cap. An
 *  out-of-contract value falls back instead of throwing. */
export function cleanText(raw: unknown, fallback: string, max: number): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > max) return fallback;
  return s;
}

/** Path sanitiser: same-origin absolute path or the fallback. Rejects
 *  `https://…`, `//evil.example/x`, `javascript:…`, `a/../b`, and empty. */
export function cleanPath(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (!s || s.length > 300) return fallback;
  if (!LOCAL_PATH.test(s)) return fallback;
  if (s.includes('..')) return fallback;
  return s;
}

export function cleanHex(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  return HEX.test(s) ? s.toLowerCase() : fallback;
}

/** Defaults, in one place so tests and docs can read them. */
export const DEFAULT_BRANDING: Branding = {
  name: 'Digby',
  shortName: 'Digby',
  tagline: 'Ask once. Get the best of every AI.',
  description: DEFAULT_DESCRIPTION,
  contactEmail: DEFAULT_CONTACT_EMAIL,
  logoAlt: 'Digby',
  title: 'Digby — Private, Canadian AI Assistant',
  titleSuffix: 'Private, Canadian AI Assistant',
  assets: {
    logo: '/digbyhat.png',
    logoCompact: '/digbyhat.png',
    logoLight: null,
    logoDark: null,
    spinner: '/digbyspin.gif',
    spinnerStatic: '/digbyhat.png',
    favicon16: '/favicon-16x16.png',
    favicon32: '/favicon-32x32.png',
    icon192: '/icon-192x192.png',
    icon512: '/icon-512x512.png',
    appleTouchIcon: '/apple-touch-icon.png',
  },
  theme: { light: '#ffffff', dark: '#171717', backgroundLight: '#ffffff', backgroundDark: '#171717' },
  isDefault: true,
};

export type BrandingEnv = Record<string, string | undefined>;

/** The shipped public origin — what every unset resolver returns. */
export const DEFAULT_SITE_URL = 'https://digby.ai';

/**
 * The public origin browsers use for THIS instance (L2 decoupling, todo
 * 3c01f38c). Canonical URLs, Open Graph, the sitemap and JSON-LD all claimed
 * `https://digby.ai` on every self-host, so a stranger's instance emitted
 * canonicals pointing at ours.
 *
 * Order: an explicit NEXT_PUBLIC_SITE_URL wins; then the canonical self-host key
 * SELFHOST_PUBLIC_URL; then FRONTEND_URL's first entry. Unset ⇒ the shipped
 * origin, byte-for-byte — production sets none of these for the frontend build,
 * so its output is unchanged. Static routes bake this at BUILD time, which is
 * why docs/SELF_HOST.md tells operators to rebuild the frontend after a change.
 */
export function resolveSiteUrl(env: BrandingEnv = process.env): string {
  const candidates = [
    pick(env, 'NEXT_PUBLIC_SITE_URL'),
    pick(env, 'SELFHOST_PUBLIC_URL'),
    (pick(env, 'FRONTEND_URL') ?? '').split(',')[0].trim(),
  ];
  for (const raw of candidates) {
    if (!raw || raw.length > 300) continue;
    const s = raw.replace(/\/+$/, '');
    if (/^https?:\/\/[^\s]+$/i.test(s)) return s;
  }
  return DEFAULT_SITE_URL;
}

/** Server-side helper: the site origin from the live process env. */
export function siteUrlFromEnv(env: BrandingEnv = process.env): string {
  return resolveSiteUrl(env);
}

const pick = (env: BrandingEnv, key: string): string | undefined => {
  const v = env[key];
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
};

/**
 * Resolve the operator's branding from an env map. PURE — no I/O, no globals,
 * so it is unit-testable and safe in a client bundle (the caller passes
 * `process.env` on the server, or a serialized snapshot in the provider).
 */
export function resolveBranding(env: BrandingEnv = {}): Branding {
  const d = DEFAULT_BRANDING;
  // The description default is INSTANCE-AWARE (L2/R2b): the shipped sentence
  // claims Canadian residency AND "double-checked answers", neither of which is
  // true on a stranger's server. Everything else still defaults to d.
  const defaultDesc = defaultDescription(env);

  const name = cleanText(pick(env, 'DIGBY_BRAND_NAME'), d.name, NAME_MAX);
  const shortName = cleanText(pick(env, 'DIGBY_BRAND_NAME_SHORT'), name.slice(0, SHORT_NAME_MAX), SHORT_NAME_MAX);
  const titleSuffix = cleanText(pick(env, 'DIGBY_BRAND_TITLE_SUFFIX'), defaultTitleSuffix(env), TITLE_SUFFIX_MAX);
  const title = cleanText(pick(env, 'DIGBY_BRAND_TITLE'), `${name} — ${titleSuffix}`, NAME_MAX + TITLE_SUFFIX_MAX + 8);

  // The full logo resolves FIRST: the per-scheme variants fall back to it, not
  // to the shipped mark — a typo'd light variant must not reintroduce Digby's
  // hat on a rebranded instance (independent review 2026-11-05).
  const logo = cleanPath(pick(env, 'DIGBY_BRAND_LOGO'), d.assets.logo);

  const assets: BrandingAssets = {
    logo,
    logoCompact: cleanPath(pick(env, 'DIGBY_BRAND_LOGO_COMPACT'), ''),
    logoLight: pick(env, 'DIGBY_BRAND_LOGO_LIGHT') ? cleanPath(pick(env, 'DIGBY_BRAND_LOGO_LIGHT'), logo) : null,
    logoDark: pick(env, 'DIGBY_BRAND_LOGO_DARK') ? cleanPath(pick(env, 'DIGBY_BRAND_LOGO_DARK'), logo) : null,
    spinner: cleanPath(pick(env, 'DIGBY_BRAND_SPINNER'), d.assets.spinner),
    // The static twin defaults to the (possibly branded) logo — a spinner with
    // no static twin must still resolve to a real image.
    spinnerStatic: cleanPath(pick(env, 'DIGBY_BRAND_SPINNER_STATIC'), ''),
    favicon16: cleanPath(pick(env, 'DIGBY_BRAND_FAVICON_16'), d.assets.favicon16),
    favicon32: cleanPath(pick(env, 'DIGBY_BRAND_FAVICON_32'), d.assets.favicon32),
    icon192: cleanPath(pick(env, 'DIGBY_BRAND_ICON_192'), d.assets.icon192),
    icon512: cleanPath(pick(env, 'DIGBY_BRAND_ICON_512'), d.assets.icon512),
    appleTouchIcon: cleanPath(pick(env, 'DIGBY_BRAND_APPLE_TOUCH_ICON'), d.assets.appleTouchIcon),
  };
  // Compact defaults to the compact mark → the full logo, never to Digby's hat
  // when the operator supplied their own logo.
  if (!assets.logoCompact) assets.logoCompact = assets.logo;
  if (!assets.spinnerStatic) assets.spinnerStatic = assets.logo;

  const branding: Branding = {
    name,
    shortName,
    tagline: cleanText(pick(env, 'DIGBY_BRAND_TAGLINE'), d.tagline, TAGLINE_MAX),
    description: cleanText(pick(env, 'DIGBY_BRAND_DESCRIPTION'), defaultDesc, DESCRIPTION_MAX),
    contactEmail: resolveContactEmail(env),
    logoAlt: cleanText(pick(env, 'DIGBY_BRAND_LOGO_ALT'), name, ALT_MAX),
    title,
    titleSuffix,
    assets,
    theme: {
      light: cleanHex(pick(env, 'DIGBY_BRAND_THEME_COLOR'), d.theme.light),
      dark: cleanHex(pick(env, 'DIGBY_BRAND_THEME_COLOR_DARK'), d.theme.dark),
      backgroundLight: cleanHex(pick(env, 'DIGBY_BRAND_BACKGROUND_COLOR'), d.theme.backgroundLight),
      backgroundDark: cleanHex(pick(env, 'DIGBY_BRAND_BACKGROUND_COLOR_DARK'), d.theme.backgroundDark),
    },
    isDefault: true,
  };
  branding.isDefault = isDefaultBranding(branding, defaultDesc, defaultTitleSuffix(env));
  return branding;
}

/**
 * Is this the SHIPPED identity (nothing operator-supplied)? `expectedDesc` is the
 * instance-appropriate default, NOT `DEFAULT_BRANDING.description`: on a
 * self-host the default description is legitimately different, and comparing
 * against the Cloud sentence would flip isDefault to false for an untouched
 * install — which flips the OG card from the operator's own host to "Digby"
 * (og.tsx `isDefault ? ogHost() : name`). The default DESCRIPTION is
 * instance-aware; "is this the default" must be measured against it.
 */
function isDefaultBranding(b: Branding, expectedDesc: string = DEFAULT_BRANDING.description, expectedTitleSuffix: string = DEFAULT_BRANDING.titleSuffix): boolean {
  const d = DEFAULT_BRANDING;
  return (
    b.name === d.name &&
    b.shortName === d.shortName &&
    b.tagline === d.tagline &&
    b.description === expectedDesc &&
    b.logoAlt === d.logoAlt &&
    // The title suffix is instance-aware for the same reason as the
    // description (review round 4): the shipped "Private, Canadian AI
    // Assistant" is a residency claim on a self-host. "Is this the default"
    // is measured against the INSTANCE's default, never the Cloud one —
    // else an untouched self-host would flip isDefault and lose its own
    // hostname on the OG card (og.tsx `isDefault ? ogHost() : name`).
    b.titleSuffix === expectedTitleSuffix &&
    b.title === `${d.name} — ${expectedTitleSuffix}` &&
    JSON.stringify(b.assets) === JSON.stringify(d.assets) &&
    JSON.stringify(b.theme) === JSON.stringify(d.theme)
  );
}

/** Server-side helper: resolve from the live process env (build time for
 *  static routes, request time for dynamic ones). */
export function brandingFromEnv(env: BrandingEnv = process.env): Branding {
  return resolveBranding(env);
}

/** The logo to use for a given colour scheme (falls back to the main logo). */
export function logoForScheme(b: Branding, scheme: 'light' | 'dark'): string {
  return (scheme === 'dark' ? b.assets.logoDark : b.assets.logoLight) ?? b.assets.logo;
}

/**
 * Can this logo go through `next/image`? The optimizer refuses SVG unless
 * `dangerouslyAllowSVG` is set (next.config.ts does not set it — a 400, not a
 * render), so an operator SVG must render through a plain <img> instead.
 * Unknown extensions are treated as raster: the optimizer's own error path
 * already degrades to the shipped mark.
 */
export function logoIsRaster(src: string): boolean {
  const path = src.split(/[?#]/)[0].toLowerCase();
  return !path.endsWith('.svg');
}

/**
 * Substitute the product name inside AUTHORED copy (site page titles, ledes,
 * guide titles). Used only where the string is data rather than a JSX
 * expression, so the brand name still reaches metadata a self-hoster never
 * sees in source.
 *
 * Deliberately narrow: it rewrites the standalone word "Digby" (and nothing
 * else), and returns the input untouched when the operator kept the default,
 * so the shipped copy is byte-identical. It is NOT applied to long-form body
 * prose — that copy is editorial and stays as authored (docs/SELF_HOST.md says
 * so explicitly).
 */
export function brandText(raw: string, b: Branding = DEFAULT_BRANDING): string {
  if (!raw || b.name === DEFAULT_BRANDING.name) return raw;
  return raw.replace(/\bDigby\b/g, b.name);
}
