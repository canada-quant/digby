-- SUP-2 — Named agents ("Agents"): a teammate a user names and hands ongoing
-- work to — responsibilities, tool groups, an admin-only model, its own memory,
-- schedules (ordinary coding_schedules rows on its home chat), tighten-only
-- approval rules, a status (active / paused / stopped) and a home
-- conversation where its work lands.
--
-- ADDITIVE ONLY: two NEW tables and one NEW nullable column (plus its index and
-- foreign key) on crossmodel_chats. No existing column or row is changed and
-- nothing is backfilled: every existing chat reads namedAgentId = NULL, which
-- is exactly a normal chat.
--
-- crossmodel_chats.namedAgentId → named_agents.id is ON DELETE SET NULL, and
-- named_agents.homeChatId → crossmodel_chats.id is ON DELETE SET NULL (a
-- deleted home chat is re-created on the next hand-off). Agents are archived,
-- never hard-deleted by the app, so the first only fires when the account goes;
-- named_agents and named_agent_memories cascade with their owner / agent.
-- organizationId and modelSetById are deliberately soft references;
-- channelBindings and organizationId are inert placeholders for SUP-3..SUP-6.
--
-- The bounds (10 agents per user, name <= 80, description <= 200,
-- responsibilities <= 8,000, 30 rules, 200 memories) are enforced by the API,
-- not by CHECK constraints, so they can move without a migration.
--
-- ROLLBACK: ALTER TABLE "crossmodel_chats" DROP COLUMN "namedAgentId";
--           DROP TABLE "named_agent_memories"; DROP TABLE "named_agents";

-- CreateTable
CREATE TABLE "named_agents" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "emoji" TEXT,
    "color" TEXT,
    "instructions" TEXT NOT NULL DEFAULT '',
    "toolGroups" JSONB,
    "model" TEXT,
    "modelSetById" TEXT,
    "approvalRules" JSONB,
    "readsUserMemory" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'active',
    "statusChangedAt" TIMESTAMP(3),
    "homeChatId" TEXT,
    "lastHandoffAt" TIMESTAMP(3),
    "channelBindings" JSONB,
    "organizationId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "named_agent_memories" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'agent',
    "chatId" TEXT,
    "sharedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_memories_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "crossmodel_chats" ADD COLUMN "namedAgentId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "named_agents_homeChatId_key" ON "named_agents"("homeChatId");

-- CreateIndex
CREATE INDEX "named_agents_ownerId_archivedAt_idx" ON "named_agents"("ownerId", "archivedAt");

-- CreateIndex
CREATE INDEX "named_agent_memories_ownerId_idx" ON "named_agent_memories"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "named_agent_memories_agentId_key_key" ON "named_agent_memories"("agentId", "key");

-- CreateIndex
CREATE INDEX "crossmodel_chats_namedAgentId_idx" ON "crossmodel_chats"("namedAgentId");

-- AddForeignKey
ALTER TABLE "named_agents" ADD CONSTRAINT "named_agents_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agents" ADD CONSTRAINT "named_agents_homeChatId_fkey" FOREIGN KEY ("homeChatId") REFERENCES "crossmodel_chats"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agent_memories" ADD CONSTRAINT "named_agent_memories_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crossmodel_chats" ADD CONSTRAINT "crossmodel_chats_namedAgentId_fkey" FOREIGN KEY ("namedAgentId") REFERENCES "named_agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
