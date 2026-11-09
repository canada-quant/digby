-- Phase 3 Enterprise — bind a connected Edge instance to the TENANT it serves
-- (todo 257adaa4: Edge ↔ digby.ai pairing — entitlement sync).
--
-- ADDITIVE ONLY, and nullable: one column, one index, one FK. No row is
-- rewritten, no default is backfilled, nothing is dropped.
--
-- ── WHY ───────────────────────────────────────────────────────────────────
-- `connected_instances` recorded only `ownerUserId` — a PERSON. A licence is
-- held by an ORGANIZATION (`org_licences.organizationId`). With no path from a
-- paired instance to an org, "which entitlements apply to this edge" was not
-- merely unimplemented, it was UNATTRIBUTABLE: the sync had nothing to sync.
--
-- ── WHY NULLABLE (and why no backfill) ────────────────────────────────────
-- Rows paired before this migration have no organization, and they MUST keep
-- working. Backfilling each to its owner's personal org would be a guess
-- presented as a fact — and on a shared instance it could attribute an edge to
-- a tenant its operator never chose. NULL is therefore a first-class state that
-- the API reports honestly as `attributed: false`, so an operator sees "this
-- edge is not bound to a tenant" instead of a wrong answer.
--
-- New pairings stamp the column from the pairing admin's DEFAULT org (see
-- instances.service.ts `resolvePairingOrganizationId`) — the tenant they were
-- acting for when they minted the code.
--
-- ── ON DELETE SET NULL ────────────────────────────────────────────────────
-- Deleting a tenant must not delete the customer's paired edge row (that would
-- take a machine offline as a side effect of a billing change). The edge falls
-- back to the unattributed state, which is the honest answer.
--
-- ROLLBACK: DROP the FK, DROP the index, DROP the column. Every row returns to
-- exactly its pre-migration shape, and the entitlement surface reports
-- `attributed: false` for all of them — i.e. dropping this restores the previous
-- (absent) behaviour, which is the safe direction.

-- AlterTable
ALTER TABLE "connected_instances" ADD COLUMN "organizationId" TEXT;

-- CreateIndex
CREATE INDEX "connected_instances_organizationId_idx" ON "connected_instances"("organizationId");

-- AddForeignKey
ALTER TABLE "connected_instances" ADD CONSTRAINT "connected_instances_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;