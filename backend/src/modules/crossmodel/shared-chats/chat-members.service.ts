/**
 * CHAT-14 — the people of a live shared conversation: invite, accept,
 * decline, leave, remove, roles, and the owner's settings. Also the hot-path
 * membership read every chat route goes through (memberChatAccess, called by
 * crossmodel.service getChatAccess).
 *
 * THE RULES (each one enforced here, not in the UI):
 *   - Only the chat's OWNER (crossmodel_chats.userId) invites, changes roles,
 *     removes and changes settings. Members never re-share.
 *   - Invitees are users of THIS Digby instance, found by email or username
 *     (an account's email local part, when exactly one account has it). An
 *     unknown, inactive, deleted or Digby Kids account all read the same "no
 *     account" refusal — an invite never confirms that an account exists.
 *   - A Kids account never invites (the routes rejectChild; re-checked here).
 *   - Ghost, supervisor, coding and named-agent chats cannot be shared; the
 *     same check runs on every member ACCESS, so a chat that turns ghost later
 *     locks its members out at once (shared-chat-limits.ts sharedChatBlockFor).
 *   - An invite is 'pending' and grants nothing until accepted. Decline,
 *     leave and remove delete the row; leave and remove cut the member's live
 *     connections off on every box (chat-room.ts kickChatMember).
 *
 * Every refusal is an AppError (the global error handler maps it). A chat the
 * caller has no relationship to is 404 'Chat not found' — never 403 — so the
 * people routes cannot be used to probe for chat ids.
 */

import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import logger from '../../../utils/logger';
import {
  SHARED_CHAT_BLOCK_MESSAGES,
  SHARED_CHAT_LIMITS,
  isChatMemberRole,
  sharedChatBlockFor,
  type ChatMemberRole,
  type SharedChatBlock,
  type SharedChatViewerRole,
} from './shared-chat-limits';
import { invalidateSharedChatCache, kickChatMember, leavePresence, publishChatRoomEvent } from './chat-room';

const NOT_FOUND = 'Chat not found';
export const NO_SUCH_INVITEE = 'No account found with that email or username that you can invite.';

// ── DTOs ─────────────────────────────────────────────────────────────────────

export interface SharedPersonDto {
  userId: string;
  name: string;
  initials: string;
  avatar: string | null;
  /** Shown to the OWNER only (they typed it); never to other members. */
  email?: string;
}

export interface ChatMemberDto extends SharedPersonDto {
  role: ChatMemberRole;
  status: 'pending' | 'active';
  invitedAt: string;
  acceptedAt: string | null;
}

export interface ChatPeopleDto {
  chatId: string;
  viewerRole: SharedChatViewerRole;
  owner: SharedPersonDto;
  members: ChatMemberDto[];
  settings: { participantsUseOwnerTools: boolean };
  /** Why the chat cannot be shared (null = it can). */
  block: SharedChatBlock | null;
  canManage: boolean;
  limits: { membersMax: number };
}

type UserLite = { id: string; name: string | null; firstName: string | null; lastName: string | null; email: string; avatar: string | null };
const USER_LITE = { id: true, name: true, firstName: true, lastName: true, email: true, avatar: true } as const;

/** Pure: a person's display name (name → first + last → the email's local part). */
export function displayNameOf(u: { name?: string | null; firstName?: string | null; lastName?: string | null; email?: string | null }): string {
  const full = (u.name || [u.firstName, u.lastName].filter(Boolean).join(' ') || '').trim();
  if (full) return full.slice(0, 120);
  const local = String(u.email || '').split('@')[0] || '';
  return local.slice(0, 120) || 'Someone';
}

/** Pure: up to two initials for the avatar fallback. */
export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length >= 2 ? [parts[0], parts[parts.length - 1]] : parts.slice(0, 1);
  const out = letters.map((p) => Array.from(p)[0] ?? '').join('').toUpperCase();
  return out || '?';
}

function personOf(u: UserLite, withEmail: boolean): SharedPersonDto {
  const name = displayNameOf(u);
  return { userId: u.id, name, initials: initialsOf(name), avatar: u.avatar ?? null, ...(withEmail ? { email: u.email } : {}) };
}

// ── Chat lookups ─────────────────────────────────────────────────────────────

interface ShareableChat {
  id: string;
  userId: string;
  title: string;
  block: SharedChatBlock | null;
}

async function loadShareableChat(chatId: string): Promise<ShareableChat | null> {
  if (typeof chatId !== 'string' || !chatId) return null;
  const chat = await prisma.crossModelChat.findUnique({
    where: { id: chatId },
    select: { id: true, userId: true, title: true, ghostMode: true, namedAgentId: true, isSupervisor: true, isProjectSupervisor: true },
  });
  if (!chat) return null;
  const coding = !!(await (prisma as any).chatCodingState
    .findUnique({ where: { id: chatId }, select: { id: true } })
    .catch(() => null));
  return { id: chat.id, userId: chat.userId, title: chat.title, block: sharedChatBlockFor({ ...chat, coding }) };
}

async function ownerChatOrThrow(ownerId: string, chatId: string): Promise<ShareableChat> {
  const chat = await loadShareableChat(chatId);
  if (!chat || chat.userId !== ownerId) throw new AppError(404, NOT_FOUND);
  return chat;
}

async function settingsFor(chatId: string): Promise<{ participantsUseOwnerTools: boolean }> {
  const row = await prisma.chatShareSettings.findUnique({ where: { chatId }, select: { participantsUseOwnerTools: true } }).catch(() => null);
  return { participantsUseOwnerTools: row?.participantsUseOwnerTools === true };
}

/** The owner's per-chat settings (defaults when no row). Never throws. */
export async function chatShareSettings(chatId: string): Promise<{ participantsUseOwnerTools: boolean }> {
  try {
    return await settingsFor(chatId);
  } catch {
    return { participantsUseOwnerTools: false };
  }
}

// ── Hot path: membership access ──────────────────────────────────────────────

/**
 * An ACTIVE member's role on a chat that may be shared, or null. The single
 * read crossmodel.service getChatAccess consults after the owner and project
 * legs — so every chat route (transcript, stream, files, queue …) answers a
 * member exactly like a project viewer ('read'), and a removed member, a
 * pending invitee or a chat that became ghost reads as a stranger.
 */
export async function memberChatAccess(chatId: string, userId: string): Promise<{ role: ChatMemberRole } | null> {
  if (!chatId || !userId) return null;
  const row = await prisma.chatMember.findUnique({
    where: { chatId_userId: { chatId, userId } },
    select: {
      role: true,
      status: true,
      chat: { select: { userId: true, ghostMode: true, namedAgentId: true, isSupervisor: true, isProjectSupervisor: true } },
    },
  });
  if (!row || row.status !== 'active' || !row.chat || row.chat.userId === userId) return null;
  if (sharedChatBlockFor(row.chat)) return null;
  const coding = await (prisma as any).chatCodingState
    .findUnique({ where: { id: chatId }, select: { id: true } })
    .catch(() => null);
  if (coding) return null;
  return { role: isChatMemberRole(row.role) ? row.role : 'viewer' };
}

/**
 * May this user SEND in the chat as a participant? Returns the chat's owner id
 * (the identity the run executes as) or null — viewers, pending invitees,
 * removed members and unshareable chats all answer null.
 */
export async function participantSendAccess(chatId: string, userId: string): Promise<{ ownerId: string } | null> {
  const access = await memberChatAccess(chatId, userId);
  if (!access || access.role !== 'participant') return null;
  const chat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { userId: true } });
  return chat ? { ownerId: chat.userId } : null;
}

/** Does this user hold ANY member row (active or pending) on the chat? (the run seam's fail-closed probe). */
export async function hasMemberRow(chatId: string, userId: string): Promise<boolean> {
  const row = await prisma.chatMember.findUnique({ where: { chatId_userId: { chatId, userId } }, select: { id: true } });
  return !!row;
}

/**
 * The additive `shared` field of the chat GET: the viewer's role and how many
 * people are in the chat — only when the chat has members (null otherwise, so
 * an unshared chat's payload is byte-identical). Never throws.
 */
export async function sharedChatSummary(chatId: string, viewerId: string, isOwner: boolean): Promise<{ role: SharedChatViewerRole; memberCount: number; ownerId: string } | null> {
  try {
    const members = await prisma.chatMember.findMany({
      where: { chatId, status: 'active' },
      select: { userId: true, role: true },
      take: SHARED_CHAT_LIMITS.membersMax,
    });
    if (!members.length) return null;
    const chat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { userId: true } });
    if (!chat) return null;
    if (isOwner) return { role: 'owner', memberCount: members.length, ownerId: chat.userId };
    const mine = members.find((m) => m.userId === viewerId);
    if (!mine) return null;
    return { role: isChatMemberRole(mine.role) ? mine.role : 'viewer', memberCount: members.length, ownerId: chat.userId };
  } catch {
    return null;
  }
}

// ── The people list ──────────────────────────────────────────────────────────

/** Owner: everyone (pending included, with emails). Active member: active people, no emails. Else 404. */
export async function listChatPeople(viewerId: string, chatId: string): Promise<ChatPeopleDto> {
  const chat = await loadShareableChat(chatId);
  if (!chat) throw new AppError(404, NOT_FOUND);
  const isOwner = chat.userId === viewerId;
  let viewerRole: SharedChatViewerRole = 'owner';
  if (!isOwner) {
    const access = await memberChatAccess(chatId, viewerId);
    if (!access) throw new AppError(404, NOT_FOUND);
    viewerRole = access.role;
  }
  const [ownerRow, rows, settings] = await Promise.all([
    prisma.user.findUnique({ where: { id: chat.userId }, select: USER_LITE }),
    prisma.chatMember.findMany({
      where: { chatId, ...(isOwner ? {} : { status: 'active' }) },
      orderBy: [{ createdAt: 'asc' }],
      take: SHARED_CHAT_LIMITS.membersMax,
      select: { userId: true, role: true, status: true, createdAt: true, acceptedAt: true, user: { select: USER_LITE } },
    }),
    settingsFor(chatId),
  ]);
  if (!ownerRow) throw new AppError(404, NOT_FOUND);
  return {
    chatId,
    viewerRole,
    owner: personOf(ownerRow as UserLite, false),
    members: rows
      .filter((r) => r.user)
      .map((r) => ({
        ...personOf(r.user as UserLite, isOwner),
        role: isChatMemberRole(r.role) ? r.role : 'viewer',
        status: r.status === 'active' ? 'active' as const : 'pending' as const,
        invitedAt: r.createdAt.toISOString(),
        acceptedAt: r.acceptedAt ? r.acceptedAt.toISOString() : null,
      })),
    settings,
    block: chat.block,
    canManage: isOwner,
    limits: { membersMax: SHARED_CHAT_LIMITS.membersMax },
  };
}

// ── Owner mutations ──────────────────────────────────────────────────────────

type InviteeRow = { id: string; isChild: boolean; isActive: boolean; deletedAt: Date | null } & UserLite;
const INVITEE_SELECT = { ...USER_LITE, isChild: true, isActive: true, deletedAt: true } as const;
const USERNAME_RE = /^[a-z0-9._+-]{1,64}$/;

/**
 * Find an invitee by email (case-insensitive) or username (the email's local
 * part — exactly one account must have it; two or more ⇒ 409, ask for the
 * email). null = no such account (the caller answers the generic refusal).
 */
export async function findInvitee(identifier: string): Promise<InviteeRow | null> {
  const raw = String(identifier ?? '').trim().slice(0, SHARED_CHAT_LIMITS.identifierMax);
  if (!raw) return null;
  if (raw.includes('@') && !raw.startsWith('@')) {
    const email = raw.toLowerCase();
    const exact = await prisma.user.findUnique({ where: { email }, select: INVITEE_SELECT });
    if (exact) return exact as InviteeRow;
    return (await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: INVITEE_SELECT })) as InviteeRow | null;
  }
  const username = raw.replace(/^@/, '').toLowerCase();
  if (!USERNAME_RE.test(username)) return null;
  const rows = await prisma.user.findMany({ where: { email: { startsWith: `${username}@`, mode: 'insensitive' } }, select: INVITEE_SELECT, take: 2 });
  if (rows.length > 1) throw new AppError(409, 'More than one account uses that username — invite them by email instead.');
  return (rows[0] as InviteeRow | undefined) ?? null;
}

/** Notify an invitee in-app (their sidebar refreshes) and by browser push when they have it on. */
async function notifyInvitee(inviteeId: string, chatId: string): Promise<void> {
  try {
    const { publishChatListEvent } = await import('../../digby/platform/chat-events');
    publishChatListEvent(inviteeId, { kind: 'chat.shared', chatId });
  } catch { /* the sidebar's poll backstops */ }
  try {
    const { notifyWebPushLazy } = await import('../push/web-push-notify');
    notifyWebPushLazy(inviteeId, { kind: 'chat_invite' });
  } catch { /* push is best-effort */ }
}

async function notifySharedListChanged(userId: string, chatId: string): Promise<void> {
  try {
    const { publishChatListEvent } = await import('../../digby/platform/chat-events');
    publishChatListEvent(userId, { kind: 'chat.shared', chatId });
  } catch { /* best-effort */ }
}

/** Owner invites a person by email or username with a role. Idempotent per person (a repeat updates the role). */
export async function inviteToChat(
  owner: { id: string; isChild?: boolean },
  chatId: string,
  input: { identifier: string; role: ChatMemberRole },
): Promise<ChatMemberDto> {
  if (owner.isChild) throw new AppError(403, 'Digby Kids accounts cannot share chats.');
  const chat = await ownerChatOrThrow(owner.id, chatId);
  if (chat.block) throw new AppError(400, SHARED_CHAT_BLOCK_MESSAGES[chat.block]);
  const ownerRow = await prisma.user.findUnique({ where: { id: owner.id }, select: { isChild: true } });
  if (ownerRow?.isChild) throw new AppError(403, 'Digby Kids accounts cannot share chats.');
  if (!isChatMemberRole(input.role)) throw new AppError(400, "Role must be 'participant' or 'viewer'.");

  const invitee = await findInvitee(input.identifier);
  if (!invitee || invitee.isActive === false || invitee.deletedAt || invitee.isChild) throw new AppError(404, NO_SUCH_INVITEE);
  if (invitee.id === owner.id) throw new AppError(400, 'You already own this chat.');

  const existing = await prisma.chatMember.findUnique({ where: { chatId_userId: { chatId, userId: invitee.id } } });
  let row;
  if (existing) {
    row = existing.role === input.role
      ? existing
      : await prisma.chatMember.update({ where: { id: existing.id }, data: { role: input.role } });
  } else {
    const count = await prisma.chatMember.count({ where: { chatId } });
    if (count >= SHARED_CHAT_LIMITS.membersMax) {
      throw new AppError(400, `A chat can be shared with up to ${SHARED_CHAT_LIMITS.membersMax} people.`);
    }
    try {
      row = await prisma.chatMember.create({ data: { chatId, userId: invitee.id, role: input.role, status: 'pending', invitedById: owner.id } });
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
      row = await prisma.chatMember.findUniqueOrThrow({ where: { chatId_userId: { chatId, userId: invitee.id } } });
    }
    void notifyInvitee(invitee.id, chatId);
  }
  invalidateSharedChatCache(chatId);
  publishChatRoomEvent(chatId, { type: 'members' });
  logger.info(`shared-chats: ${owner.id.slice(0, 8)} invited ${invitee.id.slice(0, 8)} to chat ${chatId.slice(0, 8)} as ${row.role}`);
  return {
    ...personOf(invitee, true),
    role: isChatMemberRole(row.role) ? row.role : 'viewer',
    status: row.status === 'active' ? 'active' : 'pending',
    invitedAt: row.createdAt.toISOString(),
    acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
  };
}

/** Owner changes a member's role (pending or active). */
export async function updateMemberRole(ownerId: string, chatId: string, memberUserId: string, role: ChatMemberRole): Promise<{ role: ChatMemberRole }> {
  await ownerChatOrThrow(ownerId, chatId);
  if (!isChatMemberRole(role)) throw new AppError(400, "Role must be 'participant' or 'viewer'.");
  const existing = await prisma.chatMember.findUnique({ where: { chatId_userId: { chatId, userId: memberUserId } }, select: { id: true } });
  if (!existing) throw new AppError(404, 'That person is not in this chat.');
  await prisma.chatMember.update({ where: { id: existing.id }, data: { role } });
  publishChatRoomEvent(chatId, { type: 'members' });
  return { role };
}

/** Owner removes a member or cancels a pending invite. Their live connections close at once. */
export async function removeChatMember(ownerId: string, chatId: string, memberUserId: string): Promise<{ removed: true }> {
  await ownerChatOrThrow(ownerId, chatId);
  const deleted = await prisma.chatMember.deleteMany({ where: { chatId, userId: memberUserId } });
  if (deleted.count === 0) throw new AppError(404, 'That person is not in this chat.');
  invalidateSharedChatCache(chatId);
  kickChatMember(chatId, memberUserId, 'removed');
  void leavePresence(chatId, memberUserId);
  publishChatRoomEvent(chatId, { type: 'members' });
  void notifySharedListChanged(memberUserId, chatId);
  return { removed: true };
}

/** Owner turns the participant-tools widening on or off. */
export async function updateChatShareSettings(ownerId: string, chatId: string, input: { participantsUseOwnerTools: boolean }): Promise<{ participantsUseOwnerTools: boolean }> {
  const chat = await ownerChatOrThrow(ownerId, chatId);
  if (chat.block) throw new AppError(400, SHARED_CHAT_BLOCK_MESSAGES[chat.block]);
  const value = input.participantsUseOwnerTools === true;
  await prisma.chatShareSettings.upsert({
    where: { chatId },
    create: { chatId, participantsUseOwnerTools: value, updatedById: ownerId },
    update: { participantsUseOwnerTools: value, updatedById: ownerId },
  });
  publishChatRoomEvent(chatId, { type: 'members' });
  logger.info(`shared-chats: chat ${chatId.slice(0, 8)} participant tools ${value ? 'WIDENED to the owner\'s connected apps' : 'back to the shared-safe set'}`);
  return { participantsUseOwnerTools: value };
}

// ── Invitee side ─────────────────────────────────────────────────────────────

export interface SharedChatListItem {
  chatId: string;
  title: string;
  owner: SharedPersonDto;
  role: ChatMemberRole;
  status: 'pending' | 'active';
  invitedAt: string;
  updatedAt: string;
}

async function myRows(userId: string, status: 'pending' | 'active'): Promise<SharedChatListItem[]> {
  const rows = await prisma.chatMember.findMany({
    where: { userId, status },
    orderBy: [{ updatedAt: 'desc' }],
    take: 100,
    select: {
      role: true,
      status: true,
      createdAt: true,
      chat: {
        select: {
          id: true, title: true, updatedAt: true, userId: true, ghostMode: true, namedAgentId: true, isSupervisor: true, isProjectSupervisor: true,
          user: { select: USER_LITE },
        },
      },
    },
  });
  return rows
    .filter((r) => r.chat && r.chat.user && !sharedChatBlockFor(r.chat))
    .map((r) => ({
      chatId: r.chat.id,
      title: r.chat.title,
      owner: personOf(r.chat.user as UserLite, false),
      role: isChatMemberRole(r.role) ? r.role : 'viewer',
      status: r.status === 'active' ? 'active' as const : 'pending' as const,
      invitedAt: r.createdAt.toISOString(),
      updatedAt: r.chat.updatedAt.toISOString(),
    }));
}

/** The sidebar's "Shared with you" group: pending invites and accepted chats. */
export async function listSharedWithMe(userId: string): Promise<{ invites: SharedChatListItem[]; chats: SharedChatListItem[] }> {
  const [invites, chats] = await Promise.all([myRows(userId, 'pending'), myRows(userId, 'active')]);
  return { invites, chats };
}

async function myPendingOrThrow(userId: string, chatId: string) {
  const row = await prisma.chatMember.findUnique({ where: { chatId_userId: { chatId, userId } }, select: { id: true, status: true, role: true } });
  if (!row || row.status !== 'pending') throw new AppError(404, 'Invitation not found.');
  return row;
}

/** Accept a pending invite. Refused when the chat can no longer be shared. */
export async function acceptChatInvite(user: { id: string; isChild?: boolean }, chatId: string): Promise<{ role: ChatMemberRole }> {
  if (user.isChild) throw new AppError(403, 'Digby Kids accounts cannot join shared chats.');
  const row = await myPendingOrThrow(user.id, chatId);
  const chat = await loadShareableChat(chatId);
  if (!chat) throw new AppError(404, 'Invitation not found.');
  if (chat.block) throw new AppError(400, SHARED_CHAT_BLOCK_MESSAGES[chat.block]);
  await prisma.chatMember.update({ where: { id: row.id }, data: { status: 'active', acceptedAt: new Date() } });
  invalidateSharedChatCache(chatId);
  publishChatRoomEvent(chatId, { type: 'members' });
  void notifySharedListChanged(chat.userId, chatId);
  return { role: isChatMemberRole(row.role) ? row.role : 'viewer' };
}

/** Decline a pending invite (the row is deleted). */
export async function declineChatInvite(userId: string, chatId: string): Promise<{ declined: true }> {
  const row = await myPendingOrThrow(userId, chatId);
  await prisma.chatMember.delete({ where: { id: row.id } });
  publishChatRoomEvent(chatId, { type: 'members' });
  return { declined: true };
}

/** Leave a shared chat (an active member). Live connections close at once. */
export async function leaveSharedChat(userId: string, chatId: string): Promise<{ left: true }> {
  const row = await prisma.chatMember.findUnique({ where: { chatId_userId: { chatId, userId } }, select: { id: true, status: true } });
  if (!row) throw new AppError(404, NOT_FOUND);
  await prisma.chatMember.delete({ where: { id: row.id } });
  invalidateSharedChatCache(chatId);
  kickChatMember(chatId, userId, 'left');
  void leavePresence(chatId, userId);
  publishChatRoomEvent(chatId, { type: 'members' });
  return { left: true };
}

/** The display name of a user (the presence beat and the run's attribution). */
export async function displayNameForUser(userId: string): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: USER_LITE }).catch(() => null);
  return u ? displayNameOf(u) : 'Someone';
}
