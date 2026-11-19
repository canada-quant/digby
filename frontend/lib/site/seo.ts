/**
 * Metadata + schema.org JSON-LD builders for the public site (pure — unit
 * tested in seo.test.ts). Every page gets: a canonical URL on digby.ai, Open
 * Graph + Twitter cards, and the structured data that fits it (Organization +
 * WebSite + SoftwareApplication on the home, BreadcrumbList everywhere,
 * FAQPage where a page has FAQs, Article on the guides).
 */
import type { Metadata } from 'next';
import { SITE_NAME, SITE_URL, type Faq, type LearnArticle, type SitePage } from './content';
import { pricingOfferDescription, pricingOfferPrice } from './pricing';
import { DEFAULT_SITE_URL, brandText, brandingFromEnv, resolveSiteUrl } from '@/lib/branding';
import { operatorContactEmail } from './legal';
import type { LegalEnv } from './legal';
import { isSelfHostedBuild } from './instance';

// Shared branding core (todo d2d32b57): a self-hosted operator's name /
// description / logo replace Digby's in every metadata + schema.org node.
// Nothing set ⇒ the shipped Digby strings, byte-identical to before.
const branding = brandingFromEnv();

export const DEFAULT_TITLE = branding.title;
export const DEFAULT_DESCRIPTION = branding.description;

/** The default social card (app/opengraph-image.tsx). Pages that set their own
 *  openGraph object must name it — a segment's metadata object replaces the
 *  inherited file-based image. */
export const OG_IMAGE = '/opengraph-image';

export const absoluteUrl = (path: string) => (path === '/' ? SITE_URL : `${SITE_URL}${path.startsWith('/') ? path : `/${path}`}`);

/**
 * D1 residual (todo 89c05fc8): the base every schema.org `@id`/`url`/`logo`/
 * `image` is built on. Cloud and an origin-configured self-host keep SITE_URL
 * (absolute, byte-identical to the shipped nodes). An ORIGINLESS self-host
 * uses '' — the `ld+json` script is emitted VERBATIM (Next never rewrites it
 * against metadataBase), so a relative @id ('/#organization') reaches the
 * consumer, and JSON-LD 1.1 resolves it against the document's own base.
 * Omitting the ids instead would break the graph's internal references (the
 * publisher/@id links), so RELATIVE is the honest carrier — the JSON-LD
 * counterpart of the relative canonical D1 hoists into the page.
 */
const ldBase = (env: Record<string, string | undefined> = process.env) => (isOriginlessSelfHost(env) ? '' : resolveSiteUrl(env));

/** The root an LD node's `url` claims — '/' on an originless build (an empty
 *  string would be a malformed claim, not a relative one). */
const ldRoot = (env: Record<string, string | undefined> = process.env) => ldBase(env) || '/';

/** absoluteUrl's JSON-LD twin: absolute on Cloud / an origin-configured
 *  self-host, relative on an originless build. Identical output to
 *  absoluteUrl whenever ldBase() is SITE_URL, so Cloud nodes stay
 *  byte-identical. Env-parameterized like the other pure helpers (D3 house
 *  pattern) so a test can execute both halves. */
export const ldAbsoluteUrl = (path: string, env: Record<string, string | undefined> = process.env) =>
  path === '/' ? ldRoot(env) : `${ldBase(env)}${path.startsWith('/') ? path : `/${path}`}`;

/**
 * D1 publish-images canonicals (todo b1e970ac, design in #3061's body): a
 * PUBLISHED image is built with DIGBY_INSTANCE=selfhost and deliberately NO
 * origin key — a shared image cannot bake one operator's URL — so SITE_URL
 * falls back to the shipped digby.ai and every static route would bake OUR
 * canonical/og:url into a stranger's install. On that build (and only it: an
 * operator who sets NEXT_PUBLIC_SITE_URL / SELFHOST_PUBLIC_URL keeps their
 * absolute URLs) pageMetadata omits the absolute claims and the page hoists a
 * RELATIVE canonical <link> instead — the operator's own origin is the source
 * of truth at crawl time. PURE + env-parameterized so a test can execute both
 * halves (the D3 house pattern).
 *
 * The compose placeholder (http://localhost:8080) counts as UNCONFIGURED: the
 * selfhost composes forward it as a default, so an operator who pulled the
 * image and fronted it with their own domain without setting the key would
 * otherwise have /privacy claim localhost while the sitemap (request-derived)
 * claims the real host — the page-contradicts-its-own-metadata defect class.
 * An operator genuinely serving on localhost:8080 loses nothing: the relative
 * canonical and the request-derived sitemap both resolve to localhost:8080.
 */
export const COMPOSE_PLACEHOLDER_ORIGIN = 'http://localhost:8080';

/**
 * Does a resolved origin count as UNCONFIGURED? The shipped digby.ai fallback
 * (review N4: compare normalized, not raw — `HTTP://LOCALHOST:8080` or
 * `http://localhost:8080/` are the same placeholder with case/path noise, and
 * an exact string compare would treat them as a real configured origin and
 * bake loopback absolutes). `new URL(…).origin` lowercases scheme+host and
 * strips any path.
 */
function countsAsUnconfigured(origin: string): boolean {
  if (origin === DEFAULT_SITE_URL) return true;
  try {
    return new URL(origin).origin.toLowerCase() === COMPOSE_PLACEHOLDER_ORIGIN;
  } catch {
    return true;
  }
}

export function isOriginlessSelfHost(env: Record<string, string | undefined> = process.env): boolean {
  if (!isSelfHostedBuild(env)) return false;
  return countsAsUnconfigured(resolveSiteUrl(env));
}

/**
 * The base origin a self-host's robots.txt / sitemap.xml advertise (D1 leg 2).
 * A CONFIGURED origin wins (it matches the canonicals the build baked — the
 * CDN-in-front case keeps sitemap and canonical agreeing); with no real origin
 * (shipped default or compose placeholder) the REQUEST the crawler arrived on
 * is the truth. Cloud never calls this — its routes keep SITE_URL byte-for-byte.
 * PURE + parameterized (header map and env) so a test can execute both halves.
 */
export function selfHostBaseOrigin(h: { get(name: string): string | null }, env: Record<string, string | undefined> = process.env): string {
  const configured = resolveSiteUrl(env);
  if (!countsAsUnconfigured(configured)) return configured;
  return selfHostRequestOrigin(h, env) ?? configured;
}

/**
 * The origin a self-host's OWN request arrived on (D1 leg 2): x-forwarded-host
 * (set by the proxy in front of the instance) then host, with
 * x-forwarded-proto for the scheme. Review N3: a malformed x-forwarded-host
 * falls back to a VALID host header rather than discarding the request's
 * origin — one bad proxy header must not restore the digby.ai claim this
 * module exists to remove. IPv6 authorities are still rejected (benign: the
 * caller falls back to the configured origin, never an invented one). Cloud
 * answers null — it never reads the request, so its robots/sitemap keep the
 * shipped origin byte-for-byte. PURE + parameterized (header map and env) so
 * a test can execute both halves.
 */
export function selfHostRequestOrigin(h: { get(name: string): string | null }, env: Record<string, string | undefined> = process.env): string | null {
  if (!isSelfHostedBuild(env)) return null;
  const candidate = (raw: string | null): string | null => {
    const host = (raw ?? '').split(',')[0].trim();
    return /^[a-z0-9.-]+(?::\d+)?$/i.test(host) ? host : null;
  };
  const rawHost = candidate(h.get('x-forwarded-host')) ?? candidate(h.get('host'));
  if (!rawHost) return null;
  const rawProto = (h.get('x-forwarded-proto') ?? 'http').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  return `${proto}://${rawHost}`;
}

export function pageMetadata(args: {
  path: string;
  title: string;
  description: string;
  keywords?: string[];
  type?: 'website' | 'article';
  locale?: string;
  publishedTime?: string;
  modifiedTime?: string;
  /** hreflang alternates: BCP-47 → path (x-default included by the caller). */
  languages?: Record<string, string>;
  /** The segment ships its own opengraph-image + twitter-image files: leave
   *  `images` unset so Next's file-based tags (hashed URLs) win. */
  fileImages?: boolean;
}): Metadata {
  const url = absoluteUrl(args.path);
  // D1 (todo b1e970ac): on an originless self-host build there is no truthful
  // absolute URL to claim — and Next would absolutize a relative one against
  // metadataBase (the shipped digby.ai), so passing a relative value here is a
  // silent no-op. Instead the absolute claims are OMITTED and the page hoists
  // a relative canonical <link> (see SiteShell / app/crossmodel/layout.tsx).
  // An hreflang set is omitted for the same reason: it is a bundle of absolute
  // alternate claims, and an originless build cannot make one truthfully.
  const originless = isOriginlessSelfHost();
  // D1 residual (todo 89c05fc8): on an originless build the metadata API
  // cannot carry a truthful image. A RELATIVE url is impossible — Next joins
  // it against metadataBase (the shipped digby.ai) in resolveAndValidateImage
  // — and OMITTING the key would hand the field back to the colocated
  // opengraph-image/twitter-image files, which re-absolutize the same way
  // (mergeStaticMetadata fills them only when this segment has no `images`
  // own-property). An explicit EMPTY array is the one honest carrier: the
  // own-property suppresses the file fill and the emitter loops zero times,
  // so NO og:image/twitter:image is emitted at all — the same omission rule
  // D1 shipped for og:url. Cloud and origin-configured self-hosts keep the
  // real images (their own origin is truthful there).
  const images = args.fileImages
    ? (originless ? { images: [] } : {})
    : (originless
        ? { images: [] }
        : { images: [{ url: OG_IMAGE, width: 1200, height: 630, alt: `${branding.name} — ${branding.tagline}` }] });
  return {
    title: { absolute: args.title },
    description: args.description,
    keywords: args.keywords,
    alternates: originless
      ? {}
      : {
          canonical: url,
          ...(args.languages ? { languages: Object.fromEntries(Object.entries(args.languages).map(([l, p]) => [l, absoluteUrl(p)])) } : {}),
        },
    openGraph: {
      type: args.type ?? 'website',
      ...(originless ? {} : { url }),
      title: args.title,
      description: args.description,
      siteName: branding.name,
      locale: (args.locale ?? 'en-CA').replace('-', '_'),
      ...images,
      ...(args.publishedTime ? { publishedTime: args.publishedTime } : {}),
      ...(args.modifiedTime ? { modifiedTime: args.modifiedTime } : {}),
    },
    twitter: {
      // D1 residual (89c05fc8): summary_large_image PROMISES an image; an
      // originless build emits none, so the card drops to plain 'summary'.
      card: originless ? 'summary' : 'summary_large_image',
      title: args.title,
      description: args.description,
      // D1 residual (89c05fc8): same images rule as openGraph — an explicit
      // empty array on an originless build both suppresses the colocated
      // twitter-image file fill (mergeStaticMetadata) and emits no tag.
      ...(args.fileImages ? (originless ? { images: [] } : {}) : (originless ? { images: [] } : { images: [OG_IMAGE] })),
    },
    robots: { index: true, follow: true },
  };
}

/** hreflang map for a page with a translation: both languages + x-default (English). */
export function pageLanguages(p: SitePage): Record<string, string> | undefined {
  if (!p.alternate) return undefined;
  const self = { lang: p.lang ?? 'en-CA', slug: p.slug };
  const pair = [self, p.alternate];
  const english = pair.find((x) => x.lang.startsWith('en')) ?? self;
  return { ...Object.fromEntries(pair.map((x) => [x.lang, `/${x.slug}`])), 'x-default': `/${english.slug}` };
}

export function sitePageMetadata(p: SitePage): Metadata {
  // Shared branding core (todo d2d32b57): these titles are DATA in content.ts,
  // not JSX, so a rebranded instance would otherwise ship "Digby features —…"
  // metadata with no way to change it short of editing source. brandText
  // rewrites the standalone product word and is a no-op on the shipped name.
  return pageMetadata({
    path: `/${p.slug}`, title: brandText(p.title, branding), description: brandText(p.description, branding), keywords: p.keywords, locale: p.lang,
    languages: pageLanguages(p), fileImages: true,
  });
}

export function learnArticleMetadata(a: LearnArticle): Metadata {
  return pageMetadata({
    path: `/learn/${a.slug}`, title: brandText(a.title, branding), description: brandText(a.description, branding), keywords: a.keywords,
    type: 'article', publishedTime: a.published, modifiedTime: a.updated, fileImages: true,
  });
}

/**
 * Public profiles for the Organization's `sameAs` (schema.org wants the entity's
 * OTHER homes: social, code, registry). Deliberately EMPTY until a profile is
 * confirmed real — a `sameAs` pointing at a handle we do not own hands the
 * entity to whoever does. The owner supplies these (Account → socials) and they
 * land here once, for every page.
 */
export const SAME_AS_PROFILES: string[] = [];

export function organizationLd(env: LegalEnv = process.env) {
  // L2 review finding 3 (the page must not contradict its own JSON-LD): the
  // jurisdiction fields are factual claims about WHO operates the instance.
  // /privacy and /terms are force-dynamic and say "run by its own operator,
  // not by Digby" on a self-host — the Organization node must not then claim
  // the org is located in / serves Canada. Cloud ⇒ byte-identical to the
  // shipped node; a self-host omits the claim entirely (omission is the
  // no-false-claim answer: schema.org jurisdiction is not a branding field,
  // and no default could be true of every operator).
  const selfHost = isSelfHostedBuild(env);
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${base}/#organization`,
    name: branding.name,
    url: base || '/',
    logo: `${base}${branding.assets.icon512}`,
    // Review finding 9: on a self-host the operator's own address (or none) —
    // schema.org must not attribute our mailbox to their organization. Cloud is
    // unchanged, since operatorContactEmail() === CONTACT_EMAIL there.
    email: operatorContactEmail(env) ?? undefined,
    ...(selfHost ? {} : {
      areaServed: { '@type': 'Country', name: 'Canada' },
      // No street address: Digby publishes no registered office, and schema.org
      // `address` is a factual claim, not a branding field. Country + region of
      // operation is all that is true today ("Canadian HQ" in the org sense).
      address: { '@type': 'PostalAddress', addressCountry: 'CA' },
    }),
    knowsLanguage: ['en-CA', 'fr-CA'],
    contactPoint: [{
      '@type': 'ContactPoint',
      contactType: 'customer support',
      email: operatorContactEmail(env) ?? undefined,
      availableLanguage: ['en-CA', 'fr-CA'],
      ...(selfHost ? {} : { areaServed: 'CA' }),
    }],
    description: DEFAULT_DESCRIPTION,
    ...(SAME_AS_PROFILES.length ? { sameAs: [...SAME_AS_PROFILES] } : {}),
  };
}

export function websiteLd(env: LegalEnv = process.env) {
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${base}/#website`,
    name: branding.name,
    url: base || '/',
    inLanguage: ['en-CA', 'fr-CA'],
    publisher: { '@id': `${base}/#organization` },
  };
}

export function softwareApplicationLd(env: LegalEnv = process.env) {
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: branding.name,
    url: base || '/',
    applicationCategory: 'ProductivityApplication',
    operatingSystem: 'Web, macOS, Windows, iOS, Android',
    // No `price` while the owner's pricing card is open (oq_88a750bc): a
    // schema Offer with price '0' IS a published $0 claim. One constant
    // (lib/site/pricing.ts) restores the money properties everywhere at once.
    offers: { '@type': 'Offer', ...pricingOfferPrice(), description: pricingOfferDescription() },
    description: DEFAULT_DESCRIPTION,
    publisher: { '@id': `${base}/#organization` },
  };
}

export function breadcrumbLd(trail: { href: string; label: string }[], env: LegalEnv = process.env) {
  const items = [{ href: '/', label: branding.name }, ...trail];
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((t, i) => ({ '@type': 'ListItem', position: i + 1, name: t.label, item: ldAbsoluteUrl(t.href, env) })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-page schema (2026-10-29 SEO wave)
//
// One composer, `pageGraphLd`, so a NEW page in content.ts gets its schema for
// free — the page template renders whatever the composer returns. Shapes are
// the ones Google's Rich Results requires:
//  · Organization + WebSite   — once, on every page (referenced by @id)
//  · WebPage                  — the page itself, with its real lastmod + language
//  · BreadcrumbList           — trail from the chat home
//  · FAQPage                  — only where VISIBLE Q&A exists (Google penalises
//                               a FAQPage whose questions are not on the page)
//  · Service                  — the offer, for the product/compliance/vertical
//                               pages a buyer evaluates; carries our real
//                               Canadian-hardware + residency facts, never a
//                               certification we do not hold
// ─────────────────────────────────────────────────────────────────────────────

/** Service schema for the pages that sell the product (not for the guides). */
export function serviceLd(p: SitePage, env: LegalEnv = process.env) {
  // L2 review finding 3: `areaServed` on a Service node is a factual claim the
  // operator never made — a self-host's Service node must not claim it for
  // them. Cloud ⇒ byte-identical (the Canadian-hardware + residency facts
  // are true there and the header comment above stays accurate). The offer
  // descriptions' Canadian-hardware prose is a separate, pre-existing thread
  // (content.ts), tracked as a follow-up — this node only drops the claim
  // schema.org reads as jurisdiction.
  const selfHost = isSelfHostedBuild(env);
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    '@id': `${ldAbsoluteUrl(`/${p.slug}`, env)}#service`,
    name: p.nav === SITE_NAME ? SITE_NAME : `${SITE_NAME} — ${p.nav}`,
    serviceType: 'AI assistant',
    description: p.description,
    url: ldAbsoluteUrl(`/${p.slug}`, env),
    provider: { '@id': `${base}/#organization` },
    ...(selfHost ? {} : { areaServed: { '@type': 'Country', name: 'Canada' } }),
    availableLanguage: ['en-CA', 'fr-CA'],
    // The offer line, derived from the owner's pricing decision in
    // lib/site/pricing.ts — never a hard-coded price. While the price is
    // unpublished the node carries NO `price` property at all: a schema Offer
    // with `price: '0'` IS a published $0 claim, machine-readable, and the
    // owner has not made it (oq_88a750bc is open). The day they answer, one
    // constant flips this node and every visible row together.
    offers: { '@type': 'Offer', ...pricingOfferPrice(), description: pricingOfferDescription() },
  };
}

export function webPageLd(p: SitePage, env: LegalEnv = process.env) {
  const url = ldAbsoluteUrl(`/${p.slug}`, env);
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${url}#webpage`,
    url,
    name: p.title,
    description: p.description,
    inLanguage: p.lang ?? 'en-CA',
    dateModified: p.updated,
    isPartOf: { '@id': `${base}/#website` },
    about: { '@id': `${base}/#organization` },
    publisher: { '@id': `${base}/#organization` },
  };
}

/**
 * The whole graph for one landing page, in dependency order. Pages that are not
 * a product offer (the guides, the legal pages) pass `service: false`.
 */
export function pageGraphLd(p: SitePage, trail: { href: string; label: string }[], opts: { service?: boolean; env?: LegalEnv } = {}) {
  // The env pass-through (L2 review finding 3): a graph built for a self-host
  // must carry the self-host Organization/Service nodes, not the Cloud ones —
  // every caller that can know the instance passes env, and the default keeps
  // the module-scope behaviour for build-time static routes.
  const graph: unknown[] = [organizationLd(opts.env), websiteLd(opts.env), webPageLd(p, opts.env), breadcrumbLd(trail, opts.env)];
  if (opts.service === true || (opts.service !== false && SERVICE_PAGE_GROUPS.includes(p.group))) graph.push(serviceLd(p, opts.env));
  if (p.faqs?.length) graph.push(faqLd(p.faqs));
  return graph;
}

/** The groups whose pages describe the product offer itself. */
export const SERVICE_PAGE_GROUPS: SitePage['group'][] = ['product', 'canada', 'compare', 'local'];

export function faqLd(faqs: Faq[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
  };
}

export function articleLd(a: LearnArticle, env: LegalEnv = process.env) {
  const base = ldBase(env);
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: a.h1,
    description: a.description,
    datePublished: a.published,
    dateModified: a.updated,
    mainEntityOfPage: ldAbsoluteUrl(`/learn/${a.slug}`, env),
    author: { '@id': `${base}/#organization` },
    publisher: { '@id': `${base}/#organization` },
    image: `${base}/opengraph-image`,
    inLanguage: 'en-CA',
  };
}
