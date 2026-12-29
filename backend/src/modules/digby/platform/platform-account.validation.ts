/**
 * Self-operation (lane F2, 2026-11-22) — request schemas for the platform API's
 * account / notes / chat-transfer routes (platform-account.routes.ts).
 *
 * The bounds are the SAME numbers the app routes enforce (NOTE_LIMITS,
 * PROMPT_LIMITS, CHAT_IMPORT_MAX_BYTES) — imported, never copied, so the two
 * surfaces can never drift. Leaf-ish: only the limit modules (no services).
 */

import { z } from 'zod';
import { uuidString } from '../../../utils/zod-uuid';
import { NOTE_LIMITS } from '../notes/note-limits';
import { PROMPT_COMMAND_RE, PROMPT_LIMITS } from '../prompts/prompt-templates.service';
import { CHAT_IMPORT_MAX_BYTES } from '../chat-transfer/chat-transfer.format';

// A NUL character cannot be stored in a Postgres TEXT column (it surfaces as a 500).
const NO_NUL = (s: string) => !s.includes('\u0000');
const flag = z.preprocess((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v), z.boolean());

const id = (label: string) => z.object({ id: uuidString(`Invalid ${label} ID`) });

// ── Notes ────────────────────────────────────────────────────────────────────

const noteTitle = z.string().max(NOTE_LIMITS.titleMax).refine((s) => !/[\r\n]/.test(s), 'The title must be a single line').refine(NO_NUL, 'The title contains an invalid character');
const noteBody = z.string().max(NOTE_LIMITS.bodyMax).refine(NO_NUL, 'The note contains an invalid character');
const noteFolder = z.string().max(NOTE_LIMITS.folderMax).refine(NO_NUL, 'The folder name contains an invalid character').nullable();
const noteTags = z.array(z.string().max(NOTE_LIMITS.tagMax)).max(NOTE_LIMITS.tagsMax);

export const platformListNotesSchema = z.object({
  query: z.object({
    q: z.string().trim().max(NOTE_LIMITS.queryMax).optional(),
    folder: z.string().trim().max(NOTE_LIMITS.folderMax).optional(),
    tag: z.string().trim().max(NOTE_LIMITS.tagMax).optional(),
    archived: flag.optional(),
    pinned: flag.optional(),
    limit: z.coerce.number().int().min(1).max(NOTE_LIMITS.listPage).optional(),
  }),
});

export const platformNoteIdSchema = z.object({ params: id('note') });

export const platformCreateNoteSchema = z.object({
  body: z.object({
    title: noteTitle.optional(),
    body: noteBody.optional(),
    folder: noteFolder.optional(),
    tags: noteTags.optional(),
    pinned: z.boolean().optional(),
  }).strict(),
});

export const platformPatchNoteSchema = z.object({
  params: id('note'),
  body: z
    .object({
      title: noteTitle.optional(),
      body: noteBody.optional(),
      folder: noteFolder.optional(),
      tags: noteTags.optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      expectedVersion: z.number().int().min(1).optional(),
    })
    .strict()
    .refine((b) => Object.entries(b).some(([k, v]) => k !== 'expectedVersion' && v !== undefined), 'Nothing to update'),
});

// ── Saved prompts ────────────────────────────────────────────────────────────

const promptName = z.string().trim().min(1, 'Give the prompt a name').max(PROMPT_LIMITS.nameMax)
  .refine((s) => !/[\r\n]/.test(s), 'Name must be a single line').refine(NO_NUL, 'Name contains an invalid character');
const promptCommand = z.string().trim().transform((s) => s.replace(/^\//, '').toLowerCase())
  .pipe(z.string().regex(PROMPT_COMMAND_RE, 'Command must be 1–32 characters of lowercase letters, digits and hyphens, starting with a letter or digit'));
const promptBody = z.string().max(PROMPT_LIMITS.bodyMax).refine((s) => s.trim().length > 0, 'Prompt text cannot be empty').refine(NO_NUL, 'Prompt text contains an invalid character');

export const platformPromptIdSchema = z.object({ params: id('prompt') });

export const platformCreatePromptSchema = z.object({
  body: z.object({ name: promptName, command: promptCommand, body: promptBody }).strict(),
});

export const platformPatchPromptSchema = z.object({
  params: id('prompt'),
  body: z
    .object({ name: promptName.optional(), command: promptCommand.optional(), body: promptBody.optional() })
    .strict()
    .refine((b) => b.name !== undefined || b.command !== undefined || b.body !== undefined, 'Nothing to update'),
});

// ── Skills / approval rules ──────────────────────────────────────────────────

export const platformSkillIdSchema = z.object({ params: id('skill') });

export const platformCreateSkillSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1).max(64).refine(NO_NUL, 'The skill name contains an invalid character'),
    description: z.string().trim().min(1).max(1024).refine(NO_NUL, 'The description contains an invalid character'),
    body: z.string().trim().min(1).max(64 * 1024).refine(NO_NUL, 'The skill body contains an invalid character'),
  }).strict(),
});

export const platformPatchSkillSchema = z.object({
  params: id('skill'),
  body: z.object({
    name: z.string().trim().min(1).max(64).refine(NO_NUL, 'The skill name contains an invalid character').optional(),
    description: z.string().trim().min(1).max(1024).refine(NO_NUL, 'The description contains an invalid character').optional(),
    body: z.string().trim().min(1).max(64 * 1024).refine(NO_NUL, 'The skill body contains an invalid character').optional(),
  }).strict().refine((b) => b.name !== undefined || b.description !== undefined || b.body !== undefined, 'Nothing to update'),
});

/**
 * TIGHTEN-ONLY: an agent principal may make Digby MORE careful (Ask / Hand off)
 * and never less — 'allow' is not in the enum, and there is no update/delete
 * route on the platform (an agent must not edit its own guardrails; the user's
 * Account → Approvals page is where a rule is loosened or removed). The
 * service's validateRuleInput still checks the category / tool vocabulary.
 */
export const platformCreateApprovalRuleSchema = z.object({
  body: z.object({
    scope: z.enum(['tool', 'category', 'custom']),
    match: z.string().trim().min(1).max(500).refine((s) => !/[\r\n]/.test(s), 'Keep the rule on one line').refine(NO_NUL, 'The rule contains an invalid character'),
    decision: z.enum(['ask', 'handoff']),
    note: z.string().trim().max(280).refine(NO_NUL, 'The note contains an invalid character').nullable().optional(),
  }).strict(),
});

// ── Chat transfer / people / branch ──────────────────────────────────────────

export const platformChatExportSchema = z.object({
  params: id('chat'),
  query: z.object({ format: z.enum(['md', 'markdown', 'json']).optional() }),
});

export const platformChatPeopleSchema = z.object({ params: id('chat') });

export const platformBranchChatSchema = z.object({
  params: id('chat'),
  body: z.object({ messageId: uuidString('Invalid message ID') }).strict(),
});

/** The cap is the app upload's own (CHAT_IMPORT_MAX_BYTES), counted in UTF-8 bytes. */
export const platformImportChatSchema = z.object({
  body: z.object({
    content: z.string()
      .refine((s) => s.trim().length > 0, 'content is the export file text (Digby JSON, ChatGPT conversations.json or a Claude export)')
      .refine((s) => Buffer.byteLength(s, 'utf8') <= CHAT_IMPORT_MAX_BYTES, `That export is too large — the import limit is ${CHAT_IMPORT_MAX_BYTES / (1024 * 1024)} MB`),
  }).strict(),
});
