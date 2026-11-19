-- AGT-4 — browser-agent saved logins ("Save this login" on the private
-- credential form the chat shows at a login wall).
--
-- ADDITIVE ONLY: one NEW table. No existing table, column or row is touched.
--
-- One row = the sign-in one user chose to keep for one site origin. "secretEnc"
-- holds the password, AES-256-GCM encrypted by the application (the same helper
-- that encrypts stored API keys) and never returned by any API. The unique
-- (userId, origin) index makes a second save for the same site replace the
-- first, and serves the per-user list read (userId is its leading column).
-- Rows cascade with the user.
--
-- ROLLBACK: DROP TABLE "saved_logins"; nothing else references it.

-- CreateTable
CREATE TABLE "saved_logins" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "secretEnc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "saved_logins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "saved_logins_userId_origin_key" ON "saved_logins"("userId", "origin");

-- AddForeignKey
ALTER TABLE "saved_logins" ADD CONSTRAINT "saved_logins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
