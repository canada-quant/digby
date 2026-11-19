// @vitest-environment jsdom
/**
 * CHAT-11 — the assistant BUILDER rendered into a real DOM against a mocked
 * assistants API. Pins: field-level validation before a round trip; the LIVE
 * PREVIEW follows the name, description, avatar, starters and tools; the MODEL
 * field exists only for an admin (and a non-admin's request never carries
 * `model`); knowledge is pickable only by the owner; the tool narrowing
 * toggle; create vs. edit calls; the server's refusal stays in the form.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/api/assistants', async (orig) => {
  const real = await orig<typeof import('@/lib/api/assistants')>();
  return { ...real, assistantsApi: { ...real.assistantsApi, ...api } };
});

import { AssistantBuilder } from './AssistantBuilder';
import type { Assistant, AssistantBuilderMeta } from '@/lib/api/assistants';

const META = (over: Partial<AssistantBuilderMeta> = {}): AssistantBuilderMeta => ({
  limits: { maxPerUser: 50, nameMax: 80, descriptionMax: 300, instructionsMax: 8000, startersMax: 4, starterMax: 200, knowledgeMax: 20, emojiMax: 16 },
  toolGroups: [
    { id: 'web', label: 'Web search', description: 'Search the web.' },
    { id: 'memory', label: 'Memory and knowledge base', description: 'Remember facts.' },
  ],
  isAdmin: false,
  documents: [
    { id: 'd1', name: 'Brand book.pdf', mimeType: 'pdf', status: 'ready' },
    { id: 'd2', name: 'Tone notes', mimeType: 'pasted', status: 'ready' },
  ],
  workspaces: [{ id: 'w1', name: 'Acme', personal: false }],
  ...over,
});
const SAVED = (over: Partial<Assistant> = {}): Assistant => ({
  id: 'a1', name: 'Brand writer', description: '', emoji: '✨', instructions: '', starters: [], visibility: 'private',
  knowledgeCount: 0, toolGroups: null, owner: { id: 'u1', name: 'You' }, isOwner: true, canEdit: true, updatedAt: '', createdAt: '', ...over,
});

let host: HTMLDivElement;
let root: Root;
const onSaved = vi.fn();
const onCancel = vi.fn();

async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function mount(meta: AssistantBuilderMeta, initial?: Assistant) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(AssistantBuilder, { meta, initial, onSaved, onCancel })); });
  await flush();
}
const form = () => host.querySelector('form')!;
const byLabel = (label: string) => {
  const l = Array.from(host.querySelectorAll('label')).find((x) => x.textContent?.trim() === label)!;
  return document.getElementById(l.htmlFor) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
};
async function fill(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function select(el: HTMLSelectElement, value: string) {
  await act(async () => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
}
async function submit() {
  await act(async () => { form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}
const preview = () => host.querySelector('[data-assistant-preview]')!;

beforeEach(() => {
  vi.clearAllMocks();
  api.create.mockImplementation(async (body: any) => SAVED({ ...body, id: 'new-1' }));
  api.update.mockImplementation(async (id: string, body: any) => SAVED({ ...body, id }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('AssistantBuilder', () => {
  it('validates before a round trip: a missing name is announced on the field and nothing is sent', async () => {
    await mount(META());
    await submit();
    const name = byLabel('Name');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Give the assistant a name/);
    expect(api.create).not.toHaveBeenCalled();
  });

  it('the LIVE PREVIEW follows the name, description, avatar, starters and tools', async () => {
    await mount(META());
    expect(preview().querySelector('[data-preview-name]')?.textContent).toBe('Your assistant');
    await fill(byLabel('Name') as HTMLInputElement, 'Brand writer');
    await fill(byLabel('Description') as HTMLTextAreaElement, 'Writes in our voice');
    await fill(byLabel('Starter 1') as HTMLInputElement, 'Draft a launch post');
    await fill(byLabel('Starter 2') as HTMLInputElement, 'Tighten this paragraph');
    await click(host.querySelector('[aria-label="Avatar 🧭"]'));
    expect(preview().querySelector('[data-preview-name]')?.textContent).toBe('Brand writer');
    expect(preview().querySelector('[data-preview-description]')?.textContent).toBe('Writes in our voice');
    expect(Array.from(preview().querySelectorAll('[data-preview-starter]')).map((s) => s.textContent)).toEqual(['Draft a launch post', 'Tighten this paragraph']);
    expect(preview().textContent).toContain('🧭');
    expect(preview().querySelector('[data-preview-tools]')?.textContent).toBe('All tools');
    await click(Array.from(host.querySelectorAll('input[type="radio"]')).find((r) => r.parentElement?.textContent?.includes('Only the tools I pick')));
    expect(preview().querySelector('[data-preview-tools]')?.textContent).toBe('Basics only');
    await click(Array.from(host.querySelectorAll('input[type="checkbox"]')).find((c) => c.parentElement?.textContent?.includes('Web search')));
    expect(preview().querySelector('[data-preview-tools]')?.textContent).toBe('Web search');
  });

  it('NON-ADMIN: no model field anywhere, and the request carries no `model`', async () => {
    await mount(META({ isAdmin: false }));
    expect(host.querySelector('[data-admin-model-field]')).toBeNull();
    expect(host.textContent).not.toMatch(/Instance default/);
    await fill(byLabel('Name') as HTMLInputElement, 'Brand writer');
    await click(Array.from(host.querySelectorAll('label')).find((l) => l.textContent?.includes('Brand book.pdf'))?.querySelector('input'));
    await submit();
    expect(api.create).toHaveBeenCalledTimes(1);
    const body = api.create.mock.calls[0][0];
    expect('model' in body).toBe(false);
    expect(body).toMatchObject({ name: 'Brand writer', knowledgeDocumentIds: ['d1'], toolGroups: null, visibility: 'private' });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-1' }), true);
  });

  it('ADMIN: the model field is shown (instance default + offered models) and the pick is sent', async () => {
    await mount(META({ isAdmin: true, models: [{ spec: 'kimi-k3', name: 'Kimi K3', source: 'builtin', vision: false }] }));
    const field = host.querySelector('[data-admin-model-field]');
    expect(field).not.toBeNull();
    const sel = field!.querySelector('select') as HTMLSelectElement;
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['Instance default', 'Kimi K3']);
    await fill(byLabel('Name') as HTMLInputElement, 'Lab');
    await select(sel, 'kimi-k3');
    await submit();
    expect(api.create.mock.calls[0][0].model).toBe('kimi-k3');
  });

  it('editing as a NON-OWNER admin: knowledge is read-only (a count), not sent; a save PATCHes', async () => {
    await mount(META({ isAdmin: true }), SAVED({ id: 'a9', name: 'Their assistant', isOwner: false, knowledgeCount: 3, owner: { id: 'u2', name: 'Bob' } }));
    expect(host.textContent).toMatch(/3 documents from the owner's knowledge base\. Only the owner can change them/);
    expect(host.querySelector('[aria-label="Your knowledge-base documents"]')).toBeNull();
    await submit();
    expect(api.update).toHaveBeenCalledWith('a9', expect.not.objectContaining({ knowledgeDocumentIds: expect.anything() }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'a9' }), false);
  });

  it('the server\'s refusal stays in the form (no navigation)', async () => {
    api.create.mockRejectedValue({ response: { status: 400, data: { error: 'You can have up to 50 assistants. Delete one to add another.' } } });
    await mount(META());
    await fill(byLabel('Name') as HTMLInputElement, 'One too many');
    await submit();
    expect(host.textContent).toContain('You can have up to 50 assistants');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('an empty knowledge base explains how to add documents; publishing names the workspace', async () => {
    await mount(META({ documents: [] }));
    expect(host.textContent).toMatch(/Your knowledge base is empty/);
    expect(host.textContent).toMatch(/everyone in Acme can find it in the gallery/);
  });
});
