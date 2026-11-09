-- Phase 3 Enterprise audit-log export (todo 39002154).
--
-- ADDITIVE ONLY. Three new tables, one nullable column, and one trigger pair. No
-- existing column changes type or nullability, no existing row is read, rewritten
-- or dropped. Applying this to a live database locks no table for writes beyond
-- the CREATE TABLEs and the (metadata-only, NULL-defaulted) ADD COLUMN itself.

-- ── Per-tenant retention override ──────────────────────────────────────────
--
-- Retention is a POLICY, not a property of the export channel: it must apply to a
-- tenant that has no SIEM sink configured at all. Hence it lives on the org, not
-- on audit_sinks.
--
-- NULL = "no per-tenant policy", which is exactly right for every pre-existing
-- row and needs no backfill. The effective value resolves
--   org override → instance env (AUDIT_RETENTION_DAYS) → plan default
-- in audit-retention.ts. NULL is not "keep forever": the plan/env defaults are
-- what a tenant gets before it expresses a preference.
ALTER TABLE "organizations" ADD COLUMN "auditRetentionDays" INTEGER;

-- ── The append-only ledger ─────────────────────────────────────────────────
--
-- NO FOREIGN KEY TO organizations, deliberately, and this is the one place in the
-- schema where that is true. An audit trail must OUTLIVE the tenant it describes:
-- a cascading delete would let a tenant deletion (a bug, a support script, a
-- future "delete my workspace" feature) erase the evidence of what happened
-- inside it. The ledger is keyed BY organization id, never owned by the org row.
CREATE TABLE "audit_events" (
    "id" TEXT NOT NULL,
    -- The tenant this act belongs to. No FK — see above.
    "organizationId" TEXT NOT NULL,
    -- Stamped by the WRITER when supplied, so a delivery retry replays the
    -- original instant rather than the moment it was retried.
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Dotted taxonomy ("scim.token.minted"). A SIEM rule keys on this string, so
    -- it is a stable contract, not an implementation detail.
    "action" TEXT NOT NULL,
    -- auth | sso | scim | member | authz | billing | sink
    "category" TEXT NOT NULL,
    -- info | warn (refusal) | critical (privilege change)
    "severity" TEXT NOT NULL DEFAULT 'info',
    -- Soft references: an actor's account may be deleted, but the record that
    -- they changed a role must remain. No FK, same reason as organizationId.
    "actorUserId" TEXT,
    -- user | scim_token | system
    "actorType" TEXT NOT NULL DEFAULT 'user',
    -- Non-identifying machine label ("Okta production", "scim_ab12cd34…").
    -- NEVER a secret: sanitizeAuditDetail strips credential-shaped keys first.
    "actorLabel" TEXT,
    "targetType" TEXT,
    "targetId" TEXT,
    -- Content-free structured detail, sanitized on write.
    "detail" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- The two read shapes the export uses: a tenant's whole stream newest-first, and
-- a tenant's STREAM FILTERED BY CATEGORY/ACTION (what a SIEM rule and the console
-- filter both do). Both are covered by an (organizationId, …, occurredAt) prefix,
-- so neither needs a sort over the tenant's entire history.
CREATE INDEX "audit_events_organizationId_occurredAt_idx"
    ON "audit_events"("organizationId", "occurredAt");
CREATE INDEX "audit_events_organizationId_category_occurredAt_idx"
    ON "audit_events"("organizationId", "category", "occurredAt");
CREATE INDEX "audit_events_organizationId_action_occurredAt_idx"
    ON "audit_events"("organizationId", "action", "occurredAt");

-- ── APPEND-ONLY, ENFORCED BY THE DATABASE ──────────────────────────────────
--
-- "We never call update()" is a convention, and conventions lose to the first
-- script, migration, support query or ORM feature nobody predicted. An audit
-- trail whose rows can be edited is not evidence — it is a log, and the one
-- property a customer's auditor actually buys is that history cannot be rewritten.
-- So immutability is enforced HERE, below every caller including a future one:
-- UPDATE and DELETE on audit_events raise, and there is no application path that
-- can bypass it.
--
-- THE ONE SANCTIONED EXCEPTION IS RETENTION, and it is deliberately explicit
-- rather than implicit: the pruning job sets a transaction-local GUC
--   SET LOCAL digby.audit_retention = 'on';
-- inside the same transaction as its DELETE. That makes each retention delete
-- auditable in the code that performs it (grep finds the one place that sets the
-- flag), scoped to one transaction (no session-level leftover can widen it), and
-- impossible to do by accident from a route or a REPL.
--
-- WHY current_setting(..., true) AND NOT A ROLE: a superuser bypass would mean
-- the guarantee depends on every operator connecting as a non-superuser forever.
-- The GUC is checked the same way for everyone.
CREATE OR REPLACE FUNCTION audit_events_reject_mutation() RETURNS trigger AS $$
BEGIN
    IF current_setting('digby.audit_retention', true) = 'on' THEN
        -- The retention sweep. Only DELETE is legitimate in this mode: a row may
        -- EXPIRE, it may never be EDITED, so an UPDATE is refused even here.
        IF TG_OP = 'DELETE' THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION
            'audit_events is append-only: % is not permitted even in retention mode', TG_OP
            USING ERRCODE = 'restrict_violation';
    END IF;
    RAISE EXCEPTION
        'audit_events is append-only: % is not permitted (retention sets digby.audit_retention=on)', TG_OP
        USING ERRCODE = 'restrict_violation';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_events_no_update
    BEFORE UPDATE ON "audit_events"
    FOR EACH ROW EXECUTE FUNCTION audit_events_reject_mutation();

CREATE TRIGGER audit_events_no_delete
    BEFORE DELETE ON "audit_events"
    FOR EACH ROW EXECUTE FUNCTION audit_events_reject_mutation();

-- ── The tenant's SIEM/webhook sink ─────────────────────────────────────────
--
-- CONFIG, not evidence — so unlike the ledger this DOES cascade with its tenant.
-- At most one per org (the unique index), because "which endpoint do we deliver
-- to" must have exactly one answer.
CREATE TABLE "audit_sinks" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    -- AES-256-GCM sealed HMAC secret (AUDIT_SINK_SECRET_KEY). A database read
    -- cannot mint a signature a customer's receiver would accept, and no route
    -- returns it — same posture as the SSO client secret.
    "secretCiphertext" TEXT NOT NULL,
    -- First 8 chars of sha256(secret): lets both sides confirm they hold the same
    -- secret without either revealing it.
    "secretHint" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    -- 'org' = configured through the API by an OWNER (editable, deletable).
    -- 'env' = materialized from AUDIT_SINK_URL/AUDIT_SINK_SECRET for a self-host
    -- instance that has no console configured sink (read-only through the API —
    -- the env IS its source of truth, and letting a route edit or delete it would
    -- silently desync config from reality).
    "source" TEXT NOT NULL DEFAULT 'org',
    -- Consecutive failures drive the backoff window, so a dead receiver is
    -- retried with escalating delay instead of hammered.
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "disabledUntil" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastFailureAt" TIMESTAMP(3),
    "lastError" TEXT,
    -- Soft reference: the sink outlives the admin who configured it.
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audit_sinks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "audit_sinks_organizationId_key" ON "audit_sinks"("organizationId");

ALTER TABLE "audit_sinks" ADD CONSTRAINT "audit_sinks_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- ── One queued delivery per event × sink ───────────────────────────────────
--
-- Enqueued IN THE SAME TRANSACTION as the event when a sink exists, so "the
-- ledger says it happened" and "the customer was told" cannot drift apart: both
-- rows exist or neither does. With no sink configured nothing is enqueued —
-- which is what makes the export module INERT by default.
CREATE TABLE "audit_deliveries" (
    "id" TEXT NOT NULL,
    "sinkId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    -- Denormalized so the dispatcher filters/troubleshoots without a join.
    "organizationId" TEXT NOT NULL,
    -- The EXACT body that was signed and sent, snapshotted at enqueue. A retry
    -- replays what was committed; it never re-renders a payload that could come
    -- out different and make the receiver's copy disagree with the ledger.
    "payload" JSONB NOT NULL,
    -- pending | delivered | failed (terminal after MAX_ATTEMPTS)
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_deliveries_pkey" PRIMARY KEY ("id")
);

-- The dispatcher's only query: due rows in the pending state, oldest first.
CREATE INDEX "audit_deliveries_status_nextAttemptAt_idx"
    ON "audit_deliveries"("status", "nextAttemptAt");
CREATE INDEX "audit_deliveries_organizationId_idx"
    ON "audit_deliveries"("organizationId");

-- Cascade here is CORRECT, unlike the ledger: a queued outbound copy of an event
-- has no evidentiary value on its own, and deleting the sink must retire its
-- backlog rather than leave rows pointing at nothing.
ALTER TABLE "audit_deliveries" ADD CONSTRAINT "audit_deliveries_sinkId_fkey"
    FOREIGN KEY ("sinkId") REFERENCES "audit_sinks"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Cascade on event deletion matters too: the retention sweep removes expired
-- events, and their delivered/queued copies must go with them.
ALTER TABLE "audit_deliveries" ADD CONSTRAINT "audit_deliveries_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "audit_events"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;