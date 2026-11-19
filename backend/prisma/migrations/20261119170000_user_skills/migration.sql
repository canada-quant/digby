-- ENG-6 — user-scope SKILL.md skills (Account → Skills).
--
-- ADDITIVE ONLY: one NEW table. No existing table, column or row is touched.
--
-- One row = one skill owned by one user: a name, a one-line description (the
-- only part the agent sees up front) and the Markdown body it loads on demand.
-- The unique (userId, name) index turns a second skill with the same name for
-- the same user into a 409 rather than a silent duplicate, and it also serves
-- the per-user list read (userId is its leading column, so no separate userId
-- index is needed). Rows cascade with the user.
--
-- The bounds (50 per user, the name pattern, description <= 1,024 chars, body
-- <= 64 KB) are enforced by the API, not by CHECK constraints, so they can move
-- without a migration.
--
-- ROLLBACK: DROP TABLE "user_skills"; nothing else references it.

-- CreateTable
CREATE TABLE "user_skills" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_skills_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_skills_userId_name_key" ON "user_skills"("userId", "name");

-- AddForeignKey
ALTER TABLE "user_skills" ADD CONSTRAINT "user_skills_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
