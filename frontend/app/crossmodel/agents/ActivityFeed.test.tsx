// @vitest-environment jsdom
/**
 * SUP-2 — the ONE activity view rendered into a real DOM against a mocked
 * API. Pins: a skeleton, then rows grouped by day with their title, detail,
 * agent chip (the all-agents view) and status; an approval waiting deep-links
 * into the inbox and the conversation; a summary chip counts what is waiting;
 * "Show more" pages on the cursor and appends; the per-agent filter re-queries;
 * honest empty and error states.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ activity: vi.fn() }));
vi.mock('@/lib/api/named-agents', async (orig) => {
  const real = await orig<typeof import('@/lib/api/named-agents')>();
  return { ...real, namedAgentsApi: api };
});
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { ActivityFeed } from './ActivityFeed';
import type { ActivityItem } from '@/lib/api/named-agents';

const A = { id: 'agA', name: 'Inbox triage', emoji: '📬', color: 'teal' as const };
const B = { id: 'agB', name: 'Reporter', emoji: '📊', color: 'blue' as const };
const now = Date.now();
const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const item = (id: string, over: Partial<ActivityItem>): ActivityItem => ({ id, kind: 'output', at: at(1), agent: A, chatId: 'chatA', title: 'Finished', ...over });

const PAGE1 = {
  items: [
    item('conf:cf1', { kind: 'approval', title: 'Approval waiting', status: 'waiting', approvalId: 'cf1', detail: 'Send email to dana@acme.com', at: at(1) }),
    item('msg:m2', { kind: 'output', title: 'Finished', status: 'ok', detail: 'Labelled 12 emails.', at: at(2) }),
    item('msg:m1', { kind: 'run_started', title: 'Scheduled run started', origin: 'schedule', detail: 'Triage the inbox', at: at(3) }),
    item('msg:b1', { kind: 'handoff', title: 'Task handed off', agent: B, chatId: 'chatB', status: 'error', detail: 'Weekly report', at: at(4) }),
    item('act:x', { kind: 'lifecycle', title: 'Paused', chatId: null, at: at(5) }),
  ],
  nextCursor: 'cursor-1',
  agents: [A, B],
};
const PAGE2 = { items: [item('rcpt:r1', { kind: 'action', title: 'Drafted an email', status: 'ok', tool: 'gmail_create_draft', at: at(60 * 30) })], nextCursor: null, agents: [A, B] };

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
}
async function mount(props: { agentId?: string } = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(ActivityFeed, props)); });
  await flush();
}
const rows = () => Array.from(host.querySelectorAll('[data-activity-id]')).map((r) => r.getAttribute('data-activity-id'));
const row = (id: string) => host.querySelector(`[data-activity-id="${id}"]`)!;
const btn = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  api.activity.mockImplementation(async ({ before }: { before?: string }) => (before === 'cursor-1' ? PAGE2 : PAGE1));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('the activity feed', () => {
  it('shows a skeleton, then rows newest-first under day headers, with agent chips across agents', async () => {
    let resolve!: (v: unknown) => void;
    api.activity.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount();
    expect(host.querySelector('[aria-label="Loading activity"]')).not.toBeNull();
    await act(async () => { resolve(PAGE1); });
    await flush();
    expect(rows()).toEqual(['conf:cf1', 'msg:m2', 'msg:m1', 'msg:b1', 'act:x']);
    expect(host.textContent).toContain('Today');
    expect(row('msg:m1').textContent).toContain('Inbox triage');
    expect(row('msg:m1').textContent).toContain('Scheduled run started');
    expect(row('msg:m1').textContent).toContain('Triage the inbox');
    expect(row('msg:b1').textContent).toContain('Reporter');
    expect(row('msg:b1').textContent).toContain('No reply recorded');
    expect(row('act:x').querySelector('[data-chat-link]')).toBeNull(); // lifecycle rows have no conversation
  });

  it('an approval waiting deep-links into the inbox and the conversation; the waiting summary links the inbox', async () => {
    await mount();
    const r = row('conf:cf1');
    expect(r.textContent).toContain('Waiting for you');
    expect(r.querySelector('[data-approval-link]')?.getAttribute('href')).toBe('/management?tab=inbox');
    expect(r.querySelector('[data-chat-link]')?.getAttribute('href')).toBe('/?chatId=chatA');
    expect(host.querySelector('[data-waiting-summary]')?.textContent).toMatch(/1 waiting for you/);
  });

  it('"Show more" pages on the cursor and appends; the last page has no button', async () => {
    await mount();
    expect(api.activity).toHaveBeenLastCalledWith({ agentId: undefined, limit: 30 });
    await click(btn('Show more'));
    expect(api.activity).toHaveBeenLastCalledWith({ agentId: undefined, before: 'cursor-1', limit: 30 });
    expect(rows()).toEqual(['conf:cf1', 'msg:m2', 'msg:m1', 'msg:b1', 'act:x', 'rcpt:r1']);
    expect(btn('Show more')).toBeUndefined();
  });

  it('the agent filter re-queries for one agent', async () => {
    await mount();
    const select = host.querySelector('#activity-agent-filter') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['All agents', 'Inbox triage', 'Reporter']);
    api.activity.mockResolvedValueOnce({ items: [PAGE1.items[3]], nextCursor: null, agents: [B] });
    await act(async () => { select.value = 'agB'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await flush();
    expect(api.activity).toHaveBeenLastCalledWith({ agentId: 'agB', limit: 30 });
    expect(rows()).toEqual(['msg:b1']);
  });

  it('one agent\'s feed has no filter and no agent chips', async () => {
    await mount({ agentId: 'agA' });
    expect(api.activity).toHaveBeenCalledWith({ agentId: 'agA', limit: 30 });
    expect(host.querySelector('#activity-agent-filter')).toBeNull();
    expect(row('msg:m1').querySelector('a[href="/agents/agA"]')).toBeNull();
  });

  it('empty and error states are honest', async () => {
    api.activity.mockResolvedValueOnce({ items: [], nextCursor: null, agents: [] });
    await mount();
    expect(host.querySelector('[data-agents-empty]')?.textContent).toMatch(/Nothing yet/);
    act(() => root.unmount());
    host.remove();
    api.activity.mockRejectedValueOnce(new Error('down'));
    await mount();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't load the activity/);
    await click(btn('Retry'));
    expect(rows()).toHaveLength(5);
  });
});
