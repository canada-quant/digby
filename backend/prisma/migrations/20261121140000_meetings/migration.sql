-- SUP-4 — Meetings: a named agent joins a Google Meet, Zoom or Microsoft
-- Teams meeting as a guest (through the hosted browser service), takes notes
-- from the platform's live captions and text chat, answers questions put to it
-- in the meeting chat, tracks action items and decisions, and posts a summary
-- to its home conversation.
--
-- ADDITIVE ONLY: three NEW tables. No existing table, column or row is changed
-- and nothing is backfilled.
--
--   meetings                       one row per meeting an agent was sent to
--                                  (now, or by its calendar opt-in). `url` is
--                                  the join link, stored for the join itself and
--                                  never logged; `urlRedacted` is the log-safe
--                                  form (tokens and passcodes stripped). The
--                                  (agentId, calendarEventKey) unique key makes
--                                  calendar auto-join idempotent per event.
--   meeting_transcript_lines       who said (or typed) what, when; cascades with
--                                  its meeting. Retention is the
--                                  MEETINGS_TRANSCRIPT_RETENTION_DAYS sweep.
--   named_agent_meeting_settings   an agent's meeting settings (auto-join opt-in
--                                  and filters, the meeting-safe tool set's
--                                  opt-ins), keyed by agent id. Deliberately its
--                                  own table: named_agents.channelBindings is
--                                  not used.
--
-- meetings and named_agent_meeting_settings cascade with their agent (agents
-- are archived, never hard-deleted by the app, so this fires only when the
-- account goes); meetings.chatId and ownerId are soft references.
--
-- ROLLBACK: DROP TABLE "meeting_transcript_lines"; DROP TABLE "meetings";
--           DROP TABLE "named_agent_meeting_settings";

-- CreateTable
CREATE TABLE "meetings" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "chatId" TEXT,
    "platform" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "urlRedacted" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL DEFAULT 'manual',
    "calendarEventKey" TEXT,
    "scheduledStart" TIMESTAMP(3),
    "state" TEXT NOT NULL DEFAULT 'joining',
    "endReason" TEXT,
    "error" TEXT,
    "participants" JSONB,
    "actionItems" JSONB,
    "decisions" JSONB,
    "segmentNotes" JSONB,
    "summary" TEXT,
    "summaryPostedAt" TIMESTAMP(3),
    "transcriptLineCount" INTEGER NOT NULL DEFAULT 0,
    "extractedThrough" INTEGER NOT NULL DEFAULT 0,
    "checkpointThrough" INTEGER NOT NULL DEFAULT 0,
    "eventCursor" INTEGER NOT NULL DEFAULT 0,
    "answersCount" INTEGER NOT NULL DEFAULT 0,
    "captionsSource" TEXT NOT NULL DEFAULT 'captions',
    "pumpOwner" TEXT,
    "pumpLeaseUntil" TIMESTAMP(3),
    "joinedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_transcript_lines" (
    "id" TEXT NOT NULL,
    "meetingId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "speaker" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'captions',
    "spokenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_transcript_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "named_agent_meeting_settings" (
    "agentId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "autoJoin" BOOLEAN NOT NULL DEFAULT false,
    "leadMinutes" INTEGER NOT NULL DEFAULT 1,
    "onlyIfOrganizer" BOOLEAN NOT NULL DEFAULT false,
    "onlyWithExternal" BOOLEAN NOT NULL DEFAULT false,
    "keyword" TEXT NOT NULL DEFAULT '',
    "answerQuestions" BOOLEAN NOT NULL DEFAULT true,
    "postSummaryInMeeting" BOOLEAN NOT NULL DEFAULT false,
    "emailSummary" BOOLEAN NOT NULL DEFAULT false,
    "allowConnectors" BOOLEAN NOT NULL DEFAULT false,
    "allowOwnerMemory" BOOLEAN NOT NULL DEFAULT false,
    "audioFallback" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "named_agent_meeting_settings_pkey" PRIMARY KEY ("agentId")
);

-- CreateIndex
CREATE INDEX "meetings_ownerId_createdAt_idx" ON "meetings"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "meetings_agentId_createdAt_idx" ON "meetings"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "meetings_state_idx" ON "meetings"("state");

-- CreateIndex
CREATE UNIQUE INDEX "meetings_agentId_calendarEventKey_key" ON "meetings"("agentId", "calendarEventKey");

-- CreateIndex
CREATE INDEX "meeting_transcript_lines_meetingId_spokenAt_idx" ON "meeting_transcript_lines"("meetingId", "spokenAt");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_transcript_lines_meetingId_seq_key" ON "meeting_transcript_lines"("meetingId", "seq");

-- CreateIndex
CREATE INDEX "named_agent_meeting_settings_ownerId_idx" ON "named_agent_meeting_settings"("ownerId");

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_transcript_lines" ADD CONSTRAINT "meeting_transcript_lines_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "named_agent_meeting_settings" ADD CONSTRAINT "named_agent_meeting_settings_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "named_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

