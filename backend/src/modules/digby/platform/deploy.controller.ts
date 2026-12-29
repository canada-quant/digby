import { Request, Response } from 'express';
import logger from '../../../utils/logger';
import { isAdminViewer } from '../view/view-mode';
import {
  deployEnabled,
  deployPending,
  readDeployStatus,
  readRunningBuild,
  requestDeploy,
} from './deploy.service';
import {
  getUpstreamSyncStatus,
  mergeSmartSyncPrAndDeploy,
  provisionFrameworkProject,
  startSmartUpstreamSync,
} from './upstream-sync.service';

/** GET /admin/deploy/status — admin-only deployment state for the Framework tab. */
export async function getDeployStatus(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const [status, pending] = await Promise.all([readDeployStatus(), deployPending()]);
    return res.json({
      success: true,
      data: { enabled: deployEnabled(), pending, status, running: readRunningBuild() },
    });
  } catch {
    return res.status(500).json({ error: 'Failed to read deploy status' });
  }
}

/** POST /admin/deploy — queue one deploy ('pull' published release or 'fork' self-deploy; omitted mode = the host's DEPLOY_DEFAULT_MODE); the host path unit runs it. */
export async function postDeploy(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  if (!deployEnabled()) {
    return res.status(503).json({ error: 'Deployment is not enabled on this instance (set DEPLOY_ENABLED=1 and mount /deploy-state).' });
  }
  try {
    const request = await requestDeploy({
      mode: (req.body as any)?.mode,
      tag: (req.body as any)?.tag,
      by: String(user?.email || user?.id || ''),
    });
    return res.status(202).json({ success: true, data: { queued: true, request } });
  } catch (e: any) {
    const status = e?.status || 500;
    logger.warn(`deploy.controller: postDeploy failed (${status}): ${e?.message || e}`);
    return res.status(status).json({ error: e?.message || 'Failed to queue deploy' });
  }
}

/**
 * GET /admin/deploy/upstream — admin-only upstream update check + smart-sync
 * lifecycle state (compares canada-quant/digby against this fork, analyzes
 * config/compose/migration impact, and reconciles active session/PR/deploy state).
 */
export async function getUpstreamSync(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const refresh = String(req.query?.refresh ?? '').trim() === '1' || String(req.query?.refresh ?? '').trim() === 'true';
    const data = await getUpstreamSyncStatus({
      callerUserId: String(user?.id || ''),
      refresh,
    });
    return res.json({ success: true, data });
  } catch (e: any) {
    return res.status(e?.statusCode || e?.status || 500).json({ error: e?.message || 'Failed to check upstream status' });
  }
}

/**
 * POST /admin/deploy/smart-sync — admin-only: launches a Framework coding
 * session using the instance's configured coding model to merge upstream
 * canada-quant/digby, resolve conflicts, audit self-hosted config/compose/
 * migration compatibility, run tests, and open a PR on the fork.
 */
export async function postSmartUpstreamSync(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await startSmartUpstreamSync({
      callerUserId: String(user?.id || ''),
      callerEmail: String(user?.email || user?.id || ''),
      targetRef: body.targetRef,
      autoMerge: body.autoMerge === true,
      autoDeploy: body.autoDeploy !== false,
      model: body.model,
      force: body.force === true,
    });
    return res.status(202).json({ success: true, data: result });
  } catch (e: any) {
    const status = e?.statusCode || e?.status || 500;
    logger.warn(`deploy.controller: postSmartUpstreamSync failed (${status}): ${e?.message || e}`);
    return res.status(status).json({
      error: e?.message || 'Failed to start Smart Sync',
      ...(e?.sessionId ? { sessionId: e.sessionId } : {}),
    });
  }
}

/**
 * POST /admin/deploy/provision-framework-project — admin-only: idempotently
 * creates (or repairs) the instance's Framework project row pointing at its
 * configured SELF_REPO / GITHUB_REPO_SLUG so the Framework tab and Smart Sync
 * work in one click on fresh or wiped self-hosted instances.
 */
export async function postProvisionFrameworkProject(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const data = await provisionFrameworkProject({
      callerUserId: String(user?.id || ''),
      callerEmail: String(user?.email || user?.id || ''),
    });
    return res.status(data.created ? 201 : 200).json({ success: true, data });
  } catch (e: any) {
    const status = e?.statusCode || e?.status || 500;
    logger.warn(`deploy.controller: postProvisionFrameworkProject failed (${status}): ${e?.message || e}`);
    return res.status(status).json({
      error: e?.message || 'Failed to provision Framework project',
    });
  }
}

/**
 * POST /admin/deploy/smart-sync/merge — admin-only: squash-merges the verified
 * Smart Sync PR on the fork (exact-head SHA guarded) and immediately triggers
 * a `fork` deploy when deployment is enabled.
 */
export async function postMergeSmartSync(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await mergeSmartSyncPrAndDeploy({
      callerUserId: String(user?.id || ''),
      callerEmail: String(user?.email || user?.id || ''),
      prNumber: body.prNumber,
      expectedHeadSha: body.expectedHeadSha,
      deploy: body.deploy !== false,
    });
    return res.json({ success: true, data: result });
  } catch (e: any) {
    const status = e?.statusCode || e?.status || 500;
    logger.warn(`deploy.controller: postMergeSmartSync failed (${status}): ${e?.message || e}`);
    return res.status(status).json({ error: e?.message || 'Failed to merge Smart Sync PR' });
  }
}
