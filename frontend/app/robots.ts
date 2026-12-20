import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { resolveSiteUrl } from '@/lib/branding';
import { selfHostBaseOrigin } from '@/lib/site/origin';

export const dynamic = 'force-dynamic';

export default async function robots(): Promise<MetadataRoute.Robots> {
  let base: string;
  try {
    base = selfHostBaseOrigin(await headers());
  } catch {
    base = resolveSiteUrl();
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
          '/setup',
          '/help',
        ],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
    host: base,
  };
}
