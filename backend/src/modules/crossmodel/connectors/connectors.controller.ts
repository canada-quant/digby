/**
 * AGT-7 — the connector catalogue's HTTP surface (thin transport; every
 * module imported lazily so mounting the router stays import-light — the
 * route-posture test mounts the real route files).
 *
 *   GET  /connectors/catalog      — the caller's catalogue (status per entry)
 *   POST /connectors/demand       — record a search miss / a "Request a connector" click
 *   GET  /connectors/demand       — ADMIN: the ranked "most requested" list
 *   GET  /connectors/preferences  — the computer-control fallback setting
 *   PUT  /connectors/preferences
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../middleware/auth';

function userIdOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?.id || req.user?.userId;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return id;
}

async function isAdmin(req: AuthRequest): Promise<boolean> {
  const { isAdminViewer } = await import('../view/view-mode');
  return isAdminViewer(req.user ?? null);
}

class ConnectorsController {
  async catalog(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { catalogForUser } = await import('./connector-catalog');
      res.json({ success: true, data: await catalogForUser(userId, { admin: await isAdmin(req) }) });
    } catch (error) { next(error); }
  }

  /** Records ONLY the app name typed + the kind; the response never echoes anything stored. */
  async recordDemand(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { recordDemand } = await import('./connector-demand');
      const outcome = await recordDemand(userId, req.body.kind, req.body.app);
      res.status(202).json({ success: true, data: { recorded: outcome === 'recorded' } });
    } catch (error) { next(error); }
  }

  async listDemand(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      if (!(await isAdmin(req))) { res.status(403).json({ error: 'Only an instance admin can see connector requests.' }); return; }
      const { listDemand } = await import('./connector-demand');
      const limit = Number((req.query as any)?.limit) || 50;
      res.json({ success: true, data: await listDemand(limit) });
    } catch (error) { next(error); }
  }

  async getPreferences(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { getConnectorPrefs } = await import('./connector-prefs');
      res.json({ success: true, data: await getConnectorPrefs(userId) });
    } catch (error) { next(error); }
  }

  async updatePreferences(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { setConnectorPrefs } = await import('./connector-prefs');
      const { invalidateFallbackNote } = await import('./connector-fallback');
      const saved = await setConnectorPrefs(userId, { fallback: req.body.fallback });
      invalidateFallbackNote(userId);
      res.json({ success: true, data: saved });
    } catch (error) { next(error); }
  }
}

export default new ConnectorsController();
