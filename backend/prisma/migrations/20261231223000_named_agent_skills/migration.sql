-- Hermes-Plus (P1) — per-agent pinned SKILL.md definitions (scope 'agent')
-- used by Agent Packs (digby-agent-pack v1) and agent-scoped propose_skill.
-- ADDITIVE ONLY: one NEW table + its indexes + FK; nothing existing changes.
-- ROLLBACK: DROP TABLE "named_agent_skills";

-- CreateTable
CREATE TABLE "named_agent_skills" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_skills_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "named_agent_skills_agentId_name_key" ON "named_agent_skills"("agentId", "name");

-- CreateIndex
CREATE INDEX "named_agent_skills_ownerId_idx" ON "named_agent_skills"("ownerId");

-- AddForeignKey
ALTER TABLE "named_agent_skills" ADD CONSTRAINT "named_agent_skills_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
