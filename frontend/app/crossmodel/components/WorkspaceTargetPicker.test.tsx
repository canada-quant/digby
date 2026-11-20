// @vitest-environment jsdom
/**
 * The run-target pickers (ENG-11) with the network-off badge (SEC-9),
 * rendered against a mocked API: the session group shows the EFFECTIVE target,
 * a "Network off" badge with its reason, the sandbox runtime, a warning when
 * the target cannot enforce network-off; picks call the API (null = inherit);
 * the folder picker badges a network-off folder; both hide on 403 / 404; both
 * are mounted where the settings live.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';

const api = vi.hoisted(() => ({ session: vi.fn(), setSession: vi.fn(), project: vi.fn(), setProject: vi.fn() }));
vi.mock('@/lib/api/workspaces', async (orig) => {
  const real = await orig<typeof import('@/lib/api/workspaces')>();
  return { ...real, workspacesApi: { ...real.workspacesApi, ...api } };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SessionWorkspaceTargetGroup, ProjectWorkspaceTargetPicker } from './WorkspaceTargetPicker';
import type { SessionWorkspaceView, WorkspaceTargetOption } from '@/lib/api/workspaces';

const OPTIONS: WorkspaceTargetOption[] = [
  { id: null, name: 'Docker (default)', type: 'docker', description: null, networkOff: 'enforced', networkMode: null, sandboxRuntime: null },
  { id: 't-b300', name: 'B300', type: 'kubernetes', description: null, networkOff: 'enforced', networkMode: null, sandboxRuntime: 'gvisor' },
  { id: 't-plain', name: 'Plain ssh', type: 'ssh', description: null, networkOff: 'unsupported', networkMode: null, sandboxRuntime: null },
];
const SESSION: SessionWorkspaceView = {
  sessionId: 's1', targetId: null, networkMode: null, project: { id: 'p1', targetId: null, networkMode: null },
  effective: { targetId: null, name: 'Docker (default)', type: 'docker', source: 'builtin', network: 'off', networkSource: 'admin_untrusted', networkLocked: false, networkOffUnenforceable: false, runtime: 'runsc', runtimeLabel: 'gVisor (runsc)', problem: null, signature: 'net=off;rt=runsc' },
  options: OPTIONS, admin: { untrustedNetworkOff: true },
};

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function mount(el: ReturnType<typeof createElement>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
async function choose(sel: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}
const testId = (id: string) => host.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
});
afterEach(async () => { await act(async () => { root?.unmount(); }); host?.remove(); });

describe('SessionWorkspaceTargetGroup', () => {
  it('shows the effective target, a Network off badge with its reason, and the runtime', async () => {
    api.session.mockResolvedValue(SESSION);
    await mount(createElement(SessionWorkspaceTargetGroup, { sessionId: 's1' }));
    const eff = testId('session-workspace-effective')!;
    expect(eff.textContent).toContain('Docker (default)');
    expect(eff.querySelector('[data-testid="network-off-badge"]')?.textContent).toContain('Network off');
    expect(eff.textContent).toContain('gVisor (runsc)');
    expect(host.textContent).toContain('Network off: admin default for imported repositories');
    const target = host.querySelector('#session-target-s1') as HTMLSelectElement;
    expect(Array.from(target.options).map((o) => o.textContent)).toEqual([
      'Inherit (the default)', 'B300 (Kubernetes · gvisor)', 'Plain ssh (SSH · cannot enforce network-off)',
    ]);
  });

  it('picks call the API (empty = inherit) and a target that cannot enforce network-off is flagged', async () => {
    api.session.mockResolvedValue(SESSION);
    await mount(createElement(SessionWorkspaceTargetGroup, { sessionId: 's1' }));
    api.setSession.mockResolvedValue({ ...SESSION, targetId: 't-plain', effective: { ...SESSION.effective, targetId: 't-plain', name: 'Plain ssh', type: 'ssh', runtime: null, runtimeLabel: null, networkOffUnenforceable: true } });
    await choose(host.querySelector('#session-target-s1') as HTMLSelectElement, 't-plain');
    expect(api.setSession).toHaveBeenCalledWith('s1', { targetId: 't-plain' });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Plain ssh cannot enforce network-off, so runs here will refuse to start');
    api.setSession.mockResolvedValue({ ...SESSION, networkMode: 'on', effective: { ...SESSION.effective, network: 'on', networkSource: 'session' } });
    await choose(host.querySelector('#session-network-s1') as HTMLSelectElement, 'on');
    expect(api.setSession).toHaveBeenLastCalledWith('s1', { networkMode: 'on' });
    expect(testId('network-off-badge')).toBeNull();
    await choose(host.querySelector('#session-network-s1') as HTMLSelectElement, '');
    expect(api.setSession).toHaveBeenLastCalledWith('s1', { networkMode: null });
  });

  it('hides for a viewer or an older backend', async () => {
    api.session.mockRejectedValue({ response: { status: 404 } });
    await mount(createElement(SessionWorkspaceTargetGroup, { sessionId: 's1' }));
    expect(testId('session-workspace-target')).toBeNull();
  });
});

describe('ProjectWorkspaceTargetPicker', () => {
  it('badges a network-off folder and saves picks', async () => {
    api.project.mockResolvedValue({ projectId: 'p1', targetId: null, networkMode: null, imported: true, options: OPTIONS, admin: { untrustedNetworkOff: true, defaultTargetId: null } });
    await mount(createElement('dl', null, createElement(ProjectWorkspaceTargetPicker, { projectId: 'p1' })));
    expect(testId('project-workspace-target')?.querySelector('[data-testid="network-off-badge"]')).not.toBeNull();
    api.setProject.mockResolvedValue({ projectId: 'p1', targetId: 't-b300', networkMode: 'on', imported: true, options: OPTIONS, admin: { untrustedNetworkOff: true, defaultTargetId: null } });
    await choose(document.querySelector('[aria-label="Folder run target"]') as HTMLSelectElement, 't-b300');
    expect(api.setProject).toHaveBeenCalledWith('p1', { targetId: 't-b300' });
    expect(testId('network-off-badge')).toBeNull();
  });

  it('is mounted in the session settings pane and the Overview folder rows', () => {
    const settings = readFileSync(join(__dirname, 'SessionSettingsSection.tsx'), 'utf8');
    expect(settings).toContain('<SessionWorkspaceTargetGroup sessionId={workspaceSessionId} />');
    // SEC-10 (2026-11-20): OverviewPanel moved (a pure move) to CodeSessionOverviewPanel.tsx.
    const overview = readFileSync(join(__dirname, 'CodeSessionOverviewPanel.tsx'), 'utf8');
    expect(overview).toContain('<ProjectWorkspaceTargetPicker projectId={session.projectId} />');
    const page = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8');
    expect(page).toContain('workspaceSessionId={user && !isKid && codeChatId && !codeChatPlain ? codeChatId : null}');
  });
});
