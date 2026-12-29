/**
 * Coding schedules — the per-session daily cap (counter, warn, refund, one-shot notices), the cap-cadence guard and
 * the duration-fit guard. Split out of schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts
 * re-exports the public ones.
 */

import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
/** Busy re-arm interval (minutes) used when computing parked duration for schedule telemetry. */
const BUSY_REARM_MIN = 3;
import {
  MAX_FIRES_PER_SESSION_PER_DAY, SECONDS_PER_DAY, CAP_HEADROOM_WARN_FRACTION, MIN_INTERVAL_SEC, FIRES_KEY,
  emitHookEventSafe,
} from './schedule-core';
import type { ScheduleView } from './schedule-core';

/**
 * The chat's daily firing cap: its ChatAutonomy.scheduleCap (owner-granted via
 * set_chat_autonomy) when a row exists, else the default 48. autonomy.service is
 * loaded via dynamic import (its chain pulls in digby.service →
 * platform.service → THIS module — a static import would cycle); a lookup
 * failure falls back to the default (fail-safe, never wedges).
 */
/** Supervisor lanes never sit below this daily machine-run cap (env-tunable).
 *  Rollout watch 2026-09-14 19:42Z: the Fleet Supervisor — the aggregation
 *  point for five project supervisors, whose children's firings also bill it —
 *  hit its manual 96/day grant and DROPPED quiet hook events for the rest of
 *  the UTC day. Project supervisors were granted 480 at preflight; the fleet
 *  grant predated them. A supervisor's effective cap is max(explicit grant,
 *  this floor); the storm breaker + spend envelope remain the cost guards. */
export const SUPERVISOR_MACHINE_RUN_DAILY_CAP_ENV = 'SUPERVISOR_MACHINE_RUN_DAILY_CAP';
export function supervisorDailyCapFloor(): number {
  const n = Number(process.env[SUPERVISOR_MACHINE_RUN_DAILY_CAP_ENV]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 480;
}

export async function capForSession(sessionId: string): Promise<number> {
  let cap = MAX_FIRES_PER_SESSION_PER_DAY;
  try {
    const { getChatAutonomy } = await import('../platform/autonomy.service');
    cap = (await getChatAutonomy(sessionId))?.scheduleCap ?? MAX_FIRES_PER_SESSION_PER_DAY;
  } catch { /* autonomy lookup hiccup → default cap */ }
  try {
    const chat = await prisma.crossModelChat.findUnique({ where: { id: sessionId }, select: { isSupervisor: true, isProjectSupervisor: true } });
    if (chat && ((chat as any).isSupervisor === true || (chat as any).isProjectSupervisor === true)) {
      cap = Math.max(cap, supervisorDailyCapFloor());
    }
  } catch { /* chat lookup hiccup → the grant/default stands */ }
  return cap;
}

/** Verdict of the cap-cadence guard (ticket 2694a581). */
export interface CapCadenceVerdict {
  /** Set when the arm is refused outright (machine arms whose cadence can never fit the cap). */
  refuse?: string;
  /** Set when the arm lands but must carry a loud cap-burn advisory. */
  warn?: string;
  /** Raw ticks/day the interval implies. */
  projectedDaily: number;
  /** min(projectedDaily, runs the row has left) — what can actually burn the cap. */
  effectiveDaily: number;
  /** The chat's effective daily firing cap used for the math. */
  cap: number;
}

/**
 * Cadence-vs-cap math for a recurring arm/update (ticket 2694a581 — a 30m
 * recurring alone consumes exactly 48 firings/day, the entire default cap, so
 * any one-shot steer or hook wake on the chat then skips daily_cap and the
 * chat goes deaf; a 15m recurring can never fit at all). effectiveDaily caps
 * the raw projection by the runs the row has LEFT — a short bounded burst
 * (small maxRuns, or a nearly-exhausted row on update) never trips the guard.
 * `machineActor` selects refuse-vs-warn for the can-never-fit class: an
 * explicit human cadence choice is warned, never overridden (owner autonomy —
 * the same scoping as the duplicate-backstop guard and the dormancy gate).
 * Resume of a pre-existing row is intentionally NOT re-guarded (the
 * firing-path cap still bounds it); the guard lives on the arm/update paths.
 */
export async function capCadenceGuard(
  sessionId: string,
  intervalSec: number,
  maxRunsRemaining: number,
  machineActor: boolean,
): Promise<CapCadenceVerdict | null> {
  const cap = await capForSession(sessionId);
  const projectedDaily = Math.floor(SECONDS_PER_DAY / intervalSec);
  const effectiveDaily = Math.min(projectedDaily, Math.max(0, maxRunsRemaining));
  if (!Number.isFinite(effectiveDaily) || effectiveDaily <= 0) return null;
  /** Smallest cadence whose projection fits the cap at all (minutes). */
  const minFittingMin = Math.ceil(SECONDS_PER_DAY / cap / 60);
  /** Cadence that leaves ≥50% of the cap as headroom for one-shots/hook wakes. */
  const roomyMin = Math.max(minFittingMin, Math.ceil(SECONDS_PER_DAY / (cap * 0.5) / 60));
  if (effectiveDaily > cap) {
    const msg =
      `this cadence (every ${Math.round(intervalSec / 60)} min) projects ~${projectedDaily} firings/day against the chat's daily schedule cap of ${cap} — it can NEVER fit: every firing past ${cap}/day skips daily_cap, and one-shot schedules + hook wakes share the same counter, so the chat goes DEAF for the rest of each window. ` +
      `Minimum fitting cadence at this cap: ${minFittingMin} min (${cap}/day); ≥${roomyMin} min leaves headroom for one-shots and hook wakes. ` +
      `To run a tighter loop, a real user turn can raise the chat's cap with set_chat_autonomy (scheduleCap, up to 1440/day).`;
    return machineActor
      ? { refuse: `Refused: ${msg} No schedule was created — re-arm at ≥${minFittingMin} min.`, projectedDaily, effectiveDaily, cap }
      : { warn: `⚠️ CAP MATH: ${msg}`, projectedDaily, effectiveDaily, cap };
  }
  if (effectiveDaily >= Math.ceil(cap * CAP_HEADROOM_WARN_FRACTION)) {
    const wholeBudget = effectiveDaily >= cap;
    const warn =
      `⚠️ CAP HEADROOM: this recurring alone projects ~${effectiveDaily} firings/day — ${wholeBudget ? `the chat's ENTIRE ${cap}/day schedule budget` : `${Math.round((effectiveDaily / cap) * 100)}% of the chat's ${cap}/day schedule budget`}. ` +
      `One-shot schedules and hook wakes share the same counter and will start skipping daily_cap once the window fills. ≥${roomyMin} min leaves headroom; set_chat_autonomy (scheduleCap) raises the cap from a real user turn.`;
    return { warn, projectedDaily, effectiveDaily, cap };
  }
  return null;
}

/* ── Arm-time duration fit (finding B3, 2026-09-27) ──────────────────────────
 * The cap-cadence guard above never looked at how long this lane's runs
 * actually TAKE, and coding runs carry no deadline (CODING_PROFILE.runDeadlineMs
 * is undefined) — so 15–30-min cadences were armed on lanes whose runs last
 * 546–991 min (one lane: 3,643 busy-skips over its life; four 15-min rows
 * fired 0×). A cadence shorter than the run only busy-skips: every firing
 * finds the lane held, re-arms +3 min, and produces nothing but noise. At
 * arm/update time a MACHINE recurring cadence is compared with the lane's p50
 * run length over its last DURATION_FIT_SAMPLE_RUNS FINISHED agent_runs and
 * auto-stretched to ≥ durationFitMultiplier() × p50 (1× by default — the
 * fixer pass on 2026-09-27 lowered the branch's 2×: at 2× every machine lane
 * whose run exceeds half its cadence idled ≈ p50 between firings (50 % duty)
 * against the owner's 2026-09-11 "full steam" rule; at 1× a busy-skip occurs
 * only on an above-median run and clears within the +3-min retry; env
 * SCHEDULE_DURATION_FIT_MULTIPLIER re-spaces harder — rounded up to 5 min,
 * capped at one day); the result SAYS so (`warning` + `stretchedFrom`). The
 * stretch is a RECURRENCE change only: the first firing keeps the requested
 * delay and the ae20da66 same-cadence collapse is skipped for a stretched arm
 * (createSchedule; the two SCHEDULE_DURATION_FIT_*_STRETCHED envs below
 * restore each). Owner
 * arms are advised, never overridden (the same scoping as the cap guard and
 * the dormancy gate). Complements — does not duplicate — the fire-time
 * busy-skip handling: this prevents the mis-fit at the source. Fail-open
 * everywhere: fewer than DURATION_FIT_MIN_SAMPLES finished runs, or any read
 * error, leaves the requested cadence untouched.
 */
export const DURATION_FIT_SAMPLE_RUNS = 10;
export const DURATION_FIT_MIN_SAMPLES = 3;
/** Default cadence-floor multiplier: 1 × p50 (fixer pass 2026-09-27; the branch
 *  shipped 2×). Env SCHEDULE_DURATION_FIT_MULTIPLIER overrides (finite, > 0,
 *  clamped at DURATION_FIT_MULTIPLIER_MAX); `SCHEDULE_DURATION_FIT_MULTIPLIER=2`
 *  restores the branch's spacing. */
export const DURATION_FIT_MULTIPLIER = 1;
export const DURATION_FIT_MULTIPLIER_MAX = 10;
export const DURATION_FIT_ROUND_SEC = 5 * 60;
export const DURATION_FIT_MAX_INTERVAL_SEC = SECONDS_PER_DAY;

/** The live multiplier: env SCHEDULE_DURATION_FIT_MULTIPLIER when it parses to a
 *  finite number > 0 (clamped at DURATION_FIT_MULTIPLIER_MAX), else the
 *  DURATION_FIT_MULTIPLIER default. Junk never changes behaviour. */
export function durationFitMultiplier(): number {
  const raw = String(process.env.SCHEDULE_DURATION_FIT_MULTIPLIER ?? '').trim();
  if (!raw) return DURATION_FIT_MULTIPLIER;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DURATION_FIT_MULTIPLIER;
  return Math.min(DURATION_FIT_MULTIPLIER_MAX, n);
}

function envFlag(name: string): boolean {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** SCHEDULE_DURATION_FIT_FIRST_FIRING_STRETCHED=1: a stretched arm's FIRST
 *  firing waits the full stretched interval (the branch's original shape).
 *  Default OFF — the first firing keeps the requested delay. */
export function durationFitFirstFiringStretched(): boolean {
  return envFlag('SCHEDULE_DURATION_FIT_FIRST_FIRING_STRETCHED');
}

/** SCHEDULE_DURATION_FIT_COLLAPSE_STRETCHED=1: a stretched arm still runs the
 *  ae20da66 same-cadence collapse at the STRETCHED interval (the branch's
 *  original shape, which cancels a different sub-floor job). Default OFF. */
export function durationFitCollapseStretched(): boolean {
  return envFlag('SCHEDULE_DURATION_FIT_COLLAPSE_STRETCHED');
}

/** Median of the positive durations (ms); null when none. Pure. */
export function p50Ms(durationsMs: number[]): number | null {
  const xs = durationsMs.filter((d) => Number.isFinite(d) && d > 0).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : Math.round((xs[mid - 1] + xs[mid]) / 2);
}

/** The cadence floor a run length implies: multiplier × p50 (the live
 *  durationFitMultiplier() unless given), rounded UP to a DURATION_FIT_ROUND_SEC
 *  boundary, never below MIN_INTERVAL_SEC, capped at
 *  DURATION_FIT_MAX_INTERVAL_SEC (one day). Pure. */
export function durationFitFloorSec(p50RunMs: number, multiplier: number = durationFitMultiplier()): number {
  const raw = (multiplier * p50RunMs) / 1000;
  const rounded = Math.ceil(raw / DURATION_FIT_ROUND_SEC) * DURATION_FIT_ROUND_SEC;
  return Math.min(DURATION_FIT_MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, rounded));
}

/** Pure fit: the interval a row should carry given the lane's p50 run length. */
export function fitIntervalToRunLength(intervalSec: number, p50RunMs: number, multiplier: number = durationFitMultiplier()): { intervalSec: number; floorSec: number; stretched: boolean } {
  const floorSec = durationFitFloorSec(p50RunMs, multiplier);
  return intervalSec < floorSec
    ? { intervalSec: floorSec, floorSec, stretched: true }
    : { intervalSec, floorSec, stretched: false };
}

/** Wall-clock lengths (ms) of this lane's last `take` FINISHED runs (both
 *  startedAt and finishedAt set), newest first. Throws on a read error — the
 *  guard catches. */
export async function recentRunDurationsMs(sessionId: string, take = DURATION_FIT_SAMPLE_RUNS): Promise<number[]> {
  const rows = await prisma.agentRun.findMany({
    where: { sessionId, startedAt: { not: null }, finishedAt: { not: null } },
    orderBy: { startedAt: 'desc' },
    take,
    select: { startedAt: true, finishedAt: true },
  });
  return (rows ?? [])
    .map((r: any) => (r?.finishedAt && r?.startedAt ? new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime() : 0))
    .filter((d: number) => Number.isFinite(d) && d > 0);
}

/** Verdict of the arm-time duration fit (finding B3). */
export interface DurationFitVerdict {
  /** The cadence the caller asked for. */
  requestedSec: number;
  /** The cadence the row should carry (== requestedSec unless stretched). */
  intervalSec: number;
  /** multiplier × p50, rounded/capped. */
  floorSec: number;
  p50RunMs: number;
  samples: number;
  /** The multiplier the floor was computed with (durationFitMultiplier()). */
  multiplier: number;
  /** True only for a MACHINE actor whose cadence was raised to floorSec. */
  stretched: boolean;
  /** Prose for the tool response (rides the existing `warning` field). */
  warn: string;
}

/**
 * Compare a recurring cadence with the lane's measured run length. null =
 * nothing to say (too few finished runs, the cadence already fits, or a read
 * error — all fail-open). A MACHINE actor's short cadence comes
 * back `stretched` with the interval to store; an owner's is advised only.
 */
export async function durationFitGuard(
  sessionId: string,
  intervalSec: number,
  machineActor: boolean,
  scheduleId?: string,
): Promise<DurationFitVerdict | null> {
  try {
    const durations = await recentRunDurationsMs(sessionId);
    if (durations.length < DURATION_FIT_MIN_SAMPLES) return null;
    const p50 = p50Ms(durations);
    if (p50 == null) return null;
    const multiplier = durationFitMultiplier();
    const fit = fitIntervalToRunLength(intervalSec, p50, multiplier);
    if (!fit.stretched) return null;
    const floorPhrase = multiplier === 1 ? 'the p50 run length' : `${multiplier}× the p50 run length`;
    const reqMin = Math.round(intervalSec / 60);
    const p50Min = Math.round(p50 / 60000);
    const floorMin = Math.round(fit.floorSec / 60);
    const facts =
      `this lane's last ${durations.length} runs take ~${p50Min} min each (p50) — every ${reqMin} min is shorter than the run itself, ` +
      `so most firings would find the lane BUSY, re-arm +${BUSY_REARM_MIN} min and produce nothing (a cadence shorter than the run fires ~0× and only counts busy-skips).`;
    const base = { requestedSec: intervalSec, floorSec: fit.floorSec, p50RunMs: p50, samples: durations.length, multiplier };
    if (machineActor) {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SCHEDULE_DURATION_FIT,
        sessionId,
        meta: { outcome: 'stretched', requestedSec: intervalSec, intervalSec: fit.intervalSec, floorSec: fit.floorSec, p50RunMs: p50, samples: durations.length, multiplier, ...(scheduleId ? { scheduleId } : {}) },
      });
      return {
        ...base,
        intervalSec: fit.intervalSec,
        stretched: true,
        warn:
          `⏱ CADENCE STRETCHED: ${facts} Armed at every ${floorMin} min instead (≥ ${floorPhrase}` +
          `${fit.floorSec >= DURATION_FIT_MAX_INTERVAL_SEC ? ', the one-day ceiling' : ''}). ` +
          `For a tighter loop make each run FINISH sooner (smaller steps; checkpoint and schedule_self the rest) — the cadence follows the run, not the other way round.`,
      };
    }
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SCHEDULE_DURATION_FIT,
      sessionId,
      meta: { outcome: 'warned', requestedSec: intervalSec, intervalSec, floorSec: fit.floorSec, p50RunMs: p50, samples: durations.length, multiplier, ...(scheduleId ? { scheduleId } : {}) },
    });
    return {
      ...base,
      intervalSec,
      stretched: false,
      warn: `⚠️ CADENCE vs RUN LENGTH: ${facts} Your cadence is kept as requested (owner-authored cadences are never overridden); ≥${floorMin} min would fit the run.`,
    };
  } catch (err: any) {
    logger.warn(`coding schedule: duration fit skipped for session ${sessionId.slice(0, 8)} (fail-open): ${err?.message ?? err}`);
    return null;
  }
}

/** Live daily-cap counter state for one chat (the FIRES_KEY counter + its 24h window). */
export interface CapState {
  /** Firings used in the current window; null when unreadable (Redis hiccup). */
  dailyFiresUsed: number | null;
  /** The chat's daily firing cap (ChatAutonomy.scheduleCap ?? 48). */
  dailyCapLimit: number;
  /** When the window resets (ISO); null when no live window exists (never fired / key lost its TTL / hiccup). */
  capWindowResetsAt: string | null;
}

/**
 * Cap-state VISIBILITY — the fires counter was previously write-only, so a chat
 * just silently stopped firing at the cap (lastStatus skipped:daily_cap). Read
 * it for ONE chat: GET + PTTL the fires key. Missing key → 0 used, no reset; a
 * key without its TTL (PTTL -2/-1) → counter visible but no reset time; PTTL>0
 * → the window resets at now+pttl. A Redis hiccup yields nulls — visibility
 * must never throw into a list path.
 */
export async function capStateForSession(sessionId: string): Promise<CapState> {
  const dailyCapLimit = await capForSession(sessionId);
  try {
    const [raw, pttl] = await Promise.all([redisClient.get(FIRES_KEY(sessionId)), redisClient.pTTL(FIRES_KEY(sessionId))]);
    return {
      dailyFiresUsed: raw != null ? Number(raw) : 0,
      dailyCapLimit,
      capWindowResetsAt: typeof pttl === 'number' && pttl > 0 ? new Date(Date.now() + pttl).toISOString() : null,
    };
  } catch {
    return { dailyFiresUsed: null, dailyCapLimit, capWindowResetsAt: null }; // Redis hiccup → nulls, never throw
  }
}

/**
 * Stamp cap state onto schedule views. The counter is PER-CHAT (pooled across
 * every schedule of one session), so views are grouped by session: ONE Redis
 * round-trip per DISTINCT session (Promise.all), and the same values land on
 * every row of that chat. toView stays sync — enrichment happens after mapping.
 */
export async function enrichWithCapState<T extends ScheduleView>(views: T[], sessionIdOf: (v: T) => string): Promise<T[]> {
  if (!views.length) return views;
  const distinct = [...new Set(views.map(sessionIdOf))];
  const bySession = new Map(await Promise.all(distinct.map(async (sid) => [sid, await capStateForSession(sid)] as const)));
  return views.map((v) => ({ ...v, ...bySession.get(sessionIdOf(v))! }));
}

/**
 * Aggregate runaway backstop: cap TOTAL machine firings per session per rolling
 * 24h, independent of how many schedule rows exist or how often the orchestrator
 * renews them (per-row maxRuns/expiry can be trivially re-created; this cannot).
 * Redis INCR with a 24h TTL. Returns the cap so the caller can report it, or
 * null when firing is still under the cap. The cap is per-chat — see capForSession.
 * Exported: hook-wake deliveries (hooks.service deliverHookGroup) consume the
 * SAME budget as schedule firings — every machine wake counts against one cap.
 */
/**
 * Ensure an INCR'd counter key carries its TTL (P3 pin, item 14b): the TTL was
 * set only on the FIRST INCR — a key that lost its TTL (Redis restart
 * persistence quirk, INCR racing the expiry) became an IMMORTAL counter that
 * capped the chat forever instead of for 24h. Now every INCR re-checks:
 * first increment sets it; later increments set it only when PTTL reports
 * none (-1). Best-effort — a Redis hiccup never wedges the fire path.
 */
async function ensureCounterTtl(key: string, ttlSec: number, isFirst: boolean): Promise<void> {
  try {
    if (isFirst) { await redisClient.expire(key, ttlSec); return; }
    const pttl = await redisClient.pTTL(key);
    if (typeof pttl === 'number' && pttl < 0) await redisClient.expire(key, ttlSec);
  } catch { /* best-effort */ }
}

/**
 * ~80%-of-budget EARLY WARNING (feedback 190d68aa): the daily firing cap used to
 * be invisible until skips BEGAN — a watch lane exhausting its 48/day budget at
 * ~08:38Z went deaf ~24h (self-recovery only at window roll) while the work it
 * monitored kept running; schedule_cap_skipped was the ONLY signal and it fired
 * per-skip ~48 min AFTER deafness began. Warn ONCE per chat per window when the
 * live counter crosses ceil(0.8·cap), reusing the schedule_cap_skipped event
 * type with kind:'warn' so existing supervisor wildcard hooks receive it with
 * NO re-wiring — the supervisor can then re-space the lane's interval schedules
 * BEFORE the cap trips. Dedupe rides claimCapWindowGate's 'warn' flavor
 * (PTTL-aligned to the same FIRES_KEY window it warns about, so each fresh
 * window warns once). Best-effort: a lost warn must never wedge the fire path,
 * and the warn check runs only on the non-capped branch (an over-cap INCR keeps
 * the skip-path signaling).
 */
const DAILY_CAP_WARN_FRACTION = 0.8;
export function dailyCapWarnThreshold(cap: number): number {
  return Math.max(1, Math.ceil(cap * DAILY_CAP_WARN_FRACTION));
}

async function maybeWarnDailyCapBudget(chatId: string, used: number, cap: number): Promise<void> {
  try {
    if (used < dailyCapWarnThreshold(cap)) return;
    if (!(await claimCapWindowGate(chatId, 'warn'))) return; // already warned this window
    await emitHookEventSafe(
      chatId,
      'schedule_cap_skipped',
      `Daily firing budget warning: ${used}/${cap} firings used in the current 24h window (≥80%) — re-space this chat's interval schedules NOW (fewer, longer-interval firings, or raise the cap with set_chat_autonomy) or it goes deaf when the ${cap}/day cap trips`,
      { kind: 'warn', used, cap, threshold: dailyCapWarnThreshold(cap) },
    );
  } catch { /* a warn must never break scheduling */ }
}

export async function dailyCapExceeded(sessionId: string): Promise<number | null> {
  const cap = await capForSession(sessionId);
  const key = FIRES_KEY(sessionId);
  try {
    const n = await redisClient.incr(key);
    await ensureCounterTtl(key, 24 * 60 * 60, n === 1);
    if (n > cap) {
      await redisClient.decr(key).catch(() => {}); // don't let a blocked day inflate forever
      return cap;
    }
    await maybeWarnDailyCapBudget(sessionId, n, cap);
    // Sub-session budget attribution (2026-09-02, sub-session promotion): a
    // CHILD chat's machine firing consumes its PARENT's daily budget too — a
    // parent must not evade its own cap by fanning work out to spawned
    // children. Same INCR-first reservation on the parent's counter; over the
    // parent's cap ⇒ refund BOTH tokens and report the parent's cap (the
    // child firing is skipped). First-degree only; the parent link is a LIVE
    // read (parentChatIdOf, fail-null) so a detached child bills only itself.
    const parentId = await parentChatIdOf(sessionId);
    if (parentId) {
      const parentCap = await capForSession(parentId);
      const parentKey = FIRES_KEY(parentId);
      const pn = await redisClient.incr(parentKey);
      await ensureCounterTtl(parentKey, 24 * 60 * 60, pn === 1);
      if (pn > parentCap) {
        await redisClient.decr(parentKey).catch(() => {});
        await redisClient.decr(key).catch(() => {});
        return parentCap;
      }
      await maybeWarnDailyCapBudget(parentId, pn, parentCap); // the parent's budget is what a fleet lane actually burns
    }
    return null;
  } catch {
    return null; // Redis hiccup must not wedge scheduling
  }
}

/**
 * Sub-session lineage read for the budget attribution above/below: the parent
 * chat a CHILD session bills its machine firings to. LIVE read per call (no
 * caching — a re-parent/delete changes billing immediately); any failure
 * degrades to null (no attribution), never a throw into the fire path.
 */
async function parentChatIdOf(sessionId: string): Promise<string | null> {
  try {
    const row = await prisma.crossModelChat.findUnique({
      where: { id: sessionId },
      select: { parentChatId: true },
    });
    return row?.parentChatId ?? null;
  } catch {
    return null;
  }
}

/**
 * Surface an auto-DISABLED schedule to the chat's OWNER (feedback dd0d37ac): a
 * schedule that lapses (lifetime expiry / run cap) used to just flip
 * enabled:false + lastStatus — the chat went quiet with no in-band signal, and
 * the row later scrolled out of the list_schedules history window, so a
 * long-lived monitor "silently vanished" overnight. Post ONE assistant message
 * per schedule row (Redis NX) saying WHAT ended, that it will not resume on
 * its own, and how to re-arm. One-shot completions are the expected end and
 * stay quiet (the caller only invokes this for lapses + recurring run-caps).
 */
const TERMINAL_NOTICE_TTL_SEC = 30 * 24 * 60 * 60; // outlives the terminal row's GC window
export async function notifyScheduleTerminalOnce(s: { id: string; sessionId: string }, why: string): Promise<void> {
  const key = `coding:sched:terminalnotice:${s.id}`;
  const claimed = await redisClient.set(key, '1', { NX: true, EX: TERMINAL_NOTICE_TTL_SEC }).catch(() => null);
  if (claimed !== 'OK') return; // already told the owner (or Redis hiccup — stay quiet rather than spam)
  await prisma.crossModelMessage.create({
    data: {
      chatId: s.sessionId,
      role: 'assistant',
      content: `🛑 **Schedule ${s.id} stopped** — it ${why} and was disabled automatically; it will NOT fire or resume again (schedule ids and run history are not reusable). If this loop should continue, arm a fresh one with schedule_message / schedule_self.`,
    },
  }).catch(async (err: any) => {
    // Claim-then-fail must not lose the one-shot notice forever: reopen the NX
    // gate so the next sweep tick retries (the row's terminal state persists).
    await redisClient.del(key).catch(() => {});
    logger.warn(`coding schedule: terminal notice failed for ${s.id}: ${err?.message}`);
  });
  // Bump the chat so the notice actually surfaces — an expiry notice lands in
  // a chat idle ~30 days, buried pages deep in the updatedAt-sorted sidebar
  // (mirrors notifyDailyCapOnce's deliberate bump).
  await prisma.crossModelChat.update({ where: { id: s.sessionId }, data: { updatedAt: new Date() } }).catch(() => {});
}

/**
 * Owner-visible notice for a goal-gate AUTO-PARK (ticket b1d435fd) — the
 * one-line reason the ticket demands, delivered to the affected chat. NX-gated
 * one-per-row like notifyScheduleTerminalOnce, but phrased for a POLICY park,
 * not a terminal stop: the row CAN be resumed (Schedules tab) once the project
 * has live work again, so it must not read as "will NOT fire or resume again".
 * A chat message costs zero model tokens — the directive bans wasted WAKES,
 * not the visibility of the park itself.
 */
export async function notifyDormancyParkOnce(s: { id: string; sessionId: string }, reason: string): Promise<void> {
  const key = `coding:sched:parknotice:${s.id}`;
  const claimed = await redisClient.set(key, '1', { NX: true, EX: TERMINAL_NOTICE_TTL_SEC }).catch(() => null);
  if (claimed !== 'OK') return; // already noticed (or Redis hiccup — stay quiet rather than spam)
  await prisma.crossModelMessage.create({
    data: {
      chatId: s.sessionId,
      role: 'assistant',
      content: `⏸️ **Schedule ${s.id} auto-parked** — ${reason}. It will NOT fire while the project stays dormant (zero-wake owner directive for goal-less projects). When the project has live work again (a goal, an open todo, a live run), resume it from the Schedules tab or arm a fresh one with schedule_message / schedule_self.`,
    },
  }).catch(async (err: any) => {
    await redisClient.del(key).catch(() => {});
    logger.warn(`coding schedule: dormancy-park notice failed for ${s.id}: ${err?.message}`);
  });
  await prisma.crossModelChat.update({ where: { id: s.sessionId }, data: { updatedAt: new Date() } }).catch(() => {});
}

/**
 * Refund one speculative daily-cap token when a claimed firing did NOT start a
 * run (busy / not-runnable / error). dailyCapExceeded reserves via INCR-first
 * (atomic across blue/green claimants); without the refund, busy-skip retries
 * re-arming every ~3 min drained the chat's daily cap (feedback 94bb9c2f:
 * 85/144 consumed with only 4 real runs). Best-effort, mirrors the over-cap
 * DECR above — the 24h TTL bounds any residual leak. Exported for the same
 * reason dailyCapExceeded is: hook wakes reserve/refund the shared budget.
 */
export async function refundDailyCapToken(sessionId: string): Promise<void> {
  try { await redisClient.decr(FIRES_KEY(sessionId)); } catch { /* best-effort */ }
  // Sub-session attribution refund: dailyCapExceeded reserved a PARENT token
  // alongside a child's — it must not leak when no run started. Same
  // best-effort posture; the 24h TTL bounds any residual drift.
  try {
    const parentId = await parentChatIdOf(sessionId);
    if (parentId) await redisClient.decr(FIRES_KEY(parentId));
  } catch { /* best-effort */ }
}

/**
 * Surface a daily-cap skip to the chat's OWNER (feedback 619ba9f9/34c1c60b):
 * the hook event reaches a subscribed supervisor, but the target chat itself
 * showed nothing — monitors looked active in list_schedules yet never fired,
 * with the only signal being `lastStatus: skipped:daily_cap` (invisible unless
 * polled). Post ONE assistant message per 24h cap window (Redis NX) explaining
 * what happened and how to fix the cadence.
 */
export async function notifyDailyCapOnce(sessionId: string, cap: number): Promise<void> {
  const key = `coding:sched:capnotice:${sessionId}`;
  const claimed = await redisClient.set(key, '1', { NX: true, EX: 24 * 60 * 60 }).catch(() => null);
  if (claimed !== 'OK') return; // already notified this window (or Redis hiccup — stay quiet)
  await prisma.crossModelMessage.create({
    data: {
      chatId: sessionId,
      role: 'assistant',
      content: `⏸️ **Scheduled runs paused for ~24h** — this chat hit the ${cap}-firings/day scheduled-run cap (runaway protection), so recurring schedules are being skipped. They stay active and resume automatically when the rolling 24h window resets (within a day of the first capped firing — no action needed). IMPORTANT: this pause never cancels a schedule — if list_schedules shows one [stopped] with last=cancelled/expired, that happened separately and it will NOT resume on its own: recreate it (or re-engage the chat to). To stay under the cap, consolidate to fewer, longer-interval schedules (e.g. one hourly check instead of several 30-minute ones) — or raise the chat's cap with set_chat_autonomy.`,
    },
  }).catch((err) => logger.warn(`coding schedule: cap notice persist failed: ${err?.message}`));
  await prisma.crossModelChat.update({ where: { id: sessionId }, data: { updatedAt: new Date() } }).catch(() => {});
}

/**
 * Per-window dedupe gate for schedule_cap_skipped hook events (feedback
 * a30b6ad9): a chat parked at its daily firing cap used to emit a FRESH
 * schedule_cap_skipped event on EVERY skipped firing — two 30-min schedules
 * meant ~6+ identical wakes of the Fleet Supervisor per window, zero new
 * information each. Claim once per chat per window (Redis NX), mirroring
 * notifyDailyCapOnce: the first skip in a window emits; later identical skips
 * stay supervisor-silent (the per-skip recordCapSkip count + the one owner
 * notice still carry the full picture in-lane). The gate's TTL aligns to the
 * FIRES_KEY window it describes (PTTL), so the NEXT window's first skip emits
 * again; the 24h flat fallback covers a spend-cap skip where no FIRES_KEY
 * exists yet (the spend check runs BEFORE the daily-cap INCR). Flavors
 * ('daily' | 'spend') gate independently so one flavor never suppresses the
 * other. Fail-OPEN: a Redis hiccup must never silence a cap signal — a rare
 * duplicate wake beats a lost one.
 */
export const CAP_EVENT_GATE_FALLBACK_TTL_SEC = 24 * 60 * 60;
const capEventGateKey = (sessionId: string, flavor: string) => `coding:sched:capevent:${sessionId}:${flavor}`;

export async function claimCapWindowGate(sessionId: string, flavor: 'daily' | 'spend' | 'warn', ttlSec?: number): Promise<boolean> {
  try {
    let ttl = ttlSec;
    if (ttl == null) {
      const pttl = await redisClient.pTTL(FIRES_KEY(sessionId));
      ttl = typeof pttl === 'number' && pttl > 0 ? Math.max(1, Math.ceil(pttl / 1000)) : CAP_EVENT_GATE_FALLBACK_TTL_SEC;
    }
    const claimed = await redisClient.set(capEventGateKey(sessionId, flavor), '1', { NX: true, EX: Math.max(1, Math.floor(ttl)) });
    return claimed === 'OK';
  } catch {
    return true; // fail-open — see the header comment
  }
}
