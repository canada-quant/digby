/**
 * CHAT-2 message actions — router (Regenerate · Edit and resend · Branch from here).
 *
 * AUTH IS APP-LEVEL: like chat-transfer.routes.ts this router has NO internal
 * `authenticate` — app.ts's single guard covers it. Authorization is per-route
 * in the service: regenerate / edit are OWNER-only (stranger 404, member 403);
 * branch is OWNER-only too (like export) and only ever creates a chat owned by the caller.
 * Child accounts are refused on all three (rejectChild): Digby Kids keep the
 * Copy + Read aloud row only, and their turns run on the separate kid path.
 *
 * Path note: mounted after digby.routes, whose chat routes never match a
 * `/chats/:id/messages/:messageId/<action>` path (credential-vault's
 * `/chats/:chatId/messages/:messageId/vault` is a different final segment).
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { RERUN_CONTENT_MAX_CHARS } from '../chat-agent/chat-rerun';
import {
  regenerateMessage,
  editMessage,
  branchFromMessage,
  getChatBranches,
  switchBranch,
} from './message-actions.controller';

const params = z.object({
  id: uuidString('Invalid chat ID'),
  messageId: uuidString('Invalid message ID'),
});
const modeFields = {
  // The page's patience detent, as on every composer send ('auto' when omitted).
  // Every chat-agent level — never 'browser_agent': that mode runs its own
  // session path, which a rerun of an existing turn must not take.
  mode: z.enum(['auto', 'single', 'single_thinking', 'fast', 'thinking', 'deep_research', 'deep_research_all']).optional(),
  modeSource: z.string().max(16).optional(),
};

export const regenerateMessageSchema = z.object({
  params,
  body: z.object(modeFields).optional().default({}),
});

export const editMessageSchema = z.object({
  params,
  body: z.object({
    content: z.string().min(1, 'content is required').max(RERUN_CONTENT_MAX_CHARS),
    ...modeFields,
  }),
});

export const branchMessageSchema = z.object({ params });

export const listBranchesSchema = z.object({
  params: z.object({ id: uuidString('Invalid chat ID') }),
});

export const switchBranchSchema = z.object({
  params: z.object({
    id: uuidString('Invalid chat ID'),
    anchorMessageId: uuidString('Invalid anchor message ID'),
  }),
  body: z.object({
    index: z.number().int().min(0).max(50),
  }),
});

const router = Router();

// POST /chats/:id/messages/:messageId/regenerate — Re-run the turn behind the chat's latest reply (owner-only; returns a stream token for GET /stream)
router.post('/chats/:id/messages/:messageId/regenerate', rejectChild, validate(regenerateMessageSchema), regenerateMessage);

// POST /chats/:id/messages/:messageId/edit — Replace one of your messages, drop everything after it and re-run (owner-only; returns a stream token for GET /stream)
router.post('/chats/:id/messages/:messageId/edit', rejectChild, validate(editMessageSchema), editMessage);

// POST /chats/:id/messages/:messageId/branch — Copy the transcript up to and including this message into a new chat you own
router.post('/chats/:id/messages/:messageId/branch', rejectChild, validate(branchMessageSchema), branchFromMessage);

// GET /chats/:id/branches — List non-destructive sibling branch slots in this chat
router.get('/chats/:id/branches', rejectChild, validate(listBranchesSchema), getChatBranches);

// POST /chats/:id/branches/:anchorMessageId/switch — Switch a branched message slot to another saved sibling version
router.post('/chats/:id/branches/:anchorMessageId/switch', rejectChild, validate(switchBranchSchema), switchBranch);

export default router;
