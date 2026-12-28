/**
 * Account-Level Ambient Watch Router (Phase 2).
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard via
 * `mountApi(app, '', accountWatchRoutes)`. Every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import {
  getAmbientWatchStatusHandler,
  postAmbientWatchRunHandler,
  putAmbientWatchSettingsHandler,
} from './account-watch.controller';

export const ambientWatchSettingsSchema = z.object({
  body: z
    .object({
      enabled: z.boolean().optional(),
      personalContextEnabled: z.boolean().optional(),
      sources: z
        .object({
          mail: z.boolean().optional(),
          calendar: z.boolean().optional(),
          documents: z.boolean().optional(),
        })
        .strict()
        .optional(),
      cadenceHours: z.union([z.literal(2), z.literal(4), z.literal(8)]).optional(),
      morningPass: z.boolean().optional(),
      workStartHour: z.number().int().min(0).max(23).optional(),
      workEndHour: z.number().int().min(0).max(23).optional(),
      weekdaysOnly: z.boolean().optional(),
      quietStartHour: z.number().int().min(0).max(23).optional(),
      quietEndHour: z.number().int().min(0).max(23).optional(),
      autoDraftFollowUps: z.boolean().optional(),
    })
    .strict(),
});

const router = Router();

// GET /ambient-watch/status — Account-level ambient mail/calendar/docs watch status
router.get('/ambient-watch/status', rejectChild, getAmbientWatchStatusHandler);

// PUT /ambient-watch/settings — Update account-level ambient watch & personal context preferences
router.put('/ambient-watch/settings', rejectChild, validate(ambientWatchSettingsSchema), putAmbientWatchSettingsHandler);

// POST /ambient-watch/run — Run an immediate bounded ambient watch pass now
router.post('/ambient-watch/run', rejectChild, postAmbientWatchRunHandler);

export default router;
