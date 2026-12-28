/**
 * Scoped Local-Folder Access ("Cowork Mode" — G19) HTTP handlers.
 *
 *   GET    /api/crossmodel/computer-agent/local-folders     — list caller's allowed folders + bounds
 *   POST   /api/crossmodel/computer-agent/local-folders     — add an allowed folder (validated fail-closed)
 *   DELETE /api/crossmodel/computer-agent/local-folders/:id — remove an allowed folder (1-click revoke)
 *
 * Auth is app-level (`authenticate` in app.ts); every route enforces `rejectChild`
 * and strict `req.user!.id` tenancy inside `local-folders.service.ts`.
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  addAllowedLocalFolder,
  listAllowedLocalFolders,
  removeAllowedLocalFolder,
  type AddLocalFolderInput,
} from './local-folders.service';
import {
  MAX_ALLOWED_FOLDERS,
  MAX_LIST_ENTRIES,
  MAX_READ_BYTES,
  MAX_SEARCH_MATCHES,
  MAX_WRITE_BYTES,
} from './local-files-guard';

/** GET /computer-agent/local-folders */
export async function listLocalFoldersHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const folders = await listAllowedLocalFolders(userId);
    res.json({
      success: true,
      data: {
        folders,
        limits: {
          maxAllowedFolders: MAX_ALLOWED_FOLDERS,
          maxReadBytes: MAX_READ_BYTES,
          maxWriteBytes: MAX_WRITE_BYTES,
          maxListEntries: MAX_LIST_ENTRIES,
          maxSearchMatches: MAX_SEARCH_MATCHES,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

/** POST /computer-agent/local-folders */
export async function addLocalFolderHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const body = req.body as AddLocalFolderInput;
    const folder = await addAllowedLocalFolder(userId, body);
    res.status(201).json({ success: true, data: { folder } });
  } catch (error) {
    next(error);
  }
}

/** DELETE /computer-agent/local-folders/:id */
export async function removeLocalFolderHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const folderId = String(req.params.id || '');
    const data = await removeAllowedLocalFolder(userId, folderId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
