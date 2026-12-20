/**
 * Admin instance plugins (ENG-9) — thin HTTP transport over plugin-registry.ts.
 * Every handler is ADMIN-gated the way the model registry's and the worker
 * roles' handlers are (403 { error } before touching the registry); the router
 * sits behind the app-level authenticate guard + rejectChild.
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import { getPluginsAdminView, setPluginEnabled } from './plugin-registry';

function requireAdmin(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return false;
  }
  return true;
}

/** GET /admin/plugins — a fresh scan of the plugin directory: every plugin, its status, hooks and tools. */
export async function listPlugins(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await getPluginsAdminView() });
  } catch (err) {
    next(err);
  }
}

/** PUT /admin/plugins/:name — body { enabled }: enable (pins the plugin's current files) or disable one plugin. */
export async function updatePlugin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await setPluginEnabled(String(req.params.name), req.body?.enabled === true, req.user?.id ?? null) });
  } catch (err) {
    next(err);
  }
}
