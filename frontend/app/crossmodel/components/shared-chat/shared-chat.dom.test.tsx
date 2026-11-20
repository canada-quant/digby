// @vitest-environment jsdom
/**
 * CHAT-14 — live shared conversations, RENDERED (jsdom, real React).
 *
 *  - The share dialog's People section: loading → the people list (owner,
 *    active members, pending invites), invite by email or username with a
 *    role, role change, remove, the warned "connected apps" toggle (confirm
 *    first), the error state with Retry, a blocked chat (ghost / agent) saying
 *    why, and a MEMBER's read-only view with Leave.
 *  - Presence and typing in the chat header (from the live room's store).
 *  - The viewer's composer: disabled, with the reason (and the removed notice).
 *  - The sidebar's "Shared with you" group: invitations with Accept / Decline,
 *    shared chats (open, view-only marker, leave), hidden while empty, and a
 *    refresh on the page's `chat.shared` push.
 *  - Source pins: CodeSessionView swaps the composer for viewers and wires the
 *    room; page.tsx mounts the group, the presence and the push.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';
import { readFileSync } from 'fs';
import path from 'path';

const api = vi.hoisted(() => ({
  people: vi.fn(),
  invite: vi.fn(),
  setRole: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  setParticipantsUseOwnerTools: vi.fn(async () => undefined),
  sharedWithMe: vi.fn(),
  accept: vi.fn(async () => ({ role: 'participant' })),
  decline: vi.fn(async () => undefined),
  leave: vi.fn(async () => undefined),
  presence: vi.fn(async () => []),
}));
vi.mock('@/lib/api/shared-chats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/shared-chats')>();
  return { ...actual, sharedChatsApi: api };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

import { ChatPeopleSection } from './ChatPeopleSection';
import { ChatPresence } from './ChatPresence';
import { SharedViewerComposer } from './SharedViewerComposer';
import { SharedWithYouSection, SHARED_CHATS_CHANGED_EVENT } from './SharedWithYouSection';
import { MessageAuthor } from './MessageAuthor';
import { patchChatRoomState, clearChatRoomState } from '@/lib/chat-room';
import type { ChatPeople } from '@/lib/api/shared-chats';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
async function mount(el: ReturnType<typeof createElement>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
  await settle();
}
async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
}
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(select, value); select.dispatchEvent(new Event('change', { bubbles: true })); });
  await settle();
}
const byText = (text: string, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll('button, p, span, h3, h4, li')].find((n) => n.textContent?.trim() === text) as HTMLElement | undefined;

const PEOPLE: ChatPeople = {
  chatId: 'chat-1',
  viewerRole: 'owner',
  owner: { userId: 'olivia', name: 'Olivia Owner', initials: 'OO', avatar: null },
  members: [
    { userId: 'ana', name: 'Ana Lopez', initials: 'AL', avatar: null, email: 'ana@example.com', role: 'participant', status: 'active', invitedAt: '2026-11-20T10:00:00Z', acceptedAt: '2026-11-20T10:05:00Z' },
    { userId: 'ben', name: 'Ben Ng', initials: 'BN', avatar: null, email: 'ben@example.com', role: 'viewer', status: 'pending', invitedAt: '2026-11-20T10:10:00Z', acceptedAt: null },
  ],
  settings: { participantsUseOwnerTools: false },
  block: null,
  canManage: true,
  limits: { membersMax: 25 },
};

beforeEach(() => {
  vi.clearAllMocks();
  api.people.mockResolvedValue(PEOPLE);
  api.invite.mockResolvedValue({ ...PEOPLE.members[1], userId: 'cy', name: 'Cy Park', status: 'pending' });
  api.sharedWithMe.mockResolvedValue({ invites: [], chats: [] });
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  document.body.innerHTML = '';
});

describe('People section (share dialog)', () => {
  it('shows a loading state, then the owner, active members and pending invites', async () => {
    let resolve!: (p: ChatPeople) => void;
    api.people.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' })); });
    expect(host.textContent).toContain('Loading people…');
    await act(async () => { resolve(PEOPLE); });
    await settle();
    const rows = [...host.querySelectorAll('[data-person]')].map((r) => r.getAttribute('data-person'));
    expect(rows).toEqual(['olivia', 'ana', 'ben']);
    expect(host.textContent).toContain('Olivia Owner · You');
    expect(host.textContent).toContain('ana@example.com');
    expect(host.textContent).toContain('Invited');
    expect(host.textContent).toContain('Pending');
  });

  it('invites by email or username with the chosen role', async () => {
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    const input = host.querySelector('input[aria-label="Email or username"]') as HTMLInputElement;
    await type(input, '@cy');
    await choose(host.querySelector('select[aria-label="Role"]') as HTMLSelectElement, 'viewer');
    await click(host.querySelector('form button[type="submit"]'));
    expect(api.invite).toHaveBeenCalledWith('chat-1', '@cy', 'viewer');
    expect(toasts.success).toHaveBeenCalledWith('Invitation sent to Cy Park');
    expect(api.people).toHaveBeenCalledTimes(2); // refreshed after the invite
  });

  it('a refused invite shows the server\'s reason', async () => {
    api.invite.mockRejectedValueOnce({ response: { data: { error: 'No account found with that email or username that you can invite.' } } });
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    await type(host.querySelector('input[aria-label="Email or username"]') as HTMLInputElement, 'kid@example.com');
    await click(host.querySelector('form button[type="submit"]'));
    expect(toasts.error).toHaveBeenCalledWith('No account found with that email or username that you can invite.');
  });

  it('changes a role and removes a person / cancels an invitation', async () => {
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    await choose(host.querySelector('select[aria-label="Role for Ana Lopez"]') as HTMLSelectElement, 'viewer');
    expect(api.setRole).toHaveBeenCalledWith('chat-1', 'ana', 'viewer');
    expect(toasts.success).toHaveBeenCalledWith('Ana Lopez can now only read along');
    await click(host.querySelector('button[aria-label="Remove Ana Lopez"]'));
    expect(api.remove).toHaveBeenCalledWith('chat-1', 'ana');
    await click(host.querySelector('button[aria-label="Cancel the invitation for Ben Ng"]'));
    expect(api.remove).toHaveBeenCalledWith('chat-1', 'ben');
  });

  it('the connected-apps toggle asks first, with a warning', async () => {
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    expect(host.textContent).toContain("Participants' messages can only use web search and the files attached here.");
    await click(host.querySelector('button[role="switch"]'));
    expect(api.setParticipantsUseOwnerTools).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Share your connected apps?');
    expect(document.body.textContent).toContain('every action that needs approval still asks you');
    await click(byText('Turn on'));
    expect(api.setParticipantsUseOwnerTools).toHaveBeenCalledWith('chat-1', true);
    expect(host.textContent).toContain('Anything that needs approval still comes to you.');
  });

  it('an error state offers Retry', async () => {
    api.people.mockRejectedValueOnce(new Error('offline'));
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    expect(host.textContent).toContain("Couldn't load the people in this conversation.");
    await click(byText('Try again', host));
    expect(host.querySelectorAll('[data-person]')).toHaveLength(3);
  });

  it('a ghost or agent chat says why it cannot be shared (no form)', async () => {
    api.people.mockResolvedValueOnce({ ...PEOPLE, members: [], block: 'named_agent' });
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'olivia' }));
    expect(host.textContent).toContain('Chats that belong to an agent stay owner-only for now.');
    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('button[role="switch"]')).toBeNull();
  });

  it('a member sees the people read-only and can leave', async () => {
    const onLeft = vi.fn();
    api.people.mockResolvedValueOnce({ ...PEOPLE, viewerRole: 'participant', canManage: false, members: [{ ...PEOPLE.members[0], email: undefined }] });
    await mount(createElement(ChatPeopleSection, { chatId: 'chat-1', viewerId: 'ana', onLeft }));
    expect(host.textContent).toContain('Only the owner can invite or remove people.');
    expect(host.querySelector('form')).toBeNull();
    expect(host.querySelector('button[aria-label^="Remove"]')).toBeNull();
    expect(host.textContent).toContain('Ana Lopez · You');
    await click(byText('Leave', host) ?? host.querySelector('button.text-destructive'));
    expect(api.leave).toHaveBeenCalledWith('chat-1');
    expect(onLeft).toHaveBeenCalled();
  });
});

describe('presence and typing in the header', () => {
  afterEach(() => { clearChatRoomState('chat-1'); });

  it('renders nothing when nobody else is here', async () => {
    patchChatRoomState('chat-1', { viewers: [{ userId: 'olivia', name: 'Olivia Owner', state: 'viewing', until: Date.now() + 30_000 }] });
    await mount(createElement(ChatPresence, { chatId: 'chat-1', viewerId: 'olivia' }));
    expect(host.querySelector('[data-chat-presence]')).toBeNull();
  });

  it('names who is viewing and who is typing, live from the room store', async () => {
    patchChatRoomState('chat-1', { role: 'owner', viewers: [
      { userId: 'olivia', name: 'Olivia Owner', state: 'viewing', until: Date.now() + 30_000 },
      { userId: 'ana', name: 'Ana Lopez', state: 'viewing', until: Date.now() + 30_000 },
    ] });
    const onOpenPeople = vi.fn();
    await mount(createElement(ChatPresence, { chatId: 'chat-1', viewerId: 'olivia', onOpenPeople }));
    expect(host.textContent).toContain('Ana Lopez is viewing');
    expect(host.querySelector('[data-chat-presence]')?.getAttribute('aria-label')).toBe('2 people in this conversation');
    await act(async () => {
      patchChatRoomState('chat-1', { viewers: [
        { userId: 'ana', name: 'Ana Lopez', state: 'typing', until: Date.now() + 30_000, typingUntil: Date.now() + 5000 },
        { userId: 'ben', name: 'Ben Ng', state: 'viewing', until: Date.now() + 30_000 },
      ] });
    });
    expect(host.textContent).toContain('Ana Lopez is typing…');
    await click(host.querySelector('[data-chat-presence]'));
    expect(onOpenPeople).toHaveBeenCalledWith('owner');
  });
});

describe('the viewer\'s composer', () => {
  it('is disabled with the reason', async () => {
    await mount(createElement(SharedViewerComposer, { ownerName: 'Olivia Owner' }));
    const note = host.querySelector('[data-shared-viewer-composer]')!;
    expect(note.getAttribute('aria-disabled')).toBe('true');
    expect(note.textContent).toContain("You're a viewer");
    expect(note.textContent).toContain('Ask Olivia Owner to make you a participant.');
    expect(host.querySelector('textarea')).toBeNull();
  });

  it('says so when access was removed', async () => {
    await mount(createElement(SharedViewerComposer, { removed: true }));
    expect(host.textContent).toContain('You no longer have access to this conversation.');
  });

  it('message authors: avatar initials + name, "You" for one\'s own', async () => {
    await mount(createElement('div', null,
      createElement(MessageAuthor, { authorId: 'ana', authorName: 'Ana Lopez', viewerId: 'olivia' }),
      createElement(MessageAuthor, { authorId: 'olivia', authorName: 'Olivia Owner', viewerId: 'olivia' })));
    const [ana, mine] = [...host.querySelectorAll('[data-message-author]')];
    expect(ana.textContent).toBe('ALAna Lopez');
    expect(ana.getAttribute('aria-label')).toBe('Message from Ana Lopez');
    expect(mine.textContent).toContain('You');
  });
});

describe('"Shared with you" in the sidebar', () => {
  const item = (over: any = {}) => ({
    chatId: 'chat-9', title: 'Lisbon trip', owner: { userId: 'olivia', name: 'Olivia Owner', initials: 'OO', avatar: null },
    role: 'participant', status: 'pending', invitedAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', ...over,
  });

  it('is hidden while empty', async () => {
    await mount(createElement(SharedWithYouSection, { onOpenChat: vi.fn() }));
    expect(host.querySelector('[data-shared-with-you]')).toBeNull();
  });

  it('lists an invitation; Accept joins and opens the chat', async () => {
    api.sharedWithMe.mockResolvedValueOnce({ invites: [item()], chats: [] }).mockResolvedValue({ invites: [], chats: [item({ status: 'active' })] });
    const onOpenChat = vi.fn();
    await mount(createElement(SharedWithYouSection, { onOpenChat }));
    expect(host.textContent).toContain('Shared with you');
    expect(host.textContent).toContain('Olivia Owner invited you to join');
    await click(byText('Accept', host));
    expect(api.accept).toHaveBeenCalledWith('chat-9');
    expect(toasts.success).toHaveBeenCalledWith('You joined Lisbon trip');
    expect(onOpenChat).toHaveBeenCalledWith('chat-9');
    expect(host.querySelector('[data-shared-chat="chat-9"]')).not.toBeNull();
  });

  it('Decline removes the invitation', async () => {
    api.sharedWithMe.mockResolvedValueOnce({ invites: [item({ role: 'viewer' })], chats: [] }).mockResolvedValue({ invites: [], chats: [] });
    await mount(createElement(SharedWithYouSection, { onOpenChat: vi.fn() }));
    expect(host.textContent).toContain('Olivia Owner invited you to read along');
    await click(byText('Decline', host));
    expect(api.decline).toHaveBeenCalledWith('chat-9');
    expect(host.querySelector('[data-shared-with-you]')).toBeNull();
  });

  it('shared chats open, show a view-only marker, can be left — and refresh on the chat.shared push', async () => {
    api.sharedWithMe.mockResolvedValue({ invites: [], chats: [item({ status: 'active', role: 'viewer' })] });
    const onOpenChat = vi.fn();
    const onLeftChat = vi.fn();
    await mount(createElement(SharedWithYouSection, { onOpenChat, onLeftChat, activeChatId: 'chat-9' }));
    const row = host.querySelector('[data-shared-chat="chat-9"]')!;
    expect(row.textContent).toContain('Lisbon trip');
    expect(row.textContent).toContain('View only');
    await click(row.querySelector('button'));
    expect(onOpenChat).toHaveBeenCalledWith('chat-9');
    api.sharedWithMe.mockResolvedValue({ invites: [item({ chatId: 'chat-10', title: 'Budget' })], chats: [] });
    await act(async () => { window.dispatchEvent(new Event(SHARED_CHATS_CHANGED_EVENT)); });
    await settle();
    expect(host.textContent).toContain('Budget');
    expect(onLeftChat).toHaveBeenCalledWith('chat-9'); // it disappeared from the list → closed if open
  });
});

describe('wiring (source pins)', () => {
  const VIEW = readFileSync(path.join(__dirname, '..', 'CodeSessionView.tsx'), 'utf8');
  const PAGE = readFileSync(path.join(__dirname, '..', '..', 'page.tsx'), 'utf8');

  it('CodeSessionView opens the room for a shared chat and re-reads + attaches on activity', () => {
    expect(VIEW).toContain("const sharedRoomEnabled = !!plain && !plain.guest && !!chatId && (!!sharedInfo || markedShared);");
    expect(VIEW).toContain('onActivity: () => { void resyncActive({ force: true }); },');
  });

  it('a viewer gets the reason instead of the composer and cannot submit', () => {
    expect(VIEW).toContain('{sharedViewOnly ? <SharedViewerComposer');
    expect(VIEW).toContain('if (sharedViewOnly) return; // CHAT-14');
  });

  it('typing in a shared chat tells the room; every user message shows its author', () => {
    expect(VIEW).toContain('onKeyDown={sharedRoomEnabled ? () => sharedRoomCtl.noteTyping() : undefined}');
    expect(VIEW).toContain('<MessageAuthor');
  });

  it('page.tsx mounts "Shared with you", the header presence, the People section and the chat.shared push', () => {
    expect(PAGE).toContain('<SharedWithYouSection activeChatId={codeChatId} onOpenChat={openChatById} onLeftChat={handleSharedChatLeft} />');
    expect(PAGE).toContain('presence={codeChatId && user && !isKid ? <ChatPresence');
    expect(PAGE).toContain('<ChatPeopleSection');
    expect(PAGE).toContain("if (notice.kind === 'chat.shared') {");
    expect(PAGE).not.toContain('new EventSource('); // the C3 pin: stream machinery stays in lib/
  });
});
