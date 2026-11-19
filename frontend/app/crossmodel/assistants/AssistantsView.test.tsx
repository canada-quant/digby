// @vitest-environment jsdom
/**
 * CHAT-11 — the Assistants page body rendered into a real DOM against a
 * mocked assistants API. Pins: loading skeleton → cards (avatar, name,
 * description); honest empty and error states with Retry; "Start chat" opens
 * the created chat; edit / share / delete only on cards the viewer may edit,
 * duplicate for every adult; the org GALLERY searches (debounced) and pages
 * ("Show more"); a Digby Kids account sees only "Shared with me" and can only
 * start chats; the builder opens with the admin-only model field hidden from a
 * non-admin.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({
  list: vi.fn(), gallery: vi.fn(), meta: vi.fn(), get: vi.fn(), startChat: vi.fn(), duplicate: vi.fn(),
  remove: vi.fn(), create: vi.fn(), update: vi.fn(), shares: vi.fn(), groups: vi.fn(), share: vi.fn(), unshare: vi.fn(),
}));
vi.mock('@/lib/api/assistants', async (orig) => {
  const real = await orig<typeof import('@/lib/api/assistants')>();
  return { ...real, assistantsApi: api };
});
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));

import { AssistantsView, type AssistantsTab } from './AssistantsView';
import type { AssistantSummary } from '@/lib/api/assistants';

const card = (id: string, over: Partial<AssistantSummary> = {}): AssistantSummary => ({
  id, name: `Assistant ${id}`, description: `Helps with ${id}`, emoji: '🧭', starters: ['Hi'], visibility: 'private',
  knowledgeCount: 0, toolGroups: null, owner: { id: 'me', name: 'You' }, isOwner: true, canEdit: true, updatedAt: '', ...over,
});

let host: HTMLDivElement;
let root: Root;
const onOpenChat = vi.fn();

async function flush() {
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}
async function mount(tab: AssistantsTab, isKid = false) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(AssistantsView, { tab, isKid, onOpenChat })); });
  await flush();
}
async function rerender(tab: AssistantsTab, isKid = false) {
  await act(async () => { root.render(createElement(AssistantsView, { tab, isKid, onOpenChat })); });
  await flush();
}
const cards = () => Array.from(host.querySelectorAll('[data-assistant-card]')).map((c) => c.getAttribute('data-assistant-card'));
const btn = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  api.list.mockResolvedValue({
    mine: [card('m1'), card('m2', { visibility: 'org' })],
    shared: [card('s1', { isOwner: false, canEdit: false, owner: { id: 'u2', name: 'Bob' }, visibility: 'shared' })],
    limit: 50,
  });
  api.gallery.mockImplementation(async ({ q, offset = 0 }: { q?: string; offset?: number }) => {
    const all = Array.from({ length: 30 }, (_, i) => card(`g${i}`, { isOwner: false, canEdit: false, owner: { id: 'u3', name: 'Carol' }, visibility: 'org', name: i % 2 ? `Writer ${i}` : `Analyst ${i}` }));
    const hits = q ? all.filter((a) => a.name.toLowerCase().includes(q.toLowerCase())) : all;
    const items = hits.slice(offset, offset + 24);
    return { items, total: hits.length, offset, limit: 24, nextOffset: offset + items.length < hits.length ? offset + items.length : null };
  });
  api.meta.mockResolvedValue({
    limits: { maxPerUser: 50, nameMax: 80, descriptionMax: 300, instructionsMax: 8000, startersMax: 4, starterMax: 200, knowledgeMax: 20, emojiMax: 16 },
    toolGroups: [{ id: 'web', label: 'Web search', description: 'Search.' }], isAdmin: false, documents: [], workspaces: [],
  });
  api.startChat.mockResolvedValue({ chat: { id: 'chat-77', title: 'New chat', assistantId: 'm1' }, assistant: { id: 'm1', name: 'Assistant m1', emoji: '🧭', description: '', starters: [] } });
  api.duplicate.mockImplementation(async (id: string) => ({ ...card(`${id}-copy`, { name: `Assistant ${id} (copy)` }), instructions: '', createdAt: '' }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('My assistants', () => {
  it('cards show the avatar, name and description; Start chat opens the new chat', async () => {
    await mount('mine');
    expect(cards()).toEqual(['m1', 'm2']);
    const first = host.querySelector('[data-assistant-card="m1"]')!;
    expect(first.textContent).toContain('🧭');
    expect(first.textContent).toContain('Assistant m1');
    expect(first.textContent).toContain('Helps with m1');
    expect(first.textContent).toContain('By you');
    expect(host.querySelector('[data-assistant-card="m2"]')!.textContent).toContain('Workspace');
    await click(btn('Start a chat with Assistant m1'));
    expect(api.startChat).toHaveBeenCalledWith('m1');
    expect(onOpenChat).toHaveBeenCalledWith('chat-77');
  });

  it('a loading skeleton first, then an honest empty state with a create action', async () => {
    let resolve!: (v: unknown) => void;
    api.list.mockReturnValue(new Promise((r) => { resolve = r; }));
    await mount('mine');
    expect(host.querySelector('[aria-label="Loading assistants"]')).not.toBeNull();
    await act(async () => { resolve({ mine: [], shared: [], limit: 50 }); });
    await flush();
    expect(host.querySelector('[data-assistants-empty]')?.textContent).toMatch(/No assistants yet/);
    expect(btn('Create your first assistant')).toBeDefined();
  });

  it('a load failure is an error with Retry (never a fake empty list)', async () => {
    api.list.mockRejectedValueOnce(new Error('down'));
    await mount('mine');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't load your assistants/);
    expect(host.querySelector('[data-assistants-empty]')).toBeNull();
    await click(btn('Retry'));
    expect(cards()).toEqual(['m1', 'm2']);
  });

  it('New assistant opens the builder — with NO model field for a non-admin', async () => {
    await mount('mine');
    await click(btn('New assistant'));
    expect(api.meta).toHaveBeenCalled();
    expect(host.querySelector('[data-assistant-builder="new"]')).not.toBeNull();
    expect(host.querySelector('[data-admin-model-field]')).toBeNull();
    await click(btn('Cancel'));
    expect(cards()).toEqual(['m1', 'm2']);
  });

  it('New assistant is disabled at the 50 cap', async () => {
    api.list.mockResolvedValue({ mine: Array.from({ length: 50 }, (_, i) => card(`c${i}`)), shared: [], limit: 50 });
    await mount('mine');
    expect(btn('New assistant')?.disabled).toBe(true);
    expect(host.textContent).toContain('50 of 50');
  });
});

describe('Shared with me', () => {
  it('a viewer\'s card offers Start chat and Duplicate — never Edit, Share or Delete', async () => {
    await mount('shared');
    expect(cards()).toEqual(['s1']);
    const c = host.querySelector('[data-assistant-card="s1"]')!;
    expect(c.textContent).toContain('By Bob');
    expect(btn('Edit Assistant s1')).toBeUndefined();
    expect(btn('Share Assistant s1')).toBeUndefined();
    expect(btn('Delete Assistant s1')).toBeUndefined();
    await click(btn('Duplicate Assistant s1'));
    expect(api.duplicate).toHaveBeenCalledWith('s1');
    expect(mockToast.success).toHaveBeenCalledWith(expect.stringMatching(/Added "Assistant s1 \(copy\)" to My assistants/));
  });

  it('empty: says where shared assistants come from', async () => {
    api.list.mockResolvedValue({ mine: [], shared: [], limit: 50 });
    await mount('shared');
    expect(host.querySelector('[data-assistants-empty]')?.textContent).toMatch(/Nothing shared with you yet/);
  });
});

describe('the org gallery', () => {
  it('browses, searches (debounced) and pages with Show more', async () => {
    await mount('gallery');
    expect(api.gallery).toHaveBeenCalledWith({ q: undefined, offset: 0, limit: 24 });
    expect(cards()).toHaveLength(24);
    expect(host.textContent).toContain('30 assistants');
    await click(btn('Show more'));
    expect(api.gallery).toHaveBeenLastCalledWith({ q: undefined, offset: 24, limit: 24 });
    expect(cards()).toHaveLength(30);
    expect(btn('Show more')).toBeUndefined();

    vi.useFakeTimers();
    await type(host.querySelector('#assistants-gallery-search') as HTMLInputElement, 'writer');
    const callsBefore = api.gallery.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(api.gallery.mock.calls.length).toBe(callsBefore); // still debouncing
    await act(async () => { vi.advanceTimersByTime(200); });
    vi.useRealTimers();
    await flush();
    expect(api.gallery).toHaveBeenLastCalledWith({ q: 'writer', offset: 0, limit: 24 });
    expect(cards()).toHaveLength(15);
    expect(cards().every((id) => Number(id!.slice(1)) % 2 === 1)).toBe(true);
  });

  it('no match: an honest empty state', async () => {
    api.gallery.mockResolvedValue({ items: [], total: 0, offset: 0, limit: 24, nextOffset: null });
    await mount('gallery');
    expect(host.querySelector('[data-assistants-empty]')?.textContent).toMatch(/The gallery is empty/);
  });

  it('a gallery failure is an error with Retry', async () => {
    api.gallery.mockRejectedValueOnce(new Error('down'));
    await mount('gallery');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Couldn't load the gallery/);
    await click(btn('Retry'));
    expect(cards()).toHaveLength(24);
  });
});

describe('a Digby Kids account', () => {
  it('sees only "Shared with me", can only start chats, and never loads the gallery', async () => {
    api.list.mockResolvedValue({ mine: [], shared: [card('k1', { isOwner: false, canEdit: false, owner: { id: 'p', name: 'Mum' }, visibility: 'shared' })], limit: 50 });
    await mount('gallery', true);
    expect(cards()).toEqual(['k1']);
    expect(api.gallery).not.toHaveBeenCalled();
    expect(btn('New assistant')).toBeUndefined();
    expect(btn('Duplicate Assistant k1')).toBeUndefined();
    expect(btn('Edit Assistant k1')).toBeUndefined();
    await click(btn('Start a chat with Assistant k1'));
    expect(api.startChat).toHaveBeenCalledWith('k1');
    await rerender('shared', true);
    expect(cards()).toEqual(['k1']);
  });
});

describe('keyboard and aria', () => {
  it('every card action is a named button; lists are labelled', async () => {
    await mount('mine');
    expect(host.querySelector('ul[aria-label="My assistants"]')).not.toBeNull();
    for (const label of ['Start a chat with Assistant m1', 'Edit Assistant m1', 'Share Assistant m1', 'Duplicate Assistant m1', 'Delete Assistant m1']) {
      const b = btn(label);
      expect(b, label).toBeDefined();
      expect(b!.tagName).toBe('BUTTON');
      expect(b!.getAttribute('type')).toBe('button');
    }
    const li = host.querySelector('[data-assistant-card="m1"]')!;
    expect(document.getElementById(li.getAttribute('aria-labelledby')!)?.textContent).toBe('Assistant m1');
  });
});
