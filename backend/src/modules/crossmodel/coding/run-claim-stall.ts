/**
 * CLAIM-STALL detection — an alert for queued coding work that ages while no
 * worker claims anything.
 *
 * A dead claim consumer is invisible to every other signal: queued rows sit at
 * status='queued', attempts=0, startedAt=NULL, and since a claim that never
 * runs cannot fail, no error row is ever written. Box health does not read
 * agent_runs, and the attention watchdog reads a queued row as "the lane is
 * busy". So a fleet whose only executor is stopped reports itself healthy
 * until the executor comes back and the whole backlog is claimed in one burst.
 *
 * A stall exists when BOTH hold:
 *   1. a row the claim loop itself would SELECT (claimableRowsSql + the session
 *      mutex — the exact fragments claimNextRun runs) has been CLAIMABLE for
 *      longer than `ceilingMs` (see claimableSinceSql — its current wait, not
 *      its age), and
 *   2. NO claim landed inside that window (no RUN_QUEUE_WAIT row newer than
 *      `now - ceilingMs`; claimNextRun writes one on every first claim).
 *
 * Both halves are required, and that is the anti-false-positive argument: an
 * IDLE fleet has no claimable rows (1 fails); a BUSY fleet writes a
 * RUN_QUEUE_WAIT row on every pickup — including a requeue-then-reclaim
 * (requeueRunWithBackoff clears startedAt, so the next claim is a first claim
 * again) — so (2) fails. The session-mutex half of (1) keeps a row queued
 * behind a sibling's live lease from reading as a stall. What remains besides
 * a dead consumer is a saturated fleet (every slot held by long runs), which
 * the caller's message names as a capacity reading too.
 *
 * WAIT, NOT AGE: a RE-claim of an 'interrupted' or stale-'running' row writes
 * no RUN_QUEUE_WAIT row (only a first claim does), so measuring such a row
 * from its createdAt made a long run that a worker restart interrupted read
 * as a stall on the very next pass — hours "old", and the claims around it
 * invisible to (2). Each row is measured from when its current wait began.
 *
 * Pure against the DB surface it is handed, so tests never need a live client.
 */

import { Prisma } from '@prisma/client';
import prisma from '../../../config/database';
import { claimableRowsSql, sessionMutexSql } from './run-claim';

/**
 * When a claimable row's CURRENT wait began:
 *   - queued: its creation, or the lapse of a requeue backoff (leaseExpiresAt)
 *     — a first claim of it writes the RUN_QUEUE_WAIT row (2) reads. updatedAt
 *     is deliberately NOT used here, so a never-claimed backlog row that
 *     something keeps touching still ages from its creation;
 *   - interrupted / stale running: its last transition — updatedAt (every
 *     interrupt write goes through Prisma, which stamps it) or the lease that
 *     lapsed (leaseExpiresAt), whichever is later.
 * GREATEST ignores NULLs, so a missing lease falls back to the other columns.
 */
export function claimableSinceSql(): Prisma.Sql {
  return Prisma.sql`(CASE WHEN status = 'queued'
      THEN GREATEST("createdAt", "leaseExpiresAt")
      ELSE GREATEST("createdAt", "updatedAt", "leaseExpiresAt") END)`;
}

/**
 * A claimable row older than this, with no claim landed anywhere in the same
 * window, is a stall. The healthy claim path polls every few seconds, so 15 min
 * is hundreds of claim ticks: long enough that a deploy drain, a DB hiccup or a
 * burst of lock-contention requeues never trips it.
 */
export const CLAIM_STALL_CEILING_MS = 15 * 60 * 1000;

export interface ClaimStall {
  oldestRunId: string;
  oldestSessionId: string | null;
  /** How long that row has been CLAIMABLE — its current wait, not its age. */
  oldestAgeMs: number;
  claimable: number;
}

/** The DB surface detectClaimStall needs — the live prisma client satisfies it. */
export type ClaimStallDb = { $queryRaw: (query: any, ...values: any[]) => Promise<any> };

export async function detectClaimStall(
  opts: { now?: Date; ceilingMs?: number } = {},
  db: ClaimStallDb = prisma as unknown as ClaimStallDb,
): Promise<ClaimStall | null> {
  const now = opts.now ?? new Date();
  const ceiling = Number(opts.ceilingMs ?? CLAIM_STALL_CEILING_MS);
  if (!Number.isFinite(ceiling)) throw new Error('detectClaimStall: ceilingMs must be a number');
  const ceilingMs = Math.max(60_000, Math.floor(ceiling));
  const windowStart = new Date(now.getTime() - ceilingMs);

  // (1) The longest-WAITING row the claim loop would consume (its own
  // predicate, mutex included), measured from when its current wait began.
  // Tagged template so the Prisma.Sql fragments compose.
  const rows = (await db.$queryRaw`
    SELECT "id", "sessionId", "createdAt", ${claimableSinceSql()} AS "claimableSince" FROM "agent_runs"
    WHERE ${claimableRowsSql()} ${sessionMutexSql()}
    ORDER BY ${claimableSinceSql()} ASC
    LIMIT 1`) as Array<{ id: string; sessionId: string | null; createdAt: Date | string; claimableSince?: Date | string | null }>;
  const oldest = rows?.[0];
  if (!oldest) return null;
  const oldestAgeMs = now.getTime() - new Date(oldest.claimableSince ?? oldest.createdAt).getTime();
  if (!Number.isFinite(oldestAgeMs)) return null; // a malformed row never convicts
  if (oldestAgeMs <= ceilingMs) return null;

  // (2) Did ANY claim land inside the window?
  const recentClaim = (await db.$queryRaw`
    SELECT "id" FROM "loop_metrics"
    WHERE "kind" = 'run_queue_wait' AND "createdAt" >= ${windowStart}
    LIMIT 1`) as Array<{ id: string }>;
  if (Array.isArray(recentClaim) && recentClaim.length > 0) return null;

  const countRows = (await db.$queryRaw`
    SELECT COUNT(*)::int AS n FROM "agent_runs"
    WHERE ${claimableRowsSql()} ${sessionMutexSql()}`) as Array<{ n: bigint | number }>;

  return {
    oldestRunId: oldest.id,
    oldestSessionId: oldest.sessionId ?? null,
    oldestAgeMs,
    claimable: Number(countRows?.[0]?.n ?? 0),
  };
}
