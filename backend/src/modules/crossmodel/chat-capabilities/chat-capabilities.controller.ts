/**
 * F1 chat capabilities — HTTP handlers. Bodies are validated by the route
 * schemas; errors ride next(error) to the global errorHandler (AppError
 * 400 / 403 / 404 / 409, ZodError 400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import { getChatCapabilities, listTemplates, setChatCapability, startFromTemplate, type CapabilityViewer } from './chat-capabilities.service';

const viewerOf = (req: AuthRequest): CapabilityViewer => ({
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

/** GET /chats/:id/capabilities */
export const getCapabilities = handle(async (req, res) => {
  res.json({ success: true, data: await getChatCapabilities(viewerOf(req), String(req.params.id)) });
});

/** POST /chats/:id/capabilities — one change ({ kind, … }); answers the capabilities after it. */
export const changeCapability = handle(async (req, res) => {
  res.json({ success: true, data: await setChatCapability(viewerOf(req), String(req.params.id), req.body) });
});

/** GET /templates */
export const templates = handle(async (req, res) => {
  res.json({ success: true, data: await listTemplates(viewerOf(req)) });
});

/** POST /chats/from-template/:templateId — 201 with the new (or your own) chat. */
export const fromTemplate = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await startFromTemplate(viewerOf(req), String(req.params.templateId)) });
});
