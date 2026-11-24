import { Request, Response } from 'express';
import { isAdminViewer } from '../view/view-mode';
import { deployEnabled, deployPending, readDeployStatus, requestDeploy } from './deploy.service';

/** GET /admin/deploy/status — admin-only deployment state for the Framework tab. */
export async function getDeployStatus(req: Request, res: Response) {
  const user = (req as any).user;
  if (!isAdminViewer(user)) {
    return res.status(403).json({ error: 'Forbidden: admin access required' });
  }
  try {
    const [status, pending] = await Promise.all([readDeployStatus(), deployPending()]);
    return res.json({ success: true, data: { enabled: deployEnabled(), pending, status } });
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
    return res.status(e?.status || 500).json({ error: e?.message || 'Failed to queue deploy' });
  }
}