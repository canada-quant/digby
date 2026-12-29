/**
 * User-facing usage reporting routes (`Account → Usage`).
 *
 * AUTH IS APP-LEVEL (the single-guard contract, pinned by route-posture.test.ts):
 * mounted behind `authenticate` in `app.ts` via `mountApi(app, '', usageReportRoutes)`.
 * Every route enforces `rejectChild` and scopes strictly to `req.user!.id`.
 *
 * Service module is lazy-imported inside the handler so keyless route-posture
 * tests mount this router without pulling Prisma / Redis / env validation.
 */

import { Router, type NextFunction, type Response } from 'express';
import { AuthRequest, rejectChild } from '../../middleware/auth';

const router = Router();

/**
 * GET /usage/report?window=today|7d|14d|30d
 * Returns the caller's token & usage breakdown by entity type, trigger source,
 * project/folder, named agent/assistant, and individual session.
 */
router.get('/usage/report', rejectChild, async (req, res: Response, next: NextFunction) => {
  try {
    const user = (req as AuthRequest).user;
    if (!user?.id) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const { getUserUsageReport } = await import('./platform/user-usage-report.service');
    const report = await getUserUsageReport(
      { id: user.id, role: user.role, email: user.email },
      { window: (req.query as Record<string, unknown>)?.window },
    );
    res.json({ success: true, data: report });
  } catch (err) {
    next(err);
  }
});

export default router;
