// @vitest-environment jsdom
/**
 * Account → Saved logins (AGT-4), RENDERED into a real DOM against a mocked
 * browser-agent API. Pins: loading, empty and error (with retry) states; one
 * row per site with the username and last-used line (never a password);
 * delete behind an inline confirm; "Ask every time" only on an always-allowed
 * login; and the tab is registered on the account page.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ listSavedLogins: vi.fn(), deleteSavedLogin: vi.fn(), askEveryTime: vi.fn() }));
vi.mock('@/lib/api/browser-agent', async (orig) => {
  const real = await orig<typeof import('@/lib/api/browser-agent')>();
  return { ...real, browserAgentApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { SavedLoginsTab, lastUsedLabel } from './SavedLoginsTab';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const L = (host: string, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${host.length.toString().padStart(12, '0')}`,
  origin: `https://${host}`, host, username: `user@${host}`, createdAt: '2026-11-01T09:00:00.000Z', lastUsedAt: null, alwaysAllowed: false, ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(SavedLoginsTab)); });
  await flush();
}
const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
const rows = () => Array.from(host.querySelectorAll('[data-saved-login-row]')).map((r) => r.getAttribute('data-saved-login-row'));

beforeEach(() => { vi.clearAllMocks(); api.deleteSavedLogin.mockResolvedValue(undefined); api.askEveryTime.mockResolvedValue(undefined); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('SavedLoginsTab', () => {
  it('shows a spinner while loading', async () => {
    api.listSavedLogins.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(host.querySelector('[aria-label="Loading saved logins"]')).toBeTruthy();
  });

  it('has an honest empty state', async () => {
    api.listSavedLogins.mockResolvedValue([]);
    await mount();
    expect(host.textContent).toContain('No saved logins.');
  });

  it('shows a load error with retry', async () => {
    api.listSavedLogins.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([L('a.example.test')]);
    await mount();
    expect(host.textContent).toContain("Couldn't load your saved logins.");
    const retry = Array.from(host.querySelectorAll('button')).find((b) => /retry|try again/i.test(b.textContent || ''));
    await click(retry);
    expect(rows()).toEqual(['a.example.test']);
  });

  it('lists one row per site with the username and last-used line', async () => {
    api.listSavedLogins.mockResolvedValue([L('a.example.test'), L('bb.example.test', { lastUsedAt: new Date(Date.now() - 3 * 86400_000).toISOString(), alwaysAllowed: true })]);
    await mount();
    expect(rows()).toEqual(['a.example.test', 'bb.example.test']);
    expect(host.textContent).toContain('user@a.example.test · Never used yet');
    expect(host.textContent).toContain('Always allowed');
    expect(host.textContent).not.toMatch(/password:/i);
  });

  it('deletes behind an inline confirm', async () => {
    api.listSavedLogins.mockResolvedValue([L('a.example.test')]);
    await mount();
    await click(button('Delete the saved login for a.example.test'));
    expect(host.querySelector('[role=group]')?.textContent).toContain('Delete the saved login for a.example.test?');
    await click(button('Delete'));
    expect(api.deleteSavedLogin).toHaveBeenCalledWith(L('a.example.test').id);
    expect(rows()).toEqual([]);
  });

  it('"Ask every time" appears only on an always-allowed login and turns it off', async () => {
    api.listSavedLogins.mockResolvedValue([L('a.example.test'), L('bb.example.test', { alwaysAllowed: true })]);
    await mount();
    const askButtons = Array.from(host.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Ask every time');
    expect(askButtons).toHaveLength(1);
    await click(askButtons[0]);
    expect(api.askEveryTime).toHaveBeenCalledWith(L('bb.example.test').id);
    expect(host.textContent).not.toContain('Always allowed');
  });

  it('lastUsedLabel', () => {
    expect(lastUsedLabel(null)).toBe('Never used yet');
    expect(lastUsedLabel(new Date().toISOString())).toMatch(/^Last used /);
  });

  it('is a registered, deep-linkable account tab', () => {
    const page = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
    // SEC-8: tab names are catalog keys (same English text).
    expect(page).toContain("{ id: 'logins',       label: 'tabLogins',       icon: KeySquare         }");
    expect(enCA.account.tabLogins).toBe('Saved logins');
    expect(page).toContain("{activeTab === 'logins'       && <SavedLoginsTab />}");
  });
});
