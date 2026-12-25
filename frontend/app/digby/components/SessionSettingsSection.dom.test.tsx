// @vitest-environment jsdom
/**
 * SessionSettingsSection DOM tests (self-host consolidation):
 *  - deduplicates GET /chats/:id?messageLimit=1 into ONE shared fetch across
 *    StandingInstructions and GhostModeRow;
 *  - honest error states with Retry;
 *  - Phase 4 server-computed EffectiveChatSettingsPolicy rendering for
 *    workspace-backed, Ghost, and publicly shared chats.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const crossModel = vi.hoisted(() => ({ getChat: vi.fn(), updateChat: vi.fn() }));
vi.mock('@/lib/api/digby', () => ({ digbyApi: crossModel, crossModelApi: crossModel }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import SessionSettingsSection from './SessionSettingsSection';
import type { CodingChrome } from './FloatingChrome';

const CODING_CHROME: CodingChrome = {
  branch: 'digby/s1',
  model: 'glm-5.3',
  status: 'ready',
  permissionMode: 'auto',
  publishing: null,
  projectId: 'p1',
  actions: { push: () => {}, openPr: () => {}, setPermissionMode: () => {} },
};

let host: HTMLDivElement;
let root: Root;
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
};
async function mount(props: Parameters<typeof SessionSettingsSection>[0]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(SessionSettingsSection, props)); });
  await flush();
}
async function click(el: Element | null) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('SessionSettingsSection — shared chat fetch & Phase 4 settingsPolicy', () => {
  it('deduplicates StandingInstructions and GhostModeRow into ONE getChat request', async () => {
    crossModel.getChat.mockResolvedValue({
      id: 'chat-1',
      systemPrompt: 'Always answer concisely.',
      ghostMode: true,
      isSupervisor: false,
      isProjectSupervisor: false,
    });
    await mount({
      isLoggedIn: true,
      instructionsChatId: 'chat-1',
      ghostChatId: 'chat-1',
    });
    expect(crossModel.getChat).toHaveBeenCalledTimes(1);
    expect(crossModel.getChat).toHaveBeenCalledWith('chat-1', { messageLimit: 1 });
    expect((host.querySelector('#standing-instructions-chat-1') as HTMLTextAreaElement).value).toBe('Always answer concisely.');
    expect(host.querySelector('[data-testid="ghost-mode-row-status"]')?.textContent).toContain('On — this chat runs on the admin’s private endpoint');
  });

  it('on getChat failure surfaces honest Retry errors and recovers on Retry click', async () => {
    crossModel.getChat
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce({
        id: 'chat-1',
        systemPrompt: 'Keep replies short.',
        ghostMode: false,
        isSupervisor: false,
      });
    await mount({
      isLoggedIn: true,
      instructionsChatId: 'chat-1',
      ghostChatId: 'chat-1',
    });
    expect(host.querySelector('[data-testid="standing-instructions-error"]')?.textContent).toContain("Couldn't load standing instructions.");
    expect((host.querySelector('#standing-instructions-chat-1') as HTMLTextAreaElement).disabled).toBe(true);
    expect((host.querySelector('[data-testid="ghost-mode-switch"]') as HTMLButtonElement).disabled).toBe(true);

    await click(host.querySelector('[data-testid="standing-instructions-retry"]'));
    expect(crossModel.getChat).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="standing-instructions-error"]')).toBeNull();
    expect((host.querySelector('#standing-instructions-chat-1') as HTMLTextAreaElement).value).toBe('Keep replies short.');
  });

  it('Phase 4 settingsPolicy: workspace-backed chat shows Privacy & sharing locked notice', async () => {
    crossModel.getChat.mockResolvedValue({
      id: 'chat-ws',
      systemPrompt: '',
      ghostMode: false,
      settingsPolicy: {
        standingInstructions: { supported: true, visible: true, editable: true, lockedReason: null },
        followUps: { supported: true, visible: true, editable: true, lockedReason: null },
        ghostMode: { supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' },
        publicShare: { supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' },
        reachAndTeam: { supported: true, visible: true, editable: false, lockedReason: 'workspace_attached' },
        autonomy: { supported: true, visible: true, editable: true, lockedReason: null },
        workspaceAttach: { supported: false, visible: false, editable: false, lockedReason: null },
        workspaceControls: { supported: true, visible: true, editable: true, lockedReason: null },
        isolation: { supported: true, visible: true, editable: true, lockedReason: null },
      },
    });
    await mount({
      isLoggedIn: true,
      coding: CODING_CHROME,
      instructionsChatId: 'chat-ws',
      includeSettingsPolicy: true,
    });
    expect(crossModel.getChat).toHaveBeenCalledWith('chat-ws', { messageLimit: 1, include: 'settingsPolicy' });
    expect(host.querySelector('[data-testid="settings-privacy-locked"]')?.textContent).toContain('Ghost mode, public share links, and channel or team publishing are unavailable on workspace-backed chats.');
  });

  it('Phase 4 settingsPolicy: Ghost chat disables Attach a workspace and publicly shared chat locks Ghost mode', async () => {
    crossModel.getChat.mockResolvedValueOnce({
      id: 'chat-ghost',
      systemPrompt: '',
      ghostMode: true,
      settingsPolicy: {
        standingInstructions: { supported: true, visible: true, editable: true, lockedReason: null },
        followUps: { supported: true, visible: true, editable: true, lockedReason: null },
        ghostMode: { supported: true, visible: true, editable: true, lockedReason: null },
        publicShare: { supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' },
        reachAndTeam: { supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' },
        autonomy: { supported: true, visible: true, editable: true, lockedReason: null },
        workspaceAttach: { supported: true, visible: true, editable: false, lockedReason: 'ghost_mode_enabled' },
        workspaceControls: { supported: false, visible: false, editable: false, lockedReason: null },
        isolation: { supported: false, visible: false, editable: false, lockedReason: null },
      },
    });
    await mount({
      isLoggedIn: true,
      onAttachWorkspace: vi.fn(),
      instructionsChatId: 'chat-ghost',
      ghostChatId: 'chat-ghost',
      ghostMode: true,
      includeSettingsPolicy: true,
    });
    const attachBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Attach a workspace')) as HTMLButtonElement;
    expect(attachBtn.disabled).toBe(true);
    expect(host.querySelector('[data-testid="workspace-attach-locked-reason"]')?.textContent).toContain('Turn off Ghost mode first');

    await act(async () => { root.unmount(); });
    host.remove();

    crossModel.getChat.mockResolvedValueOnce({
      id: 'chat-pub',
      systemPrompt: '',
      ghostMode: false,
      settingsPolicy: {
        standingInstructions: { supported: true, visible: true, editable: true, lockedReason: null },
        followUps: { supported: true, visible: true, editable: true, lockedReason: null },
        ghostMode: { supported: true, visible: true, editable: false, lockedReason: 'public_link_active' },
        publicShare: { supported: true, visible: true, editable: true, lockedReason: null },
        reachAndTeam: { supported: true, visible: true, editable: true, lockedReason: null },
        autonomy: { supported: true, visible: true, editable: true, lockedReason: null },
        workspaceAttach: { supported: true, visible: true, editable: false, lockedReason: 'public_link_active' },
        workspaceControls: { supported: false, visible: false, editable: false, lockedReason: null },
        isolation: { supported: false, visible: false, editable: false, lockedReason: null },
      },
    });
    await mount({
      isLoggedIn: true,
      instructionsChatId: 'chat-pub',
      ghostChatId: 'chat-pub',
      includeSettingsPolicy: true,
    });
    expect((host.querySelector('[data-testid="ghost-mode-switch"]') as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelector('[data-testid="ghost-mode-locked-reason"]')?.textContent).toContain('Revoke this chat’s public share link');
  });
});
