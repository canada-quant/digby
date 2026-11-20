import type { Metadata } from 'next';
import { brandingFromEnv } from '@/lib/branding';
import { getT } from '@/lib/i18n/server';

// Shared chats / projects are public BY LINK, never for search (2026-10-14 SEO
// pass): keep them out of every index. robots.ts deliberately does NOT block
// /shared/ — a robots.txt block would hide this noindex from crawlers.
// Shared branding core (todo d2d32b57): a rebranded instance names itself here.
const branding = brandingFromEnv();

// SEC-8 i18n: the title follows the viewer's language (server translator — the
// layout is already request-rendered under app/crossmodel/layout.tsx).
export async function generateMetadata(): Promise<Metadata> {
  const t = await getT('nav');
  return {
    title: t('sharedConversationTitle', { brand: branding.name }),
    robots: { index: false, follow: false },
  };
}

export default function SharedLayout({ children }: { children: React.ReactNode }) {
  return children;
}
