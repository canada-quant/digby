import { Request, Response, NextFunction } from 'express';
import dashboardService from './dashboard.service';
import { isAdminViewer } from '../crossmodel/view/view-mode';

/** `?scope=all` is the instance-wide view, reserved for admins (audit 2026-11-10). */
function wantsAllScope(req: Request): boolean {
  return String((req.query as any)?.scope ?? '').trim().toLowerCase() === 'all';
}

/**
 * @swagger
 * /api/dashboard/stats:
 *   get:
 *     summary: Get dashboard statistics
 *     tags: [Dashboard]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: scope
 *         schema:
 *           type: string
 *           enum: [all]
 *         description: Admin only — instance-wide counts (default is the caller's own)
 *     responses:
 *       200:
 *         description: Dashboard statistics
 */
export const getStats = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    const scopeAll = wantsAllScope(req);
    if (scopeAll && !isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    const stats = await dashboardService.getStats(user.id, scopeAll);

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @swagger
 * /api/dashboard/activities:
 *   get:
 *     summary: Get recent activities
 *     tags: [Dashboard]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         description: Number of activities to return (default: 10)
 *       - in: query
 *         name: scope
 *         schema:
 *           type: string
 *           enum: [all]
 *         description: Admin only — the instance-wide feed (default is the caller's own)
 *     responses:
 *       200:
 *         description: Recent activities
 */
export const getRecentActivities = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    const scopeAll = wantsAllScope(req);
    if (scopeAll && !isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;
    const activities = await dashboardService.getRecentActivities(user.id, limit, scopeAll);

    res.json({
      success: true,
      data: activities,
    });
  } catch (error) {
    next(error);
  }
};
