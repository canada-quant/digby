/**
 * The app's language (SUP-8): en-CA or fr-CA, from the device language
 * (expo-localization). Changing the phone's language relaunches the app on
 * both platforms, so the locale is read once at startup.
 *
 *   const t = useT('agents');  t('openFindings', { count: 3 })
 *   translate('notifications', 'actionReview')   // outside React (background tasks)
 */

import { getLocales } from 'expo-localization';
import { enCA, type Catalog, type NamespaceName } from './en-CA';
import { frCA } from './fr-CA';
import { createTranslator, resolveLocale, type Locale, type Message, type TranslateParams } from './translate';

function detectLocale(): Locale {
  try {
    return resolveLocale(getLocales().map((l) => l.languageTag));
  } catch {
    return 'en-CA';
  }
}

export const APP_LOCALE: Locale = detectLocale();

const catalogs: Record<Locale, Record<string, Record<string, Message>> | null> = {
  'en-CA': null,
  'fr-CA': frCA as unknown as Record<string, Record<string, Message>>,
};

export type Translator<NS extends NamespaceName> = (key: Extract<keyof Catalog[NS], string>, params?: TranslateParams) => string;

export function translatorFor<NS extends NamespaceName>(ns: NS, locale: Locale = APP_LOCALE): Translator<NS> {
  const active = catalogs[locale]?.[ns] ?? null;
  return createTranslator(enCA[ns] as unknown as Record<string, Message>, active, locale) as Translator<NS>;
}

const cache = new Map<string, Translator<any>>();

/** A translator for one namespace (stable across renders). */
export function useT<NS extends NamespaceName>(ns: NS): Translator<NS> {
  let t = cache.get(ns);
  if (!t) {
    t = translatorFor(ns);
    cache.set(ns, t);
  }
  return t as Translator<NS>;
}

export function useLocale(): Locale {
  return APP_LOCALE;
}

/** Outside React. */
export function translate<NS extends NamespaceName>(ns: NS, key: Extract<keyof Catalog[NS], string>, params?: TranslateParams): string {
  return translatorFor(ns)(key, params);
}
