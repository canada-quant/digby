-- AGT-8 — Permission-aware work sync (docs/WORK_SYNC.md): Microsoft 365 and
-- Google Workspace files synced incrementally and indexed WITH their source
-- permissions.
--
-- ADDITIVE ONLY: four NEW tables. No existing column or row is changed and
-- nothing is backfilled.
--
--   work_sync_sources          one row per synced source (personal or org) and its resumable cursor
--   work_sync_items            one row per synced file (folders kept only to resolve include / exclude paths)
--   work_sync_item_principals  the item's ACL snapshot — one row per principal that may read it
--   work_sync_chunks           chunked + embedded text (pgvector, 1536 dims like project_chunks)
--
-- work_sync_sources.ownerUserId → users.id cascades (a personal source and the
-- sources an admin connected go with the account); items, principals and
-- chunks cascade from their source / item, so DELETE of a source is the purge.
-- organizationId is a soft reference: a missing org fails closed (the
-- retrieval audience check finds no membership, nobody retrieves).
--
-- INDEXES FOR THE ACL FILTER (work-sync/retrieval.ts): principals are looked
-- up by (principal, itemId) — the requester's principal set → visible item ids;
-- chunks by itemId; the keyword leg uses a GIN expression index that matches
-- the query expression exactly (to_tsvector('english', "content")).
-- There is deliberately NO HNSW index on work_sync_chunks.embedding: an
-- approximate index ranks first and filters after, so rows the requester may
-- not see could crowd visible rows out of the top-k. Retrieval ranks only the
-- requester's visible rows (exact KNN after the ACL filter).
--
-- ROLLBACK: DROP TABLE "work_sync_chunks"; DROP TABLE "work_sync_item_principals";
--           DROP TABLE "work_sync_items"; DROP TABLE "work_sync_sources";

CREATE EXTENSION IF NOT EXISTS vector;

-- CreateTable
CREATE TABLE "work_sync_sources" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "organizationId" TEXT,
    "googleLabel" TEXT,
    "name" TEXT NOT NULL,
    "target" JSONB NOT NULL DEFAULT '{}',
    "includePaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "excludePaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxFileBytes" INTEGER NOT NULL DEFAULT 26214400,
    "maxItems" INTEGER NOT NULL DEFAULT 2000,
    "permissionMode" TEXT NOT NULL DEFAULT 'standard',
    "status" TEXT NOT NULL DEFAULT 'active',
    "phase" TEXT NOT NULL DEFAULT 'crawl',
    "cursor" TEXT,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "backoffUntil" TIMESTAMP(3),
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "tenantKey" TEXT,
    "lastSyncAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastAclSweepAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "unresolvedGrants" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_sync_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_sync_items" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "parentExternalId" TEXT,
    "isFolder" BOOLEAN NOT NULL DEFAULT false,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "webUrl" TEXT,
    "path" TEXT,
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "modifiedAt" TIMESTAMP(3),
    "contentHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "skipReason" TEXT,
    "needsContent" BOOLEAN NOT NULL DEFAULT true,
    "aclStale" BOOLEAN NOT NULL DEFAULT true,
    "needsAcl" BOOLEAN NOT NULL DEFAULT true,
    "aclCheckedAt" TIMESTAMP(3),
    "aclUnresolved" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "lastSeenGeneration" INTEGER NOT NULL DEFAULT 0,
    "indexedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_sync_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_sync_item_principals" (
    "itemId" TEXT NOT NULL,
    "principal" TEXT NOT NULL,
    "role" TEXT,

    CONSTRAINT "work_sync_item_principals_pkey" PRIMARY KEY ("itemId","principal")
);

-- CreateTable
CREATE TABLE "work_sync_chunks" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector(1536),
    "chunkIndex" INTEGER NOT NULL,
    "tokenCount" INTEGER NOT NULL DEFAULT 0,
    "metadata" JSONB,

    CONSTRAINT "work_sync_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "work_sync_sources_ownerUserId_kind_idx" ON "work_sync_sources"("ownerUserId", "kind");

-- CreateIndex
CREATE INDEX "work_sync_sources_kind_status_idx" ON "work_sync_sources"("kind", "status");

-- CreateIndex
CREATE UNIQUE INDEX "work_sync_items_sourceId_externalId_key" ON "work_sync_items"("sourceId", "externalId");

-- CreateIndex
CREATE INDEX "work_sync_items_sourceId_status_idx" ON "work_sync_items"("sourceId", "status");

-- CreateIndex
CREATE INDEX "work_sync_items_sourceId_aclCheckedAt_idx" ON "work_sync_items"("sourceId", "aclCheckedAt");

-- CreateIndex
CREATE INDEX "work_sync_items_sourceId_parentExternalId_idx" ON "work_sync_items"("sourceId", "parentExternalId");

-- CreateIndex
CREATE INDEX "work_sync_item_principals_principal_itemId_idx" ON "work_sync_item_principals"("principal", "itemId");

-- CreateIndex
CREATE INDEX "work_sync_chunks_itemId_idx" ON "work_sync_chunks"("itemId");

-- CreateIndex
CREATE INDEX "work_sync_chunks_sourceId_idx" ON "work_sync_chunks"("sourceId");

-- Keyword leg: the expression must match the query expression exactly for the planner to use it.
CREATE INDEX IF NOT EXISTS "work_sync_chunks_content_fts_idx"
  ON "work_sync_chunks" USING GIN (to_tsvector('english', "content"));

-- AddForeignKey
ALTER TABLE "work_sync_sources" ADD CONSTRAINT "work_sync_sources_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sync_items" ADD CONSTRAINT "work_sync_items_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "work_sync_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sync_item_principals" ADD CONSTRAINT "work_sync_item_principals_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "work_sync_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_sync_chunks" ADD CONSTRAINT "work_sync_chunks_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "work_sync_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
