import type { Metadata } from 'next';
import { isOriginlessSelfHost } from '@/lib/site/seo';

/**
 * D1 residual (todo 89c05fc8): the custom 404 that keeps the originless
 * self-host build from naming the built-in origin.
 *
 * WHY THIS FILE EXISTS: a 404 render resolves metadata through the ERROR item
 * — [not-found export, the root segment's static files] — appended LAST
 * (resolve-metadata.js collectMetadata). With no not-found export the item's
 * source is null, so `mergeStaticMetadata` re-ran the root
 * app/opengraph-image.tsx file-convention fill for it, absolutizing against
 * metadataBase (the shipped digby.ai) and restoring exactly the og:image this
 * todo removes — on `_not-found` itself AND on every route that calls
 * notFound() (dev-accordion-harness in production). A metadata export HERE
 * becomes that item's source; on the originless build its explicit EMPTY
 * images arrays suppress the fill (the same own-property rule the root layout
 * applies). On Cloud the export contributes NO keys, so the accumulated
 * metadata — including the file-convention image — is untouched.
 *
 * The BODY is Next's built-in HTTPAccessErrorFallback markup, reproduced
 * (client/components/http-access-fallback + styles/access-error-styles.js)
 * so a Cloud 404 renders exactly as before this file existed.
 */

// Same gate as app/layout.tsx — see that file's comment for the mechanism.
const ORIGINLESS = isOriginlessSelfHost();

export const metadata: Metadata = {
  ...(ORIGINLESS ? { openGraph: { images: [] }, twitter: { images: [] } } : {}),
};

// https://github.com/sindresorhus/modern-normalize — Next's exact fallback styles.
const ERROR_STYLE: React.CSSProperties = {
  fontFamily: 'system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif,"Apple Color Emoji","Segoe UI Emoji"',
  height: '100vh',
  textAlign: 'center',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
};

const H1_STYLE: React.CSSProperties = {
  display: 'inline-block',
  margin: '0 20px 0 0',
  padding: '0 23px 0 0',
  fontSize: 24,
  fontWeight: 500,
  verticalAlign: 'top',
  lineHeight: '49px',
};

const H2_STYLE: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 400,
  lineHeight: '49px',
  margin: 0,
};

export default function NotFound() {
  return (
    <>
      <title>404: This page could not be found.</title>
      <div style={ERROR_STYLE}>
        <div>
          <style
            dangerouslySetInnerHTML={{
              // Minified CSS from
              //   body { margin: 0; color: #000; background: #fff; }
              //   .next-error-h1 { border-right: 1px solid rgba(0, 0, 0, .3); }
              //   @media (prefers-color-scheme: dark) {
              //     body { color: #fff; background: #000; }
              //     .next-error-h1 { border-right: 1px solid rgba(255, 255, 255, .3); }
              //   }
              __html: 'body{color:#000;background:#fff;margin:0}.next-error-h1{border-right:1px solid rgba(0,0,0,.3)}@media (prefers-color-scheme:dark){body{color:#fff;background:#000}.next-error-h1{border-right:1px solid rgba(255,255,255,.3)}}',
            }}
          />
          <h1 className="next-error-h1" style={H1_STYLE}>
            404
          </h1>
          <div style={{ display: 'inline-block' }}>
            <h2 style={H2_STYLE}>This page could not be found.</h2>
          </div>
        </div>
      </div>
    </>
  );
}
