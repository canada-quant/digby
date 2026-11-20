/**
 * SEC-8 i18n — converted components render from the catalogs.
 *
 * Each component is server-rendered (react-dom/server, the repo's node-env
 * idiom) three ways:
 *   - no provider  → the en-CA source (what every existing suite sees);
 *   - fr-CA        → French copy is on the page and the English is gone;
 *   - en-XA        → the pseudo-locale: EVERY visible text run and text
 *                    attribute must be bracketed ⟦…⟧, so an English string
 *                    that skipped the catalog fails the test by name.
 * Dynamic data (brand, user content, endonyms, product names) is allowed.
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, type ReactElement } from 'react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useServerInsertedHTML: vi.fn(),
}));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));
vi.mock('next/image', () => ({ default: (props: { alt: string }) => createElement('img', { alt: props.alt }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ authApi: { changePassword: vi.fn(), ldapStatus: vi.fn(async () => ({ enabled: false })) } }));

import { LocaleProvider } from './client';
import { localeMessages } from './messages';
import type { AnyLocale } from './config';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { PasswordToggle } from '@/components/ui/password-toggle';
import { ProfileTab } from '@/app/crossmodel/account/ProfileTab';
import { LanguageSection } from '@/app/crossmodel/account/LanguageSection';
import LoginPage from '@/app/login/page';
import { PlainMessageActions, UserMessageEditor } from '@/app/crossmodel/components/code-transcript';
import FloatingChrome from '@/app/crossmodel/components/FloatingChrome';
import GuestSidebar from '@/app/crossmodel/components/GuestSidebar';
import RotatingTagline from '@/app/crossmodel/components/RotatingTagline';

function render(el: ReactElement, locale: AnyLocale | null): string {
  return renderToStaticMarkup(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el) : el);
}

const decode = (s: string) => s
  .replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');

/** Visible text runs + user-facing attributes that still carry English words outside ⟦…⟧. */
function unlocalized(html: string, allow: string[] = []): string[] {
  const body = html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const runs = body.split(/<[^>]+>/).map(decode);
  const attrs = [...body.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map((m) => decode(m[1]));
  return [...runs, ...attrs]
    .map((s) => s.replace(/⟦[^⟧]*⟧/g, '').replace(/\S+@\S+\.\S+/g, '')) // emails are data
    .map((s) => allow.reduce((acc, a) => acc.split(a).join(''), s))
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z]{2,}/.test(s));
}

const ALLOW = ['Digby', 'Ask once. Get the best of every AI.', 'Français', 'English', 'AGPL-3.0', 'a@b.c', 'chat-1'];

const SURFACES: Array<{ name: string; el: () => ReactElement; en: string; fr: string; allow?: string[] }> = [
  {
    name: 'LoadErrorState (common)',
    el: () => createElement(LoadErrorState, { onRetry: () => {} }),
    en: "Couldn't load this — check your connection and try again.",
    fr: 'Impossible de charger ce contenu',
  },
  {
    name: 'PasswordToggle (common)',
    el: () => createElement('div', null, createElement(PasswordToggle, { visible: false, onToggle: () => {} })),
    en: 'Show password',
    fr: 'Afficher le mot de passe',
  },
  {
    name: 'Login page (auth)',
    el: () => createElement(LoginPage),
    en: 'Welcome back',
    fr: 'Content de vous revoir',
  },
  {
    name: 'ProfileTab — profile, change password, notifications (account)',
    el: () => createElement(ProfileTab, { email: 'a@b.c' }),
    en: 'Change password',
    fr: 'Changer le mot de passe',
  },
  {
    name: 'LanguageSection (account)',
    el: () => createElement(LanguageSection),
    en: 'Language',
    fr: 'Langue',
  },
  {
    name: 'PlainMessageActions (chat message actions)',
    el: () => createElement(PlainMessageActions, { content: 'The answer is 42.', chatId: 'chat-1', onRegenerate: () => {}, onBranch: () => {} }),
    en: 'Report issue',
    fr: 'Signaler un problème',
    allow: ['The answer is 42.'],
  },
  {
    name: 'UserMessageEditor (chat edit-and-resend)',
    el: () => createElement(UserMessageEditor, { initialContent: 'hello world', onSubmit: () => {}, onCancel: () => {} }),
    en: 'Replies after this message will be replaced.',
    fr: 'Les réponses qui suivent ce message seront remplacées.',
    allow: ['hello world'],
  },
  {
    name: 'FloatingChrome (chat header, guest)',
    el: () => createElement(FloatingChrome, { isLoggedIn: false, sidebarOpen: false, onToggleSidebar: () => {}, onNewChat: () => {}, onLogin: () => {}, onSignup: () => {}, chatTitle: null }),
    en: 'Open sidebar',
    fr: 'Ouvrir la barre latérale',
  },
  {
    name: 'GuestSidebar (nav)',
    el: () => createElement(GuestSidebar, { open: true, onClose: () => {}, sessions: [], activeId: null, onSelect: () => {}, onDelete: () => {}, onNewChat: () => {} }),
    en: 'Sign up to save your history',
    fr: 'Inscrivez-vous pour conserver votre historique',
  },
  {
    name: 'RotatingTagline (home)',
    el: () => createElement(RotatingTagline),
    en: 'Hosted on Canadian soil',
    fr: 'Hébergé en sol canadien',
  },
];

describe.each(SURFACES)('$name', ({ el, en, fr, allow = [] }) => {
  it('renders the en-CA source without a provider (unchanged English)', () => {
    expect(decode(render(el(), null))).toContain(en);
  });

  it('renders French under fr-CA, with no English left behind', () => {
    const html = decode(render(el(), 'fr-CA'));
    expect(html).toContain(fr);
    expect(html).not.toContain(en);
  });

  it('every visible string comes from a catalog (pseudo-locale en-XA)', () => {
    const html = render(el(), 'en-XA');
    expect(html).toContain('⟦');
    expect(unlocalized(html, [...ALLOW, ...allow])).toEqual([]);
  });
});

describe('pseudo-locale check self-test', () => {
  it('flags English that bypassed the catalog', () => {
    expect(unlocalized('<button title="Open">⟦Ŝåvé⟧</button><p>Hard-coded</p>')).toEqual(['Hard-coded', 'Open']);
  });
});
