/**
 * SEC-8 i18n — locale negotiation (pure; pinned by negotiate.test.ts).
 *
 * Order (docs/I18N.md):
 *   1. the signed-in user's SAVED preference (user_preferences.locale);
 *   2. the `digby_locale` cookie (the sign-in page picker, or a previous sync);
 *   3. the browser's Accept-Language, walked in q-order: the first tag that is
 *      French (fr, fr-CA, fr-FR, fr-BE …) → fr-CA, English (en, en-US …) → en-CA;
 *   4. otherwise en-CA.
 *
 * The server can only see 2 and 3 (sessions are bearer tokens in localStorage),
 * so the server render negotiates without `saved`; the client provider then
 * applies the saved preference once it knows the user (LocaleProvider sync).
 */
import { DEFAULT_LOCALE, PSEUDO_LOCALE, isLocale, type AnyLocale, type Locale } from './config';

/** Map one BCP 47 tag to a supported locale, or null when it is neither French nor English. */
export function matchLocaleTag(tag: string | null | undefined): Locale | null {
  if (!tag) return null;
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0];
  if (primary === 'fr') return 'fr-CA';
  if (primary === 'en') return 'en-CA';
  return null;
}

/**
 * Accept-Language → tags in preference order (highest q first; ties keep header
 * order; q=0 means "not acceptable" and is dropped; malformed q reads as 1).
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (!header) return [];
  return header
    .split(',')
    .map((part, index) => {
      const [rawTag, ...params] = part.trim().split(';');
      const tag = rawTag.trim();
      let q = 1;
      for (const p of params) {
        const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
        if (m) {
          const n = Number(m[1]);
          q = Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : 1;
        }
      }
      return { tag, q, index };
    })
    .filter((e) => e.tag && e.tag !== '*' && e.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map((e) => e.tag);
}

/** The first supported locale the browser asks for, or null. */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale | null {
  for (const tag of parseAcceptLanguage(header)) {
    const match = matchLocaleTag(tag);
    if (match) return match;
  }
  return null;
}

export interface NegotiateInput {
  /** The signed-in user's saved preference ('' / null = never chosen). */
  saved?: string | null;
  /** The digby_locale cookie value. */
  cookie?: string | null;
  /** The raw Accept-Language header. */
  acceptLanguage?: string | null;
  /** Honour the dev pseudo-locale from the cookie (development and tests only). */
  allowPseudo?: boolean;
}

export function negotiateLocale(input: NegotiateInput): AnyLocale {
  if (isLocale(input.saved)) return input.saved;
  if (input.allowPseudo && input.cookie === PSEUDO_LOCALE) return PSEUDO_LOCALE;
  if (isLocale(input.cookie)) return input.cookie;
  return localeFromAcceptLanguage(input.acceptLanguage) ?? DEFAULT_LOCALE;
}
