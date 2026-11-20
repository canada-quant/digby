-- CHAT-14 — Live shared conversations: the chat OWNER invites other users of
-- the same Digby instance into one conversation as a PARTICIPANT (can send
-- messages, so can start the assistant) or a VIEWER (reads live, cannot send).
-- The read-only public share link (chat_share_links) is untouched.
--
-- ADDITIVE ONLY: two NEW tables. No existing table, column or row is changed
-- and nothing is backfilled: a chat with no chat_members rows is exactly an
-- unshared chat, and a chat with no chat_share_settings row has the defaults
-- (participants run on the shared-safe tool set).
--
-- chat_members.status is 'pending' until the invitee accepts; an invite grants
-- no access. Decline / leave / remove delete the row. Both foreign keys
-- cascade: a member row goes with the chat and with either account.
--
-- The bounds (25 members per chat, the role and status vocabularies) are
-- enforced by the API, not by CHECK constraints, so they can move without a
-- migration.
--
-- ROLLBACK: DROP TABLE "chat_share_settings"; DROP TABLE "chat_members";

-- CreateTable
CREATE TABLE "chat_members" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'participant',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "invitedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_share_settings" (
    "chatId" TEXT NOT NULL,
    "participantsUseOwnerTools" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_share_settings_pkey" PRIMARY KEY ("chatId")
);

-- CreateIndex
CREATE UNIQUE INDEX "chat_members_chatId_userId_key" ON "chat_members"("chatId", "userId");

-- CreateIndex
CREATE INDEX "chat_members_userId_status_idx" ON "chat_members"("userId", "status");

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "crossmodel_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_share_settings" ADD CONSTRAINT "chat_share_settings_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "crossmodel_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
