-- Admin security controls — account deactivation provenance
-- (goal 6c5459d9, todo 9ce0c73a, 2026-11-08).
--
-- ADDITIVE ONLY, and nullable: three columns and one index. No row is
-- rewritten, no default is backfilled, nothing is dropped or renamed.
--
-- ── WHY ───────────────────────────────────────────────────────────────────
-- `users.isActive` already existed (and is already enforced at login and at
-- refresh), but on its own it could not answer who switched an account off,
-- why, or WHEN. "When" is the load-bearing one: access tokens are stateless
-- JWTs (prod JWT_EXPIRES_IN=7d), so deactivating a user without a timestamp to
-- anchor the existing password-change cutoff would leave another device's
-- access token working for up to a week after the lockout. With
-- `deactivatedAt` recorded, the deactivation path writes the same cutoff key
-- the change-password flow already uses and every older access token dies.
--
-- ── WHY nullable / no backfill ────────────────────────────────────────────
-- Every existing row is (mostly) active with no deactivation history, and
-- inventing one would be a guess presented as a fact. NULL is a first-class
-- state: `isActive=true, deactivatedAt=NULL` = never switched off, and the
-- rows that the Digby Kids parent path deactivates keep working exactly as
-- they do today (that path does not set these columns).
--
-- ── ROLLBACK ──────────────────────────────────────────────────────────────
-- Safe and lossless for behaviour: dropping the index and the three columns
-- returns the table to its prior shape, and the ONLY reader that degrades is
-- the admin UI's "why/who/when" display (the admin list falls back to
-- `isActive` alone). Take the standard pre-deploy snapshot first; the code
-- that writes these columns must be rolled back before the SQL, or the
-- previous build simply ignores them (it never selects them).

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "deactivatedAt"      TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deactivatedBy"      TEXT,
  ADD COLUMN IF NOT EXISTS "deactivationReason" TEXT;

-- Partial index: only the (rare) switched-off rows are indexed, so the admin
-- list and any future "is this account locked" lookup never scan the active
-- majority.
CREATE INDEX IF NOT EXISTS "users_deactivatedAt_idx"
  ON "users" ("deactivatedAt")
  WHERE "deactivatedAt" IS NOT NULL;
