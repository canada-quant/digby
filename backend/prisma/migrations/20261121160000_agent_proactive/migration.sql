-- SUP-5 — Proactive agents: an agent finds work on its own. Opt-in passes over
-- the owner's connected mail, calendar and documents turn into FINDINGS
-- (deadlines, meetings to prepare, open loops, decisions to make), which the
-- agent prepares, drafts or escalates — drafts and inbox only, never a send.
--
-- ADDITIVE ONLY: two NEW tables. No existing column or row is changed and
-- nothing is backfilled (SUP-2's named_agents columns are untouched): an agent
-- with no named_agent_proactive row is simply not proactive.
--
--   named_agent_proactive  one row per agent: the opt-in, its settings (JSON:
--                          sources, cadence, working and quiet hours), the
--                          managed schedule's id (a soft reference to a
--                          coding_schedules row on the agent's home chat),
--                          the pass lease and the last pass's status and
--                          COUNTS (never content).
--   named_agent_findings   what a pass found, deduplicated on (agentId, key)
--                          where key = '<source>:<sourceId>:<kind>' — stable
--                          across passes, so a dismissed finding stays
--                          dismissed. Short summaries and source ids only.
--
-- Both cascade with their agent (agents are archived, never hard-deleted by the
-- app, so this only fires when the account goes). ownerId is a scoping column
-- (every read is owner-scoped), a soft reference like named_agent_memories'.
-- Bounds (per-pass and daily caps, field lengths) are enforced by the API, not
-- by CHECK constraints, so they can move without a migration.
--
-- ROLLBACK: DROP TABLE "named_agent_findings"; DROP TABLE "named_agent_proactive";

-- CreateTable
CREATE TABLE "named_agent_proactive" (
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "settings" JSONB,
    "scheduleId" TEXT,
    "passStartedAt" TIMESTAMP(3),
    "lastPassAt" TIMESTAMP(3),
    "lastPassStatus" TEXT,
    "lastPassStats" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_proactive_pkey" PRIMARY KEY ("agentId")
);

-- CreateTable
CREATE TABLE "named_agent_findings" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "snoozedUntil" TIMESTAMP(3),
    "source" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL DEFAULT '',
    "dueAt" TIMESTAMP(3),
    "action" JSONB,
    "escalatedAt" TIMESTAMP(3),
    "seenCount" INTEGER NOT NULL DEFAULT 1,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_findings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "named_agent_proactive_ownerId_idx" ON "named_agent_proactive"("ownerId");

-- CreateIndex (the schedule firing finds its agent by the managed schedule's id)
CREATE INDEX "named_agent_proactive_scheduleId_idx" ON "named_agent_proactive"("scheduleId");

-- CreateIndex
CREATE UNIQUE INDEX "named_agent_findings_agentId_key_key" ON "named_agent_findings"("agentId", "key");

-- CreateIndex
CREATE INDEX "named_agent_findings_agentId_status_createdAt_idx" ON "named_agent_findings"("agentId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "named_agent_findings_ownerId_escalatedAt_idx" ON "named_agent_findings"("ownerId", "escalatedAt");

-- AddForeignKey
ALTER TABLE "named_agent_proactive" ADD CONSTRAINT "named_agent_proactive_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agent_findings" ADD CONSTRAINT "named_agent_findings_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
