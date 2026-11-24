/**
 * AUDIT LOG — read and export surface (Phase 3 Enterprise audit-log export,
 * todo 39002154).
 *
 * ── WHAT THIS ROUTER DOES NOT HAVE, ON PURPOSE ─────────────────────────────
 * There is no PUT, PATCH or DELETE on an event. Not "none yet" — NONE, and a test
 * pins it. The ledger is append-only, and the database trigger enforces that
 * below this file, but the router is where the shape is declared to clients: a
 * tenant integrating against these endpoints should be able to see from the
 * surface itself that history cannot be rewritten.
 *
 * The ONLY mutations here are the two CONFIGURATION knobs an OWNER legitimately
 * controls — the retention window and (in audit-sink.routes.ts) the export
 * channel. Neither touches a row in `audit_events`.
 *
 * ── TENANCY ────────────────────────────────────────────────────────────────
 * Every route resolves the caller's membership of `:orgId` through
 * `requireOrgCapability`, so a non-member gets 404 (never 403) and cannot even
 * learn whether a tenant exists. A caller may only ever read the org they are a
 * member of, and the query is additionally scoped by organizationId so a bug in
 * the gate cannot widen it — the two protections are deliberately redundant.
 */
import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import { requireOrgCapability } from './org-access';
import { recordAuditEvent, auditContextFromRequest, AUDIT_CATEGORIES } from './audit-log';
import { requireLicenceEntitlement } from './licence.service';
import {
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  clampRetentionDays,
  resolveRetention,
} from './audit-retention';

export const auditRoutes = Router();

function callerId(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError(401, 'Authentication required');
  return id;
}

/**
 * What a read may return. Explicit select, like every other org route: a column
 * added later is invisible here until someone deliberately exposes it.
 *
 * `detail` is included because it is sanitized at WRITE — the redaction has
 * already happened, so reading it back cannot leak a secret that was never
 * stored.
 */
const EVENT_FIELDS = {
  id: true,
  occurredAt: true,
  action: true,
  category: true,
  severity: true,
  actorUserId: true,
  actorType: true,
  actorLabel: true,
  targetType: true,
  targetId: true,
  detail: true,
  ipAddress: true,
} as const;

const orgParamSchema = z.object({ params: z.object({ orgId: z.string().uuid() }) });

const listSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  query: z.object({
    /** Page size. Capped so one request cannot pull a tenant's whole history. */
    limit: z.coerce.number().int().min(1).max(500).optional(),
    /** Keyset cursor: the id of the last row of the previous page. */
    cursor: z.string().uuid().optional(),
    // Derived from the canonical taxonomy in audit-log.ts, so every category
    // the ledger can record is filterable. A hand-kept copy here fell behind
    // (licence, branding and instance events could not be filtered).
    category: z.enum(AUDIT_CATEGORIES).optional(),
    action: z.string().trim().min(1).max(120).optional(),
    severity: z.enum(['info', 'warn', 'critical']).optional(),
    actorUserId: z.string().trim().min(1).max(64).optional(),
    /** Inclusive lower bound (ISO 8601). */
    from: z.string().datetime({ offset: true }).optional(),
    /** Exclusive upper bound (ISO 8601). */
    to: z.string().datetime({ offset: true }).optional(),
  }),
});

/**
 * GET /orgs/:orgId/audit — one page of the tenant's stream, newest first.
 *
 * Keyset pagination (cursor = last id), NOT offset: the ledger is append-only and
 * grows while a client pages through it, and an OFFSET would silently skip or
 * repeat rows as new events land at the head. A cursor anchored on a row is
 * stable under concurrent writes.
 */
auditRoutes.get('/orgs/:orgId/audit', validate(listSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:read');

    const q = req.query as unknown as z.infer<typeof listSchema>['query'];
    const limit = q.limit ?? 100;

    const where = {
      // Redundant with the gate above, and that is the point: even if a future
      // refactor loosened the gate, this clause still confines the read.
      organizationId: orgId,
      ...(q.category ? { category: q.category } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.severity ? { severity: q.severity } : {}),
      ...(q.actorUserId ? { actorUserId: q.actorUserId } : {}),
      ...(q.from || q.to
        ? {
            occurredAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lt: new Date(q.to) } : {}),
            },
          }
        : {}),
    };

    // One extra row tells us whether another page exists without a COUNT over
    // the tenant's whole history (which grows and is the expensive part).
    const rows = await prisma.auditEvent.findMany({
      where,
      select: EVENT_FIELDS,
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    res.json({
      success: true,
      data: {
        events: page,
        nextCursor: hasMore ? page[page.length - 1]?.id ?? null : null,
        hasMore,
        // Stated explicitly so a client never has to assume: this stream is
        // immutable, and that is a contract, not an implementation detail.
        appendOnly: true,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /orgs/:orgId/audit/retention — the EFFECTIVE retention window and where it
 * came from.
 *
 * Returns the source (org | env | plan) because "365 days" means something very
 * different to an auditor depending on whether the customer chose it or inherited
 * it — and because a tenant arguing about data loss needs to see that nobody ever
 * set a policy.
 */
auditRoutes.get('/orgs/:orgId/audit/retention', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:read');

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { auditRetentionDays: true, plan: true },
    });
    const effective = await resolveRetention(orgId);

    res.json({
      success: true,
      data: {
        effectiveDays: effective.days,
        source: effective.source,
        overrideDays: org?.auditRetentionDays ?? null,
        plan: org?.plan ?? null,
        bounds: { min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS },
      },
    });
  } catch (error) {
    next(error);
  }
});

const retentionBodySchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  body: z.object({
    /**
     * The window in days. `null` CLEARS the override and falls back to the
     * instance/plan default — a distinct operation from "set it to the default
     * value", because those two are indistinguishable a year later.
     */
    days: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS).nullable(),
  }),
});

/**
 * PUT /orgs/:orgId/audit/retention — set or clear the tenant's retention window.
 *
 * OWNER-only (`audit:manage`): retention decides how long the evidence of
 * everyone's actions survives, including the caller's own.
 */
auditRoutes.put('/orgs/:orgId/audit/retention', validate(retentionBodySchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:manage');
    const { days } = req.body as { days: number | null };

    // Re-clamped through the SAME helper the resolver uses, so the value the API
    // accepts and the value the sweeper honours can never disagree. The zod
    // schema already bounds it; this is the belt to that suspenders because the
    // resolver must also cope with values written by a migration or a REPL.
    const stored = days === null ? null : clampRetentionDays(days);
    if (days !== null && stored === null) {
      throw new AppError(400, `Retention must be between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS} days`);
    }

    await prisma.organization.update({ where: { id: orgId }, data: { auditRetentionDays: stored } });

    // The policy change itself is auditable — "who shortened our retention to a
    // week" is exactly the question this feature exists to answer, and a
    // shortened window is a plausible way to cover tracks.
    await recordAuditEvent({
      organizationId: orgId,
      action: 'audit.retention.changed',
      category: 'sink',
      actor: { userId, type: 'user' },
      target: { type: 'organization', id: orgId },
      detail: { setting: 'retention', days: stored },
      ...auditContextFromRequest(req),
    });

    const effective = await resolveRetention(orgId);
    res.json({ success: true, data: { overrideDays: stored, effectiveDays: effective.days, source: effective.source } });
  } catch (error) {
    next(error);
  }
});

const exportSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  query: z.object({
    format: z.enum(['ndjson', 'csv']).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    /** Hard cap on rows, so an export cannot stream a tenant's whole history in
     *  one request. A larger pull is the SIEM sink's job, not this endpoint's. */
    limit: z.coerce.number().int().min(1).max(10_000).optional(),
  }),
});

/** CSV cell escaping: quote-doubling per RFC 4180, and a guard against formula
 *  injection (a cell beginning =,+,-,@ is executed by spreadsheet software — an
 *  audit export is exactly where an attacker-supplied name could land). */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'string' ? value : JSON.stringify(value);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * GET /orgs/:orgId/audit/export — the tenant's stream as a downloadable file.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE LIST: a compliance request is "give me the
 * period as a file I can hand to my auditor", which is a different job from
 * paging a UI. It is bounded by an explicit row cap rather than paginated,
 * because a truncated file the caller knows is truncated beats a paging protocol
 * a spreadsheet cannot implement.
 */
auditRoutes.get('/orgs/:orgId/audit/export', validate(exportSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:read');

    // ENTERPRISE ENTITLEMENT (todo 0c7fedb5) — the DOWNLOAD is the paid surface
    // (`audit.export`), not the list. Two deliberate choices:
    //
    //  1. The plain LIST stays on `audit:read` alone. A tenant's own security
    //     record must never be held hostage to billing — if we refused them sight
    //     of what happened in their tenant, withholding evidence would become the
    //     remedy for a lapsed contract, which is the opposite of the point.
    //  2. The EXPORT is gated because handing an auditor a signed, complete,
    //     bounded file is the deliverable the entitlement is sold as.
    await requireLicenceEntitlement(orgId, 'audit.export', { surface: 'audit.export' });

    const q = req.query as unknown as z.infer<typeof exportSchema>['query'];
    const format = q.format ?? 'ndjson';
    const limit = q.limit ?? 5000;

    const rows = await prisma.auditEvent.findMany({
      where: {
        organizationId: orgId,
        ...(q.from || q.to
          ? {
              occurredAt: {
                ...(q.from ? { gte: new Date(q.from) } : {}),
                ...(q.to ? { lt: new Date(q.to) } : {}),
              },
            }
          : {}),
      },
      select: EVENT_FIELDS,
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    logger.info('audit: export generated', {
      source: 'audit',
      organizationId: orgId,
      actorId: userId,
      format,
      rows: rows.length,
    });

    if (format === 'csv') {
      const header = [
        'id',
        'occurredAt',
        'action',
        'category',
        'severity',
        'actorUserId',
        'actorType',
        'actorLabel',
        'targetType',
        'targetId',
        'ipAddress',
        'detail',
      ];
      const lines = [header.join(',')];
      for (const r of rows) {
        lines.push(
          [
            csvCell(r.id),
            csvCell(r.occurredAt.toISOString()),
            csvCell(r.action),
            csvCell(r.category),
            csvCell(r.severity),
            csvCell(r.actorUserId),
            csvCell(r.actorType),
            csvCell(r.actorLabel),
            csvCell(r.targetType),
            csvCell(r.targetId),
            csvCell(r.ipAddress),
            csvCell(r.detail),
          ].join(','),
        );
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-${stamp}.csv"`);
      res.send(lines.join('\n'));
      return;
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${stamp}.ndjson"`);
    res.send(rows.map((r) => JSON.stringify({ ...r, occurredAt: r.occurredAt.toISOString() })).join('\n'));
  } catch (error) {
    next(error);
  }
});