-- ENG-11 + SEC-9 — workspace targets (where coding runs execute) and the
-- network-off posture.
--
-- ADDITIVE ONLY: one NEW table and two NEW nullable columns on each of
-- coding_sessions and crossmodel_projects. No existing row is rewritten and no
-- existing column changes, so every existing session keeps running in its
-- per-session Docker container exactly as before (NULL = inherit = the admin
-- default, whose own default is the built-in docker target).
--
-- workspace_targets: one row = one admin-configured target (Admin → Settings →
-- Workspaces). "config" is the non-secret connection JSON; "secretEnc" is every
-- credential as one AES-256-GCM blob encrypted by the application (the helper
-- that encrypts stored API keys) and is never returned by any API. SSH host
-- keys are pinned: "pendingHostKey" holds a scanned key until an admin confirms
-- its fingerprint, then it moves to "knownHosts".
--
-- networkMode ('on' | 'off', NULL = inherit) on sessions and projects is SEC-9's
-- per-session / per-folder network-off switch. The vocabularies are enforced by
-- the API, not by CHECK constraints, so they can move without a migration.
--
-- Deleting a target sets the references to NULL (the session falls back to the
-- folder's target, then the admin default).
--
-- ROLLBACK: ALTER TABLE "coding_sessions" DROP COLUMN "workspaceTargetId", DROP COLUMN "networkMode";
--           ALTER TABLE "crossmodel_projects" DROP COLUMN "workspaceTargetId", DROP COLUMN "networkMode";
--           DROP TABLE "workspace_targets";

-- CreateTable
CREATE TABLE "workspace_targets" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "config" TEXT NOT NULL DEFAULT '{}',
    "secretEnc" TEXT,
    "knownHosts" TEXT,
    "hostKeyFingerprint" TEXT,
    "hostKeyConfirmedAt" TIMESTAMP(3),
    "hostKeyConfirmedBy" TEXT,
    "pendingHostKey" TEXT,
    "networkMode" TEXT,
    "sandboxRuntime" TEXT,
    "lastTestAt" TIMESTAMP(3),
    "lastTestOk" BOOLEAN,
    "lastTestMessage" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workspace_targets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "workspace_targets_name_key" ON "workspace_targets"("name");

-- AlterTable
ALTER TABLE "coding_sessions" ADD COLUMN "workspaceTargetId" TEXT;
ALTER TABLE "coding_sessions" ADD COLUMN "networkMode" TEXT;

-- AlterTable
ALTER TABLE "crossmodel_projects" ADD COLUMN "workspaceTargetId" TEXT;
ALTER TABLE "crossmodel_projects" ADD COLUMN "networkMode" TEXT;

-- AddForeignKey
ALTER TABLE "coding_sessions" ADD CONSTRAINT "coding_sessions_workspaceTargetId_fkey" FOREIGN KEY ("workspaceTargetId") REFERENCES "workspace_targets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crossmodel_projects" ADD CONSTRAINT "crossmodel_projects_workspaceTargetId_fkey" FOREIGN KEY ("workspaceTargetId") REFERENCES "workspace_targets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
