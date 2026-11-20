// @vitest-environment jsdom
/**
 * AGT-8 — Account → Admin → Work sources (WorkSourcesSection) rendered into a
 * real DOM against a mocked API. Pins: the air-gap notice replaces everything;
 * the connections panel (missing read scopes → the consent dialog → the
 * provider, incrementally; Google group lookups → workSync=directory); connect
 * a source (site → library → name / rules / permission mode / audience → the
 * exact payload); per-source health (status, counts, unresolved grants, the
 * error), pause, re-crawl, edit rules + mode, disconnect (confirmed); empty,
 * loading and error states; and a fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, createElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ adminOverview: vi.fn(), adminTargets: vi.fn(), adminCreate: vi.fn(), adminUpdate: vi.fn(), adminRecrawl: vi.fn(), adminRemove: vi.fn() }));
vi.mock('@/lib/api/work-sync', async (orig) => ({ ...(await orig<typeof import('@/lib/api/work-sync')>()), workSyncApi: api }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import { WorkSourcesSection, SourceCard } from './WorkSourcesSection';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AdminOverview, WorkSource } from '@/lib/api/work-sync';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SRC = (over: Partial<WorkSource> = {}): WorkSource => ({
  id: 'ws-1', kind: 'org', provider: 'microsoft', name: 'Finance — Documents', status: 'active', phase: 'delta', googleLabel: null, organizationId: ORG,
  includePaths: ['/finance'], excludePaths: ['/finance/hr'], permissionMode: 'standard', maxFileBytes: 26214400, maxItems: 10000,
  itemCount: 1200, skippedCount: 14, chunkCount: 9000, pendingCount: 0, unresolvedGrants: 3,
  lastSyncAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString(), lastAclSweepAt: null,
  lastError: null, lastErrorAt: null, backoffUntil: null, createdAt: '2026-11-20T10:00:00Z', ...over,
});
const SITES = { scope: 'Sites.Read.All', label: 'Sites.Read.All', why: 'Find the SharePoint site and its document libraries. Read-only.', optional: false };
const DIR = { scope: 'https://www.googleapis.com/auth/admin.directory.group.readonly', label: 'admin.directory.group.readonly', why: 'Optional, needs a Google Workspace admin: look up which Google Groups each member belongs to.', optional: true };
const OVERVIEW = (over: Partial<AdminOverview> = {}): AdminOverview => ({
  available: true, airgap: false, sources: [SRC()], orgs: [{ id: ORG, name: 'Contoso' }],
  connections: {
    microsoft: { configured: true, connected: true, account: 'admin@contoso.com', missingScopes: [SITES], enabledFeatures: ['files'] },
    google: { configured: true, accounts: [{ label: 'Work', email: 'admin@contoso.com', missingScopes: [], directory: false }] },
  },
  requiredScopes: { microsoft: [SITES], google: [DIR] },
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(createElement(WorkSourcesSection)); });
  await flush();
}

const hrefs: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  hrefs.length = 0;
  window.localStorage.setItem('accessToken', 'tok');
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, set href(v: string) { hrefs.push(v); }, get href() { return 'http://localhost/account'; } } });
  api.adminOverview.mockResolvedValue(OVERVIEW());
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); document.body.innerHTML = ''; });

describe('WorkSourcesSection', () => {
  it('air-gap: a notice instead of every control', async () => {
    api.adminOverview.mockResolvedValue(OVERVIEW({ airgap: true, available: false }));
    await mount();
    expect(q('[data-work-sources-airgap]')?.textContent).toContain('air-gapped');
    expect(q('[data-connect-source]')).toBeNull();
    expect(q('[data-work-source]')).toBeNull();
  });

  it('source health: status, counts, audience, unresolved grants and rules', async () => {
    await mount();
    const card = q('[data-work-source="ws-1"]')!;
    expect(card.textContent).toContain('Finance — Documents');
    expect(card.querySelector('[data-source-status="active"]')?.textContent).toBe('Up to date');
    expect(card.textContent).toContain('1200 files indexed');
    expect(card.textContent).toContain('Members of Contoso');
    expect(card.querySelector('[data-work-source-unresolved]')?.textContent).toContain('3 sharing grants could not be checked');
    expect(card.textContent).toContain('/finance/hr');
    expect(card.querySelector('[data-work-source-caps]')?.textContent).toBe('Files up to 25 MB · at most 10000 files');
  });

  it('missing read scopes: the dialog lists them, Continue asks Microsoft with sync=org and the features already on', async () => {
    await mount();
    await click(q('[data-grant="microsoft"]'));
    expect(q('[data-work-sync-consent]')?.textContent).toContain('Sites.Read.All');
    await click(q('[data-work-sync-continue]'));
    const url = new URL(hrefs[0], 'http://localhost');
    expect(url.pathname).toMatch(/\/crossmodel\/microsoft\/auth$/);
    expect(url.searchParams.get('sync')).toBe('org');
    expect(url.searchParams.get('features')).toBe('files');
  });

  it('Google group lookups ask only for the Directory scope (workSync=directory)', async () => {
    await mount();
    await click(q('[data-grant="google-directory"]'));
    expect(q('[data-work-sync-consent]')?.textContent).toContain('admin.directory.group.readonly');
    await click(q('[data-work-sync-continue]'));
    const url = new URL(hrefs[0], 'http://localhost');
    expect(url.pathname).toMatch(/\/crossmodel\/google\/auth$/);
    expect(url.searchParams.get('workSync')).toBe('directory');
    expect(url.searchParams.get('label')).toBe('Work');
  });

  it('connect a source: site → library → rules, mode and audience → the exact payload', async () => {
    api.adminTargets.mockResolvedValueOnce([{ kind: 'site', id: 'contoso.sharepoint.com,1,2', name: 'Finance', webUrl: 'https://contoso.sharepoint.com/sites/fin' }])
      .mockResolvedValueOnce([{ kind: 'library', id: 'b!lib', name: 'Documents', webUrl: 'https://contoso.sharepoint.com/sites/fin/Shared', siteId: 'contoso.sharepoint.com,1,2' }]);
    api.adminCreate.mockResolvedValue({ needsConsent: false, missingScopes: [], source: SRC({ id: 'ws-2' }) });
    await mount();
    type(q<HTMLInputElement>('[data-target-search]')!, 'fin');
    await click(q('[data-target-search-go]'));
    expect(api.adminTargets).toHaveBeenCalledWith({ provider: 'microsoft', q: 'fin' });
    await click(q('[data-target="contoso.sharepoint.com,1,2"]'));
    expect(api.adminTargets).toHaveBeenLastCalledWith({ provider: 'microsoft', q: 'fin', siteId: 'contoso.sharepoint.com,1,2' });
    await click(q('[data-target="b!lib"]'));
    const details = q('[data-connect-details]')!;
    const [inc, exc] = [...details.querySelectorAll('textarea')] as HTMLTextAreaElement[];
    type(inc, '/Finance\n/Board');
    type(exc, '/Finance/HR');
    await click(details.querySelector('[data-mode="exclude_links"]'));
    const audience = details.querySelector('[data-audience]') as HTMLSelectElement;
    act(() => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(audience, ORG); audience.dispatchEvent(new Event('change', { bubbles: true })); });
    await click(q('[data-connect-submit]'));
    expect(api.adminCreate).toHaveBeenCalledWith({
      provider: 'microsoft', name: 'Finance — Documents',
      target: { driveId: 'b!lib', siteId: 'contoso.sharepoint.com,1,2', webUrl: 'https://contoso.sharepoint.com/sites/fin/Shared' },
      includePaths: ['/Finance', '/Board'], excludePaths: ['/Finance/HR'], permissionMode: 'exclude_links', organizationId: ORG,
    });
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringContaining('Source connected'));
  });

  it('pause, re-crawl, edit rules + mode, and a confirmed disconnect', async () => {
    api.adminUpdate.mockResolvedValue(SRC());
    api.adminRecrawl.mockResolvedValue(SRC({ phase: 'crawl' }));
    api.adminRemove.mockResolvedValue(undefined);
    await mount();
    await click(q('[data-work-source-pause]'));
    expect(api.adminUpdate).toHaveBeenCalledWith('ws-1', { paused: true });
    await click(q('[data-work-source-recrawl]'));
    expect(api.adminRecrawl).toHaveBeenCalledWith('ws-1');
    await click(q('[data-work-source-edit]'));
    const editor = q('[data-work-source-editor]')!;
    type(editor.querySelectorAll('textarea')[1] as HTMLTextAreaElement, '/Finance/HR\n/Finance/Payroll');
    await click(editor.querySelector('[data-mode="direct_only"]'));
    await click(q('[data-work-source-save]'));
    expect(api.adminUpdate).toHaveBeenLastCalledWith('ws-1', { includePaths: ['/finance'], excludePaths: ['/Finance/HR', '/Finance/Payroll'], permissionMode: 'direct_only', maxFileBytes: 26214400, maxItems: 10000 });
    await click(q('[data-work-source-remove]'));
    expect(api.adminRemove).not.toHaveBeenCalled();
    expect(q('[data-work-source-confirm-remove]')?.textContent).toContain('deletes everything it synced from Finance — Documents');
    await click(q('[data-work-source-confirm]'));
    expect(api.adminRemove).toHaveBeenCalledWith('ws-1');
  });

  it('empty, loading and error states', async () => {
    api.adminOverview.mockResolvedValue(OVERVIEW({ sources: [] }));
    await mount();
    expect(q('[data-work-sources-empty]')?.textContent).toContain('No work sources yet');
    act(() => root.unmount()); container.remove();
    api.adminOverview.mockRejectedValueOnce(new Error('down')).mockResolvedValue(OVERVIEW());
    await mount();
    expect(q('[data-work-sources-error]')?.textContent).toContain("Couldn't load the work sources");
    await click(q('[data-work-sources-error] button'));
    expect(q('[data-work-sources]')).not.toBeNull();
  });
});

describe('fr-CA', () => {
  it('a source card renders in French', () => {
    const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') },
      createElement(SourceCard, { source: SRC({ status: 'needs_consent', lastError: 'needs_consent' }), orgName: 'Contoso' })));
    expect(html).toContain('En attente de votre autorisation');
    expect(html).toContain('1200 fichiers indexés');
    expect(html).toContain('Membres de Contoso');
    expect(html).toContain('3 autorisations de partage n’ont pas pu être vérifiées');
    expect(html).toContain('Tout relire');
    expect(html).not.toContain('Re-crawl');
  });
});
