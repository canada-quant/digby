/**
 * Enterprise Org Spend Budgets, Chargeback Export & DLP Egress Policy Routes
 * (SOTA Phase 2B + 2C).
 *
 * Mounted behind the single app-level `authenticate` guard in `app.ts`.
 * Every handler enforces tenancy + RBAC via `requireOrgCapability`:
 *   - `GET  /orgs/:orgId/spend-budgets`  (`billing:read`)
 *   - `PUT  /orgs/:orgId/spend-budgets`  (`billing:update`)
 *   - `GET  /orgs/:orgId/chargeback`     (`billing:read`, `?from=&to=&format=json|csv`)
 *   - `GET  /orgs/:orgId/dlp-policy`     (`org:read`)   — Org DLP policy (chat, Platform `/v1/*`, A2A `/a2a`, inbound replies & realtime voice)
 *   - `PUT  /orgs/:orgId/dlp-policy`     (`org:update`) — Org DLP policy (chat, Platform `/v1/*`, A2A `/a2a`, inbound replies & realtime voice)
 *
 * Non-members receive 404 (no cross-tenant existence oracle). Zero ad-hoc role
 * checks — obeys the `org-members.routes.test.ts` structural RBAC invariant.
 */

import { Router } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import logger from '../../../utils/logger';
import { requireOrgCapability } from './org-access';
import { auditContextFromRequest, recordAuditEvent } from './audit-log';
import {
  buildOrgChargebackReport,
  defaultOrgSpendBudgetConfig,
  formatChargebackCsv,
  getOrgSpendBudgetConfig,
  saveOrgSpendBudgetConfig,
  startOfUtcMonth,
  usersPeriodSpendUsd,
  validateOrgSpendBudgetInput,
} from './spend-budget.service';
import { startOfUtcDay } from '../visitors/visitor-analytics.service';
import prisma from '../../../config/database';
import {
  getOrgDlpPolicy,
  saveOrgDlpPolicy,
  validateOrgDlpPolicyInput,
} from '../platform/dlp-egress';

export const orgSpendBudgetRoutes = Router();

function callerId(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError(401, 'Authentication required');
  return id;
}

const orgParamSchema = z.object({ params: z.object({ orgId: z.string().min(1) }) });

const chargebackQuerySchema = z.object({
  params: z.object({ orgId: z.string().min(1) }),
  query: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    format: z.enum(['json', 'csv']).optional(),
  }),
});

orgSpendBudgetRoutes.get('/orgs/:orgId/spend-budgets', validate(orgParamSchema), async (req, res, next) => {
  try {
    const uid = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(uid, orgId, 'billing:read');

    const now = new Date();
    const [stored, memberships] = await Promise.all([
      getOrgSpendBudgetConfig(orgId),
      prisma.membership.findMany({ where: { organizationId: orgId }, select: { userId: true } }),
    ]);
    const config = stored ?? defaultOrgSpendBudgetConfig();
    const memberIds = memberships.map((m) => m.userId);
    const to = new Date(now.getTime() + 60_000);
    const [dayMap, monthMap] = await Promise.all([
      usersPeriodSpendUsd(memberIds, startOfUtcDay(now), to, now),
      usersPeriodSpendUsd(memberIds, startOfUtcMonth(now), to, now),
    ]);

    let orgDailySpentUsd = 0;
    let orgMonthlySpentUsd = 0;
    for (const v of dayMap.values()) orgDailySpentUsd += v.usd;
    for (const v of monthMap.values()) orgMonthlySpentUsd += v.usd;

    return res.json({
      success: true,
      data: {
        organizationId: orgId,
        config,
        utilization: {
          dayStartUtc: startOfUtcDay(now).toISOString(),
          monthStartUtc: startOfUtcMonth(now).toISOString(),
          orgDailySpentUsd: Number(orgDailySpentUsd.toFixed(6)),
          orgMonthlySpentUsd: Number(orgMonthlySpentUsd.toFixed(6)),
          memberCount: memberIds.length,
        },
      },
    });
  } catch (err) {
    return next(err);
  }
});

orgSpendBudgetRoutes.put('/orgs/:orgId/spend-budgets', validate(orgParamSchema), async (req, res, next) => {
  try {
    const uid = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(uid, orgId, 'billing:update');

    const validated = validateOrgSpendBudgetInput(req.body);
    if (!validated.ok) throw new AppError(400, validated.error);

    const saved = await saveOrgSpendBudgetConfig(orgId, validated.config, uid);
    await recordAuditEvent({
      organizationId: orgId,
      action: 'billing.spend_budget.updated',
      category: 'billing',
      actor: { userId: uid, type: 'user' },
      target: { type: 'organization', id: orgId },
      detail: {
        orgDailyUsd: saved.orgDailyUsd,
        orgMonthlyUsd: saved.orgMonthlyUsd,
        defaultUserDailyUsd: saved.defaultUserDailyUsd,
        defaultUserMonthlyUsd: saved.defaultUserMonthlyUsd,
        teamCount: Object.keys(saved.teamCaps).length,
        memberOverrideCount: Object.keys(saved.memberCaps).length,
        alertThresholdsPct: saved.alertThresholdsPct,
        hasWebhook: Boolean(saved.alertWebhookUrl),
      },
      ...auditContextFromRequest(req),
    });
    logger.info(`org-spend-budget: updated budgets for org ${orgId} by ${uid}`, {
      source: 'org',
      organizationId: orgId,
      orgDailyUsd: saved.orgDailyUsd,
      orgMonthlyUsd: saved.orgMonthlyUsd,
      teamCount: Object.keys(saved.teamCaps).length,
      memberOverrideCount: Object.keys(saved.memberCaps).length,
    });

    return res.json({ success: true, data: { organizationId: orgId, config: saved } });
  } catch (err) {
    return next(err);
  }
});

orgSpendBudgetRoutes.get('/orgs/:orgId/chargeback', validate(chargebackQuerySchema), async (req, res, next) => {
  try {
    const uid = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(uid, orgId, 'billing:read');

    const q = (req.query ?? {}) as { from?: string; to?: string; format?: 'json' | 'csv' };
    const now = new Date();
    const from = q.from ? new Date(`${q.from}T00:00:00.000Z`) : startOfUtcMonth(now);
    const to = q.to ? new Date(`${q.to}T23:59:59.999Z`) : new Date(now.getTime() + 60_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw new AppError(400, 'Invalid date window: from must be <= to (YYYY-MM-DD).');
    }
    const maxSpanMs = 92 * 24 * 60 * 60 * 1000;
    if (to.getTime() - from.getTime() > maxSpanMs) {
      throw new AppError(400, 'Chargeback export window cannot exceed 92 days.');
    }

    const report = await buildOrgChargebackReport(orgId, { from, to, now });
    if (q.format === 'csv') {
      const csv = formatChargebackCsv(report);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="digby-chargeback-${from.toISOString().slice(0, 10)}-to-${to.toISOString().slice(0, 10)}.csv"`);
      return res.status(200).send(csv);
    }
    return res.json({ success: true, data: report });
  } catch (err) {
    return next(err);
  }
});

orgSpendBudgetRoutes.get('/orgs/:orgId/dlp-policy', validate(orgParamSchema), async (req, res, next) => {
  try {
    const uid = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(uid, orgId, 'org:read');
    const policy = await getOrgDlpPolicy(orgId);
    return res.json({ success: true, data: { organizationId: orgId, policy } });
  } catch (err) {
    return next(err);
  }
});

orgSpendBudgetRoutes.put('/orgs/:orgId/dlp-policy', validate(orgParamSchema), async (req, res, next) => {
  try {
    const uid = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(uid, orgId, 'org:update');

    const validated = validateOrgDlpPolicyInput(req.body);
    if (!validated.ok) throw new AppError(400, validated.error);

    const saved = await saveOrgDlpPolicy(orgId, validated.policy, uid);
    await recordAuditEvent({
      organizationId: orgId,
      action: 'org.dlp_policy.updated',
      category: 'authz',
      actor: { userId: uid, type: 'user' },
      target: { type: 'organization', id: orgId },
      detail: {
        mode: saved.mode,
        categories: saved.categories,
        customRuleCount: saved.customRules.length,
      },
      ...auditContextFromRequest(req),
    });
    logger.info(`org-dlp: updated DLP policy (${saved.mode}) for org ${orgId} by ${uid}`, {
      source: 'dlp',
      organizationId: orgId,
      mode: saved.mode,
      categories: saved.categories,
      customRuleCount: saved.customRules.length,
    });

    return res.json({ success: true, data: { organizationId: orgId, policy: saved } });
  } catch (err) {
    return next(err);
  }
});
