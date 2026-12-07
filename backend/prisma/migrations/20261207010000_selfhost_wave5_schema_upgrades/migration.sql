-- Self-hosted Digby Wave 5 schema upgrades
-- Additive, idempotent DDL (IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
-- Preserves all OSS tables/columns (workspace_targets, named_agent_meeting_settings.autoJoin, etc.).

-- 1. CrossModelChat: per-chat follow-up suggestions override & human activity stamp
ALTER TABLE "crossmodel_chats"
  ADD COLUMN IF NOT EXISTS "followUpsEnabled" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "lastHumanActivityAt" TIMESTAMP(3);

-- 2. ChatCodingState (coding_sessions): sandbox runtime selection
ALTER TABLE "coding_sessions"
  ADD COLUMN IF NOT EXISTS "sandboxRuntime" TEXT;

-- 3. AgentRun (agent_runs): worker boot id for restart-safe lease claims
ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "workerBootId" TEXT;

-- 4. ChatSchedule (coding_schedules): named routines, cronExpr, timezone, consecutive failure counter
ALTER TABLE "coding_schedules"
  ADD COLUMN IF NOT EXISTS "name" TEXT,
  ADD COLUMN IF NOT EXISTS "cronExpr" TEXT,
  ADD COLUMN IF NOT EXISTS "timezone" TEXT,
  ADD COLUMN IF NOT EXISTS "consecFailures" INTEGER NOT NULL DEFAULT 0;

-- 5. UserPreferences (user_preferences): follow-up suggestions default, large a11y targets, displayName
ALTER TABLE "user_preferences"
  ADD COLUMN IF NOT EXISTS "followUpSuggestionsEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "a11yLargeTargetsEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "displayName" TEXT NOT NULL DEFAULT '';

-- 6. SavedLogin (saved_logins): unattended login opt-in
ALTER TABLE "saved_logins"
  ADD COLUMN IF NOT EXISTS "allowUnattended" BOOLEAN NOT NULL DEFAULT false;

-- 7. OwnerQuestion (owner_questions): optional payload captured with prefix answers
ALTER TABLE "owner_questions"
  ADD COLUMN IF NOT EXISTS "answerPayload" TEXT;

-- 8. DriveWatch (drive_watches): renewal telemetry
ALTER TABLE "drive_watches"
  ADD COLUMN IF NOT EXISTS "lastRenewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "renewalFailedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "renewalError" TEXT;

-- 9. Meeting (meetings): announcement stamp, service instance pinning, graceful leave fields
ALTER TABLE "meetings"
  ADD COLUMN IF NOT EXISTS "announcedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "serviceInstance" TEXT,
  ADD COLUMN IF NOT EXISTS "leaveRequestedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "leaveReason" TEXT,
  ADD COLUMN IF NOT EXISTS "leaveMessage" TEXT,
  ADD COLUMN IF NOT EXISTS "leaveSentAt" TIMESTAMP(3);

-- 10. NamedAgentMeetingSettings (named_agent_meeting_settings): explicit enable toggle & stamp (keeps autoJoin)
ALTER TABLE "named_agent_meeting_settings"
  ADD COLUMN IF NOT EXISTS "enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "enabledAt" TIMESTAMP(3);

-- 11. PasswordResetToken (password_reset_tokens)
CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "password_reset_tokens_tokenHash_key" ON "password_reset_tokens"("tokenHash");
CREATE INDEX IF NOT EXISTS "password_reset_tokens_userId_idx" ON "password_reset_tokens"("userId");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'password_reset_tokens_userId_fkey') THEN
    ALTER TABLE "password_reset_tokens"
      ADD CONSTRAINT "password_reset_tokens_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 12. SkillLibraryHide (skill_library_hides)
CREATE TABLE IF NOT EXISTS "skill_library_hides" (
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "skill_library_hides_pkey" PRIMARY KEY ("userId", "name")
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'skill_library_hides_userId_fkey') THEN
    ALTER TABLE "skill_library_hides"
      ADD CONSTRAINT "skill_library_hides_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 13. MeetingChatPost (meeting_chat_posts)
CREATE TABLE IF NOT EXISTS "meeting_chat_posts" (
  "id" TEXT NOT NULL,
  "meetingId" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'answer',
  "text" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "error" TEXT,
  "postedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "meeting_chat_posts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "meeting_chat_posts_meetingId_status_idx" ON "meeting_chat_posts"("meetingId", "status");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'meeting_chat_posts_meetingId_fkey') THEN
    ALTER TABLE "meeting_chat_posts"
      ADD CONSTRAINT "meeting_chat_posts_meetingId_fkey"
      FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 14. Operational performance indexes
CREATE INDEX IF NOT EXISTS "crossmodel_messages_role_createdat_idx" ON "crossmodel_messages"("role", "createdAt");
