/**
 * Coding schedules — the turn-continuation queue (queueContinuationRun and its requeue delays) and the machine-run /
 * schedule-firing deadline math, with the terminal-stop notice. Split out of schedule.service.ts (SEC-10,
 * 2026-11-20; a pure move); schedule.service.ts re-exports the public ones.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import type { RunInput } from './run-state';
import { machineFiringHeader } from '../chat-agent/machine-wake';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { extractTicketRefs, buildTerminalStopNotice, type ClosedTicketRef } from './terminal-stop';
import { appendInfraBlockerNotice } from './infra-blockers.service';
import { appendBatchTrainNotice } from './batch-train.service';
import { consumeCapSkipNotice, restoreCapSkipNotice } from './schedule-alarms';

/* ── Continuation fast-lane (audit roadmap #2) ────────────────────────────────
 * A finalizing run with unfinished plan steps used to schedule its own
 * follow-up as a `once` schedule at MIN_INTERVAL_SEC — a mandatory 15-minute
 * "continuation tax" whose wake arrived stale (the fire-time staleness guard
 * in fireScheduleTarget exists purely to clean up after it). The fast lane
 * requeues the continuation DIRECTLY as a new agent_runs row: machine-origin
 * input carrying the same [HARNESS CONTINUATION] prompt, claimable by the
 * worker after a short NOT-BEFORE (~45 s — riding leaseExpiresAt exactly like
 * run-claim's lock-contention requeue backoff, so no new column and no worker
 * change). No coding_schedules row is created, so a continuation consumes NO
 * schedule daily-cap token and never waits out the 15-minute floor. The legacy
 * once-schedule remains the explicit FALLBACK (run-executor logs the switch)
 * for a session that is somehow already busy.
 */
export const CONTINUATION_REQUEUE_DELAY_MS = 45_000; // "~15–60 s" — enough for the caller's finalize to land

/**
 * Provider-throttled continuation delay (ticket cffaa701, 2026-09-14): when the
 * finalizing run was KILLED by an exhausted provider transient lane (429/5xx),
 * re-firing its continuation at the usual ~45 s just re-enters the
 * still-limited rate window — the canlegal-bench loop that afternoon (six
 * worker deaths in ~1.5h) was exactly that: every wake re-died on the same
 * throttle. A throttled wake is delayed 3–5 min (base + 0–120 s jitter, so
 * concurrent throttled lanes don't re-fire in lockstep on the shared provider
 * bucket). Env override CONTINUATION_PROVIDER_THROTTLE_DELAY_MS sets an EXACT
 * delay in ms (tests/ops).
 */
export const PROVIDER_THROTTLE_REQUEUE_DELAY_MS = 180_000;
export function providerThrottleRequeueDelayMs(rand: () => number = Math.random): number {
  const raw = parseInt(process.env.CONTINUATION_PROVIDER_THROTTLE_DELAY_MS || '', 10);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return PROVIDER_THROTTLE_REQUEUE_DELAY_MS + Math.floor(rand() * 120_000);
}

export interface ContinuationQueueResult { ok: boolean; runId?: string; reason?: string }

/** audit 2026-10-06 T4-6: CONTINUATION_FRAMING_DISABLED=1 restores the "scheduled firing" header + "≥15 minutes old" sentence on fast-lane continuations. Read per call. */
export function continuationFramingDisabled(): boolean {
  return process.env.CONTINUATION_FRAMING_DISABLED === '1';
}

/**
 * True when a fast-lane continuation row is already waiting for this session —
 * the queued-row twin of run-executor's pending once-schedule dedupe (the same
 * stall guard, widened to both lanes). Fail-open to false: a read error lets
 * the caller fall through to the legacy schedule path rather than losing the
 * resumption.
 */
export async function hasQueuedContinuationRun(sessionId: string): Promise<boolean> {
  const n = await prisma.agentRun.count({
    where: { sessionId, status: 'queued', input: { path: ['message'], string_contains: '[HARNESS CONTINUATION' } },
  }).catch(() => 0);
  return n > 0;
}

/**
 * Queue a continuation follow-up DIRECTLY as an agent_runs row (audit #2).
 *
 * Busy gate (studied from run-state.queueAgentRun): the canonical queue path
 * gates on session status 'ready' — unusable here, because the FINALIZING run
 * still owns the session (status 'running') when this is called. The invariant
 * that matters is queueAgentRun's "exactly ONE claimable row per session": the
 * caller's own row is 'running' (terminal moments later, never claimable
 * again), so BUSY = any OTHER 'queued' row already waiting (e.g. a
 * lock-contention requeue of a colliding schedule firing). That case returns
 * { ok:false, reason:'busy' } so the caller falls back to the legacy
 * once-schedule path, whose sweeper-side busy re-arm + fire-time staleness
 * guard already handle a congested session.
 */
export async function queueContinuationRun(opts: {
  sessionId: string;
  userId: string;
  prompt: string;
  delayMs?: number;
  /** 2026-09-29 (transient-resume.ts): a provider-limit RESUME — skips the zero-unfinished obsolete check (no plan was ever written). */
  resume?: boolean;
  /** audit 2026-10-06 T4-6: the finalizing run this continues (else looked up: the session's running row). */
  previousRunId?: string;
}): Promise<ContinuationQueueResult> {
  const delayMs = opts.delayMs ?? CONTINUATION_REQUEUE_DELAY_MS;
  let skipped = 0;
  let spendSkipped = 0;
  try {
    const queued = await prisma.agentRun.findFirst({
      where: { sessionId: opts.sessionId, status: 'queued' },
      select: { id: true },
    });
    if (queued) return { ok: false, reason: 'busy' };
    // STOP MEANS STOP (2026-09-29, continuation-guard.ts): an ARCHIVED session
    // never gets a continuation. TERMINAL for the caller — never the legacy
    // once-schedule fallback. Fail-open read (not archived on error).
    {
      const { isSessionArchived } = await import('./continuation-guard');
      if (await isSessionArchived(opts.sessionId)) return { ok: false, reason: 'archived' };
    }
    // RECURRING-OWNER skip (CanLaw L8 / spark B14): when an enabled RECURRING
    // schedule owns this lane, its next firing resumes the plan anyway — a
    // separate continuation only fires into a completed board later (the 173
    // dead skipped:obsolete once-rows in prod were exactly this). The caller
    // must treat 'recurring_lane' as terminal (no legacy fallback).
    const recurringOwners = await prisma.chatSchedule.count({
      where: { sessionId: opts.sessionId, enabled: true, kind: 'recurring' },
    }).catch(() => 0);
    if (recurringOwners > 0) return { ok: false, reason: 'recurring_lane' };
    // OBSOLETE check (CanLaw L8): the slow lane re-reads the plan at FIRE time
    // (fireScheduleTarget) — the fast lane now checks at QUEUE time too: a
    // sibling run may have finished the steps between the caller's plan read
    // and this queue. A plan READ ERROR never skips (uncertainty must not
    // drop a real resumption — same doctrine as the fire-time guard).
    if (!opts.resume) try {
      const { getPlanStrict } = await import('./plan.service');
      const plan = await getPlanStrict(opts.sessionId).catch(() => undefined);
      if (plan !== undefined) {
        const unfinished = (plan?.steps ?? []).filter((st: any) => st.status === 'pending' || st.status === 'in_progress');
        if (unfinished.length === 0) return { ok: false, reason: 'obsolete' };
      }
    } catch { /* uncertainty never drops a resumption */ }
    // Cap-skip self-healing parity with startScheduledRun: the continuation IS
    // the session's next run start, so it consumes (and, on failure, restores)
    // any pending skipped-firings notice.
    skipped = await consumeCapSkipNotice(opts.sessionId).catch(() => 0);
    // Spend-skip parity (P7): same consume-or-restore contract as above.
    spendSkipped = await import('./spend-cap.service')
      .then((m) => m.consumeSpendCapSkipNotice(opts.sessionId))
      .catch(() => 0);
    // Terminal-stop parity (feedback 065caccb): the fast lane bypasses
    // fireScheduleTarget, so a continuation prompt naming a now-CLOSED ticket
    // would echo-re-audit it (lane e8b27fcd × 4 on done 7503189b). Decorate
    // here too — same advisory/fail-open doctrine.
    const decoratedPrompt0 = await appendTerminalStopNotice(opts.prompt, `continuation:${opts.sessionId.slice(0, 8)}`);
    // Infra-blocker advisory parity (feedback 2b45941b): the fast lane
    // bypasses fireScheduleTarget, so decorate here too.
    const decoratedPrompt1 = await appendInfraBlockerNotice(decoratedPrompt0, `continuation:${opts.sessionId.slice(0, 8)}`);
    // Batch-train advisory parity (T2c, todo 9c89ab21): same seam, same
    // doctrine — cache-only read, fail-open, advisory never a skip.
    const decoratedPrompt = await appendBatchTrainNotice(decoratedPrompt1, `continuation:${opts.sessionId.slice(0, 8)}`);
    // audit 2026-10-06 T4-6 (litellm.md F6): a continuation is framed as what
    // it is — "a harness continuation of run <id>", not "a scheduled firing of
    // a recurring/one-shot schedule" — and the count sentence drops the false
    // "≥15 minutes old" caveat (this lane queues ~45 s after the finalize).
    // The run id is the finalizing run (still 'running' at this moment).
    // Origin stays 'schedule' (the executor's machine classification is
    // unchanged); RunInput.continuationOf marks the row for telemetry/audits.
    // Kill switch CONTINUATION_FRAMING_DISABLED=1 restores the schedule framing.
    const ownFraming = !continuationFramingDisabled();
    let previousRunId: string | undefined;
    let framedPrompt = decoratedPrompt;
    if (ownFraming) {
      previousRunId = opts.previousRunId;
      if (!previousRunId) {
        try {
          const prev = await prisma.agentRun.findFirst({
            where: { sessionId: opts.sessionId, status: 'running' },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          });
          previousRunId = typeof prev?.id === 'string' ? prev.id : undefined;
        } catch { previousRunId = undefined; }
      }
      const { CONTINUATION_COUNT_CAPTURE_RE, continuationCountSentence } = await import('./plan.service');
      framedPrompt = decoratedPrompt.replace(CONTINUATION_COUNT_CAPTURE_RE, (_m: string, n: string) =>
        continuationCountSentence(Number(n), { queuedAtFinalize: true, previousRunId: previousRunId ?? null }));
    }
    // Machine-origin input — the same shape startScheduledRun queues for a
    // schedule firing (provenance header + origin 'schedule') — but NO
    // scheduleId: this is not a coding_schedules firing, so it must never feed
    // a schedule's provider-fail counter (RunInput.scheduleId doctrine) or the
    // schedule daily cap.
    const input: RunInput = {
      message: (ownFraming ? machineFiringHeader('continuation', { continuationOf: previousRunId ?? null }) : machineFiringHeader('schedule')) + framedPrompt,
      images: [],
      userId: opts.userId,
      origin: 'schedule',
      ...(ownFraming ? { continuationOf: previousRunId ?? 'unknown' } : {}),
      ...(skipped > 0 ? { capSkippedNotice: skipped } : {}),
      ...(spendSkipped > 0 ? { spendCapSkippedNotice: spendSkipped } : {}),
    };
    const row = await prisma.agentRun.create({
      data: {
        sessionId: opts.sessionId,
        status: 'queued',
        input: input as unknown as object,
        // NOT-BEFORE: run-claim's queued predicate skips the row until
        // leaseExpiresAt passes — the channel requeueRun already uses for its
        // lock-contention backoff.
        leaseExpiresAt: new Date(Date.now() + delayMs),
      },
      select: { id: true },
    });
    logger.info(`coding schedule: continuation fast-lane queued run ${row.id} for session ${opts.sessionId.slice(0, 8)} (not-before ~${Math.round(delayMs / 1000)}s)`);
    recordLoopMetric({ kind: LOOP_METRIC_KINDS.WAKE_DELIVERED, sessionId: opts.sessionId, runId: row.id, meta: { lane: 'continuation_fastlane' } });
    return { ok: true, runId: row.id };
  } catch (err: any) {
    if (skipped > 0) await restoreCapSkipNotice(opts.sessionId, skipped).catch(() => {});
    if (spendSkipped > 0) {
      await import('./spend-cap.service')
        .then((m) => m.restoreSpendCapSkipNotice(opts.sessionId, spendSkipped))
        .catch(() => {});
    }
    return { ok: false, reason: String(err?.message ?? err).slice(0, 200) };
  }
}

/* ── Machine-run wall-clock deadline (v1#33) ──────────────────────────────────
 * A wedged MACHINE coding run held its lane busy forever: the busy skip re-arms
 * the schedule +3 min, so the watchdog's overdue scan read the lane as healthy
 * while nothing had produced output for hours. Machine runs now get a SOFT
 * deadline the agent loop already understands (AgentProfile.runDeadlineMs —
 * past it, the next step is forced to be the last and the model must answer
 * honestly with work-so-far). User runs are untouched (no latency contract).
 */

/** Soft-deadline floor for machine coding runs. */
export const MACHINE_RUN_DEADLINE_FLOOR_MS = 20 * 60 * 1000;

/**
 * Soft deadline for one machine run on this chat:
 * max(20 min, 0.8 × the shortest ENABLED RECURRING interval on the chat) — a
 * run should finish inside its own cadence, with 20 min as the floor so short
 * cadences never strangle real work. null = no deadline (the DEFAULT since
 * 2026-09-11). A read hiccup degrades to the floor: uncertainty must not
 * return an unbounded run.
 *
 * Gate flip 2026-09-11 (owner: full steam): the machine-run soft deadline is
 * OFF by default — it truncated 11.3% of machine runs (516 tools-off collapses
 * on 113 runs, 76 Partial / 23 Failed) and never freed a lane, while wedges
 * are already bounded by maxSteps, per-call timeouts, lease reclaim and the
 * zombie stop — opt-in RUN_DEADLINE_ENABLED=1 restores enforcement (the old
 * RUN_DEADLINE_DISABLED kill-switch is retired). Chat/supervisor/cross-checker
 * profile deadlines in agent-profiles.ts are latency contracts and untouched.
 */
export async function computeMachineRunDeadlineMs(sessionId: string): Promise<number | null> {
  if (process.env.RUN_DEADLINE_ENABLED !== '1') return null;
  try {
    const rows = await prisma.chatSchedule.findMany({
      where: { sessionId, enabled: true, kind: 'recurring', intervalSec: { not: null } },
      select: { intervalSec: true },
    });
    const shortest = rows.reduce(
      (min: number, r: any) => (typeof r.intervalSec === 'number' && r.intervalSec > 0 && r.intervalSec < min ? r.intervalSec : min),
      Number.POSITIVE_INFINITY,
    );
    const fromInterval = Number.isFinite(shortest) ? Math.round(shortest * 1000 * 0.8) : 0;
    return Math.max(MACHINE_RUN_DEADLINE_FLOOR_MS, fromInterval);
  } catch {
    return MACHINE_RUN_DEADLINE_FLOOR_MS;
  }
}

/** Soft-deadline multiplier for a run FIRED BY a recurring machine schedule
 *  (finding B3, 2026-09-27): 3 × the schedule's interval. With the arm-time
 *  duration fit (interval ≥ the p50 run length at the default 1× multiplier)
 *  this is ≥ 3 × the lane's typical run, so it binds only on a genuinely
 *  wedged run. */
export const SCHEDULE_FIRING_DEADLINE_MULTIPLIER = 3;

/** max(20-min floor, 3 × intervalSec) in ms. Pure. */
export function scheduleFiringDeadlineMs(intervalSec: number): number {
  const fromInterval = Number.isFinite(intervalSec) && intervalSec > 0
    ? Math.round(intervalSec * 1000 * SCHEDULE_FIRING_DEADLINE_MULTIPLIER)
    : 0;
  return Math.max(MACHINE_RUN_DEADLINE_FLOOR_MS, fromInterval);
}

/**
 * Soft deadline for a run fired by a RECURRING machine/system schedule: 3 × its
 * interval, delivered through the same AgentProfile.runDeadlineMs seam as
 * v1#33 (past it the NEXT step is forced to be the last — tools off, the model
 * answers with work-so-far; never a kill, approval waits excluded). OPT-IN:
 * null unless SCHEDULE_DURATION_DEADLINE_ENABLED=1 — the 2026-09-11 gate flip
 * turned the machine-run deadline off because 0.8× cadence truncated 11.3% of
 * machine runs, and the owner's "full steam" rule stands. This variant is far
 * looser (3× the cadence, and the cadence itself now follows the run) and is
 * here for the owner to arm once the arm-time fit has re-spaced the fleet.
 * Owner-armed rows ('user' / legacy NULL promptSetBy) and one-shots never carry
 * it. Fail-open: any read error → null (no deadline).
 */
export async function computeScheduleFiringDeadlineMs(scheduleId: string | null | undefined): Promise<number | null> {
  if (process.env.SCHEDULE_DURATION_DEADLINE_ENABLED !== '1' || !scheduleId) return null;
  try {
    const row = await prisma.chatSchedule.findUnique({
      where: { id: scheduleId },
      select: { kind: true, intervalSec: true, promptSetBy: true },
    });
    if (!row || row.kind !== 'recurring') return null;
    if (row.promptSetBy !== 'machine' && row.promptSetBy !== 'system') return null;
    if (typeof row.intervalSec !== 'number' || row.intervalSec <= 0) return null;
    return scheduleFiringDeadlineMs(row.intervalSec);
  } catch {
    return null;
  }
}

/** Grace floor a RE-CLAIMED attempt keeps even when the run's durable clock is
 *  already past its budget — enough to wrap up honestly, never born expired. */
export const RECLAIM_DEADLINE_GRACE_MS = 3 * 60 * 1000;

/**
 * Deadline budget REMAINING for this attempt, anchored to the run's durable
 * first-claim startedAt (P0 L13 — preserved across re-claims). Deploy-churn
 * fix (2026-09-09 watcher jam): the soft deadline used to restart on every
 * worker re-claim, so back-to-back deploys kept a 15-min-cadence run alive
 * 90+ minutes while its lane busy-skipped 20 firings. Pure.
 */
export function remainingRunDeadlineMs(deadlineMs: number, startedAt: Date | null | undefined, now = Date.now()): number {
  const elapsed = startedAt ? Math.max(0, now - startedAt.getTime()) : 0;
  return Math.max(RECLAIM_DEADLINE_GRACE_MS, deadlineMs - elapsed);
}

/**
 * Terminal-stop contract (feedback 065caccb): machine lanes kept re-auditing
 * CLOSED ticket batches on later machine firings because the (days-old,
 * machine-authored) prompt still named the ticket and nothing in the wake said
 * the work was terminal (2026-09-15: two full re-audits of the done 6fac1460
 * batch on lane b92ef13f — one inside a DMG-watch firing whose brief even said
 * "stop quietly"; 4 echo continuations on done 7503189b on lane e8b27fcd).
 * Scan the fully-decorated prompt for ticket refs, resolve each against the
 * LIVE store, and append a [TERMINAL-STOP] block for every one already
 * status=done — a verified completion is terminal and the fired run must not
 * re-verify it. ADVISORY ONLY: never a skip (a watch's own OPEN criteria must
 * still run — the 20:18Z DMG-watch firing is the shape to preserve), and
 * fail-open (a lookup hiccup never drops a firing). Shared by BOTH machine-wake
 * seams — fireScheduleTarget (schedule firings + hook wakes) and
 * queueContinuationRun (the continuation fast lane, which bypasses
 * fireScheduleTarget — the e8b27fcd echo-continuation lane). The fb8b609f
 * staleness guards are the direct precedent; this generalizes them from plan
 * boards to ticket refs. Dynamic import of the resolver: feedback.service →
 * platform graph — a static edge from here would cycle.
 */
export async function appendTerminalStopNotice(prompt: string, label: string): Promise<string> {
  try {
    const refs = extractTicketRefs(prompt);
    if (!refs.length) return prompt;
    const { getFeedbackTicketById } = await import('../../crossmodel/feedback/feedback.service');
    const closedRefs: ClosedTicketRef[] = [];
    const seenTicketIds = new Set<string>();
    for (const ref of refs) {
      const res = await getFeedbackTicketById(ref).catch(() => null);
      if (res && res.ok && res.ticket?.status === 'done' && !seenTicketIds.has(res.ticket.id)) {
        seenTicketIds.add(res.ticket.id);
        closedRefs.push({
          id: res.ticket.id,
          title: res.ticket.title ?? null,
          updatedAt: res.ticket.updatedAt ?? null,
          adminNote: res.ticket.adminNote ?? null,
        });
      }
    }
    return closedRefs.length ? `${prompt}\n\n${buildTerminalStopNotice(closedRefs, new Date())}` : prompt;
  } catch (err: any) {
    logger.warn(`coding schedule: [TERMINAL-STOP] scan failed for ${label} (firing proceeds without it): ${err?.message ?? err}`);
    return prompt;
  }
}
