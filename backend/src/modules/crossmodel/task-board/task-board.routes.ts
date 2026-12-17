/**
 * G10 — State-Only User Task Board & Home 1-Tap Action Feed router.
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard
 * via `mountApi(app, '', taskBoardRoutes)`. Every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import { PROACTIVE_LIMITS } from '../named-agents/proactive/proactive-limits';
import { getTaskBoardHandler, postFindingActionHandler } from './task-board.controller';

export const taskBoardFindingActionSchema = z.object({
  params: z.object({
    id: uuidString('Invalid finding ID'),
  }),
  body: z
    .object({
      action: z.enum(['done', 'dismiss', 'snooze'], 'Choose done, dismiss, or snooze'),
      snoozeHours: z
        .number()
        .int('Snooze duration must be a whole number of hours')
        .min(PROACTIVE_LIMITS.snoozeMinHours)
        .max(PROACTIVE_LIMITS.snoozeMaxHours, 'Snooze for at most 14 days')
        .optional(),
    })
    .strict(),
});

const router = Router();

// GET /task-board — State-only user task board (running, waitingOnYou, scheduled, done)
router.get('/task-board', rejectChild, getTaskBoardHandler);

// POST /task-board/findings/:id/action — One-tap mark done, dismiss, or snooze an open finding
router.post('/task-board/findings/:id/action', rejectChild, validate(taskBoardFindingActionSchema), postFindingActionHandler);

export default router;
