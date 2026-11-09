-- Phase 3 Enterprise licence management (todo 0c7fedb5).
--
-- ADDITIVE ONLY: one new table, no existing column changes type or nullability,
-- no existing row is read, rewritten or dropped. Applying this to a live database
-- takes an ACCESS EXCLUSIVE lock only for the CREATE TABLE itself, which is
-- instantaneous on an empty table, and creates no backfill work.
--
-- The migration deliberately does NOT touch "organizations". A licence is a
-- SEPARATE row keyed by organizationId, so every pre-existing tenant lands in the
-- correct state by construction: no row here means "no licence installed", which
-- is the state in which nothing is gated (licence.service.ts, presence-driven
-- enforcement). Nothing has to be backfilled to keep the product working.

-- ── The installed licence ──────────────────────────────────────────────────
--
-- `token` IS THE SOURCE OF TRUTH and is stored verbatim (TEXT, not varchar — a
-- licence grows with its entitlements and a truncated token is an unverifiable
-- one). Every read re-verifies these exact bytes against the compiled-in public
-- key, so seats/expiry/entitlements can never drift from what the customer was
-- issued.
--
-- The licenceId/edition/seats/expiresAt/supportTier/... columns are a
-- DENORMALISED CACHE refreshed from the verified payload at install time. They
-- exist so an operator sweep can ask "what expires this month" with one indexed
-- query instead of verifying every row in application code. Anything that reads
-- them to make an AUTHORIZATION decision without re-verifying the token is a bug.
CREATE TABLE "org_licences" (
    "id" TEXT NOT NULL,
    -- One licence per tenant: installing REPLACES rather than appends. The
    -- history of replace/remove lives in audit_events, which is append-only and
    -- outlives this row (hence the cascade below is safe: losing the current
    -- licence with the tenant loses no evidence of the swap).
    "organizationId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    -- Verdict observed at install. 'valid' for every stored row; retained so a
    -- future trust-anchor rotation is diagnosable after the fact.
    "installVerdict" TEXT NOT NULL,
    -- ── denormalised cache, refreshed from the verified payload ──
    "licenceId" TEXT NOT NULL,
    "edition" TEXT NOT NULL,
    "seats" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "supportTier" TEXT NOT NULL,
    "supportContractRef" TEXT,
    "supportUntil" TIMESTAMP(3),
    "installedByUserId" TEXT,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_licences_pkey" PRIMARY KEY ("id")
);

-- The invariant the whole feature leans on: at most one licence per tenant.
CREATE UNIQUE INDEX "org_licences_organizationId_key" ON "org_licences"("organizationId");

-- The operator sweep's read shape ("what expires soon" / "what has expired").
CREATE INDEX "org_licences_expiresAt_idx" ON "org_licences"("expiresAt");

-- A licence row is meaningless without its tenant and must not outlive it, unlike
-- the audit ledger. Cascade is correct here because audit_events carries the
-- durable record of the licence lifecycle.
ALTER TABLE "org_licences" ADD CONSTRAINT "org_licences_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;