/**
 * Admin → Jobs → "Observability" — the READ-ONLY telemetry export status
 * (roadmap SEC-6). One route: is OTLP configured (endpoint HOST only — never
 * the URL, its path or the OTEL_EXPORTER_OTLP_HEADERS values), did the last
 * export succeed, how deep is the queue, how much was dropped; is Langfuse
 * configured and is content capture on.
 *
 * The status is the WEB process's own exporter (the process that answers this
 * route). The worker runs its own exporter with the same configuration; its
 * health shows up at the collector as service.name digby-worker.
 *
 * MOUNTED BEHIND the single app-level `authenticate` guard (app.ts order
 * contract). Admin-gated per handler with the ONE predicate every admin
 * surface uses (isAdminViewer — the ADMIN role; the owner e-mail only on the
 * production instance); a child account is refused outright. No router-level
 * `router.use(...)`: route-posture.test.ts pins that pattern.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../../../middleware/auth';
import { isAdminViewer } from '../view/view-mode';
import { observabilityStatus } from '../../../utils/telemetry/telemetry';

export const observabilityAdminRoutes = Router();

function forbidUnlessAdmin(req: AuthRequest, res: Response): boolean {
  const user = req.user;
  if (!user || user.isChild === true || !isAdminViewer(user as any)) {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return true;
  }
  return false;
}

/**
 * @swagger
 * /api/crossmodel/admin/observability/status:
 *   get:
 *     summary: Telemetry export status — OTLP and Langfuse (admin only, read-only)
 *     description: >
 *       Whether OTLP export is configured and running (endpoint host only), the
 *       last successful / failed export, queue depth and dropped count, and
 *       whether Langfuse export and its content capture are on. Never returns
 *       an endpoint URL, header value or key.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
observabilityAdminRoutes.get('/admin/observability/status', (req, res) => {
  if (forbidUnlessAdmin(req as AuthRequest, res)) return;
  res.json(observabilityStatus());
});
