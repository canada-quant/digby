/**
 * ENG-6 — user-scope skills: HTTP handlers (Account → Skills).
 *
 *   GET    /api/crossmodel/skills         — the caller's skills (summaries) + the cap
 *   POST   /api/crossmodel/skills         — add a skill (name, description, body)
 *   POST   /api/crossmodel/skills/import  — add a skill from a SKILL.md file's text
 *   GET    /api/crossmodel/skills/:id     — one skill, with its body
 *   PATCH  /api/crossmodel/skills/:id     — edit / rename (name, description, body)
 *   DELETE /api/crossmodel/skills/:id     — delete
 *
 * Bodies are already validated and normalized by the route schemas. Errors ride
 * next(error): the global errorHandler maps AppError (404 / 409 / 400) and
 * ZodError (400). ENG-20: a save the skill scan blocks answers 422 with the
 * findings (sendScanError); a saved skill carries its scan.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  USER_SKILL_LIMITS,
  createUserSkill,
  deleteUserSkill,
  getUserSkill,
  importUserSkill,
  listUserSkills,
  updateUserSkill,
} from './user-skills.service';
import { sendScanError } from './skill-scan-records';

/** GET /skills — every skill of the caller (no bodies), alphabetical, plus the cap. */
export async function listSkills(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skills = await listUserSkills(req.user!.id);
    res.json({ success: true, data: { skills, limit: USER_SKILL_LIMITS.maxPerUser } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills — 201 with the saved skill. */
export async function createSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, description, body } = req.body;
    const skill = await createUserSkill(req.user!.id, { name, description, body });
    res.status(201).json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills/import — 201 with the saved skill and the front-matter keys Digby ignored. */
export async function importSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { content, name } = req.body;
    const { skill, ignoredKeys } = await importUserSkill(req.user!.id, content, { name });
    res.status(201).json({ success: true, data: { ...skill, ignoredKeys } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** GET /skills/:id — one of the caller's skills, with its body. */
export async function getSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skill = await getUserSkill(req.user!.id, String(req.params.id));
    res.json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** PATCH /skills/:id — any subset of name, description, body. */
export async function updateSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, description, body } = req.body;
    const skill = await updateUserSkill(req.user!.id, String(req.params.id), { name, description, body });
    res.json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** DELETE /skills/:id */
export async function deleteSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await deleteUserSkill(req.user!.id, String(req.params.id));
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}
