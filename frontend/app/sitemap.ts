import type { MetadataRoute } from 'next';
import { headers } from 'next/headers';
import { resolveSiteUrl } from '@/lib/branding';
import { selfHostBaseOrigin } from '@/lib/site/origin';

const APP_UPDATED = '2026-12-20';
const LEGAL_UPDATED = '2026-10-14';
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);

export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  let base: string;
  try {
    base = selfHostBaseOrigin(await headers());
  } catch {
    base = resolveSiteUrl();
  }
  const url = (path: string) => (path === '/' ? base : `${base}${path.startsWith('/') ? path : `/${path}`}`);
  return [
    { url: url('/'), lastModified: day(APP_UPDATED), changeFrequency: 'weekly', priority: 1 },
    { url: url('/privacy'), lastModified: day(APP_UPDATED), changeFrequency: 'yearly', priority: 0.3 },
    { url: url('/terms'), lastModified: day(LEGAL_UPDATED), changeFrequency: 'yearly', priority: 0.3 },
  ];
}
