/**
 * D1 residual (todo 89c05fc8) — og:image/twitter:image + JSON-LD @id/url on
 * originless self-host builds. The D1 PR (#3061 design, b1e970ac) made
 * canonicals relative and omitted og:url; this closes the flagged remainder:
 * social-card images still absolutized against metadataBase (the shipped
 * digby.ai) via the colocated file conventions, and every JSON-LD @id/url/
 * logo/image named the built-in origin outright.
 *
 * MECHANISM (verified against Next 16.4.2's own source, then pinned by the
 * fresh builds in the PR body):
 *  · `images: []` — an OWN-property on the segment's openGraph/twitter —
 *    suppresses the file-convention fill (mergeStaticMetadata fills only when
 *    the segment has no `images` key) and the emitter loops zero times, so NO
 *    og:image/twitter:image tag is emitted. A relative url is impossible (it
 *    absolutizes against metadataBase), so omission is the only honest lever —
 *    the same rule D1 shipped for og:url.
 *  · JSON-LD is emitted VERBATIM (Next never rewrites ld+json), so the ids go
 *    RELATIVE — JSON-LD 1.1 resolves them against the document's own base.
 *    Omission would break the graph's @id cross-references.
 *
 * CONTRACT: pure + env-parameterized helpers (the D3 house pattern) so BOTH
 * halves execute here; the route-level halves (root layout suppression) are
 * pinned by src assertions below plus the fresh builds in the PR body.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import {
  isOriginlessSelfHost,
  pageMetadata,
  sitePageMetadata,
  organizationLd,
  websiteLd,
  softwareApplicationLd,
  webPageLd,
  serviceLd,
  breadcrumbLd,
  articleLd,
  pageGraphLd,
  ldAbsoluteUrl,
  absoluteUrl,
} from './seo';
import { LEARN_ARTICLES, SITE_PAGES, SITE_URL } from './content';

const ENV_KEYS = ['DIGBY_INSTANCE', 'NEXT_PUBLIC_SITE_URL', 'SELFHOST_PUBLIC_URL', 'FRONTEND_URL'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** The published-image state: selfhost, deliberately no origin key. */
const ORIGINLESS = { DIGBY_INSTANCE: 'selfhost' } as Record<string, string | undefined>;
/** An operator who set their own origin — absolute mode, no D1 behavior. */
const CONFIGURED = { DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'https://acme.example' } as Record<string, string | undefined>;

describe('og:image / twitter:image — leg 1: the metadata API carries no built-in origin on an originless build', () => {
  it('CLOUD (unchanged): pageMetadata keeps the OG_IMAGE card and summary_large_image', () => {
    const md = pageMetadata({ path: '/about', title: 't', description: 'd' }) as Record<string, any>;
    expect(md.openGraph.images).toEqual([{ url: '/opengraph-image', width: 1200, height: 630, alt: expect.any(String) }]);
    expect(md.twitter.card).toBe('summary_large_image');
    expect(md.twitter.images).toEqual(['/opengraph-image']);
  });

  it('ORIGINLESS: no og:image, no twitter:image — explicit empty arrays, never a digby.ai absolute', () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const md = pageMetadata({ path: '/about', title: 't', description: 'd' }) as Record<string, any>;
    // Explicit empty arrays: the own-property that suppresses the file fill.
    expect(md.openGraph.images).toEqual([]);
    expect(md.twitter.images).toEqual([]);
    // And nothing sneaks a digby.ai absolute anywhere in the metadata.
    expect(JSON.stringify(md)).not.toContain('digby.ai');
    // summary_large_image PROMISES an image — drop the card to 'summary'.
    expect(md.twitter.card).toBe('summary');
  });

  it('ORIGINLESS + fileImages (site/learn pages): the empty array suppresses the colocated file convention', () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const p = SITE_PAGES.find((x) => x.alternate)!;
    const md = sitePageMetadata(p) as Record<string, any>;
    expect(md.openGraph.images).toEqual([]);
    expect(md.twitter.images).toEqual([]);
    expect(JSON.stringify(md)).not.toContain('digby.ai');
  });

  it("ORIGIN-CONFIGURED self-host: images keep flowing (the operator's origin is truthful)", () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    process.env.SELFHOST_PUBLIC_URL = 'https://acme.example';
    const md = pageMetadata({ path: '/about', title: 't', description: 'd' }) as Record<string, any>;
    expect(md.openGraph.images).toEqual([{ url: '/opengraph-image', width: 1200, height: 630, alt: expect.any(String) }]);
    expect(md.twitter.card).toBe('summary_large_image');
  });
});

describe('JSON-LD — leg 2: @id/url/logo/image follow the ldBase() rule', () => {
  it('CLOUD (unchanged): every node keeps the shipped absolutes, byte-for-byte', () => {
    const org = organizationLd({}) as Record<string, any>;
    expect(org['@id']).toBe(`${SITE_URL}/#organization`);
    expect(org.url).toBe(SITE_URL);
    expect(org.logo.startsWith(SITE_URL)).toBe(true);
    const web = websiteLd({}) as Record<string, any>;
    expect(web['@id']).toBe(`${SITE_URL}/#website`);
    expect(web.publisher['@id']).toBe(`${SITE_URL}/#organization`);
    const app = softwareApplicationLd({}) as Record<string, any>;
    expect(app.url).toBe(SITE_URL);
    const p = SITE_PAGES[0];
    const wp = webPageLd(p, {}) as Record<string, any>;
    expect(wp['@id']).toBe(`${SITE_URL}/${p.slug}#webpage`);
    expect(wp.isPartOf['@id']).toBe(`${SITE_URL}/#website`);
    const bc = breadcrumbLd([{ href: '/learn', label: 'Learn' }], {}) as Record<string, any>;
    expect(bc.itemListElement[0].item).toBe(SITE_URL);
    const a = LEARN_ARTICLES[0];
    const art = articleLd(a, {}) as Record<string, any>;
    expect(art.mainEntityOfPage).toBe(`${SITE_URL}/learn/${a.slug}`);
    expect(art.image).toBe(`${SITE_URL}/opengraph-image`);
  });

  it('ORIGINLESS: every @id/url/logo/image is RELATIVE (resolves against the document base) — none claims digby.ai', () => {
    const org = organizationLd(ORIGINLESS) as Record<string, any>;
    expect(org['@id']).toBe('/#organization');
    expect(org.url).toBe('/');
    expect(org.logo.startsWith('/')).toBe(true);
    const web = websiteLd(ORIGINLESS) as Record<string, any>;
    expect(web['@id']).toBe('/#website');
    expect(web.publisher['@id']).toBe('/#organization');
    const app = softwareApplicationLd(ORIGINLESS) as Record<string, any>;
    expect(app.url).toBe('/');
    const p = SITE_PAGES[0];
    const wp = webPageLd(p, ORIGINLESS) as Record<string, any>;
    expect(wp['@id']).toBe(`/${p.slug}#webpage`);
    expect(wp.url).toBe(`/${p.slug}`);
    expect(wp.isPartOf['@id']).toBe('/#website');
    const svc = serviceLd(p, ORIGINLESS) as Record<string, any>;
    expect(svc['@id']).toBe(`/${p.slug}#service`);
    expect(svc.url).toBe(`/${p.slug}`);
    const bc = breadcrumbLd([{ href: '/learn', label: 'Learn' }], ORIGINLESS) as Record<string, any>;
    expect(bc.itemListElement[0].item).toBe('/');
    expect(bc.itemListElement[1].item).toBe('/learn');
    const a = LEARN_ARTICLES[0];
    const art = articleLd(a, ORIGINLESS) as Record<string, any>;
    expect(art.mainEntityOfPage).toBe(`/learn/${a.slug}`);
    expect(art.image).toBe('/opengraph-image');
    // The whole graph, serialized, claims the built-in ORIGIN nowhere. (The
    // contact email inside a FAQ answer is visible page content, not a URL
    // claim — the assertion targets the absolutized-origin form.)
    const graph = JSON.stringify(pageGraphLd(p, [{ href: `/${p.slug}`, label: p.nav }], { env: ORIGINLESS }));
    expect(graph).not.toContain('https://digby.ai');
  });

  it("ORIGIN-CONFIGURED: @id/url keep the operator's own absolutes (no regression from the residual)", () => {
    const org = organizationLd(CONFIGURED) as Record<string, any>;
    expect(org['@id']).toBe('https://acme.example/#organization');
    expect(org.url).toBe('https://acme.example');
    expect(org.logo.startsWith('https://acme.example/')).toBe(true);
    const web = websiteLd(CONFIGURED) as Record<string, any>;
    expect(web.publisher['@id']).toBe('https://acme.example/#organization');
    const p = SITE_PAGES[0];
    const svc = serviceLd(p, CONFIGURED) as Record<string, any>;
    expect(svc.url).toBe(`https://acme.example/${p.slug}`);
  });

  it('ldAbsoluteUrl is absoluteUrl on a configured build (Cloud byte-identical) and relative on an originless one', () => {
    expect(ldAbsoluteUrl('/about', {})).toBe(absoluteUrl('/about'));
    expect(ldAbsoluteUrl('/', {})).toBe(absoluteUrl('/'));
    expect(ldAbsoluteUrl('/about', ORIGINLESS)).toBe('/about');
    expect(ldAbsoluteUrl('/', ORIGINLESS)).toBe('/');
  });
});

describe('wiring — the root-layout and chat-home suppressions are really in the render paths', () => {
  // The two trees' only divergence on this surface: the chat home lives at
  // app/digby/ in the private tree and app/crossmodel/ in the public one
  // (mirrored as HUNKS, never whole-file — the D1 mirror rule). Resolve from
  // the filesystem so the same test file pins both. Probe with existsSync:
  // readFileSync THROWS ENOENT on the tree that lacks the path (it does not
  // return '' — a `.length > 0` fallback never evaluates), which killed this
  // whole file at collection time on the public tree and silently dropped the
  // suite count (169→158) while looking like a green run.
  const CHAT_LAYOUT = existsSync(`${process.cwd()}/app/digby/layout.tsx`)
    ? 'app/digby/layout.tsx'
    : 'app/crossmodel/layout.tsx';
  const read = (rel: string) => readFileSync(`${process.cwd()}/${rel}`, 'utf8');

  it('the ROOT layout suppresses the file-convention fill (og AND twitter) on an originless build', () => {
    const src = read('app/layout.tsx');
    expect(src).toContain('...(ORIGINLESS ? { openGraph: { images: [] }, twitter: { images: [] } } : {})');
    // and it does NOT un-set metadataBase — that would rewrite every
    // file-convention card to http://localhost:3000 (the D1 finding).
    expect(src).toContain('metadataBase: new URL(SITE_URL)');
  });

  it('the chat-home layout gates its images and drops the card to summary on an originless build', () => {
    const src = read(CHAT_LAYOUT);
    expect(src).toContain("images: ORIGINLESS\n      ? []\n      : [{ url: OG_IMAGE");
    expect(src).toContain('twitter: { card: ORIGINLESS ? \'summary\' : \'summary_large_image\'');
    expect(src).toContain('images: ORIGINLESS ? [] : [OG_IMAGE]');
  });

  it('the custom 404 carries the gate — a 404 render resolves metadata through the error item, not the root layout', () => {
    // collectMetadata appends [not-found export, root static files] LAST, so
    // with no export the root opengraph-image.tsx fill re-ran for 404 renders
    // (the exact leak this todo closes, seen on _not-found + every route that
    // calls notFound()). A metadata export here becomes that item's source.
    const src = read('app/not-found.tsx');
    expect(src).toContain('...(ORIGINLESS ? { openGraph: { images: [] }, twitter: { images: [] } } : {})');
    // and the body stays Next's default fallback (a Cloud 404 must render
    // exactly as before this file existed).
    expect(src).toContain('404: This page could not be found.');
    expect(src).toContain('next-error-h1');
  });
});
