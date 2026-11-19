/**
 * Saved prompts — HTTP handlers (CHAT-9).
 *
 *   GET    /api/crossmodel/prompts      — the caller's prompt library
 *   POST   /api/crossmodel/prompts      — save a new prompt
 *   GET    /api/crossmodel/prompts/:id  — one of the caller's prompts
 *   PATCH  /api/crossmodel/prompts/:id  — edit / rename (name, command, body)
 *   DELETE /api/crossmodel/prompts/:id  — delete
 *
 * Bodies are already validated and normalized by the route schemas. Errors
 * ride next(error): the global errorHandler maps AppError (404 / 409 / 400 cap)
 * and ZodError (400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  PROMPT_LIMITS,
  createPromptTemplate,
  deletePromptTemplate,
  getPromptTemplate,
  listPromptTemplates,
  updatePromptTemplate,
} from './prompt-templates.service';

/** GET /prompts — every saved prompt of the caller, alphabetical by command, plus the cap. */
export async function listPrompts(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const prompts = await listPromptTemplates(req.user!.id);
    res.json({ success: true, data: { prompts, limit: PROMPT_LIMITS.maxPerUser } });
  } catch (error) {
    next(error);
  }
}

/** POST /prompts — 201 with the saved prompt. */
export async function createPrompt(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, command, body } = req.body;
    const prompt = await createPromptTemplate(req.user!.id, { name, command, body });
    res.status(201).json({ success: true, data: prompt });
  } catch (error) {
    next(error);
  }
}

/** GET /prompts/:id — one of the caller's prompts. */
export async function getPrompt(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const prompt = await getPromptTemplate(req.user!.id, String(req.params.id));
    res.json({ success: true, data: prompt });
  } catch (error) {
    next(error);
  }
}

/** PATCH /prompts/:id — any subset of name, command, body. */
export async function updatePrompt(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, command, body } = req.body;
    const prompt = await updatePromptTemplate(req.user!.id, String(req.params.id), { name, command, body });
    res.json({ success: true, data: prompt });
  } catch (error) {
    next(error);
  }
}

/** DELETE /prompts/:id */
export async function deletePrompt(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await deletePromptTemplate(req.user!.id, String(req.params.id));
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    next(error);
  }
}
