/**
 * STOP MEANS STOP — the fallback writer for a stop no executor can hear
 * (ticket 5c45b384, 2026-11-09).
 *
 * THE DEFECT. `stop_run` (platform/control-tools.ts) and the REST Stop button
 * (coding-stream.controller.ts stopRun) request a coding cancel by writing ONE
 * Redis key (`coding:session:cancel:<sessionId>`, session-run-lock.ts) and
 * answer `{stopping:true}`. The ONLY consumer of that key is the live
 * executor's 2 s poll (run-executor.ts cancelPoll), and the only writer of
 * `status:'cancelled'` for a `running` row is that executor's `finally` block.
 * Both surfaces therefore perform ZERO durable writes: when the row's executor
 * is GONE (worker SIGKILLed, container replaced by a blue-green deploy, OOM),
 * nothing is left to consume the key, it expires (EX 600), and the row keeps
 * reading `status:'running'`, `finishedAt:null` forever. Observed: Schooltime
 * lane fa1ba237 — stop requested 21:43Z, re-requested 22:00Z (same
 * `{stopping:true}` envelope promising finalization "≤ 2 s"), still running
 * with its last step at 21:37Z after two bounded waits (30 s + 60 s).
 *
 * WHY THE CLAIM LOOP DOESN'T SAVE IT. A `running` row is only re-claimable once
 * its lease lapses (`LEASE_MS` = 6 min, run-state.ts); if a worker with a free
 * slot claims it the FRESH attempt consumes the stale cancel key — cancelling
 * an innocent new run instead of finalizing the orphan — and if no worker ever
 * claims it (session mutex, concurrency, admission deferral) the row simply
 * sits there. `reconcileOrphanedRuns` covers it only at a WEB BOOT and writes
 * 'interrupted' without `finishedAt`, never the 'cancelled' the caller was
 * promised.
 *
 * THE FIX. Before leaving a cancel key behind, the stop path reads the active
 * row's LEASE — the one signal only a live executor can renew (its 2.5 min
 * heartbeat/checkpoint interval pushes `leaseExpiresAt` 6 min out, so a live
 * run's lease is ALWAYS in the future). A lapsed lease proves no executor is
 * left to poll, so the row is finalized 'cancelled' DIRECTLY, under the same
 * predicate the claim SQL trusts (`status='running' AND leaseExpiresAt < now`)
 * — the update is atomic, so a run whose executor beat the read re-claims the
 * row first and this writer returns `finalized:false`, never a false stop.
 * The cancel key is then NOT written (leaving it would only kill the session's
 * next legitimate run).
 *
 * FAIL-CLOSED: an unprovable row (no lease at all) is never finalized from
 * here — uncertainty must not end a run (continuation-guard doctrine). Real
 * `running` rows always carry a lease: every claim stamps one (run-claim.ts)
 * and every heartbeat renews it.
 *
 * Heavy modules ride lazy imports: control-tools.ts imports this module
 * statically-ish from a tool path whose unit tests mock prisma/redis out, and
 * a top-level `config/database` import would drag env validation into them.
 */

import { Prisma } from '@prisma/client';

/** The row facts a stop decision needs (selected by getActiveRunForSession). */
export interface StopTargetRow {
  id: string;
  status: string;
  leaseExpiresAt?: Date | string | null;
  heartbeatAt?: Date | string | null;
}

function ms(v: unknown): number | null {
  if (!v) return null;
  const t = v instanceof Date ? v.getTime() : new Date(String(v)).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Pure: does this active row belong to NO live executor? True only for a
 * `running` row whose lease has LAPSED — the executor renews a 6-min lease
 * every 2.5 min, so a past lease cannot belong to a process still polling for
 * the cancel. Anything else (queued, already terminal, unknown lease) answers
 * false: the caller keeps the cooperative path and states an honest pending.
 */
export function isStopOrphan(row: StopTargetRow | null | undefined, now: number = Date.now()): boolean {
  if (!row || row.status !== 'running') return false;
  const lease = ms(row.leaseExpiresAt);
  return lease !== null && lease <= now;
}

/** What the fallback writer did, for the caller's honest envelope. */
export interface OrphanStopResult {
  finalized: boolean;
  /** ms since the lease lapsed at finalize time (telemetry/diagnosis only). */
  leaseExpiredMs?: number;
  error?: string;
}

/**
 * Finalize a stop-orphaned `running` row 'cancelled' and heal its session.
 * The write is guarded on `status='running' AND leaseExpiresAt < now` so it can
 * never clobber a run a live executor or a fresh claim owns. Best-effort after
 * that: a session/event/metric failure never un-finalizes the row.
 * Never throws.
 */
export async function finalizeStoppedOrphan(
  sessionId: string,
  runId: string,
  opts: { requestedBy?: string | null; reason?: string; seam?: string } = {},
): Promise<OrphanStopResult> {
  try {
    const prisma = (await import('../../../config/database')).default;
    const now = Date.now();
    const row = await prisma.agentRun
      .findUnique({ where: { id: runId }, select: { status: true, checkpoint: true, leaseExpiresAt: true } })
      .catch(() => null);
    // Re-check on the fresh read: between the caller's decision and this write
    // the row may have finished, or been re-claimed with a NEW live lease.
    if (!row || row.status !== 'running') return { finalized: false };
    const leaseAt = ms(row.leaseExpiresAt);
    if (leaseAt === null || leaseAt > now) return { finalized: false };

    const { trimTerminalCheckpoint } = await import('./run-state');
    const terminal = trimTerminalCheckpoint(row.checkpoint ?? null, 'cancelled');
    const who = opts.requestedBy ? `chat ${String(opts.requestedBy).slice(0, 8)}` : 'a stop request';
    const error = `cancelled by ${who}: no executor was running this row (its lease lapsed ${new Date(leaseAt).toISOString()}), so the stop was applied directly${opts.reason ? ` — ${String(opts.reason).slice(0, 120)}` : ''}`;

    const res = await prisma.agentRun.updateMany({
      where: { id: runId, status: 'running', leaseExpiresAt: { lt: new Date(now) } },
      data: {
        status: 'cancelled',
        finishedAt: new Date(now),
        error: error.slice(0, 2000),
        ...(terminal ? { checkpoint: terminal as unknown as object } : { checkpoint: Prisma.DbNull }),
        leaseExpiresAt: null,
        workerId: null,
      },
    });
    // A live executor/claim won the race — it owns the row and the cooperative
    // key (or its own claim-time guard) will end it. NEVER report a stop here.
    if (!res?.count) return { finalized: false };

    // ── best-effort follow-through (the row is already terminal) ──────────
    // Session heal ONLY when no other row of this session is still claimable:
    // a queued follow-up legitimately keeps the satellite 'running', and
    // flipping it to 'ready' would lie to every status reader.
    await (async () => {
      const other = await prisma.agentRun.count({
        where: { sessionId, id: { not: runId }, status: { in: ['queued', 'running'] } },
      });
      if (other > 0) return;
      await prisma.chatCodingState.updateMany({
        where: { id: sessionId, status: 'running' },
        data: { status: 'ready', errorMessage: null }, // 911b6c45: never leave a stale error beside 'ready'
      });
    })().catch(() => {});

    // Transcript note: a lane reading its own history must see WHY it ended,
    // exactly as the executor's claim-time cancel paths write one.
    await (async () => {
      const { appendAgentEvent, getMaxAgentEventSeq } = await import('./run-state');
      const seq = await getMaxAgentEventSeq(runId).catch(() => 0);
      await appendAgentEvent(runId, seq + 1, 'error', {
        message: `Stopped: no executor was left running this run (its lease lapsed at ${new Date(leaseAt).toISOString()}), so the stop request was applied directly — finalized 'cancelled'.`,
      });
    })().catch(() => {});

    await (async () => {
      const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('../platform/loop-metrics.service');
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.STOP_ORPHAN_FINALIZED,
        sessionId,
        runId,
        meta: {
          seam: opts.seam ?? 'unknown',
          leaseExpiredMs: Math.max(0, now - leaseAt),
          ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
        },
      });
    })().catch(() => {});

    return { finalized: true, leaseExpiredMs: Math.max(0, now - leaseAt) };
  } catch (err: any) {
    return { finalized: false, error: String(err?.message ?? err).slice(0, 300) };
  }
}