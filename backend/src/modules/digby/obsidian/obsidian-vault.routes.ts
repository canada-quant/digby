/**
 * Opt-in Obsidian Vault Sync Plugin HTTP routes (admin-only: accesses host vault path).
 *
 *   GET  /api/digby/obsidian/status — current vault config, accessibility & last sync summary
 *   PUT  /api/digby/obsidian/config — configure vault directory, direction & memory mirror
 *   POST /api/digby/obsidian/sync   — run bounded 3-way sync (supports `{ dryRun: true }`)
 */

import { Router, NextFunction, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../../middleware/app-error';
import { AuthRequest, rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { isAdminViewer } from '../view/view-mode';
import {
  getObsidianVaultStatus,
  saveObsidianVaultConfig,
  syncObsidianVault,
} from './obsidian-vault-sync.service';

function assertObsidianAdmin(req: AuthRequest): void {
  if (!isAdminViewer(req.user as any)) {
    throw new AppError(403, 'Admin access is required to configure or sync a local Obsidian vault.');
  }
}

export const obsidianConfigSchema = z.object({
  body: z.object({
    enabled: z.boolean(),
    vaultPath: z.string().trim().min(1).max(512),
    direction: z.enum(['bidirectional', 'export_only', 'import_only']).optional(),
    includeMemory: z.boolean().optional(),
    exportSubdir: z.string().trim().min(1).max(64).optional(),
  }).strict(),
});

export const obsidianSyncSchema = z.object({
  body: z.object({
    dryRun: z.boolean().optional(),
  }).strict().optional(),
});

const router = Router();

// GET /obsidian/status — Admin-only: read caller's Obsidian vault plugin configuration and last sync summary
router.get('/obsidian/status', rejectChild, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    assertObsidianAdmin(req);
    const data = await getObsidianVaultStatus(req.user!.id);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// PUT /obsidian/config — Admin-only: save caller's Obsidian vault directory and sync preferences
router.put('/obsidian/config', rejectChild, validate(obsidianConfigSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    assertObsidianAdmin(req);
    const config = await saveObsidianVaultConfig(req.user!.id, req.body);
    res.json({ success: true, data: { config } });
  } catch (err) {
    next(err);
  }
});

// POST /obsidian/sync — Admin-only: run a bounded 3-way Obsidian vault sync (supports dryRun)
router.post('/obsidian/sync', rejectChild, validate(obsidianSyncSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    assertObsidianAdmin(req);
    const dryRun = req.body?.dryRun === true;
    const summary = await syncObsidianVault(req.user!.id, { dryRun });
    res.json({ success: true, data: summary });
  } catch (err) {
    next(err);
  }
});

export default router;
