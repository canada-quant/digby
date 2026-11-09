/**
 * AUDIT RETENTION (Phase 3 Enterprise audit-log export, todo 39002154).
 *
 * ── THE RESOLUTION ORDER, AND WHY IT IS THIS WAY ────────────────────────────
 *
 *   per-tenant override  →  instance env  →  plan default
 *
 * Most specific wins. The tenant OWNER is the only party who knows their own
 * compliance window, so their explicit setting beats everything. The instance
 * operator (env) is the only party who can express a policy on a SELF-HOST
 * deployment, where plan tiers are largely cosmetic — so env beats the tier
 * default. The plan default is the answer when nobody has said anything, which
 * is the state of every existing tenant.
 *
 * ── WHY `NULL` IS NOT "KEEP FOREVER" ───────────────────────────────────────
 * A NULL `auditRetentionDays` means "no per-tenant opinion", not "retain
 * indefinitely". Indefinite retention is the wrong default for an append-only
 * table: it grows without bound, and the customer who never configured anything
 * is exactly the one who should get the safe standard window rather than an
 * accidental permanent archive. A tenant that genuinely needs forever gets an
 * explicit large value, which is a decision somebody made and can be shown to an
 * auditor — unlike an implicit one.
 *
 * ── THE ONE PLACE THAT MAY DELETE ──────────────────────────────────────────
 * `pruneExpiredAuditEvents` is the only code path in the product allowed to
 * remove an audit row, and it must set the `digby.audit_retention` GUC inside its
 * own transaction (the DB trigger refuses every other delete). That is why the
 * sweep is a separate, explicitly-scheduled job rather than an `onDelete` hook or
 * a clause sprinkled through the read routes.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';

/**
 * Plan-tier defaults, in DAYS.
 *
 * Chosen to be defensible rather than generous:
 *   - FREE 30  — enough to answer "what happened last month", which is the only
 *                question a free tenant asks;
 *   - TEAM 180 — half a year, the common contractual audit window;
 *   - ENTERPRISE 365 — a year, what a SOC 2 / ISO review typically samples.
 * A tenant with a longer statutory obligation sets the per-org override; we do
 * not guess at multi-year retention for anyone.
 */
export const DEFAULT_RETENTION_DAYS_BY_PLAN: Record<string, number> = {
  FREE: 30,
  TEAM: 180,
  ENTERPRISE: 365,
};

/** The floor. Below this the ledger stops being evidence of anything. */
export const MIN_RETENTION_DAYS = 1;
/**
 * The ceiling. Ten years — beyond this a customer should be exporting to their
 * own archive rather than asking this table to be a WORM store, and an unbounded
 * value would let one tenant's typo exhaust the instance.
 */
export const MAX_RETENTION_DAYS = 3650;

/** Env var an operator sets to override the plan default instance-wide. */
export const AUDIT_RETENTION_ENV = 'AUDIT_RETENTION_DAYS';

/**
 * Clamp a candidate to the allowed window. Returns null for a value that is not
 * a usable number at all, so the caller falls through to the next source instead
 * of silently retaining for 0 days (which would delete everything).
 */
export function clampRetentionDays(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.trim()) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n)) return null;
  const int = Math.floor(n);
  if (int < MIN_RETENTION_DAYS) return null;
  return Math.min(int, MAX_RETENTION_DAYS);
}

/** The instance-level override, or null when unset/invalid. */
export function envRetentionDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env[AUDIT_RETENTION_ENV];
  if (raw === undefined || raw === '') return null;
  return clampRetentionDays(raw);
}

/**
 * The effective retention window for one org, in days, and WHERE it came from.
 *
 * Returning the source as well is not decoration: the console shows an OWNER
 * "365 days (your workspace setting)" vs "365 days (Enterprise default)", and a
 * probe can assert the precedence chain instead of only the number.
 */
export interface RetentionResolution {
  days: number;
  source: 'org' | 'env' | 'plan';
}

export async function resolveRetention(
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RetentionResolution> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { auditRetentionDays: true, plan: true },
  });

  const orgDays = clampRetentionDays(org?.auditRetentionDays ?? null);
  if (orgDays !== null) return { days: orgDays, source: 'org' };

  const instanceDays = envRetentionDays(env);
  if (instanceDays !== null) return { days: instanceDays, source: 'env' };

  const plan = String(org?.plan ?? 'FREE');
  return {
    days: DEFAULT_RETENTION_DAYS_BY_PLAN[plan] ?? DEFAULT_RETENTION_DAYS_BY_PLAN.FREE,
    source: 'plan',
  };
}

export interface PruneResult {
  /** Rows removed, summed across every org processed. */
  deleted: number;
  /** How many tenants the sweep examined. */
  organizations: number;
  /** Per-org breakdown, for the probe/log to report honestly. */
  perOrg: Array<{ organizationId: string; days: number; source: string; deleted: number }>;
}

/**
 * Delete audit rows past their tenant's retention window.
 *
 * ── WHY THE CUTOFF IS COMPUTED PER ORG ─────────────────────────────────────
 * A single global cutoff would apply one tenant's window to another — the exact
 * "policy nobody consulted" defect this whole module exists to avoid. So each
 * tenant is pruned against its own resolved window, in its own transaction.
 *
 * ── WHY ONE TRANSACTION PER ORG (AND THE GUC) ──────────────────────────────
 * The trigger requires `digby.audit_retention = 'on'`, and `SET LOCAL` is
 * transaction-scoped. Wrapping each org's delete in its own transaction means
 * the flag exists only for the duration of that delete — it can never leak onto
 * a session and quietly authorise a delete from a request handler, and a failure
 * for one tenant cannot roll back or skew another's.
 *
 * Returns per-org counts so a caller (or the probe) can prove that ONLY expired
 * rows went and that the in-window rows survived.
 */
export async function pruneExpiredAuditEvents(options?: {
  /** Restrict to one tenant (the probe uses this). Omitted = every tenant. */
  organizationId?: string;
  /** Override "now" for a deterministic test. */
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<PruneResult> {
  const now = options?.now ?? new Date();
  const env = options?.env ?? process.env;

  const orgs = options?.organizationId
    ? [{ id: options.organizationId }]
    : // DERIVED FROM THE LEDGER, not from the org table. A deployment with 10k
      // orgs and one audit-heavy tenant must not open 10k transactions to prune
      // nothing, and the tenants worth examining are exactly those that have
      // rows. `groupBy` is the indexed read for this (organizationId is the
      // leading column of every audit index).
      (
        await prisma.auditEvent.groupBy({
          by: ['organizationId'],
          _count: { _all: true },
        })
      ).map((row) => ({ id: row.organizationId }));

  const perOrg: PruneResult['perOrg'] = [];
  let deleted = 0;

  for (const org of orgs) {
    const { days, source } = await resolveRetention(org.id, env);
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    const orgDeleted = await pruneOneOrg(org.id, cutoff);
    if (orgDeleted > 0) {
      logger.info('audit: retention pruned rows', {
        source: 'audit',
        organizationId: org.id,
        days,
        retentionSource: source,
        deleted: orgDeleted,
      });
    }
    deleted += orgDeleted;
    perOrg.push({ organizationId: org.id, days, source, deleted: orgDeleted });
  }

  return { deleted, organizations: perOrg.length, perOrg };
}

/**
 * The per-org delete, isolated so the GUC handling lives in exactly one place.
 *
 * `$executeRaw` rather than `deleteMany` on purpose: Prisma has no way to emit
 * `SET LOCAL`, so the sanctioned-delete flag and the delete must be issued
 * together inside one interactive transaction. Using the raw statement is what
 * keeps the ONLY authorised deletion path visible and greppable.
 */
export async function pruneOneOrg(organizationId: string, cutoff: Date): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // Scoped to this transaction. Cleared automatically on commit/rollback.
    await tx.$executeRawUnsafe(`SET LOCAL digby.audit_retention = 'on'`);
    // Parameterised: the cutoff is a Date and must never be string-concatenated.
    const result = await tx.$executeRawUnsafe(
      `DELETE FROM "audit_events" WHERE "organizationId" = $1 AND "occurredAt" < $2`,
      organizationId,
      cutoff,
    );
    return typeof result === 'number' ? result : 0;
  });
}