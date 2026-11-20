/**
 * SEC-8 i18n — which messages a provider carries for a locale (pure).
 *
 * The en-CA source is bundled with the client translator (it is the fallback
 * for every key), so the source locale ships NO messages through the provider.
 * Other locales ship only the namespaces the layout asks for — French strings
 * reach the browser in the RSC payload of a French render and never sit in a
 * client bundle.
 *
 * Server-side only in practice (imported by lib/i18n/server.ts and tests);
 * keep it out of client components so fr-CA stays out of the bundles.
 */
import { DEFAULT_LOCALE, PSEUDO_LOCALE, type AnyLocale } from './config';
import { enCA, NAMESPACES, type NamespaceName } from './catalogs/en-CA';
import { frCA } from './catalogs/fr-CA';
import { pseudoNamespace } from './pseudo';
import type { CatalogTranslation, LocaleMessages } from './translate';

/** The full catalog for a non-source locale (the pseudo-locale is generated from en-CA). */
export function catalogFor(locale: AnyLocale): CatalogTranslation | null {
  if (locale === DEFAULT_LOCALE) return null;
  if (locale === 'fr-CA') return frCA;
  if (locale === PSEUDO_LOCALE) {
    const out: Record<string, unknown> = {};
    for (const ns of NAMESPACES) out[ns] = pseudoNamespace(enCA[ns]);
    return out as CatalogTranslation;
  }
  return null;
}

/** The provider payload: the requested namespaces of the locale (all when omitted), or null for the source locale. */
export function localeMessages(locale: AnyLocale, namespaces: readonly NamespaceName[] = NAMESPACES): LocaleMessages | null {
  const catalog = catalogFor(locale);
  if (!catalog) return null;
  const out: LocaleMessages = {};
  for (const ns of namespaces) (out as Record<string, unknown>)[ns] = catalog[ns];
  return out;
}
