/**
 * Assistants (CHAT-11) — router.
 *
 * AUTH IS APP-LEVEL: like prompt-templates.routes.ts this router has NO
 * internal `authenticate` — app.ts's single guard covers it (guests never
 * reach it) — and it is mounted at the bare API prefix so it inherits that
 * guard. Every handler is scoped to the caller by ownership or share inside
 * the query (assistant-access.ts).
 *
 * CHILD ACCOUNTS (Digby Kids) may LIST, READ and START A CHAT with an
 * assistant their parent or an admin shared with them — those three routes
 * carry no rejectChild and the service narrows a kid's scope to exactly those
 * shares. Every route that creates, edits, shares, deletes, duplicates, or
 * browses the org gallery is refused to a kid (rejectChild, per route — the
 * chat-transfer idiom).
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { ASSISTANT_LIMITS, ASSISTANT_VISIBILITIES } from './assistant-limits';
import { ASSISTANT_TOOL_GROUP_IDS } from './assistant-tools';
import {
  create, duplicate, gallery, get, groups, list, meta, remove, share, shares, startChat, unshare, update,
} from './assistants.controller';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface
// as a 500); refuse it as a validation error instead.
const NO_NUL = (s: string) => !s.includes('\u0000');

const nameField = z
  .string()
  .trim()
  .min(1, 'Give the assistant a name')
  .max(ASSISTANT_LIMITS.nameMax, `Name must be at most ${ASSISTANT_LIMITS.nameMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Name must be a single line')
  .refine(NO_NUL, 'Name contains an invalid character');

const descriptionField = z
  .string()
  .trim()
  .max(ASSISTANT_LIMITS.descriptionMax, `Description must be at most ${ASSISTANT_LIMITS.descriptionMax} characters`)
  .refine(NO_NUL, 'Description contains an invalid character');

const emojiField = z
  .string()
  .trim()
  .max(ASSISTANT_LIMITS.emojiMax, 'Use a single emoji')
  .refine((s) => !/[\r\n\u0000]/.test(s), 'Use a single emoji')
  .transform((s) => s || null)
  .nullable();

// Instructions keep their formatting (no trim of inner whitespace).
const instructionsField = z
  .string()
  .max(ASSISTANT_LIMITS.instructionsMax, `Instructions must be at most ${ASSISTANT_LIMITS.instructionsMax.toLocaleString('en-US')} characters`)
  .refine(NO_NUL, 'Instructions contain an invalid character');

const startersField = z
  .array(
    z.string()
      .trim()
      .max(ASSISTANT_LIMITS.starterMax, `A starter prompt must be at most ${ASSISTANT_LIMITS.starterMax} characters`)
      .refine(NO_NUL, 'A starter prompt contains an invalid character'),
  )
  .max(ASSISTANT_LIMITS.startersMax, `Up to ${ASSISTANT_LIMITS.startersMax} starter prompts`);

const knowledgeField = z
  .array(uuidString('Invalid knowledge document id'))
  .max(ASSISTANT_LIMITS.knowledgeMax, `Up to ${ASSISTANT_LIMITS.knowledgeMax} knowledge items`);

// null = the default tool set; an array NARROWS the run to those groups.
const toolGroupsField = z
  .array(z.enum(ASSISTANT_TOOL_GROUP_IDS as unknown as [string, ...string[]], 'Unknown tool group'))
  .max(ASSISTANT_TOOL_GROUP_IDS.length)
  .nullable();

// Admin-only (the service refuses a non-admin's model with a 403).
const modelField = z.string().trim().max(200, 'Model id too long').refine(NO_NUL, 'Invalid model id').nullable();

const visibilityField = z.enum(ASSISTANT_VISIBILITIES as unknown as [string, ...string[]], 'Visibility must be private, shared or org');

const assistantBody = {
  name: nameField,
  description: descriptionField.optional(),
  emoji: emojiField.optional(),
  instructions: instructionsField.optional(),
  starters: startersField.optional(),
  knowledgeDocumentIds: knowledgeField.optional(),
  toolGroups: toolGroupsField.optional(),
  model: modelField.optional(),
  visibility: visibilityField.optional(),
  organizationId: uuidString('Invalid workspace id').nullable().optional(),
};

const idParams = z.object({ id: uuidString('Invalid assistant ID') });

export const createAssistantSchema = z.object({ body: z.object(assistantBody) });

export const updateAssistantSchema = z.object({
  params: idParams,
  body: z
    .object({ ...assistantBody, name: nameField.optional() })
    .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update'),
});

export const assistantIdSchema = z.object({ params: idParams });

export const gallerySchema = z.object({
  query: z.object({
    q: z.string().trim().max(ASSISTANT_LIMITS.searchMax).optional(),
    offset: z.coerce.number().int().min(0).max(100_000).optional(),
    limit: z.coerce.number().int().min(1).max(ASSISTANT_LIMITS.galleryPageMax).optional(),
  }),
});

export const addShareSchema = z.object({
  params: idParams,
  body: z
    .object({
      email: z.string().trim().max(320).pipe(z.email('Enter a valid email')).optional(),
      groupId: uuidString('Invalid group id').optional(),
    })
    .refine((b) => (b.email ? 1 : 0) + (b.groupId ? 1 : 0) === 1, 'Give either an email or a group'),
});

export const removeShareSchema = z.object({
  params: z.object({ id: uuidString('Invalid assistant ID'), shareId: uuidString('Invalid share ID') }),
});

const router = Router();

// GET /assistants — List my assistants and the ones shared with me (kids: those their parent or an admin shared)
router.get('/assistants', list);

// GET /assistants/gallery — Browse and search the org gallery (paginated: q, offset, limit)
router.get('/assistants/gallery', rejectChild, validate(gallerySchema), gallery);

// GET /assistants/meta — Builder metadata: bounds, tool groups, my knowledge documents, my workspaces (+ models for admins)
router.get('/assistants/meta', rejectChild, meta);

// GET /assistants/groups — The groups I can share an assistant with
router.get('/assistants/groups', rejectChild, groups);

// POST /assistants — Create an assistant (400 at the 50-assistant cap; model is admin-only)
router.post('/assistants', rejectChild, validate(createAssistantSchema), create);

// GET /assistants/:id — Get an assistant I own, was shared, or can see in the org gallery
router.get('/assistants/:id', validate(assistantIdSchema), get);

// PATCH /assistants/:id — Edit an assistant (owner or admin; model is admin-only; knowledge is owner-only)
router.patch('/assistants/:id', rejectChild, validate(updateAssistantSchema), update);

// DELETE /assistants/:id — Delete an assistant (owner or admin); its chats continue as normal chats
router.delete('/assistants/:id', rejectChild, validate(assistantIdSchema), remove);

// POST /assistants/:id/duplicate — Copy an assistant into my own (private, no model, no borrowed knowledge)
router.post('/assistants/:id/duplicate', rejectChild, validate(assistantIdSchema), duplicate);

// GET /assistants/:id/shares — List who an assistant is shared with (owner or admin)
router.get('/assistants/:id/shares', rejectChild, validate(assistantIdSchema), shares);

// POST /assistants/:id/shares — Share an assistant with a user (email) or a group
router.post('/assistants/:id/shares', rejectChild, validate(addShareSchema), share);

// DELETE /assistants/:id/shares/:shareId — Stop sharing with a user or group
router.delete('/assistants/:id/shares/:shareId', rejectChild, validate(removeShareSchema), unshare);

// POST /assistants/:id/chats — Start a chat with an assistant
router.post('/assistants/:id/chats', validate(assistantIdSchema), startChat);

export default router;
