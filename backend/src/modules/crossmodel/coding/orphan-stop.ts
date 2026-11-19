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
  /** ticket 147b0052: durable first-claim stamp — NULL on a row no worker ever
   *  picked up, which is what separates "never claimed" from "requeued". */
  startedAt?: Date | string | null;
  /** ticket 147b0052: claim count (0 = never claimed). */
  attempts?: number | null;
  /** ticket 147b0052: queue-entry timestamp (the age anchor). */
  createdAt?: Date | string | null;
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
  /** ticket 147b0052: how long the row sat queued, on a queued-stop finalize. */
  queuedMs?: number;
  /**
   * ticket 147b0052 (ask c): steers that arrived while the row sat unclaimed and
   * had no consumer. Drained and SURFACED here rather than silently dropped —
   * and deliberately NOT re-queued as a follow-up run (steer-recovery.ts's
   * behaviour) because the caller just asked to stop this lane.
   */
  strandedSteers?: { count: number; text: string } | null;
  /**
   * ticket 147b0052: the caller must NOT write the cooperative cancel key when
   * the row is already terminal — a key nobody consumes outlives the stop
   * (EX 600) and would cancel an innocent FUTURE run of the session when a
   * worker finally claims it. Absent/false on a failed finalize (the caller
   * keeps the cooperative path).
   */
  cancelKeyNeeded?: boolean;
}

/**
 * How long a `queued` row may sit unclaimed before it stops reading as "the
 * agent is thinking" (ticket 147b0052, ask b). A healthy claim is near-instant
 * — the worker polls continuously and the sighting rows were picked up the
 * moment a worker was free — so a couple of minutes is already anomalous.
 * Deliberately small: this is a VISIBILITY threshold, never a kill.
 */
export const NEVER_CLAIMED_MIN_MS = 2 * 60_000;

/**
 * THE FINALISATION HALF (ticket 147b0052, 2026-11-13 fleet re-repro).
 *
 * Sightings: chat 21051d87 — `running:true`, `coding.status:'ready'`, plan null,
 * and `get_run_receipts` returning NO runs at all; `stop_run` at 01:49Z answered
 * `stopping:true` and thirteen minutes later the chat STILL read `running:true`.
 * That is a DIFFERENT shape from a never-claimed `queued` row: there is no
 * agent_runs row to cancel, so nothing in the row-cancel paths can heal it. The
 * `running:true` comes from `chat_coding_state.status` alone — a session flag
 * left `running` by a dispatch that died before any run row was written.
 *
 * A stop on such a session must NOT answer "it is idle, nothing was cancelled"
 * while every other surface reports `running:true` (that contradiction is what
 * cost three lanes). Heal the flag to 'ready' — but ONLY when no agent_runs row
 * of the session is still claimable (queued/running), so a genuine in-flight run
 * is never lied about.
 *
 * Best-effort, never throws. Returns what it healed (null = nothing to do).
 */
export async function healStuckSessionState(
  sessionId: string,
): Promise<{ healed: boolean; reason: string } | null> {
  try {
    const prisma = (await import('../../../config/database')).default;
    const state = await prisma.chatCodingState.findUnique({
      where: { id: sessionId }, select: { status: true },
    }).catch(() => null);
    if (!state || state.status !== 'running') return null;
    // A live/queued row legitimately keeps the satellite 'running'.
    // `interrupted` MUST be in this set: claimNextRun's claimable predicate is
    // `queued(not-before) OR status='interrupted' OR running(stale lease)` —
    // an interrupted row is claimable UNCONDITIONALLY (run-claim.ts), so a
    // resumable row pending here is work the fleet still owes. Counting only
    // queued/running would flip the flag to 'ready' and answer "it is idle"
    // beside a row a worker is about to resume — the exact false-idle this
    // module exists to prevent (review finding).
    const claimable = await prisma.agentRun.count({
      where: { sessionId, status: { in: ['queued', 'running', 'interrupted'] } },
    }).catch(() => 1);
    if (claimable > 0) return null;
    // TOCTOU guard (review finding): the count above and the write below are
    // separate statements, so a dispatch committing `ready`→`running` between
    // them could get its flag stomped back to 'ready' — letting the next queue
    // match 'ready' and start a SECOND concurrent run. The sibling healer
    // (coding-data.service.ts healOrphanedRunningSession) takes the run lock for
    // exactly this reason, and uses the STRICT read so a Redis hiccup fails
    // CLOSED instead of making a live session look unlocked. Same here: an
    // unknown lock state declines the heal rather than risking a double run.
    // The lock carries a 6-min TTL, so a genuinely dead dispatch's lock lapses
    // and the heal still fires — delayed, never deadlocked.
    const { isSessionRunLockedStrict } = await import('./session-run-lock');
    if (await isSessionRunLockedStrict(sessionId)) return null;
    const res = await prisma.chatCodingState.updateMany({
      where: { id: sessionId, status: 'running' },
      data: { status: 'ready', errorMessage: null },
    });
    if (!res?.count) return null;
    await (async () => {
      const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('../platform/loop-metrics.service');
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.STOP_QUEUED_FINALIZED,
        sessionId,
        meta: { seam: 'stuck-session-heal', queuedMs: 0 },
      });
    })().catch(() => {});
    return { healed: true, reason: 'coding state read running with no claimable run row' };
  } catch (err: any) {
    // Never throws into the stop tool — but a SILENT failure here degrades to
    // the old "it is idle" answer with no trace, which is the contradiction the
    // caller is trying to resolve (review finding). Log it.
    // Lazy import: this module deliberately carries no top-level logger (its
    // header explains why heavy modules ride lazy imports on the tool path).
    await import('../../../utils/logger')
      .then(({ default: log }) => log.warn(`healStuckSessionState: could not heal session ${sessionId}: ${String(err?.message ?? err).slice(0, 200)}`))
      .catch(() => {});
    return null;
  }
}

/**
 * Pure (ticket 147b0052, ask b): is this active row a `queued` row that NO
 * worker has ever claimed? `startedAt` is stamped once, on the first claim,
 * and preserved across re-claims (run-claim.ts P0 L13) — so a NULL one on a
 * still-queued row proves no executor ever picked it up. A requeued row (cold
 * retry, lock-contention backoff) carries its original stamp and answers false.
 */
export function isUnclaimedQueued(row: StopTargetRow | null | undefined): boolean {
  if (!row || row.status !== 'queued') return false;
  return ms(row.startedAt) === null;
}

/**
 * Pure (ticket 147b0052, ask b): age of an unclaimed queued row in ms, the
 * number that turns "running:true" into "queued, never claimed, 2 h 11 min".
 * Null for anything but a never-claimed queued row (nothing to report).
 */
export function queuedUnclaimedMs(row: StopTargetRow | null | undefined, now: number = Date.now()): number | null {
  if (!row || !isUnclaimedQueued(row)) return null;
  const created = ms(row.createdAt);
  if (created === null) return null;
  return Math.max(0, now - created);
}

/**
 * Finalize a stop on a `queued` row NO worker ever claimed (ticket 147b0052).
 *
 * THE DEFECT THIS CLOSES. `getActiveRunForSession` returns a `queued` row as
 * the active run, but `isStopOrphan` answers false for it — its 5c45b384
 * contract is a LAPSED LEASE — so the stop fell through to the cooperative
 * path: write `coding:session:cancel:<id>` (EX 600) and promise "finalizes at
 * its next cancel poll". The only consumer of that key is a live executor's
 * 2 s poll, and a never-claimed row has NO executor: nothing reads the key, it
 * expires after ten minutes, and the row stays `queued` — which chat-busy.ts
 * counts as busy, so every surface keeps reporting running:true (sighting: two
 * hours, two stop_run calls, three swallowed steers).
 *
 * THE FIX. A queued row has no executor by construction, so the stop writes
 * the DURABLE row directly, guarded on `status:'queued'` — a worker that
 * claims it in the same instant wins the race and this update matches nothing,
 * handing the row back to the cooperative path. The cancel key is then NOT
 * written (leaving it would kill the session's next legitimate run).
 *
 * Deliberately NOT age-gated: the operator (or supervisor) explicitly asked to
 * stop this lane, and "stop means stop" is the stronger contract — the age is
 * surfaced for diagnosis, never made a precondition for obeying a stop.
 *
 * Best-effort after the row write: a session/steer/metric failure never
 * un-finalizes it. Never throws.
 */
export async function finalizeUnclaimedStop(
  sessionId: string,
  runId: string,
  opts: { requestedBy?: string | null; reason?: string; seam?: string } = {},
): Promise<OrphanStopResult> {
  try {
    const prisma = (await import('../../../config/database')).default;
    const now = Date.now();
    const row = await prisma.agentRun
      .findUnique({ where: { id: runId }, select: { status: true, checkpoint: true, leaseExpiresAt: true, startedAt: true, createdAt: true } })
      .catch(() => null);
    // Re-check on the fresh read: a worker may have claimed (or finished) the
    // row between the caller's decision and this write.
    if (!row || row.status !== 'queued') return { finalized: false, cancelKeyNeeded: true };

    const queuedForMs = Math.max(0, now - (ms(row.createdAt) ?? now));
    const who = opts.requestedBy ? `chat ${String(opts.requestedBy).slice(0, 8)}` : 'a stop request';
    const mins = Math.round(queuedForMs / 60_000);
    const error = `cancelled by ${who}: this run was never claimed by any worker (it sat queued ${mins} min with no executor), so the stop was applied directly${opts.reason ? ` — ${String(opts.reason).slice(0, 120)}` : ''}`;

    const { trimTerminalCheckpoint } = await import('./run-state');
    const terminal = trimTerminalCheckpoint((row as any).checkpoint ?? null, 'cancelled');

    const res = await prisma.agentRun.updateMany({
      // The QUEUED status is the guard: a row a worker claimed is 'running'
      // and this write matches nothing — never clobber a live attempt.
      where: { id: runId, status: 'queued' },
      data: {
        status: 'cancelled',
        finishedAt: new Date(now),
        error: error.slice(0, 2000),
        ...(terminal ? { checkpoint: terminal as unknown as object } : { checkpoint: Prisma.DbNull }),
        leaseExpiresAt: null,
        workerId: null,
      },
    });
    if (!res?.count) return { finalized: false, cancelKeyNeeded: true };

    // ── best-effort follow-through (the row is already terminal) ──────────
    // Session heal ONLY when no other row of this session is still claimable:
    // a queued follow-up legitimately keeps the satellite 'running'.
    // `interrupted` counts for the same reason as in healStuckSessionState —
    // claimNextRun claims it UNCONDITIONALLY, so flipping to 'ready' beside a
    // resumable row is the false-idle this whole module exists to prevent.
    await (async () => {
      const other = await prisma.agentRun.count({
        where: { sessionId, id: { not: runId }, status: { in: ['queued', 'running', 'interrupted'] } },
      });
      if (other > 0) return;
      await prisma.chatCodingState.updateMany({
        where: { id: sessionId, status: 'running' },
        data: { status: 'ready', errorMessage: null },
      });
    })().catch(() => {});

    // STRANDED STEERS (ask c): a steer that arrived while the row sat queued
    // rode the Redis mailbox with no consumer. DRAIN it and surface the content
    // in the transcript/envelope, never silently drop it — but do NOT queue a
    // follow-up run the way steer-recovery.ts does: the operator just asked to
    // STOP this lane, and auto-restarting it would defeat the stop ("stop means
    // stop" outranks recovery). Reporting the drain is what "fail them visibly"
    // means here.
    let strandedSteers: { count: number; text: string } | null = null;
    await (async () => {
      const { drainSteerMessages } = await import('./session-run-lock');
      const drained = await drainSteerMessages(sessionId);
      const text = typeof drained?.text === 'string' ? drained.text : '';
      if (!text) return;
      strandedSteers = { count: (drained as any)?.entries?.length ?? 1, text: text.slice(0, 1500) };
    })().catch(() => {});

    await (async () => {
      const { appendAgentEvent, getMaxAgentEventSeq } = await import('./run-state');
      const seq = await getMaxAgentEventSeq(runId).catch(() => 0);
      // The stranded steer rides THIS durable transcript row, not only the tool
      // envelope: the REST Stop button's client reads just `{stopping}` and the
      // controller writes no note, so an envelope-only field would be drained,
      // returned into a discarded response body, and lost — the exact silent
      // swallow ask (c) exists to prevent. Recording it here gives BOTH stop
      // surfaces one durable place a human or agent can find the text.
      const stranded = strandedSteers as { count: number; text: string } | null;
      await appendAgentEvent(runId, seq + 1, 'error', {
        message: `Stopped: this run was never claimed by any worker (queued ${mins} min with no executor), so the stop request was applied directly — finalized 'cancelled'.`
          + (stranded
            ? ` ${stranded.count} steer(s) had queued behind it with no consumer and were drained; re-send them if that work is still wanted: "${stranded.text.slice(0, 1200)}"`
            : ''),
      });
    })().catch(() => {});

    await (async () => {
      const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('../platform/loop-metrics.service');
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.STOP_QUEUED_FINALIZED,
        sessionId,
        runId,
        meta: {
          seam: opts.seam ?? 'unknown',
          queuedMs: queuedForMs,
          ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
        },
      });
    })().catch(() => {});

    return { finalized: true, queuedMs: queuedForMs, cancelKeyNeeded: false, strandedSteers };
  } catch (err: any) {
    return { finalized: false, cancelKeyNeeded: true, error: String(err?.message ?? err).slice(0, 300) };
  }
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
    if (!res?.count) return { finalized: false, cancelKeyNeeded: true };

    // ── best-effort follow-through (the row is already terminal) ──────────
    // Session heal ONLY when no other row of this session is still claimable:
    // a queued follow-up legitimately keeps the satellite 'running', and
    // flipping it to 'ready' would lie to every status reader. `interrupted`
    // is claimable UNCONDITIONALLY (claimNextRun), so it counts here too.
    await (async () => {
      const other = await prisma.agentRun.count({
        where: { sessionId, id: { not: runId }, status: { in: ['queued', 'running', 'interrupted'] } },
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

    return { finalized: true, leaseExpiredMs: Math.max(0, now - leaseAt), cancelKeyNeeded: false };
  } catch (err: any) {
    return { finalized: false, cancelKeyNeeded: true, error: String(err?.message ?? err).slice(0, 300) };
  }
}