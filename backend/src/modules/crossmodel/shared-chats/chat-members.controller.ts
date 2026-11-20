/**
 * CHAT-14 — HTTP handlers for live shared conversations: the people of a chat
 * (owner-managed), the invitee side ("Shared with you", accept / decline /
 * leave), presence heartbeats, and the per-chat LIVE ROOM stream.
 *
 * Bodies are validated by the route schemas; service refusals are AppErrors
 * that ride next(error) to the global handler. The live stream answers its own
 * refusals (it is an EventSource endpoint on the open router).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import crossModelService from '../crossmodel.service';
import {
  acceptChatInvite,
  declineChatInvite,
  displayNameForUser,
  inviteToChat,
  leaveSharedChat,
  listChatPeople,
  listSharedWithMe,
  memberChatAccess,
  removeChatMember,
  updateChatShareSettings,
  updateMemberRole,
} from './chat-members.service';
import {
  beatPresence,
  leavePresence,
  readPresence,
  refreshPresenceSnapshot,
  registerMemberConnection,
  subscribeChatRoom,
  type ChatRoomEvent,
  type PresenceEntry,
} from './chat-room';
import { SHARED_CHAT_LIMITS, type ChatMemberRole } from './shared-chat-limits';

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

const uid = (req: AuthRequest): string => req.user!.id;
const chatIdOf = (req: AuthRequest): string => String(req.params.id ?? req.params.chatId ?? '');

// ── People (owner-managed) ───────────────────────────────────────────────────

/** GET /chats/:id/people — the owner sees everyone; an active member sees the active people. */
export const people = handle(async (req, res) => {
  res.json({ success: true, data: await listChatPeople(uid(req), chatIdOf(req)) });
});

/** POST /chats/:id/people { identifier, role } — owner invites by email or username. */
export const invite = handle(async (req, res) => {
  const { identifier, role } = req.body as { identifier: string; role: ChatMemberRole };
  const member = await inviteToChat({ id: uid(req), isChild: req.user?.isChild === true }, chatIdOf(req), { identifier, role });
  res.status(201).json({ success: true, data: member });
});

/** PATCH /chats/:id/people/:userId { role } — owner changes a role. */
export const setRole = handle(async (req, res) => {
  const { role } = req.body as { role: ChatMemberRole };
  res.json({ success: true, data: await updateMemberRole(uid(req), chatIdOf(req), String(req.params.userId), role) });
});

/** DELETE /chats/:id/people/:userId — owner removes a member or cancels an invite. */
export const remove = handle(async (req, res) => {
  res.json({ success: true, data: await removeChatMember(uid(req), chatIdOf(req), String(req.params.userId)) });
});

/** PUT /chats/:id/share-settings { participantsUseOwnerTools } — owner's widen toggle. */
export const settings = handle(async (req, res) => {
  const { participantsUseOwnerTools } = req.body as { participantsUseOwnerTools: boolean };
  res.json({ success: true, data: await updateChatShareSettings(uid(req), chatIdOf(req), { participantsUseOwnerTools }) });
});

// ── Invitee side ─────────────────────────────────────────────────────────────

/** GET /shared-chats — pending invites + accepted shared chats ("Shared with you"). */
export const sharedWithMe = handle(async (req, res) => {
  res.json({ success: true, data: await listSharedWithMe(uid(req)) });
});

/** POST /shared-chats/:chatId/accept */
export const accept = handle(async (req, res) => {
  res.json({ success: true, data: await acceptChatInvite({ id: uid(req), isChild: req.user?.isChild === true }, chatIdOf(req)) });
});

/** POST /shared-chats/:chatId/decline */
export const decline = handle(async (req, res) => {
  res.json({ success: true, data: await declineChatInvite(uid(req), chatIdOf(req)) });
});

/** POST /shared-chats/:chatId/leave */
export const leave = handle(async (req, res) => {
  res.json({ success: true, data: await leaveSharedChat(uid(req), chatIdOf(req)) });
});

// ── Presence + the live room ─────────────────────────────────────────────────

/** Per-process throttle for plain (non-typing-change) heartbeats. */
const lastBeat = new Map<string, number>();
const BEAT_MIN_INTERVAL_MS = 2_000;

async function readableBy(chatId: string, userId: string): Promise<{ owner: boolean; member: boolean } | null> {
  const { access, exists } = await crossModelService.getChatAccess(chatId, userId).catch(() => ({ access: 'none' as const, exists: false }));
  if (!exists || access === 'none') return null;
  const owner = access === 'owner';
  const member = !owner && !!(await memberChatAccess(chatId, userId).catch(() => null));
  return { owner, member };
}

/** POST /chats/:id/presence { typing? } — a heartbeat from someone with the chat open. */
export const presence = handle(async (req, res) => {
  const chatId = chatIdOf(req);
  const userId = uid(req);
  if (!(await readableBy(chatId, userId))) return res.status(404).json({ error: 'Chat not found' });
  const typing = typeof req.body?.typing === 'boolean' ? (req.body.typing as boolean) : undefined;
  const key = `${chatId}:${userId}`;
  const now = Date.now();
  if (typing === undefined && now - (lastBeat.get(key) ?? 0) < BEAT_MIN_INTERVAL_MS) {
    return res.json({ success: true, data: { viewers: await readPresence(chatId) } });
  }
  lastBeat.set(key, now);
  if (lastBeat.size > 5_000) lastBeat.clear();
  const viewers = await beatPresence(chatId, { id: userId, name: await displayNameForUser(userId) }, { ...(typing !== undefined ? { typing } : {}) });
  return res.json({ success: true, data: { viewers } });
});

/** This box's open room streams per chat:user — presence is dropped when the last one closes. */
const openStreams = new Map<string, number>();

/**
 * GET /chats/:id/live — the shared chat's LIVE ROOM (SSE; ?token= for
 * EventSource). Frames: ready { role, viewers }, presence { viewers },
 * activity { reason }, members {}, removed { reason } (terminal). The owner,
 * an active member or a project member may open it; a removed member's stream
 * ends at once.
 */
export async function live(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (req.user?.isChild) {
    res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' });
    return;
  }
  const chatId = chatIdOf(req);
  const rel = chatId ? await readableBy(chatId, userId) : null;
  if (!rel) {
    res.status(404).json({ error: 'Chat not found' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let closed = false;
  let ready = false;
  let viewers: PresenceEntry[] = [];
  const write = (type: string, data: unknown) => {
    if (closed || res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify({ type, data })}\n\n`); } catch { /* viewer gone */ }
  };
  const timers: Array<ReturnType<typeof setInterval>> = [];
  let unsubscribe: () => void = () => undefined;
  let unregister: () => void = () => undefined;
  const streamKey = `${chatId}:${userId}`;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    for (const t of timers) clearInterval(t);
    unsubscribe();
    unregister();
    const left = (openStreams.get(streamKey) ?? 1) - 1;
    if (left <= 0) {
      openStreams.delete(streamKey);
      void leavePresence(chatId, userId);
    } else {
      openStreams.set(streamKey, left);
    }
  };
  const endWith = (type: string, data: unknown) => {
    write(type, data);
    cleanup();
    try { if (!res.writableEnded) res.end(); } catch { /* already gone */ }
  };

  unsubscribe = subscribeChatRoom(chatId, (e: ChatRoomEvent) => {
    // Presence before `ready` is folded into the ready frame's snapshot.
    if (e.type === 'presence') { viewers = e.viewers; if (ready) write('presence', { viewers }); return; }
    if (e.type === 'activity') { write('activity', { reason: e.reason }); return; }
    if (e.type === 'members') { write('members', {}); return; }
    if (e.type === 'kick' && e.userId === userId) endWith('removed', { reason: e.reason });
  });
  if (rel.member) {
    unregister = registerMemberConnection(chatId, userId, (reason) => endWith('removed', { reason }));
  }
  openStreams.set(streamKey, (openStreams.get(streamKey) ?? 0) + 1);
  req.on('close', cleanup);

  timers.push(setInterval(() => { if (!closed && !res.writableEnded) { try { res.write(': hb\n\n'); } catch { /* gone */ } } }, SHARED_CHAT_LIMITS.keepaliveMs));
  // Bounded presence: re-filter the snapshot this stream holds, so a closed
  // laptop drops off within one TTL even when nobody else beats.
  timers.push(setInterval(() => {
    const next = refreshPresenceSnapshot(viewers);
    if (next.length !== viewers.length || next.some((v, i) => v.state !== viewers[i]?.state)) {
      viewers = next;
      write('presence', { viewers });
    }
  }, 5_000));

  viewers = await beatPresence(chatId, { id: userId, name: await displayNameForUser(userId) }).catch(() => viewers);
  // A project member (not a chat member) has no shared-chat role: null (their own access rules apply).
  const role = rel.owner ? 'owner' : rel.member ? (await memberChatAccess(chatId, userId).catch(() => null))?.role ?? 'viewer' : null;
  write('ready', { role, viewers });
  ready = true;
}
