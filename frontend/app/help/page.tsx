import type { Metadata } from 'next';
import { getHelpIndex, visibleHelpDocs } from '@/lib/help-docs';
import { HelpIndex } from './help-index';
import { brandingFromEnv } from '@/lib/branding';
import { isSelfHostedBuild } from '@/lib/site/instance';

// Shared branding core (todo d2d32b57): server component, resolved at build.
const BRANDING = brandingFromEnv();

// Reads content/help from disk at request time (generated-but-committed docs —
// see scripts/sync-help-docs.mjs); never statically prerender a stale copy.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: `Help & Docs — ${BRANDING.name}`,
  // Review finding 8: on a self-host the index must not advertise the doc
  // families it filters out (iMessage/macOS) — that is a promise it 404s.
  description: isSelfHostedBuild()
    ? `${BRANDING.name} operator documentation: self-hosting, the platform API and the MCP server.`
    : `${BRANDING.name} user and operator documentation: self-hosting, Digby Edge, iMessage & macOS, and the platform API.`,
};

export default function HelpPage() {
  // L2 decoupling (todo 3c01f38c): a self-host serves only the docs that
  // describe what it actually runs — the Cloud-client pages are filtered out.
  const docs = visibleHelpDocs(getHelpIndex());
  return <HelpIndex docs={docs} />;
}
