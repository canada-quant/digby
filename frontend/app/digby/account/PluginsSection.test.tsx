// @vitest-environment jsdom
/**
 * Admin → Settings → Plugins (ENG-9) — the panel RENDERED into a real DOM
 * against a mocked API. Pins: loading, error (with retry), plugins off on the
 * server, no plugins, and the list (name, version, status, hooks, tools,
 * errors); enabling confirms first and calls the API, disabling is immediate;
 * an invalid plugin has no switch, a changed / missing one can be disabled; a
 * server refusal is toasted; switches are named for screen readers; the panel
 * hides for a non-admin / older backend; it is mounted in Admin → Settings.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ get: vi.fn(), setEnabled: vi.fn() }));
vi.mock('@/lib/api/plugins', async (orig) => {
  const real = await orig<typeof import('@/lib/api/plugins')>();
  return { ...real, pluginsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { PluginsSection } from './PluginsSection';
import type { PluginEntry, PluginsView } from '@/lib/api/plugins';

function plugin(name: string, over: Partial<PluginEntry> = {}): PluginEntry {
  return {
    name, version: '1.0.0', description: `The ${name} plugin.`, status: 'disabled', errors: [], digest: 'abc', enabledAt: null, enabledBy: null,
    hooks: [{ point: 'afterToolCall', module: 'hooks.js', export: 'afterToolCall', required: false, timeoutMs: 500, order: 100 }],
    tools: [], ...over,
  };
}
function viewOf(plugins: PluginEntry[], over: Partial<PluginsView> = {}): PluginsView {
  return { configured: true, dir: '/app/plugins', rootError: null, plugins, problems: [], updatedAt: null, updatedBy: null, ...over };
}
const BASE = viewOf([
  plugin('audit-log'),
  plugin('policy', {
    status: 'enabled',
    hooks: [{ point: 'beforeToolCall', module: 'policy.js', export: 'check', required: true, timeoutMs: 2000, order: 10 }],
    tools: [{ name: 'tip', exposedName: 'plugin_policy_tip', kind: 'prompt', readOnly: true, description: 'House rules.', endpoint: null }],
  }),
  plugin('broken', { status: 'invalid', version: null, hooks: [], errors: ['version: version must be semver (e.g. 1.0.0)'] }),
  plugin('edited', { status: 'changed' }),
]);

let host: HTMLDivElement;
let root: Root;
async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(PluginsSection)); });
  await flush();
}
const rows = () => Array.from(host.querySelectorAll('[data-plugin-row]')).map((r) => r.getAttribute('data-plugin-row'));
const byLabel = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const buttonText = (text: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement;
const testId = (id: string) => host.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.get.mockResolvedValue(BASE);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('PluginsSection', () => {
  it('shows a loading state, then lists the plugins with version, status, hooks, tools and errors', async () => {
    let resolve: (v: PluginsView) => void = () => {};
    api.get.mockReturnValueOnce(new Promise<PluginsView>((r) => { resolve = r; }));
    await mount();
    expect(host.querySelector('[role="status"][aria-label="Loading plugins"]')).not.toBeNull();
    expect(testId('plugins-section')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => { resolve(BASE); });
    await flush();
    expect(rows()).toEqual(['audit-log', 'policy', 'broken', 'edited']);
    expect(testId('plugin-status-audit-log')?.textContent).toBe('Disabled');
    expect(testId('plugin-status-policy')?.textContent).toBe('Enabled');
    expect(testId('plugin-status-broken')?.textContent).toBe('Invalid');
    expect(testId('plugin-status-edited')?.textContent).toBe('Changed since enabled');
    expect(host.textContent).toContain('v1.0.0');
    expect(testId('plugin-hooks-audit-log')?.textContent).toBe('after tool calls — hooks.js#afterToolCall · 500 ms timeout');
    expect(testId('plugin-hooks-policy')?.textContent).toContain('required (fails closed)');
    expect(testId('plugin-tools-policy')?.textContent).toBe('plugin_policy_tip · prompt · read-only — House rules.');
    expect(testId('plugin-errors-broken')?.textContent).toContain('version must be semver');
  });

  it('switches are named; an invalid plugin has none; a changed one can be disabled', async () => {
    await mount();
    expect(byLabel('Enable plugin audit-log')?.getAttribute('role')).toBe('switch');
    expect(byLabel('Enable plugin audit-log')?.getAttribute('aria-checked')).toBe('false');
    expect(byLabel('Enable plugin policy')?.getAttribute('aria-checked')).toBe('true');
    expect(byLabel('Enable plugin broken')).toBeNull();
    expect(byLabel('Disable edited')).not.toBeNull();
    expect(byLabel('Disable audit-log')).toBeNull();
  });

  it('enabling confirms first, then calls the API and shows the fresh view', async () => {
    api.setEnabled.mockResolvedValue(viewOf([plugin('audit-log', { status: 'enabled' })]));
    await mount();
    await click(byLabel('Enable plugin audit-log'));
    expect(api.setEnabled).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain('Enable the plugin "audit-log"?');
    expect(dialog().textContent).toContain('run inside the Digby backend');
    await click(buttonText('Enable', dialog()));
    expect(api.setEnabled).toHaveBeenCalledWith('audit-log', true);
    expect(testId('plugin-status-audit-log')?.textContent).toBe('Enabled');
    expect(mockToast.success).toHaveBeenCalled();
  });

  it('cancelling the confirm changes nothing', async () => {
    await mount();
    await click(byLabel('Enable plugin audit-log'));
    await click(buttonText('Cancel', dialog()));
    expect(api.setEnabled).not.toHaveBeenCalled();
  });

  it('disabling is immediate; a changed plugin\'s Disable drops it', async () => {
    api.setEnabled.mockResolvedValue(viewOf([plugin('policy', { status: 'disabled' })]));
    await mount();
    await click(byLabel('Enable plugin policy'));
    expect(api.setEnabled).toHaveBeenCalledWith('policy', false);
    expect(dialog()).toBeNull();
    api.get.mockResolvedValue(BASE);
    await click(byLabel('Refresh plugins'));
    await click(byLabel('Disable edited'));
    expect(api.setEnabled).toHaveBeenLastCalledWith('edited', false);
  });

  it('a server refusal is toasted', async () => {
    api.setEnabled.mockRejectedValue({ response: { status: 400, data: { error: 'Plugin "audit-log" cannot be enabled: hook afterToolCall: hooks.js does not export a function named "afterToolCall"' } } });
    await mount();
    await click(byLabel('Enable plugin audit-log'));
    await click(buttonText('Enable', dialog()));
    expect(mockToast.error).toHaveBeenCalledWith(expect.stringContaining('does not export a function'));
  });

  it('empty, off-on-the-server and problem states', async () => {
    api.get.mockResolvedValue(viewOf([], { problems: ['policy: its files changed since an admin enabled it'] }));
    await mount();
    expect(testId('plugins-empty')?.textContent).toContain('No plugins installed');
    expect(testId('plugins-empty')?.textContent).toContain('/app/plugins');
    expect(testId('plugins-problems')?.textContent).toContain('Not running — policy: its files changed');
    await act(async () => { root.unmount(); });
    host.remove();
    api.get.mockResolvedValue(viewOf([], { configured: false, dir: null }));
    await mount();
    expect(testId('plugins-off')?.textContent).toContain('Plugins are off on this server');
    expect(testId('plugins-off')?.textContent).toContain('DIGBY_PLUGINS_DIR=/app/plugins');
  });

  it('a load error shows a retry that reloads', async () => {
    api.get.mockRejectedValueOnce({ response: { status: 500, data: { error: 'Internal' } } });
    await mount();
    expect(testId('plugins-error')?.getAttribute('role')).toBe('alert');
    expect(testId('plugins-error')?.textContent).toContain('Internal');
    await click(buttonText('Retry', host));
    expect(rows()).toEqual(['audit-log', 'policy', 'broken', 'edited']);
  });

  it('hides itself for a non-admin or a backend without the route', async () => {
    api.get.mockRejectedValue({ response: { status: 403 } });
    await mount();
    expect(testId('plugins-section')).toBeNull();
  });

  it('is mounted in Admin → Settings', () => {
    const adminTab = readFileSync(join(__dirname, 'AdminTab.tsx'), 'utf8');
    expect(adminTab).toContain("import { PluginsSection } from './PluginsSection';");
    expect(adminTab).toContain('<PluginsSection />');
  });
});
