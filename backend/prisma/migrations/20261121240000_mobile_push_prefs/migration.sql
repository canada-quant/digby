-- SUP-8 — mobile push preferences: what the mobile app's notifications may
-- carry and when (per agent: findings, decisions needing you, approvals,
-- finished hand-offs; account-wide quiet hours and "show previews").
--
-- ADDITIVE ONLY: one NEW table. No existing column or row is changed and
-- nothing is backfilled — a user with no row gets the defaults (every
-- category on, no quiet hours, previews off), which is what the backend sent
-- before this table existed.
--
-- mobile_push_prefs.userId → users.id cascades (preferences go with the
-- account). agentPrefs keys are agent ids held as JSON, deliberately not a
-- foreign key: the API prunes them to the caller's live agents on every write
-- (push/mobile-push.ts), and a stale key is inert.
--
-- ROLLBACK: DROP TABLE "mobile_push_prefs";

-- CreateTable
CREATE TABLE "mobile_push_prefs" (
    "userId" TEXT NOT NULL,
    "showPreviews" BOOLEAN NOT NULL DEFAULT false,
    "categories" JSONB,
    "agentPrefs" JSONB,
    "quietStartHour" INTEGER,
    "quietEndHour" INTEGER,
    "timeZone" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mobile_push_prefs_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "mobile_push_prefs" ADD CONSTRAINT "mobile_push_prefs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
