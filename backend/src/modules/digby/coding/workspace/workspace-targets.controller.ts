/**
 * ENG-11 / SEC-9 — HTTP transport over targets.service.ts.
 *
 * Admin handlers are ADMIN-gated the way the plugin and worker-role handlers
 * are (403 { error } before touching anything); the router sits behind the
 * app-level authenticate guard + rejectChild. The session / folder pick is
 * owner-only (a project admin may set the folder's). No response ever carries
 * a credential: targets come back through toTargetView (secret flags only).
 */

import { Response, NextFunction } from 'express';
import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import { AuthRequest } from '../../../../middleware/auth';
import {
  WorkspaceTargetError, confirmTargetHostKey, createTarget, deleteTarget, getProjectWorkspaceView, getSessionWorkspaceView,
  getTargetView, listTargetOptions, listTargets, recordTargetTest, scanTargetHostKey, setProjectWorkspace, setSessionWorkspace,
  updateTarget, updateWorkspaceSettings,
} from './targets.service';
import { getWorkspaceAdminSettings } from './policy';

function requireAdmin(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return false;
  }
  return true;
}

function fail(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof WorkspaceTargetError) { res.status(err.status).json({ error: err.message }); return; }
  next(err);
}

async function dockerStatus(): Promise<{ containerMode: boolean; runtimes: string[] | null }> {
  try {
    const c = await import('../container.service');
    if (!c.isContainerMode()) return { containerMode: false, runtimes: null };
    if (!(await c.isDockerAvailable())) return { containerMode: true, runtimes: null };
    return { containerMode: true, runtimes: await c.dockerRuntimes() };
  } catch { return { containerMode: false, runtimes: null }; }
}

/** GET /admin/workspace-targets — every target (secret flags only), the admin defaults, this server's docker runtimes. */
export async function adminListTargets(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const [targets, settings, docker] = await Promise.all([listTargets(), getWorkspaceAdminSettings({ fresh: true }), dockerStatus()]);
    res.json({ success: true, data: { targets, settings, docker } });
  } catch (err) { fail(err, res, next); }
}

/** POST /admin/workspace-targets — create a target. */
export async function adminCreateTarget(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const t = await createTarget(req.body ?? {}, req.user?.id ?? null);
    logger.info(`workspace targets: ${req.user?.id} created ${t.type} target ${t.id} (${t.name})`);
    res.status(201).json({ success: true, data: t });
  } catch (err) { fail(err, res, next); }
}

/** PUT /admin/workspace-targets/:id — update (secrets: omitted = kept, null = cleared). */
export async function adminUpdateTarget(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const t = await updateTarget(String(req.params.id), req.body ?? {}, req.user?.id ?? null);
    logger.info(`workspace targets: ${req.user?.id} updated target ${t.id}`);
    res.json({ success: true, data: t });
  } catch (err) { fail(err, res, next); }
}

/** DELETE /admin/workspace-targets/:id — sessions / folders on it fall back (references set to NULL). */
export async function adminDeleteTarget(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    await deleteTarget(String(req.params.id));
    logger.info(`workspace targets: ${req.user?.id} deleted target ${req.params.id}`);
    res.json({ success: true });
  } catch (err) { fail(err, res, next); }
}

/** POST /admin/workspace-targets/:id/test — reach the target (no session checkout is created). */
export async function adminTestTarget(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const id = String(req.params.id);
    await getTargetView(id); // 404 for an unknown id
    const { testTargetConnection } = await import('./index');
    const result = await testTargetConnection(id);
    await recordTargetTest(id, result.ok, result.message);
    res.json({ success: true, data: { ...result, target: await getTargetView(id) } });
  } catch (err) { fail(err, res, next); }
}

/** POST /admin/workspace-targets/:id/host-key/scan — body { paste? }: scan (or parse) the ssh host key; it stays PENDING. */
export async function adminScanHostKey(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const paste = typeof req.body?.paste === 'string' ? req.body.paste : undefined;
    res.json({ success: true, data: await scanTargetHostKey(String(req.params.id), { paste }) });
  } catch (err) { fail(err, res, next); }
}

/** POST /admin/workspace-targets/:id/host-key/confirm — body { fingerprint }: pin the pending key with that fingerprint. */
export async function adminConfirmHostKey(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const t = await confirmTargetHostKey(String(req.params.id), String(req.body?.fingerprint ?? ''), req.user?.id ?? null);
    logger.info(`workspace targets: ${req.user?.id} confirmed the ssh host key of target ${t.id} (${t.hostKey?.fingerprint})`);
    res.json({ success: true, data: t });
  } catch (err) { fail(err, res, next); }
}

/** PUT /admin/workspace-settings — { defaultTargetId?, untrustedNetworkOff?, dockerRuntime? }. */
export async function adminUpdateWorkspaceSettings(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    const settings = await updateWorkspaceSettings(req.body ?? {});
    logger.info(`workspace targets: ${req.user?.id} updated the workspace defaults`);
    res.json({ success: true, data: settings });
  } catch (err) { fail(err, res, next); }
}

/** GET /coding/workspace-targets — the targets a session or folder can pick (built-in docker first). */
export async function listPickableTargets(_req: AuthRequest, res: Response, next: NextFunction) {
  try { res.json({ success: true, data: await listTargetOptions() }); } catch (err) { fail(err, res, next); }
}

async function ownsSession(sessionId: string, userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const row = await (prisma as any).chatCodingState.findUnique({ where: { id: sessionId }, select: { userId: true } }).catch(() => null);
  return !!row && row.userId === userId;
}

async function canEditProject(projectId: string, req: AuthRequest): Promise<boolean> {
  const userId = req.user?.id;
  if (!userId) return false;
  const row = await (prisma as any).crossModelProject.findUnique({ where: { id: projectId }, select: { userId: true } }).catch(() => null);
  if (!row) return false;
  if (row.userId === userId) return true;
  const member = await (prisma as any).projectMember.findUnique({ where: { projectId_userId: { projectId, userId } }, select: { role: true } }).catch(() => null);
  return member?.role === 'admin';
}

/** GET /coding/sessions/:id/workspace — the session's picks, its folder's, and the effective target + posture. Owner only. */
export async function getSessionWorkspace(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    if (!(await ownsSession(id, req.user?.id))) return res.status(404).json({ error: 'Session not found' });
    const view = await getSessionWorkspaceView(id);
    if (!view) return res.status(404).json({ error: 'Session not found' });
    res.json({ success: true, data: view });
  } catch (err) { fail(err, res, next); }
}

/**
 * PUT /coding/sessions/:id/workspace — { targetId?, networkMode? } (null = inherit). Owner only.
 * A changed posture replaces the session's container before the next command
 * when no run is in flight (a non-default posture is also enforced at the next
 * container start by its label).
 */
export async function putSessionWorkspace(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    if (!(await ownsSession(id, req.user?.id))) return res.status(404).json({ error: 'Session not found' });
    const before = await getSessionWorkspaceView(id);
    await setSessionWorkspace(id, { targetId: req.body?.targetId, networkMode: req.body?.networkMode });
    const after = await getSessionWorkspaceView(id);
    if (before && after && (before.effective.signature !== after.effective.signature || before.effective.targetId !== after.effective.targetId)) {
      const inFlight = await (prisma as any).agentRun.count({ where: { sessionId: id, status: { in: ['queued', 'running'] } } }).catch(() => 1);
      if (!inFlight) await import('../container.service').then((c) => c.stopSessionContainer(id)).catch(() => undefined);
    }
    res.json({ success: true, data: after });
  } catch (err) { fail(err, res, next); }
}

/** GET /coding/projects/:id/workspace — the folder's picks + the options. Owner / project admin. */
export async function getProjectWorkspace(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    if (!(await canEditProject(id, req))) return res.status(404).json({ error: 'Project not found' });
    const view = await getProjectWorkspaceView(id);
    if (!view) return res.status(404).json({ error: 'Project not found' });
    res.json({ success: true, data: view });
  } catch (err) { fail(err, res, next); }
}

/** PUT /coding/projects/:id/workspace — { targetId?, networkMode? } (null = inherit). Owner / project admin. */
export async function putProjectWorkspace(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    if (!(await canEditProject(id, req))) return res.status(404).json({ error: 'Project not found' });
    await setProjectWorkspace(id, { targetId: req.body?.targetId, networkMode: req.body?.networkMode });
    res.json({ success: true, data: await getProjectWorkspaceView(id) });
  } catch (err) { fail(err, res, next); }
}
