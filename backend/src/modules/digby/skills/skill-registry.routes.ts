/**
 * ENG-20 — router: the signed skill registry (browse / install / update),
 * the review of skills Digby proposed, and the registry admin (publish,
 * import, export, revoke, keys, scan findings).
 *
 * AUTH IS APP-LEVEL (the CHAT-9 / ENG-6 idiom): no internal `authenticate` —
 * app.ts's single guard covers it — mounted at the bare API prefix. CHILD
 * ACCOUNTS are refused on every route (rejectChild): Digby Kids has no skill
 * library, no registry and no proposals. The admin routes are ADMIN-gated in
 * each handler (403 { error } before anything is read).
 *
 * Bodies are validated here; a SKILL.md body (`content`) is parsed by the one
 * SKILL.md parser (skill-md.ts). A save the scan refuses is a 422 with the
 * findings; nothing here ever executes a skill.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import {
  acceptSkillSuggestion, adminExport, adminImport, adminPublish, adminRegistry, adminRevoke, adminScan, adminVersion,
  deleteSkillSuggestion, getRegistrySkill, getSkillLibraryEntry, getSkillSuggestion, installSkill, listRegistry,
  listSkillLibrary, listSkillSuggestions, rejectSkillSuggestion, setSkillLibraryHidden, uninstallSkill, updateInstall,
  updateSkillSuggestion,
} from './skill-registry.controller';
import { SKILL_NAME_RE, USER_SKILL_LIMITS } from './user-skills.service';
import { SKILL_VERSION_RE } from './registry-signing';
import { REGISTRY_LIMITS } from './skill-registry.service';

const NO_NUL = (s: string) => !s.includes('\u0000');
const KB = Math.round(USER_SKILL_LIMITS.bodyMaxBytes / 1024);

const nameField = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .pipe(z.string().regex(SKILL_NAME_RE, 'Name must be 1–64 characters of lowercase letters, digits and hyphens, starting with a letter or digit'));

const descriptionField = z
  .string()
  .trim()
  .min(1, 'Give the skill a one-line description — it is what Digby reads to decide when to use it')
  .max(USER_SKILL_LIMITS.descriptionMax, `Description must be at most ${USER_SKILL_LIMITS.descriptionMax.toLocaleString('en-US')} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'Description must be a single line')
  .refine(NO_NUL, 'Description contains an invalid character');

const bodyField = z
  .string()
  .refine((s) => s.trim().length > 0, 'Instructions cannot be empty')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= USER_SKILL_LIMITS.bodyMaxBytes, `Instructions must be at most ${KB} KB`)
  .refine(NO_NUL, 'Instructions contain an invalid character');

const contentField = z
  .string()
  .refine((s) => s.trim().length > 0, 'Paste or choose a SKILL.md file')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= USER_SKILL_LIMITS.bodyMaxBytes, `SKILL.md must be at most ${KB} KB`);

const reasonField = z.string().trim().min(1, 'Give a reason').max(REGISTRY_LIMITS.reasonMax, `A reason must be at most ${REGISTRY_LIMITS.reasonMax} characters`);
const overrideField = z.object({ reason: reasonField }).strict().nullable().optional();

const idParams = z.object({ id: uuidString('Invalid ID') });

/** A skill's text: the three fields, or a SKILL.md (`content`) — exactly one shape. */
const skillTextBody = z
  .object({
    name: nameField.optional(),
    description: descriptionField.optional(),
    body: bodyField.optional(),
    content: contentField.optional(),
  })
  .refine((b) => b.content !== undefined || (b.name !== undefined && b.description !== undefined && b.body !== undefined),
    'Send a name, a description and instructions — or the text of a SKILL.md')
  .refine((b) => b.content === undefined || (b.name === undefined && b.description === undefined && b.body === undefined),
    'Send either the fields or a SKILL.md, not both');

export const registryIdSchema = z.object({ params: idParams });
export const installSchema = z.object({
  params: idParams,
  body: z.object({ versionId: uuidString('Invalid version ID').optional() }).strict().optional().default({}),
});

export const suggestionEditSchema = z.object({
  params: idParams,
  body: z
    .object({ name: nameField.optional(), description: descriptionField.optional(), body: bodyField.optional() })
    .strict()
    .refine((b) => b.name !== undefined || b.description !== undefined || b.body !== undefined, 'Nothing to update'),
});
export const suggestionAcceptSchema = z.object({
  params: idParams,
  body: z.object({ name: nameField.optional(), description: descriptionField.optional(), body: bodyField.optional() }).strict().optional().default({}),
});

export const adminScanSchema = z.object({ body: skillTextBody });
export const adminPublishSchema = z.object({
  body: z
    .object({
      name: nameField.optional(),
      description: descriptionField.optional(),
      body: bodyField.optional(),
      content: contentField.optional(),
      version: z.string().trim().regex(SKILL_VERSION_RE, 'Version must be MAJOR.MINOR.PATCH, e.g. 1.2.0').optional(),
      override: overrideField,
    })
    .refine((b) => b.content !== undefined || (b.name !== undefined && b.description !== undefined && b.body !== undefined),
      'Send a name, a description and instructions — or the text of a SKILL.md')
    .refine((b) => b.content === undefined || (b.name === undefined && b.description === undefined && b.body === undefined),
      'Send either the fields or a SKILL.md, not both'),
});
export const adminImportSchema = z.object({
  body: z.object({
    // The bundle JSON (object) or its text; the service validates its shape and every entry.
    bundle: z.union([z.string().min(2).max(16 * 1024 * 1024), z.record(z.string(), z.unknown())]),
    override: overrideField,
    dryRun: z.boolean().optional(),
  }).strict(),
});
export const adminRevokeSchema = z.object({ params: idParams, body: z.object({ reason: reasonField }).strict() });

const libraryNameParams = z.object({ name: z.string().regex(SKILL_NAME_RE, 'Invalid skill name') });
export const libraryEntrySchema = z.object({ params: libraryNameParams });
export const libraryHideSchema = z.object({ params: libraryNameParams, body: z.object({ hidden: z.boolean() }).strict() });

const router = Router();

// ── The built-in skill library (every adult account) ──
// GET /skill-library — Digby's built-in skills, with which ones you hid or replaced with your own
router.get('/skill-library', rejectChild, listSkillLibrary);
// GET /skill-library/:name — One built-in skill, with its instructions
router.get('/skill-library/:name', rejectChild, validate(libraryEntrySchema), getSkillLibraryEntry);
// PUT /skill-library/:name/hidden — Hide a built-in skill from your chats and coding sessions (or show it again)
router.put('/skill-library/:name/hidden', rejectChild, validate(libraryHideSchema), setSkillLibraryHidden);

// ── The registry, for users ──
// GET /skill-registry — Browse the instance's signed skills, with your installs, their state and update notices
router.get('/skill-registry', rejectChild, listRegistry);
// GET /skill-registry/:id — One registry skill: its versions, signature status, scan and instructions
router.get('/skill-registry/:id', rejectChild, validate(registryIdSchema), getRegistrySkill);
// POST /skill-registry/:id/install — Install a registry skill (the latest verified version, or versionId), pinned to that version
router.post('/skill-registry/:id/install', rejectChild, validate(installSchema), installSkill);
// PATCH /skill-registry/:id/install — Move your install's pin (default: the latest verified version)
router.patch('/skill-registry/:id/install', rejectChild, validate(installSchema), updateInstall);
// DELETE /skill-registry/:id/install — Uninstall a registry skill
router.delete('/skill-registry/:id/install', rejectChild, validate(registryIdSchema), uninstallSkill);

// ── Skills Digby proposed ──
// GET /skill-suggestions — Skills Digby proposed from your chats, waiting for review (plus the recently reviewed)
router.get('/skill-suggestions', rejectChild, listSkillSuggestions);
// GET /skill-suggestions/:id — One suggestion, with its instructions, source chat and scan
router.get('/skill-suggestions/:id', rejectChild, validate(registryIdSchema), getSkillSuggestion);
// PATCH /skill-suggestions/:id — Edit a pending suggestion before you accept it
router.patch('/skill-suggestions/:id', rejectChild, validate(suggestionEditSchema), updateSkillSuggestion);
// POST /skill-suggestions/:id/accept — Accept a suggestion (optionally edited): it becomes one of your skills
router.post('/skill-suggestions/:id/accept', rejectChild, validate(suggestionAcceptSchema), acceptSkillSuggestion);
// POST /skill-suggestions/:id/reject — Reject a suggestion
router.post('/skill-suggestions/:id/reject', rejectChild, validate(registryIdSchema), rejectSkillSuggestion);
// DELETE /skill-suggestions/:id — Delete a suggestion
router.delete('/skill-suggestions/:id', rejectChild, validate(registryIdSchema), deleteSkillSuggestion);

// ── Admin ──
// GET /admin/skill-registry — The registry for admins: publishing status, the trusted keys, every version's signature, scan and installs
router.get('/admin/skill-registry', rejectChild, adminRegistry);
// POST /admin/skill-registry/scan — Scan a skill without saving it (secrets and abuse heuristics, with line references)
router.post('/admin/skill-registry/scan', rejectChild, validate(adminScanSchema), adminScan);
// POST /admin/skill-registry/publish — Publish a new signed version (warnings need an override reason; a block refuses)
router.post('/admin/skill-registry/publish', rejectChild, validate(adminPublishSchema), adminPublish);
// POST /admin/skill-registry/import — Import a signed skill bundle (verified against the trusted keys; no network)
router.post('/admin/skill-registry/import', rejectChild, validate(adminImportSchema), adminImport);
// GET /admin/skill-registry/export — Download the registry as a signed bundle another Digby can import
router.get('/admin/skill-registry/export', rejectChild, adminExport);
// GET /admin/skill-registry/versions/:id — One version with its instructions and scan findings
router.get('/admin/skill-registry/versions/:id', rejectChild, validate(registryIdSchema), adminVersion);
// POST /admin/skill-registry/versions/:id/revoke — Revoke a version: it can no longer be installed or loaded
router.post('/admin/skill-registry/versions/:id/revoke', rejectChild, validate(adminRevokeSchema), adminRevoke);

export default router;
