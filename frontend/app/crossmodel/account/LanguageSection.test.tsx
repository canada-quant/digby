// @vitest-environment jsdom
/**
 * SEC-8 — the language pickers, rendered into a real DOM (jsdom, real React,
 * the real LocaleProvider) with the API client and the router mocked:
 *  - Account → Appearance → Language SAVES the choice per user
 *    (PUT /crossmodel/preferences { locale }), then mirrors it into the
 *    digby_locale cookie and refreshes the server layouts (no full reload);
 *  - a refused save changes nothing (no cookie, no refresh) and says so;
 *  - the sign-in page switch (no user) only sets the cookie;
 *  - the provider keeps <html lang> on the active locale and restores the
 *    default when it unmounts;
 *  - the saved-preference sync: a saved locale that differs from the rendered
 *    one wins (cookie + refresh); with none saved, a negotiated French UI is
 *    recorded so the chat agent replies in French.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

const mockRouter = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => mockRouter, useServerInsertedHTML: vi.fn() }));
const mockApi = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ default: mockApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { LanguageSection } from './LanguageSection';
import { LanguageSwitch } from '@/components/i18n/LanguageSwitch';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';

let host: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}

async function mount(el: ReactElement, locale: AnyLocale = 'en-CA', sync = false) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(LocaleProvider, { locale, messages: localeMessages(locale), syncSavedPreference: sync }, el));
  });
  await settle();
}

async function click(el: Element | null) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).click(); });
  await settle();
}

const radio = (locale: string) => host.querySelector(`input[type="radio"][value="${locale}"]`);
const cookie = () => document.cookie;

function clearCookie() {
  document.cookie = 'digby_locale=; Path=/; Max-Age=0';
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  clearCookie();
  localStorage.clear();
  document.documentElement.lang = 'en-CA';
  mockRouter.refresh.mockReset();
  mockApi.get.mockReset();
  mockApi.put.mockReset().mockResolvedValue({ data: { success: true, data: {} } });
  mockToast.success.mockReset();
  mockToast.error.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Account → Language (LanguageSection)', () => {
  it('lists both languages by their own names, the active one checked', async () => {
    await mount(createElement(LanguageSection), 'fr-CA');
    expect(host.textContent).toContain('English');
    expect(host.textContent).toContain('Français');
    expect((radio('fr-CA') as HTMLInputElement).checked).toBe(true);
    expect(host.querySelector('label[lang="fr-CA"]')).not.toBeNull();
    expect(host.textContent).toContain('Langue'); // the section itself renders in the active locale
  });

  it('saves the choice per user, then sets the cookie and refreshes the server layouts', async () => {
    localStorage.setItem('accessToken', 'tok');
    await mount(createElement(LanguageSection));
    await click(radio('fr-CA'));
    expect(mockApi.put).toHaveBeenCalledWith('/crossmodel/preferences', { locale: 'fr-CA' });
    expect(cookie()).toContain('digby_locale=fr-CA');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(document.documentElement.lang).toBe('fr-CA');
    expect(mockToast.success).toHaveBeenCalledWith('Language saved.');
  });

  it('a refused save changes nothing and says so', async () => {
    localStorage.setItem('accessToken', 'tok');
    mockApi.put.mockRejectedValueOnce(Object.assign(new Error('400'), { response: { status: 400 } }));
    await mount(createElement(LanguageSection));
    await click(radio('fr-CA'));
    expect(cookie()).not.toContain('digby_locale=fr-CA');
    expect(mockRouter.refresh).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith('Could not save your language — try again.');
  });

  it('choosing the active language is a no-op', async () => {
    localStorage.setItem('accessToken', 'tok');
    await mount(createElement(LanguageSection));
    await click(radio('en-CA'));
    expect(mockApi.put).not.toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});

describe('sign-in page switch (LanguageSwitch)', () => {
  it('names the other language in that language and only sets the cookie', async () => {
    await mount(createElement(LanguageSwitch));
    const btn = host.querySelector('[data-testid="language-switch"]');
    expect(btn?.textContent).toBe('Français');
    expect(btn?.getAttribute('lang')).toBe('fr-CA');
    await click(btn);
    expect(mockApi.put).not.toHaveBeenCalled();
    expect(cookie()).toContain('digby_locale=fr-CA');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });

  it('in French it offers English', async () => {
    await mount(createElement(LanguageSwitch), 'fr-CA');
    expect(host.querySelector('[data-testid="language-switch"]')?.textContent).toBe('English');
  });
});

describe('LocaleProvider', () => {
  it('keeps <html lang> on the active locale and restores the default on unmount', async () => {
    await mount(createElement('p', null, 'x'), 'fr-CA');
    expect(document.documentElement.lang).toBe('fr-CA');
    act(() => root.unmount());
    expect(document.documentElement.lang).toBe('en-CA');
    root = createRoot(host); // afterEach unmounts again
  });

  it('sync: a saved locale that differs from the rendered one wins (cookie + refresh)', async () => {
    localStorage.setItem('accessToken', 'tok');
    mockApi.get.mockResolvedValue({ data: { data: { locale: 'fr-CA' } } });
    await mount(createElement('p', null, 'x'), 'en-CA', true);
    expect(mockApi.get).toHaveBeenCalledWith('/crossmodel/preferences');
    expect(cookie()).toContain('digby_locale=fr-CA');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });

  it('sync: nothing saved while the UI negotiated French → record it (the agent then replies in French)', async () => {
    localStorage.setItem('accessToken', 'tok');
    mockApi.get.mockResolvedValue({ data: { data: { locale: '' } } });
    await mount(createElement('p', null, 'x'), 'fr-CA', true);
    expect(mockApi.put).toHaveBeenCalledWith('/crossmodel/preferences', { locale: 'fr-CA' });
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  it('sync: the saved locale already rendered, English with nothing saved, or no session → no change', async () => {
    localStorage.setItem('accessToken', 'tok');
    mockApi.get.mockResolvedValue({ data: { data: { locale: 'fr-CA' } } });
    await mount(createElement('p', null, 'x'), 'fr-CA', true);
    act(() => root.unmount()); host.remove();
    mockApi.get.mockResolvedValue({ data: { data: { locale: '' } } });
    await mount(createElement('p', null, 'x'), 'en-CA', true);
    act(() => root.unmount()); host.remove();
    localStorage.clear();
    mockApi.get.mockClear();
    await mount(createElement('p', null, 'x'), 'en-CA', true);
    expect(mockApi.get).not.toHaveBeenCalled();
    expect(mockApi.put).not.toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});
