import type { Metadata } from 'next';
import { LocaleProvider } from '@/lib/i18n/client';
import { getRequestI18n } from '@/lib/i18n/server';

export const metadata: Metadata = {
  title: 'Set New Password',
  robots: { index: false, follow: false },
};

/** SEC-8 i18n: emailed reset link lands in the browser's language (cookie → Accept-Language). */
export default async function ResetPasswordLayout({ children }: { children: React.ReactNode }) {
  const { locale, messages } = await getRequestI18n(['auth']);
  return (
    <LocaleProvider locale={locale} messages={messages}>
      {children}
    </LocaleProvider>
  );
}
