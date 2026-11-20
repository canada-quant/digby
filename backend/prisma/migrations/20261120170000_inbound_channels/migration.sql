-- AGT-2 — inbound channels (Slack, Discord, WhatsApp, inbound email, iMessage).
--
-- ADDITIVE ONLY: four NEW tables. No existing row is rewritten and no existing
-- column changes.
--
-- inbound_channel_links: one external identity paired to one Digby user. The
-- unique (channel, externalUserId) index is the isolation invariant — an
-- external Slack/Discord/WhatsApp/email identity can never route into two
-- accounts. Rows cascade with the user.
--
-- inbound_channel_settings: the user's per-channel on/off, last inbound time
-- and (iMessage) the contact allowlist + group opt-in. One row per (user,
-- channel). No row = defaults (on for a paired identity; iMessage allows
-- nobody).
--
-- inbound_threads: one external thread → one Digby chat per user. chatId is a
-- SOFT reference (no FK): a deleted / archived / ghost chat is detected at
-- lookup and the thread is re-pointed at a new chat.
--
-- inbound_messages: the dedupe ledger (unique (channel, providerMessageId) —
-- a provider retry is a no-op) and the reply routing (replyTarget, no secrets).
-- No message text is stored.
--
-- ROLLBACK: DROP TABLE "inbound_messages"; DROP TABLE "inbound_threads";
--           DROP TABLE "inbound_channel_settings"; DROP TABLE "inbound_channel_links";

-- CreateTable
CREATE TABLE "inbound_channel_links" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalUserId" TEXT NOT NULL,
    "displayName" TEXT,
    "lastInboundAt" TIMESTAMP(3),
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inbound_channel_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_channel_settings" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "allowlist" JSONB,
    "allowGroups" BOOLEAN NOT NULL DEFAULT false,
    "lastInboundAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inbound_channel_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_threads" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalThreadId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "lastInboundAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inbound_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_messages" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "userId" TEXT,
    "chatId" TEXT,
    "status" TEXT NOT NULL,
    "replyTarget" JSONB,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "repliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inbound_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "inbound_channel_links_channel_externalUserId_key" ON "inbound_channel_links"("channel", "externalUserId");

-- CreateIndex
CREATE INDEX "inbound_channel_links_userId_idx" ON "inbound_channel_links"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_channel_settings_userId_channel_key" ON "inbound_channel_settings"("userId", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_threads_userId_channel_externalThreadId_key" ON "inbound_threads"("userId", "channel", "externalThreadId");

-- CreateIndex
CREATE INDEX "inbound_threads_chatId_idx" ON "inbound_threads"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "inbound_messages_channel_providerMessageId_key" ON "inbound_messages"("channel", "providerMessageId");

-- CreateIndex
CREATE INDEX "inbound_messages_userId_createdAt_idx" ON "inbound_messages"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "inbound_messages_createdAt_idx" ON "inbound_messages"("createdAt");

-- AddForeignKey
ALTER TABLE "inbound_channel_links" ADD CONSTRAINT "inbound_channel_links_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_channel_settings" ADD CONSTRAINT "inbound_channel_settings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_threads" ADD CONSTRAINT "inbound_threads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
