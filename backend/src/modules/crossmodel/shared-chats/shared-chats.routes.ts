/**
 * CHAT-14 live shared conversations — routers.
 *
 * `sharedChatsRoutes` (AUTHED): mounted after app.ts's single guard, at the
 * bare API prefix, like the other feature routers — no internal authenticate.
 * Every route carries rejectChild: Digby Kids accounts never invite, join or
 * manage shared chats. Every handler re-scopes by the caller in the service
 * (owner-only mutations; a chat the caller has no relationship to is 404).
 *
 * `sharedChatsOpenRoutes` (OPEN): the per-chat live room is an SSE endpoint —
 * EventSource cannot set headers, so it rides optionalAuthenticate (the
 * ?token= / cm_access fallback the run-attach stream uses) on the open router
 * and the handler self-checks: 401 without a user, 403 for a kid, 404 without
 * read access.
 */
import { Router } from 'express';
import { z } from 'zod';
import { optionalAuthenticate, rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { CHAT_MEMBER_ROLES, SHARED_CHAT_LIMITS } from './shared-chat-limits';
import {
  accept, decline, invite, leave, live, people, presence, remove, setRole, settings, sharedWithMe,
} from './chat-members.controller';

const chatParams = z.object({ id: uuidString('Invalid chat ID') });
const memberParams = z.object({ id: uuidString('Invalid chat ID'), userId: uuidString('Invalid user ID') });
const inviteeParams = z.object({ chatId: uuidString('Invalid chat ID') });
const roleField = z.enum(CHAT_MEMBER_ROLES);

export const chatPeopleSchema = z.object({ params: chatParams });
export const inviteSchema = z.object({
  params: chatParams,
  body: z.object({
    identifier: z.string().trim().min(1, 'Give an email address or a username').max(SHARED_CHAT_LIMITS.identifierMax, 'That is too long for an email address or username')
      .refine((s) => !/[\r\n\u0000]/.test(s), 'Give an email address or a username'),
    role: roleField.default('participant'),
  }),
});
export const roleSchema = z.object({ params: memberParams, body: z.object({ role: roleField }) });
export const memberSchema = z.object({ params: memberParams });
export const settingsSchema = z.object({ params: chatParams, body: z.object({ participantsUseOwnerTools: z.boolean() }) });
export const inviteeSchema = z.object({ params: inviteeParams });
export const presenceSchema = z.object({ params: chatParams, body: z.object({ typing: z.boolean().optional() }).optional() });

export const sharedChatsRoutes = Router();

// GET /shared-chats — Pending invitations and the conversations shared with me ("Shared with you")
sharedChatsRoutes.get('/shared-chats', rejectChild, sharedWithMe);

// POST /shared-chats/:chatId/accept — Accept an invitation to a shared conversation
sharedChatsRoutes.post('/shared-chats/:chatId/accept', rejectChild, validate(inviteeSchema), accept);

// POST /shared-chats/:chatId/decline — Decline an invitation to a shared conversation
sharedChatsRoutes.post('/shared-chats/:chatId/decline', rejectChild, validate(inviteeSchema), decline);

// POST /shared-chats/:chatId/leave — Leave a shared conversation
sharedChatsRoutes.post('/shared-chats/:chatId/leave', rejectChild, validate(inviteeSchema), leave);

// GET /chats/:id/people — The people in a shared conversation (owner: everyone and pending invites)
sharedChatsRoutes.get('/chats/:id/people', rejectChild, validate(chatPeopleSchema), people);

// POST /chats/:id/people — Invite someone on this Digby by email or username, as a participant or a viewer (owner only)
sharedChatsRoutes.post('/chats/:id/people', rejectChild, validate(inviteSchema), invite);

// PATCH /chats/:id/people/:userId — Change a person's role (owner only)
sharedChatsRoutes.patch('/chats/:id/people/:userId', rejectChild, validate(roleSchema), setRole);

// DELETE /chats/:id/people/:userId — Remove a person or cancel an invitation; their live view closes at once (owner only)
sharedChatsRoutes.delete('/chats/:id/people/:userId', rejectChild, validate(memberSchema), remove);

// PUT /chats/:id/share-settings — Let participants' messages use the owner's connected apps (owner only)
sharedChatsRoutes.put('/chats/:id/share-settings', rejectChild, validate(settingsSchema), settings);

// POST /chats/:id/presence — Presence heartbeat from someone with the chat open (viewing / typing)
sharedChatsRoutes.post('/chats/:id/presence', rejectChild, validate(presenceSchema), presence);


export const sharedChatsOpenRoutes = Router();

// GET /chats/:id/live — The shared conversation's live room (SSE): presence, activity hints, removal
sharedChatsOpenRoutes.get('/chats/:id/live', optionalAuthenticate, live);

