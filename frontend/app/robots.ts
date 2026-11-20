import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { SITE_URL } from '@/lib/site/content';
import { selfHostBaseOrigin } from '@/lib/site/seo';

/**
 * /robots.txt — crawl the public site + the chat home; keep crawlers out of
 * signed-in app screens and the API. The legacy /crossmodel paths stay
 * crawlable so search engines see their 308s to the clean URLs, and shared
 * conversations stay crawlable so engines see their noindex (a robots.txt
 * block would hide it).
 *
 * D1 publish-images canonicals (todo b1e970ac): this route was prerendered,
 * which baked the BUILD-time SITE_URL into `Sitemap:` and `Host:` — so every
 * published image (built with DIGBY_INSTANCE=selfhost and deliberately no
 * origin key, because a shared image cannot bake one operator's URL) told
 * crawlers its sitemap lives on digby.ai. REQUEST-time now, same precedent as
 * /privacy and /sitemap.xml (L2/R2 round 2): on a self-host the sitemap/host
 * lines follow the origin the REQUEST arrived on; Cloud (and an origin-
 * configured self-host) keeps the shipped SITE_URL values byte-for-byte.
 */
export const dynamic = 'force-dynamic';

export default async function robots(): Promise<MetadataRoute.Robots> {
  // Cloud never reads the request (selfHostBaseOrigin returns its configured
  // origin for a Cloud env), so its output is byte-identical to the shipped
  // robots.txt. Outside a request scope (unit runner) headers() throws and the
  // route falls back to SITE_URL.
  let base: string;
  try {
    base = selfHostBaseOrigin(await headers());
  } catch {
    base = SITE_URL;
  }
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          '/api/',
          '/account',
          '/admin',
          '/agents',
          '/assistants',
          '/files',
          '/instances',
          '/management',
          '/notes',
          '/profile',
          '/projects',
          '/dashboard',
          '/help',
          '/dev-accordion-harness',
        ],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
    host: base,
  };
}
