-- CHAT-11 — Assistants: user-built bundles of instructions, starter prompts,
-- knowledge (references to the owner's knowledge-base documents), an optional
-- tool-group narrowing and an admin-only model, shareable with users and
-- groups and publishable to the workspace's org gallery.
--
-- ADDITIVE ONLY: two NEW tables and one NEW nullable column (plus its index and
-- foreign key) on crossmodel_chats. No existing column or row is changed and
-- nothing is backfilled: every existing chat reads assistantId = NULL, which is
-- exactly a normal chat.
--
-- crossmodel_chats.assistantId → assistants.id is ON DELETE SET NULL: deleting
-- an assistant leaves the chats that used it as normal chats (their transcripts
-- untouched). assistant_shares rows cascade with their assistant and with the
-- user they were shared to. groupId (a scim_groups row) and the assistants'
-- organizationId / modelSetById are deliberately soft references.
--
-- The bounds (name <= 80, description <= 300, instructions <= 8,000, 4
-- starters, 20 knowledge items, 50 assistants per user) are enforced by the
-- API, not by CHECK constraints, so they can move without a migration.
--
-- ROLLBACK: ALTER TABLE "crossmodel_chats" DROP COLUMN "assistantId";
--           DROP TABLE "assistant_shares"; DROP TABLE "assistants";

-- CreateTable
CREATE TABLE "assistants" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "emoji" TEXT,
    "instructions" TEXT NOT NULL DEFAULT '',
    "starters" TEXT[],
    "knowledgeDocumentIds" TEXT[],
    "toolGroups" JSONB,
    "model" TEXT,
    "modelSetById" TEXT,
    "visibility" TEXT NOT NULL DEFAULT 'private',
    "organizationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_shares" (
    "id" TEXT NOT NULL,
    "assistantId" TEXT NOT NULL,
    "userId" TEXT,
    "groupId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_shares_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "crossmodel_chats" ADD COLUMN "assistantId" TEXT;

-- CreateIndex
CREATE INDEX "assistants_ownerId_idx" ON "assistants"("ownerId");

-- CreateIndex
CREATE INDEX "assistants_visibility_organizationId_idx" ON "assistants"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "assistant_shares_userId_idx" ON "assistant_shares"("userId");

-- CreateIndex
CREATE INDEX "assistant_shares_groupId_idx" ON "assistant_shares"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_shares_assistantId_userId_key" ON "assistant_shares"("assistantId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_shares_assistantId_groupId_key" ON "assistant_shares"("assistantId", "groupId");

-- CreateIndex
CREATE INDEX "crossmodel_chats_assistantId_idx" ON "crossmodel_chats"("assistantId");

-- AddForeignKey
ALTER TABLE "assistants" ADD CONSTRAINT "assistants_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_shares" ADD CONSTRAINT "assistant_shares_assistantId_fkey" FOREIGN KEY ("assistantId") REFERENCES "assistants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_shares" ADD CONSTRAINT "assistant_shares_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crossmodel_chats" ADD CONSTRAINT "crossmodel_chats_assistantId_fkey" FOREIGN KEY ("assistantId") REFERENCES "assistants"("id") ON DELETE SET NULL ON UPDATE CASCADE;
