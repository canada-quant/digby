// @vitest-environment jsdom
/**
 * SUP-2 — the Agents list and the agent form rendered into a real DOM against
 * a mocked named-agents API. Pins: loading skeleton → cards with status pills
 * (Active / Working / Paused / Stopped) and what is waiting on you; honest
 * empty and error states with Retry; the cap disables "New agent"; quick
 * pause / resume; the form's field-level validation (name, one-line
 * description, the optional schedule) and its request body (no model for a
 * non-admin; the first schedule is created after the agent).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({
  list: vi.fn(), meta: vi.fn(), activity: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), handoff: vi.fn(),
  pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), addSchedule: vi.fn(), setScheduleEnabled: vi.fn(), removeSchedule: vi.fn(),
  memories: vi.fn(), addMemory: vi.fn(), removeMemory: vi.fn(), shareMemory: vi.fn(),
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

// jsdom has no ResizeObserver; Radix's Switch measures with one.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { AgentsView } from './AgentsView';
import type { NamedAgent, NamedAgentSummary } from '@/lib/api/named-agents';

const summary = (id: string, over: Partial<NamedAgentSummary> = {}): NamedAgentSummary => ({
  id, name: `Agent ${id}`, description: `Does ${id}`, emoji: '📬', color: 'teal', status: 'active', statusNote: 'Working.', statusChangedAt: null,
  toolGroups: null, readsUserMemory: false, homeChatId: `chat-${id}`, ruleCount: 0, scheduleCount: 0, nextRunAt: null, running: false,
  waitingCount: 0, lastHandoffAt: null, createdAt: '', updatedAt: '', ...over,
});
const detail = (id: string, over: Partial<NamedAgent> = {}): NamedAgent => ({ ...summary(id), instructions: '', approvalRules: [], schedules: [], memoryCount: 0, ...over });

const META = {
  limits: { maxPerUser: 10, nameMax: 80, descriptionMax: 200, instructionsMax: 8000, emojiMax: 16, rulesMax: 30, ruleTextMax: 500, ruleNoteMax: 280, memoryMax: 200, memoryKeyMax: 60, memoryValueMax: 500, handoffMax: 8000, schedulesMax: 5 },
  toolGroups: [{ id: 'web', label: 'Web search', description: 'Search.' }, { id: 'connector_google', label: 'Google Workspace', description: 'Gmail.' }],
  colors: ['blue', 'green', 'coral', 'violet', 'amber', 'teal', 'pink', 'olive'],
  ruleCategories: [{ id: 'email_send', label: 'Sending email', description: 'Email.', decisions: ['ask', 'handoff'], neverAutoApprovable: false }],
  isAdmin: false,
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
}
async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(AgentsView, {})); });
  await flush();
}
const cards = () => Array.from(host.querySelectorAll('[data-agent-card]')).map((c) => c.getAttribute('data-agent-card'));
const btn = (label: string) => Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const byLabel = (text: string) => {
  const label = Array.from(host.querySelectorAll('label')).find((l) => l.textContent?.trim() === text);
  return (label ? document.getElementById(label.getAttribute('for')!) : null) as HTMLInputElement | HTMLTextAreaElement | null;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue({
    agents: [
      summary('a1', { running: true, scheduleCount: 2, nextRunAt: new Date(Date.now() + 3 * 3600_000).toISOString(), waitingCount: 2 }),
      summary('a2', { status: 'paused', scheduleCount: 1 }),
      summary('a3', { status: 'stopped', description: '' }),
    ],
    limit: 10,
  });
  api.meta.mockResolvedValue(META);
  api.create.mockImplementation(async (input: any) => detail('new1', { name: input.name }));
  api.addSchedule.mockResolvedValue({ id: 's1', prompt: 'x', kind: 'recurring', intervalSec: 86400, nextRunAt: null, enabled: true, lastFiredAt: null, lastStatus: null, runsCount: 0 });
  api.pause.mockImplementation(async (id: string) => detail(id, { status: 'paused' }));
  api.resume.mockImplementation(async (id: string) => detail(id, { status: 'active' }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('the list', () => {
  it('shows a skeleton, then a card per agent with its status pill and what is going on', async () => {
    let resolve!: (v: unknown) => void;
    api.list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount();
    expect(host.querySelector('[aria-label="Loading agents"]')).not.toBeNull();
    await act(async () => { resolve({ agents: [summary('a1', { running: true, waitingCount: 2, scheduleCount: 2, nextRunAt: new Date(Date.now() + 3 * 3600_000).toISOString() }), summary('a2', { status: 'paused', scheduleCount: 1 }), summary('a3', { status: 'stopped' })], limit: 10 }); });
    await flush();
    expect(cards()).toEqual(['a1', 'a2', 'a3']);
    const pill = (id: string) => host.querySelector(`[data-agent-card="${id}"] [data-status-pill]`)!;
    expect(pill('a1').getAttribute('data-status-pill')).toBe('active');
    expect(pill('a1').textContent).toBe('Working');
    expect(pill('a2').textContent).toBe('Paused');
    expect(pill('a3').textContent).toBe('Stopped');
    expect(host.querySelector('[data-agent-card="a1"] [data-agent-waiting]')?.textContent).toMatch(/2 waiting for you/);
    expect(host.querySelector('[data-agent-card="a1"]')?.textContent).toMatch(/2 schedules · next in 3 h/);
    expect(host.querySelector('[data-agent-card="a2"]')?.textContent).toMatch(/skipped while paused/);
    expect(host.textContent).toContain('3 of 10');
    // The card opens the agent's page.
    expect(host.querySelector('[data-agent-card="a1"] a')?.getAttribute('href')).toBe('/agents/a1');
  });

  it('hand-off is offered only for an active agent; quick pause and resume call the API', async () => {
    await mount();
    expect(btn('Hand off a task to Agent a1')!.disabled).toBe(false);
    expect(btn('Hand off a task to Agent a2')!.disabled).toBe(true);
    await click(btn('Pause Agent a1'));
    expect(api.pause).toHaveBeenCalledWith('a1');
    expect(host.querySelector('[data-agent-card="a1"] [data-status-pill]')?.textContent).toBe('Paused');
    await click(btn('Resume Agent a2'));
    expect(api.resume).toHaveBeenCalledWith('a2');
    expect(host.querySelector('[data-agent-card="a2"] [data-status-pill]')?.textContent).toBe('Active');
  });

  it('empty: explains what an agent is and offers to create one', async () => {
    api.list.mockResolvedValue({ agents: [], limit: 10 });
    await mount();
    expect(host.querySelector('[data-agents-empty]')?.textContent).toMatch(/No agents yet/);
    expect(btn('Create your first agent')).toBeDefined();
  });

  it('a load failure is an error with Retry', async () => {
    api.list.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't load your agents/);
    await click(btn('Retry'));
    expect(cards()).toHaveLength(3);
  });

  it('at the cap, "New agent" is disabled', async () => {
    api.list.mockResolvedValue({ agents: Array.from({ length: 10 }, (_, i) => summary(`c${i}`)), limit: 10 });
    await mount();
    expect(btn('New agent')!.disabled).toBe(true);
  });
});

describe('the form', () => {
  it('validates before a round trip: a name is required, the description is one short line', async () => {
    await mount();
    await click(btn('New agent'));
    expect(host.querySelector('[data-agent-form="new"]')).not.toBeNull();
    expect(host.querySelector('[data-admin-model-field]')).toBeNull(); // admin-only, never shown to others
    await click(btn('Create agent'));
    expect(api.create).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Give the agent a name');
    await type(byLabel('Name')!, 'Inbox triage');
    await type(byLabel('What it does, in one line')!, 'x'.repeat(201));
    await click(btn('Create agent'));
    expect(api.create).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Description must be at most 200 characters');
  });

  it('a schedule needs a prompt and at least 15 minutes', async () => {
    await mount();
    await click(btn('New agent'));
    await type(byLabel('Name')!, 'Inbox triage');
    await click(host.querySelector('[aria-label="Run on a schedule"]'));
    await click(btn('Create agent'));
    expect(host.textContent).toContain('Say what the agent should do each time');
    await type(byLabel('What it should do each time')!, 'Triage the inbox');
    const unit = byLabel('Unit') as unknown as HTMLSelectElement;
    await act(async () => { unit.value = 'minutes'; unit.dispatchEvent(new Event('change', { bubbles: true })); });
    await type(byLabel('Interval') as HTMLInputElement, '5');
    await click(btn('Create agent'));
    expect(host.textContent).toContain('The shortest interval is 15 minutes');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('creates the agent (no model for a non-admin), then its first schedule, then opens it', async () => {
    await mount();
    await click(btn('New agent'));
    await type(byLabel('Name')!, '  Inbox triage ');
    await type(byLabel('What it does, in one line')!, 'Sorts my inbox');
    await type(byLabel('Responsibilities')!, 'Label new email.');
    await click(host.querySelector('[aria-label="Run on a schedule"]'));
    await type(byLabel('What it should do each time')!, 'Triage the inbox');
    await click(btn('Create agent'));
    expect(api.create).toHaveBeenCalledTimes(1);
    const body = api.create.mock.calls[0][0];
    expect(body).toMatchObject({ name: 'Inbox triage', description: 'Sorts my inbox', instructions: 'Label new email.', toolGroups: null, approvalRules: [], readsUserMemory: false, color: 'teal' });
    expect('model' in body).toBe(false);
    expect(api.addSchedule).toHaveBeenCalledWith('new1', { prompt: 'Triage the inbox', kind: 'recurring', intervalMinutes: 1440 });
    expect(mockToast.success).toHaveBeenCalledWith('Created Inbox triage', undefined);
    expect(router.push).toHaveBeenCalledWith('/agents/new1');
  });

  it('surfaces the server\'s own reason when a save is refused', async () => {
    api.create.mockRejectedValueOnce({ response: { data: { error: 'You can have up to 10 agents. Delete one to add another.' } } });
    await mount();
    await click(btn('New agent'));
    await type(byLabel('Name')!, 'One more');
    await click(btn('Create agent'));
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/up to 10 agents/);
  });
});
