/**
 * CHAT-15 notes — HTTP handlers. Bodies are validated and normalized by the
 * route schemas; errors ride next(error) to the global errorHandler, except a
 * lost content race (409), which carries the current note so the page can
 * offer "reload / keep mine".
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  attachNote, createNote, deleteNote, detachNote, getChatNote, getNote, getRevision, listChatNotes, listNotes, listRevisions,
  NoteConflictError, restoreRevision, undoAssistantEdit, updateNote, type NoteViewer,
} from './notes.service';

const viewerOf = (req: AuthRequest): NoteViewer => ({
  id: req.user!.id,
  isChild: (req.user as any)?.isChild === true,
});

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof NoteConflictError) {
      res.status(409).json({ error: error.message, code: 'note_conflict', current: error.current });
      return;
    }
    next(error);
  }
};

/** GET /notes */
export const list = handle(async (req, res) => {
  const q = req.query as { q?: string; folder?: string; tag?: string; archived?: boolean; pinned?: boolean; limit?: number };
  res.json({ success: true, data: await listNotes(viewerOf(req), { q: q.q, folder: q.folder, tag: q.tag, archived: q.archived === true, pinned: q.pinned === true, limit: q.limit }) });
});

/** POST /notes */
export const create = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await createNote(viewerOf(req), req.body ?? {}) });
});

/** GET /notes/:noteId */
export const get = handle(async (req, res) => {
  res.json({ success: true, data: await getNote(viewerOf(req), String(req.params.noteId)) });
});

/** PUT /notes/:noteId */
export const update = handle(async (req, res) => {
  res.json({ success: true, data: await updateNote(viewerOf(req), String(req.params.noteId), req.body ?? {}) });
});

/** DELETE /notes/:noteId */
export const remove = handle(async (req, res) => {
  res.json({ success: true, data: await deleteNote(viewerOf(req), String(req.params.noteId)) });
});

/** GET /notes/:noteId/revisions */
export const revisions = handle(async (req, res) => {
  res.json({ success: true, data: await listRevisions(viewerOf(req), String(req.params.noteId)) });
});

/** GET /notes/:noteId/revisions/:revisionId */
export const revision = handle(async (req, res) => {
  res.json({ success: true, data: await getRevision(viewerOf(req), String(req.params.noteId), String(req.params.revisionId)) });
});

/** POST /notes/:noteId/revisions/:revisionId/restore — { expectedVersion? } */
export const restore = handle(async (req, res) => {
  res.json({ success: true, data: await restoreRevision(viewerOf(req), String(req.params.noteId), String(req.params.revisionId), req.body?.expectedVersion) });
});

/** POST /notes/:noteId/undo — { version } */
export const undo = handle(async (req, res) => {
  res.json({ success: true, data: await undoAssistantEdit(viewerOf(req), String(req.params.noteId), Number(req.body.version)) });
});

/** GET /chats/:id/notes */
export const chatNotes = handle(async (req, res) => {
  res.json({ success: true, data: await listChatNotes(viewerOf(req), String(req.params.id)) });
});

/** GET /chats/:id/notes/:noteId — one attached note (the owner, or a member of the owner's shared chat, read-only) */
export const chatNote = handle(async (req, res) => {
  res.json({ success: true, data: await getChatNote(viewerOf(req), String(req.params.id), String(req.params.noteId)) });
});

/** POST /chats/:id/notes — { noteId } */
export const attach = handle(async (req, res) => {
  res.json({ success: true, data: await attachNote(viewerOf(req), String(req.params.id), String(req.body.noteId)) });
});

/** DELETE /chats/:id/notes/:noteId */
export const detach = handle(async (req, res) => {
  res.json({ success: true, data: await detachNote(viewerOf(req), String(req.params.id), String(req.params.noteId)) });
});
