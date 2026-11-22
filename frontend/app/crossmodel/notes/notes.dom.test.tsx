// @vitest-environment jsdom
/**
 * CHAT-15 — the Notes workspace rendered into a real DOM against a mocked API.
 *
 * Pins:
 *  - the LIST: loading → notes (pinned first, "By Digby", "In 2 chats"),
 *    search (debounced, sent as ?q=), the Pinned / Archived filters, the
 *    empty state with "New note", the no-match line, the error state + retry;
 *  - New note creates one and opens it; ?note= opens a note directly;
 *  - the EDITOR: Write / Preview (the chat's markdown renderer); AUTOSAVE
 *    after the quiet period, naming the version it edited, with the status
 *    line; a stale save (409) shows the conflict banner — "Load the newer
 *    version" adopts the server's note, "Keep mine" saves over it;
 *  - REVISIONS: the history lists who changed what, shows the diff against
 *    the version before, and Restore restores it;
 *  - ATTACH from the note: pick a chat → attached;
 *  - an fr-CA render (the real LocaleProvider with the French catalog).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), get: vi.fn(), update: vi.fn(), remove: vi.fn(), revisions: vi.fn(), revision: vi.fn(),
  restore: vi.fn(), undo: vi.fn(), chatNotes: vi.fn(), attach: vi.fn(), detach: vi.fn(),
}));
vi.mock('@/lib/api/notes', async (orig) => ({ ...(await orig<typeof import('@/lib/api/notes')>()), notesApi: api }));
const chatsApi = vi.hoisted(() => ({ listChats: vi.fn() }));
vi.mock('@/lib/api/crossmodel', () => ({ crossModelApi: chatsApi }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useServerInsertedHTML: () => {} }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { NotesView } from './NotesView';
import { AUTOSAVE_MS } from './NoteEditor';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { NoteDetail, NoteSummary, NotesList } from '@/lib/api/notes';

const NOW = new Date().toISOString();
const summary = (over: Partial<NoteSummary> = {}): NoteSummary => ({
  id: 'n1', title: 'Groceries', folder: null, tags: [], pinned: false, archived: false, version: 1, createdVia: 'user',
  excerpt: 'eggs milk', bodyChars: 12, attachedChatCount: 0, createdAt: NOW, updatedAt: NOW, ...over,
});
const detail = (over: Partial<NoteDetail> = {}): NoteDetail => ({ ...summary(), body: '- eggs\n- milk', attachedChats: [], ...over });
const LIMITS = { titleMax: 200, bodyMax: 100_000, tagsMax: 12, folderMax: 80, attachmentsPerChat: 5 };
const listOf = (notes: NoteSummary[], over: Partial<NotesList> = {}): NotesList => ({ notes, folders: [], tags: [], total: notes.length, limits: LIMITS, ...over });

let host: HTMLDivElement;
let root: Root;
async function flush() { await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); }); }
async function mount(el: React.ReactElement, locale?: 'fr-CA') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(locale ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el) : el); });
  await flush();
}
const q = (sel: string) => document.querySelector(sel);
const qa = (sel: string) => Array.from(document.querySelectorAll(sel));
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
async function type(el: Element | null, value: string) {
  if (!el) throw new Error('input not found');
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
  await flush();
}
async function advance(ms: number) {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/notes');
  api.list.mockResolvedValue(listOf([summary({ id: 'n2', title: 'Trip', pinned: true, createdVia: 'assistant', attachedChatCount: 2 }), summary()]));
  api.get.mockImplementation(async (id: string) => detail({ id, title: id === 'n2' ? 'Trip' : 'Groceries' }));
  api.revisions.mockResolvedValue({ current: 1, revisions: [] });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('the notes list', () => {
  it('loading → the notes, pinned first, with their badges', async () => {
    let resolve!: (v: unknown) => void;
    api.list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount(createElement(NotesView));
    expect(q('[data-notes-loading]')).not.toBeNull();
    await act(async () => { resolve(listOf([summary({ id: 'n2', title: 'Trip', pinned: true, createdVia: 'assistant', attachedChatCount: 2 }), summary()])); });
    await flush();
    const rows = qa('[data-note-row]');
    expect(rows.map((r) => r.getAttribute('data-note-row'))).toEqual(['n2', 'n1']);
    expect(rows[0].textContent).toContain('By Digby');
    expect(rows[0].textContent).toContain('In 2 chats');
    expect(rows[0].querySelector('[aria-label="Pinned"]')).not.toBeNull();
  });

  it('search is debounced and sent as q; the filters ask for pinned / archived', async () => {
    vi.useFakeTimers();
    await mount(createElement(NotesView));
    await type(q('[data-notes-search]'), 'ferry');
    expect(api.list).toHaveBeenCalledTimes(1);
    await advance(300);
    expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'ferry' }));
    api.list.mockResolvedValueOnce(listOf([]));
    await click(q('[data-notes-filter="archived"]'));
    expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ archived: true, pinned: false }));
    expect(q('[data-notes-nomatch]')?.textContent).toContain('No notes match “ferry”.');
    await click(q('[data-notes-filter="pinned"]'));
    expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ pinned: true, archived: false }));
  });

  it('the empty state offers New note, which creates one and opens it', async () => {
    api.list.mockResolvedValue(listOf([]));
    api.create.mockResolvedValue(detail({ id: 'new1', title: 'Untitled note', body: '' }));
    api.get.mockResolvedValue(detail({ id: 'new1', title: 'Untitled note', body: '' }));
    await mount(createElement(NotesView));
    expect(q('[data-notes-empty]')?.textContent).toContain('No notes yet');
    const btn = q('[data-notes-empty] button');
    await click(btn);
    expect(api.create).toHaveBeenCalledWith({ title: 'Untitled note', body: '' });
    expect(window.location.search).toBe('?note=new1');
    expect((q('[data-note-title]') as HTMLInputElement).value).toBe('Untitled note');
  });

  it('an error shows the load-error state, and Retry reloads', async () => {
    api.list.mockRejectedValueOnce(new Error('down'));
    await mount(createElement(NotesView));
    expect(q('[role="alert"]')?.textContent).toContain('Couldn’t load your notes.');
    await click(Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Retry'));
    expect(qa('[data-note-row]')).toHaveLength(2);
  });
});

describe('the editor — autosave, preview, conflicts', () => {
  it('?note= opens the note; Preview renders the markdown', async () => {
    window.history.replaceState(null, '', '/notes?note=n1');
    await mount(createElement(NotesView));
    expect((q('[data-note-body]') as HTMLTextAreaElement).value).toBe('- eggs\n- milk');
    await click(q('[data-note-mode="preview"]'));
    expect(q('[data-note-preview] li')?.textContent).toBe('eggs');
  });

  it('saves after the quiet period, naming the version it edited, and says so', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/notes?note=n1');
    api.update.mockResolvedValue(detail({ body: '- eggs\n- milk\n- jam', version: 2 }));
    await mount(createElement(NotesView));
    await type(q('[data-note-body]'), '- eggs\n- milk\n- jam');
    expect(q('[data-note-save-state]')?.getAttribute('data-note-save-state')).toBe('dirty');
    expect(q('[data-note-save-state]')?.textContent).toBe('Unsaved changes');
    await advance(AUTOSAVE_MS - 100);
    expect(api.update).not.toHaveBeenCalled();
    await advance(200);
    expect(api.update).toHaveBeenCalledWith('n1', { expectedVersion: 1, body: '- eggs\n- milk\n- jam' });
    expect(q('[data-note-save-state]')?.textContent).toBe('Saved');
    // the next save names the NEW version
    api.update.mockResolvedValue(detail({ body: 'x', version: 2 }));
    await type(q('[data-note-body]'), 'x');
    await advance(AUTOSAVE_MS + 10);
    expect(api.update).toHaveBeenLastCalledWith('n1', { expectedVersion: 2, body: 'x' });
  });

  it('a stale save shows the conflict banner; "Load the newer version" adopts the server note', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/notes?note=n1');
    const current = detail({ body: '- eggs\n- oat milk', version: 3 });
    api.update.mockRejectedValueOnce({ response: { status: 409, data: { code: 'note_conflict', current } } });
    await mount(createElement(NotesView));
    await type(q('[data-note-body]'), 'mine');
    await advance(AUTOSAVE_MS + 10);
    expect(q('[data-note-conflict]')?.textContent).toContain('This note changed somewhere else');
    await click(Array.from(document.querySelectorAll('[data-note-conflict] button')).find((b) => b.textContent === 'Load the newer version'));
    expect((q('[data-note-body]') as HTMLTextAreaElement).value).toBe('- eggs\n- oat milk');
    expect(q('[data-note-conflict]')).toBeNull();
  });

  it('"Keep mine" saves over the newer version (naming it)', async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/notes?note=n1');
    const current = detail({ body: 'theirs', version: 3 });
    api.update.mockRejectedValueOnce({ response: { status: 409, data: { code: 'note_conflict', current } } }).mockResolvedValueOnce(detail({ body: 'mine', version: 4 }));
    await mount(createElement(NotesView));
    await type(q('[data-note-body]'), 'mine');
    await advance(AUTOSAVE_MS + 10);
    await click(Array.from(document.querySelectorAll('[data-note-conflict] button')).find((b) => b.textContent === 'Keep mine'));
    expect(api.update).toHaveBeenLastCalledWith('n1', { expectedVersion: 3, body: 'mine' });
    expect(q('[data-note-save-state]')?.textContent).toBe('Saved');
  });
});

describe('revisions and attach', () => {
  it('the history shows who changed what, the diff, and restores a version', async () => {
    window.history.replaceState(null, '', '/notes?note=n1');
    api.get.mockResolvedValue(detail({ version: 3, body: '- eggs\n- oat milk' }));
    api.revisions.mockResolvedValue({ current: 3, revisions: [
      { id: 'r3', version: 3, source: 'assistant', summary: '1 change, +1 −1', chatId: 'c1', title: 'Groceries', bodyChars: 16, createdAt: NOW },
      { id: 'r2', version: 2, source: 'user', summary: 'Edited', chatId: null, title: 'Groceries', bodyChars: 12, createdAt: NOW },
    ] });
    api.revision.mockImplementation(async (_id: string, rev: string) => rev === 'r3'
      ? { id: 'r3', version: 3, source: 'assistant', summary: '1 change, +1 −1', chatId: 'c1', title: 'Groceries', bodyChars: 16, createdAt: NOW, body: '- eggs\n- oat milk', previous: { version: 2, title: 'Groceries', body: '- eggs\n- milk' } }
      : { id: 'r2', version: 2, source: 'user', summary: 'Edited', chatId: null, title: 'Groceries', bodyChars: 12, createdAt: NOW, body: '- eggs\n- milk', previous: null });
    api.restore.mockResolvedValue(detail({ version: 4, body: '- eggs\n- milk' }));
    await mount(createElement(NotesView));
    await click(q('[data-note-history-toggle]'));
    expect(q('[data-revision="3"]')?.textContent).toContain('Digby edited');
    expect(q('[data-revision="2"]')?.textContent).toContain('You edited');
    expect(q('[data-revision-diff]')?.textContent).toContain('− - milk');
    expect(q('[data-revision-diff]')?.textContent).toContain('+ - oat milk');
    expect((q('[data-revision-restore]') as HTMLButtonElement).disabled).toBe(true); // the current version
    await click(q('[data-revision="2"]'));
    await click(q('[data-revision-restore]'));
    expect(api.restore).toHaveBeenCalledWith('n1', 'r2', 3);
    expect((q('[data-note-body]') as HTMLTextAreaElement).value).toBe('- eggs\n- milk');
    expect(mockToast.success).toHaveBeenCalledWith('Restored version 2');
  });

  it('attaches the note to a chat from the note', async () => {
    window.history.replaceState(null, '', '/notes?note=n1');
    chatsApi.listChats.mockResolvedValue({ chats: [{ id: 'c1', title: 'Trip planning' }, { id: 'sup', title: 'Fleet', isSupervisor: true }] });
    api.attach.mockResolvedValue({ role: 'owner', notes: [summary()], max: 5 });
    await mount(createElement(NotesView));
    expect(document.body.textContent).toContain('Not attached to any chat yet.');
    api.get.mockResolvedValue(detail({ attachedChats: [{ chatId: 'c1', title: 'Trip planning' }] }));
    await click(q('[data-note-attach]'));
    expect(q('[data-attach-chat="sup"]')).toBeNull(); // supervisor lanes are not offered
    await click(q('[data-attach-chat="c1"]'));
    expect(api.attach).toHaveBeenCalledWith('c1', 'n1');
    expect(mockToast.success).toHaveBeenCalledWith('Attached to Trip planning');
  });
});

describe('fr-CA', () => {
  it('renders the workspace in Canadian French', async () => {
    window.history.replaceState(null, '', '/notes?note=n1');
    await mount(createElement(NotesView), 'fr-CA');
    expect((q('[data-notes-search]') as HTMLInputElement).placeholder).toBe('Rechercher dans les notes');
    expect(q('[data-notes-new]')?.textContent).toContain('Nouvelle note');
    expect(q('[data-notes-filter="pinned"]')?.textContent).toBe('Épinglées');
    expect(qa('[data-note-row]')[0].textContent).toContain('Par Digby');
    expect(qa('[data-note-row]')[0].textContent).toContain('Dans 2 discussions');
    expect(q('[data-note-mode="write"]')?.textContent).toBe('Écrire');
    expect(q('[data-note-save-state]')?.textContent).toBe('Enregistrée');
    expect(document.body.textContent).toContain('Jointe à aucune discussion pour l’instant.');
  });
});
