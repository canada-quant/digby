/**
 * Coding schedules — the due-row sweeper: the tick (with its deadline and the terminal-row GC), the per-row
 * processing (claim, cadence reconcile, renewal, firing), the busy-skip alarm ladder, fire-now and the sweeper
 * start. Module state (the timer, the in-flight flag, the tick generation, the GC clock) lives only here. Split out
 * of schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts re-exports the public ones.
 */

import prisma from '../../../config/database';
import { nextCronOccurrence } from './cron-next';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { recordDelegationTask } from '../platform/delegation-tasks'; // build 2026-10-08 D-1 (SHADOW ledger)
import {
  decide, decisionMode, decisionThreshold, recordDecisionOutcome, stashDecision, reconstructDecision,
  type DecisionStash,
} from '../platform/decision-gate';
import { classifySweepPrompt } from '../platform/sweep-doctrine-rebuild';
import { preTriageSweepFiring, sweepSkipStatus, SWEEP_TRIAGE_QUESTION } from '../platform/sweep-triage';
// agent-decisions 2026-09-27: the per-target supervisor turn pre-triage (sweep origin).
import {
  preTriageSupervisorTurn, supervisorTurnNoopActive, supervisorTurnNoopConsulted, consecutiveTurnNoopSkips,
  turnNoopSkipStatus, closeUnstartedTurnNoop, withSiblingStash, loadSweepPendingInputs,
  type TurnNoopPendingInput,
} from '../platform/supervisor-turn-noop';
// audit 2026-10-08 W6-2: the deterministic material-change gate (stock sweeps on supervisor chats).
import { closeStashesForGateSkip, materialGateForSweep, recordMaterialGateAgreement, type MaterialGateResult } from '../platform/supervisor-wake-ledger';
import { SCHEDULE_STATUS_NO_MATERIAL_CHANGE, SCHEDULE_STATUS_PROGRESS_SELF_DRIVING } from '../platform/wake-material-rule';
import { CHARTER_DONE_LAST_STATUS } from './allcomplete-charter';
import { preGateParkedFiring, BUSY_REARM_MIN, FIRING_SUPERSEDED_QUESTION, SUPERSEDED_SKIP_STATUS, supersededAskEligibleAtSite, closeUnstartedSupersededStash, type FiringSupersededResult } from './firing-superseded-gate';
// wake-cadence (2026-09-27 tt-rd audit): steer dedupe + delta header, adaptive
// cadence stretch, stock-sweep floor + backoff, [SCHEDULE STATE] renewal
// clause, prompt lint, busy re-arm backoff — pure leaf, every piece kill-switched.
import {
  adaptiveCadenceOwnerRowsEnabled, cadenceStretchFor, cadenceStretchStatus, medianMs, CADENCE_STRETCH_SAMPLE,
  sweepBackoffFor, scheduleNoopStreak, PROJECT_SWEEP_INTERVAL_SEC as STOCK_PROJECT_SWEEP_INTERVAL_SEC,
  busyRearmDelayMs, type CadenceStretch, type SweepBackoff,
} from './schedule-cadence';
// Open-ended block escalation (todo 27c215d6): a lane monitor whose firings
// keep reporting the SAME no-end-date blocker backs off instead of re-reporting.
import {
  BLOCK_STREAK_TRIGGER, BLOCK_STREAK_SCAN, blockStreakCount, blockStreakBackoffFor, blockStreakBackoffDisabled,
  blockStreakCardsEnabled, mergeCadenceInterval, type BlockStreakBackoff,
} from './block-escalation';
import { DORMANT_LAST_STATUS, evaluateScheduleDormancy } from './dormancy-gate.service';
import { extractScheduleTodoRefs, decideOwnerBlockedSchedule } from './owner-blocked-schedule';
// One-shot CHAIN governance (finding B1, 2026-09-27): a machine `once` arm from
// a schedule firing on its own chat is a chain link; ≥3 links in 24h ⇒ the
// recurring controls apply.
import { evaluateDueOnceChain } from './schedule-once-chain';
import { parseStoredDeltaGate, evaluateDeltaGate, type DeltaGate } from './delta-gate.service';
import { evaluateMissedRuns, recordMissedRunLedgerEntry } from './schedule-resilience';
import { isRetiring } from './retiring';
// Supervisor OFF switch (owner 2026-09-26): a firing on a switched-off
// supervisor chat is skipped at the sweeper (before triage / caps) and
// refused by fireScheduleTarget as the backstop for every other caller.
import {
  supervisorWakeSkipById, SUPERVISOR_SWITCH_SKIPPED_STATUS, SUPERVISOR_SWITCH_SKIP_REASON,
  SUPERVISOR_SWITCH_ONCE_REARM_MS,
} from '../platform/supervisor-switch';
import { MAX_LIFETIME_MS, scheduleNearCapCause } from './schedule-near-cap';
import { archivedTargetRetireDisabled, ARCHIVED_SCHEDULE_LAST_STATUS, recordArchivedTargetRetire } from '../platform/archived-target-retire';
import { maybeRenewOnExhaustion, queueStoppedScheduleAlertSafe, emitScheduleNearCap } from './schedule-renewal';
import type { RenewRefusal } from './schedule-renewal';
import {
  notifyScheduleTerminalOnce, notifyDormancyParkOnce, claimCapWindowGate, CAP_EVENT_GATE_FALLBACK_TTL_SEC,
  dailyCapExceeded, notifyDailyCapOnce, refundDailyCapToken,
} from './schedule-caps';
import {
  emitScheduleDisabled, MIN_INTERVAL_SEC, namedAgentScheduleHold, NAMED_AGENT_PAUSED_SKIPPED_STATUS,
  NAMED_AGENT_PAUSED_SKIP_REASON, emitHookEventSafe, SWEEP_INTERVAL_MS,
} from './schedule-core';
import { foldDuplicateSweepsAtFire, rememberArchivePausedSchedules } from './schedule-crud';
import { recordCapSkip, resetDeltaGateErrorStreak, recordDeltaGateErrorStreak } from './schedule-alarms';
import { deltaMaterialLastRunOutcome, fireScheduleTarget } from './schedule-fire';

const GC_INTERVAL_MS = 60 * 60 * 1000;                 // run GC at most hourly
const TERMINAL_ROW_TTL_MS = 30 * 24 * 60 * 60 * 1000;  // keep terminal rows 30 days (audit trail of what fired and why it stopped)
let lastGcAt = 0;

/**
 * Delete terminal (disabled) rows whose last activity is older than the TTL —
 * they otherwise accumulate forever (65+ dead rows observed on one fleet, and
 * listSchedules' take:50 then silently truncates LIVE history). The table has no
 * updatedAt, so "last activity" = lastFiredAt when present else createdAt; BOTH
 * createdAt and lastFiredAt must be older than the cutoff. Called hourly from the
 * sweeper; deleteMany is idempotent, so blue-green instances race harmlessly.
 */
export async function gcTerminalSchedules(olderThanMs = TERMINAL_ROW_TTL_MS): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const res = await prisma.chatSchedule.deleteMany({
    where: { enabled: false, createdAt: { lt: cutoff }, OR: [{ lastFiredAt: null }, { lastFiredAt: { lt: cutoff } }] },
  }).catch(() => ({ count: 0 }));
  if (res.count > 0) logger.info(`coding schedule GC: deleted ${res.count} terminal row(s) idle >${Math.round(olderThanMs / 86_400_000)}d`);
  return res.count;
}

// ── Sweeper ────────────────────────────────────────────────────────────────────
let sweeperTimer: ReturnType<typeof setInterval> | null = null;
let sweeping = false;

/* ── Busy-skip alarm escalation (v1#33 follow-up) ─────────────────────────────
 * The original alarm fired only at strict busySkips === 3 and never again — one
 * prod lane reached 75 consecutive skips in silence. The alarm now fires on
 * threshold CROSSINGS: 3, 10, then every 25 (25, 50, 75, …).
 * Gate flip 2026-09-11 (owner: full steam): a crossing logs a line instead
 * of an attention_needed hook wake — opt-in BUSY_SKIP_ALARM_HOOK=1 restores the hook,
 * and only from the BUSY_SKIP_ALARM_ESCALATE (≥10) crossing. The
 * schedule_busy_skip metric + busySkips column (the zombie watchdog's inputs)
 * are untouched. */
export const BUSY_SKIP_ALARM_FIRST = 3;
export const BUSY_SKIP_ALARM_ESCALATE = 10;
export const BUSY_SKIP_ALARM_REPEAT_EVERY = 25;

/**
 * Escalation level for a busy-skip count: 0 below 3, 1 at 3–9, 2 at 10–24,
 * then 2 + floor(n/25). The sweeper alarms when one increment RAISES the level
 * (level(n) > level(n-1)) — derived from the persisted count alone, so a
 * swallowed skip-write or a crashed emit can delay a crossing but never skip a
 * level (the next threshold still fires). Pure — exported for tests.
 */
export function busySkipAlarmLevel(n: number): number {
  if (!Number.isFinite(n) || n < BUSY_SKIP_ALARM_FIRST) return 0;
  if (n < BUSY_SKIP_ALARM_ESCALATE) return 1;
  if (n < BUSY_SKIP_ALARM_REPEAT_EVERY) return 2;
  return 2 + Math.floor(n / BUSY_SKIP_ALARM_REPEAT_EVERY);
}

/** What holds the lane at a busy-skip crossing: a live agent run, a stuck
 *  coding-session row, or a run outside agent_runs (a plain-chat lane's own
 *  turn / a cross-instance claim — the case the code already tolerates). */
export type BusySkipBlockerKind = 'run' | 'stuck_row' | 'outside';

/**
 * Log level for a busy-skip alarm crossing (the line is written at EVERY
 * crossing regardless — this only picks its level). The tolerated cases stay at info: the 3-skip level (9 min busy,
 * under the p50 legitimate run) and a plain-chat lane's own turn holding the
 * lane ('outside' — 100 % false-positive over 192 wakes / 48 h when it woke
 * the supervisor; 485 warn rows / 7 d since). A ≥10-skip crossing with a
 * NAMED blocker (a live run or a stuck row) stays warn — that is the wedged-
 * lane signal the reader wants. `BUSY_SKIP_ALARM_WARN_ALL=1` restores warn at
 * every crossing. Pure — exported for tests.
 */
export function busySkipAlarmLogLevel(n: number, blocker: BusySkipBlockerKind, envSource: NodeJS.ProcessEnv = process.env): 'warn' | 'info' {
  if (envSource.BUSY_SKIP_ALARM_WARN_ALL === '1') return 'warn';
  if (blocker === 'outside') return 'info';
  return n >= BUSY_SKIP_ALARM_ESCALATE ? 'warn' : 'info';
}

/** Per-tick wall-clock deadline (v1#16): past it fireDue logs, resets the
 *  process-local `sweeping` latch and lets the next timer tick sweep — a
 *  single wedged await used to hold `sweeping=true` forever and deafen the
 *  instance's whole scheduling+hook-delivery lane until redeploy. */
export const SWEEP_TICK_DEADLINE_MS = 120_000;
let sweepTickGen = 0;

/** One sweeper tick: claim due schedules and fire them. Exported for tests (the boot sweeper drives it via timer). */
export async function fireDue(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  const gen = ++sweepTickGen;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), SWEEP_TICK_DEADLINE_MS);
    (timer as any).unref?.();
  });
  try {
    const result = await Promise.race([sweepTickBody().then(() => 'done' as const), deadline]);
    if (result === 'timeout') {
      logger.warn(`coding schedule sweep: tick exceeded its ${Math.round(SWEEP_TICK_DEADLINE_MS / 1000)}s deadline — resetting the sweeping latch (the wedged tick keeps running detached; its writes are all guarded/idempotent)`);
    }
  } finally {
    if (timer) clearTimeout(timer);
    // Generation guard: a wedged tick that finally finishes must not clear a
    // NEWER tick's latch (its own gen is stale by then).
    if (sweepTickGen === gen) sweeping = false;
  }
}

/** One log line per retirement, not one per 30 s tick. */
let retiringSweepLogged = false;

/** The actual tick body — catches all its own errors (never rejects). */
async function sweepTickBody(): Promise<void> {
  // Retiring colour (2026-09-18 audit, wave 414b9cce): the OLD backend kept
  // SWEEPING during its drain — it claimed due schedules and pending hook
  // events, then startDetachedChatRun refused the start (retiring gate), so
  // every claim became a busy-skip (busySkips 50 on the Fleet Supervisor,
  // schedule_busy_alarm rows with "a run outside agent_runs" — a phantom
  // blocker) or a 3-min busy PARK that delayed a wake the NEW colour could
  // have delivered at once (233 refusals in 2.5 h). A retiring process does
  // not sweep at all: the new colour's sweeper owns every due row within one
  // tick, and nothing it refuses is ever counted against the lane.
  if (isRetiring()) {
    if (!retiringSweepLogged) {
      retiringSweepLogged = true;
      logger.info('coding schedule sweep: this process is RETIRING — schedule + hook sweeps handed to the new colour');
    }
    return;
  }
  try {
    const now = new Date();
    // Hourly GC of long-dead terminal rows (cancelled/expired) — they accumulate
    // forever otherwise and listSchedules' take:50 silently truncates live history.
    if (now.getTime() - lastGcAt > GC_INTERVAL_MS) {
      lastGcAt = now.getTime();
      await gcTerminalSchedules().catch(() => {});
    }
    const due = await prisma.chatSchedule.findMany({
      where: { enabled: true, nextRunAt: { lte: now } },
      orderBy: { nextRunAt: 'asc' },
      take: 10,
    });
    for (const s of due) {
      await processDueScheduleRow(s, now);
    }

    // Fleet supervisor (§3): deliver due hook events on the SAME tick. NOTE:
    // prod runs one of these sweepers PER WEB INSTANCE (blue + green), so
    // cross-process claim races are real — hooks.service handles them with an
    // atomic UPDATE…RETURNING claim + a Redis NX debounce gate (the 2026-08-12
    // duplicate-wake incident, PR #207). The worker process only emits via the
    // DB outbox. Sequential after schedule firing; isolated so a hook-sweep
    // failure can never break scheduling (sweepHookEvents never throws either).
    try {
      const mod: any = await import('../platform/hooks.service').catch(() => null);
      await mod?.sweepHookEvents?.();
    } catch (err: any) {
      logger.warn(`hook event sweep failed: ${err?.message}`);
    }
  } catch (err: any) {
    logger.warn(`coding schedule sweep error: ${err?.message}`);
  }
}

/** One due row as the sweeper reads it. */
type DueScheduleRow = Awaited<ReturnType<typeof prisma.chatSchedule.findMany>>[number];

/**
 * Outcome of one due-row pass — the sweep loop body, shared with the schedule
 * priority path's direct fire (fireDueScheduleNow).
 */
export type DueRowOutcome =
  | { outcome: 'started' }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'disabled'; reason: 'expired' | 'max_runs' | 'parked_dormant' }
  | { outcome: 'lost_claim' }
  | { outcome: 'error'; message: string };

/**
 * Process ONE due schedule row exactly as the 30 s sweep does: expiry / run-cap
 * retirement → ATOMIC claim (guarded on the row's current nextRunAt + runsCount,
 * so only one caller across blue/green/direct-fire wins) → dormancy gate → spend
 * cap → daily cap → delta gate → fire + bookkeeping. Every branch that used to
 * `continue` the sweep loop returns its outcome instead. Never throws for the
 * fire itself (that branch catches and stamps `error:*`); a pre-claim DB error
 * propagates to the caller like it did to the sweep's outer catch.
 */
/**
 * wake-cadence-2 / -3 (2026-09-27 tt-rd audit): CADENCE RECONCILIATION at
 * claim time — the one place nothing in the harness had: a comparison of a
 * recurring row's interval against what the lane actually does.
 *
 *   - NON-STOCK recurring rows (a lane's own monitor / self-schedule): the
 *     harness-measured ADAPTIVE STRETCH. Median duration of the last
 *     CADENCE_STRETCH_SAMPLE completed runs THIS schedule started (run
 *     input.scheduleId === the row — fixer 2026-09-27: never the session pool)
 *     (agent_runs startedAt/finishedAt; ≥3 samples or the median is unknown);
 *     when intervalSec < 1.5 × median, OR this firing was busy-parked ≥3
 *     times, OR the previous firing had to be steered into a running run, the
 *     cadence DOUBLES (ceiling SCHEDULE_ADAPTIVE_CADENCE_MAX_SEC, 6 h). Never
 *     shrinks. The tt-rd lane: owner set 30 min on 09-17 when runs took 3–12
 *     min; from 09-19 runs were 48–69 min median and every firing collided
 *     (1,357 busy-skips, then steer chains) for eight days. Machine-authored
 *     rows by default; owner rows only under SCHEDULE_ADAPTIVE_CADENCE_OWNER_ROWS=1.
 *   - STOCK PROJECT SWEEPS: adaptive BACKOFF. After 3 consecutive
 *     schedule-origin supervisor_noop rows (the attention watchdog's harness
 *     classification, never the model's claim) the sweep doubles up to
 *     PROJECT_SWEEP_MAX_INTERVAL_SEC (4 h); a supervisor_action / note row or
 *     an owner turn in the chat resets it to the default. sweep_triage /
 *     supervisor_turn_noop keep deciding WHICH tick to skip; the backoff
 *     changes the ROW so the gate stops being asked.
 *   - The fleet sweep and one-shots are untouched.
 *
 * Deterministic, cheap (≤3 indexed reads), fail-open: any read error returns
 * {} and the row keeps its cadence. The write rides the atomic claim below so
 * only the claim winner stretches; the metric + audit row are recorded after
 * the claim lands.
 */
/**
 * The newest firing ANSWERS (assistant rows) a schedule's runs persisted — the
 * block-streak scan input (todo 27c215d6). The run executor stamps
 * metadata.scheduleId on every row a schedule firing persists (partial +
 * final), so this scopes to THIS schedule's answers only; a firing that
 * produced no row (busy skip, cancelled) simply never matches, and a plain-chat
 * row without the stamp reads as no evidence (fail-open). Bounded by take.
 */
async function recentScheduleFiringAnswers(sessionId: string, scheduleId: string, take: number): Promise<string[]> {
  const rows = await prisma.crossModelMessage.findMany({
    where: { chatId: sessionId, role: 'assistant', metadata: { path: ['scheduleId'], equals: scheduleId } },
    orderBy: { createdAt: 'desc' },
    take: Math.max(1, Math.floor(take)),
    select: { content: true },
  });
  return (rows ?? []).map((r: any) => String(r?.content ?? ''));
}

export async function reconcileCadenceAtClaim(
  s: Pick<DueScheduleRow, 'id' | 'sessionId' | 'userId' | 'kind' | 'intervalSec' | 'prompt' | 'promptSetBy' | 'busySkips'>,
): Promise<{ intervalSec?: number; lastStatus?: string; stretch?: CadenceStretch | null; backoff?: SweepBackoff | null; blockStreak?: number; blockBackoff?: BlockStreakBackoff | null }> {
  if (s.kind !== 'recurring' || typeof s.intervalSec !== 'number' || !(s.intervalSec > 0)) return {};
  try {
    const sweepCls = classifySweepPrompt(s.prompt);
    if (sweepCls === 'fleet') return {};
    if (sweepCls === 'project') {
      const rows = await prisma.loopMetric.findMany({
        where: { sessionId: s.sessionId, kind: { in: [LOOP_METRIC_KINDS.SUPERVISOR_NOOP, LOOP_METRIC_KINDS.SUPERVISOR_ACTION, LOOP_METRIC_KINDS.SUPERVISOR_NOTE] } },
        orderBy: { createdAt: 'desc' },
        take: 12,
        select: { kind: true, meta: true, createdAt: true },
      });
      const noteRows = (rows ?? []).map((r: any) => ({ kind: String(r.kind), origin: r?.meta?.origin ?? null, createdAt: r.createdAt as Date }));
      let ownerTurnSinceLastNote = false;
      const newestNoteAt = noteRows[0]?.createdAt ?? null;
      if (newestNoteAt) {
        const users = await prisma.crossModelMessage.findMany({
          where: { chatId: s.sessionId, role: 'user', createdAt: { gt: newestNoteAt } },
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: { metadata: true },
        });
        ownerTurnSinceLastNote = (users ?? []).some((u: any) => !u?.metadata?.origin);
      }
      const backoff = sweepBackoffFor({
        intervalSec: s.intervalSec, defaultSec: STOCK_PROJECT_SWEEP_INTERVAL_SEC,
        noopStreak: scheduleNoopStreak(noteRows), ownerTurnSinceLastNote,
      });
      if (!backoff) return {};
      return { intervalSec: backoff.toSec, lastStatus: backoff.kind === 'backoff' ? `backoff:${backoff.noopStreak}` : 'backoff:reset', backoff };
    }
    const ownerRow = s.promptSetBy === 'user' || s.promptSetBy == null;
    if (ownerRow && !adaptiveCadenceOwnerRowsEnabled()) return {};
    const runs = await prisma.agentRun.findMany({
      where: { sessionId: s.sessionId, status: 'completed', startedAt: { not: null }, finishedAt: { not: null } },
      orderBy: { finishedAt: 'desc' },
      take: 12,
      select: { startedAt: true, finishedAt: true, input: true },
    });
    // fixer 2026-09-27: THIS schedule's runs only — the session-wide pool let a
    // fast poller sharing a session with a long-running schedule be stretched on
    // the OTHER row's run lengths.
    const durations = (runs ?? [])
      .filter((r: any) => String(r?.input?.scheduleId ?? '') === s.id && r.startedAt && r.finishedAt)
      .slice(0, CADENCE_STRETCH_SAMPLE)
      .map((r: any) => new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime());
    const medianRunMs = durations.length >= 3 ? medianMs(durations) : null;
    let previousFiringSteered = false;
    try { previousFiringSteered = !!(await redisClient.get(`cm:sched:steered:${s.id}`)); } catch { previousFiringSteered = false; }
    const stretch = cadenceStretchFor({ intervalSec: s.intervalSec, medianRunMs, busySkips: s.busySkips ?? 0, previousFiringSteered });
    // ── Open-ended block escalation (todo 27c215d6): the One Piece TCG
    //    prod-watch baseline — ~36 identical no-op checks over 4 days against
    //    the suspended AWS account, every one re-deriving "still blocked" at
    //    the full cadence. The chat's newest firing ANSWERS (assistant rows
    //    stamped with THIS schedule's id) are fingerprinted; BLOCK_STREAK_TRIGGER
    //    consecutive near-identical blocked-no-end-date answers back the
    //    CADENCE off (doubling, ceiling 24 h — never a pause: the harness
    //    never pauses a lane) and, opt-in, escalate ONCE to the owner. Kill
    //    switch BLOCK_STREAK_BACKOFF_DISABLED reverts the whole leg; the scan
    //    is best-effort fail-open (a read error leaves the cadence untouched).
    //    Owner rows follow the same doctrine as the stretch above (an
    //    owner-set cadence is never silently overridden) — the BACKOFF changes
    //    the interval, so owner rows are exempt unless opted in.
    let blockStreak: number | null = null;
    let blockBackoff: BlockStreakBackoff | null = null;
    const blockLegEligible = !blockStreakBackoffDisabled() && (s.promptSetBy === 'machine' || s.promptSetBy === 'system' || adaptiveCadenceOwnerRowsEnabled());
    if (blockLegEligible) {
      try {
        const answers = await recentScheduleFiringAnswers(s.sessionId, s.id, BLOCK_STREAK_SCAN);
        const streak = blockStreakCount(answers);
        if (streak >= BLOCK_STREAK_TRIGGER) {
          blockStreak = streak;
          blockBackoff = blockStreakBackoffFor({ intervalSec: s.intervalSec, streak });
        }
      } catch (err: any) {
        logger.warn(`coding schedule: block-streak scan for ${s.id} failed open (${err?.message ?? err}) — cadence unchanged`);
      }
    }
    // Both verdicts lengthen the row; the LARGER target lands (mergeCadenceInterval)
    // and ONLY the winner's verdict records telemetry — the loser is skipped
    // entirely (never shrunk). When the block leg wins, the stretch's telemetry
    // does not fire even if it would have: the written interval is the block
    // target, and a [SCHEDULE STATE] stretch line naming a smaller number
    // would mislead the lane about its own cadence.
    const winner = mergeCadenceInterval(stretch, blockBackoff);
    if (blockStreak == null && !winner) return {};
    if (stretch && winner === stretch) {
      return { intervalSec: stretch.toSec, lastStatus: cadenceStretchStatus(stretch), stretch, ...(blockStreak != null ? { blockStreak } : {}) };
    }
    if (!winner) return { blockStreak: blockStreak!, blockBackoff: null }; // streak ≥ trigger but the cadence is already at the ceiling
    return { intervalSec: winner.toSec, lastStatus: `blocked_streak:${blockStreak}`, blockStreak: blockStreak!, blockBackoff, stretch: null };
  } catch (err: any) {
    logger.warn(`coding schedule: cadence reconciliation for ${s.id} failed open (${err?.message ?? err}) — cadence unchanged`);
    return {};
  }
}

/** The audit + telemetry row a landed cadence change writes (claim winner only). */
async function recordCadenceChange(s: Pick<DueScheduleRow, 'id' | 'sessionId' | 'userId' | 'promptSetBy'>, cadence: Awaited<ReturnType<typeof reconcileCadenceAtClaim>>): Promise<void> {  try {
    if (cadence.stretch) {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SCHEDULE_CADENCE_STRETCHED, sessionId: s.sessionId,
        meta: { scheduleId: s.id, medianRunMin: cadence.stretch.medianRunMin, from: cadence.stretch.fromSec, to: cadence.stretch.toSec, reason: cadence.stretch.reason, promptSetBy: s.promptSetBy ?? null },
      });
      logger.info(`coding schedule: ${s.id} cadence STRETCHED ${Math.round(cadence.stretch.fromSec / 60)}→${Math.round(cadence.stretch.toSec / 60)} min (${cadence.stretch.reason}${cadence.stretch.medianRunMin != null ? `, median run ${cadence.stretch.medianRunMin} min` : ''}) — wake-cadence-2`);
      await prisma.activity.create({
        data: { userId: s.userId, action: 'schedule.update', resource: 'platform', metadata: { scheduleId: s.id, chatId: s.sessionId, fields: ['intervalSec'], source: 'cadence-stretch', from: cadence.stretch.fromSec, to: cadence.stretch.toSec, reason: cadence.stretch.reason, medianRunMin: cadence.stretch.medianRunMin } },
      }).catch(() => {});
    }
    if (cadence.backoff) {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SWEEP_BACKOFF, sessionId: s.sessionId,
        meta: { chatId: s.sessionId, scheduleId: s.id, from: cadence.backoff.fromSec, to: cadence.backoff.toSec, noopStreak: cadence.backoff.noopStreak, kind: cadence.backoff.kind },
      });
      logger.info(`coding schedule: stock project sweep ${s.id} ${cadence.backoff.kind === 'backoff' ? 'BACKED OFF' : 'RESET'} ${Math.round(cadence.backoff.fromSec / 60)}→${Math.round(cadence.backoff.toSec / 60)} min (schedule-origin no-op streak ${cadence.backoff.noopStreak}) — wake-cadence-3`);
      await prisma.activity.create({
        data: { userId: s.userId, action: 'schedule.update', resource: 'platform', metadata: { scheduleId: s.id, chatId: s.sessionId, fields: ['intervalSec'], source: 'project-sweep-backoff', from: cadence.backoff.fromSec, to: cadence.backoff.toSec, noopStreak: cadence.backoff.noopStreak, kind: cadence.backoff.kind } },
      }).catch(() => {});
    }
    // ── todo 27c215d6: the block-streak leg. OBSERVED is the observe-first
    // metric — it fires at EVERY claim the streak ≥ trigger (before the
    // backoff verdict), so the 7-day baseline exists even while the cadence
    // already sits at the ceiling and no further backoff can land. The card
    // is the OPT-IN escalate-once rung (BLOCK_STREAK_CARDS_ENABLED=1).
    if (cadence.blockStreak != null) {
      let escalatedCard = false;
      if (blockStreakCardsEnabled() && cadence.blockBackoff) {
        escalatedCard = await maybeFileBlockStreakCard(s, cadence.blockStreak, cadence.blockBackoff).catch(() => false);
      }
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.BLOCK_STREAK_OBSERVED, sessionId: s.sessionId,
        meta: { scheduleId: s.id, chatId: s.sessionId, streak: cadence.blockStreak, trigger: BLOCK_STREAK_TRIGGER, escalatedCard },
      });
    }
    if (cadence.blockBackoff) {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.BLOCK_STREAK_BACKOFF, sessionId: s.sessionId,
        meta: { scheduleId: s.id, chatId: s.sessionId, from: cadence.blockBackoff.fromSec, to: cadence.blockBackoff.toSec, streak: cadence.blockBackoff.streak },
      });
      logger.info(`coding schedule: ${s.id} BLOCK-STREAK backoff ${Math.round(cadence.blockBackoff.fromSec / 60)}→${Math.round(cadence.blockBackoff.toSec / 60)} min (${cadence.blockBackoff.streak} consecutive near-identical blocked-no-end-date firing answers) — todo 27c215d6`);
      await prisma.activity.create({
        data: { userId: s.userId, action: 'schedule.update', resource: 'platform', metadata: { scheduleId: s.id, chatId: s.sessionId, fields: ['intervalSec'], source: 'block-streak-backoff', from: cadence.blockBackoff.fromSec, to: cadence.blockBackoff.toSec, streak: cadence.blockBackoff.streak } },
      }).catch(() => {});
    }
  } catch { /* telemetry never blocks a firing */ }
}

/**
 * todo 27c215d6 — the OPT-IN escalate-once rung (BLOCK_STREAK_CARDS_ENABLED=1, default
 * OFF: the STOPPED_SCHEDULE_CARDS observe-first pattern — sibling escalation
 * cards ship dark until measured). ONE card per schedule per 30 days, NX-gated
 * in Redis against races/repeats (the notifyScheduleTerminalOnce shape);
 * flagOwnerQuestion's exact-question dedupe backstops. Never pauses the row —
 * the cadence backoff already landed. Best-effort: never breaks the firing.
 */
async function maybeFileBlockStreakCard(s: Pick<DueScheduleRow, 'id' | 'sessionId' | 'userId'>, streak: number, backoff: BlockStreakBackoff): Promise<boolean> {
  const TTL_SEC = 30 * 24 * 3600;
  const key = `cm:sched:blockstreak-card:${s.id}`;
  const claimed = await redisClient.set(key, new Date().toISOString(), { NX: true, EX: TTL_SEC }).catch(() => null);
  if (claimed !== 'OK') return false; // already escalated within the window
  try {
    const { flagOwnerQuestion } = await import('../platform/owner-questions');
    const res = await flagOwnerQuestion({
      chatId: s.sessionId, userId: s.userId, machineTriggered: true,
      // A per-event card (this streak): an earlier owner ruling annotates it, never refuses it.
      harnessEventAt: new Date(),
      question: `Schedule ${s.id.slice(0, 8)} has reported the SAME unresolved blocker ${streak} firings in a row — keep waiting, or change something?`,
      context:
        `This recurring monitor's last ${streak} firing answers are near-identical "still blocked, no end date" reports. ` +
        `The harness has already backed its cadence off ${Math.round(backoff.fromSec / 60)}→${Math.round(backoff.toSec / 60)} min (ceiling 24 h — one check a day is enough for an open-ended block) instead of letting it re-report at full cadence; the row keeps running. ` +
        `Options: keep waiting (the schedule stays backed off and keeps checking), change the schedule (update_schedule — a longer cadence, a different probe), or stop it (cancel_schedule — the blocker has no end date and the check is no longer useful). ` +
        `This card files at most once per 30 days per schedule.`,
      options: [
        { id: 'keep_waiting', label: 'Keep waiting (stay backed off)', consequence: 'the monitor keeps checking at the backed-off cadence' },
        { id: 'retime', label: 'I will retime / rewrite it myself', consequence: 'the owner adjusts the schedule from the chat' },
        { id: 'stop', label: 'Stop the schedule', consequence: 'the row is cancelled — no more checks' },
      ],
    });
    return res.kind === 'created';
  } catch (err: any) {
    // Claim-then-fail must not silence the ONLY card for 30 days: reopen the
    // gate so the next claim retries (the required-probes pattern above).
    await redisClient.del(key).catch(() => {});
    logger.warn(`coding schedule: block-streak card for ${s.id} failed (${err?.message ?? err}) — gate reopened`);
    return false;
  }
}

async function processDueScheduleRow(s: DueScheduleRow, now: Date): Promise<DueRowOutcome> {
  // Expiry / run-cap: disable instead of firing.
  if ((s.expiresAt && s.expiresAt.getTime() <= now.getTime()) || (s.maxRuns != null && s.runsCount >= s.maxRuns)) {
    const isRunCap = s.maxRuns != null && s.runsCount >= s.maxRuns;
    // renewOnExhaustion (v1#14): a RUN-CAP exhaustion arms the successor
    // BEFORE BOTH the disable write and the disable event, so
    // schedule_disabled carries successorId (⇒ not alarm-class) and the
    // lane never goes deaf. Crash-window fix (shortfall hunt f24): arming
    // AFTER the disable left a gap — a hard process death (routine
    // blue-green deploy kill) between the two writes stranded the lane
    // PERMANENTLY deaf: the sweep only reads enabled:true rows, so the
    // row was never revisited, and every backstop (disable event, owner
    // notice, stopped-schedule alert) queued after the renewal inside the
    // same lost window. Renewal FIRST closes the window — the successor
    // (or its existing DB-UNIQUE renewedFromId key) is durable BEFORE the
    // lane's only enabled row goes dark. maybeRenewOnExhaustion reads no
    // runsCount and excludes the exhausted row from its own dupe scan
    // (r.id !== s.id — defense-in-depth for exactly this pre-disable
    // arrival), so the reorder changes no verdict, only the survival
    // order; a crash after the renewal but before the disable simply
    // re-runs THIS branch next tick (idempotent) and completes the stop.
    // Lifetime expiry deliberately does NOT renew — sliding expiry means
    // only an abandoned, never-firing lane reaches it.
    const renewOut: RenewRefusal = {};
    const successorId = isRunCap ? await maybeRenewOnExhaustion(s, renewOut) : null;
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { enabled: false, lastStatus: 'expired', disabledAt: now } }).catch(() => {});
    // Owner-visible: an auto-disabled schedule must never die silently
    // (feedback dd0d37ac) — one notice per row, NX-gated. A governor refusal
    // (finding B2) names its reason in the same note.
    const why = isRunCap
      ? `hit its ${s.maxRuns}-run cap (${s.runsCount} runs)${!successorId && renewOut.reason ? `; auto-renew refused — ${renewOut.reason}` : ''}`
      : 'reached its lifetime expiry';
    if (successorId) {
      await notifyScheduleTerminalOnce(s, `${why}; a same-cadence successor schedule ${successorId} is already armed (renewOnExhaustion), so this loop continues`).catch(() => {});
    } else {
      await notifyScheduleTerminalOnce(s, why).catch(() => {});
    }
    // Supervisor-visible: cadence self-noticing (forensics fix 2).
    await emitScheduleDisabled(s, isRunCap ? 'max_runs' : 'expired', s.runsCount,
      successorId ? { successorId } : (renewOut.reason ? { detail: `auto-renew refused — ${renewOut.reason}` } : undefined));
    // Owner-decision fast lane (SA0906): delayed lane-liveness re-check —
    // skipped when a successor is armed (the lane is provably alive; the
    // re-check would only re-derive that).
    if (!successorId) await queueStoppedScheduleAlertSafe(s.id, isRunCap ? 'max_runs' : 'expired');
    return { outcome: 'disabled', reason: isRunCap ? 'max_runs' : 'expired' };
  }

  // Near-cap pre-emptive alert (ticket b4d1096c): ONE schedule_near_cap hook
  // event per schedule row, stamped + emitted when a recurring row first
  // crosses ≥90% of its run cap or enters the last 10% of its lifetime
  // window — BEFORE the gap opens (the post-death schedule_disabled was the
  // only signal; a watched lane could sit deaf a full sweep interval). Runs
  // pre-claim so EVERY due processing sees it (firing, delta-skipped, and
  // busy rows alike), and so an existing row already past threshold alerts
  // once on its first post-deploy processing. The guarded nearCapAlertedAt
  // stamp is the dedupe across repeat processings, busy re-arms and racing
  // blue/green sweepers (the race loser's count is 0). Best-effort: never
  // breaks the firing it precedes.
  if (s.kind === 'recurring' && (s as any).nearCapAlertedAt == null) {
    const nearCause = scheduleNearCapCause(s, now);
    if (nearCause) {
      const stamp = await prisma.chatSchedule.updateMany({
        where: { id: s.id, nearCapAlertedAt: null },
        data: { nearCapAlertedAt: now },
      }).catch(() => ({ count: 0 }));
      if (stamp.count === 1) await emitScheduleNearCap(s, nearCause).catch(() => {});
    }
  }

  // ATOMIC claim: advance nextRunAt (crash-safe: never hot-loops) guarded on the
  // row's CURRENT nextRunAt+runsCount, so only ONE sweeper across all blue/green
  // instances wins this tick. runsCount is NOT bumped here — only a real started
  // run consumes the budget (a busy/error skip must not burn maxRuns).
  // lastFiredAt is NOT stamped here either (P3 pin 14a): a cap/busy SKIP used to
  // read as a firing, so heartbeat surfaces (cadence-stopped scan, digest
  // isStoppedCadence, list views) saw a "recently fired" lane that had in fact
  // produced nothing for days. Only the actual-start branch below stamps it.
  // wake-cadence-2 / -3: cadence reconciliation rides the claim — the NEW
  // interval decides this claim's nextRunAt and lands in the same atomic write.
  const cadence = await reconcileCadenceAtClaim(s);
  const claimIntervalSec = cadence.intervalSec ?? s.intervalSec ?? MIN_INTERVAL_SEC;
  const storedCron = typeof (s as any).cronExpr === 'string' && (s as any).cronExpr.trim() ? (s as any).cronExpr.trim() : null;
  const storedTz = typeof (s as any).timezone === 'string' && (s as any).timezone.trim() ? (s as any).timezone.trim() : 'UTC';
  const nextRunAt =
    (storedCron && s.kind === 'recurring' ? nextCronOccurrence(storedCron, storedTz, now) : null) ??
    new Date(now.getTime() + claimIntervalSec * 1000);
  const claim = await prisma.chatSchedule.updateMany({
    where: { id: s.id, enabled: true, nextRunAt: s.nextRunAt, runsCount: s.runsCount },
    data: { nextRunAt, ...(cadence.intervalSec != null ? { intervalSec: cadence.intervalSec } : {}), ...(cadence.lastStatus ? { lastStatus: cadence.lastStatus } : {}) },
  }).catch(() => ({ count: 0 }));
  if (claim.count !== 1) return { outcome: 'lost_claim' }; // another instance claimed it
  if (cadence.intervalSec != null) (s as any).intervalSec = cadence.intervalSec;
  // Missed-run evaluation & ledger bookkeeping (best-effort; never alters on-time claims).
  if (s.nextRunAt) {
    const missedEval = evaluateMissedRuns({
      scheduledAt: s.nextRunAt,
      nowMs: now.getTime(),
      cronExpr: (s as any).cronExpr ?? null,
      tz: (s as any).timezone ?? 'UTC',
      intervalSec: claimIntervalSec,
      kind: s.kind === 'once' ? 'once' : 'recurring',
    });
    if (missedEval.missedCount > 0 && missedEval.ledgerEntry) {
      logger.info(`coding schedule: ${s.id} ${missedEval.ledgerEntry.label} (${missedEval.ledgerEntry.detail})`);
      await recordMissedRunLedgerEntry(s.id, missedEval.ledgerEntry);
    }
  }
  // todo 27c215d6: the block-streak OBSERVED metric (+ opt-in card) fire even
  // when the cadence is already at the 24 h ceiling — no intervalSec change
  // lands there, but every claim the streak ≥ trigger still records one row,
  // so the 7-day baseline accrues regardless of the backoff verdict.
  if (cadence.intervalSec != null || cadence.blockStreak != null) {
    await recordCadenceChange(s, cadence);
    // fixer 2026-09-27 (the ratchet finding): a LANDED stretch CONSUMES the
    // "previous firing was steered" marker — whatever reason won — so one steer
    // buys exactly one doubling. Before this the marker lived until the next
    // real start while every intervening claim (steer_duplicate skips, busy
    // re-arms) re-read it and doubled again (30 → 60 → 120 → 240 min inside
    // one 135-min run). Best-effort: a failed DEL is bounded by the real-start
    // delete below.
    if (cadence.stretch && s.kind === 'recurring') {
      await redisClient.del(`cm:sched:steered:${s.id}`).catch(() => {});
    }
  }

  // SUPERVISOR OFF SWITCH (owner 2026-09-26; platform/supervisor-switch.ts):
  // a firing on a Fleet / project supervisor chat whose admin switch is OFF
  // is SKIPPED here — after the claim (only the claiming instance stamps)
  // and BEFORE the dormancy gate, spend/daily caps and the sweep pre-triage
  // (so no cap token is reserved, no decision is bought and the heartbeat
  // floor never fires). The claim already slid a recurring row's nextRunAt
  // by one interval (the cadence slides, runsCount untouched); a `once` row
  // re-arms SUPERVISOR_SWITCH_ONCE_REARM_MS out so the supervisor's own
  // deferred check fires once it is back on. Steady state all-ON costs no
  // query (supervisorWakeSkipById reads the chat flags only when a switch is
  // off). Fail-open: any gate error fires as before.
  const supervisorOff = await supervisorWakeSkipById(s.sessionId, 'schedule');
  if (supervisorOff) {
    await prisma.chatSchedule.update({
      where: { id: s.id },
      data: {
        lastStatus: SUPERVISOR_SWITCH_SKIPPED_STATUS,
        ...(s.kind === 'once' ? { nextRunAt: new Date(now.getTime() + SUPERVISOR_SWITCH_ONCE_REARM_MS) } : {}),
      },
    }).catch(() => {});
    logger.info(`coding schedule: ${s.id} skipped (${SUPERVISOR_SWITCH_SKIP_REASON}) — the ${supervisorOff} supervisor switch is OFF; cadence slides, no run`);
    return { outcome: 'skipped', reason: SUPERVISOR_SWITCH_SKIP_REASON };
  }

  // SUP-2 (named agents): a schedule on a PAUSED / STOPPED agent's home chat
  // is SKIPPED here — after the claim (only the claiming instance stamps) and
  // before the dormancy gate, caps and triage (no cap token, no decision, no
  // run). The claim already slid a recurring row's nextRunAt by one interval;
  // a `once` row re-arms one minimum interval out so it fires after a resume.
  // Fail-open: a chat with no agent, or any read error, fires as before.
  const agentHold = await namedAgentScheduleHold(s.sessionId);
  if (agentHold) {
    await prisma.chatSchedule.update({
      where: { id: s.id },
      data: {
        lastStatus: NAMED_AGENT_PAUSED_SKIPPED_STATUS,
        ...(s.kind === 'once' ? { nextRunAt: new Date(now.getTime() + MIN_INTERVAL_SEC * 1000) } : {}),
      },
    }).catch(() => {});
    logger.info(`coding schedule: ${s.id} skipped (${NAMED_AGENT_PAUSED_SKIP_REASON}) — its named agent is ${agentHold}; cadence slides, no run`);
    return { outcome: 'skipped', reason: NAMED_AGENT_PAUSED_SKIP_REASON };
  }

  // Goal-gate (ticket b1d435fd, owner directive 2026-09-18): a RECURRING
  // wake whose project is DORMANT — no active/blocked goals, no open
  // todos, no live/queued runs, no live watched-resource registrations —
  // may not STAY ACTIVE: auto-park it (enabled:false, lastStatus
  // 'parked:dormant') instead of burning a run on a zero-work heartbeat.
  // Owner-authored rows (promptSetBy 'user'/NULL) are explicit owner
  // instruction and never gated; one-shots are out of scope. Placed after
  // the claim (only the claiming instance parks) and before the caps (a
  // parked row burns no daily token, no run, no spend check). The
  // predicate fails open — an evaluation error lets the firing proceed.
  //
  // One-shot CHAIN (finding B1, 2026-09-27): a `once` row that is link ≥3 of
  // a self-re-arming chain in 24h is governed as a recurring cadence — the
  // dormancy predicate is evaluated for it here (the arm-time gate is moot:
  // the arming run is itself live work), and fireScheduleTarget skips
  // queue-behind-busy for it (busy re-arm + busySkips accounting instead).
  // OBSERVE-ONLY: a dormant verdict on a chain link records
  // `would_park_dormant` and the link FIRES — a parked `once` row would have
  // no automatic way back (the recurring re-arm paths are recurring-only), so
  // a park would be a hard stop on a lane's own deferred work. Note the
  // predicate ALWAYS sees the
  // arming run finished at a link's fire time (liveRuns counts running |
  // queued), so on a goal-less / todo-less project every link ≥3 reads
  // dormant. The walk is one indexed read, only for rows carrying
  // chainedFromScheduleId; fail-open.
  let onceChainRecurringLike = false;
  if (s.kind === 'once' && (s as any).chainedFromScheduleId) {
    try {
      const chain = await evaluateDueOnceChain(s as any, now);
      onceChainRecurringLike = chain.recurringLike;
    } catch (err: any) {
      logger.warn(`coding schedule: once-chain walk errored for ${s.id} (fail-open — plain one-shot): ${err?.message ?? err}`);
    }
  }
  if (s.kind === 'recurring' || onceChainRecurringLike) {
    try {
      const dormancy = await evaluateScheduleDormancy(s.sessionId, s.promptSetBy);
      if (dormancy.dormant && onceChainRecurringLike) {
        // Observed, never parked: the metric + a log line are the whole effect.
        recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_ONCE_CHAIN, sessionId: s.sessionId, meta: { scheduleId: s.id, chainedFrom: (s as any).chainedFromScheduleId ?? null, outcome: 'would_park_dormant', guardDisabled: false, reason: dormancy.reason } });
        logger.info(`coding schedule: ${s.id} is a recurring-like one-shot chain link on a dormant project — would park a recurring row; firing (observe-only, finding B1): ${dormancy.reason}`);
      } else if (dormancy.dormant) {
        // 37fa747d: emit + notify + report 'disabled' ONLY when the park write
        // landed — a failed write keeps the row enabled (the claim above
        // already advanced nextRunAt, so nothing fires now) and the next due
        // processing re-attempts the park; announcing a park that never
        // landed (ALARM-class event, owner notice) is a lie.
        let parkedOk = false;
        try {
          await prisma.chatSchedule.update({
            where: { id: s.id },
            data: { enabled: false, lastStatus: DORMANT_LAST_STATUS, cancelledBy: 'machine', disabledAt: now },
          });
          parkedOk = true;
        } catch (parkErr: any) {
          logger.warn(`coding schedule: ${s.id} dormancy park WRITE failed (row stays enabled; retried next due pass): ${parkErr?.message ?? parkErr}`);
        }
        if (parkedOk) {
          logger.warn(`coding schedule: ${s.id} auto-parked (goal-gate) — ${dormancy.reason}`);
          await emitScheduleDisabled(s, 'parked_dormant', s.runsCount, { detail: dormancy.reason }).catch(() => {});
          await notifyDormancyParkOnce(s, dormancy.reason).catch(() => {});
          return { outcome: 'disabled', reason: 'parked_dormant' };
        }
        return { outcome: 'error', message: 'dormancy park write failed — row stays enabled, retried next due pass' };
      }
    } catch (err: any) {
      logger.warn(`coding schedule: dormancy gate errored for ${s.id} (fail-open — firing proceeds): ${err?.message ?? err}`);
    }
  }

  // One sweep per supervisor chat (audit 2026-10-06 T4-8): a stock sweep
  // firing retires the chat's other machine/system sweep-shaped recurring
  // rows (best-effort; never changes this firing).
  if (s.kind === 'recurring' && classifySweepPrompt(s.prompt)) await foldDuplicateSweepsAtFire(s);

  // Spend cap (remediation P7 N7/S1a; owner directive 2026-09-27 "no hidden
  // cost caps"): the PROJECT's trailing-24h run spend over the USER-SET
  // ProjectSettings.spendCapUsdPerDay ⇒ skip this firing. That project cap is
  // the ONLY cost cap in the framework (no chat row, env default or fleet
  // budget). Checked BEFORE the daily-cap INCR so a spend skip never burns a
  // firing token. DEFAULT OFF (no project cap = no check fires); kill-switch
  // SPEND_CAP_DISABLED=1; every failure fails OPEN (the firing proceeds).
  try {
    const { checkSpendCap, recordSpendCapSkip, maybeAskSpendCapQuestion } = await import('./spend-cap.service');
    const spendVerdict = await checkSpendCap(s.sessionId);
    if (spendVerdict) {
      await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: 'skipped:spend_cap' } }).catch(() => {});
      await recordSpendCapSkip(s.sessionId); // the chat's next run learns WHY it went quiet (P3 notice channel, spend flavor)
      logger.warn(`coding schedule: ${s.id} skipped — trailing-24h spend $${spendVerdict.spentUsd} over the ${spendVerdict.scope} cap $${spendVerdict.capUsd}/day`);
      // Same per-window dedupe as the daily-cap skip (feedback a30b6ad9):
      // a spend-capped chat re-skips every interval until trailing-24h spend
      // drops — one supervisor wake per 24h flat window is enough.
      if (await claimCapWindowGate(s.sessionId, 'spend', CAP_EVENT_GATE_FALLBACK_TTL_SEC)) {
        await emitHookEventSafe(
          s.sessionId, 'schedule_cap_skipped',
          `Schedule ${s.id} skipped: trailing-24h spend $${spendVerdict.spentUsd} is over the ${spendVerdict.scope} spend cap ($${spendVerdict.capUsd}/day) (further identical skips are muted for 24h)`,
          { scheduleId: s.id, kind: 'spend', scope: spendVerdict.scope, capUsd: spendVerdict.capUsd, spentUsd: spendVerdict.spentUsd },
        );
      }
      // ONE owner decision card per chat per 7d: raise the cap or keep it.
      await maybeAskSpendCapQuestion(s.sessionId, s.userId, spendVerdict);
      return { outcome: 'skipped', reason: 'spend_cap' };
    }
  } catch (err: any) {
    logger.warn(`coding schedule: spend-cap check errored for ${s.id} (fail-open — firing proceeds): ${err?.message ?? err}`);
  }

  // Aggregate daily runaway cap (independent of per-row renewal). The cap is
  // per-chat (ChatAutonomy.scheduleCap ?? 48) — see dailyCapExceeded.
  const exceededCap = await dailyCapExceeded(s.sessionId);
  if (exceededCap !== null) {
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: 'skipped:daily_cap' } }).catch(() => {});
    await recordCapSkip(s.sessionId); // the session's next run learns its firing was skipped
    logger.warn(`coding schedule: ${s.id} hit the ${exceededCap}/day session cap — skipping`);
    // Fleet supervisor: let a supervisor chat react (slice B delivers).
    // Deduped to ONE event per chat per cap window (feedback a30b6ad9) —
    // every later identical skip this window is zero-information wake spam.
    if (await claimCapWindowGate(s.sessionId, 'daily')) {
      await emitHookEventSafe(s.sessionId, 'schedule_cap_skipped', `Schedule ${s.id} skipped: hit the ${exceededCap}/day firing cap (further identical skips are muted until the window resets)`, { scheduleId: s.id, cap: exceededCap });
    }
    // Owner visibility: one user-visible notice per cap window in the target chat.
    await notifyDailyCapOnce(s.sessionId, exceededCap).catch(() => {});
    return { outcome: 'skipped', reason: 'daily_cap' };
  }

  // Owner-blocked follow-through schedule guard:
  // a machine-authored recurring follow-through schedule (NOT owner-authored,
  // NOT owner-subscribed, NOT a stock supervisor sweep, NOT delta-gated) whose
  // prompt explicitly tracks specific todo IDs skips its firing when EVERY
  // tracked todo is currently `blocked` on an OPEN `owner_question` — instead
  // of burning hourly supervisor turns repeating "still waiting on your card".
  // Still fires a 12h safety heartbeat; `answerOwnerQuestion` unblocks + wakes
  // immediately when the owner answers. Fail-open on any DB/lookup hiccup.
  if (
    s.kind === 'recurring'
    && (s as any).promptSetBy === 'machine'
    && !(s as any).ownerSubscribed
    && (s as any).deltaGate == null
    && !classifySweepPrompt(s.prompt)
  ) {
    const todoRefs = extractScheduleTodoRefs(s.prompt);
    if (todoRefs.length && typeof (prisma as any).projectTodo?.findMany === 'function' && typeof (prisma as any).ownerQuestion?.findMany === 'function') {
      try {
        const todoScanLimit = Math.max(20, todoRefs.length * 3);
        const todoRows = await prisma.projectTodo.findMany({
          where: {
            userId: s.userId,
            OR: todoRefs.map((ref) => (ref.length === 36 ? { id: ref } : { id: { startsWith: ref } })),
          },
          select: { id: true, status: true, gateQuestionId: true },
          take: todoScanLimit,
        });
        // Fail-open if the scan hit its cap — prefix ambiguity cannot be ruled out.
        if (Array.isArray(todoRows) && todoRows.length < todoScanLimit) {
          const gateIds = [...new Set(
            todoRows
              .map((t) => (typeof t.gateQuestionId === 'string' ? t.gateQuestionId.trim() : ''))
              .filter(Boolean),
          )];
          const openQuestions = gateIds.length
            ? await prisma.ownerQuestion.findMany({
                where: { id: { in: gateIds }, status: 'open' },
                select: { id: true, status: true },
              })
            : [];
          const obVerdict = decideOwnerBlockedSchedule({
            refs: todoRefs,
            todos: todoRows,
            openQuestions: Array.isArray(openQuestions) ? openQuestions : [],
            lastFiredAt: s.lastFiredAt,
            now,
          });
          if (obVerdict.skip) {
            await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: 'skipped:owner_blocked' } }).catch(() => {});
            await refundDailyCapToken(s.sessionId);
            logger.info(`coding schedule: ${s.id} skipped (owner_blocked) — ${obVerdict.reason}`);
            return { outcome: 'skipped', reason: 'owner_blocked' };
          }
        }
      } catch (err: any) {
        logger.debug?.(`coding schedule: ${s.id} owner-blocked check failed open (${err?.message ?? err})`);
      }
    }
  }

  // Delta gate (ticket 0b1dbe75): a recurring schedule may arm cheap
  // platform-side https probes — {probes:[{url,headers?,jsonPath?|pattern?}],
  // heartbeatHours?} — evaluated HERE, after the caps and before the fire.
  // When every probe's observed value still equals its stored marker the
  // model run is SKIPPED (lastStatus 'skipped:delta_unchanged'; runsCount/
  // lastFiredAt untouched — the atomic claim already slid nextRunAt, so the
  // cadence slides and no run/maxRuns budget is consumed; the speculative
  // daily-cap token is REFUNDED like the busy/error paths below, 94bb9c2f).
  // A first evaluation (baseline), any delta, a probe error (FAIL-OPEN — a
  // gate failure must never silence a schedule), or an overdue heartbeat
  // fires normally. Fresh markers persist ONLY when the run actually starts
  // (review: a pre-fire persist let a busy lane's +3-min re-arm read the new
  // marker as "unchanged" and silently drop the wake) — the started branch
  // below writes them under the same optimistic Json-equals guard, so a
  // concurrent update_schedule replacement wins and a crash just re-fires
  // the delta next tick (fail-open).
  let deltaFireGate: { original: unknown; updated: DeltaGate } | null = null;
  let deltaDiffSnippet: string | undefined;
  // WI-C (2026-09-25): a shadow delta_material decision that FIRES is no longer
  // closed with actual:null here — its stash rides the fired run and the
  // finalize labels it from what the run did (decision-outcome-labels.ts).
  let deltaDecision: DecisionStash | null = null;
  if (s.kind === 'recurring' && (s as any).deltaGate != null) {
    try {
      const gate = parseStoredDeltaGate((s as any).deltaGate);
      if (!gate) {
        logger.warn(`coding schedule: ${s.id} has an unreadable deltaGate (fail-open — firing proceeds)`);
      } else {
        const verdict = await evaluateDeltaGate(gate, { now, lastFiredAt: s.lastFiredAt });
        if (!verdict.fire) {
          // SKIP: stamp the skip + advance checkedAt (the optimistic
          // Json-equals guard lets a concurrent gate replacement win —
          // lastStatus still stamps either way).
          const skipWrite = await prisma.chatSchedule.updateMany({
            where: { id: s.id, deltaGate: { equals: (s as any).deltaGate } },
            data: { lastStatus: 'skipped:delta_unchanged', deltaGate: verdict.gate as any },
          }).catch(() => ({ count: 0 }));
          if (skipWrite.count === 0) {
            await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: 'skipped:delta_unchanged' } }).catch(() => {});
          }
          // dailyCapExceeded reserved its token INCR-first; a delta skip
          // started no run, so refund it exactly like the busy/error paths
          // below — otherwise pure skips drain the chat's daily cap.
          await refundDailyCapToken(s.sessionId);
          logger.info(`coding schedule: ${s.id} skipped (delta_unchanged) — ${gate.probes.length} probe(s) unchanged`);
          // Dead-source alarm (FO firing 9): an unchanged read PROVED the
          // probe source answers — clear any error streak so a recovered
          // source never alarms and a re-dying one re-alarms.
          await resetDeltaGateErrorStreak(s.id);
          return { outcome: 'skipped', reason: 'delta_unchanged' };
        }
        // DECISION GATE — DELTA MATERIALITY (2026-09-24): a probe DID change,
        // but is the change the kind of event this lane waits for, or noise
        // (a timestamp, a counter, a rotating id)? SHADOW records; ACT skips
        // a confidently immaterial delta exactly like an unchanged one
        // (markers persisted so the same churn is not re-judged next tick;
        // the heartbeat floor still fires). Fail-open to firing.
        if (verdict.reason === 'delta') {
          const dmode = decisionMode('delta_material');
          if (dmode !== 'off') {
            try {
              // E5 (2026-09-25): the state gains the eval doc's "last run
              // one-line outcome" — what the PREVIOUS delta-gated firing of
              // this lane measurably did (its labelled outcome row), so the
              // gate can tell a status flip the lane acted on from churn it
              // only noted. Harness-derived, fail-open (absent on any error).
              const lastRunOutcome = await deltaMaterialLastRunOutcome(s, now);
              const gateAnswer = await decide(
                {
                  schedule_prompt: String((s as any).prompt || '').slice(0, 2500),
                  watched_change: String(verdict.detail || '').slice(0, 1500),
                  ...(lastRunOutcome ? { last_run_outcome: lastRunOutcome } : {}),
                },
                {
                  material: {
                    type: 'noul',
                    instructions: 'The watched value changed in a way that matters for what this schedule exists to do — the scheduled run would have real work to act on now.',
                    criteria: {
                      true: 'the change is the kind of event the schedule waits for (a status flip, a new result, a finished job, a new version or release, a failure)',
                      false: 'the change is cosmetic or noise (a timestamp, a counter, a rotating id, whitespace, unrelated churn) that the run would only note and ignore',
                    },
                  },
                },
                { purpose: 'delta_material', timeoutMs: 4000, sessionId: s.sessionId },
              );
              if (gateAnswer) {
                const p = (gateAnswer.answers.material as { noul: number }).noul;
                const threshold = decisionThreshold('delta_material', 0.85);
                // E2 (2026-09-25): the RESULT's mode gates acting (an uncalibrated backend answers as 'shadow').
                if (gateAnswer.mode === 'act' && p <= 1 - threshold) {
                  const skipWrite = await prisma.chatSchedule.updateMany({
                    where: { id: s.id, deltaGate: { equals: (s as any).deltaGate } },
                    data: { lastStatus: 'skipped:delta_immaterial', deltaGate: verdict.gate as any },
                  }).catch(() => ({ count: 0 }));
                  if (skipWrite.count === 0) {
                    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: 'skipped:delta_immaterial' } }).catch(() => {});
                  }
                  await refundDailyCapToken(s.sessionId);
                  recordDecisionOutcome(gateAnswer, 'delta_material', { question: 'material', actual: null, acted: true, sessionId: s.sessionId, note: (verdict.detail || '').slice(0, 120) });
                  logger.info(`coding schedule: ${s.id} skipped (delta_immaterial) — decision gate judged the change immaterial (material ${p.toFixed(2)}): ${(verdict.detail || '').slice(0, 120)}`);
                  await resetDeltaGateErrorStreak(s.id);
                  return { outcome: 'skipped', reason: 'delta_immaterial' };
                }
                deltaDecision = stashDecision(gateAnswer, 'delta_material');
              }
            } catch (err: any) {
              logger.warn(`coding schedule: ${s.id} delta materiality gate failed open (${err?.message || err}) — firing`);
            }
          }
        }
        if (verdict.markersChanged) deltaFireGate = { original: (s as any).deltaGate, updated: verdict.gate };
        if (verdict.diffSnippet) deltaDiffSnippet = verdict.diffSnippet;
        if (verdict.reason === 'error') {
          // Dead-source alarm (FO firing 9): count CONSECUTIVE error verdicts
          // (a thrown evaluation fails open in the catch below and does NOT
          // count — only a real probe failure streak is a dead source).
          await recordDeltaGateErrorStreak(s.id, s.sessionId, verdict.detail ?? '');
        } else {
          // baseline / delta / heartbeat all evaluated the probes cleanly.
          await resetDeltaGateErrorStreak(s.id);
        }
        logger.info(`coding schedule: ${s.id} delta gate → fire (${verdict.reason}${verdict.detail ? ` — ${verdict.detail}` : ''})`);
      }
    } catch (err: any) {
      logger.warn(`coding schedule: delta gate errored for ${s.id} (fail-open — firing proceeds): ${err?.message ?? err}`);
    }
  }

  // DECISION GATE — SWEEP PRE-TRIAGE (N2, 2026-09-25; platform/sweep-triage.ts):
  // a stock fleet/project SWEEP firing is judged over a CODE-COMPUTED delta
  // since the previous sweep. SHADOW (default): the firing is unchanged and the
  // stash rides the run like delta_material's does. ACT (designed, not enabled):
  // a confidently quiet sweep is skipped exactly like a delta skip (lastStatus
  // 'skipped:sweep_quiet:<n>', cap token refunded, no run/maxRuns budget), with
  // a heartbeat floor inside the leaf. A delta-gated row is never re-judged
  // here (one stash per firing). Fail-open to firing.
  let sweepDecision: DecisionStash | null = null;
  // agent-decisions 2026-09-27: once supervisor_turn_noop is in ACT it REPLACES
  // sweep_triage at this site (one act consumer per firing); while it is shadow
  // both are asked and both stashes ride the run (DecisionStash.also).
  const turnNoopGoverns = supervisorTurnNoopActive();
  const askSweepTriage = !deltaDecision && s.kind === 'recurring' && !turnNoopGoverns;
  // DECISION GATE — SUPERVISOR TURN PRE-TRIAGE (agent-decisions 2026-09-27;
  // platform/supervisor-turn-noop.ts, sweep origin): a stock fleet/project
  // SWEEP firing is judged over the TARGET's own record (7-day no-op / action
  // rates, consecutive no-ops, last action, last notes, board counts) + the
  // hook events still pending for it. SHADOW (default): the firing is
  // unchanged and the stash rides the run as a SIBLING of the sweep stash.
  // ACT (designed, admitted by the readiness ruler only): a confidently quiet
  // turn with no new input / alarm / cap bypass is skipped exactly like a
  // sweep_triage skip (lastStatus 'skipped:turn_noop:<n>', cap token refunded,
  // wake_parked reason 'turn_noop'), bounded by the heartbeat floor inside the
  // leaf. Fail-open to firing.
  // Fixer 2026-09-27: asked CONCURRENTLY with the sweep triage under the
  // sibling's wall clock (facts 1.5 s + decide 4 s inside snapshot 8 s + decide
  // 4 s) — the shadow ask adds no serial latency to the 30 s sweeper tick, and
  // its two pending-input queries run only when the purpose is consulted at all.
  const askTurnNoop = !deltaDecision && s.kind === 'recurring' && !!classifySweepPrompt(s.prompt) && supervisorTurnNoopConsulted();
  let turnNoopStash: DecisionStash | null = null;
  // MATERIAL-CHANGE GATE (audit 2026-10-08 W6-2; platform/supervisor-wake-ledger.ts):
  // a stock SWEEP firing on a supervisor chat is skipped when nothing material
  // happened since the supervisor's last completed wake (heartbeat floor of N h;
  // a lane idle while holding in-progress work is material for a sweep). Asked
  // CONCURRENTLY with the Jev asks above (they run shadow beside it — capped
  // while it acts); fail-open to firing. Kill switch SUPERVISOR_MATERIAL_GATE_DISABLED=1.
  const askMaterialGate = s.kind === 'recurring' && !!classifySweepPrompt(s.prompt);
  const [sweepTriage, turnTriage, materialGate] = await Promise.all([
    askSweepTriage
      ? Promise.resolve()
          .then(() => preTriageSweepFiring(
            { id: s.id, sessionId: s.sessionId, prompt: s.prompt, lastFiredAt: s.lastFiredAt, intervalSec: s.intervalSec, lastStatus: s.lastStatus },
            now,
          ))
          .catch((err: any) => { logger.warn(`coding schedule: ${s.id} sweep pre-triage failed open (${err?.message ?? err}) — firing`); return null; })
      : Promise.resolve(null),
    askTurnNoop
      ? Promise.resolve()
          .then(() => loadSweepPendingInputs(s.sessionId))
          .then((pending: TurnNoopPendingInput[]) => preTriageSupervisorTurn({ origin: 'sweep', chatId: s.sessionId, pending, consecutiveSkips: consecutiveTurnNoopSkips(s.lastStatus), now }))
          .catch((err: any) => { logger.warn(`coding schedule: ${s.id} supervisor turn pre-triage failed open (${err?.message ?? err}) — firing`); return null; })
      : Promise.resolve(null),
    askMaterialGate
      ? materialGateForSweep({ chatId: s.sessionId }).catch((): MaterialGateResult | null => null)
      : Promise.resolve(null as MaterialGateResult | null),
  ]);
  if (sweepTriage?.skip) {
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: sweepSkipStatus(sweepTriage.skip.consecutive) } }).catch(() => {});
    await refundDailyCapToken(s.sessionId);
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SCHEDULE_SWEEP_SKIP, sessionId: s.sessionId,
      meta: { scheduleId: s.id, sweep: sweepTriage.skip.sweep, needsTurn: Number(sweepTriage.skip.needsTurn.toFixed(3)), consecutive: sweepTriage.skip.consecutive },
    });
    logger.info(`coding schedule: ${s.id} skipped (sweep_quiet) — decision gate judged the ${sweepTriage.skip.sweep} sweep a no-op (needs_turn ${sweepTriage.skip.needsTurn.toFixed(2)}, consecutive ${sweepTriage.skip.consecutive})`);
    // The concurrent turn-noop ask (shadow) never started a turn — close it unlabelled so it still pairs.
    closeUnstartedTurnNoop(turnTriage?.stash ?? null, s.sessionId, 'sweep_triage skip');
    return { outcome: 'skipped', reason: 'sweep_quiet' };
  }
  sweepDecision = sweepTriage?.stash ?? null;
  if (turnTriage?.skip) {
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: turnNoopSkipStatus(turnTriage.skip.consecutive) } }).catch(() => {});
    await refundDailyCapToken(s.sessionId);
    logger.info(`coding schedule: ${s.id} skipped (turn_noop) — decision gate judged the sweep turn a no-op (will_act ${turnTriage.skip.p.toFixed(2)}, consecutive ${turnTriage.skip.consecutive})`);
    return { outcome: 'skipped', reason: 'turn_noop' };
  }
  turnNoopStash = turnTriage?.stash ?? null;
  // W6-2: record the deterministic verdict beside the Jev shadow asks, then skip a non-material sweep.
  if (materialGate) recordMaterialGateAgreement(materialGate, [sweepDecision, turnNoopStash]);
  if (materialGate?.skip) {
    // SUP-WAKE-TIERS (2026-10-20): a progress-only sweep whose source lanes drive themselves is held
    // (lastStatus 'skipped:progress_self_driving'); the next wake's diff still lists what it saw.
    const progressHold = materialGate.skipReason === 'progress_self_driving';
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: progressHold ? SCHEDULE_STATUS_PROGRESS_SELF_DRIVING : SCHEDULE_STATUS_NO_MATERIAL_CHANGE } }).catch(() => {});
    await refundDailyCapToken(s.sessionId);
    void closeStashesForGateSkip([sweepDecision, turnNoopStash], s.sessionId, 'sweep');
    if (progressHold) {
      logger.info(`coding schedule: ${s.id} skipped (progress_self_driving) — progress only (${(materialGate.verdict?.reasons ?? []).join(', ')}) and every source lane is driving itself, ${materialGate.verdict?.sinceMin ?? '?'} min since the supervisor's last wake (SUP-WAKE-TIERS 2026-10-20)`);
      return { outcome: 'skipped', reason: 'progress_self_driving' };
    }
    logger.info(`coding schedule: ${s.id} skipped (no_material_change) — nothing material since the supervisor's last wake ${materialGate.verdict?.sinceMin ?? '?'} min ago (audit 2026-10-08 W6)`);
    return { outcome: 'skipped', reason: 'no_material_change' };
  }
  // DECISION GATE — SUPERSEDED FIRING (N7, 2026-09-25; coding/firing-superseded-gate.ts):
  // a firing that sat busy-parked (busySkips > 0) and now claims a free lane is
  // judged against the run that held the lane — did it already do this
  // firing's work? Eligibility is bounded inside the leaf (recurring +
  // machine-authored + not owner-subscribed; one-shots and owner rows never).
  // SHADOW (default): the firing is unchanged and the stash rides the run;
  // ACT (designed, not enabled — keyed on the RESULT's mode): a confident
  // drop/merge skips the firing (lastStatus 'skipped:superseded' |
  // 'skipped:merged_next', cap token refunded, busySkips reset, the row keeps
  // the nextRunAt the claim slid to). Fail-open. (The pre-2026-09-28 "one stash per
  // firing" rule is gone — see E09 below.)
  // backlog E09 (2026-09-28): the gate is asked for EVERY eligible parked row —
  // a busy-parked stock sweep already carries the sweep_triage stash, and the
  // old `!deltaDecision && !sweepDecision` guard meant the ask NEVER happened
  // (0 decision rows all-time). With a primary stash present the superseded
  // stash rides as a SIBLING (supersededAskEligibleAtSite).
  let parkedGate: FiringSupersededResult | null = null;
  const otherStash: DecisionStash | null = deltaDecision ?? sweepDecision;
  if (supersededAskEligibleAtSite(s)) {
    try {
      parkedGate = await preGateParkedFiring(s, now);
      if (parkedGate.skip) {
        const { disposition, confidence, finishedRunId } = parkedGate.skip;
        await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: SUPERSEDED_SKIP_STATUS[disposition], busySkips: 0 } }).catch(() => {});
        await refundDailyCapToken(s.sessionId);
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_SUPERSEDED_SKIP, sessionId: s.sessionId,
          meta: { scheduleId: s.id, disposition, confidence: Number(confidence.toFixed(3)), finishedRunId, busySkips: s.busySkips },
        });
        logger.info(`coding schedule: ${s.id} skipped (${disposition}) — decision gate judged the parked firing superseded by run ${finishedRunId.slice(0, 8)} (confidence ${confidence.toFixed(2)}, parked ${s.busySkips * BUSY_REARM_MIN}m)`);
        // The sibling asks (sweep / delta stash, turn-noop) never started a turn — close them unlabelled so they still pair.
        if (otherStash) {
          recordDecisionOutcome(reconstructDecision(otherStash), deltaDecision ? 'delta_material' : 'sweep_triage', {
            question: deltaDecision ? 'material' : SWEEP_TRIAGE_QUESTION, actual: null, acted: false, sessionId: s.sessionId, note: `not started: firing_superseded skip (${disposition})`,
          });
        }
        closeUnstartedTurnNoop(turnNoopStash, s.sessionId, `firing_superseded skip (${disposition})`);
        return { outcome: 'skipped', reason: disposition };
      }
    } catch (err: any) {
      logger.warn(`coding schedule: ${s.id} superseded-firing gate failed open (${err?.message ?? err}) — firing`);
    }
  }
  const supersededDecision: DecisionStash | null = parkedGate?.stash ?? null;
  // ONE PRIMARY stash rides the firing: the delta gate's (delta-gated rows), the
  // sweep triage's (stock sweeps) or the superseded-firing gate's (parked rows
  // nothing else judged); its purpose/question decide the close-out. A
  // superseded stash beside a delta / sweep stash rides as a SIBLING (E09).
  const primaryDecision = deltaDecision ?? sweepDecision ?? supersededDecision;
  const supersededSibling: DecisionStash | null = otherStash && supersededDecision ? supersededDecision : null;
  const firingPurpose = deltaDecision ? 'delta_material' : sweepDecision ? 'sweep_triage' : 'firing_superseded';
  const firingQuestion = deltaDecision ? 'material' : sweepDecision ? SWEEP_TRIAGE_QUESTION : FIRING_SUPERSEDED_QUESTION;
  // agent-decisions 2026-09-27: the supervisor_turn_noop stash rides as a SIBLING
  // of the primary stash (or alone when no other purpose asked) — the finalize
  // labels every rider from the same run evidence. E09: so does the superseded stash.
  const firingDecision = withSiblingStash(withSiblingStash(primaryDecision, turnNoopStash), supersededSibling);

  try {
    const res = await fireScheduleTarget({
      ...s,
      ...(firingDecision ? { decision: firingDecision } : {}),
      ...(cadence.stretch ? { cadenceStretch: cadence.stretch } : {}),
      ...(cadence.blockBackoff ? { blockStreakBackoff: cadence.blockBackoff } : {}),
      ...(deltaDiffSnippet ? { deltaDiffSnippet } : {}),
      // One-shot chain (finding B1): a recurring-like link takes the busy
      // re-arm + busySkips path, not queue-behind-busy.
      ...(onceChainRecurringLike ? { onceChainRecurringLike: true } : {}),
    });
    // build 2026-10-08 D-1: a firing that handed its prompt to a run is a delegation task on the schedule's own chat (SHADOW).
    if (res.started) {
      recordDelegationTask({
        kind: 'schedule_firing', source: 'schedule', userId: s.userId, parentChatId: s.sessionId, childChatId: s.sessionId,
        childRef: s.id, brief: s.prompt, deliveredAs: res.steered ? 'steer' : res.queued ? 'queued' : 'started',
        origin: s.promptSetBy === 'user' || s.ownerSubscribed === true ? 'user' : 'machine',
      });
    }
    // WI-C: a stash reaches a finalize only when a run STARTED and carried it;
    // otherwise (busy re-arm, steer, plain-chat queue) close the decision row
    // here, unlabelled, so every decision still pairs with one outcome.
    if (primaryDecision && !(res.started && res.decisionDeferred)) {
      recordDecisionOutcome(reconstructDecision(primaryDecision), firingPurpose, {
        question: firingQuestion, actual: null, acted: false, sessionId: s.sessionId,
        note: res.started ? 'fired (steered/queued — outcome not attributable)' : `not started: ${res.reason ?? 'unknown'}`,
      });
    }
    if (turnNoopStash && !(res.started && res.decisionDeferred)) {
      closeUnstartedTurnNoop(turnNoopStash, s.sessionId, res.started ? 'fired (steered/queued — outcome not attributable)' : (res.reason ?? 'unknown'));
    }
    if (supersededSibling && !(res.started && res.decisionDeferred)) {
      closeUnstartedSupersededStash(supersededSibling, s.sessionId, res.started ? 'fired (steered/queued — outcome not attributable)' : (res.reason ?? 'unknown'));
    }
    if (res.started) {
      // Delta gate (ticket 0b1dbe75): the post-eval markers persist ONLY on
      // a real start (a busy re-arm must keep the OLD marker so the delta
      // re-attempts the fire) — same optimistic Json-equals guard; a
      // concurrently replaced gate wins and re-baselines next firing.
      if (deltaFireGate) {
        await prisma.chatSchedule.updateMany({
          where: { id: s.id, deltaGate: { equals: deltaFireGate.original as any } },
          data: { deltaGate: deltaFireGate.updated as any },
        }).catch(() => {});
      }
      // Only a REAL run consumes the budget; evaluate the cap after the bump.
      const nextRunsCount = s.runsCount + 1;
      const reachedCap = s.kind === 'once' || (s.maxRuns != null && nextRunsCount >= s.maxRuns);
      // SLIDING expiry: a recurring schedule that keeps firing stays alive —
      // expiry slides to 30 days from the LAST successful run. Before this,
      // expiresAt was fixed at creation, so a nightly loop silently lapsed
      // after 30 days (prod session b92ef13f). Abandoned/never-firing rows
      // still lapse; MAX_RUNS + the daily cap remain the runaway bounds.
      const slide = (s.kind === 'recurring' && !reachedCap)
        ? { expiresAt: new Date(now.getTime() + MAX_LIFETIME_MS) }
        : {};
      // Cancel-mid-fire race (review finding 1, fbe65673): an UNCONDITIONAL
      // bump would overwrite a cancel landing between the fire-time re-check
      // and this write — resurrecting a cancelled recurring schedule
      // (enabled:true, lastStatus 'started'). updateMany on enabled:true:
      // count 0 ⇒ the cancel won; the just-queued run is then dropped by the
      // executor's claim-time stale-firing guard.
      // Crash-window fix (shortfall hunt f24): when this fire consumed the
      // FINAL allowed run, the successor is armed BEFORE this disable write.
      // The old order (bump first, renew after) left a gap: a hard process
      // death (routine blue-green deploy kill) between the two writes
      // stranded the lane PERMANENTLY deaf — the sweep only reads
      // enabled:true rows, so the row was never revisited, and every
      // backstop (terminal notice, disable event, stopped-schedule alert)
      // queued after the renewal inside the same lost window. Renewal-first
      // closes it: the successor (or its DB-UNIQUE renewedFromId key) is
      // durable before the lane's only enabled row goes dark, and a crash
      // after the renewal but before the bump simply re-runs this branch
      // next tick (idempotent) and completes the stop.
      let renewOut: RenewRefusal = {};
      let successorId: string | null = null;
      if (reachedCap && s.kind === 'recurring') {
        successorId = await maybeRenewOnExhaustion(s, renewOut);
      }
      const bump = await prisma.chatSchedule.updateMany({
        where: { id: s.id, enabled: true },
        // lastFiredAt stamps HERE — on the actual fire, never at claim
        // (P3 pin 14a); a consumed final run also records disabledAt, and
        // a real start clears the busy-skip streak (v1#33).
        data: { runsCount: nextRunsCount, enabled: !reachedCap, lastStatus: 'started', lastFiredAt: now, busySkips: 0, ...(reachedCap ? { disabledAt: now } : {}), ...slide },
      }).catch(() => ({ count: 0 }));
      if (bump.count === 0) {
        logger.info(`coding schedule: ${s.id} cancelled mid-fire — post-fire bump skipped (cancel wins)`);
        // Cancel-race resurrection guard (f24): the renewal above ran BEFORE
        // the cancel landed, so a FRESH successor minted by this fire may now
        // be armed on top of a deliberately cancelled loop — exactly the
        // resurrection fbe65673's bump guard exists to prevent, one write
        // later. Tear down only a successor THIS fire created (renewOut.
        // createdId, renewedFromId = s.id): an adopted/existing/P2002-winner
        // row predates this fire and must survive. Enabled:false + disabled
        // 'cancelled' (never delete — the renewedFromId audit trail stays).
        if (renewOut.createdId) {
          await prisma.chatSchedule.updateMany({
            where: { id: renewOut.createdId, renewedFromId: s.id, enabled: true },
            data: { enabled: false, lastStatus: 'cancelled', disabledAt: now },
          }).then((r) => {
            if (r.count > 0) {
              logger.info(`coding schedule: cancelled mid-fire — tore down fresh successor ${renewOut.createdId} (cancel wins over renewal)`);
            }
          }).catch(() => {});
        }
        renewOut = {};
        successorId = null;
      }
      // wake-cadence-2: a REAL start (not a steer) clears the "previous firing
      // was steered" marker the adaptive stretch reads at the next claim.
      if (!res.steered && s.kind === 'recurring') {
        await redisClient.del(`cm:sched:steered:${s.id}`).catch(() => {});
      }
      // N7 (2026-09-25) — the "parked firing claimed after a finished run"
      // metric (doc §5: add it FIRST): a firing that had been busy-parked
      // actually started once the lane freed. Independent of the gate (mode
      // off still records it); the gate's facts enrich the row when present.
      if (s.busySkips > 0) {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_PARKED_CLAIM, sessionId: s.sessionId, value: s.busySkips,
          meta: {
            scheduleId: s.id, busySkips: s.busySkips, parkedMin: s.busySkips * BUSY_REARM_MIN, kind: s.kind, promptSetBy: s.promptSetBy ?? null,
            ...(parkedGate?.facts ? { finishedRunId: parkedGate.facts.runId, finishedAgoMin: parkedGate.facts.finishedAgoMin, finishedRunNote: parkedGate.facts.noteKind, ownFiring: parkedGate.facts.wasThisSchedulesFiring } : {}),
            ...(parkedGate?.decision ? { decisionId: parkedGate.decision.id } : {}),
            ...(parkedGate?.ineligible ? { gate: parkedGate.ineligible } : {}),
          },
        });
      }
      logger.info(`coding schedule: fired ${s.id} (run ${nextRunsCount}${s.maxRuns ? '/' + s.maxRuns : ''}${reachedCap ? ', done' : ''}${res.queued ? ', queued behind busy' : ''}${res.steered ? ', steered into the active run' : ''})`);
      // A recurring schedule that just consumed its FINAL allowed run ends
      // here — tell the owner (one-shots complete by design, stay quiet).
      // bump.count===0 means a mid-fire cancel won (fbe65673): the cancel
      // path emits its own 'cancelled' disable event + notice, so this
      // terminal block must stay silent (f24).
      if (reachedCap && s.kind === 'recurring' && bump.count !== 0) {
        // renewOnExhaustion (v1#14) already ran ABOVE — before the disable
        // write (f24 crash-window fix) — so schedule_disabled carries
        // successorId (⇒ not alarm-class) and the lane never goes deaf. A
        // lost bump (mid-fire cancel) nulls successorId/renewOut in the
        // guard above, so a cancelled loop also never emits a renewal note.
        if (successorId) {
          await notifyScheduleTerminalOnce(s, `hit its ${s.maxRuns}-run cap (${nextRunsCount} runs); a same-cadence successor schedule ${successorId} is already armed (renewOnExhaustion), so this loop continues`).catch(() => {});
        } else {
          // A governor refusal (finding B2) names its reason in the 🛑 note.
          await notifyScheduleTerminalOnce(s, `hit its ${s.maxRuns}-run cap (${nextRunsCount} runs)${renewOut.reason ? `; auto-renew refused — ${renewOut.reason}` : ''}`).catch(() => {});
        }
        // Supervisor-visible (forensics fix 2). One-shot completions stay
        // quiet here too — their run already emits run_completed.
        await emitScheduleDisabled(s, 'max_runs', nextRunsCount,
          successorId ? { successorId } : (renewOut.reason ? { detail: `auto-renew refused — ${renewOut.reason}` } : undefined));
        // Owner-decision fast lane (SA0906): the just-fired run keeps the
        // lane "alive" for 6h, so a self-renewing chain's spent link never
        // files — only a lane that then goes silent does. A successor makes
        // the re-check moot entirely.
        if (!successorId) await queueStoppedScheduleAlertSafe(s.id, 'max_runs');
      }
      return { outcome: 'started' };
    } else {
      // Skipped (busy / not-runnable). Do NOT consume the budget. If busy, re-arm
      // SOON for BOTH once and recurring so a one-shot isn't silently lost.
      // Refund the speculative daily-cap token reserved above — a chat busy
      // for hours re-arms every ~3 min and each retry burned one token
      // (feedback 94bb9c2f: 85/144 consumed with only 4 real runs).
      await refundDailyCapToken(s.sessionId);
      // wake-cadence-6 (2026-09-27 tt-rd audit): the flat 3-min re-arm logged
      // ~45 busy-skips per real firing on a 30-min row colliding with 135-min
      // runs (1,357 rows = retries of ~26 firings/day) and read as a storm.
      // Geometric backoff on the persisted streak: 3 → 6 → 12 → 24 min,
      // capped at half the cadence (one-shots keep the flat 3 min); the
      // alarm crossings below are unchanged.
      const reArm = res.reason === 'busy'
        ? { nextRunAt: new Date(now.getTime() + busyRearmDelayMs(s.busySkips ?? 0, s.kind === 'recurring' ? s.intervalSec : null)) }
        // ALLCOMPLETE-CHARTER-TERMINATION: an idle skip carries its stretched next firing (≤ 24 h).
        : res.reason === 'all_complete_idle' && res.nextRunAt instanceof Date && Number.isFinite(res.nextRunAt.getTime())
          ? { nextRunAt: res.nextRunAt }
          : {};
      // 'obsolete' (continuation guard, fb8b609f) is terminal for the row:
      // the work it was scheduled to resume is already done, so the one-shot
      // must not re-arm into a skip-every-15-min loop.
      // ARCHIVED-TARGET-RETIRE (a, 2026-10-20): 'archived' is terminal too —
      // the target chat is archived (a stop), so the row is PAUSED
      // (enabled:false, lastStatus 'paused:archived', cancelledBy 'machine')
      // instead of sliding its nextRunAt into a refusal every interval (prod:
      // 821 refused rows / 7 d). The id is remembered and the chat's restore
      // re-enables exactly it. Kill switch ARCHIVED_TARGET_RETIRE_DISABLED=1
      // restores the skip-and-slide row byte-for-byte.
      const archivedRetire = res.reason === 'archived' && !archivedTargetRetireDisabled();
      // ALLCOMPLETE-CHARTER-TERMINATION (opt-in SCHEDULE_CHARTER_TERMINATION_ENFORCE): a machine row
      // whose lane charter is done is PAUSED (resumable) — never cancelled.
      const charterRetire = res.reason === 'charter_done';
      const terminal = res.reason === 'obsolete'
        ? { enabled: false, disabledAt: now }
        : archivedRetire || charterRetire ? { enabled: false, disabledAt: now, cancelledBy: 'machine' } : {};
      // Busy-skip streak (v1#33): persisted per schedule so a lane held
      // hostage by ONE wedged run is visible — the +3 min re-arm otherwise
      // made the watchdog read the lane as healthy forever.
      const busyBump = res.reason === 'busy' ? { busySkips: { increment: 1 } as const } : {};
      // ALLCOMPLETE-CHARTER-TERMINATION review fix: the charter pause is a GUARDED write on a still-enabled row
      // (an owner cancel / resume landing mid-fire is never overwritten) and only a write that landed is
      // recorded 'retired' + emits schedule_disabled; a lost / failed write records 'retire_lost'.
      const charterPaused = charterRetire
        ? Number((await prisma.chatSchedule.updateMany({
          where: { id: s.id, enabled: true },
          data: { lastStatus: CHARTER_DONE_LAST_STATUS, ...terminal },
        }).catch(() => null))?.count ?? 0) > 0
        : false;
      const updated = charterRetire ? null : await prisma.chatSchedule.update({
        where: { id: s.id },
        data: { lastStatus: archivedRetire ? ARCHIVED_SCHEDULE_LAST_STATUS : `skipped:${res.reason || 'unknown'}`, ...reArm, ...terminal, ...busyBump },
      }).catch(() => null);
      if (charterRetire) {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_ALLCOMPLETE_FIRING, sessionId: s.sessionId,
          meta: { scheduleId: s.id, action: charterPaused ? 'retired' : 'retire_lost', why: res.detail ?? null, followUp: true },
        });
        if (charterPaused) await emitScheduleDisabled(s, 'charter_done', s.runsCount, res.detail ? { detail: res.detail } : undefined).catch(() => {});
      }
      if (archivedRetire && updated) {
        await rememberArchivePausedSchedules(s.sessionId, [s.id]);
        await emitScheduleDisabled(s, 'target_archived', s.runsCount).catch(() => {});
        recordArchivedTargetRetire(s.sessionId, { surface: 'schedule', action: 'paused', seam: 'sweeper', chatId: s.sessionId, scheduleId: s.id, kind: s.kind, promptSetBy: s.promptSetBy ?? null });
        logger.info(`coding schedule: ${s.id} paused — its chat ${s.sessionId.slice(0, 8)} is ARCHIVED (archived-target-retire; a restore re-arms it)`);
      }
      // Alarm on threshold CROSSINGS — 3, 10, then every 25 (a real start
      // or an owner resume resets the counter). The old strict ===3 fired
      // once per streak and NEVER again (one lane reached 75 skips
      // silently); busySkipAlarmLevel derives the crossing from the
      // persisted count, so a swallowed update cannot skip a level. Name
      // the run that holds the lane so the supervisor/owner can stop or
      // steer IT, not the schedule.
      const busySkips = res.reason === 'busy' && typeof (updated as any)?.busySkips === 'number'
        ? ((updated as any).busySkips as number)
        : null;
      if (busySkips !== null && busySkipAlarmLevel(busySkips) > busySkipAlarmLevel(busySkips - 1)) {
        const blocking = await prisma.agentRun.findFirst({
          where: { sessionId: s.sessionId, status: { in: ['running', 'queued'] } },
          orderBy: { createdAt: 'desc' },
          select: { id: true, status: true, startedAt: true },
        }).catch(() => null);
        // dae56e70: NO blocking row is NOT proof of a cross-process claim.
        // An unrunnable session-ROW state ('archived'/'error') fails
        // queueAgentRun's ready-gate on every start while agent_runs stays
        // empty — the 0afa0737 phantom-busy incident read exactly like a
        // leaked Redis claim, and the old label sent investigators chasing
        // one. Name the row state when it explains the busy; keep the
        // cross-process fallback only when the row looks runnable (or the
        // target is a plain chat with no coding-state row at all).
        let rowStatus: string | null = null;
        if (!blocking) {
          try {
            rowStatus = (await prisma.chatCodingState.findUnique({
              where: { id: s.sessionId },
              select: { status: true },
            }))?.status ?? null;
          } catch { rowStatus = null; } // best-effort attribution — never break the alarm
        }
        const blockerKind: BusySkipBlockerKind = blocking ? 'run' : rowStatus && rowStatus !== 'ready' ? 'stuck_row' : 'outside';
        const blockingLabel = blocking
          ? `run ${blocking.id} (${blocking.status}${blocking.startedAt ? `, started ${blocking.startedAt.toISOString()}` : ''})`
          : rowStatus && rowStatus !== 'ready'
            ? `no live run — the coding-session row is stuck at status '${rowStatus}' (every start fails the ready-gate; an unrunnable satellite state, not a claim)`
            : 'a run outside agent_runs (plain-chat lane or cross-instance claim)';
        // ≥10 skips: the reader needs the HOW, not just the WHAT — say
        // where the blocker lives so finding it takes no archaeology.
        const escalation = busySkips >= BUSY_SKIP_ALARM_ESCALATE
          ? ` To find the blocker: this is session ${s.sessionId} — check the live-run lock (Redis cm:liverun:${s.sessionId}) or a long/wedged run holding the lane.`
          : '';
        // Gate flip 2026-09-11 (owner: full steam): the crossing LOGS instead
        // of waking the Fleet Supervisor (192 wakes / 48h, 100% false-positive
        // — every "blocking" run completed normally; 59 were the supervisor
        // alarming ITSELF) — opt-in BUSY_SKIP_ALARM_HOOK=1 restores the
        // attention_needed hook, and then only from the ≥10-skip crossing (the
        // 3-skip level = 9 minutes busy, under the p50 32-min legitimate run).
        if (process.env.BUSY_SKIP_ALARM_HOOK === '1' && busySkips >= BUSY_SKIP_ALARM_ESCALATE) {
          await emitHookEventSafe(
            s.sessionId, 'attention_needed',
            `Schedule ${s.id}: ${busySkips} consecutive firings were skipped because the chat is BUSY — the lane is blocked by ${blockingLabel}. If that run is wedged, stop it; the schedule keeps re-arming every ~3 min but produces nothing while the lane is held.${escalation}`,
            { scheduleId: s.id, sessionId: s.sessionId, busySkips, ...(blocking?.id ? { runId: blocking.id } : {}) },
          );
        }
        // The LINE is the record at every crossing; it is warn only for a
        // ≥10-skip crossing with a named blocker (tolerated cases — the
        // 3-skip level, a plain-chat lane's own turn — log at info).
        logger[busySkipAlarmLogLevel(busySkips, blockerKind)](`coding schedule: ${s.id} hit ${busySkips} consecutive busy-skips (blocking: ${blockingLabel})`);
      }
      // Supervisor-visible (forensics fix 2): the obsolete staleness
      // disable is an enabled:false flip like any other.
      if (res.reason === 'obsolete') await emitScheduleDisabled(s, 'obsolete', s.runsCount);
      // Telemetry (remediation P0): busy skips are the congestion signal —
      // a chat busy for hours re-arms every ~3 min, each retry one row.
      if (res.reason === 'busy') {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_BUSY_SKIP,
          sessionId: s.sessionId,
          meta: { scheduleId: s.id },
        });
      }
      logger.info(`coding schedule: ${s.id} skipped (${res.reason})`);
      return { outcome: 'skipped', reason: res.reason || 'unknown' };
    }
  } catch (err: any) {
    await refundDailyCapToken(s.sessionId); // no run started — the reserved token was speculative
    await prisma.chatSchedule.update({ where: { id: s.id }, data: { lastStatus: `error:${String(err?.message).slice(0, 60)}` } }).catch(() => {});
    logger.warn(`coding schedule: fire ${s.id} errored — ${err?.message}`);
    return { outcome: 'error', message: String(err?.message ?? err).slice(0, 120) };
  }
}

/** fireDueScheduleNow outcomes beyond the row pass itself. */
export type FireNowOutcome = DueRowOutcome | { outcome: 'not_due' } | { outcome: 'not_found' } | { outcome: 'retiring' };

/**
 * Schedule priority — direct fire (autonomy loop #10, 2026-09-20). Fire ONE
 * specific schedule NOW through the exact sweep path (processDueScheduleRow).
 * Called from the chat-agent finalize right after claimStarvedScheduleSlot
 * pulled a starved recurring schedule's nextRunAt to now: leaving the firing to
 * the sweeper's next tick (≤ 30 s) lost the free slot to whichever message send
 * / queue drain / hook wake found the chat idle first — live 2026-09-20 the
 * Fleet Supervisor's 2 h sweep got 4 priority slots and fired in 1 (the other 3
 * went to coalesced-message wakes; busySkips 50, last real sweep 3.5 h old).
 * Safe against the concurrent sweeper: the atomic claim inside the row pass
 * lets exactly one side fire; the other sees count 0 ('lost_claim'). A
 * RETIRING process never fires (its starts would be refused and counted as
 * busy-skips) — the new colour's sweeper owns the pulled-forward row.
 */
export async function fireDueScheduleNow(scheduleId: string): Promise<FireNowOutcome> {
  if (isRetiring()) return { outcome: 'retiring' };
  const now = new Date();
  const s = await prisma.chatSchedule.findUnique({ where: { id: scheduleId } });
  if (!s || !s.enabled) return { outcome: 'not_found' };
  if (s.nextRunAt.getTime() > now.getTime()) return { outcome: 'not_due' };
  return processDueScheduleRow(s, now);
}

/** Register the boot sweeper (idempotent). Called from server.ts on every boot. */
export function startCodingScheduleSweeper(): void {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(() => { void fireDue(); }, SWEEP_INTERVAL_MS);
  sweeperTimer.unref?.();
  setTimeout(() => { void fireDue(); }, 20_000).unref?.();
  logger.info('coding schedule sweeper started (30s, DB-backed, blue-green safe)');
}
