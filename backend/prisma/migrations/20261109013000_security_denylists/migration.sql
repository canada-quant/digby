-- Durable security denylist (goal 6c5459d9, todo 055b00d4, 2026-11-09).
--
-- ADDITIVE ONLY: one new table, four indexes, no existing table touched. No
-- row is rewritten, no column is added to `users` (or any other live table),
-- nothing is dropped or renamed. A deploy of this migration against the
-- current production schema cannot fail on data, and the PREVIOUS build run
-- against the post-migration schema simply never selects the new table.
--
-- ── WHY A NEW TABLE AND NOT A COLUMN ON `users` ───────────────────────────
-- `users.isActive` / `deactivatedAt` (2026-11-08) already express "this
-- ACCOUNT is off". A denylist is a strictly wider concept, and two of its five
-- subject kinds have no user row at all:
--   • `cidr` — a network range, e.g. 203.0.113.0/24. No user, no tenant.
--   • `ip`   — a single address before any account exists (an unauthenticated
--     attacker hammering login), so it may never correspond to a `users` row.
--   • `guest` — a guest chat session id; guests have no User row by design.
--   • `email` — a normalized address we may ban BEFORE it can register, plus
--     addresses whose account was deleted (a ban must outlive the row).
-- A column on `users` could express none of these, and a separate
-- ip/cidr/email table would duplicate the expiry, revoke and audit logic four
-- times. ONE table with a `subjectType` discriminator keeps exactly one
-- expiry clock, one revoke path and one audited lifecycle.
--
-- ── WHY THE ACTIVE-UNIQUENESS IS A PARTIAL UNIQUE INDEX ───────────────────
-- Prisma cannot express `WHERE`, so this index lives only here (same
-- convention as `users_deactivatedAt_idx` and
-- `crossmodel_chats_archivedAt_idx`). It turns "at most ONE ACTIVE ban per
-- subject" into a DATABASE invariant instead of a check-then-insert race
-- between two admins clicking ban at the same instant — the loser of that
-- race gets a unique violation and reports "already banned", which is the
-- correct answer, rather than writing a second live row.
-- REVOKED rows are deliberately OUTSIDE the index, so the history of repeated
-- bans of the same subject accumulates instead of colliding.
--
-- ── ROLLBACK ──────────────────────────────────────────────────────────────
-- Behaviour-safe, and the order matters:
--   1. Roll back the CODE first (remove the enforcement middleware and the
--      admin endpoints). The previous build never reads this table, so the
--      table and its rows are simply inert — no 500s, no dead ban.
--   2. THEN run the SQL below. It drops only what this migration created.
--   3. Data loss is confined to PASSIVE RECORDS, but say it plainly: any ban
--      still in force disappears, and every revoked row (the "who banned and
--      who lifted it" history) is destroyed. Export first if an incident is
--      open:
--        COPY (SELECT * FROM security_denylists) TO '/tmp/denylist.csv' CSV HEADER;
--   4. If the SQL runs while the NEW build is still serving, every denylist
--      read throws — the service fails OPEN on a lookup error (documented in
--      security-denylist.service.ts), so the degradation is "bans stop being
--      enforced" plus a warn and a metric, never an instance-wide lockout.
--      Losing enforcement is the correct failure here, and it is the reason
--      the fail-open choice is safe to state.
--
-- Take the standard pre-deploy snapshot regardless; this table is small and
-- the dump cost is nil.

CREATE TABLE IF NOT EXISTS "security_denylists" (
    "id" TEXT NOT NULL,
    "subjectType" TEXT NOT NULL,
    "subjectValue" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "permanent" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedBy" TEXT,
    "revokeReason" TEXT,
    "evidence" JSONB,

    CONSTRAINT "security_denylists_pkey" PRIMARY KEY ("id")
);

-- The enforcement lookup: (subjectType, subjectValue) is what every request
-- path asks for. Not unique on its own — revoked rows accumulate.
CREATE INDEX IF NOT EXISTS "security_denylists_subjectType_subjectValue_idx"
    ON "security_denylists"("subjectType", "subjectValue");

-- AT MOST ONE ACTIVE BAN PER SUBJECT. See the header note: the WHERE clause is
-- the whole point, and Prisma cannot declare it.
CREATE UNIQUE INDEX IF NOT EXISTS "security_denylists_active_subject_idx"
    ON "security_denylists"("subjectType", "subjectValue")
    WHERE "revokedAt" IS NULL;

-- Expiry sweeps and "what is about to lapse" reads scan by clock.
CREATE INDEX IF NOT EXISTS "security_denylists_expiresAt_idx"
    ON "security_denylists"("expiresAt");

-- The admin list filters to live rows (revokedAt IS NULL) and the history view
-- filters to revoked ones; both ride this.
CREATE INDEX IF NOT EXISTS "security_denylists_revokedAt_idx"
    ON "security_denylists"("revokedAt");