import { OG_SIZE, renderOg } from '@/lib/site/og';
import { brandingFromEnv } from '@/lib/branding';
import { isSelfHostedBuild } from '@/lib/site/instance';

// Default social card (2026-10-14 SEO pass; redrawn 2026-10-16 with the real
// hat). Every landing page and guide ships its own card from the same renderer.
export const alt = `${brandingFromEnv().name} — ${brandingFromEnv().tagline}`;
export const size = OG_SIZE;
export const contentType = 'image/png';

// L2/R2b: the headline is a residency claim on a self-host — "Canadian" says
// where a stranger's users' data lives, which only the operator knows. Cloud
// keeps the shipped line byte-for-byte.
const CARD_TITLE = isSelfHostedBuild() ? 'Private AI, your instance.' : 'Private, Canadian AI.';

export default function OpenGraphImage() {
  return renderOg({ title: CARD_TITLE });
}
