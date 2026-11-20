/**
 * SEC-8 i18n guard — every locale mirrors the en-CA source catalog exactly.
 *
 *  - fr-CA has exactly the en-CA namespaces and, per namespace, exactly the
 *    en-CA keys (no missing, no extra) — the type system already refuses a
 *    drift in fr-CA/index.ts; this catches it at test time too, with a diff;
 *  - every key carries the same {placeholders} in both locales (a dropped or
 *    renamed placeholder would render a raw "{name}" or lose a value);
 *  - plural messages stay plural (with `other`), strings stay strings;
 *  - no empty strings;
 *  - French typography (docs/I18N.md): a non-breaking space — never a plain
 *    one — before : ; ? ! and inside « », typographic apostrophes, no straight
 *    double quotes;
 *  - the en-XA pseudo-locale covers every key, keeps placeholders, and is
 *    never offered in the UI or accepted from a cookie in production.
 */
import { describe, expect, it } from 'vitest';
import { enCA, NAMESPACES } from './catalogs/en-CA';
import { frCA } from './catalogs/fr-CA';
import { catalogFor, localeMessages } from './messages';
import { isPluralForms, placeholdersOf, type Message } from './translate';
import { PSEUDO_CLOSE, PSEUDO_OPEN } from './pseudo';
import { LOCALES, LOCALE_NAMES, PSEUDO_LOCALE } from './config';

type Ns = Record<string, Message>;
const en = enCA as unknown as Record<string, Ns>;
const fr = frCA as unknown as Record<string, Ns>;

const texts = (m: Message): string[] => (typeof m === 'string' ? [m] : Object.values(m).filter((v): v is string => typeof v === 'string'));

describe('fr-CA ↔ en-CA parity', () => {
  it('has exactly the en-CA namespaces', () => {
    expect(Object.keys(fr).sort()).toEqual([...NAMESPACES].sort());
  });

  it.each(NAMESPACES)('%s: exactly the en-CA key set', (ns) => {
    const enKeys = Object.keys(en[ns]).sort();
    const frKeys = Object.keys(fr[ns]).sort();
    expect({ missing: enKeys.filter((k) => !frKeys.includes(k)), extra: frKeys.filter((k) => !enKeys.includes(k)) })
      .toEqual({ missing: [], extra: [] });
  });

  it.each(NAMESPACES)('%s: the same placeholders per key, plurals stay plural', (ns) => {
    const mismatches: string[] = [];
    for (const [key, enMsg] of Object.entries(en[ns])) {
      const frMsg = fr[ns][key];
      if (frMsg === undefined) continue; // reported by the key-set test
      if (isPluralForms(enMsg) !== isPluralForms(frMsg)) mismatches.push(`${key}: plural/string shape differs`);
      if (isPluralForms(frMsg) && typeof frMsg.other !== 'string') mismatches.push(`${key}: plural without "other"`);
      const a = placeholdersOf(enMsg).join(',');
      const b = placeholdersOf(frMsg).join(',');
      if (a !== b) mismatches.push(`${key}: en {${a}} vs fr {${b}}`);
    }
    expect(mismatches).toEqual([]);
  });

  it('every plural form of a message uses the same placeholders', () => {
    const bad: string[] = [];
    for (const [locale, catalog] of [['en-CA', en], ['fr-CA', fr]] as const) {
      for (const ns of NAMESPACES) {
        for (const [key, msg] of Object.entries(catalog[ns])) {
          if (!isPluralForms(msg)) continue;
          const sets = new Set(Object.values(msg).filter((v): v is string => typeof v === 'string').map((v) => placeholdersOf(v).join(',')));
          if (sets.size > 1) bad.push(`${locale} ${ns}.${key}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('no empty strings in either locale', () => {
    const empty: string[] = [];
    for (const [locale, catalog] of [['en-CA', en], ['fr-CA', fr]] as const) {
      for (const ns of NAMESPACES) {
        for (const [key, msg] of Object.entries(catalog[ns])) {
          // A deliberately empty suffix (the English " Policy" has no French counterpart) is the one allowed case.
          if (locale === 'fr-CA' && ns === 'nav' && key === 'footerPrivacySuffix') continue;
          if (texts(msg).some((t) => t.trim() === '')) empty.push(`${locale} ${ns}.${key}`);
        }
      }
    }
    expect(empty).toEqual([]);
  });
});

describe('fr-CA typography (docs/I18N.md)', () => {
  const all = NAMESPACES.flatMap((ns) => Object.entries(fr[ns]).flatMap(([key, msg]) => texts(msg).map((t) => ({ id: `${ns}.${key}`, t }))));

  const PUNCT_WITHOUT_NBSP = /(?:^|[^  ])[:;?!]/;
  const BAD_QUOTES = /«(?! )|(?<! )»|"/;

  it('the checks catch what they should (self-test)', () => {
    expect(PUNCT_WITHOUT_NBSP.test('Bonjour !')).toBe(true);
    expect(PUNCT_WITHOUT_NBSP.test('Note: x')).toBe(true);
    expect(PUNCT_WITHOUT_NBSP.test('Bonjour !')).toBe(false);
    expect(BAD_QUOTES.test('« x »')).toBe(true);
    expect(BAD_QUOTES.test('"x"')).toBe(true);
    expect(BAD_QUOTES.test('« x »')).toBe(false);
  });

  it('a non-breaking space (never a plain one, never none) before : ; ? !', () => {
    const bad = all.filter(({ t }) => PUNCT_WITHOUT_NBSP.test(t.replace(/https?:\/\//g, '')));
    expect(bad).toEqual([]);
  });

  it('« » quotes with non-breaking spaces inside; no straight double quotes', () => {
    const bad = all.filter(({ t }) => BAD_QUOTES.test(t));
    expect(bad).toEqual([]);
  });

  it('typographic apostrophes only', () => {
    const bad = all.filter(({ t }) => /[A-Za-zÀ-ÿ]'[A-Za-zÀ-ÿ]/.test(t));
    expect(bad).toEqual([]);
  });

  it('product names stay as they are', () => {
    const joined = all.map(({ t }) => t).join('\n');
    expect(joined).toContain('Digby');
    expect(joined).not.toMatch(/Digbé|Digbi\b/);
  });
});

describe('en-XA pseudo-locale', () => {
  const pseudo = catalogFor(PSEUDO_LOCALE) as unknown as Record<string, Ns>;

  it('covers every key with bracketed, accented text and keeps placeholders', () => {
    const bad: string[] = [];
    for (const ns of NAMESPACES) {
      expect(Object.keys(pseudo[ns]).sort()).toEqual(Object.keys(en[ns]).sort());
      for (const [key, msg] of Object.entries(pseudo[ns])) {
        for (const t of texts(msg)) if (!t.startsWith(PSEUDO_OPEN) || !t.endsWith(PSEUDO_CLOSE)) bad.push(`${ns}.${key}`);
        if (placeholdersOf(msg).join(',') !== placeholdersOf(en[ns][key]).join(',')) bad.push(`${ns}.${key} placeholders`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('is longer than the source (layout stress for ~30% longer French)', () => {
    expect((pseudo.common.cancel as string).length).toBeGreaterThan((en.common.cancel as string).length * 1.3);
  });

  it('is dev/test only: never offered in the UI', () => {
    expect(LOCALES as readonly string[]).not.toContain(PSEUDO_LOCALE);
    expect(Object.keys(LOCALE_NAMES)).not.toContain(PSEUDO_LOCALE);
  });
});

describe('provider payload (namespace-per-surface)', () => {
  it('the source locale ships no messages (the en-CA fallback is bundled)', () => {
    expect(localeMessages('en-CA')).toBeNull();
  });

  it('a layout can ship only its namespaces', () => {
    const subset = localeMessages('fr-CA', ['common', 'auth']);
    expect(Object.keys(subset ?? {}).sort()).toEqual(['auth', 'common']);
    expect(subset?.auth?.signIn).toBe('Se connecter');
  });
});
