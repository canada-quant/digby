// @vitest-environment jsdom
/**
 * CHAT-15 — attaching notes from the chat: the composer's "attach a note"
 * picker, the attached-notes bar above the composer (one shared store), and
 * the chat card for one of Digby's note edits (diff + Undo).
 *
 * Pins:
 *  - the picker lists your notes (searchable), shows what is attached, and a
 *    tap attaches / detaches — the count badge and the bar follow at once;
 *  - at the chat's cap the other notes are disabled and the limit is said;
 *  - a ghost chat's picker says Digby saves note changes only on confirm;
 *  - the bar opens a note and detaches it; a shared chat's member (reader)
 *    sees the chips without × and gets no picker;
 *  - the edit card shows the change, links to the note, and Undo calls the
 *    API with the edit's version; a failed undo says why;
 *  - fr-CA renders the picker in French.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), get: vi.fn(), update: vi.fn(), remove: vi.fn(), revisions: vi.fn(), revision: vi.fn(),
  restore: vi.fn(), undo: vi.fn(), chatNotes: vi.fn(), chatNote: vi.fn(), attach: vi.fn(), detach: vi.fn(),
}));
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
vi.mock('@/lib/api/notes', async (orig) => ({ ...(await orig<typeof import('@/lib/api/notes')>()), notesApi: api }));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useServerInsertedHTML: () => {} }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children) }));

import { AttachNoteButton } from './AttachNoteButton';
import { AttachedNotesBar } from './AttachedNotesBar';
import { NoteEditCard } from './NoteEditCard';
import { __resetChatNotesStore } from '@/lib/notes/chat-notes-store';
import { parseNoteEditResult } from '@/lib/note-edit';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { NoteSummary } from '@/lib/api/notes';

const NOW = new Date().toISOString();
const note = (id: string, title: string, over: Partial<NoteSummary> = {}): NoteSummary => ({
  id, title, folder: null, tags: [], pinned: false, archived: false, version: 1, createdVia: 'user', excerpt: `${title} text`, bodyChars: 10,
  attachedChatCount: 0, createdAt: NOW, updatedAt: NOW, ...over,
});
const CHAT = 'chat-1';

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
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
}
const composer = (ghost = false) => createElement('div', null, createElement(AttachedNotesBar, { chatId: CHAT }), createElement(AttachNoteButton, { chatId: CHAT, ghost }));

beforeEach(() => {
  vi.clearAllMocks();
  __resetChatNotesStore();
  api.chatNotes.mockResolvedValue({ role: 'owner', notes: [], max: 5 });
  api.list.mockResolvedValue({ notes: [note('n1', 'Groceries'), note('n2', 'Packing list')], folders: [], tags: [], total: 2, limits: {} });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('the attach-a-note picker', () => {
  it('lists your notes, and a tap attaches one — the badge and the bar follow', async () => {
    api.attach.mockResolvedValue({ role: 'owner', notes: [note('n2', 'Packing list')], max: 5 });
    await mount(composer());
    expect(q('[data-attached-notes]')).toBeNull();
    await click(q('[data-attach-note]'));
    expect(q('[role="dialog"]')?.textContent).toContain('Notes in this chat');
    expect(q('[data-note-option="n1"]')?.textContent).toContain('Groceries');
    await click(q('[data-note-option="n2"]'));
    expect(api.attach).toHaveBeenCalledWith(CHAT, 'n2');
    expect(q('[data-note-option="n2"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-attach-note]')?.textContent).toBe('1');
    expect(q('[data-attached-notes]')?.textContent).toContain('Packing list');
  });

  it('tapping an attached note detaches it', async () => {
    api.chatNotes.mockResolvedValue({ role: 'owner', notes: [note('n1', 'Groceries')], max: 5 });
    api.detach.mockResolvedValue({ role: 'owner', notes: [], max: 5 });
    await mount(composer());
    await click(q('[data-attach-note]'));
    await click(q('[data-note-option="n1"]'));
    expect(api.detach).toHaveBeenCalledWith(CHAT, 'n1');
    expect(q('[data-attached-notes]')).toBeNull();
  });

  it('at the cap, the other notes are disabled and the limit is said', async () => {
    api.chatNotes.mockResolvedValue({ role: 'owner', notes: [note('n1', 'Groceries')], max: 1 });
    await mount(composer());
    await click(q('[data-attach-note]'));
    expect((q('[data-note-option="n2"]') as HTMLButtonElement).disabled).toBe(true);
    expect((q('[data-note-option="n1"]') as HTMLButtonElement).disabled).toBe(false);
    expect(q('[role="dialog"]')?.textContent).toContain('This chat holds at most 1 notes.');
  });

  it('search re-queries your notes; a ghost chat says changes wait for your confirm', async () => {
    await mount(composer(true));
    await click(q('[data-attach-note]'));
    expect(q('[role="dialog"]')?.textContent).toContain('saves a change only when you confirm it');
    const input = q('[role="dialog"] input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    api.list.mockResolvedValueOnce({ notes: [], folders: [], tags: [], total: 0, limits: {} });
    await act(async () => { setter.call(input, 'zzz'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
    await flush();
    expect(api.list).toHaveBeenLastCalledWith({ q: 'zzz', limit: 30 });
    expect(q('[role="dialog"]')?.textContent).toContain('No notes match.');
  });
});

describe('the attached-notes bar', () => {
  it('opens a note and detaches it', async () => {
    api.chatNotes.mockResolvedValue({ role: 'owner', notes: [note('n1', 'Groceries')], max: 5 });
    api.detach.mockResolvedValue({ role: 'owner', notes: [], max: 5 });
    await mount(composer());
    expect(q('[data-attached-notes] a')?.getAttribute('href')).toBe('/notes?note=n1');
    await click(q('[data-attached-notes] button[aria-label="Detach Groceries"]'));
    expect(api.detach).toHaveBeenCalledWith(CHAT, 'n1');
    expect(q('[data-attached-notes]')).toBeNull();
  });

  it('a shared chat\'s member sees the notes read-only (a preview, no ×) and gets no picker', async () => {
    api.chatNotes.mockResolvedValue({ role: 'reader', notes: [note('n1', 'Agenda')], max: 5 });
    api.chatNote.mockResolvedValue({ ...note('n1', 'Agenda'), body: '1. **Budget**', attachedChats: [] });
    await mount(composer());
    expect(q('[data-attached-notes]')?.textContent).toContain('Agenda');
    expect(q('[data-attached-notes] button[aria-label="Detach Agenda"]')).toBeNull();
    expect(q('[data-attached-notes] a')).toBeNull();
    expect(q('[data-attach-note]')).toBeNull();
    await click(q('[data-note-preview-open]'));
    expect(api.chatNote).toHaveBeenCalledWith(CHAT, 'n1');
    expect(q('[data-note-preview-dialog]')?.textContent).toContain('Budget');
    expect(document.body.textContent).toContain('You can read it; only they can change it.');
  });
});

describe('the note edit card', () => {
  const ID = '0a0a0a0a-0000-4000-8000-000000000001';
  const edit = parseNoteEditResult([
    `Edited note "Groceries" · id ${ID} · now version 4 (1 change, +1 −1). Saved as a revision — the user can undo it from this chat or the note's history.`,
    '--- Groceries', '+++ Groceries', '@@ change 1 · line 2 @@', '-- milk', '+- oat milk',
  ].join('\n'))!;

  it('shows the change and the link, and Undo calls the API with the edit\'s version', async () => {
    api.undo.mockResolvedValue({});
    await mount(createElement(NoteEditCard, { edit }));
    const card = q('[data-note-edit-card]')!;
    expect(card.textContent).toContain('Edited Groceries');
    expect(card.textContent).toContain('Change 1 · line 2');
    expect(card.textContent).toContain('− - milk');
    expect(card.textContent).toContain('+ - oat milk');
    expect(card.querySelector('a')?.getAttribute('href')).toBe(`/notes?note=${ID}`);
    await click(q('[data-note-undo]'));
    expect(api.undo).toHaveBeenCalledWith(ID, 4);
    expect(q('[data-note-undo]')?.textContent).toContain('Undone');
    expect((q('[data-note-undo]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a failed undo (the note moved on) says to use the history', async () => {
    api.undo.mockRejectedValue({ response: { status: 409 } });
    await mount(createElement(NoteEditCard, { edit }));
    await click(q('[data-note-undo]'));
    expect(q('[data-note-edit-card] [role="alert"]')?.textContent).toContain('Restore an earlier version from its history');
  });
});

describe('fr-CA', () => {
  it('renders the picker and the card in Canadian French', async () => {
    api.chatNotes.mockResolvedValue({ role: 'owner', notes: [note('n1', 'Épicerie')], max: 5 });
    await mount(composer(), 'fr-CA');
    expect(q('[data-attach-note]')?.getAttribute('aria-label')).toBe('Joindre une note');
    expect(q('[data-attached-notes] button')?.getAttribute('aria-label')).toBe('Retirer Épicerie');
    await click(q('[data-attach-note]'));
    expect(q('[role="dialog"]')?.textContent).toContain('Notes de cette discussion');
    expect(q('[role="dialog"]')?.textContent).toContain('Ouvrir Notes');
  });
});
