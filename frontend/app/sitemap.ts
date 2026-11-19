import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { LEARN_ARTICLES, sitePagesFor } from '@/lib/site/content';
import { DEFAULT_SITE_URL } from '@/lib/branding';
import { absoluteUrl, pageLanguages, selfHostBaseOrigin } from '@/lib/site/seo';

/**
 * /sitemap.xml — every public, indexable page (lib/site/content.ts is the
 * source). `lastModified` is each page's REAL last content change (2026-10-16
 * site review: it used to be the request time on every URL, which teaches
 * search engines to ignore it). Translated pages carry their hreflang pair.
 */
const SITE_UPDATED = '2026-10-16';
const LEGAL_UPDATED = '2026-10-14';
const PRIVACY_UPDATED = '2026-10-16'; // §3–§4: no training on user content, every model in Canada
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);
const latest = (dates: string[]) => dates.reduce((a, b) => (b > a ? b : a), SITE_UPDATED);

// REQUEST-time, for the same reason as /privacy (L2/R2 review, round 2): this
// route was prerendered, which bakes the BUILD-time instance kind into the XML.
// On a published/airgap install that meant a self-host's sitemap advertised all
// 30 Cloud-only city pages — URLs the request gate now 404s, so crawlers were
// being pointed at dead pages. Reading the env per request keeps the sitemap
// and the gate telling the same story.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // D1 publish-images canonicals (todo b1e970ac), completing the robots leg:
  // robots.txt now points `Sitemap:` at the origin the REQUEST arrived on, so
  // an originless published install whose sitemap still listed digby.ai URLs
  // would contradict it — the same defect class (a shared image baking one
  // operator's URL). Same rule as robots.ts: a self-host's entries follow the
  // request origin; Cloud keeps the shipped SITE_URL byte-for-byte (headers()
  // unavailable ⇒ null ⇒ SITE_URL).
  let origin: string | null = null;
  try {
    const base = selfHostBaseOrigin(await headers());
    origin = base === DEFAULT_SITE_URL ? null : base;
  } catch {
    origin = null;
  }
  const url = (path: string) => (origin ? (path === '/' ? origin : `${origin}${path.startsWith('/') ? path : `/${path}`}`) : absoluteUrl(path));
  return [
    { url: url('/'), lastModified: day(SITE_UPDATED), changeFrequency: 'weekly', priority: 1 },
    ...sitePagesFor().map((p) => {
      const languages = pageLanguages(p);
      return {
        url: url(`/${p.slug}`),
        lastModified: day(p.updated),
        changeFrequency: 'monthly' as const,
        priority: p.group === 'canada' ? 0.9 : p.group === 'compare' ? 0.8 : p.group === 'local' ? 0.6 : 0.7,
        ...(languages ? { alternates: { languages: Object.fromEntries(Object.entries(languages).map(([l, path]) => [l, url(path)])) } } : {}),
      };
    }),
    { url: url('/learn'), lastModified: day(latest(LEARN_ARTICLES.map((a) => a.updated))), changeFrequency: 'weekly', priority: 0.7 },
    ...LEARN_ARTICLES.map((a) => ({
      url: url(`/learn/${a.slug}`),
      lastModified: day(a.updated),
      changeFrequency: 'monthly' as const,
      priority: 0.6,
    })),
    { url: url('/privacy'), lastModified: day(PRIVACY_UPDATED), changeFrequency: 'yearly', priority: 0.3 },
    { url: url('/terms'), lastModified: day(LEGAL_UPDATED), changeFrequency: 'yearly', priority: 0.3 },
  ];
}
