-- ENG-20 — the signed skill registry, scans, and skills Digby proposes.
--
-- ADDITIVE ONLY: five NEW tables. No existing table, column or row is touched
-- (user_skills gains a Prisma back-relation to skill_scans, which is a column
-- on skill_scans, not on user_skills).
--
--   registry_skills          one row per instance skill name (admins publish)
--   registry_skill_versions  each published / imported version, IMMUTABLE and
--                            SIGNED (ed25519 over name, version, description,
--                            body, author, createdAt). The signing key lives
--                            in env or a mounted secret, never in this
--                            database; the app never updates these columns and
--                            refuses a row whose signature no longer verifies.
--                            revokedAt / revokedReason / revokedById are the
--                            only mutable state (not signed).
--   registry_skill_installs  a user's install, pinned to one version
--   skill_suggestions        skills Digby proposed (propose_skill); never live
--                            until the owner accepts one
--   skill_scans              the scan record of one skill text (secrets +
--                            abuse heuristics): one per registry version, the
--                            latest per user skill / suggestion. Findings hold
--                            masked excerpts, never a secret's value.
--
-- Everything cascades with its user / skill / version. registry_skills.
-- createdById, registry_skill_versions.publishedById / revokedById,
-- skill_suggestions.sourceChatId / namedAgentId / acceptedSkillId and
-- skill_scans.overriddenById are deliberately soft references.
--
-- The bounds (50 installs and 20 pending suggestions per user, the name and
-- version patterns, 64 KB bodies) are enforced by the API, not by CHECK
-- constraints, so they can move without a migration.
--
-- ROLLBACK: DROP TABLE "skill_scans"; DROP TABLE "skill_suggestions";
--           DROP TABLE "registry_skill_installs";
--           DROP TABLE "registry_skill_versions"; DROP TABLE "registry_skills";
-- CreateTable
CREATE TABLE "registry_skills" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registry_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_skill_versions" (
    "id" TEXT NOT NULL,
    "registrySkillId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "signature" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'published',
    "importedFrom" TEXT,
    "publishedById" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "revokedById" TEXT,
    "insertedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registry_skill_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_skill_installs" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "registrySkillId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registry_skill_installs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_suggestions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "rationale" TEXT NOT NULL DEFAULT '',
    "trigger" TEXT NOT NULL,
    "sourceChatId" TEXT,
    "namedAgentId" TEXT,
    "agentName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "acceptedSkillId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "skill_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_scans" (
    "id" TEXT NOT NULL,
    "subjectType" TEXT NOT NULL,
    "registryVersionId" TEXT,
    "userSkillId" TEXT,
    "suggestionId" TEXT,
    "verdict" TEXT NOT NULL,
    "findings" JSONB NOT NULL,
    "scannerVersion" TEXT NOT NULL,
    "contentSha256" TEXT NOT NULL,
    "overriddenById" TEXT,
    "overrideReason" TEXT,
    "overriddenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_scans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "registry_skills_name_key" ON "registry_skills"("name");

-- CreateIndex
CREATE UNIQUE INDEX "registry_skill_versions_registrySkillId_version_key" ON "registry_skill_versions"("registrySkillId", "version");

-- CreateIndex
CREATE INDEX "registry_skill_installs_registrySkillId_idx" ON "registry_skill_installs"("registrySkillId");

-- CreateIndex
CREATE INDEX "registry_skill_installs_versionId_idx" ON "registry_skill_installs"("versionId");

-- CreateIndex
CREATE UNIQUE INDEX "registry_skill_installs_userId_registrySkillId_key" ON "registry_skill_installs"("userId", "registrySkillId");

-- CreateIndex
CREATE INDEX "skill_suggestions_userId_status_createdAt_idx" ON "skill_suggestions"("userId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "skill_scans_registryVersionId_key" ON "skill_scans"("registryVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "skill_scans_userSkillId_key" ON "skill_scans"("userSkillId");

-- CreateIndex
CREATE UNIQUE INDEX "skill_scans_suggestionId_key" ON "skill_scans"("suggestionId");

-- AddForeignKey
ALTER TABLE "registry_skill_versions" ADD CONSTRAINT "registry_skill_versions_registrySkillId_fkey" FOREIGN KEY ("registrySkillId") REFERENCES "registry_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_skill_installs" ADD CONSTRAINT "registry_skill_installs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_skill_installs" ADD CONSTRAINT "registry_skill_installs_registrySkillId_fkey" FOREIGN KEY ("registrySkillId") REFERENCES "registry_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_skill_installs" ADD CONSTRAINT "registry_skill_installs_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "registry_skill_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_suggestions" ADD CONSTRAINT "skill_suggestions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_scans" ADD CONSTRAINT "skill_scans_registryVersionId_fkey" FOREIGN KEY ("registryVersionId") REFERENCES "registry_skill_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_scans" ADD CONSTRAINT "skill_scans_userSkillId_fkey" FOREIGN KEY ("userSkillId") REFERENCES "user_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_scans" ADD CONSTRAINT "skill_scans_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "skill_suggestions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
