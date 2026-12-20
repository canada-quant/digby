// @vitest-environment jsdom
/**
 * CHAT-14 i18n — the shared-conversation components render from the `sharing`
 * catalog: in fr-CA the French copy is on screen (typographic rules come from
 * the catalog-parity test), and under the en-XA pseudo-locale EVERY visible
 * text run and user-facing attribute is bracketed — an English string that
 * skipped the catalog fails here by name. People's names and emails are data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act, type ReactElement } from 'react';

const api = vi.hoisted(() => ({
  people: vi.fn(),
  sharedWithMe: vi.fn(),
  presence: vi.fn(async () => []),
}));
vi.mock('@/lib/api/shared-chats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/shared-chats')>();
  return { ...actual, sharedChatsApi: api };
});
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(), useServerInsertedHTML: vi.fn() }));

import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { AnyLocale } from '@/lib/i18n/config';
import { ChatPeopleSection } from './ChatPeopleSection';
import { ChatPresence } from './ChatPresence';
import { SharedViewerComposer } from './SharedViewerComposer';
import { SharedWithYouSection } from './SharedWithYouSection';
import { MessageAuthor } from './MessageAuthor';
import { patchChatRoomState, clearChatRoomState } from '@/lib/chat-room';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const DATA = ['Olivia Owner', 'Ana Lopez', 'Ben Ng', 'Lisbon trip', 'ana@example.com', 'ben@example.com'];
/** Avatar initials are data too (a whole text run, never part of a sentence). */
const INITIALS = ['OO', 'AL', 'BN'];

let host: HTMLDivElement;
let root: Root;
async function mount(el: ReactElement, locale: AnyLocale) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** Visible text runs + user-facing attributes that still carry English words outside ⟦…⟧. */
function unlocalized(node: HTMLElement): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n.textContent ?? '');
  for (const el of node.querySelectorAll('[title],[aria-label],[placeholder],option')) {
    for (const a of ['title', 'aria-label', 'placeholder']) if (el.getAttribute(a)) out.push(el.getAttribute(a)!);
  }
  return out
    .map((s) => s.replace(/⟦[^⟧]*⟧/g, ''))
    .map((s) => DATA.reduce((acc, d) => acc.split(d).join(''), s))
    .map((s) => s.trim())
    .filter((s) => !INITIALS.includes(s))
    .filter((s) => /[A-Za-z]{2,}/.test(s));
}

const PEOPLE = {
  chatId: 'chat-1', viewerRole: 'owner', canManage: true, block: null, limits: { membersMax: 25 },
  owner: { userId: 'olivia', name: 'Olivia Owner', initials: 'OO', avatar: null },
  members: [
    { userId: 'ana', name: 'Ana Lopez', initials: 'AL', avatar: null, email: 'ana@example.com', role: 'participant', status: 'active', invitedAt: '', acceptedAt: '' },
    { userId: 'ben', name: 'Ben Ng', initials: 'BN', avatar: null, email: 'ben@example.com', role: 'viewer', status: 'pending', invitedAt: '', acceptedAt: null },
  ],
  settings: { participantsUseOwnerTools: false },
};
const ITEM = { chatId: 'chat-9', title: 'Lisbon trip', owner: PEOPLE.owner, role: 'viewer', status: 'pending', invitedAt: '', updatedAt: '' };

const SURFACES: Array<{ name: string; el: () => ReactElement; fr: string[] }> = [
  { name: 'People section (owner)', el: () => createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }), fr: ['Personnes', 'Courriel ou nom d’utilisateur', 'Inviter', 'Dans cette discussion', 'En attente', 'Permettre aux participants d’utiliser mes applications connectées'] },
  { name: 'Shared with you', el: () => createElement(SharedWithYouSection, { onOpenChat: () => {} }), fr: ['Partagées avec vous', 'Olivia Owner vous invite à suivre la discussion', 'Accepter', 'Refuser', 'Lecture seule'] },
  { name: 'Header presence', el: () => createElement(ChatPresence, { chatId: 'chat-1', viewerId: 'olivia', onOpenPeople: () => {} }), fr: ['Ana Lopez écrit…'] },
  { name: 'Viewer composer', el: () => createElement(SharedViewerComposer, { ownerName: 'Olivia Owner' }), fr: ['Vous êtes lecteur', 'Demandez à Olivia Owner de vous nommer participant.'] },
  { name: 'Message author', el: () => createElement(MessageAuthor, { authorId: 'olivia', authorName: 'Olivia Owner', viewerId: 'olivia' }), fr: ['Vous'] },
];

beforeEach(() => {
  api.people.mockResolvedValue(PEOPLE);
  api.sharedWithMe.mockResolvedValue({ invites: [ITEM], chats: [{ ...ITEM, chatId: 'chat-8', status: 'active' }] });
  patchChatRoomState('chat-1', { role: 'owner', viewers: [
    { userId: 'olivia', name: 'Olivia Owner', state: 'viewing', until: Date.now() + 30_000 },
    { userId: 'ana', name: 'Ana Lopez', state: 'typing', until: Date.now() + 30_000, typingUntil: Date.now() + 5_000 },
  ] });
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  clearChatRoomState('chat-1');
});

describe.each(SURFACES)('$name', ({ el, fr }) => {
  it('renders French under fr-CA', async () => {
    await mount(el(), 'fr-CA');
    const text = host.textContent ?? '';
    const attrs = [...host.querySelectorAll('[aria-label],[placeholder],[title]')].map((n) => `${n.getAttribute('aria-label') ?? ''} ${n.getAttribute('placeholder') ?? ''} ${n.getAttribute('title') ?? ''}`).join(' ');
    for (const f of fr) expect(`${text} ${attrs}`).toContain(f);
  });

  it('every visible string comes from a catalog (en-XA pseudo-locale)', async () => {
    await mount(el(), 'en-XA' as AnyLocale);
    expect(unlocalized(host)).toEqual([]);
  });
});
