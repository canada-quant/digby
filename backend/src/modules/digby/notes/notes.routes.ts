/**
 * CHAT-15 notes — router.
 *
 * AUTH IS APP-LEVEL (the SUP-2 / SUP-4 routers' posture): no internal
 * `authenticate`; app.ts's single guard covers it and it is mounted at the
 * bare API prefix. Every handler is OWNER-ONLY (the service scopes each query
 * by userId — someone else's note or chat is a 404). CHILD ACCOUNTS (Digby
 * Kids) are refused on EVERY route (rejectChild, per route): Kids has no
 * files-like surface (the Files page and the canvas routes refuse child
 * tokens too); the service refuses them again.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { NOTE_LIMITS } from './note-limits';
import { attach, chatNote, chatNotes, create, detach, get, list, remove, restore, revision, revisions, undo, update } from './notes.controller';

const NO_NUL = (s: string) => !s.includes('\u0000');

const noteParams = z.object({ noteId: uuidString('Invalid note ID') });
const chatParams = z.object({ id: uuidString('Invalid chat ID') });

const title = z
  .string()
  .max(NOTE_LIMITS.titleMax, `A title must be at most ${NOTE_LIMITS.titleMax} characters`)
  .refine((s) => !/[\r\n]/.test(s), 'The title must be a single line')
  .refine(NO_NUL, 'The title contains an invalid character');
const body = z
  .string()
  .max(NOTE_LIMITS.bodyMax, `A note can be at most ${NOTE_LIMITS.bodyMax} characters`)
  .refine(NO_NUL, 'The note contains an invalid character');
const folder = z.string().max(NOTE_LIMITS.folderMax, `A folder name must be at most ${NOTE_LIMITS.folderMax} characters`).refine(NO_NUL, 'The folder name contains an invalid character').nullable();
const tags = z.array(z.string().max(NOTE_LIMITS.tagMax, `A tag must be at most ${NOTE_LIMITS.tagMax} characters`)).max(NOTE_LIMITS.tagsMax, `A note can have at most ${NOTE_LIMITS.tagsMax} tags`);
const flag = z.preprocess((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v), z.boolean());

export const listNotesSchema = z.object({
  query: z.object({
    q: z.string().trim().max(NOTE_LIMITS.queryMax).optional(),
    folder: z.string().trim().max(NOTE_LIMITS.folderMax).optional(),
    tag: z.string().trim().max(NOTE_LIMITS.tagMax).optional(),
    archived: flag.optional(),
    pinned: flag.optional(),
    limit: z.coerce.number().int().min(1).max(NOTE_LIMITS.listPage).optional(),
  }),
});

export const createNoteSchema = z.object({
  body: z.object({ title: title.optional(), body: body.optional(), folder: folder.optional(), tags: tags.optional(), pinned: z.boolean().optional() }).strict(),
});

export const noteIdSchema = z.object({ params: noteParams });

export const updateNoteSchema = z.object({
  params: noteParams,
  body: z
    .object({
      title: title.optional(),
      body: body.optional(),
      folder: folder.optional(),
      tags: tags.optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      expectedVersion: z.number().int().min(1).optional(),
    })
    .strict()
    .refine((b) => Object.entries(b).some(([k, v]) => k !== 'expectedVersion' && v !== undefined), 'Nothing to update'),
});

export const revisionSchema = z.object({ params: noteParams.extend({ revisionId: uuidString('Invalid revision ID') }) });

export const restoreSchema = z.object({
  params: noteParams.extend({ revisionId: uuidString('Invalid revision ID') }),
  body: z.object({ expectedVersion: z.number().int().min(1).optional() }).strict(),
});

export const undoSchema = z.object({ params: noteParams, body: z.object({ version: z.number().int().min(2) }).strict() });

export const chatIdSchema = z.object({ params: chatParams });

export const attachSchema = z.object({ params: chatParams, body: z.object({ noteId: uuidString('Invalid note ID') }).strict() });

export const detachSchema = z.object({ params: chatParams.extend({ noteId: uuidString('Invalid note ID') }) });

const router = Router();

// GET /notes — My notes (search ?q=, filter ?folder= / ?tag= / ?pinned= / ?archived=), with the folder and tag lists
router.get('/notes', rejectChild, validate(listNotesSchema), list);

// POST /notes — Create a note ({ title?, body?, folder?, tags?, pinned? })
router.post('/notes', rejectChild, validate(createNoteSchema), create);

// GET /notes/:noteId — One of my notes with its markdown body and the chats it is attached to
router.get('/notes/:noteId', rejectChild, validate(noteIdSchema), get);

// PUT /notes/:noteId — Save a note (title / body with expectedVersion — a stale save is a 409 with the current note) or change its folder, tags, pin or archive
router.put('/notes/:noteId', rejectChild, validate(updateNoteSchema), update);

// DELETE /notes/:noteId — Delete a note and its history
router.delete('/notes/:noteId', rejectChild, validate(noteIdSchema), remove);

// GET /notes/:noteId/revisions — A note's revision history (newest first)
router.get('/notes/:noteId/revisions', rejectChild, validate(noteIdSchema), revisions);

// GET /notes/:noteId/revisions/:revisionId — One revision with the version before it (for the diff)
router.get('/notes/:noteId/revisions/:revisionId', rejectChild, validate(revisionSchema), revision);

// POST /notes/:noteId/revisions/:revisionId/restore — Restore a revision (as a new revision, so it can be undone too)
router.post('/notes/:noteId/revisions/:revisionId/restore', rejectChild, validate(restoreSchema), restore);

// POST /notes/:noteId/undo — Undo one of Digby's edits while it is still the latest change ({ version })
router.post('/notes/:noteId/undo', rejectChild, validate(undoSchema), undo);

// GET /chats/:id/notes — The notes attached to one of my chats (a member of a shared chat sees them read-only)
router.get('/chats/:id/notes', rejectChild, validate(chatIdSchema), chatNotes);

// GET /chats/:id/notes/:noteId — One note attached to a chat I own or am a member of (read-only for members)
router.get('/chats/:id/notes/:noteId', rejectChild, validate(detachSchema), chatNote);

// POST /chats/:id/notes — Attach one of my notes to one of my chats ({ noteId })
router.post('/chats/:id/notes', rejectChild, validate(attachSchema), attach);

// DELETE /chats/:id/notes/:noteId — Detach a note from a chat (the note itself is kept)
router.delete('/chats/:id/notes/:noteId', rejectChild, validate(detachSchema), detach);

export default router;
