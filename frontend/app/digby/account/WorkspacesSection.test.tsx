// @vitest-environment jsdom
/**
 * Admin → Settings → Workspaces (ENG-11 + SEC-9) — the panel RENDERED into a
 * real DOM against a mocked API. Pins: the list with kind / network-off /
 * runtime badges; credentials are write-only (a "Set" flag, never a value; an
 * empty field keeps it, "Clear" sends null); the ssh host-key step (scan →
 * fingerprint → confirm only after "I compared"); test connection; delete
 * asks first; the defaults (network off for imported repos, runtime from the
 * daemon); the panel hides for a non-admin; it is mounted in Admin → Settings.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({
  adminList: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), test: vi.fn(),
  scanHostKey: vi.fn(), confirmHostKey: vi.fn(), saveSettings: vi.fn(),
}));
vi.mock('@/lib/api/workspaces', async (orig) => {
  const real = await orig<typeof import('@/lib/api/workspaces')>();
  return { ...real, workspacesApi: { ...real.workspacesApi, ...api } };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { WorkspacesSection, formToInput } from './WorkspacesSection';
import type { WorkspaceAdminView, WorkspaceTarget } from '@/lib/api/workspaces';

const FP = 'SHA256:4mz7Sb0Lr1yB0qmCv5Q0VkqzZqnR3x8m7JbHn0dB9Xc';
function target(name: string, over: Partial<WorkspaceTarget> = {}): WorkspaceTarget {
  return {
    id: `id-${name}`, name, type: 'ssh', description: null, enabled: true,
    config: { host: 'spark.lan', port: 22, user: 'digby', remoteRoot: '/srv/digby', useDocker: true },
    secrets: { privateKey: true }, networkMode: null, sandboxRuntime: null, sandboxRuntimeLabel: null,
    networkOff: 'enforced', interactive: true,
    hostKey: { fingerprint: null, confirmedAt: null, confirmedBy: null, pending: [] },
    lastTest: { at: null, ok: null, message: null }, usage: { sessions: 2, projects: 1 },
    createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', ...over,
  };
}
const VIEW: WorkspaceAdminView = {
  targets: [
    target('Spark'),
    target('Cluster', { type: 'kubernetes', config: { auth: 'token', namespace: 'digby' }, secrets: { token: true, caCert: false, clientCert: false, clientKey: false, kubeconfig: false }, sandboxRuntime: 'gvisor', sandboxRuntimeLabel: 'gVisor (Kubernetes RuntimeClass)', hostKey: null }),
    target('Plain ssh', { networkOff: 'unsupported', config: { host: 'b300', user: 'digby', remoteRoot: '/srv' }, networkMode: 'off' }),
  ],
  settings: { defaultTargetId: null, untrustedNetworkOff: false, dockerRuntime: null },
  docker: { containerMode: true, runtimes: ['io.containerd.runc.v2', 'runc', 'runsc'] },
};

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(WorkspacesSection)); });
  await flush();
}
const rows = () => Array.from(host.querySelectorAll('[data-workspace-row]')).map((r) => r.getAttribute('data-workspace-row'));
const row = (name: string) => host.querySelector(`[data-workspace-row="${name}"]`) as HTMLElement;
const byLabel = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const buttonText = (text: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  await flush();
}
const testId = (id: string) => host.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.adminList.mockResolvedValue(VIEW);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('WorkspacesSection', () => {
  it('lists the targets with their kind, network-off support, runtime and usage', async () => {
    await mount();
    expect(rows()).toEqual(['Spark', 'Cluster', 'Plain ssh']);
    expect(row('Spark').textContent).toContain('SSH');
    expect(row('Spark').textContent).toContain('Network-off enforced');
    expect(row('Spark').textContent).toContain('Used by 2 sessions and 1 folder');
    expect(row('Cluster').textContent).toContain('Kubernetes');
    expect(row('Cluster').textContent).toContain('gVisor (Kubernetes RuntimeClass)');
    expect(row('Plain ssh').textContent).toContain('Cannot enforce network-off');
    expect(row('Plain ssh').textContent).toContain('Network always off');
    expect(testId('workspaces-runtimes')?.textContent).toContain('io.containerd.runc.v2, runc, runsc');
    expect(testId('workspaces-runtimes')?.textContent).toContain('never falls back to runc');
  });

  it('credentials are write-only: the form shows "Set", an empty field keeps it, Clear sends null', async () => {
    await mount();
    await click(byLabel('Edit Spark'));
    const form = testId('workspace-target-form')!;
    expect(testId('workspace-target-secrets')?.textContent).toContain('Set');
    const key = form.querySelector('textarea[id$="secret-privateKey"]') as HTMLTextAreaElement;
    expect(key.value).toBe('');
    expect(key.placeholder).toBe('Set — leave empty to keep it');
    api.update.mockResolvedValue(VIEW.targets[0]);
    await click(buttonText('Save', form));
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0][1]).not.toHaveProperty('secrets');
    await click(byLabel('Edit Spark'));
    await click(buttonText('Clear', testId('workspace-target-form')!));
    await click(buttonText('Save', testId('workspace-target-form')!));
    expect(api.update.mock.calls[1][1].secrets).toEqual({ privateKey: null });
  });

  it('the host key is pinned only after the admin says they compared the fingerprint', async () => {
    await mount();
    api.scanHostKey.mockResolvedValue({ ...VIEW.targets[0], hostKey: { fingerprint: null, confirmedAt: null, confirmedBy: null, pending: [{ type: 'ssh-ed25519', fingerprint: FP }] } });
    expect(testId('workspace-hostkey-id-Spark')?.textContent).toContain('Not confirmed');
    await click(buttonText('Scan host key', row('Spark')));
    expect(row('Spark').textContent).toContain(FP);
    const confirm = buttonText('Confirm this fingerprint', row('Spark'))!;
    expect(confirm.disabled).toBe(true);
    await click(row('Spark').querySelector('input[type="checkbox"]'));
    expect(buttonText('Confirm this fingerprint', row('Spark'))!.disabled).toBe(false);
    api.confirmHostKey.mockResolvedValue({ ...VIEW.targets[0], hostKey: { fingerprint: FP, confirmedAt: '2026-11-20T00:00:00Z', confirmedBy: 'a', pending: [] } });
    await click(buttonText('Confirm this fingerprint', row('Spark')));
    expect(api.confirmHostKey).toHaveBeenCalledWith('id-Spark', FP);
    expect(row('Spark').textContent).toContain(`Pinned: ${FP}`);
  });

  it('tests a connection and shows the result; delete asks first', async () => {
    await mount();
    api.test.mockResolvedValue({ ok: false, message: 'the host key of spark.lan is not confirmed', target: { ...VIEW.targets[0], lastTest: { at: '2026-11-20T00:00:00Z', ok: false, message: 'the host key of spark.lan is not confirmed' } } });
    await click(byLabel('Test Spark'));
    expect(mockToast.error).toHaveBeenCalledWith('Spark: the host key of spark.lan is not confirmed');
    expect(row('Spark').textContent).toContain('last test failed: the host key of spark.lan is not confirmed');
    await click(byLabel('Delete Spark'));
    const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('2 session(s) and 1 folder(s) use it');
    expect(api.remove).not.toHaveBeenCalled();
    api.remove.mockResolvedValue(undefined);
    await click(buttonText('Delete', dialog));
    expect(api.remove).toHaveBeenCalledWith('id-Spark');
    expect(rows()).toEqual(['Cluster', 'Plain ssh']);
  });

  it('defaults: network off for imported repositories and the docker runtime', async () => {
    await mount();
    api.saveSettings.mockResolvedValue({ ...VIEW.settings, untrustedNetworkOff: true });
    await click(byLabel('Network off for imported repositories'));
    expect(api.saveSettings).toHaveBeenCalledWith({ untrustedNetworkOff: true });
    const rt = host.querySelector('#ws-docker-runtime') as HTMLSelectElement;
    expect(Array.from(rt.options).map((o) => o.value)).toEqual(['', 'runsc']);
    api.saveSettings.mockResolvedValue({ ...VIEW.settings, dockerRuntime: 'runsc' });
    await type(rt, 'runsc');
    expect(api.saveSettings).toHaveBeenLastCalledWith({ dockerRuntime: 'runsc' });
  });

  it('builds a create request: typed numbers, booleans, empty fields dropped, secrets only when typed', () => {
    const input = formToInput({
      id: null, name: ' B300 ', type: 'ssh', description: '', enabled: true, networkMode: 'off', sandboxRuntime: 'runsc',
      config: { host: 'b300', port: '2222', user: 'digby', remoteRoot: '/srv', useDocker: true, image: '' }, secrets: { privateKey: 'KEY' }, clear: {}, setSecrets: {},
    }, true);
    expect(input).toEqual({
      name: 'B300', type: 'ssh', description: null, enabled: true, networkMode: 'off', sandboxRuntime: 'runsc',
      config: { host: 'b300', port: 2222, user: 'digby', remoteRoot: '/srv', useDocker: true },
      secrets: { privateKey: 'KEY' },
    });
  });

  it('hides itself for a non-admin or a backend without the route', async () => {
    api.adminList.mockRejectedValue({ response: { status: 403 } });
    await mount();
    expect(testId('workspaces-section')).toBeNull();
  });

  it('is mounted in Admin → Settings', () => {
    const adminTab = readFileSync(join(__dirname, 'AdminTab.tsx'), 'utf8');
    expect(adminTab).toContain("import { WorkspacesSection } from './WorkspacesSection';");
    expect(adminTab).toContain('<WorkspacesSection />');
  });
});
