/**
 * Portable Self-Host Account Backup & Restore routes.
 *
 *   GET  /api/digby/migration/backup   — export verified JSON snapshot for caller
 *   POST /api/digby/migration/restore  — validate & restore snapshot ({ snapshot, dryRun?, armSchedules?, mergeMemory? })
 *
 * Mounted behind app-level `authenticate`; child accounts are refused via `rejectChild`.
 */

import { Router, NextFunction, Response } from 'express';
import { z } from 'zod';
import { AuthRequest, rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { exportPortableBackup, restorePortableBackup } from './instance-backup.service';

export const restoreBackupSchema = z.object({
  body: z.object({
    snapshot: z.record(z.string(), z.unknown()),
    dryRun: z.boolean().optional(),
    armSchedules: z.boolean().optional(),
    mergeMemory: z.boolean().optional(),
  }).strict(),
});

const router = Router();

// GET /migration/backup — Export the signed-in user's portable Digby workspace snapshot (no secrets, no ghost chats)
router.get('/migration/backup', rejectChild, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const snapshot = await exportPortableBackup(req.user!.id);
    res.json({ success: true, data: snapshot });
  } catch (err) {
    next(err);
  }
});

// POST /migration/restore — Validate checksum & restore a portable Digby workspace snapshot (supports dryRun)
router.post('/migration/restore', rejectChild, validate(restoreBackupSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { snapshot, dryRun, armSchedules, mergeMemory } = req.body as {
      snapshot: unknown;
      dryRun?: boolean;
      armSchedules?: boolean;
      mergeMemory?: boolean;
    };
    const result = await restorePortableBackup(req.user!.id, snapshot, { dryRun, armSchedules, mergeMemory });
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

export default router;
