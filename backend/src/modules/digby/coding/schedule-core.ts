/**
 * Coding schedules — the shared core: the limits, the named-agent hold, the projected-firing / clock-drift math,
 * the ScheduleView shape and its mapper, and the two emitters every other part uses (emitScheduleDisabled,
 * emitHookEventSafe). Split out of schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts
 * re-exports the public ones.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { hookAlarmCauseAwareDisabled } from '../platform/alarm-cause';
import { parseStoredDeltaGate } from './delta-gate.service';
import { countCronFiringsIn24h, humanizeCron, projectCronOccurrences } from './cron-next';
import { humanSweepTitle } from '../platform/sweep-doctrine-rebuild';

export const MIN_INTERVAL_SEC = 15 * 60;         // 15 minutes
export const MAX_PROMPT_CHARS = 8000;            // reject over-length prompts (documented in schedule_self tool)
/** P6 (N4 — the 128-rewrites lane): MACHINE-authored prompt rewrites per
 *  schedule per rolling 24h above which a warn line is logged. Gate flip 2026-09-11 (owner: full steam): the cap is OBSERVE-ONLY —
 *  the rewrite LANDS (0 refusals ever fired; the refusal's failure shape was a
 *  lane believing it re-briefed itself while the OLD prompt kept firing). */
export const MACHINE_PROMPT_REWRITES_PER_DAY = 5;
export const MAX_RUNS = 500;
/**
 * Self-re-arming cap (finding B2, 2026-09-27 — canlaw watch 7fbd168c: a 16/16
 * system-armed "S3 DURABILITY WATCH" renewed itself 8 times through
 * renewOnExhaustion — 125 runs, 0 commits, $77 — because the successor chain
 * had no generation bound). A successor's GENERATION is derived from the
 * UNIQUE renewedFromId chain (root = 0; no schema column needed): at
 * RENEW_MAX_GENERATIONS the renewal is REFUSED, the exhausted row stops with
 * the 🛑 note naming the cap, and the schedule_disabled event carries the
 * reason (alarm-class again, so the supervisor/owner decide — a fresh,
 * deliberate arm resets the chain). Governs MACHINE/SYSTEM-authored rows on
 * lane chats only: owner-authored rows and supervisor chats (fleet / project
 * sweeps have their own dormancy park + ensure) are exempt. Default 3;
 * RENEW_MAX_GENERATIONS overrides.
 */
export const RENEW_MAX_GENERATIONS_DEFAULT = 3;
export function renewMaxGenerations(): number {
  const raw = process.env.RENEW_MAX_GENERATIONS;
  if (raw == null || raw === '') return RENEW_MAX_GENERATIONS_DEFAULT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return RENEW_MAX_GENERATIONS_DEFAULT;
  return Math.min(n, 1000);
}
/**
 * Renewal ANCHOR (finding B2, same fix; review-fixer 2026-09-27): a
 * machine/system watch that has ALREADY renewed itself once (generation ≥ 1 —
 * a root's first renewal is the pre-B2 contract and the cap bounds the chain)
 * should renew only while the thing it watches is still open — the project
 * has an active/blocked goal, a LIVE watched-resource registration
 * (`register_watched_resource`: no end or an end in the future) or a
 * registered training artifact still awaiting `verify_durable`
 * (`register_artifact` → training_artifacts.durableVerifiedAt null — the
 * "S3 durability watch" anchor). Stricter than the dormancy gate on purpose:
 * open todos and live runs alone keep a project "not dormant" yet say nothing
 * about the watch itself.
 *
 * OBSERVE-ONLY BY DEFAULT (gate-flip doctrine 2026-09-11: a gate on a machine
 * lane's own work is telemetry + note, never a refusal, unless opted in): the
 * lookups run, a `schedule_renew_refused` row with `meta.outcome:'observed'`
 * is written, and the successor STILL arms. `RENEW_ANCHOR_CHECK_ENFORCE=1`
 * makes it refuse. Projectless chats and supervisor chats are out of scope;
 * any evaluation error passes (fail-open).
 */
export function renewAnchorCheckEnforced(): boolean {
  const v = process.env.RENEW_ANCHOR_CHECK_ENFORCE || '';
  return v === '1' || /^true$/i.test(v);
}
export const MAX_ACTIVE_PER_SESSION = 5;

/** SUP-2: the fire result reason / lastStatus for a firing on a paused or stopped named agent's chat. */
export const NAMED_AGENT_PAUSED_SKIP_REASON = 'agent_paused';
export const NAMED_AGENT_PAUSED_SKIPPED_STATUS = `skipped:${NAMED_AGENT_PAUSED_SKIP_REASON}`;

/**
 * SUP-2: 'paused' | 'stopped' when the chat belongs to a live named agent that
 * is not active, else null. Dynamic import (the named-agents module reads
 * prisma only); fail-open — any error answers null and the firing proceeds.
 */
export async function namedAgentScheduleHold(sessionId: string): Promise<'paused' | 'stopped' | null> {
  try {
    const { namedAgentRunBlocked } = await import('../named-agents/named-agent-runtime');
    return await namedAgentRunBlocked(sessionId);
  } catch {
    return null;
  }
}
// Owner 2026-09-14 ("make hooks instant"): 30 s. Hook delivery is push-first
// now (emission kick + run-end drain); this sweeper is the cross-instance
// safety net and the schedule-firing clock — halving it halves the worst-case
// idle for both without measurable DB cost (two small indexed queries).
export const SWEEP_INTERVAL_MS = 30_000;
export const MAX_FIRES_PER_SESSION_PER_DAY = 48; // default daily firing cap — ChatAutonomy.scheduleCap overrides per chat
export const FIRES_KEY = (sessionId: string) => `coding:sched:fires:${sessionId}`; // live daily firing counter (INCR + 24h TTL)
export const SECONDS_PER_DAY = 86_400;
/** Cap-cadence guard (ticket 2694a581): a recurring schedule whose cadence
 *  math alone meets/exceeds the chat's daily firing cap guarantees daily-cap
 *  DEAFNESS for everything else sharing the counter (one-shot schedules, hook
 *  wakes). A MACHINE arm whose projection can never fit the cap is refused at
 *  arm time; any arm at/above this fraction of the cap lands with a loud
 *  warning instead of deafening the chat silently. */
export const CAP_HEADROOM_WARN_FRACTION = 0.75;

/** Raw cadence projection (ticket 2694a581): firings per 24h if every tick
 *  fires. Null for one-shots — their interval is a delay, not a cadence. */
export function projectedDailyFiringsFor(kind: string, intervalSec: number | null | undefined): number | null {
  if (kind !== 'recurring' || !intervalSec || intervalSec <= 0) return null;
  return Math.floor(SECONDS_PER_DAY / intervalSec);
}

// ── Clock-drift math (ticket 903249e5) ────────────────────────────────────────
// The sweeper re-arms from FIRE time, not wall clock (nextRunAt = firedAt +
// intervalSec): a recurring cadence whose interval is not a whole number of
// days marches around the clock by (intervalSec mod 86400) per firing. The
// owner's daily digest was armed at 1219m "for 7:30 AM" — 1219 mod 1440 = 221,
// so each firing landed 3h41m EARLIER than the last, waking them at 4 AM with
// zero signal anywhere. Only the ≥12h regime warns: a sub-daily cadence cycles
// the clock by design (a monitor loop), while a once-or-twice-daily cadence is
// almost always a "daily at HH:MM" intent the drift silently violates.
export const CLOCK_DRIFT_WARN_MIN_INTERVAL_SEC = 12 * 3600; // ≥12h = daily-intent regime

/** Signed per-firing clock drift, in MINUTES (ticket 903249e5): how much
 *  earlier (negative) or later (positive) each firing lands than the last.
 *  0 = the cadence is CYCLE-ALIGNED — the interval divides the day evenly
 *  (fires at a repeating set of times, e.g. every 8h) or is a whole-day
 *  multiple (every N days at the same time); the ticket's "does not divide
 *  1440" class is everything else. Null for one-shots / non-positive.
 *  Pure — exported for tests and read surfaces. */
export function clockDriftMinutesFor(kind: string, intervalSec: number | null | undefined): number | null {
  if (kind !== 'recurring' || !intervalSec || intervalSec <= 0) return null;
  if (SECONDS_PER_DAY % intervalSec === 0 || intervalSec % SECONDS_PER_DAY === 0) return 0;
  let r = intervalSec % SECONDS_PER_DAY;
  if (r < 0) r += SECONDS_PER_DAY; // hostile/negative input — same contract as the modulo below
  if (r > SECONDS_PER_DAY / 2) r -= SECONDS_PER_DAY; // smallest signed residue: 1219m → −221, not +1219
  return Math.round(r / 60);
}

/** True when this cadence deserves a drift warning (ticket 903249e5): a
 *  daily-regime (≥12h) recurring cadence that is not day-aligned. Pure. */
export function clockDriftWarns(kind: string, intervalSec: number | null | undefined): boolean {
  if (kind !== 'recurring' || !intervalSec || intervalSec <= 0) return false;
  if (intervalSec < CLOCK_DRIFT_WARN_MIN_INTERVAL_SEC) return false;
  return (clockDriftMinutesFor(kind, intervalSec) ?? 0) !== 0;
}

/** Project the NEXT n firing ISO timestamps from an anchor (ticket 903249e5).
 *  Pure projection of the sweeper's re-arm arithmetic (anchor + k·interval) —
 *  skips, pauses and cap windows can delay real firings, but the DRIFT is
 *  exact. Null for one-shots / non-positive intervals. */
export function projectNextFirings(kind: string, intervalSec: number | null | undefined, anchor: Date | string | number, n = 3): string[] | null {
  if (kind !== 'recurring' || !intervalSec || intervalSec <= 0 || n <= 0) return null;
  const t = new Date(anchor).getTime();
  if (!Number.isFinite(t)) return null;
  return Array.from({ length: n }, (_, k) => new Date(t + (k + 1) * intervalSec * 1000).toISOString());
}

/** The non-blocking drift advisory for an arm/update response (ticket
 *  903249e5). Undefined when the cadence is day-aligned, sub-daily, or a
 *  one-shot — the arm always LANDS; this only makes the march visible, exactly
 *  like the cap-cadence warning it rides alongside. */
export function clockDriftWarningFor(kind: string, intervalSec: number | null | undefined, anchor: Date | string | number): string | undefined {
  if (!clockDriftWarns(kind, intervalSec)) return undefined;
  const driftMin = clockDriftMinutesFor(kind, intervalSec)!;
  const intervalMin = Math.round((intervalSec ?? 0) / 60);
  const direction = driftMin < 0 ? 'EARLIER' : 'LATER';
  const next = projectNextFirings(kind, intervalSec, anchor, 3) ?? [];
  const nearestDivisor = intervalMin > 1440
    ? Math.round(intervalMin / 1440) * 1440
    : (1440 % intervalMin === 0 ? intervalMin : null);
  const fix = nearestDivisor
    ? `For a fixed time of day, re-arm at a whole-day cadence (${nearestDivisor} min instead of ${intervalMin}).`
    : `For a fixed time of day, re-arm at a whole-day cadence (e.g. 1440 min) — a non-day-divisor interval can never hold a fixed time.`;
  return (
    `⚠️ CLOCK DRIFT: this ${intervalMin}-min recurring cadence is not day-aligned — every firing lands ${Math.abs(driftMin)} min ${direction} than the last, so a "daily" digest silently marches around the clock (a 1219m cadence starts at 7:30 AM and reaches 4 AM within two days). ` +
    (next.length ? `Projected next firings: ${next.join(' · ')}. ` : '') +
    fix
  );
}

export interface ScheduleView {
  id: string;
  kind: string;
  prompt: string;
  intervalSec: number | null;
  nextRunAt: string;
  enabled: boolean;
  runsCount: number;
  maxRuns: number | null;
  /** Auto-renew at run-cap config: explicit true/false, or null = derived (TRUE for machine/system rows). */
  renewOnExhaustion?: boolean | null;
  /** One-line human title for STOCK supervisor sweeps (classifySweepPrompt); null for every other prompt. */
  sweepTitle?: string | null;
  expiresAt: string | null;
  lastFiredAt: string | null;
  lastStatus: string | null;
  /** Who disabled the row ('owner' | 'machine'); null while enabled/resumed — the
   *  cancel actor, surfaced so a lane can attribute a stop (ticket ff0f6ad9). */
  cancelledBy: string | null;
  /** When the row was last disabled (ISO); null while enabled/resumed. */
  disabledAt: string | null;
  /** Who last wrote the prompt ('user' | 'machine' | 'system'); null = predates the column. */
  promptSetBy: string | null;
  /** Owner-subscription marker (ticket 4565991a) — surfaced so schedule_get (the write-verification read) and the Schedules UI can confirm marking. */
  ownerSubscribed: boolean | null;
  /** Consecutive busy-skipped firings (a real start — or a resume — resets it to 0). */
  busySkips: number;
  // ── Daily-cap visibility (the FIRES_KEY counter, previously write-only) ──
  /** Firings used in the current 24h window; null when unreadable (Redis hiccup). */
  dailyFiresUsed: number | null;
  /** The chat's daily firing cap (ChatAutonomy.scheduleCap ?? 48). */
  dailyCapLimit: number;
  /** When the current 24h cap window resets (ISO); null when no live window exists. */
  capWindowResetsAt: string | null;
  /** Raw cadence projection (ticket 2694a581): firings per 24h if every tick
   *  fires — compare against dailyCapLimit to see the cap burn BEFORE it
   *  happens. Null for one-shots. */
  projectedDailyFirings: number | null;
  /** Signed per-firing clock drift in MINUTES (ticket 903249e5): negative =
   *  each firing lands EARLIER than the last, positive = LATER; 0 = the
   *  cadence is day-aligned (same wall-clock time every day). Null for
   *  one-shots. */
  clockDriftMinutes: number | null;
  /** Projected next 3 firings, ISO (ticket 903249e5) — pure projection of the
   *  sweeper's re-arm arithmetic from nextRunAt, so drift is visible on
   *  inspection. Null for one-shots. */
  projectedNextFirings: string[] | null;
  /** Delta gate (ticket 0b1dbe75) — REDACTED view: each probe maps to
   *  { url, jsonPath?, pattern?, marker?, checkedAt?, lastError?, headers: string[] }
   *  where headers carries header NAMES only — values may be secrets and are
   *  never echoed. null when no gate is armed. */
  deltaGate: unknown | null;
  /** Human-friendly job label (G04 / Routines); null = legacy ad-hoc schedule. */
  name?: string | null;
  /** 5-field cron expression; when set, drives drift-free clock-time firing. */
  cronExpr?: string | null;
  /** IANA timezone for cronExpr; null = UTC. */
  timezone?: string | null;
  /** Human-readable description of cronExpr + timezone; null for interval schedules. */
  cronHuman?: string | null;
  /** Consecutive run/fire failures. */
  consecFailures?: number;
}

/** Redact a stored delta gate for read surfaces: header VALUES never leave the
 *  row (they may carry secrets like Authorization) — only their names. */
function redactDeltaGate(raw: unknown): unknown | null {
  const gate = parseStoredDeltaGate(raw);
  if (!gate) return null;
  return {
    probes: gate.probes.map((p) => ({
      url: p.url,
      ...(p.jsonPath ? { jsonPath: p.jsonPath } : {}),
      ...(p.pattern ? { pattern: p.pattern } : {}),
      ...(p.marker !== undefined ? { marker: p.marker } : {}),
      ...(p.checkedAt !== undefined ? { checkedAt: p.checkedAt } : {}),
      ...(p.lastError !== undefined ? { lastError: p.lastError } : {}),
      headers: Object.keys(p.headers ?? {}),
    })),
    heartbeatHours: gate.heartbeatHours,
  };
}

export function toView(s: any): ScheduleView {
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : null;
  const cronExpr = typeof s.cronExpr === 'string' && s.cronExpr.trim() ? s.cronExpr.trim() : null;
  const timezone = typeof s.timezone === 'string' && s.timezone.trim() ? s.timezone.trim() : null;
  const cronTz = timezone ?? 'UTC';
  let projectedDailyFirings = projectedDailyFiringsFor(s.kind, s.intervalSec ?? null);
  let clockDriftMinutes = clockDriftMinutesFor(s.kind, s.intervalSec ?? null);
  let projectedNextFirings = s.nextRunAt
    ? projectNextFirings(s.kind, s.intervalSec ?? null, s.nextRunAt, 3)
    : null;
  if (cronExpr && s.kind === 'recurring') {
    clockDriftMinutes = 0;
    try {
      const anchor = s.nextRunAt ? new Date(s.nextRunAt) : new Date();
      if (Number.isFinite(anchor.getTime())) {
        projectedDailyFirings = countCronFiringsIn24h(cronExpr, cronTz, anchor);
        projectedNextFirings = projectCronOccurrences(cronExpr, cronTz, anchor, 3);
      }
    } catch { /* fall back to interval projections if stored cron is unreadable */ }
  }
  return {
    id: s.id, kind: s.kind, prompt: s.prompt, intervalSec: s.intervalSec ?? null,
    nextRunAt: s.nextRunAt instanceof Date ? s.nextRunAt.toISOString() : s.nextRunAt,
    enabled: s.enabled, runsCount: s.runsCount, maxRuns: s.maxRuns ?? null,
    renewOnExhaustion: s.renewOnExhaustion ?? null,
    sweepTitle: humanSweepTitle(s.prompt),
    expiresAt: s.expiresAt ? (s.expiresAt instanceof Date ? s.expiresAt.toISOString() : s.expiresAt) : null,
    lastFiredAt: s.lastFiredAt ? (s.lastFiredAt instanceof Date ? s.lastFiredAt.toISOString() : s.lastFiredAt) : null,
    lastStatus: s.lastStatus ?? null,
    cancelledBy: s.cancelledBy ?? null,
    disabledAt: s.disabledAt ? (s.disabledAt instanceof Date ? s.disabledAt.toISOString() : s.disabledAt) : null,
    promptSetBy: s.promptSetBy ?? null,
    // Owner-subscription marker (ticket 4565991a) — surfaced so schedule_get
    // (the write-verification read) and the Schedules UI can confirm marking.
    ownerSubscribed: s.ownerSubscribed ?? null,
    busySkips: s.busySkips ?? 0,
    // Cap state is stamped by enrichWithCapState after mapping — toView stays sync.
    dailyFiresUsed: null, dailyCapLimit: MAX_FIRES_PER_SESSION_PER_DAY, capWindowResetsAt: null,
    projectedDailyFirings,
    // Clock drift (ticket 903249e5): projected from nextRunAt — the row's own
    // anchor — so every read surface (list/get/REST/UI) sees the march.
    clockDriftMinutes,
    projectedNextFirings,
    deltaGate: redactDeltaGate(s.deltaGate ?? null),
    name,
    cronExpr,
    timezone,
    cronHuman: cronExpr ? humanizeCron(cronExpr, cronTz) : null,
    consecFailures: typeof s.consecFailures === 'number' ? s.consecFailures : 0,
  };
}

/**
 * Cadence self-noticing (overnight forensics 2026-08-24, fix 2): EVERY site
 * that flips a schedule to enabled:false emits ONE schedule_disabled hook
 * event, so a subscribed supervisor learns a cadence stopped the minute it
 * happens — the TT-RD session cancelled its own recurring watch after a
 * self-audit and NOTHING noticed until the owner did. Payload carries
 * {scheduleId, sessionId, kind, runsCount, reason}; delivery/dedupe/depth all
 * ride the existing hook outbox. Best-effort via the dynamic-import seam —
 * emission must never break the disable it reports.
 */
export type ScheduleDisabledReason = 'cancelled' | 'charter_done' | 'containment' | 'expired' | 'lane_archive' | 'max_runs' | 'obsolete' | 'paused' | 'probes_missing' | 'provider_failures' | 'parked_dormant' | 'target_archived' | 'workspace_missing';
/**
 * audit 2026-10-06 T4-2 (others.md F6): the ACTOR of a disable — the chat whose
 * RUN cancelled / paused the schedule (cancel_schedule / pause_schedule tools);
 * null/absent for the owner UI, REST and every system path (dormancy park,
 * renewal, caps). It rides the hook emission as the route-control field
 * `actorChatId` (HookEmitExtra): hooks.service skips a hook whose target IS the
 * actor (actor-echo suppression — a supervisor is never woken by its own
 * cancel) and the hooks team consumes it for the fleet-forward rule. Kill
 * switch SCHEDULE_DISABLED_ACTOR_DISABLED=1 drops the field (pre-fix emission
 * byte-for-byte). Read per call.
 */
export function scheduleDisabledActorDisabled(): boolean {
  return process.env.SCHEDULE_DISABLED_ACTOR_DISABLED === '1';
}

export async function emitScheduleDisabled(
  s: { id: string; sessionId: string; kind: string },
  reason: ScheduleDisabledReason,
  runsCount: number,
  opts?: { successorId?: string; detail?: string; actorChatId?: string | null; successorNote?: string; keptLane?: boolean },
): Promise<void> {
  // Deaf-lane suffix (2026-08-30 Post-CPT incident): a cancel that leaves the
  // chat with ZERO enabled schedules reads as routine cleanup in the supervisor
  // wake that consumes this summary — while the lane is actually deaf until
  // re-armed. Say so explicitly. Best-effort: never break the disable we report.
  // 'paused' (REST Schedules tab) gets the same suffix: a paused last schedule
  // leaves the lane exactly as deaf until the owner resumes it.
  let suffix = '';
  let remainingEnabled: number | undefined;
  if (reason === 'cancelled' || reason === 'paused' || reason === 'containment') {
    try {
      remainingEnabled = await prisma.chatSchedule.count({ where: { sessionId: s.sessionId, enabled: true } });
      if (remainingEnabled === 0) {
        suffix = ' The chat now has NO enabled schedules — if it runs standing work (monitors, assigned goal todos), it is DEAF until a new schedule is armed.';
      }
    } catch { /* suffix is advisory only */ }
  }
  // ALARM-CAUSE-AWARE (supervisor SOTA 2026-10-20, platform/alarm-cause.ts): a
  // stop whose ACTOR is the lane itself while something still DRIVES the lane
  // (another enabled schedule or a queued run — the lane's own RUNNING run,
  // which is the one stopping it, does not count) is not a smoke detector: the
  // payload carries stoppedByChatId + laneLiveWork and
  // hooks.service.isAlarmEvent makes the row quiet. An assigned todo never
  // counts, and a stop that leaves ZERO enabled schedules (the DEAF suffix
  // above) is never quiet whatever else is queued (review fix 2026-10-20: a
  // lane cancelling its last watch while holding an in_progress todo is the
  // TT-RD deaf-lane case, and this alarm is its only immediate signal — SA0906
  // never files for a lane that stopped its own row). A lookup error leaves
  // laneLiveWork unset (the alarm stands). HOOK_ALARM_CAUSE_AWARE_DISABLED=1.
  const actorForPayload = opts?.actorChatId && !scheduleDisabledActorDisabled() ? opts.actorChatId : null;
  let selfStopFacts: { stoppedByChatId: string; laneLiveWork: boolean } | null = null;
  if (actorForPayload && actorForPayload === s.sessionId && !opts?.successorId && !hookAlarmCauseAwareDisabled()) {
    try {
      const { readLaneDriveFacts, isLaneSelfDriving } = await import('../platform/lane-self-driving');
      const [facts] = await readLaneDriveFacts([s.sessionId], new Date(), { horizonMs: null, countRunning: false });
      selfStopFacts = { stoppedByChatId: actorForPayload, laneLiveWork: remainingEnabled !== 0 && !!facts && isLaneSelfDriving(facts) };
    } catch { selfStopFacts = null; }
  }
  // renewOnExhaustion successor (v1#14): when the disable already armed a
  // same-cadence successor, this event is a routine rollover — the payload
  // carries successorId, which hooks.service.isAlarmEvent reads to strip the
  // alarm carve-outs (cap bypass / debounce bypass / frozen-attempt park).
  const successorNote = opts?.successorId
    ? (opts.successorNote ? ` ${opts.successorNote}` : ` A same-cadence successor schedule ${opts.successorId} is already armed — the lane is NOT deaf; no action needed.`)
    // Governor refusal (finding B2): a max_runs stop with NO successor and a
    // detail is a refused self-renewal — say why, so the woken supervisor
    // judges "re-arm or let it rest" instead of reflexively re-arming.
    : (reason === 'max_runs' && opts?.detail ? ` ${opts.detail}.` : '');
  await emitHookEventSafe(
    s.sessionId, 'schedule_disabled',
    reason === 'parked_dormant'
      // Goal-gate (ticket b1d435fd): a policy park, NOT a terminal stop — the
      // one-line dormancy reason IS the message; no DEAF suffix (dormant-by-
      // design is the desired state), no "will NOT fire again on its own"
      // (the lane's ensure re-arms it once the project has live work again).
      ? `Schedule ${s.id} (${s.kind}) auto-parked after ${runsCount} run(s) — ${opts?.detail ?? 'its project is dormant (no live work)'}. It stays parked while the project is dormant; event hooks (not heartbeats) are the wake path when work appears, and the owner can resume it any time.`
      : reason === 'lane_archive' && opts?.keptLane
      // Lane lifecycle fourth review (2026-10-22): the pause-ONLY cure on a lane a
      // house rule keeps — the chat is NOT being archived.
      ? `Schedule ${s.id} (${s.kind}) paused by the ticket dispatcher after ${runsCount} run(s) — its ticket is closed and the lane chat was still running 30 min later, so its leftover machine schedules were paused (bf656696); the chat itself is KEPT (${opts?.detail ?? 'a house rule keeps it'}) and is NOT archived. Resume this row (resume_schedule) if the lane still needs it.`
      : reason === 'lane_archive'
      // bf656696: the ticket dispatcher retiring a FINISHED lane chat — the
      // row is paused (resumable), the chat it belonged to is archived, so no
      // DEAF suffix (deafness is moot on a retired chat).
      ? `Schedule ${s.id} (${s.kind}) paused by the ticket dispatcher after ${runsCount} run(s) — its lane chat is being archived now that the ticket is closed (ticket-dispatch, bf656696). It will not fire again; the paused row stays inspectable on the chat.`
      : reason === 'target_archived'
      // ARCHIVED-TARGET-RETIRE (2026-10-20): the chat is archived — a stop, so
      // the row is paused (resumable) instead of being refused at every
      // firing. No DEAF suffix (deafness is moot on an archived chat); the
      // payload reason makes the event non-alarm (hooks.service isAlarmEvent).
      ? `Schedule ${s.id} (${s.kind}) paused after ${runsCount} run(s) — its chat is ARCHIVED (an archive is a stop; machine wakes never revive it)${opts?.detail ? `: ${opts.detail}` : ''}. Nothing to do unless the lane should come back — restoring the chat re-arms this schedule automatically.`
      : reason === 'charter_done'
      // ALLCOMPLETE-CHARTER-TERMINATION (2026-10-20, opt-in SCHEDULE_CHARTER_TERMINATION_ENFORCE):
      // the lane's charter is finished and its board has stayed 100% complete — a pause, never a cancel.
      ? `Schedule ${s.id} (${s.kind}) paused after ${runsCount} run(s) — its lane's charter is finished (${opts?.detail ?? 'charter done'}) and its plan board has been 100% complete with nothing changed since the last firing, so further firings would only re-audit a finished board. Resume it (resume_schedule) if the lane still has standing work, give the lane a new charter todo, or let it rest.`
      : reason === 'paused'
      ? `Schedule ${s.id} (${s.kind}) disabled — paused by the owner after ${runsCount} run(s). It will NOT fire again until the owner resumes it.${suffix}`
      : `Schedule ${s.id} (${s.kind}) disabled — ${reason} after ${runsCount} run(s). It will NOT fire again on its own.${successorNote}${suffix}`,
    {
      scheduleId: s.id, sessionId: s.sessionId, kind: s.kind, runsCount, reason,
      ...(opts?.successorId ? { successorId: opts.successorId } : {}),
      ...(opts?.detail ? { detail: opts.detail } : {}),
      ...(opts?.keptLane ? { keptLane: true } : {}),
      ...(remainingEnabled !== undefined ? { remainingEnabled } : {}),
      ...(opts?.actorChatId && !scheduleDisabledActorDisabled() ? { actorChatId: opts.actorChatId } : {}),
      ...(selfStopFacts ?? {}),
    },
  );
}

/**
 * Fleet supervisor (§3) — hook-event emission seam. hooks.service.ts (slice B)
 * implements emitHookEvent(sourceChatId, eventType, summary, extra?); loaded
 * via dynamic import + try/catch: emission must never break the sweeper (and
 * the module's static chain — digby.service → platform.service → THIS
 * module — would cycle on a static import).
 */
export async function emitHookEventSafe(sourceChatId: string, eventType: string, summary: string, extra?: Record<string, any>): Promise<void> {
  try {
    const mod: any = await import('../platform/hooks.service').catch(() => null);
    await mod?.emitHookEvent?.(sourceChatId, eventType, summary, extra);
  } catch (err: any) {
    logger.warn(`hook event emission failed (${eventType}): ${err?.message}`);
  }
}
