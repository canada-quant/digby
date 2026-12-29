/**
 * ENG-6 — user-scope skills: router (Account → Skills). A personal library of
 * SKILL.md skills the agent sees as a bounded index and loads on demand.
 *
 * AUTH IS APP-LEVEL (the single-guard contract, route-posture.test.ts): this router has NO internal
 * `authenticate` — app.ts's single guard covers it — and it is mounted at the
 * bare API prefix so it inherits that guard. Every handler is scoped to the
 * caller (another user's skill id is a 404, see the service).
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild, per route). Digby Kids
 * has no skill library and its runs carry no skills (skills/run-skills.ts).
 *
 * Ported from the public repo (canada-quant/digby b9dda22, PR #90 — ENG-6).
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import {
  createSkill,
  deleteSkill,
  exportSkillBlueprintHandler,
  getSkill,
  getSkillCurator,
  getSkillHub,
  getSkillHygieneHandler,
  getSkillRoi,
  importSkill,
  importSkillFromUrl,
  learnSkillFromChat,
  listReferencesForSkillHandler,
  listRevisionsForSkillHandler,
  listSkillRevisionsHandler,
  listSkills,
  postSkillCuratorAction,
  postSkillCuratorDismissOverlap,
  postSkillCuratorMerge,
  postSkillHubPreview,
  postSkillPin,
  previewSkillBlueprintHandler,
  recordSkillRoiOutcome,
  rollbackSkillRevisionHandler,
  updateSkill,
} from './user-skills.controller';
import { SKILL_NAME_RE, USER_SKILL_LIMITS } from './user-skills.service';
import { SKILL_LEDGER_LIMITS } from './skill-ledger.service';
import {
  SKILL_CURATOR_ACTIONS,
  SKILL_ROI_LIMITS,
  SKILL_ROI_OUTCOMES,
  normalizeSkillRoiKey,
} from './skill-roi.service';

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

export const previewBlueprintSchema = z.object({
  body: z.object({ content: contentField, fallbackName: nameField.optional() }),
});

export const importSkillFromUrlSchema = z.object({
  body: z.object({
    url: z.string().trim().min(1, 'Provide a SKILL.md URL').max(1024, 'URL is too long').refine(NO_NUL, 'URL contains an invalid character'),
    name: nameField.optional(),
  }),
});

export const updateSkillSchema = z.object({
  params: idParams,
  body: z
    .object({ name: nameField.optional(), description: descriptionField.optional(), body: bodyField.optional() })
    .refine((b) => b.name !== undefined || b.description !== undefined || b.body !== undefined, 'Nothing to update'),
});

export const skillIdSchema = z.object({ params: idParams });

const skillKeyField = z
  .string()
  .trim()
  .min(1, 'skillKey is required')
  .max(SKILL_ROI_LIMITS.keyMaxChars, `skillKey must be at most ${SKILL_ROI_LIMITS.keyMaxChars} characters`)
  .refine(NO_NUL, 'skillKey contains an invalid character')
  .refine((s) => normalizeSkillRoiKey(s).length > 0, 'skillKey must contain letters or digits');

export const recordSkillOutcomeSchema = z.object({
  body: z.object({
    skillKey: skillKeyField,
    outcome: z.enum(SKILL_ROI_OUTCOMES),
    latencyMs: z.number().finite().min(0).max(SKILL_ROI_LIMITS.maxLatencyMs).optional(),
    note: z
      .string()
      .max(SKILL_ROI_LIMITS.noteMaxChars, `Note must be at most ${SKILL_ROI_LIMITS.noteMaxChars} characters`)
      .refine(NO_NUL, 'Note contains an invalid character')
      .optional(),
  }),
});

export const learnFromChatSchema = z.object({
  body: z.object({
    title: z
      .string()
      .trim()
      .min(1, 'Title is required')
      .max(SKILL_ROI_LIMITS.titleMaxChars, `Title must be at most ${SKILL_ROI_LIMITS.titleMaxChars} characters`)
      .refine((s) => !/[\r\n]/.test(s), 'Title must be a single line')
      .refine(NO_NUL, 'Title contains an invalid character'),
    instruction: z
      .string()
      .trim()
      .min(8, 'Instruction must be at least 8 characters')
      .max(SKILL_ROI_LIMITS.instructionMaxChars, `Instruction must be at most ${SKILL_ROI_LIMITS.instructionMaxChars.toLocaleString('en-US')} characters`)
      .refine(NO_NUL, 'Instruction contains an invalid character'),
    triggerHint: z
      .string()
      .trim()
      .max(SKILL_ROI_LIMITS.triggerHintMaxChars, `Trigger hint must be at most ${SKILL_ROI_LIMITS.triggerHintMaxChars} characters`)
      .refine((s) => !/[\r\n]/.test(s), 'Trigger hint must be a single line')
      .refine(NO_NUL, 'Trigger hint contains an invalid character')
      .optional(),
    sourceChatId: uuidString('Invalid chat ID').nullable().optional(),
  }),
});

export const curatorActionSchema = z.object({
  body: z.object({
    skillKey: skillKeyField,
    action: z.enum(SKILL_CURATOR_ACTIONS),
  }),
});

export const skillHubSearchSchema = z.object({
  query: z.object({
    q: z.string().max(200).optional(),
    category: z.string().max(80).optional(),
    live: z.enum(['0', '1', 'true', 'false']).optional(),
    limit: z.preprocess(
      (v) => (v === undefined || v === '' ? undefined : Number(v)),
      z.number().int().min(1).max(50).optional(),
    ),
  }),
});

export const skillHubPreviewSchema = z.object({
  body: z.object({
    url: z.string().trim().min(1, 'Provide a SKILL.md URL').max(1024, 'URL is too long').refine(NO_NUL, 'URL contains an invalid character'),
  }),
});

export const curatorOverlapSchema = z.object({
  body: z.object({
    primaryId: uuidString('Invalid primary skill ID'),
    secondaryId: uuidString('Invalid secondary skill ID'),
  }),
});

export const skillPinSchema = z.object({
  params: idParams,
  body: z.object({
    pinned: z.boolean(),
  }),
});

const revisionLimitQuery = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : Number(v)),
  z.number().int().min(1).max(SKILL_LEDGER_LIMITS.maxRevisionsPerUser).optional(),
);

const revIdParams = z.object({
  revId: z
    .string()
    .trim()
    .min(1, 'Revision ID is required')
    .max(96, 'Invalid revision ID')
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid revision ID'),
});

export const listSkillRevisionsSchema = z.object({
  query: z.object({
    skillName: nameField.optional(),
    limit: revisionLimitQuery,
  }),
});

export const rollbackSkillRevisionSchema = z.object({
  params: revIdParams,
  body: z
    .object({
      mode: z.enum(['undo', 'restore_next', 'restore']).optional(),
      reason: z
        .string()
        .trim()
        .max(SKILL_LEDGER_LIMITS.reasonMaxChars, `Reason must be at most ${SKILL_LEDGER_LIMITS.reasonMaxChars} characters`)
        .refine(NO_NUL, 'Reason contains an invalid character')
        .optional(),
    })
    .optional(),
});

export const listRevisionsForSkillSchema = z.object({
  params: idParams,
  query: z.object({
    limit: revisionLimitQuery,
  }),
});

const router = Router();

// GET /skills — List the caller's skills (name, description), alphabetical by name
router.get('/skills', rejectChild, listSkills);

// POST /skills — Add a skill (name, description, body); 409 on a name clash, 400 at the 50-skill cap
router.post('/skills', rejectChild, validate(createSkillSchema), createSkill);

// POST /skills/import — Add a skill from the text of a SKILL.md file (front-matter name + description, Markdown body)
router.post('/skills/import', rejectChild, validate(importSkillSchema), importSkill);

// POST /skills/blueprint/preview — Parse and validate a shareable SKILL.md blueprint (schedule, inputs, tags) without saving
router.post('/skills/blueprint/preview', rejectChild, validate(previewBlueprintSchema), previewSkillBlueprintHandler);

// GET /skills/hygiene — Deterministic duplicate, trigger-overlap, oversized, and stale skill library hygiene report
router.get('/skills/hygiene', rejectChild, getSkillHygieneHandler);

// GET /skills/hub — Search the curated offline SKILL.md catalog (+ optional live GitHub search)
router.get('/skills/hub', rejectChild, validate(skillHubSearchSchema), getSkillHub);

// POST /skills/hub/preview — Fetch, parse, and security-scan a remote SKILL.md URL without installing
router.post('/skills/hub/preview', rejectChild, validate(skillHubPreviewSchema), postSkillHubPreview);

// POST /skills/import-url — Fetch, verify, scan, and save a SKILL.md from an allowlisted HTTPS URL (agentskills.io, GitHub)
router.post('/skills/import-url', rejectChild, validate(importSkillFromUrlSchema), importSkillFromUrl);

// GET /skills/roi — Per-skill ROI metrics and non-destructive 90-day curator report (keep, proposeEdit, proposeRetire)
router.get('/skills/roi', rejectChild, getSkillRoi);

// POST /skills/roi/outcome — Record an explicit skill execution outcome (verified_completion, owner_edit, rejection, or error)
router.post('/skills/roi/outcome', rejectChild, validate(recordSkillOutcomeSchema), recordSkillRoiOutcome);

// GET /skills/curator — Non-destructive 90-day skill curator report (keep, proposeEdit, proposeRetire)
router.get('/skills/curator', rejectChild, getSkillCurator);

// POST /skills/curator/action — 1-click Keep or Archive decision for a curated skill
router.post('/skills/curator/action', rejectChild, validate(curatorActionSchema), postSkillCuratorAction);

// POST /skills/curator/merge — Fail-closed merge of two overlapping user skills (backs up both skills in SHA-256 revision ledger)
router.post('/skills/curator/merge', rejectChild, validate(curatorOverlapSchema), postSkillCuratorMerge);

// POST /skills/curator/dismiss-overlap — Dismiss an overlapping-skills merge proposal until either skill changes
router.post('/skills/curator/dismiss-overlap', rejectChild, validate(curatorOverlapSchema), postSkillCuratorDismissOverlap);

// POST /skills/learn — Quick-capture a reusable workflow learning from chat (/learn) with secret scrubbing and initialized ROI baseline
router.post('/skills/learn', rejectChild, validate(learnFromChatSchema), learnSkillFromChat);

// GET /skills/revisions — List SHA-256 skill revision ledger snapshots for the caller (before /skills/:id)
router.get('/skills/revisions', rejectChild, validate(listSkillRevisionsSchema), listSkillRevisionsHandler);

// POST /skills/revisions/:revId/rollback — Atomically roll back a skill revision (and attached references)
router.post('/skills/revisions/:revId/rollback', rejectChild, validate(rollbackSkillRevisionSchema), rollbackSkillRevisionHandler);

// GET /skills/:id/revisions — List SHA-256 revisions for one owned skill
router.get('/skills/:id/revisions', rejectChild, validate(listRevisionsForSkillSchema), listRevisionsForSkillHandler);

// GET /skills/:id/references — List attached multi-file references for one owned skill
router.get('/skills/:id/references', rejectChild, validate(skillIdSchema), listReferencesForSkillHandler);

// GET /skills/:id/blueprint — Export one owned skill as a portable SKILL.md blueprint
router.get('/skills/:id/blueprint', rejectChild, validate(skillIdSchema), exportSkillBlueprintHandler);

// POST /skills/:id/pin — Pin or unpin an owned skill to protect it from curator merge/retire proposals
router.post('/skills/:id/pin', rejectChild, validate(skillPinSchema), postSkillPin);

// GET /skills/:id — Get one of the caller's skills, with its instructions
router.get('/skills/:id', rejectChild, validate(skillIdSchema), getSkill);

// PATCH /skills/:id — Edit or rename a skill (any of name, description, body)
router.patch('/skills/:id', rejectChild, validate(updateSkillSchema), updateSkill);

// DELETE /skills/:id — Delete a skill
router.delete('/skills/:id', rejectChild, validate(skillIdSchema), deleteSkill);

export default router;
