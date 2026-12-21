/**
 * AGT-8 — work-sync HTTP handlers. Personal routes act on the CALLER's own
 * sources only (someone else's source is a 404); admin routes require the
 * instance admin (isAdminViewer — the AGT-7 connector-demand rule).
 */

import type { Response, NextFunction } from 'express';
import type { AuthRequest } from '../../../middleware/auth';
import { isProvider, type EnterpriseTokenProvider, type WorkSyncProvider } from './work-sync-config';
import * as svc from './work-sync.service';

function userIdOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?.id || req.user?.userId;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return id;
}

async function isAdmin(req: AuthRequest): Promise<boolean> {
  const { isAdminViewer } = await import('../view/view-mode');
  return isAdminViewer(req.user ?? null);
}

function fail(res: Response, next: NextFunction, err: unknown): void {
  if (err instanceof svc.WorkSyncError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code });
    return;
  }
  next(err);
}

const adminOnly = async (req: AuthRequest, res: Response): Promise<string | null> => {
  const id = userIdOf(req, res);
  if (!id) return null;
  if (!(await isAdmin(req))) { res.status(403).json({ success: false, error: 'Only an instance admin can manage work sources.', code: 'ADMIN_ONLY' }); return null; }
  return id;
};

export async function status(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try { res.json({ success: true, data: await svc.personalStatus(userId) }); } catch (e) { fail(res, next, e); }
}

export async function enable(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try { res.json({ success: true, data: await svc.enablePersonal(userId, req.body.provider, req.body.label ?? null, req.body.target) }); } catch (e) { fail(res, next, e); }
}

export async function update(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try { res.json({ success: true, data: await svc.setPersonalPaused(userId, req.params.id, req.body.paused === true) }); } catch (e) { fail(res, next, e); }
}

export async function remove(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try { await svc.disablePersonal(userId, req.params.id); res.json({ success: true }); } catch (e) { fail(res, next, e); }
}

export async function resync(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try { res.json({ success: true, data: await svc.resyncPersonal(userId, req.params.id) }); } catch (e) { fail(res, next, e); }
}

export async function adminList(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try { res.json({ success: true, data: await svc.adminOverview(adminId) }); } catch (e) { fail(res, next, e); }
}

export async function saveEnterpriseCred(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try {
    res.json({
      success: true,
      data: await svc.saveEnterpriseCredential(userId, {
        provider: req.body.provider as EnterpriseTokenProvider,
        token: req.body.token,
        baseUrl: req.body.baseUrl ?? null,
      }),
    });
  } catch (e) { fail(res, next, e); }
}

export async function testEnterpriseCred(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try {
    res.json({
      success: true,
      data: await svc.testEnterpriseCredential(userId, {
        provider: req.body.provider as EnterpriseTokenProvider,
        token: req.body.token,
        baseUrl: req.body.baseUrl ?? null,
      }),
    });
  } catch (e) { fail(res, next, e); }
}

export async function deleteEnterpriseCred(req: AuthRequest, res: Response, next: NextFunction) {
  const userId = userIdOf(req, res); if (!userId) return;
  try {
    await svc.removeEnterpriseCredential(userId, req.params.provider as EnterpriseTokenProvider);
    res.json({ success: true });
  } catch (e) { fail(res, next, e); }
}

export async function adminTargets(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try {
    const q = req.query as Record<string, string | undefined>;
    const prov: WorkSyncProvider = isProvider(q.provider) ? q.provider : 'microsoft';
    res.json({ success: true, data: await svc.listTargets(adminId, { provider: prov, search: q.q, siteId: q.siteId, googleLabel: q.label ?? null }) });
  } catch (e) { fail(res, next, e); }
}

export async function adminCreate(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try { res.status(201).json({ success: true, data: await svc.createOrgSource(adminId, req.body) }); } catch (e) { fail(res, next, e); }
}

export async function adminUpdate(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try { res.json({ success: true, data: await svc.updateOrgSource(req.params.id, req.body) }); } catch (e) { fail(res, next, e); }
}

export async function adminRecrawl(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try { res.json({ success: true, data: await svc.recrawlOrgSource(req.params.id) }); } catch (e) { fail(res, next, e); }
}

export async function adminRemove(req: AuthRequest, res: Response, next: NextFunction) {
  const adminId = await adminOnly(req, res); if (!adminId) return;
  try { await svc.deleteOrgSource(req.params.id); res.json({ success: true }); } catch (e) { fail(res, next, e); }
}
