import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { isOriginlessSelfHost } from '@/lib/site/origin';
import { brandingFromEnv } from '@/lib/branding';
import { BrandLogo } from '@/components/ui/custom/BrandLogo';

/**
 * Custom 404 — branded Frontier-token fallback that preserves the originless
 * self-host metadata gate (D1 residual, todo 89c05fc8).
 *
 * WHY THE METADATA GATE LIVES HERE: a 404 render resolves metadata through the
 * ERROR item — [not-found export, the root segment's static files] — appended
 * LAST (resolve-metadata.js collectMetadata). On an originless self-host build
 * the explicit EMPTY images arrays suppress the root opengraph-image.tsx fill
 * so no digby.ai absolute URL leaks into og:image/twitter:image. On Cloud the
 * spread contributes no keys, leaving the file-convention image untouched.
 */

// Same gate as app/layout.tsx — see that file's comment for the mechanism.
const ORIGINLESS = isOriginlessSelfHost();
const branding = brandingFromEnv();

export const metadata: Metadata = {
  title: '404: This page could not be found.',
  ...(ORIGINLESS ? { openGraph: { images: [] }, twitter: { images: [] } } : {}),
};

export default function NotFound() {
  return (
    <main
      id="main"
      tabIndex={-1}
      className="flex h-dvh flex-col items-center justify-center bg-background px-6 text-center text-ink outline-none"
    >
      <div className="w-full max-w-sm space-y-5">
        <div className="mx-auto size-12 rounded-2xl overflow-hidden shadow-(--shadow) border border-line">
          <BrandLogo size={48} className="w-full h-full object-cover" />
        </div>

        <div className="space-y-2">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-ink-3">
            404
          </p>
          <h1 className="next-error-h1 font-serif text-2xl font-medium tracking-tight text-ink">
            This page could not be found.
          </h1>
          <p className="text-sm text-ink-2 text-balance">
            The link may be outdated or the page may have moved.
          </p>
        </div>

        <div className="pt-1">
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-2 rounded-full bg-send px-5 py-2.5 min-h-10 text-sm font-medium text-send-ink transition-opacity hover:opacity-90"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            Back to {branding.name}
          </Link>
        </div>
      </div>
    </main>
  );
}
