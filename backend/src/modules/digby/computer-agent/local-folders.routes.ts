/**
 * Scoped Local-Folder Access ("Cowork Mode" — G19) router.
 *
 * AUTH IS APP-LEVEL: mounted behind the single app.ts `authenticate` guard via
 * `mountApi(app, '', localFoldersRoutes)`. Every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside the service.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString } from '../../../utils/zod-uuid';
import {
  addLocalFolderHandler,
  listLocalFoldersHandler,
  removeLocalFolderHandler,
} from './local-folders.controller';

export const localFolderIdParamsSchema = z.object({
  params: z.object({
    id: uuidString('Invalid local folder ID'),
  }),
});

export const addLocalFolderSchema = z.object({
  body: z
    .object({
      path: z.string().trim().min(1, 'Folder path is required').max(4096, 'Folder path is too long'),
      label: z.string().trim().min(1, 'Label cannot be empty').max(80, 'Label is too long').optional(),
      mode: z.enum(['read_only', 'read_write'], 'Access mode must be read_only or read_write').default('read_only'),
      deviceId: z.string().trim().min(1).max(120).nullable().optional(),
    })
    .strict(),
});

const router = Router();

// GET /computer-agent/local-folders — List the caller's allowed local folders
router.get('/computer-agent/local-folders', rejectChild, listLocalFoldersHandler);

// POST /computer-agent/local-folders — Add an allowed local folder (fail-closed path validation)
router.post('/computer-agent/local-folders', rejectChild, validate(addLocalFolderSchema), addLocalFolderHandler);

// DELETE /computer-agent/local-folders/:id — Remove an allowed local folder immediately
router.delete('/computer-agent/local-folders/:id', rejectChild, validate(localFolderIdParamsSchema), removeLocalFolderHandler);

export default router;
