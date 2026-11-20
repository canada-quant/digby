import { LocaleProvider } from '@/lib/i18n/client';
import { getRequestI18n } from '@/lib/i18n/server';

/**
 * SEC-8 i18n: the sign-in / sign-up page renders in the request's locale
 * (cookie → Accept-Language). There is no user yet, so no saved-preference
 * sync — the page's language switch sets the cookie, and the app shell applies
 * the saved preference after sign-in.
 */
export default async function LoginLayout({ children }: { children: React.ReactNode }) {
  const { locale, messages } = await getRequestI18n(['auth']);
  return (
    <LocaleProvider locale={locale} messages={messages}>
      {children}
    </LocaleProvider>
  );
}
