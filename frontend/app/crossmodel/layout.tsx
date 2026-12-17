import type { Metadata } from 'next';
import InAppBrowser from './components/InAppBrowser';
import AppViewportVars from './AppViewportVars';
import UtcClockLocalizer from './UtcClockLocalizer';
import A11yTargetsBoot from './components/A11yTargetsBoot';
import { DEFAULT_DESCRIPTION, DEFAULT_TITLE, OG_IMAGE, isOriginlessSelfHost, organizationLd, softwareApplicationLd, websiteLd } from '@/lib/site/seo';
import { SITE_URL } from '@/lib/site/content';
import { brandingFromEnv } from '@/lib/branding';
import { LocaleProvider } from '@/lib/i18n/client';
import { getRequestI18n } from '@/lib/i18n/server';

// The chat app is served at the ROOT (proxy.ts rewrites / → /crossmodel), so
// this metadata is the digby.ai home page's: the canonical is the bare domain
// (never /crossmodel — the old name; 2026-10-14 SEO pass, lib/site/seo.ts).
// Signed-in screens under this layout (account, files, …) are robots.txt-
// blocked, so the shared canonical never competes with them.
// Shared branding core (todo d2d32b57) — one resolution for this layout's
// openGraph block. NOTE the bug this replaces: `siteName` was left hard-coded
// to 'Digby' while lib/site/seo.ts already used branding.name for the same
// field, so a rebranded instance contradicted itself in its own metadata
// (independent review, 2026-11-05).
const branding = brandingFromEnv();

// D1 publish-images canonicals (todo b1e970ac): on an originless self-host
// build SITE_URL is the shipped digby.ai fallback, so the absolute canonical
// and og:url here would claim OUR origin on a stranger's install (and this
// route is prerendered, so they bake). Same rule as pageMetadata: omit the
// absolute claims; the relative canonical is hoisted by the layout below.
const ORIGINLESS = isOriginlessSelfHost();

export const metadata: Metadata = {
  title: { absolute: DEFAULT_TITLE },
  description: DEFAULT_DESCRIPTION,
  alternates: ORIGINLESS ? {} : { canonical: SITE_URL },
  openGraph: {
    type: 'website',
    ...(ORIGINLESS ? {} : { url: SITE_URL }),
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
    siteName: branding.name,
    locale: 'en_CA',
    // D1 residual (89c05fc8): same rule as og:url — on an originless build an
    // explicit EMPTY images array is the only carrier that emits NO tag (a
    // relative url would absolutize against metadataBase = the shipped
    // digby.ai, and omitting the key would let the colocated file-convention
    // images back in). This route has no colocated files, but the array also
    // keeps the layout self-consistent with pageMetadata's rule.
    images: ORIGINLESS
      ? []
      : [{ url: OG_IMAGE, width: 1200, height: 630, alt: `${branding.name} — ${branding.tagline}` }],
  },
  // D1 residual (89c05fc8): summary_large_image PROMISES an image — an
  // originless build emits none, so the card drops to plain 'summary'.
  twitter: { card: ORIGINLESS ? 'summary' : 'summary_large_image', title: DEFAULT_TITLE, description: DEFAULT_DESCRIPTION, images: ORIGINLESS ? [] : [OG_IMAGE] },
};

const HOME_JSON_LD = JSON.stringify([organizationLd(), websiteLd(), softwareApplicationLd()]).replace(/</g, '\\u003c');

export default async function CrossModelLayout({ children }: { children: React.ReactNode }) {
  // SEC-8 i18n: the request's locale (cookie → Accept-Language) and its
  // messages for every app surface; the provider also sets <html lang> and
  // applies the signed-in user's saved language over the cookie. Reading the
  // request makes the app shell render per request (the marketing site, under
  // the static root layout, keeps its prerender).
  const { locale, messages } = await getRequestI18n();
  return (
    <LocaleProvider locale={locale} messages={messages} syncSavedPreference>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: HOME_JSON_LD }} />
      {/* D1 publish-images canonicals (todo b1e970ac): on an originless
          self-host build the metadata API cannot carry the canonical (Next
          absolutizes a relative one against metadataBase = the shipped
          digby.ai), so this hoisted relative link IS the canonical — it
          resolves against whatever origin serves the page. Cloud and
          origin-configured self-hosts render nothing (their absolute
          canonical comes from the metadata above). */}
      {ORIGINLESS ? <link rel="canonical" href="/" /> : null}
      {/* Pins --app-height/--app-top (visual viewport) for EVERY /crossmodel
          route — the chat shell, instances, profile, and all drawer surfaces
          read these vars (UI overhaul Phase 1: hoisted from page.tsx). */}
      <AppViewportVars />
      {/* Every UTC clock on screen ("· idle since 17:39Z") in the viewer's own time zone (owner 2026-10-16). */}
      <UtcClockLocalizer />
      <A11yTargetsBoot />
      {children}
      {/* In the installed app (standalone), external links open in this in-app
          browser overlay (Back-to-Digby chrome) instead of hijacking the window. */}
      <InAppBrowser />
    </LocaleProvider>
  );
}
