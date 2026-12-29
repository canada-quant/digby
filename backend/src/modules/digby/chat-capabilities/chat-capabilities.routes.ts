/**
 * F1 chat capabilities (owner 2026-11-22: "everything is a chat") — router.
 *
 * AUTH IS APP-LEVEL: like assistants.routes.ts this router has NO internal
 * `authenticate` — app.ts's single guard covers it (guests never reach it) —
 * and it is mounted at the bare API prefix (mountApi).
 *
 * MOUNT ORDER: after the guard and right after the assistants router, BEFORE
 * projectsRoutes (the first router with a blanket router.use(rejectChild)) — a
 * Digby Kids account must still reach the template list and start a chat from
 * a template its parent or an admin shared (the assistants rule it reuses).
 * Pinned by route-posture.test.ts.
 *
 * CHILD ACCOUNTS: GET /templates and POST /chats/from-template/:templateId
 * carry no rejectChild (the service narrows a kid to what was shared with it);
 * the capability routes are adult-only (rejectChild, per route) and the
 * service refuses a kid again.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { chatCapabilityChangeBody } from './chat-capabilities.validation';
import { changeCapability, fromTemplate, getCapabilities, templates } from './chat-capabilities.controller';

const chatIdParams = z.object({ id: uuidString('Invalid chat ID') });

export const capabilitiesSchema = z.object({ params: chatIdParams });
export const changeCapabilitySchema = z.object({ params: chatIdParams, body: chatCapabilityChangeBody });
export const fromTemplateSchema = z.object({ params: z.object({ templateId: uuidString('Invalid template ID') }) });

const router = Router();

// GET /templates — Templates to start a new chat from: mine, shared with me, the workspace gallery, and chats teammates shared with my team
router.get('/templates', templates);

// POST /chats/from-template/:templateId — Start a new chat from a template (or open my own conversation with a chat shared with my team)
router.post('/chats/from-template/:templateId', validate(fromTemplateSchema), fromTemplate);

// GET /chats/:id/capabilities — What this chat can do: template, let others reach it, watch my inbox & calendar, share with my team, background work (owner-only)
router.get('/chats/:id/capabilities', rejectChild, validate(capabilitiesSchema), getCapabilities);

// POST /chats/:id/capabilities — Change one capability of this chat ({ kind, … }); answers the capabilities after it (owner-only)
router.post('/chats/:id/capabilities', rejectChild, validate(changeCapabilitySchema), changeCapability);

export default router;
