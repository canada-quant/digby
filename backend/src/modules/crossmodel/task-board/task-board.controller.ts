/**
 * G10 — State-Only User Task Board & Home 1-Tap Action Feed HTTP handlers.
 *
 *   GET  /api/crossmodel/task-board                       — 4 state-only buckets for the caller
 *   POST /api/crossmodel/task-board/findings/:id/action   — 1-tap done / dismiss / snooze
 *
 * Ownership is strictly scoped to `req.user!.id`; non-admins never see internal
 * fleet/supervisor noise.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import { isAdminViewer } from '../view/view-mode';
import { actOnTaskBoardFinding, getTaskBoard, type TaskBoardFindingActionName } from './task-board.service';

/** GET /task-board */
export async function getTaskBoardHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const isAdmin = isAdminViewer(req.user);
    const data = await getTaskBoard({ userId, isAdmin });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** POST /task-board/findings/:id/action */
export async function postFindingActionHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const findingId = String(req.params.id || '');
    const { action, snoozeHours } = req.body as {
      action: TaskBoardFindingActionName;
      snoozeHours?: number;
    };
    const data = await actOnTaskBoardFinding(userId, findingId, { action, snoozeHours });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
