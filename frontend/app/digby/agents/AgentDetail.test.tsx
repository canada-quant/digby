// @vitest-environment jsdom
/**
 * SUP-2 — one agent's page rendered into a real DOM against a mocked API.
 * Pins the CONTROLS: Pause and Stop each confirm first (Cancel changes
 * nothing; Confirm calls the API and the status pill follows), Resume is
 * immediate, Delete confirms and returns to the list, hand-off is offered only
 * while active; plus the tabs (schedules skipped while paused, memory, the
 * settings summary) and a missing agent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The tab strip scrolls the active tab into view; jsdom has no layout.
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const api = vi.hoisted(() => ({
  list: vi.fn(), meta: vi.fn(), activity: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), handoff: vi.fn(),
  pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), addSchedule: vi.fn(), setScheduleEnabled: vi.fn(), removeSchedule: vi.fn(),
  memories: vi.fn(), addMemory: vi.fn(), removeMemory: vi.fn(), shareMemory: vi.fn(),
  setMemoryChannelShareable: vi.fn(), channels: vi.fn(), addChannel: vi.fn(), updateChannel: vi.fn(), removeChannel: vi.fn(),
}));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AgentDetail } from './AgentDetail';
import type { NamedAgent } from '@/lib/api/named-agents';

const agent = (over: Partial<NamedAgent> = {}): NamedAgent => ({
  id: 'ag1', name: 'Inbox triage', description: 'Sorts my inbox', emoji: '📬', color: 'teal', status: 'active',
  statusNote: 'Working: schedules fire and new tasks start.', statusChangedAt: null, toolGroups: ['connector_google'], readsUserMemory: false,
  homeChatId: 'chat-home', ruleCount: 1, scheduleCount: 1, nextRunAt: null, running: false, waitingCount: 0, lastHandoffAt: null,
  createdAt: '', updatedAt: '', instructions: 'Label new email.', memoryCount: 1,
  approvalRules: [{ id: 'r1', scope: 'category', match: 'email_send', decision: 'ask', note: null }],
  schedules: [{ id: 's1', prompt: 'Triage the inbox', kind: 'recurring', intervalSec: 86400, nextRunAt: new Date(Date.now() + 3600_000).toISOString(), enabled: true, lastFiredAt: null, lastStatus: 'skipped:agent_paused', runsCount: 3 }],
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
  await act(async () => { root.render(createElement(AgentDetail, { agentId: 'ag1' })); });
  await flush();
}
const btn = (label: string) => Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
const pill = () => host.querySelector('[data-status-pill]')?.getAttribute('data-status-pill');
const dialog = () => document.querySelector('[role="alertdialog"]');
const tab = (label: string) => Array.from(host.querySelectorAll('[role="tab"]')).find((t) => t.textContent?.includes(label));

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue(agent());
  api.meta.mockResolvedValue({ limits: {}, toolGroups: [{ id: 'connector_google', label: 'Google Workspace', description: '' }], colors: [], ruleCategories: [{ id: 'email_send', label: 'Sending email', description: '', decisions: ['ask', 'handoff'], neverAutoApprovable: false }], isAdmin: false });
  api.activity.mockResolvedValue({ items: [], nextCursor: null, agents: [] });
  api.memories.mockResolvedValue({ memories: [{ id: 'm1', key: 'boss', value: 'Dana', source: 'agent', chatId: 'chat-home', sharedAt: null, createdAt: '', updatedAt: new Date().toISOString() }], limit: 200 });
  api.pause.mockImplementation(async () => agent({ status: 'paused', statusNote: 'Paused.' }));
  api.resume.mockImplementation(async () => agent({ status: 'active' }));
  api.stop.mockImplementation(async () => ({ ...agent({ status: 'stopped', statusNote: 'Stopped.' }), stopped: { runsCancelled: 1, queuedDropped: 0 } }));
  api.remove.mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('the controls', () => {
  it('renders the agent with its status, and links its conversation', async () => {
    await mount();
    expect(host.textContent).toContain('Inbox triage');
    expect(pill()).toBe('active');
    expect(host.querySelector('[data-status-note]')?.textContent).toMatch(/schedules fire/);
    expect(Array.from(host.querySelectorAll('a')).some((a) => a.getAttribute('href') === '/?chatId=chat-home')).toBe(true);
    expect(btn('Hand off a task')!.disabled).toBe(false);
  });

  it('Pause confirms first: Cancel changes nothing; Confirm pauses, the pill follows and hand-off is disabled', async () => {
    await mount();
    await click(btn('Pause'));
    expect(dialog()?.textContent).toMatch(/Pause Inbox triage\?/);
    expect(dialog()?.textContent).toMatch(/A run already in progress finishes/);
    await click(btn('Cancel'));
    expect(api.pause).not.toHaveBeenCalled();
    expect(pill()).toBe('active');
    await click(btn('Pause'));
    await click(document.querySelector('[data-confirm-action="pause"]'));
    expect(api.pause).toHaveBeenCalledWith('ag1');
    expect(pill()).toBe('paused');
    expect(btn('Hand off a task')!.disabled).toBe(true);
    expect(btn('Resume')).toBeDefined();
  });

  it('Stop confirms first and says it cancels the run in progress; Confirm stops', async () => {
    await mount();
    await click(btn('Stop'));
    expect(dialog()?.textContent).toMatch(/Stop Inbox triage\?/);
    expect(dialog()?.textContent).toMatch(/run in progress is cancelled/);
    await click(btn('Cancel'));
    expect(api.stop).not.toHaveBeenCalled();
    await click(btn('Stop'));
    await click(document.querySelector('[data-confirm-action="stop"]'));
    expect(api.stop).toHaveBeenCalledWith('ag1');
    expect(pill()).toBe('stopped');
    expect(mockToast.message).toHaveBeenCalledWith(expect.stringMatching(/cancelled the run in progress/));
    expect(btn('Stop')).toBeUndefined(); // already stopped
  });

  it('Resume is immediate (no confirm)', async () => {
    api.get.mockResolvedValue(agent({ status: 'paused' }));
    await mount();
    await click(btn('Resume'));
    expect(dialog()).toBeNull();
    expect(api.resume).toHaveBeenCalledWith('ag1');
    expect(pill()).toBe('active');
  });

  it('Delete confirms, archives and goes back to the list', async () => {
    await mount();
    await click(btn('Delete Inbox triage'));
    expect(dialog()?.textContent).toMatch(/Its conversation is archived/);
    await click(document.querySelector('[data-confirm-action="delete"]'));
    expect(api.remove).toHaveBeenCalledWith('ag1');
    expect(router.push).toHaveBeenCalledWith('/agents');
  });

  it('a missing agent says so and links back', async () => {
    api.get.mockRejectedValue({ response: { status: 404 } });
    await mount();
    expect(host.textContent).toContain('This agent isn\'t here');
    expect(host.querySelector('a[href="/agents"]')).not.toBeNull();
  });
});

describe('the tabs', () => {
  it('schedules say they are skipped while paused; memory lists the agent\'s own facts; settings summarise rules and memory', async () => {
    api.get.mockResolvedValue(agent({ status: 'paused' }));
    await mount();
    await click(tab('Schedules'));
    expect(host.querySelector('[data-agent-schedules]')?.textContent).toMatch(/skipped until you resume/);
    expect(host.querySelector('[data-schedule-row="s1"]')?.textContent).toMatch(/Every day/);
    expect(host.querySelector('[data-schedule-row="s1"]')?.textContent).toMatch(/skipped while the agent was paused/);
    await click(tab('Memory'));
    expect(host.querySelector('[data-memory-row="m1"]')?.textContent).toMatch(/boss: Dana/);
    expect(host.querySelector('[data-agent-memory]')?.textContent).toMatch(/does not see your memory/);
    await click(tab('Settings'));
    const settings = host.querySelector('[data-agent-settings]')!.textContent!;
    expect(settings).toContain('Label new email.');
    expect(settings).toContain('Google Workspace');
    expect(settings).toMatch(/Sending email → Ask me first/);
    expect(host.querySelector('[data-admin-model-summary]')).toBeNull();
  });

  it('SUP-3: a Channels tab lists its channels; a memory fact can be marked shareable in channels', async () => {
    api.channels.mockResolvedValue({
      bindings: [{ id: 'b1', provider: 'slack', workspaceId: 'T024BE7LF', channelId: 'C024BE91L', channelName: 'eng-help', mode: 'mentions', offerWork: false, allowedRequesters: [], access: { connectors: false, ownerMemory: false, coding: false }, ownerExternalId: null, createdAt: '', updatedAt: '' }],
      providers: [{ id: 'slack', label: 'Slack', configured: true }, { id: 'teams', label: 'Microsoft Teams', configured: false }],
      limits: { bindingsPerAgent: 10, requestersMax: 50, channelNameMax: 80, followQuietMinutes: 30, followMaxTurns: 8, watchRepliesPerHour: 4 },
      owner: { slackPaired: false, teamsLinked: false },
    });
    await mount();
    await click(tab('Channels'));
    expect(api.channels).toHaveBeenCalledWith('ag1');
    expect(host.querySelector('[data-channel-row="b1"]')?.textContent).toMatch(/Slack #eng-help/);
    expect(host.querySelector('[data-owner-hint="slack"]')?.textContent).toMatch(/Pair your Slack account/);
    api.setMemoryChannelShareable.mockResolvedValue({ memories: [{ id: 'm1', key: 'boss', value: 'Dana', source: 'agent', chatId: 'chat-home', sharedAt: null, channelShareable: true, createdAt: '', updatedAt: new Date().toISOString() }], limit: 200 });
    await click(tab('Memory'));
    const toggle = host.querySelector('[data-memory-row="m1"] [data-channel-shareable]')!;
    expect(toggle.getAttribute('data-channel-shareable')).toBe('off');
    await click(toggle);
    expect(api.setMemoryChannelShareable).toHaveBeenCalledWith('ag1', 'm1', true);
    expect(host.querySelector('[data-memory-row="m1"] [data-channel-shareable]')?.getAttribute('data-channel-shareable')).toBe('on');
    expect(host.querySelector('[data-memory-row="m1"]')?.textContent).toMatch(/shareable in channels/);
  });
});
