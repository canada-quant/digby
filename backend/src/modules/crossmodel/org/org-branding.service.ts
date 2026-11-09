/**
 * PER-ORGANIZATION WHITE-LABEL BRANDING — the tenant layer (Phase 3 Enterprise,
 * todo 9a19e00a).
 *
 * ── TWO BRANDING LAYERS, AND WHY THEY ARE SEPARATE FILES ───────────────────
 * `branding/` (Phase 2, todo 61dc8aaf) is the INSTANCE skin: one operator,
 * one self-hosted install, exactly one active `BrandingPack` globally. This file
 * is the TENANT skin: many organizations on one instance, each with at most one
 * active revision OF ITS OWN. The vocabulary is shared on purpose — the same 11
 * asset slots, the same `PackManifest` text shape — so the frontend overlay is a
 * straight merge rather than a second naming scheme. The AUTHORITY is not shared:
 * every query here carries an `organizationId` predicate.
 *
 * What that means concretely, and it is the security property of this whole
 * feature: `findFirst({ where: { status: 'active' } })` — the query the instance
 * layer uses — would return ANOTHER TENANT'S branding. It appears nowhere in
 * this file. Every read that could touch bytes takes an orgId and filters on it
 * (`getActiveAssetForOrg`, `getActiveBranding`), and the admin-only preview read
 * (`getPreviewAsset`) additionally requires the revision to belong to the org
 * the caller was authorized for. A cross-tenant asset read is a 404, never a 403,
 * for the same existence-oracle reason org-access.ts documents at length.
 *
 * ── REVISIONS, NOT A MUTATED ROW ───────────────────────────────────────────
 * Replacing a logo creates a NEW revision and ARCHIVES the old one with its
 * bytes untouched. That is what makes `rollback` exact: it flips status back to
 * the revision that was previously live, and the bytes were never rewritten, so
 * the restored logo is byte-identical (same sha256) rather than a re-upload that
 * might differ. It also makes the sha256 in an ETag a truthful statement about
 * what was validated, which is what a deploy probe needs.
 *
 * ── PRESENCE-DRIVEN, LIKE THE LICENCE ──────────────────────────────────────
 * No active revision for an org ⇒ this module returns null and the frontend
 * keeps the shipped Digby identity (with any active instance pack layered under
 * it). Shipping this feature therefore cannot change any existing tenant's
 * appearance, and an org that never enables white-label is indistinguishable
 * from one on an older release. Same reasoning as licence.service.ts, and the
 * same reason it is safe to deploy.
 */
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import {
  DEFAULT_PACK_MANIFEST,
  PACK_ASSET_SLOTS,
  PACK_LIMITS,
  cleanPackText,
  missingForActivation,
  normalizeManifest,
  prepareAsset,
  type AssetRejection,
  type PackAssetSlot,
  type PackManifest,
  type PreparedAsset,
} from '../branding/pack-validation';

/** Re-exported so the route layer has ONE import for the shared vocabulary. */
export { PACK_ASSET_SLOTS, missingForActivation, normalizeManifest, prepareAsset };
export type { PackAssetSlot, PackManifest, PreparedAsset, AssetRejection };

/** Metadata projection — every read that is not serving bytes uses this. The
 *  `data` column is NEVER selected here, so a list endpoint cannot accidentally
 *  stream megabytes of PNG into JSON. */
const ASSET_PROJECTION = {
  id: true,
  slot: true,
  mimeType: true,
  sizeBytes: true,
  width: true,
  height: true,
  sha256: true,
} as const;

export interface PublicOrgBrandingAsset {
  slot: PackAssetSlot;
  mimeType: string;
  width: number | null;
  height: number | null;
  sha256: string;
  sizeBytes: number;
}

export interface PublicOrgBranding {
  revisionId: string;
  manifest: PackManifest;
  assets: PublicOrgBrandingAsset[];
  activatedAt: string | null;
}

export interface AdminOrgBrandingRevision {
  id: string;
  status: string;
  manifest: PackManifest;
  note: string | null;
  assets: PublicOrgBrandingAsset[];
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  archivedAt: string | null;
}

/** A typed refusal the route layer maps to a 400 with the operator's own words. */
export class OrgBrandingValidationError extends Error {
  /** One entry per rejected file, so a multi-file upload reports ALL problems at
   *  once instead of making the operator fix them one at a time. */
  readonly rejections: AssetRejection[];
  constructor(message: string, rejections: AssetRejection[] = []) {
    super(message);
    this.name = 'OrgBrandingValidationError';
    this.rejections = rejections;
  }
}

/** Tenant-scoped 404. Never 403 for a revision of another org — see the header. */
export class OrgBrandingNotFoundError extends Error {
  constructor(message = 'Branding revision not found') {
    super(message);
    this.name = 'OrgBrandingNotFoundError';
  }
}

/** Another activation won the race; the caller reloads and retries. */
export class OrgBrandingConflictError extends Error {
  constructor(message = 'This organization\u2019s branding changed while you were editing. Reload and try again.') {
    super(message);
    this.name = 'OrgBrandingConflictError';
  }
}

function toAssetView(a: {
  slot: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
}): PublicOrgBrandingAsset {
  return {
    slot: a.slot as PackAssetSlot,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    width: a.width,
    height: a.height,
    sha256: a.sha256,
  };
}

function toRevisionView(r: {
  id: string;
  status: string;
  manifest: unknown;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  activatedAt: Date | null;
  archivedAt: Date | null;
  assets?: any[];
}): AdminOrgBrandingRevision {
  return {
    id: r.id,
    status: r.status,
    manifest: normalizeManifest(r.manifest),
    note: r.note,
    assets: (r.assets ?? []).map(toAssetView),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    activatedAt: r.activatedAt ? r.activatedAt.toISOString() : null,
    archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
  };
}

/**
 * Validate + normalise a set of uploads for one revision.
 *
 * Split out from `createRevision` so the route can answer one aggregated 400
 * WITHOUT having written a row, and so the checks are unit-testable with no
 * database at all. Every file goes through `prepareAsset`, which sniffs the
 * bytes (never trusts the upload's Content-Type), refuses SVG, caps size and
 * enforces per-slot dimensions — reusing the Phase 2 gate rather than writing a
 * second, weaker one.
 */
export function prepareOrgAssets(
  uploads: Array<{ slot: string; bytes: Buffer }>,
): { ok: true; assets: PreparedAsset[] } | { ok: false; rejections: AssetRejection[] } {
  const rejections: AssetRejection[] = [];
  const assets: PreparedAsset[] = [];
  const seen = new Set<string>();

  for (const upload of uploads) {
    if (!(PACK_ASSET_SLOTS as readonly string[]).includes(upload.slot)) {
      rejections.push({ slot: upload.slot as PackAssetSlot, reason: `unknown asset slot "${upload.slot}"` });
      continue;
    }
    if (seen.has(upload.slot)) {
      rejections.push({ slot: upload.slot as PackAssetSlot, reason: 'two files were uploaded for this slot' });
      continue;
    }
    seen.add(upload.slot);
    const result = prepareAsset(upload.slot as PackAssetSlot, upload.bytes);
    if (result.ok) assets.push(result.asset);
    else rejections.push(result.rejection);
  }

  if (rejections.length) return { ok: false, rejections };
  return { ok: true, assets };
}

/**
 * Save a DRAFT revision. Assets are written with their sniffed metadata and raw
 * bytes in ONE transaction, so a partial upload can never become a revision that
 * claims assets it does not have.
 *
 * The draft is deliberately NOT served to the org's members — an admin can
 * preview it (`getPreviewRevision`) before deciding. That is the difference
 * between "uploaded a 400×400 logo" and "everyone in the company now sees a
 * 400×400 logo".
 */
export async function createRevision(input: {
  organizationId: string;
  manifest?: unknown;
  assets?: PreparedAsset[];
  note?: string | null;
  createdById?: string | null;
}): Promise<AdminOrgBrandingRevision> {
  const assets = input.assets ?? [];
  const manifest = normalizeManifest(input.manifest);

  // An unsanitisable brand name is refused rather than silently replaced with
  // "Digby": a white-label tenant that typo'd their own company name needs to
  // hear about it, not ship the default.
  const rawName = (input.manifest as any)?.name;
  if (rawName && manifest.name === DEFAULT_PACK_MANIFEST.name && String(rawName).trim() !== DEFAULT_PACK_MANIFEST.name) {
    throw new OrgBrandingValidationError(
      `The company name "${String(rawName).slice(0, 40)}" is not valid — use 1–${PACK_LIMITS.nameMax} characters, no angle brackets.`,
    );
  }

  const note = input.note ? cleanPackText(input.note, '', PACK_LIMITS.packDescriptionMax) || null : null;

  return prisma.$transaction(async (tx) => {
    const revision = await tx.orgBrandingRevision.create({
      data: {
        organizationId: input.organizationId,
        status: 'draft',
        manifest: manifest as unknown as object,
        note,
        createdById: input.createdById ?? null,
      },
    });

    for (const a of assets) {
      await tx.orgBrandingAsset.create({
        data: {
          revisionId: revision.id,
          slot: a.slot,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          width: a.width,
          height: a.height,
          sha256: a.sha256,
          // Copy into a plain Uint8Array: Prisma's Bytes wants ArrayBuffer-backed
          // data while a Node Buffer may be a view over the shared pool. The copy
          // also freezes the stored bytes against whoever still holds the upload
          // buffer.
          data: new Uint8Array(a.data),
        },
      });
    }

    const saved = await tx.orgBrandingRevision.findUniqueOrThrow({
      where: { id: revision.id },
      include: { assets: { select: ASSET_PROJECTION } },
    });
    logger.info('org-branding: draft revision created', {
      organizationId: input.organizationId,
      revisionId: revision.id,
      assets: assets.length,
    });
    return toRevisionView(saved);
  });
}

/**
 * Add or REPLACE assets on an EXISTING DRAFT revision.
 *
 * This is the "replace the logo" path for a revision that has not gone live yet.
 * It is refused for an active revision — an active revision's bytes are what
 * visitors are being served, and rewriting them in place would make the ETag on
 * a cached response a lie. To change live branding, create a new revision and
 * activate it (or roll back).
 */
export async function updateDraftAssets(input: {
  organizationId: string;
  revisionId: string;
  assets: PreparedAsset[];
  manifest?: unknown;
  note?: string | null;
}): Promise<AdminOrgBrandingRevision> {
  const revision = await loadRevisionForOrg(input.organizationId, input.revisionId);
  if (revision.status === 'active') {
    throw new OrgBrandingValidationError(
      'This branding is live. Create a new revision (or edit a draft) instead of changing the live assets — visitors are being served the current bytes.',
    );
  }

  return prisma.$transaction(async (tx) => {
    if (input.manifest !== undefined) {
      await tx.orgBrandingRevision.update({
        where: { id: revision.id },
        data: {
          manifest: normalizeManifest(input.manifest) as unknown as object,
          ...(input.note !== undefined
            ? { note: input.note ? cleanPackText(input.note, '', PACK_LIMITS.packDescriptionMax) || null : null }
            : {}),
        },
      });
    }
    for (const a of input.assets) {
      // Upsert per (revisionId, slot): "replace the logo" is one file, and the
      // unique index makes this idempotent under retry.
      await tx.orgBrandingAsset.upsert({
        where: { revisionId_slot: { revisionId: revision.id, slot: a.slot } },
        create: {
          revisionId: revision.id,
          slot: a.slot,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          width: a.width,
          height: a.height,
          sha256: a.sha256,
          data: new Uint8Array(a.data),
        },
        update: {
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          width: a.width,
          height: a.height,
          sha256: a.sha256,
          data: new Uint8Array(a.data),
        },
      });
    }
    const saved = await tx.orgBrandingRevision.findUniqueOrThrow({
      where: { id: revision.id },
      include: { assets: { select: ASSET_PROJECTION } },
    });
    return toRevisionView(saved);
  });
}

/**
 * Load a revision SCOPED TO THE ORG. Every admin path goes through this, so
 * "revision id belongs to another tenant" and "revision does not exist" are the
 * same 404 and there is no route here that can act on a foreign row.
 */
export async function loadRevisionForOrg(organizationId: string, revisionId: string) {
  const revision = await prisma.orgBrandingRevision.findFirst({
    where: { id: revisionId, organizationId },
    include: { assets: { select: ASSET_PROJECTION } },
  });
  if (!revision) throw new OrgBrandingNotFoundError();
  return revision;
}

/**
 * THE PREVIEW READ — what a draft looks like, without making it live.
 *
 * Returns the normalised manifest plus asset metadata, and the assets are
 * separately servable through `getPreviewAsset` so the admin's browser can
 * actually render the candidate logo. Nothing here changes `status`, so calling
 * preview a hundred times leaves the org's live branding exactly as it was —
 * that is the property the acceptance criteria call out, and it is structural
 * (a read path has no write in it) rather than a flag someone remembers to pass.
 */
export async function getPreviewRevision(organizationId: string, revisionId: string): Promise<AdminOrgBrandingRevision> {
  const revision = await loadRevisionForOrg(organizationId, revisionId);
  return toRevisionView(revision);
}

/**
 * Serve a DRAFT revision's asset bytes to an AUTHORIZED ADMIN for preview.
 *
 * Takes the orgId because a draft is not public: unlike `getActiveAssetForOrg`
 * there is no "anyone may read this" state. The caller has already passed
 * `branding:read` on this org; this function then refuses any revision that does
 * not belong to that same org, so a capability in one tenant cannot read bytes
 * from another.
 */
export async function getPreviewAsset(
  organizationId: string,
  revisionId: string,
  slot: string,
): Promise<{ data: Buffer; mimeType: string; sha256: string } | null> {
  if (!(PACK_ASSET_SLOTS as readonly string[]).includes(slot)) return null;
  const row = await prisma.orgBrandingAsset.findFirst({
    where: { slot, revisionId, revision: { organizationId } },
    select: { data: true, mimeType: true, sha256: true },
  });
  if (!row) return null;
  return { data: Buffer.from(row.data), mimeType: row.mimeType, sha256: row.sha256 };
}

/**
 * Activate a revision for ITS org only.
 *
 * The partial unique index is `(organizationId) WHERE status='active'`, so two
 * concurrent activations in this tenant cannot both win while a DIFFERENT
 * tenant's activation is entirely unaffected — the one-active rule is per org,
 * not global. This transaction archives the previously-active row (so the tenant
 * never briefly has two live identities) and marks the prior row archivedAt for
 * a rollback picker that can say "was live until 14:02".
 */
export async function activateRevision(input: {
  organizationId: string;
  revisionId: string;
}): Promise<AdminOrgBrandingRevision> {
  const revision = await loadRevisionForOrg(input.organizationId, input.revisionId);

  const missing = missingForActivation((revision.assets ?? []).map((a: any) => a.slot));
  if (missing.length) {
    throw new OrgBrandingValidationError(
      `This branding cannot go live yet — it is missing: ${missing.join(', ')}. Upload the missing asset(s) first.`,
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await tx.orgBrandingRevision.updateMany({
        // SCOPED BY ORG — the `organizationId` here is the difference between
        // this feature and the instance pack layer. Without it, activating org A
        // would archive org B's live branding.
        where: { organizationId: input.organizationId, status: 'active', NOT: { id: revision.id } },
        data: { status: 'archived', activatedAt: null, archivedAt: new Date() },
      });
      const active = await tx.orgBrandingRevision.update({
        where: { id: revision.id },
        data: { status: 'active', activatedAt: new Date(), archivedAt: null },
        include: { assets: { select: ASSET_PROJECTION } },
      });
      return toRevisionView(active);
    });
  } catch (error: any) {
    if (error?.code === 'P2002') throw new OrgBrandingConflictError();
    throw error;
  }
}

/**
 * Rollback. TWO flavours, because they answer two different questions:
 *
 *   `rollbackToRevision(orgId, revisionId)` — "go back to what we had before".
 *     Re-activates a previously-active revision. Its bytes were never touched, so
 *     the restored logo has the SAME sha256 it had when it was last live. That is
 *     what "byte-identical" means here, and it is a property of the storage
 *     design rather than a promise in a comment.
 *
 *   `rollbackToDefault(orgId)` — "stop white-labelling; show Digby again".
 *     Archives whatever is active and leaves NO active row, so the org falls back
 *     to the shipped identity (and any instance pack beneath it). One UPDATE, no
 *     reconstruction, so a half-applied rollback is impossible.
 */
export async function rollbackToRevision(input: {
  organizationId: string;
  revisionId: string;
}): Promise<AdminOrgBrandingRevision> {
  const target = await loadRevisionForOrg(input.organizationId, input.revisionId);
  const missing = missingForActivation((target.assets ?? []).map((a: any) => a.slot));
  if (missing.length) {
    throw new OrgBrandingValidationError(
      `That revision cannot be restored — it is missing: ${missing.join(', ')}.`,
    );
  }
  return activateRevision({ organizationId: input.organizationId, revisionId: input.revisionId });
}

export async function rollbackToDefault(organizationId: string): Promise<{ rolledBack: number }> {
  const res = await prisma.orgBrandingRevision.updateMany({
    where: { organizationId, status: 'active' },
    data: { status: 'archived', activatedAt: null, archivedAt: new Date() },
  });
  if (res.count) {
    logger.info(`org-branding: ${organizationId} rolled back to shipped branding`);
  }
  return { rolledBack: res.count };
}

/**
 * Delete a revision and its assets. An ACTIVE revision cannot be deleted —
 * roll back first, so delete can never be the accident that unbrands a tenant
 * mid-session. Scoped by org for the same reason every other path is.
 */
export async function deleteRevision(input: { organizationId: string; revisionId: string }): Promise<{ deleted: true }> {
  const revision = await loadRevisionForOrg(input.organizationId, input.revisionId);
  if (revision.status === 'active') {
    throw new OrgBrandingValidationError(
      'This branding is live. Roll back to another revision (or to the default) before deleting it.',
    );
  }
  await prisma.orgBrandingRevision.delete({ where: { id: revision.id } });
  return { deleted: true };
}

/**
 * The ACTIVE branding for ONE org — the read the frontend overlay uses.
 *
 * Returns null when the org has no active revision, which is the normal state and
 * the state in which this whole feature is invisible. Note the `organizationId`
 * predicate: this is the query that must never be written as a bare
 * `findFirst({ where: { status: 'active' } })`.
 */
export async function getActiveBranding(organizationId: string): Promise<PublicOrgBranding | null> {
  const revision = await prisma.orgBrandingRevision.findFirst({
    where: { organizationId, status: 'active' },
    include: { assets: { select: ASSET_PROJECTION } },
    orderBy: { activatedAt: 'desc' },
  });
  if (!revision) return null;
  logger.debug?.('org-branding: active revision resolved', { organizationId, revisionId: revision.id });
  return {
    revisionId: revision.id,
    manifest: normalizeManifest(revision.manifest),
    assets: (revision.assets ?? []).map(toAssetView),
    activatedAt: revision.activatedAt ? revision.activatedAt.toISOString() : null,
  };
}

/**
 * Serve an ACTIVE asset's bytes to anyone entitled to see this org's branding.
 *
 * Two predicates, both load-bearing: the revision must be `active` (a draft's
 * bytes are never public) AND it must belong to `organizationId`. Dropping either
 * one is a cross-tenant or a draft leak.
 */
export async function getActiveAssetForOrg(
  organizationId: string,
  slot: string,
): Promise<{ data: Buffer; mimeType: string; sha256: string; revisionId: string } | null> {
  if (!(PACK_ASSET_SLOTS as readonly string[]).includes(slot)) return null;
  const row = await prisma.orgBrandingAsset.findFirst({
    where: { slot, revision: { organizationId, status: 'active' } },
    select: { data: true, mimeType: true, sha256: true, revisionId: true },
  });
  if (!row) return null;
  return {
    data: Buffer.from(row.data),
    mimeType: row.mimeType,
    sha256: row.sha256,
    revisionId: row.revisionId,
  };
}

/** The revision history for the admin surface — metadata only, newest first. */
export async function listRevisions(organizationId: string): Promise<AdminOrgBrandingRevision[]> {
  const rows = await prisma.orgBrandingRevision.findMany({
    where: { organizationId },
    include: { assets: { select: ASSET_PROJECTION } },
    orderBy: [{ createdAt: 'desc' }],
  });
  return rows.map(toRevisionView);
}