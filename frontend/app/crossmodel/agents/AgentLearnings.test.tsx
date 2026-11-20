// @vitest-environment jsdom
/**
 * SUP-6 — a team agent's Learnings and Analytics tabs rendered into a real
 * DOM against a mocked API.
 *
 * Learnings pins: the reviewer's queue (approve, edit then approve with the
 * edited text, reject, the filters, add a learning, remove an approved one);
 * a collaborator's read-only view (the approved ones and their own proposals,
 * no review controls); the empty and error states.
 * Analytics pins: the team view (tiles and a row per person), a
 * collaborator's own numbers only (no per-person table), the 7 / 30-day
 * switch, the empty state.
 * Both render in French (fr-CA) with no English left.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement, type ReactElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ learnings: vi.fn(), addLearning: vi.fn(), reviewLearning: vi.fn(), removeLearning: vi.fn(), analytics: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import { AgentLearnings } from './AgentLearnings';
import { AgentAnalytics } from './AgentAnalytics';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AgentAnalytics as Analytics, LearningsView, TeamLearning } from '@/lib/api/named-agents';

const agent = { id: 'ag1', name: 'Ops buddy' };
const L = (id: string, over: Partial<TeamLearning>): TeamLearning => ({
  id, key: `key-${id}`, value: `value ${id}`, status: 'proposed', proposedBy: { id: 'u-carl', name: 'Carl Collab' }, reviewedBy: null, reviewedAt: null,
  createdAt: new Date(Date.now() - 3_600_000).toISOString(), updatedAt: new Date().toISOString(), mine: false, ...over,
});
const lview = (learnings: TeamLearning[], over: Partial<LearningsView> = {}): LearningsView => ({
  learnings, reviewer: true, counts: { proposed: learnings.filter((l) => l.status === 'proposed').length, approved: learnings.filter((l) => l.status === 'approved').length },
  limits: { approvedMax: 200, proposedMax: 50, keyMax: 60, valueMax: 500 }, ...over,
});
const QUEUE = [
  L('p1', { key: 'tracker', value: 'The tracker is the Ops sheet.' }),
  L('p2', { key: 'standup', value: 'Standup is at 9:15.' }),
  L('a1', { key: 'tone', value: 'Keep updates short.', status: 'approved', reviewedBy: { id: 'u-mia', name: 'Mia Manager' } }),
  L('r1', { key: 'rumour', value: 'Something juicy.', status: 'rejected', reviewedBy: { id: 'u-mia', name: 'Mia Manager' } }),
];

const stats = (over: Partial<Analytics> = {}): Analytics => ({
  agentId: 'ag1', days: 7, since: '', scope: 'team',
  totals: { runs: 12, activeMembers: 3, tokensIn: 12000, tokensOut: 3400, costUsd: 1.25, costKnown: true, handoffs: 5, approvalsAsked: 4, approvalsApproved: 3, ownerAccountApprovals: { asked: 1, approved: 1 }, findingsHandled: 2, learningsProposed: 3, learningsApproved: 2 },
  members: [
    { userId: 'u-carl', name: 'Carl Collab', role: 'collaborator', runs: 7, tokensIn: 7000, tokensOut: 2000, costUsd: 0.75, handoffs: 3, approvalsAsked: 2, approvalsApproved: 2, learningsProposed: 2, learningsApproved: 1 },
    { userId: 'u-olivia', name: 'Olivia Owner', role: 'owner', runs: 5, tokensIn: 5000, tokensOut: 1400, costUsd: 0.5, handoffs: 2, approvalsAsked: 2, approvalsApproved: 1, learningsProposed: 1, learningsApproved: 1 },
  ],
  ...over,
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
const btn = (label: string | RegExp, scope: ParentNode = document) => Array.from(scope.querySelectorAll('button')).find((b) => {
  const name = b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '';
  return typeof label === 'string' ? name === label : label.test(name);
}) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!el) throw new Error('input not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}
async function submit(form: Element | null) {
  if (!form) throw new Error('form not found');
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}
const shown = () => [...host.querySelectorAll('[data-learning]')].map((li) => li.getAttribute('data-learning'));

beforeEach(() => {
  vi.clearAllMocks();
  api.learnings.mockResolvedValue(lview(QUEUE));
  api.reviewLearning.mockResolvedValue(QUEUE[0]);
  api.addLearning.mockResolvedValue(QUEUE[2]);
  api.removeLearning.mockResolvedValue(undefined);
  api.analytics.mockResolvedValue(stats());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Learnings — the reviewer\'s queue', () => {
  it('starts on what waits for review; the filters show the approved and the ones not used', async () => {
    await mount(createElement(AgentLearnings, { agent }));
    expect(api.learnings).toHaveBeenCalledWith('ag1', { status: 'all' });
    expect(shown()).toEqual(['p1', 'p2']);
    expect(host.textContent).toContain('Proposed by Carl Collab');
    await click(btn('Approved'));
    expect(shown()).toEqual(['a1']);
    expect(host.textContent).toContain('Approved by Mia Manager');
    await click(btn('Not used'));
    expect(shown()).toEqual(['r1']);
  });

  it('approve, edit then approve (with the edited text), reject', async () => {
    await mount(createElement(AgentLearnings, { agent }));
    const p1 = host.querySelector('[data-learning="p1"]')!;
    await click(btn('Approve', p1));
    expect(api.reviewLearning).toHaveBeenCalledWith('ag1', 'p1', { action: 'approve' });
    expect(mockToast.success).toHaveBeenCalledWith('Approved. It is used from the next run.');
    const p2 = host.querySelector('[data-learning="p2"]')!;
    await click(btn('Edit and approve', p2));
    await type(host.querySelector('[data-learning="p2"] textarea'), 'Standup is at 9:15 on weekdays.');
    await submit(host.querySelector('[data-learning="p2"] form'));
    expect(api.reviewLearning).toHaveBeenCalledWith('ag1', 'p2', { action: 'approve', key: 'standup', value: 'Standup is at 9:15 on weekdays.' });
    await click(btn('Reject', host.querySelector('[data-learning="p1"]')!));
    expect(api.reviewLearning).toHaveBeenCalledWith('ag1', 'p1', { action: 'reject' });
  });

  it('adds a learning (approved at once) and removes an approved one', async () => {
    await mount(createElement(AgentLearnings, { agent }));
    await type(host.querySelector('input[placeholder="Short label"]') as HTMLInputElement, 'escalation');
    await type(host.querySelector('input[placeholder="What every run should know"]') as HTMLInputElement, 'Escalate outages to Dana.');
    await submit(host.querySelector('form'));
    expect(api.addLearning).toHaveBeenCalledWith('ag1', { key: 'escalation', value: 'Escalate outages to Dana.' });
    await click(btn('Approved'));
    await click(btn('Remove the learning tone'));
    expect(api.removeLearning).toHaveBeenCalledWith('ag1', 'a1');
  });

  it('an empty queue says what will show up; a load error offers Retry', async () => {
    api.learnings.mockResolvedValueOnce(lview([]));
    await mount(createElement(AgentLearnings, { agent }));
    expect(host.textContent).toContain('Nothing waiting for review');
    act(() => root.unmount());
    api.learnings.mockRejectedValueOnce(new Error('down'));
    await mount(createElement(AgentLearnings, { agent }));
    expect(host.textContent).toContain('Couldn’t load the learnings.');
  });
});

describe('Learnings — a collaborator\'s view', () => {
  it('the approved ones and their own proposals, read-only', async () => {
    api.learnings.mockResolvedValue(lview([
      L('a1', { key: 'tone', value: 'Keep updates short.', status: 'approved', reviewedBy: { id: 'u-mia', name: 'Mia Manager' } }),
      L('m1', { key: 'mine', value: 'My proposal', mine: true }),
    ], { reviewer: false }));
    await mount(createElement(AgentLearnings, { agent }));
    expect(host.querySelector('[data-agent-learnings]')!.getAttribute('data-learnings-reviewer')).toBe('no');
    expect(shown()).toEqual(['a1', 'm1']);
    expect(host.textContent).toContain('You proposed it');
    for (const label of ['Approve', 'Reject', 'Edit and approve', 'Remove the learning tone', 'Waiting for review']) expect(btn(label)).toBeUndefined();
    expect(host.querySelector('form')).toBeNull();
  });
});

describe('Analytics', () => {
  it('the team view: tiles and a row per person; counts only', async () => {
    await mount(createElement(AgentAnalytics, { agent }));
    expect(api.analytics).toHaveBeenCalledWith('ag1', 7);
    expect(host.querySelector('[data-agent-analytics]')!.getAttribute('data-analytics-scope')).toBe('team');
    const text = host.textContent ?? '';
    expect(text).toContain('Runs');
    expect(text).toContain('3 active people');
    expect(text).toContain('15,400');
    expect(text).toContain('$1.25');
    expect(text).toContain('On the owner’s accounts');
    expect(text).toContain('Findings handled');
    expect(text).toContain('Counts only: no message, email or document is read');
    expect([...host.querySelectorAll('tr[data-analytics-member]')].map((tr) => tr.getAttribute('data-analytics-member'))).toEqual(['u-carl', 'u-olivia']);
  });

  it('a collaborator sees only their own numbers — no per-person table, no team-only tiles', async () => {
    api.analytics.mockResolvedValue(stats({ scope: 'self', totals: { ...stats().totals, ownerAccountApprovals: undefined, findingsHandled: undefined }, members: [stats().members[0]] }));
    await mount(createElement(AgentAnalytics, { agent }));
    expect(host.querySelector('[data-analytics-members]')).toBeNull();
    expect(host.textContent).toContain('Only your own numbers are shown.');
    expect(host.textContent).not.toContain('Findings handled');
    expect(host.textContent).not.toContain('Olivia Owner');
  });

  it('switches to the last 30 days; an empty window says so', async () => {
    await mount(createElement(AgentAnalytics, { agent }));
    api.analytics.mockResolvedValueOnce(stats({ days: 30, totals: { ...stats().totals, runs: 0, handoffs: 0, approvalsAsked: 0, learningsProposed: 0, learningsApproved: 0 } }));
    await click(btn('Last 30 days'));
    expect(api.analytics).toHaveBeenLastCalledWith('ag1', 30);
    expect(host.textContent).toContain('Nothing happened in the last 30 days.');
  });
});

describe('in French (fr-CA)', () => {
  it('Learnings and Analytics render from the fr-CA catalog', async () => {
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentLearnings, { agent })));
    let text = host.textContent ?? '';
    expect(text).toContain('À examiner');
    expect(text).toContain('Modifier et approuver');
    expect(text).toContain('Proposé par Carl Collab');
    expect(text).toContain('tracker : The tracker is the Ops sheet.');
    for (const english of ['Waiting for review', 'Approve', 'Reject', 'Proposed by']) expect(text).not.toContain(english);
    act(() => root.unmount());
    await mount(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, createElement(AgentAnalytics, { agent })));
    text = host.textContent ?? '';
    expect(text).toContain('Exécutions');
    expect(text).toContain('3 personnes actives');
    expect(text).toContain('7 derniers jours');
    expect(text).toContain('Par personne');
    for (const english of ['Runs', 'Per person', 'Last 7 days', 'Counts only']) expect(text).not.toContain(english);
  });
});
