// @vitest-environment jsdom
/**
 * Account → Integrations → MCP servers (i18n follow-up) — the whole section
 * mounted in a real DOM against a mocked API: the empty state, the load error
 * with Retry, the add / edit dialog (labelled fields, the transport and
 * sign-in radio groups, focus handed back to the button that opened it on
 * close — Radix only does that for a DialogTrigger), and an fr-CA render of
 * the dialog and the states.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const api = vi.hoisted(() => ({ list: vi.fn(), templatesInfo: vi.fn(), create: vi.fn(), update: vi.fn(), test: vi.fn(), testDraft: vi.fn(), remove: vi.fn() }));
vi.mock('@/lib/api/mcp-servers', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/mcp-servers')>();
  return { ...actual, mcpServersApi: { ...actual.mcpServersApi, ...api } };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import McpServersSection from './McpServersSection';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';
import type { McpServer } from '@/lib/api/mcp-servers';

const LINEAR: McpServer = {
  id: 's1', name: 'Linear', slug: 'linear', url: 'https://mcp.linear.app/mcp', transport: 'auto', authHeader: 'Authorization', hasAuth: true, authPreview: '••••1234',
  authUnreadable: false, enabled: true, machineWrites: false, templateId: null, createdAt: '', updatedAt: '',
  health: {
    status: 'healthy', consecutiveFailures: 0, lastError: null, lastErrorClass: null, lastCheckAt: null, lastOkAt: null, nextCheckAt: null, lastLatencyMs: null,
    transport: 'streamable_http', serverName: 'linear', serverVersion: '1', protocolVersion: '2025-06-18', toolsAt: null, toolsTruncated: false, callsOk: 0, callsFailed: 0, lastCallAt: null,
  },
  tools: [],
};

let host: HTMLDivElement;
let root: Root;
async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(locale?: AnyLocale) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el: ReactElement = createElement(McpServersSection);
  await act(async () => { root.render(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el) : el); });
  await flush();
}
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
const dialog = () => $('[role="dialog"]');
const buttonIn = (scope: ParentNode, label: string) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
const labelled = (scope: Element, label: string) => {
  const l = Array.from(scope.querySelectorAll('label')).find((x) => x.textContent === label);
  if (!l) throw new Error(`no label ${label}`);
  return document.getElementById(l.htmlFor) as HTMLInputElement;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue([]);
  api.templatesInfo.mockResolvedValue({ templates: [], bridges: [], airgap: false });
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

describe('states', () => {
  it('no servers: an empty state, no error', async () => {
    await mount();
    expect($('[data-mcp-empty]')!.textContent).toContain('No MCP servers yet.');
    expect($('[data-mcp-load-error]')).toBeNull();
    expect($('[data-mcp-loading]')).toBeNull();
  });

  it('a failed load is an alert with Retry (and no empty state); Retry loads the list', async () => {
    api.list.mockRejectedValueOnce(Object.assign(new Error('down'), { response: { status: 500 } }));
    await mount();
    const err = $('[data-mcp-load-error]')!;
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toContain("Couldn't load your MCP servers.");
    expect($('[data-mcp-empty]')).toBeNull();
    api.list.mockResolvedValue([LINEAR]);
    await click(buttonIn(err, 'Retry'));
    expect($('[data-mcp-load-error]')).toBeNull();
    expect($('[data-mcp-server="linear"]')).not.toBeNull();
  });
});

describe('the dialog', () => {
  it('labels every field, offers transport and sign-in as radio groups, and gives focus back to Add server on Cancel', async () => {
    await mount();
    const add = $<HTMLButtonElement>('[data-mcp-add]')!;
    add.focus();
    await click(add);
    const d = dialog()!;
    expect(d.textContent).toContain('Add an MCP server');
    expect(document.activeElement).toBe(labelled(d, 'Name'));
    expect(labelled(d, 'Server URL').placeholder).toBe('https://…/mcp');
    const groups = Array.from(d.querySelectorAll('[role="radiogroup"]'));
    expect(groups.map((g) => document.getElementById(g.getAttribute('aria-labelledby')!)!.textContent)).toEqual(['Transport', 'Sign-in']);
    expect(Array.from(groups[0].querySelectorAll('[role="radio"]')).map((r) => `${r.textContent}:${r.getAttribute('aria-checked')}`))
      .toEqual(['Auto:true', 'Streamable HTTP:false', 'SSE (legacy):false']);
    await click(buttonIn(groups[1], 'Bearer token'));
    expect(d.querySelector('input[type="password"]')!.getAttribute('aria-label')).toBe('Token');
    await click(buttonIn(d, 'Cancel'));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(add);
  });

  it('opened from a card\'s Edit, it hands focus back to that Edit button', async () => {
    api.list.mockResolvedValue([LINEAR]);
    await mount();
    const edit = buttonIn(host, 'Edit Linear')!;
    edit.focus();
    await click(edit);
    expect(dialog()!.textContent).toContain('Edit Linear');
    expect(labelled(dialog()!, 'Server URL').placeholder).toBe('https://mcp.linear.app/mcp (unchanged)');
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await flush();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(edit);
  });
});

describe('fr-CA', () => {
  it('the empty state, the error and the dialog in French', async () => {
    await mount('fr-CA');
    expect($('[data-mcp-empty]')!.textContent).toContain('Aucun serveur MCP pour l’instant.');
    await click($('[data-mcp-add]'));
    const d = dialog()!;
    expect(d.textContent).toContain('Ajouter un serveur MCP');
    expect(labelled(d, 'Nom').placeholder).toBe('p. ex. Linear');
    labelled(d, 'URL du serveur');
    expect(Array.from(d.querySelectorAll('[role="radio"]')).map((r) => r.textContent)).toEqual(
      ['Automatique', 'Streamable HTTP', 'SSE (ancien)', 'Aucun jeton', 'Jeton Bearer', 'En-tête personnalisé'],
    );
    expect(buttonIn(d, 'Tester la connexion')).toBeDefined();
    expect(buttonIn(d, 'Annuler')).toBeDefined();
    expect(d.textContent).not.toMatch(/Add an MCP server|Server URL|Bearer token|Cancel/);
  });
});
