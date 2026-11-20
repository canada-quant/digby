-- CHAT-15 — Notes: the user's own markdown notes (the Notes workspace), their
-- revision history, and the chats they are attached to.
--
-- ADDITIVE ONLY: three NEW tables. No existing column or row is changed and
-- nothing is backfilled.
--
-- notes.userId → users.id cascades (notes go with the account).
-- note_revisions.noteId → notes.id cascades (the history goes with the note).
-- note_chat_attachments cascades with BOTH the note and the chat: deleting a
-- chat removes the link, never the note. notes.createdInChatId and
-- notes.createdByAgentId, and note_revisions.chatId, are deliberately soft
-- references (provenance that must outlive the chat / agent).
--
-- The bounds (title <= 200, body <= 100,000 characters, 12 tags, 2,000 notes
-- per user, the newest 50 revisions per note, 5 notes attached per chat) are
-- enforced by the API (notes/note-limits.ts), not by CHECK constraints, so
-- they can move without a migration.
--
-- ROLLBACK: DROP TABLE "note_chat_attachments"; DROP TABLE "note_revisions";
--           DROP TABLE "notes";

-- CreateTable
CREATE TABLE "notes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "folder" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdVia" TEXT NOT NULL DEFAULT 'user',
    "createdInChatId" TEXT,
    "createdByAgentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "note_revisions" (
    "id" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "chatId" TEXT,
    "summary" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "note_chat_attachments" (
    "id" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "note_chat_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notes_userId_archivedAt_updatedAt_idx" ON "notes"("userId", "archivedAt", "updatedAt");

-- CreateIndex
CREATE INDEX "notes_userId_createdByAgentId_idx" ON "notes"("userId", "createdByAgentId");

-- CreateIndex
CREATE UNIQUE INDEX "note_revisions_noteId_version_key" ON "note_revisions"("noteId", "version");

-- CreateIndex
CREATE INDEX "note_chat_attachments_chatId_idx" ON "note_chat_attachments"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "note_chat_attachments_noteId_chatId_key" ON "note_chat_attachments"("noteId", "chatId");

-- AddForeignKey
ALTER TABLE "notes" ADD CONSTRAINT "notes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "note_chat_attachments" ADD CONSTRAINT "note_chat_attachments_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "note_chat_attachments" ADD CONSTRAINT "note_chat_attachments_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "crossmodel_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
