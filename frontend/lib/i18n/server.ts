/**
 * SEC-8 i18n — the server-component helper (docs/I18N.md).
 *
 *   const t = await getT('nav');            // in a server component / generateMetadata
 *   const locale = await getRequestLocale(); // for a layout's <LocaleProvider>
 *
 * Reads the request (cookie → Accept-Language), so a segment that calls it
 * renders dynamically. The root layout deliberately does NOT: it stays static
 * so the marketing site keeps its prerender; the app's own layouts
 * (app/crossmodel, app/login, app/verify-email) call it and hand the result to
 * <LocaleProvider>, which also sets <html lang>.
 *
 * Importing next/headers makes this module unusable from a client component —
 * the boundary is enforced by the build, and fr-CA never enters a client bundle.
 */
import { cookies, headers } from 'next/headers';
import { LOCALE_COOKIE, pseudoLocaleAllowed, type AnyLocale } from './config';
import { negotiateLocale } from './negotiate';
import { localeMessages } from './messages';
import { createTranslator, type LocaleMessages, type Translator } from './translate';
import type { NamespaceName } from './catalogs/en-CA';

/** The request's locale: the digby_locale cookie, then Accept-Language, then en-CA. */
export async function getRequestLocale(): Promise<AnyLocale> {
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  return negotiateLocale({
    cookie: cookieStore.get(LOCALE_COOKIE)?.value,
    acceptLanguage: headerList.get('accept-language'),
    allowPseudo: pseudoLocaleAllowed(),
  });
}

/** Shared by every surface (buttons, dialogs, dates): always carried. */
const SHARED_NAMESPACES: readonly NamespaceName[] = ['common', 'dates'];

/** Locale + the namespaces a layout's provider should carry (all when omitted; the shared ones always). */
export async function getRequestI18n(namespaces?: readonly NamespaceName[]): Promise<{ locale: AnyLocale; messages: LocaleMessages | null }> {
  const locale = await getRequestLocale();
  const selected = namespaces ? [...new Set([...SHARED_NAMESPACES, ...namespaces])] : undefined;
  return { locale, messages: localeMessages(locale, selected) };
}

/** A translator for server components and generateMetadata. */
export async function getT<NS extends NamespaceName>(namespace: NS): Promise<Translator<NS>> {
  const locale = await getRequestLocale();
  return createTranslator(namespace, locale, localeMessages(locale, [namespace]));
}
