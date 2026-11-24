-- Tickets survive account deletion.
--
-- user_feature_requests."userId" referenced users with ON DELETE CASCADE, so
-- deleting an account (self-service deletion or an admin purge) also deleted
-- every ticket that account had filed. A ticket is the framework's work
-- record — what broke, who picked it up, how it was closed — not personal data
-- of the person who filed it. The personal data lives in "users", and that row
-- is exactly what an account deletion removes.
--
-- With ON DELETE SET NULL the ticket stays and its "userId" becomes NULL. The
-- column has been nullable since 20260729000000_add_agent_feedback_fields
-- (anonymous agent runs file tickets with no user), so every reader already
-- handles a ticket without a filer; ticket reads stay limited to admins and
-- the filer, and a deleted filer has no account left to read with.
--
-- Additive and reversible: only what happens to the ticket when its filer's
-- row is deleted changes. No existing row is modified and the foreign key
-- still enforces integrity for every live user.

-- DropForeignKey
ALTER TABLE "user_feature_requests" DROP CONSTRAINT "user_feature_requests_userId_fkey";

-- AddForeignKey
ALTER TABLE "user_feature_requests" ADD CONSTRAINT "user_feature_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
