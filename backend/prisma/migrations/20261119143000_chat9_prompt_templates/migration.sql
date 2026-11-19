-- CHAT-9 — personal prompt library ("saved prompts", invoked as /commands in
-- the chat composer).
--
-- ADDITIVE ONLY: one NEW table. No existing table, column or row is touched.
--
-- One row = one saved prompt owned by one user. `command` is the slash slug
-- (stored without the leading "/"); the unique (userId, command) index is what
-- turns a second "/standup" for the same user into a 409 rather than a silent
-- duplicate, and it also serves the per-user list read (userId is its leading
-- column, so no separate userId index is needed). Rows cascade with the user.
--
-- The bounds (200 per user, name <= 80, body <= 20,000, the command pattern)
-- are enforced by the API, not by CHECK constraints, so they can move without
-- a migration.
--
-- ROLLBACK: DROP TABLE "prompt_templates"; nothing else references it.

-- CreateTable
CREATE TABLE "prompt_templates" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prompt_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "prompt_templates_userId_command_key" ON "prompt_templates"("userId", "command");

-- AddForeignKey
ALTER TABLE "prompt_templates" ADD CONSTRAINT "prompt_templates_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
