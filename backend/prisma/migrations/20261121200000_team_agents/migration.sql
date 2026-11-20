-- SUP-6 — Team agents: an owner publishes a named agent to a team (a
-- NON-personal organization) with Owner / Manager / Collaborator roles,
-- per-app identity choices, reviewed team learnings and usage analytics.
--
-- ADDITIVE ONLY: three NEW tables and one index. No existing column or row is
-- changed and nothing is backfilled. The publish target is the existing (until
-- now inert) named_agents."organizationId" soft ref, so an agent with NULL
-- there (every agent today) is private to its owner exactly as in SUP-2.
--
--   named_agent_teams     one row per agent that was ever published: the
--                         org-wide default role (none | collaborator), the
--                         per-app identity choices (JSON: connector group ->
--                         user | owner | bot), who published it and when, and
--                         why it was last unpublished. firstPublishedAt never
--                         moves (the ENG-17 export keys its exclusion on it).
--   named_agent_members   explicit per-person grants (manager | collaborator),
--                         unique per (agent, user). A grant only counts while
--                         the person is an active member of the agent's org —
--                         checked at read time against memberships.
--   named_agent_learnings reviewed team learnings: proposed by a member's run
--                         (never in a prompt), approved / rejected by a manager
--                         or the owner. Who proposed and who reviewed are kept.
--
-- All three cascade with their agent (agents are archived, never hard-deleted
-- by the app, so this only fires when the owner's account goes). userId,
-- ownerId, proposedById, reviewedById, addedById and chatId are soft
-- references (every read is scoped through the agent and a live membership
-- check). Bounds (members, learnings, field lengths) are enforced by the API.
--
-- ROLLBACK: DROP TABLE "named_agent_learnings"; DROP TABLE "named_agent_members";
--           DROP TABLE "named_agent_teams"; DROP INDEX "named_agents_organizationId_archivedAt_idx";

-- CreateTable
CREATE TABLE "named_agent_teams" (
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "defaultRole" TEXT NOT NULL DEFAULT 'none',
    "appIdentities" JSONB,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "firstPublishedAt" TIMESTAMP(3),
    "unpublishedAt" TIMESTAMP(3),
    "unpublishReason" TEXT,
    "lastOrganizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_teams_pkey" PRIMARY KEY ("agentId")
);

-- CreateTable
CREATE TABLE "named_agent_members" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "addedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "named_agent_learnings" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'proposed',
    "proposedById" TEXT,
    "chatId" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_learnings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (the managers' notice: agents recently unpublished from an org)
CREATE INDEX "named_agent_teams_lastOrganizationId_unpublishedAt_idx" ON "named_agent_teams"("lastOrganizationId", "unpublishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "named_agent_members_agentId_userId_key" ON "named_agent_members"("agentId", "userId");

-- CreateIndex (a person's grants, for their Team agents list)
CREATE INDEX "named_agent_members_userId_idx" ON "named_agent_members"("userId");

-- CreateIndex
CREATE INDEX "named_agent_learnings_agentId_status_createdAt_idx" ON "named_agent_learnings"("agentId", "status", "createdAt");

-- CreateIndex (the team agents published to an org)
CREATE INDEX "named_agents_organizationId_archivedAt_idx" ON "named_agents"("organizationId", "archivedAt");

-- AddForeignKey
ALTER TABLE "named_agent_teams" ADD CONSTRAINT "named_agent_teams_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agent_members" ADD CONSTRAINT "named_agent_members_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agent_learnings" ADD CONSTRAINT "named_agent_learnings_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
