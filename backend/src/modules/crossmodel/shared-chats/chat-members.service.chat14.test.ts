/**
 * CHAT-14 — the people of a shared conversation (chat-members.service.ts) over
 * a STATEFUL fake store (shared-chats.testkit.ts).
 *
 * Pins:
 *  - invite by email (any case) or username (the email local part); an
 *    invite is pending and grants nothing until accepted; accept / decline /
 *    leave / remove; a repeat invite updates the role;
 *  - every mutation is OWNER-only — a participant cannot invite, change
 *    roles, remove or widen (members never re-share); a stranger reads 404;
 *  - exclusions: ghost, named-agent, supervisor and coding chats cannot be
 *    shared; a Digby Kids account cannot be invited (same refusal as an
 *    unknown address) nor invite nor accept;
 *  - memberChatAccess (the getChatAccess member leg): active → role; pending,
 *    removed, owner, or a chat that turned ghost later → null;
 *  - removing / leaving cuts the member off on every box (a kick is
 *    published) and notifies their sidebar; an invite notifies the invitee.
 */

jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: require('./shared-chats.testkit').fakeDb }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
const mockPublishList = jest.fn();
jest.mock('../../digby/platform/chat-events', () => ({ publishChatListEvent: (...a: any[]) => mockPublishList(...a) }));
const mockPush = jest.fn();
jest.mock('../push/web-push-notify', () => ({ notifyWebPushLazy: (...a: any[]) => mockPush(...a) }));
const mockKick = jest.fn();
const mockRoomEvent = jest.fn();
jest.mock('./chat-room', () => ({
  kickChatMember: (...a: any[]) => mockKick(...a),
  publishChatRoomEvent: (...a: any[]) => mockRoomEvent(...a),
  invalidateSharedChatCache: jest.fn(),
  leavePresence: jest.fn(async () => undefined),
}));

import { AppError } from '../../../middleware/app-error';
import {
  acceptChatInvite, declineChatInvite, inviteToChat, leaveSharedChat, listChatPeople, listSharedWithMe,
  memberChatAccess, participantSendAccess, removeChatMember, updateChatShareSettings, updateMemberRole, NO_SUCH_INVITEE,
  displayNameOf, initialsOf,
} from './chat-members.service';
import { addChat, addMember, addUser, resetFakeDb, state } from './shared-chats.testkit';

const OWNER = { id: 'owner-1' };
const CHAT = 'chat-0001';
const ANA = 'ana-0001';
const BEN = 'ben-0001';

const flush = () => new Promise((r) => setImmediate(r));
async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e: any) { return e instanceof AppError ? e.statusCode : 500; }
}

beforeEach(() => {
  jest.clearAllMocks();
  resetFakeDb();
  addUser({ id: OWNER.id, email: 'olivia@example.com', name: 'Olivia Owner' });
  addUser({ id: ANA, email: 'ana.lopez@example.com', name: 'Ana Lopez' });
  addUser({ id: BEN, email: 'ben@example.com', firstName: 'Ben', lastName: 'Ng' });
  addUser({ id: 'kid-0001', email: 'kiddo@example.com', name: 'Kiddo', isChild: true, parentId: OWNER.id });
  addUser({ id: 'gone-0001', email: 'gone@example.com', name: 'Gone', isActive: false });
  addChat({ id: CHAT, userId: OWNER.id });
});

describe('invite → accept → leave / remove', () => {
  it('invites by email (any case) as a pending participant that grants nothing until accepted', async () => {
    const m = await inviteToChat(OWNER, CHAT, { identifier: 'ANA.Lopez@Example.com', role: 'participant' });
    expect(m).toMatchObject({ userId: ANA, name: 'Ana Lopez', initials: 'AL', role: 'participant', status: 'pending', email: 'ana.lopez@example.com' });
    expect(await memberChatAccess(CHAT, ANA)).toBeNull();
    await flush();
    expect(mockPublishList).toHaveBeenCalledWith(ANA, { kind: 'chat.shared', chatId: CHAT });
    expect(mockPush).toHaveBeenCalledWith(ANA, { kind: 'chat_invite' });
    expect(mockRoomEvent).toHaveBeenCalledWith(CHAT, { type: 'members' });

    expect((await listSharedWithMe(ANA)).invites.map((i) => i.chatId)).toEqual([CHAT]);
    expect(await acceptChatInvite({ id: ANA }, CHAT)).toEqual({ role: 'participant' });
    expect(await memberChatAccess(CHAT, ANA)).toEqual({ role: 'participant' });
    expect(await participantSendAccess(CHAT, ANA)).toEqual({ ownerId: OWNER.id });
    const mine = await listSharedWithMe(ANA);
    expect(mine.invites).toEqual([]);
    expect(mine.chats[0]).toMatchObject({ chatId: CHAT, role: 'participant', owner: { name: 'Olivia Owner' } });
    expect(mine.chats[0].owner.email).toBeUndefined();
  });

  it('invites by username (the email local part) as a viewer; a viewer cannot send', async () => {
    await inviteToChat(OWNER, CHAT, { identifier: '@ben', role: 'viewer' });
    await acceptChatInvite({ id: BEN }, CHAT);
    expect(await memberChatAccess(CHAT, BEN)).toEqual({ role: 'viewer' });
    expect(await participantSendAccess(CHAT, BEN)).toBeNull();
  });

  it('an ambiguous username asks for the email (409); an unknown or inactive account reads the generic refusal', async () => {
    addUser({ id: 'ben-0002', email: 'ben@other.example', name: 'Other Ben' });
    expect(await status(inviteToChat(OWNER, CHAT, { identifier: 'ben', role: 'viewer' }))).toBe(409);
    await expect(inviteToChat(OWNER, CHAT, { identifier: 'nobody@example.com', role: 'viewer' })).rejects.toThrow(NO_SUCH_INVITEE);
    await expect(inviteToChat(OWNER, CHAT, { identifier: 'gone@example.com', role: 'viewer' })).rejects.toThrow(NO_SUCH_INVITEE);
    expect(await status(inviteToChat(OWNER, CHAT, { identifier: 'olivia@example.com', role: 'viewer' }))).toBe(400);
  });

  it('a repeat invite updates the role instead of duplicating', async () => {
    await inviteToChat(OWNER, CHAT, { identifier: 'ben@example.com', role: 'viewer' });
    const again = await inviteToChat(OWNER, CHAT, { identifier: 'ben@example.com', role: 'participant' });
    expect(again.role).toBe('participant');
    expect(state.members.filter((m) => m.userId === BEN)).toHaveLength(1);
  });

  it('decline deletes the invite; accepting a missing invite is 404', async () => {
    await inviteToChat(OWNER, CHAT, { identifier: 'ben@example.com', role: 'viewer' });
    expect(await declineChatInvite(BEN, CHAT)).toEqual({ declined: true });
    expect(state.members).toHaveLength(0);
    expect(await status(acceptChatInvite({ id: BEN }, CHAT))).toBe(404);
  });

  it('remove cuts the member off at once (kick on every box) and refreshes their sidebar', async () => {
    addMember({ chatId: CHAT, userId: ANA });
    expect(await removeChatMember(OWNER.id, CHAT, ANA)).toEqual({ removed: true });
    expect(await memberChatAccess(CHAT, ANA)).toBeNull();
    expect(mockKick).toHaveBeenCalledWith(CHAT, ANA, 'removed');
    await flush();
    expect(mockPublishList).toHaveBeenCalledWith(ANA, { kind: 'chat.shared', chatId: CHAT });
    expect(await status(removeChatMember(OWNER.id, CHAT, ANA))).toBe(404);
  });

  it('leave deletes the row and kicks the leaver\'s other tabs', async () => {
    addMember({ chatId: CHAT, userId: ANA });
    expect(await leaveSharedChat(ANA, CHAT)).toEqual({ left: true });
    expect(mockKick).toHaveBeenCalledWith(CHAT, ANA, 'left');
    expect(await status(leaveSharedChat(ANA, CHAT))).toBe(404);
  });

  it('the owner changes roles; the people list shows emails only to the owner', async () => {
    addMember({ chatId: CHAT, userId: ANA, role: 'participant' });
    addMember({ chatId: CHAT, userId: BEN, role: 'viewer', status: 'pending' });
    expect(await updateMemberRole(OWNER.id, CHAT, ANA, 'viewer')).toEqual({ role: 'viewer' });
    const asOwner = await listChatPeople(OWNER.id, CHAT);
    expect(asOwner).toMatchObject({ viewerRole: 'owner', canManage: true, block: null });
    expect(asOwner.members.map((m) => [m.userId, m.status, m.email])).toEqual([[ANA, 'active', 'ana.lopez@example.com'], [BEN, 'pending', 'ben@example.com']]);
    const asMember = await listChatPeople(ANA, CHAT);
    expect(asMember).toMatchObject({ viewerRole: 'viewer', canManage: false });
    expect(asMember.members.map((m) => m.userId)).toEqual([ANA]); // active only
    expect(asMember.members[0].email).toBeUndefined();
  });
});

describe('owner-only: members never re-share or manage', () => {
  beforeEach(() => { addMember({ chatId: CHAT, userId: ANA, role: 'participant' }); });

  it('a participant cannot invite, change roles, remove or widen — and a stranger reads 404', async () => {
    expect(await status(inviteToChat({ id: ANA }, CHAT, { identifier: 'ben@example.com', role: 'viewer' }))).toBe(404);
    expect(await status(updateMemberRole(ANA, CHAT, ANA, 'participant'))).toBe(404);
    expect(await status(removeChatMember(ANA, CHAT, ANA))).toBe(404);
    expect(await status(updateChatShareSettings(ANA, CHAT, { participantsUseOwnerTools: true }))).toBe(404);
    expect(await status(listChatPeople(BEN, CHAT))).toBe(404);
  });

  it('the owner\'s widen toggle is stored and read back', async () => {
    expect(await updateChatShareSettings(OWNER.id, CHAT, { participantsUseOwnerTools: true })).toEqual({ participantsUseOwnerTools: true });
    expect((await listChatPeople(OWNER.id, CHAT)).settings).toEqual({ participantsUseOwnerTools: true });
  });
});

describe('exclusions', () => {
  it.each([
    ['ghost', { ghostMode: true }, 'Ghost chats'],
    ['named-agent', { namedAgentId: 'agent-1' }, 'that others can reach, that watch your inbox or that are shared with a team stay owner-only'],
    ['supervisor', { isSupervisor: true }, 'Supervisor chats'],
  ])('a %s chat cannot be shared', async (_label, flags, message) => {
    addChat({ id: 'chat-x', userId: OWNER.id, ...flags });
    await expect(inviteToChat(OWNER, 'chat-x', { identifier: 'ana.lopez@example.com', role: 'viewer' })).rejects.toThrow(message);
    expect((await listChatPeople(OWNER.id, 'chat-x')).block).not.toBeNull();
  });

  it('a coding session cannot be shared', async () => {
    addChat({ id: 'chat-code', userId: OWNER.id });
    state.coding.add('chat-code');
    await expect(inviteToChat(OWNER, 'chat-code', { identifier: 'ana.lopez@example.com', role: 'viewer' })).rejects.toThrow("Coding sessions can't be shared");
  });

  it('a Kids account cannot be invited (the same refusal as an unknown address), cannot invite and cannot accept', async () => {
    await expect(inviteToChat(OWNER, CHAT, { identifier: 'kiddo@example.com', role: 'viewer' })).rejects.toThrow(NO_SUCH_INVITEE);
    addChat({ id: 'kid-chat', userId: 'kid-0001' });
    expect(await status(inviteToChat({ id: 'kid-0001', isChild: true }, 'kid-chat', { identifier: 'ana.lopez@example.com', role: 'viewer' }))).toBe(403);
    expect(await status(inviteToChat({ id: 'kid-0001' }, 'kid-chat', { identifier: 'ana.lopez@example.com', role: 'viewer' }))).toBe(403); // re-checked from the account row
    addMember({ chatId: CHAT, userId: 'kid-0001', status: 'pending' });
    expect(await status(acceptChatInvite({ id: 'kid-0001', isChild: true }, CHAT))).toBe(403);
  });

  it('a member of a chat that later turns ghost (or is handed to an agent) loses access at once', async () => {
    addMember({ chatId: CHAT, userId: ANA });
    expect(await memberChatAccess(CHAT, ANA)).toEqual({ role: 'participant' });
    state.chats[0].ghostMode = true;
    expect(await memberChatAccess(CHAT, ANA)).toBeNull();
    state.chats[0].ghostMode = false;
    state.chats[0].namedAgentId = 'agent-9';
    expect(await memberChatAccess(CHAT, ANA)).toBeNull();
    expect((await listSharedWithMe(ANA)).chats).toEqual([]);
  });

  it('accepting an invite to a chat that can no longer be shared is refused', async () => {
    addMember({ chatId: CHAT, userId: ANA, status: 'pending' });
    state.chats[0].ghostMode = true;
    expect(await status(acceptChatInvite({ id: ANA }, CHAT))).toBe(400);
  });
});

describe('display helpers', () => {
  it('names and initials', () => {
    expect(displayNameOf({ name: 'Ana Lopez' })).toBe('Ana Lopez');
    expect(displayNameOf({ firstName: 'Ben', lastName: 'Ng' })).toBe('Ben Ng');
    expect(displayNameOf({ email: 'cy@example.com' })).toBe('cy');
    expect(initialsOf('Ana Maria Lopez')).toBe('AL');
    expect(initialsOf('élodie')).toBe('É');
  });
});
