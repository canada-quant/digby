/**
 * The mobile translator core — pure (no React, no Expo), so the unit tests run
 * it under plain Node. Same message format as the web app
 * (frontend/lib/i18n/translate.ts, docs/I18N.md):
 *
 *   - a string with `{name}` placeholders filled from the params;
 *   - or a PLURAL object keyed by Intl.PluralRules categories (`one`, `other`,
 *     …) plus optional exact matches (`=0`), selected by the numeric `count`.
 *     `other` is required; a missing category falls back to `other`.
 *
 * Locales: en-CA (the source, always complete) and fr-CA. Any French device
 * language (fr, fr-FR, fr-BE …) gets Canadian French; everything else gets
 * en-CA — the web app's negotiation rule.
 */

export const LOCALES = ['en-CA', 'fr-CA'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'en-CA';

type ExactKey = `=${number}`;
export type PluralForms = { other: string } & Partial<Record<'zero' | 'one' | 'two' | 'few' | 'many', string>> & {
  [exact: ExactKey]: string | undefined;
};
export type Message = string | PluralForms;
export type Namespace = Record<string, Message>;
export type TranslateParams = Record<string, string | number>;

/** A translation of a source namespace: the same keys; strings stay strings, plurals stay plurals. */
export type NamespaceTranslation<N> = { [K in keyof N]: N[K] extends string ? string : PluralForms };

export function isPluralForms(message: unknown): message is PluralForms {
  return typeof message === 'object' && message !== null && typeof (message as { other?: unknown }).other === 'string';
}

const PLACEHOLDER = /\{(\w+)\}/g;

export function placeholdersOf(message: Message): string[] {
  const texts = typeof message === 'string' ? [message] : Object.values(message).filter((v): v is string => typeof v === 'string');
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(PLACEHOLDER)) names.add(m[1]);
  return [...names].sort();
}

/** Fill `{name}` placeholders. A placeholder without a param stays visible, so a bug shows instead of vanishing. */
export function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

const rulesCache = new Map<Locale, Intl.PluralRules | null>();
function pluralCategory(count: number, locale: Locale): keyof PluralForms {
  if (!rulesCache.has(locale)) {
    try {
      rulesCache.set(
        locale,
        typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function'
          ? new Intl.PluralRules(locale)
          : null
      );
    } catch {
      rulesCache.set(locale, null);
    }
  }
  const r = rulesCache.get(locale);
  if (r) return r.select(count) as keyof PluralForms;
  if (locale === 'fr-CA') return count >= 0 && count < 2 ? 'one' : 'other';
  return count === 1 ? 'one' : 'other';
}

export function selectPlural(forms: PluralForms, count: number, locale: Locale): string {
  const exact = forms[`=${count}` as ExactKey];
  if (typeof exact === 'string') return exact;
  const category = pluralCategory(count, locale);
  return (forms[category] as string | undefined) ?? forms.other;
}

export function formatMessage(message: Message, params: TranslateParams | undefined, locale: Locale): string {
  if (typeof message === 'string') return interpolate(message, params);
  const count = Number(params?.count ?? 0);
  return interpolate(selectPlural(message, Number.isFinite(count) ? count : 0, locale), params);
}

/**
 * The app locale for a device language tag (BCP 47, e.g. from
 * expo-localization). French in any variety → fr-CA; anything else → en-CA.
 */
export function resolveLocale(tags: ReadonlyArray<string | null | undefined>): Locale {
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.trim()) continue;
    const lang = tag.trim().toLowerCase().split(/[-_]/)[0];
    if (lang === 'fr') return 'fr-CA';
    if (lang === 'en') return 'en-CA';
  }
  return DEFAULT_LOCALE;
}

/** A translator over one namespace: the active locale first, the en-CA source as the fallback. */
export function createTranslator<N extends Namespace>(source: N, active: Partial<Record<keyof N, Message>> | null, locale: Locale) {
  return (key: Extract<keyof N, string>, params?: TranslateParams): string => {
    const message = (active?.[key] ?? source[key]) as Message | undefined;
    if (message === undefined) return key;
    return formatMessage(message, params, locale);
  };
}
