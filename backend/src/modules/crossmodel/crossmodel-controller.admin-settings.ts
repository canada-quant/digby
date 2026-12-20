/**
 * CrossModelController — the deep-research quota and the admin settings handlers (web search, patience,
 * supervisors, prompt rescaffold, depth policy). The generic PUT /admin/settings/:key (updateAdminSetting) stays
 * in crossmodel.controller.ts. Split out of crossmodel.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * CrossModelController there.
 */

import { Request, Response } from 'express';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { isAdminViewer } from './view/view-mode';
import logger from '../../utils/logger';
import prisma from '../../config/database';
import {
  checkDeepResearchQuota, getPatienceAutoOnly, getPatienceAutoOnlyState, getDepthPolicyPublic,
} from './rate-limit.service';
// Supervisor OFF switch (owner 2026-09-26): the two admin-only SystemSettings
// ride the generic PUT /admin/settings/:key with validation + audit + telemetry.
import { getSupervisorSwitchState } from '../digby/platform/supervisor-switch';
// Web-search provider config (ticket 6f4d42f2): admin-settable Bright Data
// credentials for self-hosted/Edge instances — Admin → Settings → Web search.
import {
  getWebSearchConfigStatus, saveWebSearchConfig, testWebSearchProvider,
} from '../digby/platform/search-provider-config';

export class CrossModelAdminSettingsHandlers {
  // ── Deep Research Quota (for authenticated users) ─────────────────────────

  /**
   * GET /api/crossmodel/deep-research/quota
   * Returns the user's remaining deep_research quota for today.
   */
  async getDeepResearchQuota(req: Request, res: Response) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.json({ success: true, data: { used: 0, limit: 0, remaining: 0, authenticated: false } });
      }
      const quota = await checkDeepResearchQuota(userId);
      // Depth UX (2026-09-26, audit sse-ui-restore-14): the patience_auto_only
      // switch reaches Account → Advanced as `autoOnly` — while it is on the
      // presets are honest only as paused (every explicit preset is routed as
      // Auto in streamQuery). A reader failure reads as off (fail open).
      let autoOnly = false;
      try { autoOnly = await getPatienceAutoOnly(); } catch { autoOnly = false; }
      return res.json({
        success: true,
        data: { ...quota, authenticated: true, autoOnly },
      });
    } catch (error: any) {
      logger.error('getDeepResearchQuota error:', error.message);
      return res.status(500).json({ error: 'Failed to get quota' });
    }
  }

  // ── Admin: System Settings ────────────────────────────────────────────────

  /**
   * GET /api/crossmodel/admin/settings
   * Returns all SystemSettings (admin only).
   */
  async getAdminSettings(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const settings = await prisma.systemSetting.findMany();
      const result: Record<string, string> = {};
      for (const s of settings) {
        result[s.key] = s.value;
      }
      return res.json({ success: true, data: result });
    } catch (error: any) {
      logger.error('getAdminSettings error:', error.message);
      return res.status(500).json({ error: 'Failed to get settings' });
    }
  }

  /**
   * GET /api/crossmodel/admin/web-search-config
   * The web-search provider status (admin only — Admin → Settings → Web
   * search, ticket 6f4d42f2): what the search backend resolves RIGHT NOW
   * (source 'env' | 'store' | null), the stored key's masked preview (the key
   * itself is NEVER returned), zone, enabled, env-precedence, updatedBy/At.
   */
  async getWebSearchConfig(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const status = await getWebSearchConfigStatus();
      return res.json({ success: true, data: status });
    } catch (error: any) {
      logger.error('getWebSearchConfig error:', error.message);
      return res.status(500).json({ error: 'Failed to read web-search config' });
    }
  }

  /**
   * PUT /api/crossmodel/admin/web-search-config
   * Save the Bright Data key/zone (admin only, ticket 6f4d42f2). Body:
   * { apiKey?, zone?, enabled?, clear? } — apiKey is required the first time;
   * a save NEVER echoes the key back (the response is the status with a masked
   * preview). Validation errors map to 400 with the operator-actionable text.
   */
  async updateWebSearchConfig(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const body = (req.body ?? {}) as {
        apiKey?: string; zone?: string; serpZone?: string; browserZone?: string; enabled?: boolean; clear?: boolean;
        activeProvider?: string; searxng?: any; brave?: any; kagi?: any;
      };
      // CHAT-6: the per-provider blocks are copied field by field (strings
      // coerced, unknown keys dropped) — the service validates the values.
      const providerPart = (p: any, field: 'baseUrl' | 'apiKey') => (p && typeof p === 'object' ? {
        ...(p[field] !== undefined ? { [field]: String(p[field]) } : {}),
        ...(p.clear !== undefined ? { clear: !!p.clear } : {}),
      } : p); // a non-object is passed through so the service refuses it with a 400
      const status = await saveWebSearchConfig(
        {
          ...(body.apiKey !== undefined ? { apiKey: String(body.apiKey) } : {}),
          ...(body.zone !== undefined ? { zone: String(body.zone) } : {}),
          ...(body.serpZone !== undefined ? { serpZone: String(body.serpZone) } : {}),
          ...(body.browserZone !== undefined ? { browserZone: String(body.browserZone) } : {}),
          ...(body.enabled !== undefined ? { enabled: !!body.enabled } : {}),
          ...(body.clear !== undefined ? { clear: !!body.clear } : {}),
          ...(body.activeProvider !== undefined ? { activeProvider: String(body.activeProvider) } : {}),
          ...(body.searxng !== undefined ? { searxng: providerPart(body.searxng, 'baseUrl') } : {}),
          ...(body.brave !== undefined ? { brave: providerPart(body.brave, 'apiKey') } : {}),
          ...(body.kagi !== undefined ? { kagi: providerPart(body.kagi, 'apiKey') } : {}),
        },
        String(user?.email || user?.id || 'admin'),
      );
      return res.json({ success: true, data: status });
    } catch (error: any) {
      // Validation failures carry operator-actionable text — surface it.
      if (error instanceof Error && error.message) {
        return res.status(400).json({ error: error.message });
      }
      logger.error('updateWebSearchConfig error:', error?.message || error);
      return res.status(500).json({ error: 'Failed to save web-search config' });
    }
  }

  /**
   * POST /api/crossmodel/admin/web-search-config/test
   * CHAT-6: run ONE fixed, neutral probe search ("open source software") on a
   * provider — the active one, or { provider } to check a configured one
   * before selecting it — through the same adapter the search tier uses.
   * Admin only. Spends one query of that provider's quota. The answer is
   * { provider, ok, count, sample[≤3]{title,url}, error, code, ms } — never a key.
   */
  async testWebSearchConfig(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const provider = (req.body ?? {}).provider;
      const result = await testWebSearchProvider(provider === undefined || provider === null ? undefined : String(provider));
      return res.json({ success: true, data: result });
    } catch (error: any) {
      if (error instanceof Error && error.message) {
        return res.status(400).json({ error: error.message });
      }
      logger.error('testWebSearchConfig error:', error?.message || error);
      return res.status(500).json({ error: 'Failed to run the web-search test' });
    }
  }

  /**
   * GET /api/crossmodel/admin/settings/patience
   * The Always-Auto switch (`patience_auto_only`) with `enabled`, `since` (the
   * row's last write), `updatedBy` (the `patience_auto_only_by` audit row —
   * null for the unattributed 2026-09-26 20:35Z prod flip), `source`
   * ('setting' = store row in force, 'env' = boot default), `bootDefault` and
   * the harness status `line`. Admin only. Flip with
   * PUT /admin/settings/patience_auto_only, body { value: '0' | '1' }.
   */
  async getAdminPatienceSettings(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const state = await getPatienceAutoOnlyState();
      return res.json({ success: true, data: state });
    } catch (error: any) {
      logger.error('getAdminPatienceSettings error:', error?.message ?? error);
      return res.status(500).json({ error: 'Failed to get the patience switch' });
    }
  }

  /**
   * GET /api/crossmodel/admin/settings/supervisors
   * The two supervisor OFF switches (owner 2026-09-26) with `since` (the last
   * flip write), `updatedBy` (the admin who flipped it), `skipped` (machine
   * wakes skipped since the flip) and the harness-composed status `line`.
   * Admin only. Flip with PUT /admin/settings/fleet_supervisor_enabled or
   * /admin/settings/project_supervisors_enabled, body { value: '0' | '1' }.
   */
  async getAdminSupervisorSettings(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const state = await getSupervisorSwitchState();
      return res.json({ success: true, data: state });
    } catch (error: any) {
      logger.error('getAdminSupervisorSettings error:', error.message);
      return res.status(500).json({ error: 'Failed to get supervisor settings' });
    }
  }

  /**
   * POST /api/crossmodel/admin/prompts/rescaffold — layered prompts
   * (2026-09-27): re-scaffold every stored supervisor prompt + stock sweep
   * body from each project's own brief (platform/prompt-migrate.ts). Admin
   * only; `dryRun: true` reports without writing. The per-wake path (ensure /
   * the watchdog heal) converges the same rows one lane at a time — this is
   * the whole-account sweep for the day the layering ships.
   */
  async rescaffoldPrompts(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const body = (req.body ?? {}) as { userId?: unknown; dryRun?: unknown; sweeps?: unknown; limit?: unknown };
      const { migrateSupervisorPrompts } = await import('../digby/platform/prompt-migrate');
      const report = await migrateSupervisorPrompts({
        userId: typeof body.userId === 'string' && body.userId.trim() ? body.userId.trim() : null,
        dryRun: body.dryRun === true || body.dryRun === 'true',
        sweeps: body.sweeps !== false && body.sweeps !== 'false',
        limit: typeof body.limit === 'number' ? body.limit : undefined,
      });
      return res.json({ success: true, data: report });
    } catch (error: any) {
      logger.error('rescaffoldPrompts error:', error.message);
      return res.status(500).json({ error: 'Failed to re-scaffold supervisor prompts' });
    }
  }

  /**
   * GET /api/crossmodel/admin/settings/patience-auto-only
   * The always-Auto switch with `since` (the last flip write) and `updatedBy`
   * (the admin who flipped it; null for the pre-audit 2026-09-26 20:35Z row).
   * Admin only. Flip with PUT /admin/settings/patience_auto_only { value: '0'|'1' }.
   */
  async getAdminPatienceAutoOnly(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const state = await getPatienceAutoOnlyState();
      return res.json({ success: true, data: state });
    } catch (error: any) {
      logger.error('getAdminPatienceAutoOnly error:', error.message);
      return res.status(500).json({ error: 'Failed to get the always-Auto switch' });
    }
  }

  /**
   * GET /api/crossmodel/depth/policy
   * The user-facing depth policy: `autoOnly` true = every human send is routed
   * as Auto right now (an Account → Advanced preset is recorded as the
   * requested depth but does not pick the run). Signed-in only (the app-level
   * guard). No admin facts leak here — just the flag the Advanced tab needs to
   * be honest. Never 500s on a reader failure: the flag fails open to false.
   */
  async getDepthPolicy(_req: Request, res: Response) {
    const policy = await getDepthPolicyPublic();
    return res.json({ success: true, data: policy });
  }
}
