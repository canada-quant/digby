import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getHelpDocContent, getHelpDocMeta, getHelpManifest, visibleHelpDocs } from '@/lib/help-docs';
import { brandingFromEnv } from '@/lib/branding';
import { HelpDoc } from '../help-doc';

// Reads content/help from disk at request time (see ./page.tsx).
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { slug } = await params;
  const meta = visibleHelpDocs(getHelpManifest().docs).find((d) => d.slug === slug);
  // Shared branding core (todo d2d32b57) — read per request (this route is
  // force-dynamic), so a rebranded instance names itself in every help title.
  const branding = brandingFromEnv();
  return { title: meta ? `${meta.title} — ${branding.name} Help` : `Help — ${branding.name}` };
}

export default async function HelpDocPage({ params }: Params) {
  const { slug } = await params;
  // L2 decoupling (todo 3c01f38c): a doc this build does not serve is a 404 —
  // hiding it from the index while still serving its URL would leave the page
  // reachable by direct link (and by search engines).
  //
  // Both resolvers now carry the guard themselves (review round 3): `meta` is
  // filtered at getHelpDocMeta, so this page no longer relies on a compound
  // `&&` here to be correct.
  const visible = visibleHelpDocs(getHelpManifest().docs);
  const meta = getHelpDocMeta(slug);
  const content = meta ? getHelpDocContent(slug) : null;
  if (!meta || content == null) notFound();
  // Only slug/source cross the RSC boundary for the link rewriter.
  const docs = visible.map(({ slug: s, source }) => ({ slug: s, source }));
  return <HelpDoc meta={meta} content={content} docs={docs} />;
}
