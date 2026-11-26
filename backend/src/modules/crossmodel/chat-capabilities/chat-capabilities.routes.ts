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
import { ASSISTANT_LIMITS } from '../assistants/assistant-limits';
import { NAMED_AGENT_LIMITS } from '../named-agents/named-agent-limits';
import { CHANNEL_LIMITS } from '../channel-agents/channel-binding';
import { CHAT_CAPABILITY_KINDS, REACH_PROVIDERS } from './chat-capabilities.types';
import { changeCapability, fromTemplate, getCapabilities, templates } from './chat-capabilities.controller';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface as a 500).
const NO_NUL = (s: string) => !s.includes('\u0000');

const oneLine = (max: number, what: string) => z
  .string()
  .trim()
  .max(max, `${what} must be at most ${max} characters`)
  .refine((s) => !/[\r\n]/.test(s), `${what} must be a single line`)
  .refine(NO_NUL, `${what} contains an invalid character`);

const changeBody = z.object({
  kind: z.enum(CHAT_CAPABILITY_KINDS as unknown as [string, ...string[]], 'Unknown change'),
  // template.save / identity.rename
  name: oneLine(Math.min(ASSISTANT_LIMITS.nameMax, NAMED_AGENT_LIMITS.nameMax), 'Name').optional(),
  description: oneLine(ASSISTANT_LIMITS.descriptionMax, 'Description').optional(),
  emoji: z.string().trim().max(ASSISTANT_LIMITS.emojiMax, 'Use a single emoji').refine((s) => !/[\r\n\u0000]/.test(s), 'Use a single emoji').transform((s) => s || null).nullable().optional(),
  starters: z.array(oneLine(ASSISTANT_LIMITS.starterMax, 'A starter prompt')).max(ASSISTANT_LIMITS.startersMax, `Up to ${ASSISTANT_LIMITS.startersMax} starter prompts`).optional(),
  // template.share
  templateId: uuidString('Invalid template ID').optional(),
  email: z.string().trim().max(320).pipe(z.email('Enter a valid email')).optional(),
  groupId: uuidString('Invalid group id').optional(),
  gallery: z.boolean().optional(),
  // template.share (gallery) / team.publish
  organizationId: uuidString('Invalid team id').optional(),
  // reach.connect / reach.disconnect (the channel ids are validated by the channel service itself)
  provider: z.enum(REACH_PROVIDERS as unknown as [string, ...string[]], 'Unknown place').optional(),
  workspaceId: oneLine(200, 'Workspace').optional(),
  channelId: oneLine(300, 'Channel').optional(),
  channelName: oneLine(CHANNEL_LIMITS.channelNameMax, 'Channel name').nullable().optional(),
  mode: z.enum(['mentions', 'watch'], 'Choose mentions or watch').optional(),
  bindingId: oneLine(64, 'Connection').optional(),
  // inbox_watch.enable
  sources: z.object({ mail: z.boolean().optional(), calendar: z.boolean().optional(), documents: z.boolean().optional() }).optional(),
  // team.publish
  everyone: z.boolean().optional(),
});

const chatIdParams = z.object({ id: uuidString('Invalid chat ID') });

export const capabilitiesSchema = z.object({ params: chatIdParams });
export const changeCapabilitySchema = z.object({ params: chatIdParams, body: changeBody });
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
