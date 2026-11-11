import { Request, Response, NextFunction } from 'express';
import dashboardService from './dashboard.service';
import { isAdminViewer } from '../crossmodel/view/view-mode';

/** `?scope=all` is the instance-wide view, reserved for admins (audit 2026-11-10). */
function wantsAllScope(req: Request): boolean {
  return String((req.query as any)?.scope ?? '').trim().toLowerCase() === 'all';
}

/**
 * The authenticated caller's id, or null when there is none.
 *
 * FAIL CLOSED (review 2026-11-11, PR #15): auth middleware is supposed to attach
 * `req.user`, but a route mounted before it — or a future refactor that drops the
 * guard — would leave `user` undefined, and `userId: undefined` in a Prisma
 * `where` matches EVERY row rather than none. Neither handler may ever run a
 * tenant-scoped query without a real id, so both refuse here.
 */
function callerId(req: Request): string | null {
  const id = (req as any)?.user?.id;
  return typeof id === 'string' && id.trim() !== '' ? id : null;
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

    const userId = callerId(req);
    if (!userId) {
      // Fail CLOSED: no caller id means no tenant scope, and an unscoped read is
      // exactly the instance-wide leak this guards (review 2026-11-11).
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const stats = await dashboardService.getStats(userId, scopeAll);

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
    const userId = callerId(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' }); // fail closed (review 2026-11-11)
    const activities = await dashboardService.getRecentActivities(userId, limit, scopeAll);

    res.json({
      success: true,
      data: activities,
    });
  } catch (error) {
    next(error);
  }
};
