// @vitest-environment jsdom
/**
 * AGT-7 — the connector catalogue (ConnectorCatalogSection) rendered into a
 * real DOM against a mocked API. Pins: search, category chips and the status
 * filter; the status badge + reason per card; "Request a connector" on a
 * no-connector card and on a search that finds nothing; the debounced search
 * miss (only the app name is sent); the "Use computer control" hint only on
 * apps without a connector; the fallback setting (off / ask / allow); the
 * admin-only "Most requested" list; a template card fires the pick event;
 * the air-gap notice; and a fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, createElement, type ReactElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const api = vi.hoisted(() => ({ catalog: vi.fn(), recordDemand: vi.fn(), demand: vi.fn(), preferences: vi.fn(), setPreferences: vi.fn() }));
vi.mock('@/lib/api/connectors', async (orig) => ({ ...(await orig<typeof import('@/lib/api/connectors')>()), connectorsApi: api }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import ConnectorCatalogSection, { ConnectorCard, FallbackSetting } from './ConnectorCatalogSection';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import { CONNECTOR_PICK_EVENT, SEARCH_MISS_DEBOUNCE_MS } from '@/lib/connectors';
import type { CatalogEntry, ConnectorCatalog } from '@/lib/api/connectors';

const entry = (over: Partial<CatalogEntry>): CatalogEntry => ({
  id: 'mcp:x', source: 'template', name: 'X', description: '', category: 'productivity', aliases: [], status: 'available', auth: 'bearer',
  network: 'vendor_cloud', downloadsAtRuntime: false, airgap: false, ...over,
});

const CATALOG = (over: Partial<ConnectorCatalog> = {}): ConnectorCatalog => ({
  airgap: false, hiddenForAirgap: 0, admin: false,
  fallback: { mode: 'ask', computer: 'ready', browser: 'read' },
  categories: ['automation', 'data', 'design', 'productivity'],
  entries: [
    entry({ id: 'builtin:google', source: 'builtin', name: 'Google Workspace', aliases: ['gmail'], status: 'connected' }),
    entry({ id: 'mcp:linear', templateId: 'linear', name: 'Linear', description: 'Issues, projects and cycles', tools: { read: ['Issues'], write: ['Create issues'] }, scopes: ['API key'] }),
    entry({ id: 'mcp:postgres-readonly', templateId: 'postgres-readonly', name: 'PostgreSQL (read-only role)', category: 'data', status: 'needs_admin', statusReason: 'admin_only', network: 'your_server', downloadsAtRuntime: true }),
    entry({ id: 'bridge:bridge-n8n', source: 'bridge', templateId: 'bridge-n8n', provider: 'n8n', name: 'n8n (self-hosted)', category: 'automation', network: 'your_server', airgap: true }),
    entry({ id: 'mcp:notion', templateId: 'notion', name: 'Notion', status: 'coming', statusReason: 'oauth_coming' }),
    entry({ id: 'app:figma', source: 'none', name: 'Figma', category: 'design', status: 'no_connector' }),
  ],
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
const q = <T extends Element = HTMLElement>(sel: string) => container.querySelector(sel) as T | null;
const qa = (sel: string) => [...container.querySelectorAll(sel)];
const ids = () => qa('[data-catalog-entry]').map((el) => el.getAttribute('data-catalog-entry'));

function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
function choose(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('change', { bubbles: true })); });
}
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

async function mount(catalog = CATALOG()) {
  api.catalog.mockResolvedValue(catalog);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(createElement(ConnectorCatalogSection)); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  api.recordDemand.mockResolvedValue({ recorded: true });
  api.demand.mockResolvedValue({ rows: [{ name: 'procore', searches: 4, requests: 2, firstDay: '2026-11-01', lastDay: '2026-11-20' }], total: 1 });
  api.setPreferences.mockImplementation(async (fallback: string) => ({ fallback }));
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.useRealTimers(); });

describe('ConnectorCatalogSection', () => {
  it('lists every entry with its status; search, category chips and the status filter narrow it', async () => {
    await mount();
    expect(ids()).toEqual(['builtin:google', 'mcp:linear', 'mcp:postgres-readonly', 'bridge:bridge-n8n', 'mcp:notion', 'app:figma']);
    expect(q('[data-catalog-entry="builtin:google"] [data-catalog-status="connected"]')?.textContent).toContain('Connected');
    expect(q('[data-catalog-entry="mcp:postgres-readonly"] [data-status-reason="admin_only"]')?.textContent).toContain('only an admin can add it');
    expect(q('[data-catalog-count]')?.textContent).toBe('6 connectors');

    type(q<HTMLInputElement>('[data-catalog-search]')!, 'GMAIL');
    expect(ids()).toEqual(['builtin:google']);
    type(q<HTMLInputElement>('[data-catalog-search]')!, '');

    click(q('[data-catalog-category="automation"]'));
    expect(ids()).toEqual(['bridge:bridge-n8n']);
    click(q('[data-catalog-category=""]'));

    choose(q<HTMLSelectElement>('[data-catalog-status-filter]')!, 'needs_admin');
    expect(ids()).toEqual(['mcp:postgres-readonly']);
    choose(q<HTMLSelectElement>('[data-catalog-status-filter]')!, 'connected');
    expect(ids()).toEqual(['builtin:google']);
  });

  it('a template card fires the pick event (the MCP servers section opens its dialog)', async () => {
    await mount();
    const picks: unknown[] = [];
    const on = (ev: Event) => picks.push((ev as CustomEvent).detail);
    window.addEventListener(CONNECTOR_PICK_EVENT, on);
    click(q('[data-catalog-connect="mcp:linear"]'));
    click(q('[data-catalog-connect="bridge:bridge-n8n"]'));
    window.removeEventListener(CONNECTOR_PICK_EVENT, on);
    expect(picks).toEqual([{ templateId: 'linear' }, { templateId: 'bridge-n8n', provider: 'n8n' }]);
    expect(q('[data-catalog-connect="mcp:postgres-readonly"]')).toBeNull(); // needs admin: no Connect button
  });

  it('"Request a connector" on a no-connector card and on a coming one sends only the app name', async () => {
    await mount();
    expect(q('[data-catalog-entry="app:figma"] [data-computer-hint]')).not.toBeNull();
    expect(q('[data-catalog-entry="mcp:linear"] [data-computer-hint]')).toBeNull(); // the hint is only for apps without a connector
    click(q('[data-catalog-request="app:figma"]'));
    await flush();
    expect(api.recordDemand).toHaveBeenCalledWith('request', 'Figma');
    expect(q('[data-catalog-request="app:figma"]')?.textContent).toContain('Requested');
    expect((q('[data-catalog-request="app:figma"]') as HTMLButtonElement).disabled).toBe(true);
    click(q('[data-catalog-request="mcp:notion"]'));
    await flush();
    expect(api.recordDemand).toHaveBeenLastCalledWith('request', 'Notion');
    expect(q('[data-catalog-request="mcp:linear"]')).toBeNull();
  });

  it('a search that finds nothing: the empty state offers the request + computer control, and the miss is recorded once, after a pause', async () => {
    vi.useFakeTimers();
    await mount();
    type(q<HTMLInputElement>('[data-catalog-search]')!, 'Procore');
    expect(q('[data-catalog-empty="miss"]')?.textContent).toContain('No connector for “Procore” yet.');
    expect(q('[data-catalog-empty="miss"] [data-computer-hint="ask"]')?.textContent).toContain('Use computer control');
    expect(api.recordDemand).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(SEARCH_MISS_DEBOUNCE_MS + 10); });
    expect(api.recordDemand).toHaveBeenCalledTimes(1);
    expect(api.recordDemand).toHaveBeenCalledWith('search_miss', 'Procore');
    click(q('[data-catalog-request-miss]'));
    await flush();
    expect(api.recordDemand).toHaveBeenLastCalledWith('request', 'Procore');
    // a filter that hides everything is not a miss
    type(q<HTMLInputElement>('[data-catalog-search]')!, 'Linear');
    click(q('[data-catalog-category="design"]'));
    expect(q('[data-catalog-empty="filtered"]')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(SEARCH_MISS_DEBOUNCE_MS + 10); });
    expect(api.recordDemand.mock.calls.filter((c) => c[0] === 'search_miss')).toHaveLength(1);
  });

  it('the fallback setting saves off / ask / allow and its hint follows', async () => {
    await mount();
    expect(q('[data-fallback-setting]')?.getAttribute('data-fallback-setting')).toBe('ask');
    click(q('[data-fallback-mode="allow"]'));
    await flush();
    expect(api.setPreferences).toHaveBeenCalledWith('allow');
    expect(q('[data-fallback-setting]')?.getAttribute('data-fallback-setting')).toBe('allow');
    expect(q('[data-catalog-entry="app:figma"] [data-computer-hint]')?.getAttribute('data-computer-hint')).toBe('allow');
    click(q('[data-fallback-mode="off"]'));
    await flush();
    expect(q('[data-catalog-entry="app:figma"] [data-computer-hint]')?.textContent).toContain('is off');
  });

  it('"Most requested" is shown to admins only', async () => {
    await mount();
    expect(q('[data-most-requested]')).toBeNull();
    expect(api.demand).not.toHaveBeenCalled();
    act(() => root.unmount()); container.remove();
    await mount(CATALOG({ admin: true }));
    expect(api.demand).toHaveBeenCalled();
    expect(q('[data-demand-row="procore"]')?.textContent).toContain('2 requests · 4 searches');
  });

  it('a child account (403) sees nothing', async () => {
    api.catalog.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { response: { status: 403 } }));
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    await act(async () => { root.render(createElement(ConnectorCatalogSection)); });
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('air-gap mode says how many connectors it hid; a load error offers retry', async () => {
    await mount(CATALOG({ airgap: true, hiddenForAirgap: 31 }));
    expect(q('[data-airgap-notice]')?.textContent).toContain('31 connectors that need the internet are hidden');
    act(() => root.unmount()); container.remove();
    api.catalog.mockRejectedValueOnce(new Error('down'));
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    await act(async () => { root.render(createElement(ConnectorCatalogSection)); });
    await flush();
    expect(q('[data-connector-catalog="error"]')?.textContent).toContain("Couldn't load the connector catalogue.");
  });
  it('ticket ba8ba6eb: a connected template card shows its discovered tool count; a not-usable server is NOT Connected and carries the reason + real error', () => {
    const fallback = { mode: 'allow' as const, computer: 'none' as const, browser: 'read' as const };
    const connected = renderToStaticMarkup(createElement('ul', null, createElement(ConnectorCard, {
      entry: entry({ id: 'mcp:linear', templateId: 'linear', name: 'Linear', status: 'connected', connection: { health: 'healthy', toolCount: 12, enabled: true } }),
      fallback,
    })));
    expect(connected).toContain('data-catalog-status="connected"');
    expect(connected).toContain('data-catalog-tools="12"');
    expect(connected).toContain('12 tools');

    const failing = renderToStaticMarkup(createElement('ul', null, createElement(ConnectorCard, {
      entry: entry({
        id: 'mcp:github', templateId: 'github', name: 'GitHub', status: 'available', statusReason: 'needs_auth',
        connection: { health: 'unhealthy', toolCount: 0, enabled: true, lastError: 'HTTP 401 — the server wants a sign-in token.', lastErrorClass: 'auth' },
      }),
      fallback,
    })));
    expect(failing).not.toContain('Connected');
    expect(failing).toContain('data-catalog-status="available"');
    expect(failing).toContain('data-status-reason="needs_auth"');
    expect(failing).toContain('needs a sign-in token');
    expect(failing).toContain('data-catalog-error');
    expect(failing).toContain('HTTP 401 — the server wants a sign-in token.');

    // Flaky (degraded) but still offering tools = Connected, with the Flaky note beside the tool count.
    const flaky = renderToStaticMarkup(createElement('ul', null, createElement(ConnectorCard, {
      entry: entry({ id: 'mcp:gitlab', templateId: 'gitlab', name: 'GitLab', status: 'connected', connection: { health: 'degraded', toolCount: 3, enabled: true } }),
      fallback,
    })));
    expect(flaky).toContain('data-catalog-tools="3"');
    expect(flaky).toContain('3 tools');
    expect(flaky).toContain('Flaky');
  });
});



describe('fr-CA', () => {
  const fr = (el: ReactElement) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, el));
  it('cards, statuses, the computer-control hint and the setting render in French', () => {
    const fallback = { mode: 'ask' as const, computer: 'no_consent' as const, browser: 'read' as const };
    const card = fr(createElement('ul', null, createElement(ConnectorCard, { entry: entry({ id: 'app:figma', source: 'none', name: 'Figma', status: 'no_connector' }), fallback })));
    expect(card).toContain('Aucun connecteur');
    expect(card).toContain('Demander un connecteur');
    expect(card).toContain('Utiliser le contrôle de l’ordinateur');
    expect(card).not.toContain('Request a connector');
    const needsAdmin = fr(createElement('ul', null, createElement(ConnectorCard, { entry: entry({ status: 'needs_admin', statusReason: 'admin_only' }), fallback })));
    expect(needsAdmin).toContain('Administrateur requis');
    expect(needsAdmin).toContain('seul un administrateur peut l’ajouter');
    const setting = fr(createElement(FallbackSetting, { fallback }));
    expect(setting).toContain('Applications sans connecteur');
    expect(setting).toContain('Demander d’abord');
    expect(setting).toContain('n’autorise pas encore le contrôle');
    expect(setting).not.toContain('Apps without a connector');
  });
});
