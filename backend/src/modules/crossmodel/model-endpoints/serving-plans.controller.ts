/**
 * AI SERVING PLANS (ticket 255b8910) — thin HTTP transport over
 * serving-plans.service.ts, same style as the model-endpoints controller:
 * try/catch → next(error), requireAdmin before touching the service, and the
 * write-only key contract (presence + masked preview in views, NEVER a value).
 *
 *   GET  /admin/serving-plans            — the view (config + live leg + today's
 *                                          counters + decryptFailure flags)
 *   PUT  /admin/serving-plans            — { enabled?, providers? } (patch;
 *                                          keys write-only, '' semantics via clear*)
 *   POST /admin/serving-plans/:envKey/test — { leg: 'plan' | 'direct' } — live
 *                                          probe of ONE stored key against the
 *                                          provider's own /models route
 *   POST /admin/serving-plans/:envKey/reset-leg — switch back to the plan key now
 * (No separate failovers route — the GET view FOLDS the recent leg-change
 *  rows into its response as `failovers`, which the UI renders as the
 *  failover log; service.recentServingPlanLegChanges(20) is that source.)
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import * as service from './serving-plans.service';

/** Same gate crossmodel.controller's admin handlers use. */
function requireAdmin(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return false;
  }
  return true;
}

class ServingPlansController {
  /** GET /admin/serving-plans — the view (never key material). */
  async view(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      const [view, failovers] = await Promise.all([
        service.getServingPlansView(),
        service.recentServingPlanLegChanges(20).catch(() => []),
      ]);
      res.json({ success: true, data: { ...view, failovers } });
    } catch (error) {
      next(error);
    }
  }

  /** PUT /admin/serving-plans — partial update (keys write-only). */
  async update(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      const cfg = await service.saveServingPlans(req.body, req.user?.email ?? req.user?.id);
      const view = await service.getServingPlansView();
      res.json({ success: true, data: { view, saved: { enabled: cfg.enabled, updatedAt: cfg.updatedAt } } });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/serving-plans/:envKey/test — live probe of one leg's key. */
  async test(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      const leg = req.body?.leg === 'direct' ? 'direct' : 'plan';
      const result = await service.testServingPlanLeg(req.params.envKey, leg);
      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/serving-plans/:envKey/register — one-click bridge (ticket
   * 626cb6fc): write the plan endpoint into the model-endpoints registry so
   * its models become selectable in Model roles pickers. */
  async register(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      const models = Array.isArray(req.body?.models)
        ? req.body.models.filter((m: unknown): m is string => typeof m === 'string' && !!m.trim()).slice(0, 50)
        : undefined;
      const result = await service.registerServingPlanEndpoint(req.params.envKey, models ? { models } : undefined);
      if (!result.ok) { res.status(400).json({ error: result.error }); return; }
      res.json({ success: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/serving-plans/:envKey/reset-leg — switch back to the plan key now. */
  async resetLeg(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      const result = await service.resetServingPlanLeg(req.params.envKey);
      if (!result.ok) { res.status(400).json({ error: result.error }); return; }
      res.json({ success: true, data: { view: await service.getServingPlansView() } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /admin/serving-plans/catalog (ticket ec60ea61) — every provider's
   *  persisted plan-catalog snapshot + its drift against the registry row
   *  the Register button created: the "is this list stale?" surface. */
  async catalogs(req: AuthRequest, res: Response, next: NextFunction) {
    if (!requireAdmin(req, res)) return;
    try {
      res.json({ success: true, data: await service.getServingPlansCatalogs() });
    } catch (error) {
      next(error);
    }
  }
}

export default new ServingPlansController();
