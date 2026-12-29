// @vitest-environment jsdom
/**
 * ENG-12 — Account → Developer: "Use Digby Code from your terminal", RENDERED
 * into a real DOM against a mocked API. Pins: the install / login / local
 * commands (login names THIS instance); "Create a CLI token" prefills the
 * agent-token form with exactly the code:run scope; recent local sessions show
 * the "client" badge and their checkout; the panel stays quiet when the list is
 * empty or fails; the code:run blurb mentions the CLI.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({
  listSessions: vi.fn(),
  tokensList: vi.fn(),
  tokensMint: vi.fn(),
  tokensRevoke: vi.fn(),
}));
vi.mock('@/lib/api/platform', async (orig) => {
  const real = await orig<typeof import('@/lib/api/platform')>();
  return {
    ...real,
    codeCliApi: { listSessions: api.listSessions },
    agentTokensApi: { list: api.tokensList, mint: api.tokensMint, revoke: api.tokensRevoke },
  };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { DigbyCliCard } from './DigbyCliCard';
import { AgentTokensTab } from './AgentTokensTab';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe('DigbyCliCard', () => {
  it('shows the install, login (this instance) and local commands', async () => {
    api.listSessions.mockResolvedValue([]);
    await act(async () => { root.render(createElement(DigbyCliCard, { onCreateToken: vi.fn() })); });
    await flush();
    const text = host.textContent ?? '';
    expect(text).toContain('Use Digby Code from your terminal');
    expect(text).toContain('npm install -g @digby/cli');
    expect(text).toContain(`digby login --url ${window.location.origin}`);
    expect(text).toContain('digby code --local');
    expect(host.querySelector('a[href="/help/digby-code-cli"]')).not.toBeNull();
    expect(api.listSessions).toHaveBeenCalledWith({ local: true, limit: 5 });
    expect(text).not.toContain('Recent terminal sessions');
  });

  it('lists recent local sessions with the client badge and their checkout', async () => {
    api.listSessions.mockResolvedValue([
      { id: 's1', title: 'Fix the parser', status: 'ready', permissionMode: 'ask', folder: null, updatedAt: new Date().toISOString(), clientWorkspace: { root: '~/src/app', name: 'app', platform: 'darwin' } },
    ]);
    await act(async () => { root.render(createElement(DigbyCliCard, { onCreateToken: vi.fn() })); });
    await flush();
    expect(host.textContent).toContain('Recent terminal sessions');
    expect(host.textContent).toContain('Fix the parser');
    expect(host.textContent).toContain('~/src/app');
    const badge = [...host.querySelectorAll('[data-slot="badge"]')].find((b) => b.textContent === 'client');
    expect(badge).toBeDefined();
  });

  it('stays quiet when the list fails', async () => {
    api.listSessions.mockRejectedValue(new Error('boom'));
    await act(async () => { root.render(createElement(DigbyCliCard, { onCreateToken: vi.fn() })); });
    await flush();
    expect(host.textContent).not.toContain('Recent terminal sessions');
    expect(host.textContent).toContain('npm install -g @digby/cli');
  });
});

describe('Account → Developer wiring', () => {
  it('"Create a CLI token" prefills the form with code:run only', async () => {
    api.listSessions.mockResolvedValue([]);
    api.tokensList.mockResolvedValue([]);
    await act(async () => { root.render(createElement(AgentTokensTab)); });
    await flush();
    expect(host.querySelector('[data-testid="digby-cli-card"]')).not.toBeNull();
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Create a CLI token'))!;
    await act(async () => { btn.click(); });
    const name = host.querySelector('input[placeholder^="Token name"]') as HTMLInputElement;
    expect(name.value).toBe('Digby CLI');
    const checked = [...host.querySelectorAll('input[type="checkbox"]')]
      .filter((c) => (c as HTMLInputElement).checked)
      .map((c) => c.closest('label')?.querySelector('.font-mono')?.textContent);
    expect(checked).toEqual(['code:run']);
    expect(host.textContent).toContain('including the Digby CLI on your own checkout');
  });

  it('renders RemoteMcpCard with this instance /mcp endpoint and prefills chats:read + chats:write', async () => {
    api.listSessions.mockResolvedValue([]);
    api.tokensList.mockResolvedValue([]);
    await act(async () => { root.render(createElement(AgentTokensTab)); });
    await flush();
    const card = host.querySelector('[data-testid="remote-mcp-card"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain(`${window.location.origin}/mcp`);
    const btn = [...card!.querySelectorAll('button')].find((b) => b.textContent?.includes('Create MCP bot token'))!;
    await act(async () => { btn.click(); });
    const name = host.querySelector('input[placeholder^="Token name"]') as HTMLInputElement;
    expect(name.value).toBe('Remote MCP Bot');
    const checked = [...host.querySelectorAll('input[type="checkbox"]')]
      .filter((c) => (c as HTMLInputElement).checked)
      .map((c) => c.closest('label')?.querySelector('.font-mono')?.textContent);
    expect(checked).toEqual(['chats:read', 'chats:write']);
  });
});
