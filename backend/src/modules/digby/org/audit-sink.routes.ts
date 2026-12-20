/**
 * AUDIT SIEM SINK — console half (Phase 3 Enterprise audit-log export,
 * todo 39002154).
 *
 * One sink per tenant: an OWNER configures where security events are POSTed,
 * rotates the signing secret, and can disable or remove the channel.
 *
 * ── THE SECRET IS SHOWN ONCE ────────────────────────────────────────────────
 * Same posture as a SCIM token: the raw HMAC secret appears in the
 * create/rotate RESPONSE and never again. Only a sealed ciphertext (AES-256-GCM)
 * and a non-secret 8-char hint are stored, so a database read cannot forge a
 * signature the customer's receiver would accept, and no read route returns it.
 *
 * ── OWNER-ONLY (`audit:manage`) ─────────────────────────────────────────────
 * The sink decides where a tenant's security evidence is DELIVERED. An ADMIN who
 * could repoint it would receive every event of that tenant; that is an ownership
 * act, and it is why the capability is distinct from `audit:read`.
 *
 * ── ENV SINKS ARE READ-ONLY HERE ────────────────────────────────────────────
 * A sink materialized from AUDIT_SINK_URL/AUDIT_SINK_SECRET has `source='env'`.
 * Editing or deleting it through this API would desync what an operator actually
 * deployed from what the console claims, so those operations are refused with an
 * explanation naming the env vars. Disabling IS allowed (an operator wants a
 * kill switch that does not require a redeploy), because `enabled` is runtime
 * state rather than configuration of record.
 */
import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import { requireOrgCapability } from './org-access';
import { recordAuditEvent, auditContextFromRequest } from './audit-log';
import { requireLicenceEntitlement } from './licence.service';
import {
  AUDIT_SINK_SECRET_ENV,
  AUDIT_SINK_URL_ENV,
  assertSinkUrlAllowed,
  generateSinkSecret,
  sealSinkSecret,
  sinkSecretHint,
} from './audit-sink.service';

export const auditSinkRoutes = Router();

function callerId(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError(401, 'Authentication required');
  return id;
}

/** What a read may return. NEVER secretCiphertext — it decrypts to a credential. */
const SINK_READ_FIELDS = {
  id: true,
  url: true,
  secretHint: true,
  source: true,
  enabled: true,
  consecutiveFailures: true,
  disabledUntil: true,
  lastSuccessAt: true,
  lastFailureAt: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

const orgParamSchema = z.object({ params: z.object({ orgId: z.string().uuid() }) });

const createSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  body: z.object({
    url: z.string().url().max(2048),
  }),
});

const patchSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  body: z.object({
    url: z.string().url().max(2048).optional(),
    enabled: z.boolean().optional(),
  }),
});

/**
 * GET /orgs/:orgId/audit/sink — the configured channel, or null.
 *
 * Readable by `audit:read` (an ADMIN on call needs to know whether the tenant's
 * events are being exported and whether delivery is currently failing) but
 * mutable only by `audit:manage`.
 */
auditSinkRoutes.get('/orgs/:orgId/audit/sink', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:read');

    const sink = await prisma.auditSink.findUnique({ where: { organizationId: orgId }, select: SINK_READ_FIELDS });
    res.json({ success: true, data: { sink: sink ?? null } });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /orgs/:orgId/audit/sink — configure the channel. Returns the secret ONCE.
 */
auditSinkRoutes.post('/orgs/:orgId/audit/sink', validate(createSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:manage');
    // ENTERPRISE ENTITLEMENT (todo 0c7fedb5) — the SIEM export channel is a paid
    // surface; configuring it requires `audit.siem`. An ALREADY-configured sink
    // keeps delivering (the tenant's security evidence must not stop flowing
    // because a contract lapsed — losing evidence is the harm, not the remedy);
    // only (re)configuration is gated.
    await requireLicenceEntitlement(orgId, 'audit.siem');
    const { url } = req.body as { url: string };

    // Refused HERE with a message a human can act on, rather than letting the
    // dispatcher discover it later — the SSRF check is the same function the
    // sender re-runs at delivery time.
    try {
      await assertSinkUrlAllowed(url);
    } catch (err) {
      throw new AppError(400, err instanceof Error ? err.message : 'Sink URL is not allowed');
    }

    const existing = await prisma.auditSink.findUnique({ where: { organizationId: orgId }, select: { id: true } });
    if (existing) throw new AppError(409, 'This workspace already has an audit sink — update or delete it instead');

    const secret = generateSinkSecret();
    const sink = await prisma.auditSink.create({
      data: {
        organizationId: orgId,
        url,
        secretCiphertext: sealSinkSecret(secret),
        secretHint: sinkSecretHint(secret),
        source: 'org',
        createdByUserId: userId,
      },
      select: SINK_READ_FIELDS,
    });

    logger.info('audit: sink configured', { source: 'audit', organizationId: orgId, sinkId: sink.id, actorId: userId });
    await recordAuditEvent({
      organizationId: orgId,
      action: 'sink.configured',
      category: 'sink',
      actor: { userId, type: 'user' },
      target: { type: 'audit_sink', id: sink.id },
      // The URL is recorded because "where did our security events go" is the
      // first question after an incident. The SECRET never is.
      detail: { url, source: 'org' },
      ...auditContextFromRequest(req),
    });

    // `secret` is in THIS response only. No read route can reproduce it.
    res.status(201).json({ success: true, data: { sink, secret } });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /orgs/:orgId/audit/sink — change the URL, or enable/disable.
 *
 * The URL may be changed for an `env` sink? No — refused. `enabled` is allowed
 * for both, because it is a runtime kill switch rather than configuration of
 * record.
 */
auditSinkRoutes.patch('/orgs/:orgId/audit/sink', validate(patchSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:manage');
    const body = req.body as { url?: string; enabled?: boolean };

    const existing = await prisma.auditSink.findUnique({
      where: { organizationId: orgId },
      select: { id: true, source: true, url: true, enabled: true },
    });
    if (!existing) throw new AppError(404, 'No audit sink is configured for this workspace');

    if (body.url !== undefined && existing.source === 'env') {
      throw new AppError(
        409,
        `This sink is configured by the deployment (${AUDIT_SINK_URL_ENV}) and cannot be edited here — change the env and restart`,
      );
    }
    if (body.url !== undefined) {
      try {
        await assertSinkUrlAllowed(body.url);
      } catch (err) {
        throw new AppError(400, err instanceof Error ? err.message : 'Sink URL is not allowed');
      }
    }

    const sink = await prisma.auditSink.update({
      where: { organizationId: orgId },
      data: {
        ...(body.url !== undefined ? { url: body.url } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      },
      select: SINK_READ_FIELDS,
    });

    await recordAuditEvent({
      organizationId: orgId,
      action: 'sink.configured',
      category: 'sink',
      actor: { userId, type: 'user' },
      target: { type: 'audit_sink', id: sink.id },
      // from→to for the URL, and the enabled flag explicitly: "who turned off
      // our audit export, and when" is a question this feature must answer.
      detail: {
        setting: body.url !== undefined ? 'url' : 'enabled',
        ...(body.url !== undefined ? { url: body.url } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      },
      ...auditContextFromRequest(req),
    });

    res.json({ success: true, data: { sink } });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /orgs/:orgId/audit/sink/rotate — issue a new signing secret.
 *
 * Rewrites the sealed ciphertext IN PLACE on the same row (one write, no window
 * where two secrets sign). Pending deliveries are re-signed with the new secret at
 * send time, so a rotate does not strand the backlog — but a receiver that has
 * not yet been updated will reject in-flight events, which is exactly what an
 * operator rotating a possibly-leaked secret expects.
 */
auditSinkRoutes.post('/orgs/:orgId/audit/sink/rotate', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:manage');

    const existing = await prisma.auditSink.findUnique({
      where: { organizationId: orgId },
      select: { id: true, source: true },
    });
    if (!existing) throw new AppError(404, 'No audit sink is configured for this workspace');
    if (existing.source === 'env') {
      throw new AppError(
        409,
        `This sink is configured by the deployment (${AUDIT_SINK_SECRET_ENV}) and cannot be rotated here — change the env and restart`,
      );
    }

    const secret = generateSinkSecret();
    const sink = await prisma.auditSink.update({
      where: { organizationId: orgId },
      data: { secretCiphertext: sealSinkSecret(secret), secretHint: sinkSecretHint(secret) },
      select: SINK_READ_FIELDS,
    });

    await recordAuditEvent({
      organizationId: orgId,
      action: 'sink.configured',
      category: 'sink',
      actor: { userId, type: 'user' },
      target: { type: 'audit_sink', id: sink.id },
      detail: { setting: 'secret', rotated: true },
      ...auditContextFromRequest(req),
    });

    res.json({ success: true, data: { sink, secret } });
  } catch (error) {
    next(error);
  }
});

/** DELETE /orgs/:orgId/audit/sink — remove the channel (and its queued backlog). */
auditSinkRoutes.delete('/orgs/:orgId/audit/sink', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'audit:manage');

    const existing = await prisma.auditSink.findUnique({
      where: { organizationId: orgId },
      select: { id: true, source: true },
    });
    if (!existing) throw new AppError(404, 'No audit sink is configured for this workspace');
    if (existing.source === 'env') {
      throw new AppError(
        409,
        `This sink is configured by the deployment (${AUDIT_SINK_URL_ENV}) and cannot be deleted here — unset the env and restart`,
      );
    }

    // Cascades to its queued deliveries (FK ON DELETE CASCADE). The EVENTS are
    // untouched — removing the export channel must never remove the ledger.
    await prisma.auditSink.delete({ where: { organizationId: orgId } });

    await recordAuditEvent({
      organizationId: orgId,
      action: 'sink.removed',
      category: 'sink',
      actor: { userId, type: 'user' },
      target: { type: 'audit_sink', id: existing.id },
      ...auditContextFromRequest(req),
    });

    res.json({ success: true, data: { removed: true } });
  } catch (error) {
    next(error);
  }
});