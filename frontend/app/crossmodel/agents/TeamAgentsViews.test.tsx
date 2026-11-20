// @vitest-environment jsdom
/**
 * SUP-6 — team agents in the Agents list and on an agent's page, against a
 * mocked API.
 *
 * Pins:
 *  - the list: a "Team agents" group under my own agents, each card with my
 *    role badge (Manager / Collaborator / Team admin) and only the quick
 *    actions my role allows; my own published agent carries a "Team · Acme"
 *    badge; a manager's "its owner left" notice;
 *  - the page is ROLE-AWARE: a collaborator gets no Edit / Pause / Stop /
 *    Delete and none of the owner's tabs (activity, memory, channels,
 *    meetings, proactive) — only Learnings, Analytics and Settings, plus
 *    "My conversation" (which opens their own thread); a manager gets Edit,
 *    Pause, Schedules and Team, and the edit form without the owner's memory
 *    switch; the owner of a published agent gets Team, Learnings and
 *    Analytics; an unpublished agent's owner gets Team only; an admin of the
 *    team gets Unpublish and nothing else;
 *  - a French (fr-CA) render of the team group.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const api = vi.hoisted(() => ({
  list: vi.fn(), meta: vi.fn(), activity: vi.fn(), get: vi.fn(), update: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), remove: vi.fn(),
  openThread: vi.fn(), unpublish: vi.fn(), learnings: vi.fn(), analytics: vi.fn(), team: vi.fn(), memories: vi.fn(),
}));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useServerInsertedHTML: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AgentsView } from './AgentsView';
import { AgentDetail } from './AgentDetail';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { NamedAgent, NamedAgentTeamInfo } from '@/lib/api/named-agents';

const ORG = { id: 'org1', name: 'Acme' };
const team = (role: NamedAgentTeamInfo['role'], capabilities: NamedAgentTeamInfo['capabilities'], over: Partial<NamedAgentTeamInfo> = {}): NamedAgentTeamInfo => ({
  role, orgAdmin: false, published: true, organization: ORG, ownerName: 'Olivia Owner', capabilities, ...over,
});
const COLLAB = team('collaborator', ['view', 'handoff']);
const MANAGER = team('manager', ['view', 'handoff', 'edit', 'lifecycle', 'schedules', 'members', 'identity', 'learnings:review', 'analytics:team']);
const ADMIN = team(null, ['view', 'unpublish'], { orgAdmin: true });
const OWNER = team('owner', ['view', 'handoff', 'edit', 'lifecycle', 'schedules', 'members', 'identity', 'learnings:review', 'analytics:team', 'unpublish'], { ownerName: null });

const agent = (over: Partial<NamedAgent> = {}): NamedAgent => ({
  id: 'ag1', name: 'Ops buddy', description: 'Keeps the team on track', emoji: '🛠️', color: 'blue', status: 'active',
  statusNote: 'Working.', statusChangedAt: null, toolGroups: null, readsUserMemory: false, homeChatId: null, ruleCount: 1, scheduleCount: 0,
  nextRunAt: null, running: false, waitingCount: 0, lastHandoffAt: null, createdAt: '', updatedAt: '', instructions: 'Triage the team inbox.',
  approvalRules: [], schedules: [], memoryCount: 0, ...over,
});

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); }
async function mount(el: ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await flush();
}
const btn = (label: string, scope: ParentNode = document) => Array.from(scope.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
const tabs = () => Array.from(host.querySelectorAll('[role="tab"]')).map((t) => t.textContent?.trim());

beforeEach(() => {
  vi.clearAllMocks();
  api.meta.mockResolvedValue({ limits: { nameMax: 80, descriptionMax: 200, instructionsMax: 8000, emojiMax: 8, rulesMax: 30, ruleTextMax: 300, ruleNoteMax: 200 }, toolGroups: [], colors: ['blue'], ruleCategories: [], isAdmin: false });
  api.activity.mockResolvedValue({ items: [], nextCursor: null, agents: [] });
  api.learnings.mockResolvedValue({ learnings: [], reviewer: false, counts: { proposed: 0, approved: 0 }, limits: { approvedMax: 200, proposedMax: 50, keyMax: 60, valueMax: 500 } });
  api.analytics.mockResolvedValue({ agentId: 'ag1', days: 7, since: '', scope: 'self', totals: { runs: 0, activeMembers: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, costKnown: false, handoffs: 0, approvalsAsked: 0, approvalsApproved: 0, learningsProposed: 0, learningsApproved: 0 }, members: [] });
  api.openThread.mockResolvedValue({ chatId: 'chat-mine' });
  api.unpublish.mockResolvedValue({ unpublished: true });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('the Agents list: team agents', () => {
  beforeEach(() => {
    api.list.mockResolvedValue({
      agents: [agent({ id: 'mine', name: 'My helper', team: OWNER })],
      limit: 10,
      teamAgents: [agent({ id: 'tc', name: 'Ops buddy', team: COLLAB }), agent({ id: 'tm', name: 'Release bot', team: MANAGER }), agent({ id: 'ta', name: 'Sales desk', team: ADMIN })],
      teamNotices: [{ agentId: 'gone', agentName: 'Old helper', reason: 'owner_left', organizationId: 'org1', at: new Date().toISOString() }],
    });
  });

  it('a "Team agents" group with role badges and only the quick actions each role allows', async () => {
    await mount(createElement(AgentsView, {}));
    const group = host.querySelector('[data-team-agents]')!;
    expect(group.textContent).toContain('Team agents');
    const badge = (id: string) => host.querySelector(`[data-agent-card="${id}"] [data-team-badge]`)!;
    expect(badge('tc').textContent).toBe('Collaborator');
    expect(badge('tm').textContent).toBe('Manager');
    expect(badge('ta').textContent).toBe('Team admin');
    expect(badge('mine').textContent).toBe('Team · Acme');
    const card = (id: string) => host.querySelector(`[data-agent-card="${id}"]`)!;
    expect(btn('Hand off a task to Ops buddy', card('tc'))).toBeDefined();
    expect(btn('Pause Ops buddy', card('tc'))).toBeUndefined();
    expect(btn('Pause Release bot', card('tm'))).toBeDefined();
    expect(btn('Hand off a task to Sales desk', card('ta'))).toBeUndefined();
    expect(host.querySelector('[data-team-notices]')!.textContent).toContain('Old helper was unpublished because its owner left the team.');
  });

  it('in French (fr-CA)', async () => {
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentsView, {})));
    const group = host.querySelector('[data-team-agents]')!;
    expect(group.textContent).toContain('Agents d’équipe');
    expect(host.querySelector('[data-agent-card="tc"] [data-team-badge]')!.textContent).toBe('Collaborateur');
    expect(host.querySelector('[data-agent-card="tm"] [data-team-badge]')!.textContent).toBe('Gestionnaire');
    expect(group.textContent).not.toContain('Team agents');
  });
});

describe('the agent page is role-aware', () => {
  it('a collaborator: no Edit / Pause / Stop / Delete, none of the owner\'s tabs; "My conversation" opens their own thread', async () => {
    api.get.mockResolvedValue(agent({ team: COLLAB }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(tabs()).toEqual(['Learnings', 'Analytics', 'Settings']);
    for (const label of ['Edit', 'Pause', 'Stop', 'Delete Ops buddy', 'Resume', 'Unpublish']) expect(btn(label)).toBeUndefined();
    expect(btn('Hand off a task')).toBeDefined();
    expect(host.querySelector('[data-team-badge]')!.textContent).toBe('Collaborator');
    expect(host.querySelector('[data-team-line]')!.textContent).toContain('set up by Olivia Owner');
    expect(api.activity).not.toHaveBeenCalled();
    await click(host.querySelector('[data-open-my-thread]'));
    expect(api.openThread).toHaveBeenCalledWith('ag1');
    expect(router.push).toHaveBeenCalledWith('/?chatId=chat-mine');
  });

  it('a collaborator who already has a thread gets a link to it', async () => {
    api.get.mockResolvedValue(agent({ team: COLLAB, homeChatId: 'chat-mine' }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(host.querySelector('[data-my-thread]')!.getAttribute('href')).toBe('/?chatId=chat-mine');
  });

  it('a manager: Edit, Pause, Schedules and Team — and the edit form has no owner memory switch', async () => {
    api.get.mockResolvedValue(agent({ team: MANAGER }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(tabs()).toEqual(['Schedules', 'Team', 'Learnings', 'Analytics', 'Settings']);
    expect(btn('Edit')).toBeDefined();
    expect(btn('Pause')).toBeDefined();
    expect(btn('Delete Ops buddy')).toBeUndefined();
    await click(btn('Edit'));
    expect(host.textContent).not.toContain('Let it use my memory');
  });

  it('the owner of a published agent gets Team, Learnings and Analytics beside the usual tabs; unpublished: Team only', async () => {
    api.get.mockResolvedValue(agent({ team: OWNER, homeChatId: 'chat-home' }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(tabs()).toEqual(['Activity', 'Schedules', 'Memory', 'Channels', 'Meetings', 'Proactive', 'Phone', 'Team', 'Learnings', 'Analytics', 'Settings']);
    expect(btn('Delete Ops buddy')).toBeDefined();
    expect(host.querySelector('[data-team-badge]')!.textContent).toBe('Team · Acme');
    act(() => root.unmount());
    host.remove();
    api.get.mockResolvedValue(agent({ homeChatId: 'chat-home' }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(tabs()).toEqual(['Activity', 'Schedules', 'Memory', 'Channels', 'Meetings', 'Proactive', 'Phone', 'Team', 'Settings']);
    expect(host.querySelector('[data-team-badge]')).toBeNull();
  });

  it('an admin of the team: Unpublish (after a confirmation) and nothing else', async () => {
    api.get.mockResolvedValue(agent({ team: ADMIN }));
    await mount(createElement(AgentDetail, { agentId: 'ag1' }));
    expect(tabs()).toEqual(['Settings']);
    for (const label of ['Hand off a task', 'Edit', 'Pause', 'Delete Ops buddy']) expect(btn(label)).toBeUndefined();
    await click(btn('Unpublish'));
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain('Everyone else loses access straight away.');
    await click(document.querySelector('[data-confirm-action="unpublish"]'));
    expect(api.unpublish).toHaveBeenCalledWith('ag1');
    expect(router.push).toHaveBeenCalledWith('/agents');
  });
});
