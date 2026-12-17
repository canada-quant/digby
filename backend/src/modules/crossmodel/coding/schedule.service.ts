/**
 * Digby Code — durable scheduling for chats (coding sessions AND plain chats).
 *
 * Lets the ORCHESTRATOR schedule its OWN session to re-run later (schedule_self),
 * and — P1 platform unification — lets the user (via the schedule_message
 * platform tool / platform.service.scheduleChatRun) schedule a prompt against
 * ANY chat they own. A schedule is a DB row swept by a boot-registered timer,
 * so it survives deploys/reaps and can drive multi-day loops. Each firing
 * targets the chat by its workspace satellite (P5-B — mode='code' is gone):
 * satellite present → a FRESH detached coding run (full agent toolkit) via
 * the same path the HTTP handler uses; no satellite → a detached chat-agent
 * turn (startDetachedChatRun).
 *
 * Guardrails (deliberately fenced — this restarts the agent unattended):
 *   - MIN_INTERVAL_SEC (15 min): no hammering.
 *   - Lifetime ceiling: MAX_RUNS (500) AND MAX_LIFETIME (30 days) — whichever comes
 *     first disables the schedule. The orchestrator can schedule_self again to renew.
 *   - MAX_ACTIVE per session: a small cap so a confused agent can't fan out schedules.
 *   - Duplicate-backstop guard (ticket 1ead3b52): a MACHINE arm identical
 *     (normalized prompt) to an already-enabled live schedule of the same kind
 *     returns the EXISTING row — no stacked copies.
 *   - Skip-if-busy: never starts a run while one is already active on the session.
 *   - Redis NX lock per fire: blue-green safe (only one app instance fires a due row).
 */


// SEC-10 (2026-11-20): the service was split by responsibility into sibling schedule-*.ts modules (pure moves):
// schedule-core (limits, views, the disable/hook emitters), schedule-caps (daily cap, cadence and duration-fit
// guards), schedule-alarms (skip / provider-fail / probe-miss streaks), schedule-renewal, schedule-crud (create,
// list, update, cancel, enable), schedule-continuation (continuation queue + run deadlines), schedule-fire
// (fireScheduleTarget) and schedule-sweeper (the due-row sweeper). This file stays the public entry and
// re-exports everything it exported; no split module imports back from it.
export {
  MIN_INTERVAL_SEC, MAX_PROMPT_CHARS, MACHINE_PROMPT_REWRITES_PER_DAY, MAX_RUNS, RENEW_MAX_GENERATIONS_DEFAULT,
  renewMaxGenerations, renewAnchorCheckEnforced, MAX_ACTIVE_PER_SESSION, NAMED_AGENT_PAUSED_SKIP_REASON,
  NAMED_AGENT_PAUSED_SKIPPED_STATUS, projectedDailyFiringsFor, CLOCK_DRIFT_WARN_MIN_INTERVAL_SEC,
  clockDriftMinutesFor, clockDriftWarns, projectNextFirings, clockDriftWarningFor, scheduleDisabledActorDisabled,
  emitScheduleDisabled,
} from './schedule-core';
export type { ScheduleView, ScheduleDisabledReason } from './schedule-core';
export {
  SUPERVISOR_MACHINE_RUN_DAILY_CAP_ENV, supervisorDailyCapFloor, capForSession, capCadenceGuard,
  DURATION_FIT_SAMPLE_RUNS, DURATION_FIT_MIN_SAMPLES, DURATION_FIT_MULTIPLIER, DURATION_FIT_MULTIPLIER_MAX,
  DURATION_FIT_ROUND_SEC, DURATION_FIT_MAX_INTERVAL_SEC, durationFitMultiplier, durationFitFirstFiringStretched,
  durationFitCollapseStretched, p50Ms, durationFitFloorSec, fitIntervalToRunLength, recentRunDurationsMs,
  durationFitGuard, capStateForSession, dailyCapWarnThreshold, dailyCapExceeded, notifyScheduleTerminalOnce,
  notifyDormancyParkOnce, refundDailyCapToken, notifyDailyCapOnce, claimCapWindowGate,
} from './schedule-caps';
export type { CapCadenceVerdict, DurationFitVerdict, CapState } from './schedule-caps';
export {
  consumeCapSkipNotice, restoreCapSkipNotice, PROVIDER_FAIL_ALERT_THRESHOLD, DELTA_ERR_ALARM_THRESHOLD,
  providerFailLastStatus, recordScheduleProviderFail, recordWorkspaceMissing, resetScheduleProviderFail,
  REQUIRED_PROBE_PAUSE_THRESHOLD, requiredProbesPauseEnabled, parseRequiredProbes, missingRequiredProbes,
  recordScheduleProbeMiss, resetScheduleProbeMiss, consumeProbeNotice, restoreProbeNotice,
} from './schedule-alarms';
export type { ScheduleProviderFailInfo, RequiredProbe } from './schedule-alarms';
export {
  emitScheduleNearCap, RENEW_ROOT_WALK_LIMIT, renewalChain, renewalGeneration, isOwnerAuthoredStamp,
  renewalGoverned, maybeRenewOnExhaustion,
} from './schedule-renewal';
export type { RenewRefusal, RenewGovernorVerdict, RenewalChainInfo } from './schedule-renewal';
export {
  supervisorOneSweepDisabled, sweepShapedPrompt, foldDuplicateSweepsAtFire, createSchedule, listSchedules,
  cancelSchedule, pauseSchedulesForLaneArchive, rememberArchivePausedSchedules, resumeSchedulesForRestoredChat,
  deafLaneWarningForUser, setScheduleEnabledForChat, OWNER_ANSWER_RETRY_MARKER_PREFIX,
  armOwnerAnswerRetrySchedule, getScheduleHealth, MIN_SCHEDULE_ID_PREFIX_LEN, resolveScheduleIdForUser,
  getScheduleForUser, listSchedulesForUser, cancelScheduleForUser, updateScheduleForUser, runScheduleNowForUser,
} from './schedule-crud';
export type {
  CreateScheduleInput, CreateScheduleResult, SetScheduleEnabledResult, UserScheduleView,
} from './schedule-crud';
export {
  CONTINUATION_REQUEUE_DELAY_MS, PROVIDER_THROTTLE_REQUEUE_DELAY_MS, providerThrottleRequeueDelayMs,
  continuationFramingDisabled, hasQueuedContinuationRun, queueContinuationRun, MACHINE_RUN_DEADLINE_FLOOR_MS,
  computeMachineRunDeadlineMs, SCHEDULE_FIRING_DEADLINE_MULTIPLIER, scheduleFiringDeadlineMs,
  computeScheduleFiringDeadlineMs, RECLAIM_DEADLINE_GRACE_MS, remainingRunDeadlineMs, appendTerminalStopNotice,
} from './schedule-continuation';
export type { ContinuationQueueResult } from './schedule-continuation';
export {
  busySteerOwnOneShotQueueDisabled, oneShotArmedDuringActiveRun, busySteerDeliveryRungQueueDisabled,
  isZeroToolDeliveryPrompt, busyFiringSteerHeader, planBoardAllComplete, ALL_COMPLETE_BOARD_MARKER,
  allCompleteBoardNotice, deltaMaterialLastRunOutcome, fireScheduleTarget,
} from './schedule-fire';
export {
  gcTerminalSchedules, BUSY_SKIP_ALARM_FIRST, BUSY_SKIP_ALARM_ESCALATE, BUSY_SKIP_ALARM_REPEAT_EVERY,
  busySkipAlarmLevel, busySkipAlarmLogLevel, SWEEP_TICK_DEADLINE_MS, fireDue, reconcileCadenceAtClaim,
  fireDueScheduleNow, startCodingScheduleSweeper,
} from './schedule-sweeper';
export type { BusySkipBlockerKind, DueRowOutcome, FireNowOutcome } from './schedule-sweeper';
// MAX_LIFETIME_MS + the near-cap predicate/constants live in the
// DEPENDENCY-FREE ./schedule-near-cap module (ticket b4d1096c): ONE semantics
// for the sweeper's emission and every read surface, importable by
// supervisor-state/platform modules without pulling this module's redis/env
// chain (the 2026-09-21 liveness-suite worker crashes). Re-exported here so
// existing import sites (tests included) keep working.
export {
  MAX_LIFETIME_MS, NEAR_CAP_FRACTION, NEAR_EXPIRY_WINDOW_MS,
  nearCapRunThreshold, scheduleNearCapCause,
} from './schedule-near-cap';
