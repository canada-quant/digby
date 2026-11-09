-- Phase 3 Enterprise — per-ORGANIZATION white-label branding (todo 9a19e00a).
--
-- ADDITIVE ONLY: two new tables, no existing table/column/row is touched by this
-- file. Applying it to a live database takes ACCESS EXCLUSIVE only for the two
-- CREATE TABLEs (instantaneous on empty tables) and creates no backfill work.
--
-- ── WHY THIS IS NOT `branding_packs` ───────────────────────────────────────
-- The Phase 2 tables (20261107093000_phase2_cloud_branding_packs) hold ONE
-- instance-wide skin: an operator rebranding their own self-hosted install. This
-- feature is the opposite axis — one ORGANIZATION rebranding its own workspace
-- on a shared instance — so every row carries an organizationId and the
-- "one active" invariant is scoped PER TENANT. Reusing branding_packs would mean
-- org A's logo repainting org B's chrome.
--
-- ── WHY REVISIONS AND NOT ONE MUTATED ROW ──────────────────────────────────
-- Rollback must restore the PREVIOUS BYTES, not a description of them. Every
-- activation leaves the prior row archived with its asset bytes intact, so
-- "revert" is a status flip over rows that were never rewritten. A single row
-- plus a JSON history blob would make rollback a reconstruction, and a
-- reconstruction that fails leaves the tenant with no logo at all.
--
-- ROLLBACK: DROP TABLE "org_branding_assets"; DROP TABLE "org_branding_revisions";
-- nothing else references either. Branding then falls back to the shared core's
-- default/Digby resolution — i.e. dropping this restores shipped branding, which
-- is the safe direction (the same property the licence feature has).

-- ── The revisions ──────────────────────────────────────────────────────────
CREATE TABLE "org_branding_revisions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    -- 'draft' | 'active' | 'archived'.
    "status" TEXT NOT NULL DEFAULT 'draft',
    -- Sanitised brand TEXT only ({name, shortName, tagline, description,
    -- logoAlt, titleSuffix, theme}). Binaries never live here.
    "manifest" JSONB NOT NULL,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "activatedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),

    CONSTRAINT "org_branding_revisions_pkey" PRIMARY KEY ("id")
);

-- ── The assets (immutable bytes) ───────────────────────────────────────────
CREATE TABLE "org_branding_assets" (
    "id" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    -- Shares the SHARED core's slot vocabulary (the same 11 names as
    -- BrandingAssets / PACK_ASSET_SLOTS) so the runtime overlay is one merge.
    "slot" TEXT NOT NULL,
    -- Sniffed from the bytes, never the upload's Content-Type. This is also the
    -- value the serving route sends back.
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    -- The ETag, and the probe's proof that served bytes == validated bytes.
    "sha256" TEXT NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "org_branding_assets_pkey" PRIMARY KEY ("id")
);

-- The admin list/history read shape.
CREATE INDEX "org_branding_revisions_organizationId_status_idx"
    ON "org_branding_revisions"("organizationId", "status");

-- The history ordering (newest first) for the rollback picker.
CREATE INDEX "org_branding_revisions_organizationId_createdAt_idx"
    ON "org_branding_revisions"("organizationId", "createdAt");

-- ── AT MOST ONE ACTIVE REVISION PER TENANT, guaranteed by the database ─────
-- Same technique as branding_packs_one_active_idx, but PARTITIONED BY TENANT —
-- the difference that makes this feature multi-tenant rather than global. A
-- partial unique index over (organizationId) WHERE status='active' means two
-- concurrent "activate" requests in the SAME org cannot both win, while two
-- DIFFERENT orgs may each have their own active branding (which is the entire
-- point). The service still archives-then-activates inside one transaction for a
-- clean audit trail; this index is the guarantee, not the service's good manners.
CREATE UNIQUE INDEX "org_branding_revisions_one_active_per_org_idx"
    ON "org_branding_revisions"("organizationId") WHERE "status" = 'active';

-- One file per slot per revision.
CREATE UNIQUE INDEX "org_branding_assets_revisionId_slot_key"
    ON "org_branding_assets"("revisionId", "slot");

-- ── Foreign keys ───────────────────────────────────────────────────────────
-- Cascade from the tenant: a deleted org's branding is meaningless on its own
-- (unlike audit_events, which deliberately has no FK so evidence outlives the
-- tenant — the audit rows for branding mutations survive there).
ALTER TABLE "org_branding_revisions" ADD CONSTRAINT "org_branding_revisions_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "org_branding_assets" ADD CONSTRAINT "org_branding_assets_revisionId_fkey"
    FOREIGN KEY ("revisionId") REFERENCES "org_branding_revisions"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;