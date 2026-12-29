/**
 * User-defined custom tools — HTTP controller (`/api/digby/custom-tools`).
 * Owner-scoped to the authenticated JWT user; lazy-imports the service so
 * mounting the router stays lightweight for keyless route-posture tests.
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../middleware/auth';

const svc = () => import('./custom-tools.service');

function userIdOf(req: AuthRequest, res: Response): string | null {
  const id = req.user?.id || req.user?.userId;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return id;
}

class CustomToolsController {
  async list(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { listCustomTools } = await svc();
      res.json({ success: true, data: { tools: await listCustomTools(userId) } });
    } catch (error) { next(error); }
  }

  async create(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { createCustomTool } = await svc();
      const { testArgs, requireTestPass, ...input } = req.body ?? {};
      const out = await createCustomTool(userId, input, {
        ...(testArgs !== undefined ? { testArgs } : {}),
        ...(requireTestPass !== undefined ? { requireTestPass } : {}),
      });
      res.status(out.saved ? 201 : 200).json({ success: true, data: out });
    } catch (error) { next(error); }
  }

  async testDraft(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { testDraftCustomTool } = await svc();
      const { testArgs, ...input } = req.body ?? {};
      const testResult = await testDraftCustomTool(userId, input, testArgs ?? {});
      res.json({ success: true, data: { testResult } });
    } catch (error) { next(error); }
  }

  async update(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { updateCustomTool } = await svc();
      const { testArgs, requireTestPass, ...patch } = req.body ?? {};
      const out = await updateCustomTool(userId, String(req.params.id), patch, {
        ...(testArgs !== undefined ? { testArgs } : {}),
        ...(requireTestPass !== undefined ? { requireTestPass } : {}),
      });
      if (!out) { res.status(404).json({ error: 'Custom tool not found' }); return; }
      res.json({ success: true, data: out });
    } catch (error) { next(error); }
  }

  async test(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { testSavedCustomTool } = await svc();
      const out = await testSavedCustomTool(userId, String(req.params.id), req.body?.testArgs ?? {});
      if (!out) { res.status(404).json({ error: 'Custom tool not found' }); return; }
      res.json({ success: true, data: out });
    } catch (error) { next(error); }
  }

  async remove(req: AuthRequest, res: Response, next: NextFunction) {
    const userId = userIdOf(req, res); if (!userId) return;
    try {
      const { deleteCustomTool } = await svc();
      if (!(await deleteCustomTool(userId, String(req.params.id)))) {
        res.status(404).json({ error: 'Custom tool not found' });
        return;
      }
      res.json({ success: true });
    } catch (error) { next(error); }
  }
}

export default new CustomToolsController();
