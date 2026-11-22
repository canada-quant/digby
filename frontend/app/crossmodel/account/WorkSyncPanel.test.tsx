// @vitest-environment jsdom
/**
 * AGT-8 — Account → Integrations → "Sync my files" (WorkSyncPanel) rendered
 * into a real DOM against a mocked API. Pins: hidden in air-gap mode and when
 * the provider is not connected; turning it on with a missing scope opens the
 * consent dialog listing EXACTLY the scopes and why, and only "Continue" goes
 * to the provider — with the features already on (incremental, never wider);
 * the status line, counts and error copy; pause / resume / re-sync; turning
 * it off is confirmed and deletes; the Google account picker; loading and
 * error states; and a fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, createElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ status: vi.fn(), enable: vi.fn(), setPaused: vi.fn(), resync: vi.fn(), disable: vi.fn() }));
vi.mock('@/lib/api/work-sync', async (orig) => ({ ...(await orig<typeof import('@/lib/api/work-sync')>()), workSyncApi: api }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import WorkSyncPanel, { WorkSyncView } from './WorkSyncPanel';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import { workSyncConsentUrl, type PersonalStatus, type WorkSource } from '@/lib/api/work-sync';

const SOURCE = (over: Partial<WorkSource> = {}): WorkSource => ({
  id: 'src-1', kind: 'personal', provider: 'microsoft', name: 'OneDrive', status: 'active', phase: 'delta', googleLabel: null, organizationId: null,
  includePaths: [], excludePaths: [], permissionMode: 'standard', maxFileBytes: 26214400, maxItems: 2000,
  itemCount: 42, skippedCount: 3, chunkCount: 300, pendingCount: 2, unresolvedGrants: 0,
  lastSyncAt: new Date(Date.now() - 5 * 60_000).toISOString(), lastSuccessAt: new Date(Date.now() - 5 * 60_000).toISOString(), lastAclSweepAt: null,
  lastError: null, lastErrorAt: null, backoffUntil: null, createdAt: '2026-11-20T10:00:00Z', ...over,
});
const FILES_READ = { scope: 'Files.Read', label: 'Files.Read', why: 'Read the files in your own OneDrive so Digby can index them for you. Read-only.', optional: false };
const STATUS = (over: Partial<PersonalStatus> = {}): PersonalStatus => ({
  available: true, airgap: false,
  microsoft: { configured: true, connected: true, account: 'ann@contoso.com', enabledFeatures: ['mail', 'calendar'], source: null, missingScopes: [FILES_READ], requiredScopes: [FILES_READ] },
  google: { configured: true, accounts: [{ label: 'Work', email: 'ann@contoso.com' }, { label: 'Personal', email: 'ann@gmail.com' }], source: null, missingScopes: [], requiredScopes: [] },
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };

async function mount(provider: 'microsoft' | 'google' = 'microsoft') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(createElement(WorkSyncPanel, { provider })); });
  await flush();
}

const hrefs: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  hrefs.length = 0;
  window.localStorage.setItem('accessToken', 'tok');
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, search: '', set href(v: string) { hrefs.push(v); }, get href() { return 'http://localhost/account'; } } });
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); document.body.innerHTML = ''; });

describe('WorkSyncPanel', () => {
  it('is hidden in air-gap mode and when the provider is not connected', async () => {
    api.status.mockResolvedValue(STATUS({ airgap: true, available: false }));
    await mount();
    expect(q('[data-work-sync]')).toBeNull();
    act(() => root.unmount()); container.remove();
    api.status.mockResolvedValue(STATUS({ microsoft: { ...STATUS().microsoft, connected: false } }));
    await mount();
    expect(q('[data-work-sync]')).toBeNull();
  });

  it('turning it on with a missing scope shows exactly that scope and why; Continue asks Microsoft incrementally', async () => {
    api.status.mockResolvedValue(STATUS());
    api.enable.mockResolvedValue({ needsConsent: true, missingScopes: [FILES_READ], source: SOURCE({ status: 'needs_consent' }) });
    await mount();
    expect(q('[data-work-sync="microsoft"]')?.getAttribute('data-state')).toBe('off');
    await click(q('[data-work-sync-toggle]'));
    expect(api.enable).toHaveBeenCalledWith('microsoft', null);
    const dialog = q('[data-work-sync-consent]');
    expect(dialog?.textContent).toContain('Files.Read');
    expect(dialog?.textContent).toContain('Read the files in your own OneDrive');
    expect(hrefs).toEqual([]); // nothing happens before Continue
    await click(q('[data-work-sync-continue]'));
    expect(hrefs).toHaveLength(1);
    const url = new URL(hrefs[0]);
    expect(url.pathname).toMatch(/\/crossmodel\/microsoft\/auth$/);
    expect(url.searchParams.get('sync')).toBe('personal');
    expect(url.searchParams.get('features')).toBe('mail,calendar'); // the features already on — never wider
  });

  it('with the scope granted it turns on directly and shows the status, counts and actions', async () => {
    api.status.mockResolvedValueOnce(STATUS({ microsoft: { ...STATUS().microsoft, missingScopes: [] } }))
      .mockResolvedValue(STATUS({ microsoft: { ...STATUS().microsoft, missingScopes: [], source: SOURCE() } }));
    api.enable.mockResolvedValue({ needsConsent: false, missingScopes: [], source: SOURCE() });
    await mount();
    await click(q('[data-work-sync-toggle]'));
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('File sync is on'));
    expect(q('[data-work-sync-status]')?.textContent).toContain('Up to date');
    expect(q('[data-work-sync-counts]')?.textContent).toMatch(/42 files indexed · 2 waiting · 3 skipped · last synced/);
  });

  it('pause / resume and re-sync call the API; turning off is confirmed, then deletes', async () => {
    api.status.mockResolvedValue(STATUS({ microsoft: { ...STATUS().microsoft, missingScopes: [], source: SOURCE() } }));
    api.setPaused.mockResolvedValue(SOURCE({ status: 'paused' }));
    api.resync.mockResolvedValue(SOURCE({ phase: 'crawl' }));
    api.disable.mockResolvedValue(undefined);
    await mount();
    await click(q('[data-work-sync-pause]'));
    expect(api.setPaused).toHaveBeenCalledWith('src-1', true);
    await click(q('[data-work-sync-resync]'));
    expect(api.resync).toHaveBeenCalledWith('src-1');
    await click(q('[data-work-sync-off]'));
    expect(api.disable).not.toHaveBeenCalled();
    expect(q('[data-work-sync-confirm-off]')?.textContent).toContain('deletes its copy of your files');
    await click(q('[data-work-sync-confirm]'));
    expect(api.disable).toHaveBeenCalledWith('src-1');
  });

  it('a stopped source says why (the error code\'s copy)', async () => {
    api.status.mockResolvedValue(STATUS({ microsoft: { ...STATUS().microsoft, source: SOURCE({ status: 'error', lastError: 'token_refresh' }) } }));
    await mount();
    expect(q('[data-work-sync-status]')?.textContent).toContain('Sync stopped');
    expect(q('[data-work-sync-error]')?.textContent).toContain('Reconnect the account');
  });

  it('Google: picks the account, and the consent keeps that account\'s label', async () => {
    api.status.mockResolvedValue(STATUS({ google: { ...STATUS().google, missingScopes: [{ ...FILES_READ, scope: 'https://www.googleapis.com/auth/drive.readonly', label: 'drive.readonly' }] } }));
    api.enable.mockResolvedValue({ needsConsent: true, missingScopes: [{ ...FILES_READ, scope: 'https://www.googleapis.com/auth/drive.readonly', label: 'drive.readonly' }], source: SOURCE({ provider: 'google', status: 'needs_consent', googleLabel: 'Personal' }) });
    await mount('google');
    const select = q<HTMLSelectElement>('[data-work-sync-account]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    act(() => { setter.call(select, 'Personal'); select.dispatchEvent(new Event('change', { bubbles: true })); });
    await click(q('[data-work-sync-toggle]'));
    expect(api.enable).toHaveBeenCalledWith('google', 'Personal');
    await click(q('[data-work-sync-continue]'));
    const url = new URL(hrefs[0]);
    expect(url.pathname).toMatch(/\/crossmodel\/google\/auth$/);
    expect(url.searchParams.get('label')).toBe('Personal');
    expect(url.searchParams.get('workSync')).toBe('personal');
  });

  it('loading, then a load error with Retry (an outage never reads as "off")', async () => {
    api.status.mockRejectedValueOnce(new Error('down')).mockResolvedValue(STATUS());
    await mount();
    expect(q('[data-work-sync-load-error]')?.textContent).toContain("Couldn't load");
    await click(q('[data-work-sync-load-error] button'));
    expect(q('[data-work-sync="microsoft"]')).not.toBeNull();
  });
});

describe('the consent URL is incremental', () => {
  it('Microsoft carries the features already on + sync; Google the label + workSync (directory only on request)', () => {
    expect(workSyncConsentUrl('microsoft', 'org', { token: 't', features: [], base: '/api' })).toBe('/api/crossmodel/microsoft/auth?token=t&sync=org');
    expect(workSyncConsentUrl('google', 'org', { token: null, label: 'Work', directory: true, base: '/api' })).toBe('/api/crossmodel/google/auth?label=Work&workSync=directory');
  });
});

describe('fr-CA', () => {
  it('the switch, the status, the counts and the error render in French', () => {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') },
      createElement(WorkSyncView, { provider: 'microsoft', source: SOURCE({ status: 'error', lastError: 'throttled' }), missingScopes: [] })));
    expect(html).toContain('Synchroniser mes fichiers');
    expect(html).toContain('Synchronisation arrêtée');
    expect(html).toContain('42 fichiers indexés');
    expect(html).toContain('Le fournisseur a demandé à Digby de ralentir');
    expect(html).toContain('Mettre en pause');
    expect(html).not.toContain('Sync my files');
  });
});
