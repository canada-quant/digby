import { LocaleProvider } from '@/lib/i18n/client';
import { getRequestI18n } from '@/lib/i18n/server';

/** SEC-8 i18n: the emailed verification link lands in the browser's language (cookie → Accept-Language). */
export default async function VerifyEmailLayout({ children }: { children: React.ReactNode }) {
  const { locale, messages } = await getRequestI18n(['auth']);
  return (
    <LocaleProvider locale={locale} messages={messages}>
      {children}
    </LocaleProvider>
  );
}
