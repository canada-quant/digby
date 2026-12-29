/**
 * Self-hosted `ntfy` Push Notification Channel HTTP routes.
 *
 *   GET  /api/digby/notifications/ntfy                — read caller's masked ntfy configuration
 *   PUT  /api/digby/notifications/ntfy                — save caller's ntfy server URL, topic, token & priority
 *   POST /api/digby/notifications/ntfy/test           — send a test notification through the configured topic
 *   GET  /api/digby/notifications/ntfy/admin/settings — admin-only read of instance private-URL policy
 *   PUT  /api/digby/notifications/ntfy/admin/settings — admin-only update of instance private-URL policy
 */

import { Router, NextFunction, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../../middleware/app-error';
import { AuthRequest, rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { isAdminViewer } from '../view/view-mode';
import {
  getNtfyAdminSettings,
  getNtfyConfigPublic,
  saveNtfyConfig,
  sendNtfyNotification,
  setNtfyAdminSettings,
  type NtfyPriority,
} from './ntfy.service';

const prioritySchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const ntfyConfigSchema = z.object({
  body: z.object({
    enabled: z.boolean(),
    serverUrl: z.string().trim().min(1).max(256),
    topic: z.string().trim().min(1).max(64),
    token: z.string().max(256).nullable().optional(),
    defaultPriority: prioritySchema.optional(),
    defaultTags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
  }).strict(),
});

export const ntfyTestSchema = z.object({
  body: z.object({
    title: z.string().trim().min(1).max(120).optional(),
    message: z.string().trim().min(1).max(500).optional(),
  }).strict().optional(),
});

export const ntfyAdminSettingsSchema = z.object({
  body: z.object({
    allowPrivateUrls: z.boolean(),
  }).strict(),
});

function requireAdmin(req: AuthRequest): void {
  if (!isAdminViewer(req.user)) {
    throw new AppError(403, 'Only an instance admin can manage ntfy private-URL policy.');
  }
}

const router = Router();

// GET /notifications/ntfy — Read caller's self-hosted ntfy push notification configuration (token masked)
router.get('/notifications/ntfy', rejectChild, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const config = await getNtfyConfigPublic(req.user!.id);
    res.json({ success: true, data: { config } });
  } catch (err) {
    next(err);
  }
});

// PUT /notifications/ntfy — Configure caller's self-hosted ntfy push notification server and topic
router.put('/notifications/ntfy', rejectChild, validate(ntfyConfigSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const config = await saveNtfyConfig(req.user!.id, {
      ...req.body,
      defaultPriority: req.body.defaultPriority as NtfyPriority | undefined,
    });
    res.json({ success: true, data: { config } });
  } catch (err) {
    next(err);
  }
});

// POST /notifications/ntfy/test — Send a test push notification to the caller's configured ntfy topic
router.post('/notifications/ntfy/test', rejectChild, validate(ntfyTestSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const result = await sendNtfyNotification(req.user!.id, {
      title: req.body?.title ?? 'Digby test notification',
      message: req.body?.message ?? 'Your self-hosted Digby ntfy push channel is connected.',
      tags: ['white_check_mark'],
    });
    if (!result.delivered) {
      res.status(400).json({ success: false, error: result.error ?? 'Failed to deliver ntfy notification.', data: result });
      return;
    }
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// GET /notifications/ntfy/admin/settings — Admin-only read of instance ntfy private-URL SSRF policy
router.get('/notifications/ntfy/admin/settings', rejectChild, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    requireAdmin(req);
    const settings = await getNtfyAdminSettings();
    res.json({ success: true, data: { settings } });
  } catch (err) {
    next(err);
  }
});

// PUT /notifications/ntfy/admin/settings — Admin-only toggle for allowing private/LAN ntfy URLs (IMDS always blocked)
router.put('/notifications/ntfy/admin/settings', rejectChild, validate(ntfyAdminSettingsSchema), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    requireAdmin(req);
    const settings = await setNtfyAdminSettings({ allowPrivateUrls: req.body.allowPrivateUrls });
    res.json({ success: true, data: { settings } });
  } catch (err) {
    next(err);
  }
});

export default router;
