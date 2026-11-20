/**
 * SEC-8 i18n — locale negotiation (pure): saved preference → cookie →
 * Accept-Language (fr / fr-CA / fr-FR → fr-CA; English → en-CA) → en-CA.
 */
import { describe, expect, it } from 'vitest';
import { localeFromAcceptLanguage, matchLocaleTag, negotiateLocale, parseAcceptLanguage } from './negotiate';

describe('matchLocaleTag', () => {
  it.each([
    ['fr', 'fr-CA'], ['fr-CA', 'fr-CA'], ['fr-FR', 'fr-CA'], ['fr-BE', 'fr-CA'], ['FR-ca', 'fr-CA'], ['fr_CA', 'fr-CA'],
    ['en', 'en-CA'], ['en-US', 'en-CA'], ['en-GB', 'en-CA'], ['en-CA', 'en-CA'],
  ])('%s → %s', (tag, expected) => {
    expect(matchLocaleTag(tag)).toBe(expected);
  });

  it.each(['de', 'es-MX', 'frr', 'zh-Hant', '', '*'])('%s is unsupported (null)', (tag) => {
    expect(matchLocaleTag(tag)).toBeNull();
  });
});

describe('parseAcceptLanguage', () => {
  it('orders by q, keeps header order on ties, drops q=0 and *', () => {
    expect(parseAcceptLanguage('de;q=0.5, fr-CA, en;q=0.8, es;q=0, *;q=0.1')).toEqual(['fr-CA', 'en', 'de']);
  });

  it('tolerates whitespace, missing header and malformed q', () => {
    expect(parseAcceptLanguage(undefined)).toEqual([]);
    expect(parseAcceptLanguage('')).toEqual([]);
    expect(parseAcceptLanguage(' fr ;q=abc , en ; q = 0.9 ')).toEqual(['fr', 'en']);
  });
});

describe('localeFromAcceptLanguage', () => {
  it('takes the FIRST supported language in preference order', () => {
    expect(localeFromAcceptLanguage('fr-FR,fr;q=0.9,en;q=0.8')).toBe('fr-CA');
    expect(localeFromAcceptLanguage('en-US,en;q=0.9,fr;q=0.8')).toBe('en-CA');
    // An unsupported first choice falls through to the next supported one.
    expect(localeFromAcceptLanguage('de-DE,de;q=0.9,fr;q=0.8,en;q=0.7')).toBe('fr-CA');
    expect(localeFromAcceptLanguage('en;q=0.4, fr;q=0.6')).toBe('fr-CA');
  });

  it('is null when nothing supported is asked for', () => {
    expect(localeFromAcceptLanguage('de, es')).toBeNull();
    expect(localeFromAcceptLanguage(null)).toBeNull();
  });
});

describe('negotiateLocale — order: saved → cookie → Accept-Language → en-CA', () => {
  it('the saved preference wins over everything', () => {
    expect(negotiateLocale({ saved: 'fr-CA', cookie: 'en-CA', acceptLanguage: 'en-US' })).toBe('fr-CA');
    expect(negotiateLocale({ saved: 'en-CA', cookie: 'fr-CA', acceptLanguage: 'fr' })).toBe('en-CA');
  });

  it('"never chosen" or an unsupported saved value falls through to the cookie', () => {
    expect(negotiateLocale({ saved: '', cookie: 'fr-CA', acceptLanguage: 'en' })).toBe('fr-CA');
    expect(negotiateLocale({ saved: 'de-DE', cookie: 'fr-CA' })).toBe('fr-CA');
    expect(negotiateLocale({ saved: null, cookie: 'en-CA', acceptLanguage: 'fr' })).toBe('en-CA');
  });

  it('an absent or bogus cookie falls through to Accept-Language', () => {
    expect(negotiateLocale({ cookie: undefined, acceptLanguage: 'fr-FR' })).toBe('fr-CA');
    expect(negotiateLocale({ cookie: 'fr', acceptLanguage: 'en' })).toBe('en-CA'); // only exact locale ids in the cookie
    expect(negotiateLocale({ cookie: '<script>', acceptLanguage: 'fr' })).toBe('fr-CA');
  });

  it('everything else is en-CA', () => {
    expect(negotiateLocale({})).toBe('en-CA');
    expect(negotiateLocale({ acceptLanguage: 'de-DE, ja' })).toBe('en-CA');
  });

  it('the pseudo-locale cookie counts only when allowed (dev / tests), never otherwise', () => {
    expect(negotiateLocale({ cookie: 'en-XA', acceptLanguage: 'fr', allowPseudo: true })).toBe('en-XA');
    expect(negotiateLocale({ cookie: 'en-XA', acceptLanguage: 'fr' })).toBe('fr-CA');
    expect(negotiateLocale({ saved: 'en-XA', cookie: 'en-CA', allowPseudo: true })).toBe('en-CA'); // never a saved value
  });
});
