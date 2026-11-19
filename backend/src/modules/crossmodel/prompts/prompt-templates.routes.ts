/**
 * Saved prompts — router (CHAT-9). A personal prompt library the chat composer
 * offers as `/command`s.
 *
 * AUTH IS APP-LEVEL: like chat-transfer.routes.ts this router has NO internal
 * `authenticate` — app.ts's single guard covers it — and it is mounted at the
 * bare API prefix so it inherits that guard. Every handler is scoped to the
 * caller (another user's prompt id is a 404, see the service).
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild, per route — the
 * chat-transfer idiom, so the refusal is scoped to exactly these paths). Digby
 * Kids has no settings page to manage prompts from, and the kid composer offers
 * no `/` picker.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { createPrompt, deletePrompt, getPrompt, listPrompts, updatePrompt } from './prompt-templates.controller';
import { PROMPT_COMMAND_RE, PROMPT_LIMITS } from './prompt-templates.service';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface
// as a 500); refuse it as a validation error instead.
const NO_NUL = (s: string) => !s.includes('\u0000');

const nameField = z
  .string()
  .trim()
  .min(1, 'Give the prompt a name')
  .max(PROMPT_LIMITS.nameMax, `Name must be at most ${PROMPT_LIMITS.nameMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Name must be a single line')
  .refine(NO_NUL, 'Name contains an invalid character');

// "/Standup " → "standup": a leading slash and surrounding space are forgiven,
// letters are lowercased; then the slug must match the command pattern.
const commandField = z
  .string()
  .trim()
  .transform((s) => s.replace(/^\//, '').toLowerCase())
  .pipe(z.string().regex(
    PROMPT_COMMAND_RE,
    'Command must be 1–32 characters of lowercase letters, digits and hyphens, starting with a letter or digit',
  ));

// The body is kept exactly as written (no trim — indentation and blank lines
// are part of a prompt), but it must have some non-space content.
const bodyField = z
  .string()
  .max(PROMPT_LIMITS.bodyMax, `Prompt text must be at most ${PROMPT_LIMITS.bodyMax.toLocaleString('en-US')} characters`)
  .refine((s) => s.trim().length > 0, 'Prompt text cannot be empty')
  .refine(NO_NUL, 'Prompt text contains an invalid character');

const idParams = z.object({ id: uuidString('Invalid prompt ID') });

export const createPromptSchema = z.object({
  body: z.object({ name: nameField, command: commandField, body: bodyField }),
});

export const updatePromptSchema = z.object({
  params: idParams,
  body: z
    .object({ name: nameField.optional(), command: commandField.optional(), body: bodyField.optional() })
    .refine((b) => b.name !== undefined || b.command !== undefined || b.body !== undefined, 'Nothing to update'),
});

export const promptIdSchema = z.object({ params: idParams });

const router = Router();

// GET /prompts — List the caller's saved prompts, alphabetical by command
router.get('/prompts', rejectChild, listPrompts);

// POST /prompts — Save a new prompt (name, command, body); 409 on a command clash, 400 at the 200-prompt cap
router.post('/prompts', rejectChild, validate(createPromptSchema), createPrompt);

// GET /prompts/:id — Get one of the caller's saved prompts
router.get('/prompts/:id', rejectChild, validate(promptIdSchema), getPrompt);

// PATCH /prompts/:id — Edit or rename a saved prompt (any of name, command, body)
router.patch('/prompts/:id', rejectChild, validate(updatePromptSchema), updatePrompt);

// DELETE /prompts/:id — Delete a saved prompt
router.delete('/prompts/:id', rejectChild, validate(promptIdSchema), deletePrompt);

export default router;
