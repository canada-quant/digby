/**
 * Directory (LDAP / Active Directory) sign-in on the login page — roadmap SEC-7,
 * docs/LDAP.md.
 *
 * Two halves:
 *  - BEHAVIOUR of lib/auth.ts: ldapStatus() reads any failure as "off" (the
 *    normal form must never hide behind a broken probe), and ldapLogin() posts
 *    the password exactly as typed and stores the access token like login().
 *  - SOURCE PINS on app/login/page.tsx (the marketing-pins idiom — this client
 *    component is not mounted here): the option appears only when the backend
 *    says LDAP is on, uses the agreed label, refuses an empty password in the
 *    handler, and never trims the directory password.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { enCA } from '@/lib/i18n/catalogs/en-CA';

const get = vi.fn();
const post = vi.fn();
vi.mock('@/lib/api-client', () => ({ default: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) } }));
vi.mock('@/lib/web-push', () => ({ forgetBrowserPushLocally: vi.fn() }));

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};

import { authApi } from '@/lib/auth';

const PAGE = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
const API_CLIENT = readFileSync(join(__dirname, '..', '..', 'lib', 'api-client.ts'), 'utf8');

describe('lib/auth directory sign-in', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    store.clear();
  });

  it('ldapStatus reports the backend answer', async () => {
    get.mockResolvedValue({ data: { success: true, data: { enabled: true } } });
    await expect(authApi.ldapStatus()).resolves.toEqual({ enabled: true });
    expect(get).toHaveBeenCalledWith('/auth/ldap/status');
  });

  it('ldapStatus reads a failed probe, or anything but enabled === true, as off', async () => {
    get.mockRejectedValue(new Error('404'));
    await expect(authApi.ldapStatus()).resolves.toEqual({ enabled: false });
    get.mockResolvedValue({ data: { data: { enabled: 'yes' } } });
    await expect(authApi.ldapStatus()).resolves.toEqual({ enabled: false });
  });

  it('ldapLogin posts the password untouched and stores the access token', async () => {
    post.mockResolvedValue({ data: { data: { accessToken: 'tok', user: { id: 'u1' } } } });
    const out = await authApi.ldapLogin({ username: 'jane', password: '  spaced pw ' });
    expect(post).toHaveBeenCalledWith('/auth/ldap/login', { username: 'jane', password: '  spaced pw ' });
    expect(out.user.id).toBe('u1');
    expect(store.get('accessToken')).toBe('tok');
  });
});

describe('login page directory sign-in [login/page.tsx]', () => {
  it('asks the backend whether LDAP is on, and starts OFF', () => {
    expect(PAGE).toMatch(/const \[ldapEnabled, setLdapEnabled\] = useState\(false\)/);
    expect(PAGE).toContain('authApi.ldapStatus()');
  });

  it('offers "Sign in with your directory account" only when enabled, on the Sign In tab', () => {
    expect(PAGE).toContain("{tab === 'login' && ldapEnabled && (");
    // SEC-8: the label lives in the en-CA catalog (same English text).
    expect(PAGE).toContain("t('useDirectory')");
    expect(enCA.auth.useDirectory).toBe('Sign in with your directory account');
    expect(PAGE).toContain("tab === 'login' && ldapEnabled && loginMode === 'directory'");
    // The email form stays the default whenever LDAP is off.
    expect(PAGE).toContain("tab === 'login' && (!ldapEnabled || loginMode === 'password')");
  });

  it('refuses an empty directory password in the handler and never trims it', () => {
    const handler = PAGE.slice(PAGE.indexOf('const handleDirectoryLogin'), PAGE.indexOf('const handleSignup'));
    expect(handler).toContain('if (!directoryUsername.trim() || !directoryPassword) return;');
    expect(handler).toContain('authApi.ldapLogin({ username: directoryUsername.trim(), password: directoryPassword })');
    expect(handler).not.toContain('directoryPassword.trim()');
  });

  it('labels its fields for assistive tech and the password manager', () => {
    expect(PAGE).toContain('htmlFor="directory-username"');
    expect(PAGE).toContain('id="directory-username"');
    expect(PAGE).toContain('htmlFor="directory-password"');
    expect(PAGE).toMatch(/id="directory-password"[\s\S]*?autoComplete="current-password"/);
  });

  it('a wrong directory password is shown, not swallowed by a token refresh', () => {
    expect(API_CLIENT).toContain("reqUrl.includes('/auth/ldap/login')");
  });
});
