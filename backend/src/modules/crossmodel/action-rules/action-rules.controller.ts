/**
 * SUP-1 — approval rules: HTTP handlers (Account → Approvals).
 *
 *   GET    /api/crossmodel/action-rules      — the caller's rules + every category (built-in note, options, admin floor)
 *   POST   /api/crossmodel/action-rules      — add a rule (scope, match, decision, note)
 *   GET    /api/crossmodel/action-rules/:id  — one rule
 *   PATCH  /api/crossmodel/action-rules/:id  — change decision / note (and a custom rule's text)
 *   DELETE /api/crossmodel/action-rules/:id  — delete (back to the built-in behaviour)
 *
 * Bodies are shape-validated by the route schemas; the scope-dependent
 * vocabulary is validated by the service. Errors ride next(error): AppError
 * (400 / 404 / 409) and ZodError (400).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  ACTION_RULE_LIMITS,
  categoryViews,
  createActionRule,
  deleteActionRule,
  getActionRule,
  listActionRules,
  loadInstancePolicy,
  updateActionRule,
} from './action-rules.service';

/** GET /action-rules */
export async function listRules(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const [rules, policy] = await Promise.all([listActionRules(req.user!.id), loadInstancePolicy()]);
    res.json({
      success: true,
      data: {
        rules,
        categories: categoryViews(policy),
        limit: ACTION_RULE_LIMITS.maxPerUser,
        limits: { customMax: ACTION_RULE_LIMITS.customMax, noteMax: ACTION_RULE_LIMITS.noteMax },
      },
    });
  } catch (error) {
    next(error);
  }
}

/** POST /action-rules — 201 with the saved rule. */
export async function createRule(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { scope, match, decision, note } = req.body;
    const rule = await createActionRule(req.user!.id, { scope, match, decision, note });
    res.status(201).json({ success: true, data: rule });
  } catch (error) {
    next(error);
  }
}

/** GET /action-rules/:id */
export async function getRule(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const rule = await getActionRule(req.user!.id, String(req.params.id));
    res.json({ success: true, data: rule });
  } catch (error) {
    next(error);
  }
}

/** PATCH /action-rules/:id — any subset of match (custom rules only), decision, note. */
export async function updateRule(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { match, decision, note } = req.body;
    const rule = await updateActionRule(req.user!.id, String(req.params.id), { match, decision, note });
    res.json({ success: true, data: rule });
  } catch (error) {
    next(error);
  }
}

/** DELETE /action-rules/:id */
export async function deleteRule(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await deleteActionRule(req.user!.id, String(req.params.id));
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    next(error);
  }
}
