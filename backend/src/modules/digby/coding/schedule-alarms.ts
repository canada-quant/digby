/**
 * Coding schedules — the streak counters and one-shot notices: cap-skip notices, provider-failure and delta-gate
 * error streaks, the missing-workspace alert and the required-probe misses (with the probe pause). Split out of
 * schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts re-exports the public ones.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import type { ModelErrorKind } from './agent';
import { emitHookEventSafe, emitScheduleDisabled } from './schedule-core';
import {
  clearQuotaHoldState,
  extractRetryAfterSeconds,
  persistQuotaHoldState,
  planQuotaHold,
  readQuotaHoldState,
} from './schedule-resilience';

/**
 * Cap-skip notice, so a session LEARNS its firings were skipped (previously the
 * only trace was lastStatus + a log line — the chat could never self-heal). The
 * sweeper INCRs on each daily-cap skip; the next run start (any entry path)
 * consumes the count, which the executor injects as SYSTEM context (never into
 * the persisted message). The 36h TTL outlives the 24h cap window it describes.
 */
const SKIP_NOTICE_TTL_SEC = 36 * 60 * 60;
const skipNoticeKey = (sessionId: string) => `coding:sched:skipnotice:${sessionId}`;

export async function recordCapSkip(sessionId: string): Promise<void> {
  try {
    const n = await redisClient.incr(skipNoticeKey(sessionId));
    if (n === 1) await redisClient.expire(skipNoticeKey(sessionId), SKIP_NOTICE_TTL_SEC).catch(() => {});
  } catch { /* best-effort — the lastStatus + log line remain the fallback */ }
}

/**
 * Read + clear the pending cap-skip count (0 = none). GETDEL (Redis 6.2+) makes
 * the read+clear ATOMIC — the old GET-then-DEL pair could destroy a concurrent
 * recordCapSkip INCR that landed between the two commands (that skip was
 * deleted without ever being reported). Called at run start; if the run then
 * fails to start, the caller puts the count back via restoreCapSkipNotice.
 */
export async function consumeCapSkipNotice(sessionId: string): Promise<number> {
  try {
    const raw = await redisClient.getDel(skipNoticeKey(sessionId));
    if (!raw) return 0;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

/**
 * Put a consumed cap-skip count BACK — the run it was meant for never started
 * (busy gate / queue error), so deleting it would lose the self-healing signal
 * exactly in the congested-chat scenario it exists for. INCRBY (not SET)
 * preserves any skips recorded since the consume; the TTL refresh keeps the
 * restored notice alive for the retry. Best-effort, like recordCapSkip.
 */
export async function restoreCapSkipNotice(sessionId: string, count: number): Promise<void> {
  if (!Number.isFinite(count) || count <= 0) return;
  try {
    await redisClient.incrBy(skipNoticeKey(sessionId), Math.round(count));
    await redisClient.expire(skipNoticeKey(sessionId), SKIP_NOTICE_TTL_SEC).catch(() => {});
  } catch { /* best-effort — worst case the count is lost, same as the pre-restore behavior */ }
}

/* ── Consecutive provider-killed scheduled runs (feedback cff523e7 + d36344ed) ─
 * A schedule-fired run whose agent loop gave up on the model provider (429
 * budget exhausted, a capability 400, billing) used to finalize agent_runs as
 * 'completed' with only the provider's note in the transcript — a SILENT
 * failure (~6 consecutive 429-killed monitoring runs once delayed incident
 * detection ~1h15m; a 30-min monitor on a tool-less seat died 3+ firings in a
 * row as "success" and kept burning its cap, ticket d36344ed). Since d36344ed
 * the executor finalizes such MACHINE runs as 'failed' (run_failed hook event,
 * provider cause on the row) AND calls recordScheduleProviderFail for every
 * schedule-triggered run whose AgentRunResult carries modelErrored;
 * resetScheduleProviderFail runs on a genuine success.
 * Past the threshold the schedule is surfaced TWO ways:
 *   (a) coding_schedules.lastStatus = 'error:provider_<status|kind>' (e.g.
 *       'error:provider_429', 'error:provider_400') — the project digest's
 *       isScheduleError() (/^(error|failed)/i) picks it up automatically;
 *   (b) ONE attention_needed hook event per crossing (the fleet supervisor's
 *       default hook subscribes to it) — NX-gated so failures past the threshold
 *       don't spam; the gate is cleared by the reset on the next genuine success.
 * Observe-only (gate flip 2026-09-11 doctrine): the cadence keeps firing and
 * every firing is an honest failed run + counted.
 * ALL of this is best-effort: it must never throw into the run finalize path.
 * The counter lives in Redis (no migration); the 7d TTL outlives any sane
 * cadence gap between consecutive failures while still GC-ing counters of
 * long-deleted schedules.
 */
export const PROVIDER_FAIL_ALERT_THRESHOLD = 3;
const PROVIDER_FAIL_TTL_SEC = 7 * 24 * 60 * 60;
const providerFailKey = (scheduleId: string) => `coding:sched:provfail:${scheduleId}`;
const providerFailAlertedKey = (scheduleId: string) => `coding:sched:provfail:alerted:${scheduleId}`;

/* ── Delta-gate dead-source alarm (FO firing 9, 2026-09-23) ─────────────────
 * A delta-gated recurring schedule whose probe source DIES (a deleted repo's
 * api.github.com URL 404ing — the canlegal-bench case: 16 consecutive
 * delta-gate errors over ~45 min at a 3-min cadence, each one a full
 * fail-open model run) fires silently forever: the gate's own doctrine is
 * fail-open (a gate failure must never silence a schedule), so nothing sees
 * it. The busy-skip and
 * provider-fail paths each already alarm on their OWN consecutive-failure
 * streak; this is the delta gate's equivalent.
 *   (a) each error VERDICT (not each thrown evaluation — the try/catch
 *       around evaluateDeltaGate already fails open and does NOT count)
 *       increments a per-schedule Redis counter (7d TTL, same GC story as
 *       the provider-fail counter);
 *   (b) a CLEAN evaluation (any non-error verdict: baseline/delta/heartbeat/
 *       unchanged) resets the streak + the NX gate, so a flaky source that
 *       recovers never alarms and a re-dying source re-alarms;
 *   (c) at the threshold crossing (3 consecutive — same arithmetic as
 *       provider-fail and busy-skip FIRST) ONE attention_needed hook event
 *       fires (NX-gated per streak) naming the failing probe, plus a
 *       digest-visible lastStatus 'alarm:delta_gate_errors';
 *   (d) OBSERVE-ONLY on the cadence itself (2026-09-11 gate-flip doctrine):
 *       the schedule keeps firing fail-open — the alarm informs, it never
 *       pauses; there is no opt-in pause switch to flip.
 * ALL of this is best-effort: it must never throw into the fire path. */
export const DELTA_ERR_ALARM_THRESHOLD = 3;
const DELTA_ERR_TTL_SEC = 7 * 24 * 60 * 60;
const deltaErrKey = (scheduleId: string) => `coding:sched:deltaerr:${scheduleId}`;
const deltaErrAlertedKey = (scheduleId: string) => `coding:sched:deltaerr:alerted:${scheduleId}`;
/** One delta-gate probe evaluation errored → bump the streak; at the threshold
 *  crossing emit the ONE alarm (hook + digest status). Returns the
 *  consecutive-error count (0 when Redis is down). */
export async function recordDeltaGateErrorStreak(scheduleId: string, sessionId: string, detail: string): Promise<number> {
  try {
    const key = deltaErrKey(scheduleId);
    const n = await redisClient.incr(key);
    if (n === 1) await redisClient.expire(key, DELTA_ERR_TTL_SEC).catch(() => {});
    if (n >= DELTA_ERR_ALARM_THRESHOLD) {
      const clipped = detail.slice(0, 140);
      // digest-visible status — safe to repeat (same value every time)
      await prisma.chatSchedule
        .update({ where: { id: scheduleId }, data: { lastStatus: 'alarm:delta_gate_errors' } })
        .catch(() => {});
      const claimed = await redisClient
        .set(deltaErrAlertedKey(scheduleId), String(n), { NX: true, EX: DELTA_ERR_TTL_SEC })
        .catch(() => null);
      if (claimed) {
        await emitHookEventSafe(
          sessionId,
          'attention_needed',
          `Schedule ${scheduleId}: the delta gate's probe has errored ${n} firings in a row (${clipped}). Every firing still runs FAIL-OPEN (a gate failure never silences a schedule), so this cadence is burning a full model run each time the source is dead. Fix or clear the gate (update_schedule with deltaGate:null), or disable the schedule if its purpose is gone.`,
          { scheduleId, sessionId, consecutiveErrors: n, detail: clipped },
        );
        logger.warn(`coding schedule: ${scheduleId} delta gate errored ${n} firings in a row — attention_needed emitted`);
      }
    }
    return n;
  } catch {
    return 0; // best-effort — the fail-open firing remains
  }
}
/** A clean delta-gate evaluation (any non-error verdict) → clear the streak + the one-shot gate. */
export async function resetDeltaGateErrorStreak(scheduleId: string): Promise<void> {
  try {
    await redisClient.del(deltaErrKey(scheduleId));
    await redisClient.del(deltaErrAlertedKey(scheduleId));
  } catch { /* best-effort — a stuck counter self-heals via the 7d TTL */ }
}
/** Digest-visible lastStatus for a provider-killed streak — names the REAL cause
 *  (HTTP status when known, else the recovery class), never a hardcoded 429. */
export function providerFailLastStatus(info: ScheduleProviderFailInfo = {}): string {
  return `error:provider_${info.status ?? info.kind ?? 'killed'}`;
}

export interface ScheduleProviderFailInfo {
  /** HTTP status of the provider's killing turn (429, 5xx, …), when known. */
  status?: number;
  /** Which model-error recovery class gave up. */
  kind?: ModelErrorKind;
  /** The agent_runs row of the provider-killed run (forensics trail). */
  runId?: string;
  /** Optional raw provider error message for Retry-After quota-window extraction. */
  errorMessage?: string;
  /** Explicit Retry-After seconds when already parsed by the caller. */
  retryAfterSec?: number;
}

/**
 * Record ONE provider-killed scheduled run; returns the consecutive-failure
 * count (0 when Redis is unreachable or when parked cleanly under a provider
 * Retry-After quota hold — the run finalize never sees the error).
 * At the threshold crossing: flips lastStatus (idempotently re-asserted on every
 * failure at/past the threshold so the sweeper's fire-time 'started' stamp can't
 * hide it) and fires the ONE-SHOT attention event.
 */
export async function recordScheduleProviderFail(scheduleId: string, sessionId: string, info: ScheduleProviderFailInfo = {}): Promise<number> {
  try {
    // Quota-window hold: when the provider returned an explicit Retry-After wait
    // hint (e.g. 429 quota window closed), park nextRunAt past windowEnd + 60s
    // slack instead of hammering every cadence tick and tripping 3-fail alarms.
    const retryAfterSec = info.retryAfterSec ?? extractRetryAfterSeconds(info.errorMessage);
    if (retryAfterSec != null && retryAfterSec > 0) {
      const sched = typeof (prisma as any)?.chatSchedule?.findUnique === 'function'
        ? await prisma.chatSchedule
            .findUnique({
              where: { id: scheduleId },
              select: { id: true, kind: true, enabled: true, intervalSec: true, cronExpr: true, timezone: true },
            })
            .catch(() => null)
        : null;
      if (sched && sched.enabled && sched.kind === 'recurring') {
        const priorHold = await readQuotaHoldState(scheduleId);
        const plan = planQuotaHold({
          nowMs: Date.now(),
          retryAfterSec,
          cronExpr: (sched as any).cronExpr ?? null,
          tz: (sched as any).timezone ?? 'UTC',
          intervalSec: sched.intervalSec ?? null,
          alreadyHeld: priorHold !== null,
        });
        if (plan.parked) {
          await prisma.chatSchedule
            .update({
              where: { id: scheduleId },
              data: { nextRunAt: plan.nextRunAt, lastStatus: 'held:quota_window' },
            })
            .catch(() => {});
          await persistQuotaHoldState(scheduleId, {
            parkedUntilIso: plan.nextRunAt.toISOString(),
            isOffLatticeRecovery: plan.isOffLatticeRecovery,
            cronExpr: (sched as any).cronExpr ?? null,
            setAtIso: new Date().toISOString(),
          });
          logger.info(`coding schedule: ${scheduleId} quota-held (${plan.mode}) until ${plan.nextRunAt.toISOString()} — ${plan.notice}`);
          return 0;
        }
      }
    }

    const key = providerFailKey(scheduleId);
    const n = await redisClient.incr(key);
    if (n === 1) await redisClient.expire(key, PROVIDER_FAIL_TTL_SEC).catch(() => {});
    if (n >= PROVIDER_FAIL_ALERT_THRESHOLD) {
      const cause = `${info.kind ?? 'provider'} failure${info.status ? ` (HTTP ${info.status})` : ''}`;
      // Observe-only per the 2026-09-11 gate flip — the honest failed runs +
      // the counter + the attention event are the response.
      // (a) digest-visible status — safe to repeat (same value every time).
      await prisma.chatSchedule
        .update({
          where: { id: scheduleId },
          data: { lastStatus: providerFailLastStatus(info) },
        })
        .catch(() => {});
      // (b) ONE attention event per crossing — the NX marker arms the gate;
      // resetScheduleProviderFail clears it so a RECOVERED-then-failing-again
      // schedule re-alerts on its next crossing.
      const claimed = await redisClient
        .set(providerFailAlertedKey(scheduleId), String(n), { NX: true, EX: PROVIDER_FAIL_TTL_SEC })
        .catch(() => null);
      if (claimed) {
        await emitHookEventSafe(
          sessionId,
          'attention_needed',
          `Schedule ${scheduleId}: ${n} consecutive scheduled runs were killed by the model provider (${cause}) — each finalized as a FAILED run; this cadence has produced nothing for its last ${n} firings. ${info.kind === 'capability' ? 'The model seat rejects the request shape (tool calling is not enabled on the endpoint, or the model does not serve tools) — retries cannot help until the endpoint or the seat changes.' : info.kind === 'auth' ? 'The model seat rejected this instance\'s API key (HTTP 401) — retries cannot help until the key is set or the seat is reassigned (Account → Admin → Endpoints / Model roles); an owner-action ticket has been filed.' : "Check the provider's quota/rate limits, then re-verify the monitor's purpose is still being served."}`,
          {
            scheduleId,
            sessionId,
            consecutiveFailures: n,
            modelErrorStatus: info.status,
            modelErrorKind: info.kind,
            paused: false,
            ...(info.runId ? { runId: info.runId } : {}),
          },
        );
        logger.warn(`coding schedule: ${scheduleId} hit ${n} consecutive provider-killed runs (${cause}) — attention_needed emitted`);
      }
    }
    return n;
  } catch {
    return 0; // best-effort — the honest finalText note in the run remains the fallback
  }
}

/* ── Workspace missing on disk (hardening loop 2026-09-23) ────────────────────
 * A blank-provider session whose worktree vanished (box roll, volume prune)
 * fails EVERY firing with the permanent "Workspace missing on disk — start a
 * new session" error: prod showed one chat failing 4×/h all afternoon while
 * its recurring schedule kept firing and nobody was told. Same posture as the
 * provider-failure streak (gate-flip doctrine — observe by default):
 *   ONE attention_needed hook event per session (NX-gated, 24 h) naming the
 *   session and the recovery (start a new session; it chains from this one)
 *   — the supervisor's default hook subscription delivers it; the cadence
 *   keeps firing and every firing is an honest failed run.
 * Best-effort: never throws into the executor's not-runnable path. */
const workspaceMissingAlertedKey = (sessionId: string) => `coding:sched:wsmissing:${sessionId}`;
const WORKSPACE_MISSING_TTL_SEC = 24 * 3600;
export async function recordWorkspaceMissing(sessionId: string, detail: string): Promise<{ alerted: boolean; paused: number }> {
  let alerted = false;
  try {
    const claimed = await redisClient
      .set(workspaceMissingAlertedKey(sessionId), new Date().toISOString(), { NX: true, EX: WORKSPACE_MISSING_TTL_SEC })
      .catch(() => null);
    if (claimed) {
      alerted = true;
      await emitHookEventSafe(
        sessionId,
        'attention_needed',
        `Session ${sessionId.slice(0, 8)}: its workspace is MISSING on disk, so every scheduled firing fails before the model runs (${detail.slice(0, 160)}). ` +
        `This cannot self-repair — start a NEW coding session for the same work (it chains from this one if the repo survived) and retire this one's schedules` +
        ` (its recurring schedules keep firing as honest failed runs until you cancel them).`,
        { sessionId, reason: 'workspace_missing', paused: 0 },
      );
      logger.warn(`coding schedule: session ${sessionId} workspace missing on disk — attention_needed emitted`);
    }
  } catch (err: any) {
    logger.warn(`recordWorkspaceMissing failed (non-fatal): ${err?.message ?? err}`);
  }
  return { alerted, paused: 0 };
}

/** A genuine success on a schedule-fired run: clear the failure streak + the one-shot alert gate. */
export async function resetScheduleProviderFail(scheduleId: string): Promise<void> {
  try {
    await redisClient.del(providerFailKey(scheduleId));
    await redisClient.del(providerFailAlertedKey(scheduleId));
    await clearQuotaHoldState(scheduleId);
  } catch { /* best-effort — a stuck counter self-heals via the 7d TTL */ }
}

/* ── Required probes — the probe-shape gate (remediation P7, spark G13) ───────
 * coding_schedules.requiredProbes (Json?) optionally lists [{tool, argPattern?}]
 * receipts a MACHINE run fired by this schedule must carry at finalize
 * (argPattern, when set, is tested against the receipt's canonical ids
 * envelope — receipts store only hashes of args/output, never text). The
 * run-executor finalize calls recordScheduleProbeMiss when any probe is
 * missing / resetScheduleProbeMiss when all are present:
 *   - every miss ARMS a scheduler notice for the schedule's NEXT firing
 *     (Redis, consumed at fire time like the cap-skip notice) and writes a
 *     deterministic journal row ('(required probe missing: X)').
 *   - Gate flip 2026-09-11 (owner: full steam): the 3-CONSECUTIVE-miss PAUSE
 *     (enabled:false, lastStatus 'paused:required_probes', schedule_disabled
 *     reason 'probes_missing') + ONE owner decision card is OPT-IN via
 *     REQUIRED_PROBES_PAUSE_ENABLED=1 — by default a miss only counts and arms
 *     the next-firing notice (the tier never fired in prod; the only schedule
 *     that declared requiredProbes was a machine run arming an owner-click
 *     gate on its OWN cadence). Setting the env restores enforcement.
 */
export const REQUIRED_PROBE_PAUSE_THRESHOLD = 3;
export function requiredProbesPauseEnabled(): boolean {
  return process.env.REQUIRED_PROBES_PAUSE_ENABLED === '1';
}
const PROBE_MISS_TTL_SEC = 7 * 24 * 60 * 60;
const probeMissKey = (scheduleId: string) => `coding:sched:probemiss:${scheduleId}`;
const probeNoticeKey = (scheduleId: string) => `coding:sched:probenotice:${scheduleId}`;
const probeCardKey = (scheduleId: string) => `coding:sched:probecard:${scheduleId}`;

export interface RequiredProbe { tool: string; argPattern?: string }

/** Tolerant parse of a stored requiredProbes Json — malformed entries drop. */
export function parseRequiredProbes(raw: unknown): RequiredProbe[] {
  if (!Array.isArray(raw)) return [];
  const out: RequiredProbe[] = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const tool = String((p as any).tool ?? '').trim().slice(0, 60);
    if (!tool) continue;
    const argPattern = String((p as any).argPattern ?? '').trim().slice(0, 200);
    if (argPattern) {
      try { new RegExp(argPattern); } catch { continue; } // an invalid pattern never gates
      out.push({ tool, argPattern });
    } else {
      out.push({ tool });
    }
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * Which required probes have NO matching receipt? A probe matches a receipt
 * with the same tool name, ok:true, and (when argPattern is set) whose ids
 * envelope matches the pattern. Pure — exported for tests.
 */
export function missingRequiredProbes(
  probes: RequiredProbe[],
  receipts: Array<{ tool: string; ok: boolean; ids?: Record<string, unknown> | null }>,
): string[] {
  const missing: string[] = [];
  for (const probe of probes) {
    let re: RegExp | null = null;
    if (probe.argPattern) {
      try { re = new RegExp(probe.argPattern); } catch { re = null; }
    }
    const hit = (receipts ?? []).some((r) => {
      if (!r || r.tool !== probe.tool || !r.ok) return false;
      if (!re) return true;
      try { return re.test(JSON.stringify(r.ids ?? {})); } catch { return true; }
    });
    if (!hit) missing.push(probe.argPattern ? `${probe.tool} (~${probe.argPattern})` : probe.tool);
  }
  return missing;
}

/**
 * Record ONE probe-less machine firing for a schedule; returns the consecutive
 * miss count (0 on Redis failure). Arms the next-firing scheduler notice on
 * every miss; at the threshold it PAUSES the schedule and files the owner card
 * ONLY when REQUIRED_PROBES_PAUSE_ENABLED=1. NEVER throws into the finalize
 * path. (`_sessionId` is kept for the run-executor call shape.)
 */
export async function recordScheduleProbeMiss(scheduleId: string, _sessionId: string, missing: string[]): Promise<number> {
  try {
    const label = missing.join(', ').slice(0, 300);
    // Next-firing notice (consumed by fireScheduleTarget, restored on non-start).
    await redisClient.set(probeNoticeKey(scheduleId), label, { EX: PROBE_MISS_TTL_SEC }).catch(() => {});
    const n = await redisClient.incr(probeMissKey(scheduleId));
    if (n === 1) await redisClient.expire(probeMissKey(scheduleId), PROBE_MISS_TTL_SEC).catch(() => {});
    if (n < REQUIRED_PROBE_PAUSE_THRESHOLD) return n;
    // Gate flip 2026-09-11 (owner: full steam): the pause + owner card tier is
    // observe-only by default — the count and the next-firing notice are the
    // whole response — opt-in REQUIRED_PROBES_PAUSE_ENABLED=1 restores enforcement.
    if (!requiredProbesPauseEnabled()) {
      logger.warn(`coding schedule: ${scheduleId} hit ${n} consecutive probe-less machine firings (missing: ${label}) — observed only (REQUIRED_PROBES_PAUSE_ENABLED unset; no pause, no card)`);
      return n;
    }
    // Threshold: pause the schedule + ONE owner card (NX-gated vs races/repeats).
    const row = await prisma.chatSchedule.findUnique({
      where: { id: scheduleId },
      select: { id: true, sessionId: true, kind: true, runsCount: true, userId: true, enabled: true, prompt: true },
    }).catch(() => null);
    if (!row || !row.enabled) return n; // already stopped by another path
    await prisma.chatSchedule.update({
      where: { id: scheduleId },
      data: { enabled: false, lastStatus: 'paused:required_probes', cancelledBy: 'machine', disabledAt: new Date() },
    }).catch(() => {});
    logger.warn(`coding schedule: ${scheduleId} paused after ${n} consecutive probe-less machine firings (missing: ${label})`);
    await emitScheduleDisabled({ id: row.id, sessionId: row.sessionId, kind: row.kind }, 'probes_missing', row.runsCount);
    const claimed = await redisClient.set(probeCardKey(scheduleId), '1', { NX: true, EX: PROBE_MISS_TTL_SEC }).catch(() => null);
    if (claimed === 'OK') {
      try {
        const { flagOwnerQuestion } = await import('../platform/owner-questions');
        await flagOwnerQuestion({
          chatId: row.sessionId,
          userId: row.userId,
          question: `Schedule ${scheduleId.slice(0, 8)} was PAUSED after ${n} consecutive firings without its required probes (${label}). Resume it, or drop the probe requirement?`,
          context:
            `This schedule declares requiredProbes — receipts each machine firing must produce (e.g. a real curl/status check). ` +
            `${n} consecutive firings finished without them, so the monitoring it claims to do was not evidenced and the schedule was paused ` +
            `(lastStatus 'paused:required_probes'). Resume it from the chat's Schedules tab once the lane runs its probes, or clear requiredProbes via update_schedule if the requirement is obsolete.\n` +
            `Schedule prompt (head): ${String(row.prompt ?? '').slice(0, 300)}`,
          options: [
            { id: 'resume', label: 'Resume the schedule (lane must run its probes)', consequence: 'the lane keeps its cadence; the probe gate keeps watching' },
            { id: 'drop_probes', label: 'Drop the probe requirement and resume', consequence: 'firings stop being probe-verified' },
            { id: 'leave_paused', label: 'Leave it paused', consequence: 'the lane stays stopped until someone re-arms it' },
          ],
          machineTriggered: true,
          // A per-event card (this pause): an owner ruling on an EARLIER pause
          // annotates it, never refuses it — the result is not read here.
          harnessEventAt: new Date(),
        });
      } catch (err: any) {
        // Claim-then-fail must not silence the lane's ONLY card for 7 days:
        // reopen the NX gate so the next miss retries the card (the
        // notifyScheduleTerminalOnce pattern; the pause itself persists).
        await redisClient.del(probeCardKey(scheduleId)).catch(() => {});
        logger.warn(`coding schedule: probe-pause owner card failed for ${scheduleId} (non-fatal): ${err?.message ?? err}`);
      }
    }
    return n;
  } catch {
    return 0; // best-effort — the journal row remains the fallback trace
  }
}

/** A compliant machine firing (all required probes present): clear the streak. */
export async function resetScheduleProbeMiss(scheduleId: string): Promise<void> {
  try {
    await redisClient.del(probeMissKey(scheduleId));
    await redisClient.del(probeCardKey(scheduleId));
  } catch { /* best-effort — the 7d TTL self-heals */ }
}

/** Read+clear the pending next-firing probe notice (fireScheduleTarget). */
export async function consumeProbeNotice(scheduleId: string): Promise<string | null> {
  try {
    const raw = await redisClient.getDel(probeNoticeKey(scheduleId));
    return raw ? String(raw) : null;
  } catch { return null; }
}

/** Put a consumed probe notice back — the firing it was built for never started. */
export async function restoreProbeNotice(scheduleId: string, label: string): Promise<void> {
  if (!label) return;
  try { await redisClient.set(probeNoticeKey(scheduleId), label, { EX: PROBE_MISS_TTL_SEC }); } catch { /* best-effort */ }
}
