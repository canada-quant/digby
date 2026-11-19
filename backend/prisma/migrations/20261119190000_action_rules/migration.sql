-- SUP-1 — the user's own approval rules (Account → Approvals).
--
-- ADDITIVE ONLY: one NEW table and one NEW nullable column. No existing row is
-- rewritten and no existing column changes.
--
-- action_rules: one row = one rule owned by one user. scope is 'tool' |
-- 'category' | 'custom'; match is the tool name, the category id or the
-- plain-language condition; decision is 'allow' | 'ask' | 'handoff'. The unique
-- (userId, scope, match) index makes a second rule for the same category / tool
-- / text a 409 instead of a silent duplicate, and serves the per-user list read
-- (userId is its leading column). Rows cascade with the user.
--
-- pending_confirmations.triggeredBy: the human-readable rule that made a card
-- ask (a user rule, a custom rule, the admin policy or the content check).
-- NULL = the built-in confirmation, so every existing row reads exactly as
-- before.
--
-- The bounds (100 rules per user, 500-character conditions, 280-character
-- notes, the category and decision vocabularies) are enforced by the API, not
-- by CHECK constraints, so they can move without a migration.
--
-- ROLLBACK: DROP TABLE "action_rules";
--           ALTER TABLE "pending_confirmations" DROP COLUMN "triggeredBy";

-- CreateTable
CREATE TABLE "action_rules" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "match" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "action_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "action_rules_userId_scope_match_key" ON "action_rules"("userId", "scope", "match");

-- AddForeignKey
ALTER TABLE "action_rules" ADD CONSTRAINT "action_rules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "pending_confirmations" ADD COLUMN "triggeredBy" TEXT;
