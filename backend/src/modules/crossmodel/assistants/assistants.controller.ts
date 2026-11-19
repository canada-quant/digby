/**
 * Assistants (CHAT-11) — HTTP handlers. Bodies are validated and normalized by
 * the route schemas; errors ride next(error) to the global errorHandler
 * (AppError 400 / 403 / 404, ZodError 400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  addShare,
  builderMeta,
  createAssistant,
  deleteAssistant,
  duplicateAssistant,
  getAssistant,
  listAssistants,
  listGallery,
  listShareableGroups,
  listShares,
  removeShare,
  startAssistantChat,
  updateAssistant,
} from './assistants.service';
import type { AssistantViewer } from './assistant-access';

const viewerOf = (req: AuthRequest): AssistantViewer => ({
  id: req.user!.id,
  role: (req.user as any)?.role ?? null,
  email: (req.user as any)?.email ?? null,
  isChild: (req.user as any)?.isChild === true,
});

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

/** GET /assistants — my assistants + shared with me. */
export const list = handle(async (req, res) => {
  res.json({ success: true, data: await listAssistants(viewerOf(req)) });
});

/** GET /assistants/gallery — the org gallery (q, offset, limit). */
export const gallery = handle(async (req, res) => {
  const { q, offset, limit } = req.query as { q?: string; offset?: number; limit?: number };
  res.json({ success: true, data: await listGallery(viewerOf(req), { q, offset, limit }) });
});

/** GET /assistants/meta — the builder's bounds, tool groups, documents, workspaces (+ models for an admin). */
export const meta = handle(async (req, res) => {
  res.json({ success: true, data: await builderMeta(viewerOf(req)) });
});

/** GET /assistants/groups — the groups the caller may share to. */
export const groups = handle(async (req, res) => {
  res.json({ success: true, data: { groups: await listShareableGroups(viewerOf(req)) } });
});

/** POST /assistants — 201 with the new assistant. */
export const create = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await createAssistant(viewerOf(req), req.body) });
});

/** GET /assistants/:id */
export const get = handle(async (req, res) => {
  res.json({ success: true, data: await getAssistant(viewerOf(req), String(req.params.id)) });
});

/** PATCH /assistants/:id — owner or admin. */
export const update = handle(async (req, res) => {
  res.json({ success: true, data: await updateAssistant(viewerOf(req), String(req.params.id), req.body) });
});

/** DELETE /assistants/:id — owner or admin. */
export const remove = handle(async (req, res) => {
  await deleteAssistant(viewerOf(req), String(req.params.id));
  res.json({ success: true, data: { deleted: true } });
});

/** POST /assistants/:id/duplicate — 201 with the caller's own copy. */
export const duplicate = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await duplicateAssistant(viewerOf(req), String(req.params.id)) });
});

/** GET /assistants/:id/shares — owner or admin. */
export const shares = handle(async (req, res) => {
  res.json({ success: true, data: { shares: await listShares(viewerOf(req), String(req.params.id)) } });
});

/** POST /assistants/:id/shares — { email } or { groupId }. */
export const share = handle(async (req, res) => {
  const { email, groupId } = req.body as { email?: string; groupId?: string };
  res.status(201).json({ success: true, data: await addShare(viewerOf(req), String(req.params.id), { email, groupId }) });
});

/** DELETE /assistants/:id/shares/:shareId */
export const unshare = handle(async (req, res) => {
  res.json({ success: true, data: await removeShare(viewerOf(req), String(req.params.id), String(req.params.shareId)) });
});

/** POST /assistants/:id/chats — start a chat with the assistant (201). */
export const startChat = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await startAssistantChat(viewerOf(req), String(req.params.id)) });
});
