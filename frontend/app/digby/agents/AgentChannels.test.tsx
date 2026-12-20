// @vitest-environment jsdom
/**
 * SUP-3 — an agent's Channels tab rendered into a real DOM against a mocked
 * API. Pins: the list (place, mode, who can ask, the channel-safe badge), the
 * channel-safe warning, adding a channel (client-side id checks first; the
 * exact body sent), a provider that is not set up, removing (confirm first),
 * and the access switches (each widening shows its warning and is saved).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ channels: vi.fn(), addChannel: vi.fn(), updateChannel: vi.fn(), removeChannel: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { AgentChannels } from './AgentChannels';
import type { ChannelBinding, ChannelBindingsView, NamedAgent } from '@/lib/api/named-agents';

const agent = { id: 'ag1', name: 'Ana', readsUserMemory: false } as unknown as NamedAgent;

const binding = (over: Partial<ChannelBinding> = {}): ChannelBinding => ({
  id: 'b1', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng-help', mode: 'mentions', offerWork: false,
  allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: null, createdAt: '', updatedAt: '', ...over,
});
const view = (bindings: ChannelBinding[], over: Partial<ChannelBindingsView> = {}): ChannelBindingsView => ({
  bindings,
  providers: [{ id: 'slack', label: 'Slack', configured: true }, { id: 'teams', label: 'Microsoft Teams', configured: false }],
  limits: { bindingsPerAgent: 10, requestersMax: 50, channelNameMax: 80, followQuietMinutes: 30, followMaxTurns: 8, watchRepliesPerHour: 4 },
  owner: { slackPaired: true, teamsLinked: false },
  ...over,
});

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(AgentChannels, { agent })); });
  await flush();
}
const btn = (label: string | RegExp) => Array.from(document.querySelectorAll('button')).find((b) => {
  const name = b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '';
  return typeof label === 'string' ? name === label : label.test(name);
}) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('field not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const field = (label: RegExp) => {
  const l = Array.from(host.querySelectorAll('label')).find((x) => label.test(x.textContent ?? ''));
  return l ? (document.getElementById(l.getAttribute('for') ?? '') as HTMLInputElement | HTMLTextAreaElement | null) : null;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.channels.mockResolvedValue(view([binding(), binding({ id: 'b2', channelId: 'C0WATCH01', channelName: 'ops', mode: 'watch', offerWork: true, allowedRequesters: ['U024BE7LH', 'U024BE7LJ'] })]));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('the Channels tab', () => {
  it('lists the agent’s channels, with the channel-safe warning up top', async () => {
    await mount();
    expect(api.channels).toHaveBeenCalledWith('ag1');
    const warning = host.querySelector('[data-channel-safe-warning]')!;
    expect(warning.textContent).toMatch(/channel-safe/);
    expect(warning.textContent).toMatch(/Your connected accounts, your memory and coding tools stay off unless you switch them on/);
    const rows = Array.from(host.querySelectorAll('[data-channel-row]'));
    expect(rows.map((r) => r.querySelector('p')?.textContent)).toEqual(['Slack #eng-helpChannel-safe', 'Slack #opsChannel-safe']);
    expect(rows[0].textContent).toMatch(/Answers when mentioned/);
    expect(rows[0].textContent).toMatch(/Anyone in the channel can ask it; only you can accept its offers\./);
    expect(rows[1].textContent).toMatch(/Watches the channel and offers to take work/);
    expect(rows[1].textContent).toMatch(/2 people and you can ask it\./);
    expect(host.querySelector('[data-access-warning]')).toBeNull();
  });

  it('adds a channel: ids are checked first, then the exact body is sent', async () => {
    api.channels.mockResolvedValue(view([]));
    api.addChannel.mockResolvedValue(view([binding({ id: 'b9', channelId: 'C0NEW0001', channelName: 'support', mode: 'watch', offerWork: true })]));
    await mount();
    expect(host.querySelector('[data-agents-empty]')?.textContent).toMatch(/Not in any channel/);
    await click(btn('Add a channel'));
    // Teams is not set up: offered but disabled.
    const teamsOption = Array.from(host.querySelectorAll('option')).find((o) => o.value === 'teams')!;
    expect(teamsOption.disabled).toBe(true);
    expect(teamsOption.textContent).toMatch(/not set up/);
    await type(field(/Workspace id/), 'acme');
    await type(field(/Channel id/), 'general');
    await click(btn('Add channel'));
    expect(api.addChannel).not.toHaveBeenCalled();
    expect(host.textContent).toMatch(/A Slack workspace id starts with T/);
    expect(host.textContent).toMatch(/A Slack channel id starts with C/);
    await type(field(/Workspace id/), 'T024BE7LF');
    await type(field(/Channel id/), 'C0NEW0001');
    await type(field(/^Name/), '#support');
    const watch = Array.from(host.querySelectorAll('input[type="radio"]'))[1] as HTMLInputElement;
    await click(watch);
    await click(host.querySelector('[data-offer-work]'));
    await type(field(/Who can ask it/), '<@U024BE7LH>, u024be7lj');
    await click(btn('Add channel'));
    expect(api.addChannel).toHaveBeenCalledWith('ag1', {
      provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C0NEW0001', channelName: 'support', mode: 'watch', offerWork: true,
      allowedRequesters: ['U024BE7LH', 'U024BE7LJ'], access: { connectors: false, ownerMemory: false, coding: false },
    });
    expect(host.querySelectorAll('[data-channel-row]')).toHaveLength(1);
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringMatching(/^Ana is now in Slack #support/));
  });

  it('shows the server’s reason when it refuses (another agent already watches)', async () => {
    api.channels.mockResolvedValue(view([]));
    api.addChannel.mockRejectedValue({ response: { status: 409, data: { error: 'Another agent already watches Slack #ops. Only one agent can watch a channel — this one can still answer when it is mentioned there.' } } });
    await mount();
    await click(btn('Add a channel'));
    await type(field(/Workspace id/), 'T024BE7LF');
    await type(field(/Channel id/), 'C0WATCH01');
    await click(btn('Add channel'));
    expect(host.querySelector('[data-channel-form] [role="alert"]')?.textContent).toMatch(/^Another agent already watches/);
  });

  it('says so when no provider is set up', async () => {
    api.channels.mockResolvedValue(view([], { providers: [{ id: 'slack', label: 'Slack', configured: false }, { id: 'teams', label: 'Microsoft Teams', configured: false }] }));
    await mount();
    expect(host.querySelector('[data-no-providers]')?.textContent).toMatch(/aren't set up on this Digby yet/);
    expect(btn('Add a channel')).toBeUndefined();
  });

  it('removes a channel only after confirming', async () => {
    api.removeChannel.mockResolvedValue(view([binding({ id: 'b2', channelId: 'C0WATCH01', channelName: 'ops', mode: 'watch' })]));
    await mount();
    await click(btn('Remove Ana from Slack #eng-help'));
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toMatch(/Remove Ana from Slack #eng-help\?/);
    expect(api.removeChannel).not.toHaveBeenCalled();
    await click(document.querySelector('[data-confirm-action="remove-channel"]'));
    expect(api.removeChannel).toHaveBeenCalledWith('ag1', 'b1');
    expect(host.querySelectorAll('[data-channel-row]')).toHaveLength(1);
  });

  it('a widening switch is saved on the binding and shows its warning', async () => {
    api.updateChannel.mockResolvedValue(view([binding({ access: { connectors: true, ownerMemory: false, coding: false } }), binding({ id: 'b2', channelId: 'C0WATCH01', channelName: 'ops', mode: 'watch' })]));
    await mount();
    const row = host.querySelector('[data-channel-row="b1"]')!;
    await click(row.querySelector('[data-access-switch="connectors"]'));
    expect(api.updateChannel).toHaveBeenCalledWith('ag1', 'b1', { access: { connectors: true } });
    const updated = host.querySelector('[data-channel-row="b1"]')!;
    expect(updated.querySelector('[data-access-warning="connectors"]')?.textContent).toMatch(/could get it to read or act on your mail, calendar and files/);
    expect(updated.querySelector('[data-widened]')?.textContent).toBe('Wider than channel-safe');
    expect(host.querySelector('[data-channel-row="b2"] [data-access-warning]')).toBeNull();
  });

  it('switching on a widening in the add form warns before anything is saved', async () => {
    api.channels.mockResolvedValue(view([]));
    await mount();
    await click(btn('Add a channel'));
    const form = host.querySelector('[data-channel-form]')!;
    await click(form.querySelector('[data-access-switch="coding"]'));
    expect(form.querySelector('[data-access-warning="coding"]')?.textContent).toMatch(/run code or read your other chats/);
    expect(api.addChannel).not.toHaveBeenCalled();
  });
});
