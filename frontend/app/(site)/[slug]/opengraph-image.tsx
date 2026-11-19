import { SITE_PAGES, getSitePage } from '@/lib/site/content';
import { OG_SIZE, renderOg } from '@/lib/site/og';
import { brandingFromEnv } from '@/lib/branding';
import { isSelfHostedBuild } from '@/lib/site/instance';

// Each landing page's own social card (2026-10-16 site review).
export const alt = `${brandingFromEnv().name} — ${brandingFromEnv().tagline}`;
export const size = OG_SIZE;
export const contentType = 'image/png';
export const dynamicParams = false;

export function generateStaticParams() {
  return SITE_PAGES.map((p) => ({ slug: p.slug }));
}

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const page = getSitePage((await params).slug);
  // L2/R2b: the fallback headline is a residency claim on a self-host (see the
  // root opengraph-image.tsx); Cloud keeps the shipped line byte-for-byte.
  const fallbackTitle = isSelfHostedBuild() ? 'Private AI, your instance.' : 'Private, Canadian AI.';
  return renderOg({ eyebrow: page?.eyebrow, title: page?.h1 ?? fallbackTitle });
}
