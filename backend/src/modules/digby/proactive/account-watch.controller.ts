/**
 * Account-Level Ambient Watch HTTP handlers (Phase 2).
 *
 *   GET  /api/digby/ambient-watch/status   — read status (auto-enables for connected non-opted-out adults)
 *   PUT  /api/digby/ambient-watch/settings — toggle watch, personal context enrichment, sources & cadence
 *   POST /api/digby/ambient-watch/run      — run an immediate bounded scan now
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  getAccountWatchStatus,
  runAccountWatchNow,
  updateAccountWatchSettings,
  type AccountWatchPatch,
} from './account-watch.service';

export async function getAmbientWatchStatusHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await getAccountWatchStatus(req.user!.id);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function putAmbientWatchSettingsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await updateAccountWatchSettings(req.user!.id, req.body as AccountWatchPatch);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function postAmbientWatchRunHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const data = await runAccountWatchNow(req.user!.id);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
