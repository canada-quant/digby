/**
 * SEC-8 i18n — the translator core (pure; shared by the client hook and the
 * server helper; pinned by translate.test.ts).
 *
 * Message format (docs/I18N.md):
 *   - a string, with `{name}` placeholders filled from the params;
 *   - or a PLURAL object keyed by Intl.PluralRules categories
 *     (`one`, `other`, plus `many` / `few` … where the language has them) and
 *     optional exact matches (`=0`), selected by the numeric `count` param.
 *     `other` is required; a missing category falls back to `other`.
 *
 * Numbers are inserted as plain digits (`String(n)`) so English output is
 * byte-identical to the literals it replaced; format a number with
 * useFormat().number() first when it needs grouping.
 */
import { DEFAULT_LOCALE, type AnyLocale } from './config';
import { enCA, type Catalog, type NamespaceName } from './catalogs/en-CA';

type ExactKey = `=${number}`;
export type PluralForms = { other: string } & Partial<Record<Exclude<Intl.LDMLPluralRule, 'other'>, string>> & {
  [exact: ExactKey]: string | undefined;
};
export type Message = string | PluralForms;
export type Namespace = Record<string, Message>;

/** The params a message takes: placeholder values, and `count` for plurals. */
export type TranslateParams = Record<string, string | number>;

/** A translation of a source namespace: the same keys; strings stay strings, plurals stay plurals. */
export type NamespaceTranslation<N> = { [K in keyof N]: N[K] extends string ? string : PluralForms };
/** A full locale: every source namespace translated (a missing or extra key is a type error). */
export type CatalogTranslation = { [NS in NamespaceName]: NamespaceTranslation<Catalog[NS]> };
/** What a provider carries for a non-source locale: some namespaces of a translation. */
export type LocaleMessages = Partial<CatalogTranslation>;

export type MessageKey<NS extends NamespaceName> = Extract<keyof Catalog[NS], string>;
export type Translator<NS extends NamespaceName> = (key: MessageKey<NS>, params?: TranslateParams) => string;

export function isPluralForms(message: unknown): message is PluralForms {
  return typeof message === 'object' && message !== null && typeof (message as { other?: unknown }).other === 'string';
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** The placeholder names a message uses (all plural forms included), sorted and de-duplicated. */
export function placeholdersOf(message: Message): string[] {
  const texts = typeof message === 'string' ? [message] : Object.values(message).filter((v): v is string => typeof v === 'string');
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(PLACEHOLDER)) names.add(m[1]);
  return [...names].sort();
}

/** Fill `{name}` placeholders. A placeholder without a param is left visible, so a bug shows instead of vanishing. */
export function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();
function pluralRules(locale: AnyLocale): Intl.PluralRules {
  // The pseudo-locale is English underneath.
  const tag = locale === 'fr-CA' ? 'fr-CA' : 'en-CA';
  let rules = pluralRulesCache.get(tag);
  if (!rules) {
    rules = new Intl.PluralRules(tag);
    pluralRulesCache.set(tag, rules);
  }
  return rules;
}

/** Pick the plural form for `count` (exact `=n` first, then the CLDR category, then `other`). */
export function selectPlural(forms: PluralForms, count: number, locale: AnyLocale): string {
  const exact = forms[`=${count}` as ExactKey];
  if (typeof exact === 'string') return exact;
  const category = pluralRules(locale).select(count);
  return forms[category] ?? forms.other;
}

/** Resolve one message to text. */
export function formatMessage(message: Message, params: TranslateParams | undefined, locale: AnyLocale): string {
  if (typeof message === 'string') return interpolate(message, params);
  const count = Number(params?.count ?? 0);
  return interpolate(selectPlural(message, Number.isFinite(count) ? count : 0, locale), params);
}

/**
 * A translator for one namespace. `messages` is the active locale's catalog
 * subset (null for the source locale); any key it lacks falls back to the
 * en-CA source, so a partially shipped namespace can never render a raw key.
 */
export function createTranslator<NS extends NamespaceName>(
  namespace: NS,
  locale: AnyLocale = DEFAULT_LOCALE,
  messages?: LocaleMessages | null,
): Translator<NS> {
  const source = enCA[namespace] as unknown as Record<string, Message>;
  const active = (messages?.[namespace] ?? null) as Record<string, Message> | null;
  return (key, params) => {
    const message = active?.[key] ?? source[key];
    if (message === undefined) return key;
    return formatMessage(message, params, locale);
  };
}
