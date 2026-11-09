/**
 * PER-ORGANIZATION WHITE-LABEL BRANDING — HTTP surface (Phase 3 Enterprise,
 * todo 9a19e00a).
 *
 * Two families, split by WHO the "current org" is decided by:
 *
 *   A. /orgs/:orgId/branding/…      — the ADMIN console. The org is in the path
 *      and every handler funnels through `requireOrgCapability`, which is what
 *      makes a non-member get 404 (never 403) and therefore cannot learn whether
 *      a tenant exists. No bespoke tenancy code here.
 *
 *   B. /branding/me…                — the RUNTIME overlay read. No org in the
 *      path, because the org is derived from the CALLER's own membership. This
 *      exists for a specific reason: the frontend has no organization context at
 *      all (there is no `/orgs/` call anywhere in `frontend/`), so a route like
 *      `/branding/:orgId` would force every client surface to first learn an org
 *      id that only the server can be trusted to resolve anyway. Deriving it here
 *      is both simpler and strictly safer — there is no parameter to tamper with,
 *      so there is no cross-tenant read to defend against.
 *
 * ── WHAT THIS DELIBERATELY DOES NOT DO ─────────────────────────────────────
 * The PRE-AUTH login page does not get org branding. A logged-out visitor sends
 * no cookie, so the server cannot know which tenant they belong to; identifying
 * the org would need a per-tenant hostname or a slug in the URL, which is a
 * deployment-shape decision (DNS, cookie scope, per-tenant TLS), not a branding
 * one. Documented as gap 1 in docs/ENTERPRISE_WHITE_LABEL.md rather than faked by
 * serving one tenant's logo to everyone.
 *
 * ── THE ENTITLEMENT ───────────────────────────────────────────────────────
 * `branding.whitelabel` was REGISTERED BUT UNWIRED in licence.token.ts until this
 * file. It is now enforced on every MUTATION (create/update/activate/rollback/
 * delete) via `requireLicenceEntitlement`, whose refusal is itself audited. READS
 * stay on `branding:read` alone: an admin whose contract lapses must still be able
 * to SEE the branding they configured (and the 403 that tells them what to buy) —
 * blacking out the read path would turn a commercial problem into an
 * "our settings page is broken" support ticket. Honest gap 3 records that the
 * read path is therefore not entitlement-gated.
 */
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import prisma from '../../../config/database';
import { AuthRequest } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import { requireOrgCapability } from './org-access';
import { recordAuditEvent, auditContextFromRequest } from './audit-log';
import { requireLicenceEntitlement } from './licence.service';
import { MAX_PACK_ASSET_BYTES } from '../branding/image-sniff';
import {
  PACK_ASSET_SLOTS,
  OrgBrandingConflictError,
  OrgBrandingNotFoundError,
  OrgBrandingValidationError,
  activateRevision,
  createRevision,
  deleteRevision,
  getActiveAssetForOrg,
  getActiveBranding,
  getPreviewAsset,
  getPreviewRevision,
  listRevisions,
  prepareOrgAssets,
  rollbackToDefault,
  rollbackToRevision,
  updateDraftAssets,
  type PackAssetSlot,
} from './org-branding.service';

export const orgBrandingRoutes = Router();

const SLOT_SET = new Set<string>(PACK_ASSET_SLOTS);

/** Multer mirrors the Phase 2 pack uploader: memory storage (nothing hits disk),
 *  one file per slot, the shared 2 MiB ceiling. `.any()` because the FIELD NAME is
 *  the slot, so the client sends `logo`, `logoDark`, `favicon32`… — a fixed field
 *  list would need 11 near-identical handlers. */
const brandingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PACK_ASSET_BYTES, files: PACK_ASSET_SLOTS.length },
}).any();

function callerId(req: AuthRequest): string {
  const id = req.user?.id;
  if (!id) throw new AppError(401, 'Authentication required');
  return id;
}

const orgParamSchema = z.object({ params: z.object({ orgId: z.string().uuid() }) });

const revisionParamSchema = z.object({
  params: z.object({ orgId: z.string().uuid(), revisionId: z.string().uuid() }),
});

const revisionAssetSchema = z.object({
  params: z.object({
    orgId: z.string().uuid(),
    revisionId: z.string().uuid(),
    slot: z.string().min(1).max(40),
  }),
});

const meAssetSchema = z.object({ params: z.object({ slot: z.string().min(1).max(40) }) });

/** Map the service's typed errors onto the HTTP contract. Anything else is a
 *  genuine 500 and must not be swallowed into a 400. */
function handleBrandingError(error: any, res: any, next: any) {
  if (error instanceof OrgBrandingValidationError) {
    return res.status(400).json({
      error: error.message,
      ...(error.rejections.length ? { rejections: error.rejections } : {}),
    });
  }
  if (error instanceof OrgBrandingNotFoundError) return res.status(404).json({ error: 'Not found' });
  if (error instanceof OrgBrandingConflictError) return res.status(409).json({ error: error.message });
  // Multer throws plain Errors with a `code`; AppError does not know them, so an
  // oversized upload would otherwise surface as a 500.
  if (error?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `That file is too large — the limit is ${MAX_PACK_ASSET_BYTES / 1024} KB.` });
  }
  if (error?.code === 'LIMIT_FILE_COUNT' || error?.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Too many files for one branding revision.' });
  }
  return next(error);
}

/** Turn multer's `.any()` array into slot/bytes pairs. The FIELD NAME is the
 *  slot, so an unknown field is caught by `prepareOrgAssets` (which owns the
 *  vocabulary) rather than by a second list here. */
function uploadsFrom(req: any): Array<{ slot: string; bytes: Buffer }> {
  const files = (req.files ?? []) as Array<{ fieldname: string; buffer: Buffer }>;
  return files.map((f) => ({ slot: f.fieldname, bytes: f.buffer }));
}

/** Emit an audit row for a branding event WITHOUT ever changing the response.
 *  Same posture as licence.service.ts's `emitRefusal`, and for the same reason:
 *  `recordAuditEvent` swallows its own write failure by default, and we never
 *  pass `required`, because a ledger outage must not turn a successful activation
 *  into an error the operator cannot get past. */
async function emitBrandingEvent(input: {
  req: any;
  organizationId: string;
  userId: string;
  action: string;
  detail: Record<string, unknown>;
  severity?: 'info' | 'warn' | 'critical';
}) {
  try {
    await recordAuditEvent({
      organizationId: input.organizationId,
      action: input.action,
      category: 'branding',
      ...(input.severity ? { severity: input.severity } : {}),
      actor: { userId: input.userId, type: 'user' },
      target: { type: 'organization', id: input.organizationId },
      detail: input.detail,
      ...auditContextFromRequest(input.req),
    });
  } catch {
    // The mutation already happened (or the refusal already stands); a missing
    // ledger row is a missing record, never a changed outcome.
  }
}

/** The entitlement gate for every branding MUTATION. Presence-driven inside
 *  `requireLicenceEntitlement`: an unlicensed tenant passes untouched. */
async function requireWhiteLabelEntitlement(req: any, orgId: string, userId: string, surface: string) {
  await requireLicenceEntitlement(orgId, 'branding.whitelabel', {
    surface,
    actorUserId: userId,
    ...auditContextFromRequest(req),
  });
}

// ══ A. ADMIN CONSOLE ═══════════════════════════════════════════════════════

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding:
 *   get:
 *     summary: List the tenant's branding revisions and the active one
 *     description: >
 *       Requires branding:read (OWNER, ADMIN). Returns every revision with asset
 *       METADATA only — never bytes. `active` is null when the tenant uses the
 *       shipped Digby identity, which is the normal state.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get('/orgs/:orgId/branding', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'branding:read');

    const [revisions, active] = await Promise.all([listRevisions(orgId), getActiveBranding(orgId)]);
    return res.json({
      success: true,
      data: { revisions, activeRevisionId: active?.revisionId ?? null, slots: PACK_ASSET_SLOTS, maxAssetBytes: MAX_PACK_ASSET_BYTES },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/active:
 *   get:
 *     summary: The tenant's ACTIVE branding (manifest + asset metadata)
 *     description: Requires branding:read. `branding: null` means the tenant uses shipped Digby branding.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get('/orgs/:orgId/branding/active', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'branding:read');
    return res.json({ success: true, data: { branding: await getActiveBranding(orgId) } });
  } catch (error) {
    return next(error);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding:
 *   post:
 *     summary: Create a DRAFT branding revision (multipart)
 *     description: >
 *       Requires branding:manage AND the branding.whitelabel entitlement. Files
 *       arrive as multipart fields NAMED BY SLOT (logo, logoDark, spinner,
 *       favicon32, icon512, appleTouchIcon…). Every file is validated server-side
 *       by the SHARED Phase 2 validator: magic-byte sniffing (a lying
 *       Content-Type is ignored), SVG refused, ≤2 MiB, and per-slot dimension
 *       bounds. All-or-nothing: one bad file rejects the whole request with a
 *       per-slot reason.
 *
 *       A draft is NOT visible to the org's members — preview it, then activate.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.post(
  '/orgs/:orgId/branding',
  brandingUpload,
  validate(orgParamSchema),
  async (req, res, next) => {
    try {
      const userId = callerId(req as AuthRequest);
      const { orgId } = req.params as { orgId: string };
      await requireOrgCapability(userId, orgId, 'branding:manage');
      await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.create');

      const uploads = uploadsFrom(req);
      const prepared = prepareOrgAssets(uploads);
      if (!prepared.ok) {
        // A REFUSED upload is recorded before it is refused: a burst of rejected
        // files is either a confused admin or someone probing what the validator
        // will accept. The event names the slots and the reasons, never the bytes.
        await emitBrandingEvent({
          req,
          organizationId: orgId,
          userId,
          action: 'branding.upload.rejected',
          detail: { operation: 'create', rejections: prepared.rejections },
        });
        throw new OrgBrandingValidationError('Some files could not be accepted.', prepared.rejections);
      }

      let manifest: unknown;
      if (typeof (req.body as any)?.manifest === 'string') {
        try {
          manifest = JSON.parse((req.body as any).manifest);
        } catch {
          throw new OrgBrandingValidationError('The branding settings were not valid JSON.');
        }
      }

      const revision = await createRevision({
        organizationId: orgId,
        manifest,
        assets: prepared.assets,
        note: typeof (req.body as any)?.note === 'string' ? (req.body as any).note : null,
        createdById: userId,
      });

      await emitBrandingEvent({
        req,
        organizationId: orgId,
        userId,
        action: 'branding.revision.created',
        detail: {
          revisionId: revision.id,
          slots: revision.assets.map((a) => a.slot),
          // The sha256 is what lets an incident review identify the exact bytes.
          sha256: revision.assets.map((a) => ({ slot: a.slot, sha256: a.sha256 })),
        },
      });

      return res.status(201).json({ success: true, data: { revision } });
    } catch (error) {
      return handleBrandingError(error, res, next);
    }
  },
);

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}:
 *   patch:
 *     summary: Add or replace assets on a DRAFT revision (multipart)
 *     description: >
 *       Requires branding:manage AND the entitlement. Refused for an ACTIVE
 *       revision — its bytes are what visitors are being served, so rewriting them
 *       in place would make the ETag on a cached response a lie. Create a new
 *       revision instead.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.patch(
  '/orgs/:orgId/branding/:revisionId',
  brandingUpload,
  validate(revisionParamSchema),
  async (req, res, next) => {
    try {
      const userId = callerId(req as AuthRequest);
      const { orgId, revisionId } = req.params as { orgId: string; revisionId: string };
      await requireOrgCapability(userId, orgId, 'branding:manage');
      await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.update');

      const uploads = uploadsFrom(req);
      const prepared = prepareOrgAssets(uploads);
      if (!prepared.ok) {
        await emitBrandingEvent({
          req,
          organizationId: orgId,
          userId,
          action: 'branding.upload.rejected',
          detail: { operation: 'update', revisionId, rejections: prepared.rejections },
        });
        throw new OrgBrandingValidationError('Some files could not be accepted.', prepared.rejections);
      }

      let manifest: unknown;
      if (typeof (req.body as any)?.manifest === 'string') {
        try {
          manifest = JSON.parse((req.body as any).manifest);
        } catch {
          throw new OrgBrandingValidationError('The branding settings were not valid JSON.');
        }
      }

      const revision = await updateDraftAssets({
        organizationId: orgId,
        revisionId,
        assets: prepared.assets,
        manifest,
        note: typeof (req.body as any)?.note === 'string' ? (req.body as any).note : undefined,
      });

      await emitBrandingEvent({
        req,
        organizationId: orgId,
        userId,
        action: 'branding.assets.updated',
        detail: {
          revisionId,
          slots: prepared.assets.map((a) => a.slot),
          sha256: prepared.assets.map((a) => ({ slot: a.slot, sha256: a.sha256 })),
        },
      });

      return res.json({ success: true, data: { revision } });
    } catch (error) {
      return handleBrandingError(error, res, next);
    }
  },
);

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}/preview:
 *   get:
 *     summary: Preview a revision WITHOUT activating it
 *     description: >
 *       Requires branding:read. This is a pure READ — there is no status write on
 *       this path at all, so previewing a hundred times leaves the org's live
 *       branding byte-for-byte unchanged. Asset bytes come from the sibling
 *       `/asset/:slot` route, which is also a read.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get('/orgs/:orgId/branding/:revisionId/preview', validate(revisionParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId, revisionId } = req.params as { orgId: string; revisionId: string };
    await requireOrgCapability(userId, orgId, 'branding:read');
    const revision = await getPreviewRevision(orgId, revisionId);
    return res.json({ success: true, data: { revision, isActive: revision.status === 'active' } });
  } catch (error) {
    return handleBrandingError(error, res, next);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}/asset/{slot}:
 *   get:
 *     summary: One asset's bytes for PREVIEW (authenticated)
 *     description: >
 *       Requires branding:read on THIS org. Unlike the instance pack's public asset
 *       route, a draft's bytes are never anonymous: a preview of an unannounced
 *       rebrand must not be fetchable by an outsider who guessed a uuid.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get(
  '/orgs/:orgId/branding/:revisionId/asset/:slot',
  validate(revisionAssetSchema),
  async (req, res, next) => {
    try {
      const userId = callerId(req as AuthRequest);
      const { orgId, revisionId, slot } = req.params as { orgId: string; revisionId: string; slot: string };
      await requireOrgCapability(userId, orgId, 'branding:read');
      if (!SLOT_SET.has(slot)) return res.status(404).json({ error: 'Not found' });
      const asset = await getPreviewAsset(orgId, revisionId, slot as PackAssetSlot);
      if (!asset) return res.status(404).json({ error: 'Not found' });
      res.set({
        'Content-Type': asset.mimeType,
        'Content-Length': String(asset.data.length),
        // A draft MAY be replaced, so this is NOT immutable — a short private cache
        // keeps the preview snappy without pinning stale bytes into a browser.
        'Cache-Control': 'private, max-age=30, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        ETag: `"${asset.sha256}"`,
      });
      return res.end(asset.data);
    } catch (error) {
      return handleBrandingError(error, res, next);
    }
  },
);

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}/activate:
 *   post:
 *     summary: Make a revision the tenant's LIVE branding
 *     description: >
 *       Requires branding:manage AND the entitlement. The previous active revision
 *       is ARCHIVED with its bytes untouched — that is what makes a later rollback
 *       byte-identical. Emits `branding.activated` at CRITICAL severity.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.post('/orgs/:orgId/branding/:revisionId/activate', validate(revisionParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId, revisionId } = req.params as { orgId: string; revisionId: string };
    await requireOrgCapability(userId, orgId, 'branding:manage');
    await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.activate');

    const previous = await getActiveBranding(orgId);
    const revision = await activateRevision({ organizationId: orgId, revisionId });

    await emitBrandingEvent({
      req,
      organizationId: orgId,
      userId,
      action: 'branding.activated',
      detail: {
        revisionId,
        previousRevisionId: previous?.revisionId ?? null,
        companyName: revision.manifest.name,
        sha256: revision.assets.map((a) => ({ slot: a.slot, sha256: a.sha256 })),
      },
    });

    return res.json({ success: true, data: { revision } });
  } catch (error) {
    return handleBrandingError(error, res, next);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/rollback:
 *   post:
 *     summary: Stop white-labelling — return this tenant to shipped Digby branding
 *     description: >
 *       Requires branding:manage AND the entitlement. Archives whatever is active
 *       and leaves NO active revision, so the org falls back to the shared core's
 *       identity. One UPDATE, so a half-applied rollback is impossible.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.post('/orgs/:orgId/branding/rollback', validate(orgParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId } = req.params as { orgId: string };
    await requireOrgCapability(userId, orgId, 'branding:manage');
    await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.rollback');

    const previous = await getActiveBranding(orgId);
    const result = await rollbackToDefault(orgId);

    await emitBrandingEvent({
      req,
      organizationId: orgId,
      userId,
      action: 'branding.rolled_back',
      detail: { to: 'default', previousRevisionId: previous?.revisionId ?? null, rolledBack: result.rolledBack },
    });

    return res.json({ success: true, data: result });
  } catch (error) {
    return handleBrandingError(error, res, next);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}/rollback:
 *   post:
 *     summary: Restore a PREVIOUS revision as the tenant's live branding
 *     description: >
 *       Requires branding:manage AND the entitlement. Because a revision's asset
 *       bytes are immutable once written, the restored branding has the SAME
 *       sha256 values it had when it was last live — a byte-identical rollback,
 *       not a re-upload that might differ.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.post('/orgs/:orgId/branding/:revisionId/rollback', validate(revisionParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId, revisionId } = req.params as { orgId: string; revisionId: string };
    await requireOrgCapability(userId, orgId, 'branding:manage');
    await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.rollback');

    const previous = await getActiveBranding(orgId);
    const revision = await rollbackToRevision({ organizationId: orgId, revisionId });

    await emitBrandingEvent({
      req,
      organizationId: orgId,
      userId,
      action: 'branding.rolled_back',
      detail: {
        to: 'revision',
        revisionId,
        previousRevisionId: previous?.revisionId ?? null,
        sha256: revision.assets.map((a) => ({ slot: a.slot, sha256: a.sha256 })),
      },
    });

    return res.json({ success: true, data: { revision } });
  } catch (error) {
    return handleBrandingError(error, res, next);
  }
});

/**
 * @swagger
 * /api/crossmodel/orgs/{orgId}/branding/{revisionId}:
 *   delete:
 *     summary: Delete a draft or archived revision
 *     description: >
 *       Requires branding:manage AND the entitlement. The ACTIVE revision cannot be
 *       deleted — roll back first, so delete can never be the accident that leaves
 *       a tenant mid-session with no logo.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.delete('/orgs/:orgId/branding/:revisionId', validate(revisionParamSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { orgId, revisionId } = req.params as { orgId: string; revisionId: string };
    await requireOrgCapability(userId, orgId, 'branding:manage');
    await requireWhiteLabelEntitlement(req, orgId, userId, 'branding.delete');

    const result = await deleteRevision({ organizationId: orgId, revisionId });
    await emitBrandingEvent({
      req,
      organizationId: orgId,
      userId,
      action: 'branding.revision.deleted',
      detail: { revisionId },
    });
    return res.json({ success: true, data: result });
  } catch (error) {
    return handleBrandingError(error, res, next);
  }
});

// ══ B. RUNTIME OVERLAY READ ════════════════════════════════════════════════

/**
 * Resolve the org whose branding this caller should SEE.
 *
 * Derived from the caller's own memberships — never from a request parameter.
 * `isDefault: true` first, then the oldest membership, which is the same ordering
 * `/orgs` uses for the tenant switcher, so the overlay and the switcher can never
 * disagree about which workspace the user is "in". Returns null when the caller
 * has no membership at all (a guest token), in which case the caller keeps the
 * shipped identity.
 */
async function resolveCallerOrg(userId: string): Promise<string | null> {
  const membership = await prisma.membership.findFirst({
    where: { userId },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    select: { organizationId: true },
  });
  return membership?.organizationId ?? null;
}

/**
 * @swagger
 * /api/crossmodel/branding/me:
 *   get:
 *     summary: The ACTIVE branding for the CALLER's organization (runtime overlay)
 *     description: >
 *       The org is resolved from the caller's own membership, so there is no org
 *       parameter to tamper with and no cross-tenant read to prevent. Returns
 *       `{ branding: null }` when the caller's org has no active revision — the
 *       normal state, in which the client keeps the shipped Digby identity.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get('/branding/me', async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const orgId = await resolveCallerOrg(userId);
    if (!orgId) {
      res.set('Cache-Control', 'private, max-age=60');
      return res.json({ success: true, data: { branding: null } });
    }
    const branding = await getActiveBranding(orgId);
    // Private and short: a rollback must become visible immediately, and this is
    // per-person (their org), so it must never land in a shared cache.
    res.set('Cache-Control', 'private, max-age=60, must-revalidate');
    return res.json({ success: true, data: { branding } });
  } catch (error) {
    return next(error);
  }
});

/**
 * @swagger
 * /api/crossmodel/branding/me/asset/{slot}:
 *   get:
 *     summary: One asset's bytes of the caller's org ACTIVE branding
 *     description: >
 *       Two predicates, both load-bearing: the revision must be `active` (a draft's
 *       bytes are never served here) AND it must belong to the caller's own org.
 *       Immutable cache, because an active revision's bytes are never rewritten.
 *     tags: [crossmodel]
 *     security:
 *       - bearerAuth: []
 *       - cookieAuth: []
 */
orgBrandingRoutes.get('/branding/me/asset/:slot', validate(meAssetSchema), async (req, res, next) => {
  try {
    const userId = callerId(req as AuthRequest);
    const { slot } = req.params as { slot: string };
    if (!SLOT_SET.has(slot)) return res.status(404).json({ error: 'Not found' });

    const orgId = await resolveCallerOrg(userId);
    if (!orgId) return res.status(404).json({ error: 'Not found' });

    const asset = await getActiveAssetForOrg(orgId, slot as PackAssetSlot);
    if (!asset) return res.status(404).json({ error: 'Not found' });

    res.set({
      'Content-Type': asset.mimeType,
      'Content-Length': String(asset.data.length),
      // immutable: an ACTIVE revision's bytes are never rewritten (see the service
      // header), so the URL can be cached for a year — but `private`, because the
      // response is a tenant's branded asset, not a public one.
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      ETag: `"${asset.sha256}"`,
    });
    return res.end(asset.data);
  } catch (error) {
    return next(error);
  }
});