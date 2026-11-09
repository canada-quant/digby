/**
 * ENTERPRISE LICENCE — console half (Phase 3 licence management, todo 0c7fedb5).
 *
 * Five routes, all tenant-scoped and all funnelled through `requireOrgCapability`:
 *
 *   GET    /orgs/:orgId/licence           → licence:read    the state, seats, support
 *   POST   /orgs/:orgId/licence/preview   → licence:manage  verify WITHOUT installing
 *   PUT    /orgs/:orgId/licence           → licence:manage  install / replace
 *   DELETE /orgs/:orgId/licence           → licence:manage  return to unlicensed
 *   GET    /orgs/:orgId/licence/entitlements → licence:read  held vs known
 *
 * ── WHAT NO ROUTE EVER RETURNS ─────────────────────────────────────────────
 * The token. `GET` renders state, never the credential: an installed token is a
 * signed commercial document, and echoing it to every ADMIN who can read seats
 * would let them carry it to another instance. It is written once (PUT) and never
 * read back — `select` lists are explicit everywhere in this file for exactly
 * that reason.
 *
 * ── WHY PREVIEW EXISTS ─────────────────────────────────────────────────────
 * Installing is not trivially reversible for the operator (they may have pasted a
 * token from the wrong customer file). PREVIEW verifies and renders the terms —
 * including a tenant mismatch, which is the single most useful thing to catch
 * before a write — without touching the row.
 *
 * ── THE 404-NOT-403 POSTURE IS INHERITED, NOT RE-IMPLEMENTED ───────────────
 * Every handler calls `requireOrgCapability`, so a non-member gets 404 and cannot
 * learn whether a tenant exists. There is no bespoke tenancy code here.
 */
import { Router } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import { requireOrgCapability } from './org-access';
import { recordAuditEvent, auditContextFromRequest } from './audit-log';
import {
  LICENCE_ENTITLEMENTS,
  grantedEntitlements,
} from './licence.token';
import {
  installLicence,
  previewLicence,
  removeLicence,
  resolveLicence,
  summarise,
} from './licence.service';

export const licenceRoutes = Router();

function callerId(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError(401, 'Authentication required');
  return id;
}

const orgParamSchema = z.object({ params: z.object({ orgId: z.string().uuid() }) });

const installSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  body: z.object({
    /**
     * Bounded on purpose: a licence with 8 entitlements is ~700 chars, and 16 KiB
     * leaves room for very long notes while keeping a request from becoming a
     * blob store. Truncation is the failure mode we most want to prevent — a
     * half-stored token never verifies — so the cap is generous, not tight.
     */
    token: z.string().trim().min(16).max(16384),
  }),
});

const previewSchema = z.object({
  params: z.object({ orgId: z.string().uuid() }),
  body: z.object({
    token: z.string().trim().min(16).max(16384),
  }),
});

/**
 * GET /orgs/:orgId/licence — the tenant's licence state.
 *
 * Readable by OWNER, ADMIN and BILLING (`licence:read`). An UNLICENSED tenant
 * gets `state:'unlicensed'` and a 200, not a 404: "you have no licence" is a
 * normal, first-class answer — it is the state in which the product is complete.
 * A 404 here would make a self-hosted operator think the feature was broken.
 */
licenceRoutes.get('/orgs/:orgId/licence', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'licence:read');

    // Re-verified on EVERY read against the compiled-in anchor; the stored cache
    // columns are never the authority (see licence.service.ts).
    const state = await resolveLicence(orgId);
    res.json({ success: true, data: summarise(state) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /orgs/:orgId/licence/preview — verify a token without installing it.
 *
 * Deliberately requires `licence:manage` rather than `licence:read`: the caller
 * supplies a credential-shaped document, so the power to test one is the same
 * power to install one. A read-only role has no business probing tokens.
 */
licenceRoutes.post('/orgs/:orgId/licence/preview', validate(previewSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'licence:manage');
    const { token } = req.body as { token: string };

    const { verdict, summary, tenantMatches } = await previewLicence(orgId, token);

    // A DENIED preview is recorded — repeatedly pasting a token minted for
    // another tenant is either a confused operator or someone probing for a
    // licence that is not theirs, and both are worth a row. The token itself is
    // never in the detail (the audit sanitiser would redact it anyway; we do not
    // rely on that — a hash-free {code} is all that is recorded).
    if (!verdict.ok) {
      await recordAuditEvent({
        organizationId: orgId,
        action: 'licence.entitlement.denied',
        category: 'licence',
        actor: { userId, type: 'user' },
        target: { type: 'organization', id: orgId },
        detail: { operation: 'preview', code: verdict.code, tenantMatches },
        ...auditContextFromRequest(req),
      });
    }

    res.json({
      success: true,
      data: {
        ok: verdict.ok,
        code: verdict.code,
        tenantMatches,
        // Null only when the signature did not hold — we will not render terms
        // from a payload we could not authenticate.
        licence: summary,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /orgs/:orgId/licence — install or replace.
 *
 * OWNER-only (`licence:manage`). Refuses anything that does not fully verify —
 * a stored-but-invalid token would put the tenant in `degraded`, which REFUSES
 * configuration changes they may hold a valid contract for (see licence.service).
 */
licenceRoutes.put('/orgs/:orgId/licence', validate(installSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'licence:manage');
    const { token } = req.body as { token: string };

    const { state, previous } = await installLicence({
      organizationId: orgId,
      token,
      installedByUserId: userId,
    });

    await recordAuditEvent({
      organizationId: orgId,
      action: previous ? 'licence.replaced' : 'licence.installed',
      category: 'licence',
      actor: { userId, type: 'user' },
      target: { type: 'organization', id: orgId },
      // The commercial shape is recorded because it answers "what were we
      // licensed for on the day this went wrong" — which is unanswerable after a
      // replace overwrites the row. The TOKEN is never recorded: it is a bearer
      // document for commercial terms, and the sanitiser is a backstop, not the
      // reason.
      detail: {
        licenceId: state.payload?.id ?? null,
        previousLicenceId: previous?.id ?? null,
        seats: state.payload?.seats ?? null,
        entitlements: state.payload ? grantedEntitlements(state.payload) : [],
        supportTier: state.payload?.support.tier ?? null,
        expiresAt: state.payload?.expiresAt ?? null,
      },
      ...auditContextFromRequest(req),
    });

    res.json({ success: true, data: summarise(state) });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /orgs/:orgId/licence — uninstall, returning the tenant to the complete
 * unlicensed product.
 *
 * Allowed because a licence can be installed against the wrong tenant; without
 * this the only remedy would be a database edit.
 */
licenceRoutes.delete('/orgs/:orgId/licence', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'licence:manage');

    const { removed } = await removeLicence({ organizationId: orgId });

    // Recorded even when there was nothing to remove: "someone tried to uninstall
    // the licence at 03:00 and there was none" is a different story from silence,
    // and the ledger is the only place that distinction survives.
    await recordAuditEvent({
      organizationId: orgId,
      action: 'licence.removed',
      category: 'licence',
      actor: { userId, type: 'user' },
      target: { type: 'organization', id: orgId },
      detail: { licenceId: removed?.id ?? null, existed: removed !== null },
      ...auditContextFromRequest(req),
    });

    const state = await resolveLicence(orgId);
    res.json({ success: true, data: summarise(state) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /orgs/:orgId/licence/entitlements — what this tenant holds, against the
 * full registry this build knows.
 *
 * Exists as its own route because it is the answer an ADMIN needs when a feature
 * is refused: "which of the eight do we actually have, and which did we never
 * buy". `source` says where the answer came from, so an operator can tell
 * "unlicensed (everything is on)" from "licensed and this one is not included".
 */
licenceRoutes.get('/orgs/:orgId/licence/entitlements', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'licence:read');

    const state = await resolveLicence(orgId);
    const held = state.state === 'unlicensed' ? [...LICENCE_ENTITLEMENTS] : state.entitlements;

    res.json({
      success: true,
      data: {
        state: state.state,
        /**
         * 'unlicensed' — no licence installed, so nothing is gated and every
         *                entitlement is available (the complete-product rule).
         * 'licence'    — granted by the verified token.
         * 'grace'      — licence expired but still inside the grace window.
         */
        source:
          state.state === 'unlicensed'
            ? 'unlicensed'
            : state.degraded && state.entitlements.length > 0
              ? 'grace'
              : 'licence',
        held,
        known: LICENCE_ENTITLEMENTS,
        missing: LICENCE_ENTITLEMENTS.filter((e) => !held.includes(e)),
        degradedReason: state.degradedReason,
      },
    });
  } catch (error) {
    next(error);
  }
});