-- SUP-7 — Telephony: phone calls and text messages through a provider that
-- sells Canadian numbers (Twilio or Telnyx), answered by a named agent or a
-- person's own Digby. Docs: docs/TELEPHONY.md.
--
-- ADDITIVE ONLY: ten NEW tables. No existing table, column or row is changed
-- and nothing is backfilled. Owner, agent and org ids are SOFT references (no
-- foreign key to users or named_agents), so this migration touches no table
-- another change owns.
--
--   telephony_numbers               numbers that already exist in the provider
--                                   account, registered by an admin by E.164 and
--                                   assigned to an agent or a person's own line.
--   telephony_line_settings         per line: allowed callers / texters, the
--                                   greeting, voicemail, the unknown-sender
--                                   policy and the requester-turn widening.
--   telephony_verified_phones       a person's own phone, verified by an SMS code.
--   telephony_phone_verifications   a verification in progress (code HASHED).
--   telephony_opt_outs              numbers that texted STOP: every send blocked.
--   telephony_calls                 call records (status, duration, cost
--                                   estimate). No audio column: audio is never
--                                   stored.
--   telephony_transcript_lines      call transcripts; cascade with their call;
--                                   TELEPHONY_TRANSCRIPT_RETENTION_DAYS sweep.
--   telephony_messages              text messages (the body is cleared by the
--                                   same retention sweep; metadata stays).
--   telephony_threads               the chat a line keeps per remote number (the
--                                   owner's texts on a person's line; each allowed
--                                   texter / caller, which runs phone-safe).
--   telephony_settings              one row: monthly caps per person / per org,
--                                   the country allowlist, price overrides.
--
-- ROLLBACK: DROP TABLE "telephony_transcript_lines"; DROP TABLE "telephony_calls";
--           DROP TABLE "telephony_messages"; DROP TABLE "telephony_numbers";
--           DROP TABLE "telephony_line_settings"; DROP TABLE "telephony_verified_phones";
--           DROP TABLE "telephony_phone_verifications"; DROP TABLE "telephony_opt_outs";
--           DROP TABLE "telephony_settings"; DROP TABLE "telephony_threads";

-- CreateTable
CREATE TABLE "telephony_numbers" (
    "id" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerNumberId" TEXT,
    "label" TEXT NOT NULL DEFAULT '',
    "assignedKind" TEXT,
    "assignedAgentId" TEXT,
    "assignedUserId" TEXT,
    "assignedById" TEXT,
    "assignedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_numbers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_line_settings" (
    "lineKey" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "agentId" TEXT,
    "allowedCallers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allowedTexters" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "greeting" TEXT NOT NULL DEFAULT '',
    "voicemailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "unknownSenderPolicy" TEXT NOT NULL DEFAULT 'ignore',
    "allowConnectors" BOOLEAN NOT NULL DEFAULT false,
    "allowOwnerMemory" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_line_settings_pkey" PRIMARY KEY ("lineKey")
);

-- CreateTable
CREATE TABLE "telephony_verified_phones" (
    "userId" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_verified_phones_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "telephony_phone_verifications" (
    "userId" TEXT NOT NULL,
    "e164" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sends" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_phone_verifications_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "telephony_opt_outs" (
    "e164" TEXT NOT NULL,
    "keyword" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'keyword',
    "numberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telephony_opt_outs_pkey" PRIMARY KEY ("e164")
);

-- CreateTable
CREATE TABLE "telephony_calls" (
    "id" TEXT NOT NULL,
    "numberId" TEXT,
    "provider" TEXT NOT NULL,
    "providerCallId" TEXT,
    "direction" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "agentId" TEXT,
    "orgId" TEXT,
    "chatId" TEXT,
    "remoteE164" TEXT NOT NULL,
    "callerKind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ringing',
    "mode" TEXT NOT NULL DEFAULT 'agent',
    "endReason" TEXT,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "durationSec" INTEGER NOT NULL DEFAULT 0,
    "costEstimateMicros" INTEGER NOT NULL DEFAULT 0,
    "confirmationId" TEXT,
    "openingText" TEXT,
    "voicemailState" TEXT,
    "voicemailRef" TEXT,
    "voicemailAttempts" INTEGER NOT NULL DEFAULT 0,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "transcriptPurgedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_transcript_lines" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "speaker" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "spokenAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telephony_transcript_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_messages" (
    "id" TEXT NOT NULL,
    "numberId" TEXT,
    "provider" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "direction" TEXT NOT NULL,
    "ownerId" TEXT,
    "agentId" TEXT,
    "orgId" TEXT,
    "chatId" TEXT,
    "remoteE164" TEXT NOT NULL,
    "senderKind" TEXT,
    "status" TEXT NOT NULL,
    "body" TEXT,
    "segments" INTEGER NOT NULL DEFAULT 1,
    "costEstimateMicros" INTEGER NOT NULL DEFAULT 0,
    "keyword" TEXT,
    "confirmationId" TEXT,
    "replyToId" TEXT,
    "error" TEXT,
    "bodyPurgedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_threads" (
    "id" TEXT NOT NULL,
    "lineKey" TEXT NOT NULL,
    "remoteE164" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "agentId" TEXT,
    "chatId" TEXT NOT NULL,
    "lastAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telephony_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telephony_settings" (
    "id" TEXT NOT NULL DEFAULT 'instance',
    "userMonthlyMinutes" INTEGER NOT NULL DEFAULT 300,
    "userMonthlySms" INTEGER NOT NULL DEFAULT 500,
    "orgMonthlyMinutes" INTEGER,
    "orgMonthlySms" INTEGER,
    "countryAllowlist" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pricePerMinuteMicros" INTEGER,
    "pricePerSmsMicros" INTEGER,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telephony_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "telephony_numbers_e164_key" ON "telephony_numbers"("e164");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_numbers_assignedAgentId_key" ON "telephony_numbers"("assignedAgentId");

-- CreateIndex
CREATE INDEX "telephony_numbers_assignedUserId_idx" ON "telephony_numbers"("assignedUserId");

-- CreateIndex
CREATE INDEX "telephony_line_settings_ownerId_idx" ON "telephony_line_settings"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_verified_phones_e164_key" ON "telephony_verified_phones"("e164");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_calls_providerCallId_key" ON "telephony_calls"("providerCallId");

-- CreateIndex
CREATE INDEX "telephony_calls_ownerId_createdAt_idx" ON "telephony_calls"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_calls_agentId_createdAt_idx" ON "telephony_calls"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_calls_orgId_createdAt_idx" ON "telephony_calls"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_calls_remoteE164_idx" ON "telephony_calls"("remoteE164");

-- CreateIndex
CREATE INDEX "telephony_calls_voicemailState_idx" ON "telephony_calls"("voicemailState");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_transcript_lines_callId_seq_key" ON "telephony_transcript_lines"("callId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_messages_providerMessageId_key" ON "telephony_messages"("providerMessageId");

-- CreateIndex
CREATE INDEX "telephony_messages_ownerId_createdAt_idx" ON "telephony_messages"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_messages_agentId_createdAt_idx" ON "telephony_messages"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_messages_orgId_createdAt_idx" ON "telephony_messages"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "telephony_messages_remoteE164_direction_idx" ON "telephony_messages"("remoteE164", "direction");

-- CreateIndex
CREATE INDEX "telephony_threads_chatId_idx" ON "telephony_threads"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "telephony_threads_lineKey_remoteE164_kind_key" ON "telephony_threads"("lineKey", "remoteE164", "kind");

-- AddForeignKey
ALTER TABLE "telephony_transcript_lines" ADD CONSTRAINT "telephony_transcript_lines_callId_fkey" FOREIGN KEY ("callId") REFERENCES "telephony_calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

