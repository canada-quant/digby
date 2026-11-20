/**
 * SEC-8 i18n — the translator core and the client hooks:
 * interpolation, plurals via Intl.PluralRules (en and fr, exact =n matches,
 * French `many`), the en-CA fallback, rich (React-node) placeholders, useT
 * under <LocaleProvider>, and Intl formatting in the active locale (English
 * byte-identical to the pre-SEC-8 formatters).
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, type ReactNode } from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useServerInsertedHTML: vi.fn(),
}));

import { createTranslator, formatMessage, interpolate, placeholdersOf, selectPlural, type LocaleMessages } from './translate';
import { LocaleProvider, renderRich, useFormat, useT } from './client';
import { localeMessages } from './messages';
import { pseudoLocalize } from './pseudo';
import { intlLocale, type AnyLocale } from './config';
import { absoluteDate, relativeTime, relativeTimeLong } from '../relative-time';
import { formatMessageTime } from '../format-message-time';

describe('interpolate', () => {
  it('fills {placeholders}, numbers as plain digits (English stays byte-identical)', () => {
    expect(interpolate('Back to {brand}', { brand: 'Digby' })).toBe('Back to Digby');
    expect(interpolate('{count} / {max} characters', { count: 12000, max: 100000 })).toBe('12000 / 100000 characters');
  });

  it('leaves a placeholder without a param visible (a bug shows instead of vanishing)', () => {
    expect(interpolate('Hi {name}', {})).toBe('Hi {name}');
    expect(interpolate('Hi {name}')).toBe('Hi {name}');
  });

  it('ignores brace text that is not an identifier placeholder', () => {
    expect(interpolate('{ not: a placeholder }', { not: 'x' })).toBe('{ not: a placeholder }');
  });

  it('placeholdersOf lists every placeholder across plural forms', () => {
    expect(placeholdersOf({ one: '{count} chat in {folder}', other: '{count} chats' })).toEqual(['count', 'folder']);
  });
});

describe('plurals (Intl.PluralRules)', () => {
  const chats = { one: '{count} chat', other: '{count} chats' };
  const discussions = { one: '{count} discussion', other: '{count} discussions', many: '{count} de discussions' };

  it('English: 1 is "one", 0 and 2 are "other"', () => {
    expect(formatMessage(chats, { count: 1 }, 'en-CA')).toBe('1 chat');
    expect(formatMessage(chats, { count: 0 }, 'en-CA')).toBe('0 chats');
    expect(formatMessage(chats, { count: 2 }, 'en-CA')).toBe('2 chats');
  });

  it('French: 0 and 1 are "one", 2 is "other", a million is "many"', () => {
    expect(formatMessage(discussions, { count: 0 }, 'fr-CA')).toBe('0 discussion');
    expect(formatMessage(discussions, { count: 1 }, 'fr-CA')).toBe('1 discussion');
    expect(formatMessage(discussions, { count: 2 }, 'fr-CA')).toBe('2 discussions');
    expect(formatMessage(discussions, { count: 1_000_000 }, 'fr-CA')).toBe('1000000 de discussions');
  });

  it('a missing category falls back to "other"; an exact =n wins over the category', () => {
    expect(selectPlural({ other: 'x' }, 1, 'en-CA')).toBe('x');
    expect(formatMessage({ '=0': 'No chats', one: '{count} chat', other: '{count} chats' }, { count: 0 }, 'en-CA')).toBe('No chats');
  });

  it('the pseudo-locale pluralizes like English', () => {
    expect(formatMessage(chats, { count: 1 }, 'en-XA')).toBe('1 chat');
  });
});

describe('createTranslator', () => {
  it('without messages answers in the en-CA source (the default in tests and on unconverted pages)', () => {
    const t = createTranslator('auth');
    expect(t('welcomeBack')).toBe('Welcome back');
    expect(t('backToBrand', { brand: 'Digby' })).toBe('Back to Digby');
  });

  it('answers in the active locale', () => {
    const t = createTranslator('auth', 'fr-CA', localeMessages('fr-CA'));
    expect(t('welcomeBack')).toBe('Content de vous revoir');
    expect(t('backToBrand', { brand: 'Digby' })).toBe('Retour à Digby');
    expect(t('noAccount')).toBe('Pas encore de compte ?');
  });

  it('a key the locale lacks falls back to en-CA (a partial namespace never renders a raw key)', () => {
    const partial = { auth: { welcomeBack: 'Re-bonjour' } } as unknown as LocaleMessages;
    const t = createTranslator('auth', 'fr-CA', partial);
    expect(t('welcomeBack')).toBe('Re-bonjour');
    expect(t('signIn')).toBe('Sign In');
  });

  it('plural messages from the catalog select by count in each locale', () => {
    const en = createTranslator('nav');
    const fr = createTranslator('nav', 'fr-CA', localeMessages('fr-CA'));
    expect(en('decisionsNeedYou', { count: 1 })).toBe('1 decision needs you');
    expect(en('decisionsNeedYou', { count: 3 })).toBe('3 decisions need you');
    expect(fr('decisionsNeedYou', { count: 1 })).toBe('1 décision vous attend');
    expect(fr('decisionsNeedYou', { count: 3 })).toBe('3 décisions vous attendent');
  });
});

describe('pseudoLocalize', () => {
  it('accents, lengthens and brackets — placeholders untouched', () => {
    const p = pseudoLocalize('Back to {brand}');
    expect(p.startsWith('⟦')).toBe(true);
    expect(p.endsWith('⟧')).toBe(true);
    expect(p).toContain('{brand}');
    expect(p).toContain('Ɓåçķ');
    expect(p.length).toBeGreaterThan('Back to {brand}'.length);
  });
});

describe('renderRich', () => {
  it('puts React nodes in place of their placeholders', () => {
    const html = renderToStaticMarkup(createElement('p', null, renderRich('I accept the {terms} and {aup}.', {
      terms: createElement('a', { href: '/terms' }, 'Terms of Service'),
      aup: createElement('a', { href: '/terms#acceptable-use' }, 'Acceptable Use'),
    })));
    expect(html).toBe('<p>I accept the <a href="/terms">Terms of Service</a> and <a href="/terms#acceptable-use">Acceptable Use</a>.</p>');
  });
});

/** Render a hook probe inside a provider for `locale`. */
function renderIn(locale: AnyLocale | null, probe: () => ReactNode): string {
  const Probe = () => createElement('div', null, probe());
  const tree = createElement(Probe);
  return renderToStaticMarkup(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, tree) : tree);
}

describe('useT', () => {
  function Greeting() {
    const t = useT('auth');
    return createElement('span', null, `${t('welcomeBack')} · ${t('backToBrand', { brand: 'Digby' })}`);
  }
  const render = (locale: AnyLocale | null) => renderIn(locale, () => createElement(Greeting));

  it('no provider → en-CA', () => {
    expect(render(null)).toContain('Welcome back · Back to Digby');
  });

  it('fr-CA provider → French with interpolation', () => {
    expect(render('fr-CA')).toContain('Content de vous revoir · Retour à Digby');
  });

  it('en-XA provider → pseudo text with the placeholder filled', () => {
    const html = render('en-XA');
    expect(html).toContain('⟦');
    expect(html).toContain('Digby');
    expect(html).not.toContain('Welcome back');
  });

  it('plurals through the hook', () => {
    function Count({ n }: { n: number }) {
      const t = useT('nav');
      return createElement('span', null, t('needYourInput', { count: n }));
    }
    expect(renderIn('fr-CA', () => createElement(Count, { n: 2 }))).toContain('2 demandent votre avis');
    expect(renderIn('fr-CA', () => createElement(Count, { n: 1 }))).toContain('1 demande votre avis');
    expect(renderIn(null, () => createElement(Count, { n: 1 }))).toContain('1 needs your input');
  });
});

describe('formatting in the active locale', () => {
  const NOW = Date.parse('2026-09-07T12:00:00.000Z');
  const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
  const MIN = 60_000;

  it('English keeps passing undefined to Intl (output identical to before SEC-8)', () => {
    expect(intlLocale('en-CA')).toBeUndefined();
    expect(intlLocale('en-XA')).toBeUndefined();
    expect(intlLocale('fr-CA')).toBe('fr-CA');
    const iso = '2026-09-07T13:05:00.000Z';
    expect(absoluteDate(iso, 'medium', 'en-CA')).toBe(absoluteDate(iso, 'medium'));
    expect(formatMessageTime(iso, 'en-CA')).toBe(formatMessageTime(iso));
    expect(relativeTime(at(-3 * MIN), NOW, 'en-CA')).toBe('3m ago');
  });

  it('French relative time comes from Intl.RelativeTimeFormat', () => {
    expect(relativeTime(at(-3 * MIN), NOW, 'fr-CA')).toBe(new Intl.RelativeTimeFormat('fr-CA', { style: 'short' }).format(-3, 'minute'));
    expect(relativeTime(at(5 * 60 * MIN), NOW, 'fr-CA')).toBe(new Intl.RelativeTimeFormat('fr-CA', { style: 'short' }).format(5, 'hour'));
    expect(relativeTime(at(-31 * 24 * 60 * MIN), NOW, 'fr-CA')).toBe(new Date(at(-31 * 24 * 60 * MIN)).toLocaleDateString('fr-CA'));
    expect(relativeTimeLong(new Date(Date.now() - 3 * 60 * MIN), 'fr-CA')).toBe('il y a 3 heures');
  });

  it('French dates and times use Intl month names and the 24-hour clock', () => {
    const iso = '2026-09-07T13:05:00';
    expect(absoluteDate(iso, 'medium', 'fr-CA')).toBe('7 sept. 2026');
    expect(formatMessageTime(new Date().toISOString(), 'fr-CA')).toMatch(/^\d{1,2} h \d{2}$/);
  });

  it('useFormat binds the locale (and the sub-minute words from the dates catalog)', () => {
    function Stamp() {
      const fmt = useFormat();
      return createElement('span', null, `${fmt.relative(new Date(Date.now() - 10_000).toISOString())}|${fmt.number(1234567.5)}`);
    }
    expect(renderIn('fr-CA', () => createElement(Stamp))).toContain(`à l’instant|${new Intl.NumberFormat('fr-CA').format(1234567.5)}`);
    expect(renderIn(null, () => createElement(Stamp))).toContain(`just now|${(1234567.5).toLocaleString()}`);
  });
});
