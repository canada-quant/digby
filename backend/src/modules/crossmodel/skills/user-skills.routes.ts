/**
 * ENG-6 — user-scope skills: router (Account → Skills). A personal library of
 * SKILL.md skills the agent sees as a bounded index and loads on demand.
 *
 * AUTH IS APP-LEVEL (the CHAT-9 prompts idiom): this router has NO internal
 * `authenticate` — app.ts's single guard covers it — and it is mounted at the
 * bare API prefix so it inherits that guard. Every handler is scoped to the
 * caller (another user's skill id is a 404, see the service).
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild, per route). Digby Kids
 * has no skill library and its runs carry no skills (skills/run-skills.ts).
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { createSkill, deleteSkill, getSkill, importSkill, listSkills, updateSkill } from './user-skills.controller';
import { SKILL_NAME_RE, USER_SKILL_LIMITS } from './user-skills.service';

// A NUL character cannot be stored in a Postgres TEXT column (it would surface
// as a 500); refuse it as a validation error instead.
const NO_NUL = (s: string) => !s.includes('\u0000');
const KB = Math.round(USER_SKILL_LIMITS.bodyMaxBytes / 1024);

// " Release-Notes " → "release-notes": surrounding space is forgiven and letters
// are lowercased; then the name must match the SKILL.md name pattern (a space
// inside the name is refused, never rewritten).
const nameField = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .pipe(z.string().regex(
    SKILL_NAME_RE,
    'Name must be 1–64 characters of lowercase letters, digits and hyphens, starting with a letter or digit',
  ));

const descriptionField = z
  .string()
  .trim()
  .min(1, 'Give the skill a one-line description — it is what Digby reads to decide when to use it')
  .max(USER_SKILL_LIMITS.descriptionMax, `Description must be at most ${USER_SKILL_LIMITS.descriptionMax.toLocaleString('en-US')} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Description must be a single line')
  .refine(NO_NUL, 'Description contains an invalid character');

// The body is kept exactly as written (no trim — Markdown indentation and blank
// lines are part of it), but it must have some non-space content. Bounded in
// UTF-8 BYTES, the unit the 64 KB SKILL.md limit is stated in.
const bodyField = z
  .string()
  .refine((s) => s.trim().length > 0, 'Instructions cannot be empty')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= USER_SKILL_LIMITS.bodyMaxBytes, `Instructions must be at most ${KB} KB`)
  .refine(NO_NUL, 'Instructions contain an invalid character');

const contentField = z
  .string()
  .refine((s) => s.trim().length > 0, 'Paste or choose a SKILL.md file')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= USER_SKILL_LIMITS.bodyMaxBytes, `SKILL.md must be at most ${KB} KB`);

const idParams = z.object({ id: uuidString('Invalid skill ID') });

export const createSkillSchema = z.object({
  body: z.object({ name: nameField, description: descriptionField, body: bodyField }),
});

export const importSkillSchema = z.object({
  body: z.object({ content: contentField, name: nameField.optional() }),
});

export const updateSkillSchema = z.object({
  params: idParams,
  body: z
    .object({ name: nameField.optional(), description: descriptionField.optional(), body: bodyField.optional() })
    .refine((b) => b.name !== undefined || b.description !== undefined || b.body !== undefined, 'Nothing to update'),
});

export const skillIdSchema = z.object({ params: idParams });

const router = Router();

// GET /skills — List the caller's skills (name, description), alphabetical by name
router.get('/skills', rejectChild, listSkills);

// POST /skills — Add a skill (name, description, body); 409 on a name clash, 400 at the 50-skill cap
router.post('/skills', rejectChild, validate(createSkillSchema), createSkill);

// POST /skills/import — Add a skill from the text of a SKILL.md file (front-matter name + description, Markdown body)
router.post('/skills/import', rejectChild, validate(importSkillSchema), importSkill);

// GET /skills/:id — Get one of the caller's skills, with its instructions
router.get('/skills/:id', rejectChild, validate(skillIdSchema), getSkill);

// PATCH /skills/:id — Edit or rename a skill (any of name, description, body)
router.patch('/skills/:id', rejectChild, validate(updateSkillSchema), updateSkill);

// DELETE /skills/:id — Delete a skill
router.delete('/skills/:id', rejectChild, validate(skillIdSchema), deleteSkill);

export default router;
