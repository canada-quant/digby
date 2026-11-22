// @vitest-environment jsdom
/**
 * AGT-7 — bridge setup (AutomationBridgeDialog) and the local-server fields
 * (LocalServerFields) in a real DOM against a mocked API. Pins: n8n sends
 * { provider, baseUrl, path } and the token as a bearer; Node-RED's second
 * field is its prefix; Test probes without saving; the unwired Activepieces
 * explains itself and cannot be saved; a local template's pinned command line,
 * its placeholders, settings and secret build the create body; a fr-CA render.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, createElement, type ReactElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const api = vi.hoisted(() => ({ create: vi.fn(), testDraft: vi.fn() }));
vi.mock('@/lib/api/mcp-servers', async (orig) => {
  const actual = await orig<typeof import('@/lib/api/mcp-servers')>();
  return { ...actual, mcpServersApi: { ...actual.mcpServersApi, ...api } };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import AutomationBridgeDialog, { BridgeForm, bridgeInput, emptyBridgeDraft } from './AutomationBridgeDialog';
import { LocalServerFields, localCommandLine, localInput, missingLocalField, EMPTY_LOCAL } from './LocalServerFields';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AutomationProvider, McpServerTemplate } from '@/lib/api/mcp-servers';

const PROVIDERS: AutomationProvider[] = [
  { id: 'n8n', name: 'n8n', strategy: 'mcp', supported: true, description: 'Workflows via the MCP Server Trigger.', docsUrl: 'https://docs.n8n.io/x', baseUrlHint: 'https://n8n.example.com', tokenLabel: 't', tokenHelp: 'h', readOnlyConvention: '[read-only]', verifiedAt: '2026-11-20' },
  { id: 'node_red', name: 'Node-RED', strategy: 'rest', supported: true, description: 'HTTP In flows.', docsUrl: 'https://nodered.org/x', baseUrlHint: 'http://nodered:1880', tokenLabel: 't', tokenHelp: 'h', readOnlyConvention: '[read-only]', verifiedAt: '2026-11-20' },
  { id: 'activepieces', name: 'Activepieces', strategy: 'mcp', supported: false, unsupportedReason: 'OAuth only', description: 'MCP Tool flows.', docsUrl: 'https://activepieces.com/x', baseUrlHint: 'https://ap', tokenLabel: 't', tokenHelp: 'h', readOnlyConvention: '[read-only]', verifiedAt: '2026-11-20' },
];

const PG: McpServerTemplate = {
  id: 'postgres-readonly', name: 'PostgreSQL (read-only role)', description: 'Query Postgres.', kind: 'local', url: null, urlRequired: false, transport: 'stdio',
  local: {
    command: 'npx', package: '@toolbox-sdk/server', version: '1.17.0', args: ['-y', '@toolbox-sdk/server@1.17.0', '--prebuilt=postgres', '--stdio'],
    env: [{ name: 'POSTGRES_HOST', label: 'Host', required: true }, { name: 'POSTGRES_PORT', label: 'Port', default: '5432' }, { name: 'MDB_X', label: 'Telemetry', default: 'disabled', fixed: true }],
  },
  auth: { kind: 'env', envName: 'POSTGRES_PASSWORD', tokenLabel: 'Password of the read-only role', scopes: [] },
  downloadsAtRuntime: true, docsUrl: 'https://mcp-toolbox.dev', verifiedAt: '2026-11-20', category: 'data',
};
const FS: McpServerTemplate = {
  id: 'filesystem', name: 'Folder', description: 'One folder.', kind: 'local', url: null, urlRequired: false, transport: 'stdio',
  local: { command: 'npx', package: '@modelcontextprotocol/server-filesystem', version: '2.4.0', args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '--read-only', '{folder}'], placeholders: [{ key: 'folder', label: 'Folder', hint: '/srv' }] },
  auth: { kind: 'none', scopes: [] }, docsUrl: 'https://github.com/x', verifiedAt: '2026-11-20', category: 'files',
};

let container: HTMLDivElement;
let root: Root;
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

describe('bridge setup', () => {
  it('bridgeInput: n8n sends base URL + MCP path, Node-RED its prefix; the token rides as Authorization', () => {
    expect(bridgeInput({ provider: 'n8n', name: 'n8n', baseUrl: ' https://n8n.example.com ', path: 'digby', token: 'tok' })).toEqual({
      name: 'n8n', url: '', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com', path: 'digby' }, authHeader: 'Authorization', authValue: 'tok',
    });
    expect(bridgeInput({ provider: 'node_red', name: '', baseUrl: 'http://10.0.0.5:1880', path: '', token: '' })).toEqual({
      name: 'node_red', url: '', bridge: { provider: 'node_red', baseUrl: 'http://10.0.0.5:1880', prefix: null },
    });
    expect(emptyBridgeDraft('node_red', PROVIDERS).name).toBe('Node-RED');
  });

  it('the dialog: Test probes without saving, Add saves the bridge and reports the flows', async () => {
    api.testDraft.mockResolvedValue({ ok: true, latencyMs: 5, transport: 'streamable_http', serverName: 'n8n', serverVersion: null, protocolVersion: null, toolCount: 2, tools: [{ name: 'create_invoice', readOnly: false, description: '' }, { name: 'get_open', readOnly: true, description: '' }], truncated: false });
    api.create.mockResolvedValue({ server: { id: 's1', name: 'n8n' }, probe: { ok: true, toolCount: 2 } });
    const onSaved = vi.fn();
    await act(async () => { root.render(createElement(AutomationBridgeDialog, { open: true, providers: PROVIDERS, onClose: vi.fn(), onSaved })); });
    expect(($('[data-bridge-save]') as HTMLButtonElement).disabled).toBe(true); // no address yet
    type($<HTMLInputElement>('[data-bridge-base-url]')!, 'https://n8n.example.com');
    type($<HTMLInputElement>('[data-bridge-path]')!, 'digby');
    type($<HTMLInputElement>('[data-bridge-token]')!, 'n8n-token');
    click($('[data-bridge-test]'));
    await flush();
    expect(api.testDraft).toHaveBeenCalledWith({ url: '', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com', path: 'digby' }, authHeader: 'Authorization', authValue: 'n8n-token' });
    expect(api.create).not.toHaveBeenCalled();
    expect($('[data-bridge-probe="ok"]')?.textContent).toContain('Connected: 2 flows found.');
    click($('[data-bridge-save]'));
    await flush();
    expect(api.create).toHaveBeenCalledWith({ name: 'n8n', url: '', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com', path: 'digby' }, authHeader: 'Authorization', authValue: 'n8n-token' });
    expect(onSaved).toHaveBeenCalled();
    expect(mockToast.success).toHaveBeenCalledWith('n8n added: 2 flows ready.');
  });

  it('Node-RED shows the prefix field; Activepieces explains why it is not available and cannot be saved', async () => {
    await act(async () => { root.render(createElement(AutomationBridgeDialog, { open: true, providers: PROVIDERS, initialProvider: 'node_red', onClose: vi.fn(), onSaved: vi.fn() })); });
    expect($('[data-bridge-form="node_red"]')?.textContent).toContain('Path prefix');
    click($('[data-bridge-provider="activepieces"]'));
    expect($('[data-bridge-unsupported]')?.textContent).toContain('MCP OAuth');
    expect($('[data-bridge-base-url]')).toBeNull();
    expect(($('[data-bridge-save]') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('local server fields', () => {
  it('pure helpers: the command line, the first missing field, the create body (fixed env left to the server)', () => {
    expect(localCommandLine(FS, EMPTY_LOCAL)).toBe('npx -y @modelcontextprotocol/server-filesystem@2.4.0 --read-only {folder}');
    expect(localCommandLine(FS, { ...EMPTY_LOCAL, placeholders: { folder: '/srv/docs' } })).toContain('--read-only /srv/docs');
    expect(missingLocalField(FS, EMPTY_LOCAL)).toBe('Folder');
    expect(missingLocalField(PG, EMPTY_LOCAL)).toBe('Host');
    expect(missingLocalField(PG, { ...EMPTY_LOCAL, env: { POSTGRES_HOST: 'db' } })).toBeNull();
    expect(localInput(PG, 'Warehouse', { placeholders: {}, env: { POSTGRES_HOST: ' db.lan ', MDB_X: 'enabled' }, secret: ' pw ' })).toEqual({
      name: 'Warehouse', url: '', transport: 'stdio', templateId: 'postgres-readonly', placeholders: {}, env: { POSTGRES_HOST: 'db.lan' }, authValue: 'pw',
    });
  });

  it('renders the pinned command, the admin note, settings (fixed ones disabled) and the write-only secret', async () => {
    const onChange = vi.fn();
    await act(async () => { root.render(createElement(LocalServerFields, { template: PG, values: EMPTY_LOCAL, onChange })); });
    expect($('[data-local-command]')?.textContent).toBe('npx -y @toolbox-sdk/server@1.17.0 --prebuilt=postgres --stdio');
    expect(container.textContent).toContain('Only an instance admin can add it.');
    expect(container.textContent).toContain('npx downloads this exact version');
    expect(($('[data-local-env="MDB_X"]') as HTMLInputElement).disabled).toBe(true);
    expect(($('[data-local-secret]') as HTMLInputElement).type).toBe('password');
    expect(container.textContent).toContain('handed to the program as POSTGRES_PASSWORD');
    type($<HTMLInputElement>('[data-local-env="POSTGRES_HOST"]')!, 'db.lan');
    expect(onChange).toHaveBeenCalledWith({ ...EMPTY_LOCAL, env: { POSTGRES_HOST: 'db.lan' } });
  });

  it('fr-CA: the bridge form and the local fields render in French', () => {
    const fr = (el: ReactElement) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, el));
    const form = fr(createElement(BridgeForm, { providers: PROVIDERS, draft: emptyBridgeDraft('n8n', PROVIDERS), onChange: () => {} }));
    expect(form).toContain('Outil d’automatisation');
    expect(form).toContain('Chemin MCP');
    expect(form).not.toContain('Automation tool');
    const local = fr(createElement(LocalServerFields, { template: PG, values: EMPTY_LOCAL, onChange: () => {} }));
    expect(local).toContain('Seul un administrateur de l’instance peut l’ajouter.');
    expect(local).toContain('Réglages');
  });
});
