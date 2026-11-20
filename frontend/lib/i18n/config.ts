/**
 * SEC-8 i18n — the locale set and its constants (docs/I18N.md).
 *
 * Pure and dependency-free: imported by the server helper, the client provider,
 * the negotiation function and tests alike.
 */

/** Locales offered in the UI. en-CA is the SOURCE catalog; every other locale mirrors its key set. */
export const LOCALES = ['en-CA', 'fr-CA'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en-CA';

/**
 * Pseudo-locale for development and tests ONLY: every catalog string accented,
 * lengthened ~35% and bracketed (lib/i18n/pseudo.ts), so a string that did not
 * come from a catalog stands out and layouts are stressed for longer
 * translations. Never offered in the UI, never accepted by the backend, and
 * ignored outside development (pseudoLocaleAllowed).
 */
export const PSEUDO_LOCALE = 'en-XA' as const;
export type PseudoLocale = typeof PSEUDO_LOCALE;

/** Any locale a translator can run in: the offered ones plus the dev pseudo-locale. */
export type AnyLocale = Locale | PseudoLocale;

/** The browser cookie that carries the active locale (set by the pickers and the saved-preference sync). */
export const LOCALE_COOKIE = 'digby_locale';
/** One year — the choice is sticky until the user changes it. */
export const LOCALE_COOKIE_MAX_AGE_S = 60 * 60 * 24 * 365;

/** Each locale's own name, shown in the pickers (endonyms are never translated). */
export const LOCALE_NAMES: Record<Locale, string> = {
  'en-CA': 'English',
  'fr-CA': 'Français',
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** The pseudo-locale is honoured only outside production builds. */
export function pseudoLocaleAllowed(): boolean {
  return process.env.NODE_ENV !== 'production';
}

/**
 * The locale to hand to `Intl.*` / `toLocale*String` for a UI locale.
 *
 * English keeps passing `undefined` (the runtime's own default), which is what
 * every formatter in the app passed before SEC-8 — so English dates, times and
 * numbers render exactly as they did (an explicit 'en-CA' would switch e.g.
 * "9/7/2026" to "2026-09-07" and "1:05 PM" to "1:05 p.m."). French pins fr-CA.
 * The pseudo-locale formats like English.
 */
export function intlLocale(locale: AnyLocale): string | undefined {
  return locale === 'fr-CA' ? 'fr-CA' : undefined;
}
