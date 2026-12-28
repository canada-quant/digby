/**
 * Chat capabilities on the platform API (lane F3, 2026-11-22 — owner: "it needs
 * api as well for digby mcp"). The platform twin of the app's
 * chat-capabilities routes, mounted INSIDE platform.routes.ts behind
 * authenticatePlatform + the 300/min limiter (the platform-account.routes.ts
 * pattern). Each route is a thin transport over the SAME service the chat side
 * panel and the in-loop tools use — no second implementation.
 *
 * Scopes (middleware/agent-auth.ts — the existing chat scopes, no new ones):
 *   chats:read   GET  /chats/:id/capabilities, GET /templates
 *   chats:write  POST /chats/:id/capabilities, POST /chats/from-template/:templateId
 *
 * WHO MAY DO WHAT (chat-capabilities.types.ts chatCapabilityDirection — the
 * rule the in-loop tool keeps):
 *   off / pause    any caller with chats:write (turning things off always works);
 *   on             chats:write (a template, inbox watching, resume, a rename);
 *   external       reach.connect / team.publish / template.share let OTHER
 *                  people reach the chat or a template — the OWNER's own
 *                  session (JWT) only; every `dgt_` agent token is refused
 *                  (403 owner_session_required), whatever its scopes. In a chat
 *                  the same change stages a never-autonomous confirmation card;
 *                  production has no "machine-issued token" class to tell apart
 *                  (every token is minted by the owner in Account → Developer,
 *                  and every token call is agent origin), so the platform
 *                  treats every token as one — the PUT /chats/:id/autonomy rule.
 * Owner-only (a chat the caller does not own is a 404), Digby Kids refused
 * (rejectChild here, the service again), every write audited (Activity,
 * via: agent_token | jwt, ids and kinds only).
 *
 * IMPORT DISCIPLINE: the service loads by dynamic import inside each handler
 * (route-posture.test.ts imports platform.routes with platform.service mocked).
 */

import { Router, Response } from 'express';
import { z } from 'zod';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { validate } from '../../../middleware/validate';
import { rejectChild } from '../../../middleware/auth';
import { requireScope, PlatformRequest } from '../../../middleware/agent-auth';
import { uuidString } from '../../../utils/zod-uuid';
import { chatCapabilityChangeBody } from '../chat-capabilities/chat-capabilities.validation';
import { chatCapabilityDirection } from '../chat-capabilities/chat-capabilities.types';

const router = Router();

export const platformChatCapabilitiesSchema = z.object({ params: z.object({ id: uuidString('Invalid chat ID') }) });
export const platformSetChatCapabilitySchema = z.object({ params: z.object({ id: uuidString('Invalid chat ID') }), body: chatCapabilityChangeBody });
export const platformFromTemplateSchema = z.object({ params: z.object({ templateId: uuidString('Invalid template ID') }) });

/** Status mapping like platform-account.routes' handle(). */
const handle = (fn: (req: PlatformRequest, res: Response) => Promise<void>) => {
  return async (req: PlatformRequest, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err: any) {
      if (err && err.name !== 'ZodError' && typeof err.statusCode === 'number' && err.statusCode < 500) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      logger.error(`platform API ${req.method} ${req.path} error:`, err);
      res.status(500).json({ error: 'Platform request failed' });
    }
  };
};

const viaAgentToken = (req: PlatformRequest) => req.agentScopes != null;
const viewerOf = (req: PlatformRequest) => ({
  id: req.user!.id,
  role: (req.user as any)?.role ?? null,
  email: (req.user as any)?.email ?? null,
  isChild: (req.user as any)?.isChild === true,
});

async function audit(req: PlatformRequest, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({
      data: { userId: req.user!.id, action, resource: 'platform', metadata: { ...metadata, via: viaAgentToken(req) ? 'agent_token' : 'jwt' } as any },
    });
  } catch (err: any) {
    logger.warn(`platform audit write failed (${action}): ${err?.message ?? err}`);
  }
}

/** The 403 an agent token gets for a change that lets other people in. */
export const OWNER_SESSION_REQUIRED = Object.freeze({
  error: 'Letting other people reach a chat (a Slack or Teams channel, meetings, a team, a shared template) needs the owner, in the Digby app — an agent token cannot turn it on.',
  code: 'owner_session_required',
});

// GET /chats/:id/capabilities — What this chat can do (template, let others reach it, watch the inbox & calendar, share with the team, background work) and what this Digby offers (owner-only)
router.get('/chats/:id/capabilities', rejectChild, requireScope('chats:read'), validate(platformChatCapabilitiesSchema), handle(async (req, res) => {
  const { getChatCapabilities } = await import('../chat-capabilities/chat-capabilities.service');
  res.json(await getChatCapabilities(viewerOf(req), req.params.id as string));
}));

// POST /chats/:id/capabilities — Change one setting of this chat ({ kind, … }); external kinds return 403 owner_session_required for agent tokens (owner JWT only)
router.post('/chats/:id/capabilities', rejectChild, requireScope('chats:write'), validate(platformSetChatCapabilitySchema), handle(async (req, res) => {
  const direction = chatCapabilityDirection(req.body?.kind);
  if (direction === 'external' && viaAgentToken(req)) {
    await audit(req, 'platform.chat_capability_refused', { chatId: req.params.id, kind: req.body?.kind, reason: 'owner_session_required' });
    res.status(403).json(OWNER_SESSION_REQUIRED);
    return;
  }
  const { setChatCapability } = await import('../chat-capabilities/chat-capabilities.service');
  const out = await setChatCapability(viewerOf(req), req.params.id as string, req.body);
  await audit(req, 'platform.chat_capability', { chatId: req.params.id, kind: req.body.kind, direction, ...(req.body.provider ? { provider: req.body.provider } : {}) });
  res.json(out);
}));

// GET /templates — Templates to start a new chat from: mine, shared with me, the workspace gallery, and chats teammates shared with my team
router.get('/templates', rejectChild, requireScope('chats:read'), handle(async (req, res) => {
  const { listTemplates } = await import('../chat-capabilities/chat-capabilities.service');
  res.json(await listTemplates(viewerOf(req)));
}));

// POST /chats/from-template/:templateId — Start a new chat from a template (or open my own conversation with a chat shared with my team)
router.post('/chats/from-template/:templateId', rejectChild, requireScope('chats:write'), validate(platformFromTemplateSchema), handle(async (req, res) => {
  const { startFromTemplate } = await import('../chat-capabilities/chat-capabilities.service');
  const out = await startFromTemplate(viewerOf(req), req.params.templateId as string);
  await audit(req, 'platform.chat_from_template', { chatId: out.chatId, kind: out.kind });
  res.status(201).json(out);
}));

export default router;
