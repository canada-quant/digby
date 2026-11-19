-- AGT-3 — Microsoft 365 (Graph) connector: one encrypted connection per user.
--
-- ADDITIVE ONLY: one NEW table. No existing table, column or row is touched.
--
-- Mirrors google_oauth_tokens: access and refresh tokens are stored AES-256-GCM
-- encrypted by the application (google/crypto.ts, GOOGLE_TOKEN_ENCRYPTION_KEY),
-- never in plaintext. "userId" is UNIQUE — one Microsoft connection per user in
-- this version; reconnecting updates the row in place. "scopes" holds the
-- granted delegated scopes; "disabledFeatures" is the user's own per-feature
-- off switch (mail / calendar / teams / files). Rows cascade with the user.
--
-- ROLLBACK: DROP TABLE "microsoft_oauth_tokens"; nothing else references it.

-- CreateTable
CREATE TABLE "microsoft_oauth_tokens" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "scopes" TEXT[],
    "email" TEXT,
    "displayName" TEXT,
    "disabledFeatures" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "microsoft_oauth_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "microsoft_oauth_tokens_userId_key" ON "microsoft_oauth_tokens"("userId");

-- AddForeignKey
ALTER TABLE "microsoft_oauth_tokens" ADD CONSTRAINT "microsoft_oauth_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
