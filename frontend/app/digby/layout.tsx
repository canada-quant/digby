import type { Metadata } from 'next';
import InAppBrowser from './components/InAppBrowser';
import DesktopSidebarAgentBridge from './components/DesktopSidebarAgentBridge';
import AppViewportVars from './AppViewportVars';
import UtcClockLocalizer from './UtcClockLocalizer';
import A11yTargetsBoot from './components/A11yTargetsBoot';
import { brandingFromEnv, resolveSiteUrl } from '@/lib/branding';
import { isOriginlessSelfHost } from '@/lib/site/origin';
import { LocaleProvider } from '@/lib/i18n/client';
import { getRequestI18n } from '@/lib/i18n/server';

const branding = brandingFromEnv();
const ORIGINLESS = isOriginlessSelfHost();
const SITE_URL = resolveSiteUrl();

export const metadata: Metadata = {
  title: { absolute: branding.title },
  description: branding.description,
  alternates: ORIGINLESS ? {} : { canonical: SITE_URL },
  openGraph: {
    type: 'website',
    ...(ORIGINLESS ? {} : { url: SITE_URL }),
    title: branding.title,
    description: branding.description,
    siteName: branding.name,
    locale: 'en_CA',
    images: [],
  },
  twitter: {
    card: 'summary',
    title: branding.title,
    description: branding.description,
    images: [],
  },
};

export default async function DigbyLayout({ children }: { children: React.ReactNode }) {
  const { locale, messages } = await getRequestI18n();
  return (
    <LocaleProvider locale={locale} messages={messages} syncSavedPreference>
      {ORIGINLESS ? <link rel="canonical" href="/" /> : null}
      {/* Pins --app-height/--app-top (visual viewport) for EVERY app route. */}
      <AppViewportVars />
      <UtcClockLocalizer />
      <A11yTargetsBoot />
      {children}
      {/* In the installed app (standalone), external links open in this in-app
          browser overlay instead of hijacking the window. */}
      <InAppBrowser />
      <DesktopSidebarAgentBridge />
    </LocaleProvider>
  );
}
