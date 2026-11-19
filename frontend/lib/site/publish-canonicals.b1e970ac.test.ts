/**
 * D1 publish-images canonicals (todo b1e970ac; design delivered in #3061's
 * body — this is its implementation PR).
 *
 * WHY THIS FILE EXISTS: `publish-images.yml` builds the published images with
 * DIGBY_INSTANCE=selfhost and deliberately NO origin key (a shared image
 * cannot bake one operator's URL), so SITE_URL falls back to the shipped
 * digby.ai and every static route baked OUR canonical, og:url, and robots
 * `Sitemap:`/`Host:` into a stranger's install. The three legs implemented:
 *   1. relative canonicals on originless self-host builds (the metadata API
 *      cannot carry it: Next absolutizes a relative alternates.canonical
 *      against metadataBase — resolve-url.js resolveUrl — so pageMetadata
 *      OMITS the absolute claims and the page hoists a relative <link>);
 *   2. robots.ts is REQUEST-time and derives the sitemap/host origin from the
 *      request headers on a self-host;
 *   3. og:url is omitted on an originless build (scrapers fall back to the
 *      page URL).
 *
 * CONTRACT: PURE + env-parameterized helpers (the D3 house pattern) so BOTH
 * halves execute here; the route-level halves that need a request scope are
 * pinned by src assertions + a fresh build (see the PR body).
 *
 * OUT OF SCOPE (flagged, not fixed): og:image/twitter:image still absolutize
 * against metadataBase (digby.ai) on an originless build — unsetting
 * metadataBase would rewrite every file-convention card image to
 * http://localhost:3000 (resolve-opengraph.js getSocialImageMetadataBaseFallback),
 * which is worse. That needs its own focused decision.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import robots from '@/app/robots';
import { isOriginlessSelfHost, selfHostBaseOrigin, selfHostRequestOrigin, pageMetadata, sitePageMetadata } from './seo';
import { SITE_PAGES, SITE_URL } from './content';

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

/** A minimal Headers-like stand-in — selfHostRequestOrigin only calls get(). */
const hdrs = (map: Record<string, string>) => ({ get: (n: string) => map[n.toLowerCase()] ?? null });

describe('isOriginlessSelfHost — the D1 gate arms ONLY on a self-host build with NO origin key', () => {
  it('Cloud halves: unset, prod, and an origin-configured self-host all stay absolute', () => {
    expect(isOriginlessSelfHost({})).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'prod' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', NEXT_PUBLIC_SITE_URL: 'https://acme.example' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'https://acme.example' })).toBe(false);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', FRONTEND_URL: 'https://a.example,https://b.example' })).toBe(false);
  });

  it('the published-image state (selfhost, no origin key) is the ONLY armed half', () => {
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost' })).toBe(true);
    // Whitespace / case variants of the origin keys must not smuggle an origin in.
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: '  ' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'SELFHOST' })).toBe(true);
    // The COMPOSE PLACEHOLDER counts as unconfigured: the selfhost composes
    // forward http://localhost:8080 as a default, so an operator who pulled
    // the image and fronted it with their own domain (key never set) must not
    // have /privacy claim localhost while the sitemap claims the real host.
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://localhost:8080' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', NEXT_PUBLIC_SITE_URL: 'http://localhost:8080' })).toBe(true);
    // Review N4: the placeholder compare is NORMALIZED — case/path variants of
    // it are the same unconfigured state, never a "real" origin that would
    // bake loopback absolutes into every canonical.
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'HTTP://LOCALHOST:8080' })).toBe(true);
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', NEXT_PUBLIC_SITE_URL: 'http://localhost:8080/' })).toBe(true);
    // 127.0.0.1 is a DIFFERENT origin an operator may have chosen deliberately.
    expect(isOriginlessSelfHost({ DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://127.0.0.1:8080' })).toBe(false);
  });
});

describe('selfHostBaseOrigin — what robots.txt/sitemap.xml advertise', () => {
  it('a CONFIGURED origin wins (matches the canonicals the build baked)', () => {
    expect(selfHostBaseOrigin(hdrs({ host: 'proxied.example' }), { DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'https://acme.example' })).toBe('https://acme.example');
  });

  it('placeholder/unset falls to the request origin; a bad Host falls to the resolver fallback', () => {
    expect(selfHostBaseOrigin(hdrs({ host: 'acme.example', 'x-forwarded-proto': 'https' }), { DIGBY_INSTANCE: 'selfhost', SELFHOST_PUBLIC_URL: 'http://localhost:8080' })).toBe('https://acme.example');
    expect(selfHostBaseOrigin(hdrs({ host: 'acme.example' }), { DIGBY_INSTANCE: 'selfhost' })).toBe('http://acme.example');
    // No Host at all is unreachable on a real request (HTTP requires one) and
    // robots.ts catches the out-of-request throw — this pins the safe corner:
    // the resolver's shipped fallback, never an invented origin.
    expect(selfHostBaseOrigin(hdrs({}), { DIGBY_INSTANCE: 'selfhost' })).toBe('https://digby.ai');
  });

  it('Cloud answers its configured origin and never reads the request', () => {
    expect(selfHostBaseOrigin(hdrs({ host: 'acme.example' }), {})).toBe('https://digby.ai');
  });
});

describe('selfHostRequestOrigin — the request origin a self-host robots/sitemap claim', () => {
  it('Cloud never reads the request — null, whatever the headers say', () => {
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example' }), {})).toBeNull();
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example' }), { DIGBY_INSTANCE: 'prod' })).toBeNull();
  });

  it('derives proto://host from the request, x-forwarded-host winning, first comma entry', () => {
    const SH = { DIGBY_INSTANCE: 'selfhost' } as Record<string, string | undefined>;
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example' }), SH)).toBe('http://acme.example');
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example', 'x-forwarded-proto': 'https' }), SH)).toBe('https://acme.example');
    expect(selfHostRequestOrigin(hdrs({ host: 'internal:8080', 'x-forwarded-host': 'acme.example,cdn.example' }), SH)).toBe('http://acme.example');
    expect(selfHostRequestOrigin(hdrs({ 'x-forwarded-host': 'acme.example', 'x-forwarded-proto': 'https, http' }), SH)).toBe('https://acme.example');
  });

  it('a missing or malformed Host emits nothing rather than garbage', () => {
    const SH = { DIGBY_INSTANCE: 'selfhost' } as Record<string, string | undefined>;
    expect(selfHostRequestOrigin(hdrs({}), SH)).toBeNull();
    expect(selfHostRequestOrigin(hdrs({ host: 'not a host\r\n' }), SH)).toBeNull();
    expect(selfHostRequestOrigin(hdrs({ host: '' }), SH)).toBeNull();
  });

  it('review N3: a malformed x-forwarded-host falls back to a VALID host header', () => {
    const SH = { DIGBY_INSTANCE: 'selfhost' } as Record<string, string | undefined>;
    // One bad proxy header must not restore the digby.ai claim this module removes.
    expect(selfHostRequestOrigin(hdrs({ host: 'acme.example', 'x-forwarded-host': 'bad host' }), SH)).toBe('http://acme.example');
    expect(selfHostBaseOrigin(hdrs({ host: 'acme.example', 'x-forwarded-host': 'bad host' }), SH)).toBe('http://acme.example');
    // Both malformed ⇒ still null (the safe corner).
    expect(selfHostRequestOrigin(hdrs({ host: 'bad host', 'x-forwarded-host': 'also bad' }), SH)).toBeNull();
  });
});

describe('pageMetadata — leg 1 + leg 3: omit the absolute claims on an originless build', () => {
  it('CLOUD (unchanged): canonical, hreflang and og:url stay the shipped absolutes', () => {
    const p = SITE_PAGES.find((x) => x.alternate)!;
    const md = sitePageMetadata(p) as Record<string, any>;
    expect(md.alternates.canonical).toBe(`${SITE_URL}/${p.slug}`);
    expect(md.openGraph.url).toBe(`${SITE_URL}/${p.slug}`);
    expect(Object.keys(md.alternates.languages)).toContain('x-default');
  });

  it('ORIGINLESS SELF-HOST: no canonical, no hreflang, no og:url — nothing claims digby.ai', () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const p = SITE_PAGES.find((x) => x.alternate)!;
    const md = sitePageMetadata(p) as Record<string, any>;
    expect(md.alternates.canonical).toBeUndefined();
    expect(md.alternates.languages).toBeUndefined();
    expect(md.openGraph.url).toBeUndefined();
    // The fields an operator's page still truthfully carries are intact.
    expect(md.title.absolute).toBe(p.title);
    expect(md.openGraph.title).toBe(p.title);
    expect(md.robots).toMatchObject({ index: true, follow: true });
  });

  it('an origin-configured self-host keeps its own absolute URLs (no regression from D1)', async () => {
    // SITE_URL is resolved ONCE at module init (that is the build-time bake),
    // so mutating process.env now cannot reach the statically-imported seo —
    // exactly like an operator whose build HAD the origin key. A fresh module
    // instance is the honest reproduction of that build.
    process.env.DIGBY_INSTANCE = 'selfhost';
    process.env.SELFHOST_PUBLIC_URL = 'https://acme.example';
    vi.resetModules();
    const seo = await import('./seo');
    const md = seo.sitePageMetadata(SITE_PAGES[0]) as Record<string, any>;
    expect(md.alternates.canonical).toBe(`https://acme.example/${SITE_PAGES[0].slug}`);
    expect(md.openGraph.url).toBe(`https://acme.example/${SITE_PAGES[0].slug}`);
    // and the same instance's gate is disarmed (absolute mode is the right one)
    expect(seo.isOriginlessSelfHost()).toBe(false);
  });

  it('the raw pageMetadata seam obeys the same gate (privacy/terms build their metadata with it)', () => {
    process.env.DIGBY_INSTANCE = 'selfhost';
    const md = pageMetadata({ path: '/privacy', title: 'Privacy', description: 'd' }) as Record<string, any>;
    expect(md.alternates.canonical).toBeUndefined();
    expect(md.openGraph.url).toBeUndefined();
  });
});

describe('robots — leg 2: request-time, Cloud byte-identical', () => {
  it('outside a request scope (headers() unavailable) the Cloud values stand', async () => {
    // In the unit runner there is no request scope, so headers() throws and
    // the route falls back to SITE_URL — the exact Cloud half. (DIGBY_INSTANCE
    // is unset here; see beforeEach/afterEach.)
    const r = (await robots()) as { sitemap: string; host: string };
    expect(r.sitemap).toBe(`${SITE_URL}/sitemap.xml`);
    expect(r.host).toBe(SITE_URL);
  });
});

describe('wiring — the relative-canonical hoist is really in the render paths', () => {
  // Src pins (selfhost-decoupling precedent): the hoist lives in the two
  // surfaces that render every public page, so deleting it fails HERE rather
  // than shipping an originless build with no canonical at all.
  const read = (rel: string) => readFileSync(`${process.cwd()}/${rel}`, 'utf8');

  it('SiteShell hoists the relative canonical on the originless build', () => {
    const src = read('app/(site)/_components/SiteShell.tsx');
    expect(src).toContain("isOriginlessSelfHost() ? <link rel=\"canonical\" href={path} /> : null");
  });

  it('the chat-home layout hoists its own relative canonical and gates its metadata', () => {
    const src = read('app/crossmodel/layout.tsx');
    expect(src).toContain('ORIGINLESS ? {} : { canonical: SITE_URL }');
    expect(src).toContain('...(ORIGINLESS ? {} : { url: SITE_URL })');
    expect(src).toContain('ORIGINLESS ? <link rel="canonical" href="/" /> : null');
  });

  it('robots.ts is request-time and derives its origin from the headers on a self-host', () => {
    const src = read('app/robots.ts');
    expect(src).toContain("export const dynamic = 'force-dynamic'");
    expect(src).toContain('selfHostBaseOrigin(await headers())');
  });
});
