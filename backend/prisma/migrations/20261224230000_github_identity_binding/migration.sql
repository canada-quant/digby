-- Phase 2 consolidation: immutable GitHub identity & credential binding
-- Expand-first, rolling-deploy safe (additive nullable columns + non-unique index only).

ALTER TABLE "github_oauth_tokens"
  ADD COLUMN IF NOT EXISTS "githubUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "tokenKind" TEXT,
  ADD COLUMN IF NOT EXISTS "validatedFingerprint" TEXT,
  ADD COLUMN IF NOT EXISTS "lastValidatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "status" TEXT;

CREATE INDEX IF NOT EXISTS "github_oauth_tokens_userId_githubUserId_idx"
  ON "github_oauth_tokens" ("userId", "githubUserId");

ALTER TABLE "crossmodel_projects"
  ADD COLUMN IF NOT EXISTS "githubUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "githubCredentialId" TEXT,
  ADD COLUMN IF NOT EXISTS "githubRepoId" TEXT,
  ADD COLUMN IF NOT EXISTS "githubRepoOwnerId" TEXT;
