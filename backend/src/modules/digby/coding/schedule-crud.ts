/**
 * Coding schedules — create (with the one-sweep and once-chain rules), list, cancel, pause / resume with a lane,
 * enable / disable, the user-facing get / list / cancel / update by id prefix, the owner-answer retry arm and the
 * health view. Split out of schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts re-exports
 * the public ones.
 */

import prisma from '../../../config/database';
import { Prisma } from '@prisma/client';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { classifySweepPrompt } from '../platform/sweep-doctrine-rebuild';
import { remainingRunBudget } from './schedule-perpetual';
// wake-cadence (2026-09-27 tt-rd audit): steer dedupe + delta header, adaptive
// cadence stretch, stock-sweep floor + backoff, [SCHEDULE STATE] renewal
// clause, prompt lint, busy re-arm backoff — pure leaf, every piece kill-switched.
import {
  stockSweepFloorRefusal, stockSweepFloorSec, lintSchedulePrompt, INTERVAL_ATTRIBUTION_OWNER_SOURCE,
  INTERVAL_ATTRIBUTION_MACHINE_SOURCE,
} from './schedule-cadence';
import { DORMANT_LAST_STATUS, evaluateScheduleDormancy } from './dormancy-gate.service';
// One-shot CHAIN governance (finding B1, 2026-09-27): a machine `once` arm from
// a schedule firing on its own chat is a chain link; ≥3 links in 24h ⇒ the
// recurring controls apply.
import { walkOnceChain, loadOnceChainRows, chainCadenceSec, onceChainWarning, type OnceChainVerdict } from './schedule-once-chain';
import { validateDeltaGate, type DeltaGate } from './delta-gate.service';
import { MAX_LIFETIME_MS } from './schedule-near-cap';
import {
  archivedTargetRetireDisabled, ARCHIVED_SCHEDULE_LAST_STATUS, ARCHIVE_PAUSED_SCHEDULES_NS,
  isArchivedScheduleTarget, isArchivedTargetRow, archivedTargetRefusal, recordArchivedTargetRetire,
} from '../platform/archived-target-retire';
import {
  emitScheduleDisabled, MAX_PROMPT_CHARS, MIN_INTERVAL_SEC, MAX_RUNS, SECONDS_PER_DAY, toView,
  MAX_ACTIVE_PER_SESSION, clockDriftWarningFor, MACHINE_PROMPT_REWRITES_PER_DAY,
} from './schedule-core';
import type { ScheduleView } from './schedule-core';
import {
  durationFitGuard, durationFitFirstFiringStretched, capCadenceGuard, enrichWithCapState,
  durationFitCollapseStretched,
} from './schedule-caps';
import {
  normalizeArmPrompt, resolveStoppedScheduleDecisionsSafe, queueStoppedScheduleAlertSafe,
} from './schedule-renewal';
import { parseRequiredProbes } from './schedule-alarms';
import { nextCronOccurrence, validateCronExpr, validateTimezone } from './cron-next';
import { fireScheduleTarget } from './schedule-fire';

export interface CreateScheduleInput {
  sessionId: string;
  userId: string;
  prompt: string;
  kind: 'once' | 'recurring';
  /** For 'once': delay from now. For 'recurring': the cadence (optional when cronExpr is set). */
  intervalSec?: number;
  /** Optional human-friendly job label (G04 / JOBS_SPEC J1). */
  name?: string | null;
  /** Optional 5-field cron expression (recurring only; takes precedence over intervalSec). */
  cronExpr?: string | null;
  /** Optional IANA timezone for cronExpr (defaults to 'UTC'). */
  timezone?: string | null;
  /** Deliberate finite run cap. OMITTED/null on a recurring schedule = perpetual (maxRuns NULL). */
  maxRuns?: number | null;
  /** Who wrote the prompt ('user' | 'machine' | 'system') — drift surfacing, see schema. */
  promptSetBy?: string;
  /**
   * Owner-subscription marker (ticket 4565991a): TRUE when this arm's firings
   * are content the OWNER asked to receive. Stamped ONLY by the gated callers
   * (platform-tools: a real user turn, or a run that was ITSELF an
   * owner-subscribed schedule firing re-arming its OWN chat — the one-shot
   * ladder inheritance for dormant-gated chats). NEVER defaulted inside
   * createSchedule: a plain machine arm must not launder wake noise into
   * expanded owner-subscribed render. Persists orthogonally to promptSetBy
   * (which flips on every machine prompt rewrite — the 6ef770a1 latent hole
   * this column closes).
   */
  ownerSubscribed?: boolean;
  /** Delta gate (ticket 0b1dbe75, RECURRING only): {probes: [{url, headers?,
   *  jsonPath?|pattern?}], heartbeatHours?} — the platform polls the probes at
   *  each fire time and skips the model run when nothing changed. Strictly
   *  validated here; invalid input refuses the whole create. */
  deltaGate?: unknown;
  /**
   * One-shot CHAIN link (finding B1, 2026-09-27): the id of the schedule whose
   * FIRING is arming this `once` row on its OWN chat — threaded from the run's
   * ToolContext.firedByScheduleId by schedule_self / own-chat schedule_message.
   * Stamped verbatim (after a same-session check) as chainedFromScheduleId;
   * ignored for 'recurring' arms and for non-machine authorship. The chain is
   * walked over a rolling 24h window and a ≥3-link chain is governed as a
   * recurring cadence (schedule-once-chain.ts).
   */
  chainedFromScheduleId?: string;
}

export interface CreateScheduleResult {
  ok: boolean;
  error?: string;
  schedule?: ScheduleView;
  /** True when the duplicate-backstop guard (ticket 1ead3b52) returned an
   *  already-enabled identical row instead of creating a stacked copy. */
  deduped?: boolean;
  /** Non-blocking cap-burn advisory (ticket 2694a581): the arm LANDED, but its
   *  cadence math burns most/all of the chat's daily firing cap — surfaced in
   *  the tool response so the lane can re-space before one-shot schedules and
   *  hook wakes (same counter) start skipping daily_cap. */
  warning?: string;
  /** True when a deduped re-arm CARRYING a delta gate (ticket 0b1dbe75)
   *  (re)armed it on the existing row because it differed from the stored one
   *  (markerless store → the next evaluation fires once to re-baseline). */
  gateUpdated?: boolean;
  /** Ids of same-cadence machine recurring rows this arm ATOMICALLY superseded
   *  in the create transaction (ticket ae20da66) — already cancelled; the
   *  caller must NOT cancel_schedule them again. */
  superseded?: string[];
  /** Finding B3 (2026-09-27): set when the arm-time duration fit STRETCHED a
   *  machine recurring cadence — the intervalSec the caller REQUESTED; the
   *  returned schedule carries the stretched one (≥2× the lane's p50 run
   *  length). The `warning` field says so in prose. */
  stretchedFrom?: number;
}

/**
 * One-shot CHAIN link resolution for createSchedule (finding B1, 2026-09-27):
 * a MACHINE `once` arm naming the firing schedule it descends from. Returns
 * null when the arm is not a link (recurring, non-machine, no parent, a
 * parent that is not THIS session's row — a foreign lineage is never stamped).
 * The walk fails OPEN: an error yields null (a plain one-shot, as today).
 */
async function resolveOnceChainLink(
  input: CreateScheduleInput,
  intervalSec: number,
): Promise<{ chainedFrom: string; verdict: OnceChainVerdict; warning: string | undefined } | null> {
  if (input.kind !== 'once' || input.promptSetBy !== 'machine' || !input.chainedFromScheduleId) return null;
  try {
    const parentId = String(input.chainedFromScheduleId);
    const rows = await loadOnceChainRows(input.sessionId);
    if (!rows.some((r) => r.id === parentId)) {
      const parent = await prisma.chatSchedule.findFirst({ where: { id: parentId, sessionId: input.sessionId }, select: { id: true } });
      if (!parent) return null;
    }
    const verdict = walkOnceChain(rows, parentId, Date.now());
    return { chainedFrom: parentId, verdict, warning: onceChainWarning(verdict, intervalSec) };
  } catch (err: any) {
    logger.warn(`coding schedule: once-chain evaluation failed for session ${input.sessionId.slice(0, 8)} (fail-open — plain one-shot): ${err?.message ?? err}`);
    return null;
  }
}

// ── One sweep per supervisor chat (audit 2026-10-06 T4-8, others.md F8) ────
// tt-rd's project supervisor held its STOCK 4 h sweep AND a machine-armed
// "every 3h per OWNER DIRECTIVE" sweep — 15 + 13 sweeps in 43 h with back-to-
// back pairs (the ensure dedupes only stock-opener rows, so a customized
// machine copy stood beside the stock forever). Two deterministic seams, both
// MACHINE/SYSTEM-authored rows only (an owner-armed sweep is the owner's
// cadence — the ensure already treats it as standing in for the stock):
//   - ARM: a machine RECURRING arm on a supervisor chat whose prompt is
//     sweep-shaped, while the chat's STOCK sweep is enabled, creates nothing —
//     refused with the exact update_schedule call that changes the stock
//     sweep's cadence instead (the stock row keeps sweep_triage, the backoff
//     and the doctrine rebuild a custom copy never gets).
//   - HEAL: each stock-sweep firing disables any OTHER machine/system
//     sweep-shaped recurring row on the same chat (lastStatus 'cancelled',
//     schedule_disabled with successorId = the stock row ⇒ non-alarm).
// Kill switch SUPERVISOR_ONE_SWEEP_DISABLED=1 (both seams). Fail-open.

export function supervisorOneSweepDisabled(): boolean { return process.env.SUPERVISOR_ONE_SWEEP_DISABLED === '1'; }

/** "Sweep-shaped": a stock sweep opener, or the word "sweep" within the prompt's first four words (after any leading brackets / labels). Pure. */
export function sweepShapedPrompt(prompt: unknown): boolean {
  if (typeof prompt !== 'string') return false;
  if (classifySweepPrompt(prompt)) return true;
  return /^[\s\W]*(?:[\w'’.-]+[\s\W]+){0,3}sweep(?:s|ing)?\b/i.test(prompt.slice(0, 200));
}

/**
 * ARM seam: a machine sweep-shaped recurring arm on a supervisor chat whose
 * STOCK sweep is enabled creates nothing — it is refused with the exact next
 * step (update_schedule on the stock row, whose own guards — the machine
 * floor, owner-set cadences — then apply). The stock row is never edited here
 * (an owner-set stock cadence stays the owner's). Null = proceed with the
 * create. Never throws (fail-open).
 */
async function oneSweepArmRefusal(input: CreateScheduleInput, prompt: string, intervalSec: number): Promise<CreateScheduleResult | null> {
  try {
    if (supervisorOneSweepDisabled()) return null;
    if (input.kind !== 'recurring' || input.promptSetBy !== 'machine' || !sweepShapedPrompt(prompt)) return null;
    const chat = await prisma.crossModelChat.findUnique({ where: { id: input.sessionId }, select: { isSupervisor: true, isProjectSupervisor: true } });
    if (!(chat as any)?.isSupervisor && !(chat as any)?.isProjectSupervisor) return null;
    const rows = await prisma.chatSchedule.findMany({
      where: { sessionId: input.sessionId, kind: 'recurring', enabled: true },
      orderBy: { createdAt: 'asc' },
    });
    const stock = (rows ?? []).find((r: any) => classifySweepPrompt(r.prompt) && (r.maxRuns == null || r.runsCount < r.maxRuns));
    if (!stock) return null;
    const cls = classifySweepPrompt(stock.prompt)!;
    const floorMin = Math.round(stockSweepFloorSec(cls) / 60);
    const currentMin = typeof stock.intervalSec === 'number' ? Math.round(stock.intervalSec / 60) : null;
    const wantMin = Math.round(intervalSec / 60);
    recordLoopMetric({ kind: 'supervisor_sweep_folded', sessionId: input.sessionId, meta: { seam: 'arm', outcome: 'refused_second_sweep', stockId: stock.id, sweep: cls, requestedSec: intervalSec, stockIntervalSec: stock.intervalSec ?? null } });
    logger.info(`coding schedule: second sweep arm refused on supervisor chat ${input.sessionId.slice(0, 8)} — stock sweep ${stock.id} already runs (audit 2026-10-06 T4-8)`);
    return {
      ok: false,
      error: `Refused (one sweep per supervisor): this chat already runs its stock sweep ${stock.id}${currentMin != null ? ` every ${currentMin} min` : ''} — a second sweep schedule would double the wakes, so none was created. To change the sweep cadence${wantMin !== currentMin ? ` to ${wantMin} min` : ''}, call update_schedule({id:"${stock.id}", intervalMinutes:${Math.max(wantMin, floorMin)}})${wantMin < floorMin ? ` (machine floor for stock sweeps: ${floorMin} min)` : ''}; put any extra sweep instructions in your state doc (update_supervisor_state notes) — every sweep reads it.`,
    };
  } catch (err: any) {
    logger.warn(`coding schedule: one-sweep arm check failed open for ${input.sessionId.slice(0, 8)} (the arm proceeds): ${err?.message ?? err}`);
    return null;
  }
}

/** HEAL seam: a stock-sweep firing disables the chat's other machine/system sweep-shaped recurring rows. Returns the ids disabled. Never throws. */
export async function foldDuplicateSweepsAtFire(s: { id: string; sessionId: string; prompt: string; kind: string }): Promise<string[]> {
  try {
    if (supervisorOneSweepDisabled() || s.kind !== 'recurring' || !classifySweepPrompt(s.prompt)) return [];
    const rows = await prisma.chatSchedule.findMany({
      where: { sessionId: s.sessionId, kind: 'recurring', enabled: true, id: { not: s.id } },
      select: { id: true, prompt: true, kind: true, runsCount: true, promptSetBy: true, intervalSec: true },
    });
    const doomed = (rows ?? []).filter((r: any) => r.id !== s.id && !classifySweepPrompt(r.prompt)
      && (r.promptSetBy === 'machine' || r.promptSetBy === 'system') && sweepShapedPrompt(r.prompt));
    const out: string[] = [];
    for (const r of doomed) {
      const res = await prisma.chatSchedule.updateMany({
        where: { id: r.id, enabled: true },
        data: { enabled: false, lastStatus: 'cancelled', cancelledBy: 'machine', disabledAt: new Date() },
      }).catch(() => ({ count: 0 }));
      if (res.count !== 1) continue;
      out.push(r.id);
      const mins = typeof r.intervalSec === 'number' ? Math.round(r.intervalSec / 60) : null;
      await emitScheduleDisabled({ id: r.id, sessionId: s.sessionId, kind: r.kind }, 'cancelled', r.runsCount ?? 0, {
        successorId: s.id,
        detail: `a second sweep schedule on this supervisor chat — folded into the stock sweep ${s.id} (one sweep per supervisor)`,
        successorNote: `It was a SECOND sweep on this supervisor chat — the stock sweep ${s.id} is the one sweep (one sweep per supervisor); the chat is NOT deaf.${mins != null ? ` If its ${mins}-min cadence mattered, set it on the stock sweep: update_schedule({id:"${s.id}", intervalMinutes:${mins}}).` : ''}`,
      }).catch(() => {});
      recordLoopMetric({ kind: 'supervisor_sweep_folded', sessionId: s.sessionId, meta: { seam: 'fire', stockId: s.id, foldedId: r.id, foldedIntervalSec: r.intervalSec ?? null, promptSetBy: r.promptSetBy ?? null } });
      logger.warn(`coding schedule: duplicate sweep ${r.id} on supervisor chat ${s.sessionId.slice(0, 8)} disabled — the stock sweep ${s.id} is the one sweep (audit 2026-10-06 T4-8)`);
    }
    return out;
  } catch (err: any) {
    logger.warn(`coding schedule: duplicate-sweep heal failed open for ${s.id}: ${err?.message ?? err}`);
    return [];
  }
}

/** Create a self-schedule with all guardrails enforced. */
export async function createSchedule(input: CreateScheduleInput): Promise<CreateScheduleResult> {
  const prompt = String(input.prompt || '').trim();
  if (!prompt) return { ok: false, error: 'prompt is required' };
  // Over-length prompts are rejected here — surface an ACTIONABLE error so the
  // caller shortens and retries instead of silently losing the wake (1d4c8a14).
  if (prompt.length > MAX_PROMPT_CHARS) {
    return {
      ok: false,
      error: `prompt too long (${prompt.length} chars; max ${MAX_PROMPT_CHARS}). No schedule was created — shorten it (reference a plan/file instead of pasting long content) and call again.`,
    };
  }
  if (input.kind !== 'once' && input.kind !== 'recurring') return { ok: false, error: "kind must be 'once' or 'recurring'" };

  // Threat-scan enforcement: a prompt the schedule threat scanner blocks is
  // REFUSED outright — threat patterns (prompt injection, secret reads,
  // curl/wget exfiltration, SSH/sudoers backdoor, invisible Unicode) must
  // never reach a stored schedule. Non-threat findings (cap_handoff) stay
  // observe-only warnings below.
  const lint = lintSchedulePrompt(prompt, input.promptSetBy);
  if (lint?.blocked) {
    logger.warn(`coding schedule: arm refused — prompt blocked by schedule threat scan (${lint.threatId ?? 'threat'}; chat ${input.sessionId.slice(0, 8)}, by ${input.promptSetBy ?? 'unspecified'})`);
    return {
      ok: false,
      error: `${lint.notice} No schedule was created — rewrite the prompt without the flagged content (scheduled prompts must not contain injection or secret-exfiltration payloads) and call again.`,
    };
  }

  // ARCHIVED-TARGET-RETIRE (b, 2026-10-20): an archived chat never takes a
  // machine wake (autonomy loop #13), so a schedule armed on it would only be
  // refused at every firing — refuse the ARM with the actionable next step.
  // Fail-open (an unreadable chat arms as before); kill switch
  // ARCHIVED_TARGET_RETIRE_DISABLED=1.
  if (await isArchivedScheduleTarget(input.sessionId)) {
    recordArchivedTargetRetire(input.sessionId, { surface: 'arm', action: 'refused', arm: 'create', kind: input.kind, promptSetBy: input.promptSetBy ?? null, chatId: input.sessionId });
    logger.info(`coding schedule: arm refused on ARCHIVED chat ${input.sessionId.slice(0, 8)} (archived-target-retire)`);
    return { ok: false, error: archivedTargetRefusal(input.sessionId, 'create') };
  }

  // Optional human-friendly job name + 5-field cronExpr + IANA timezone (G04 / Routines).
  let scheduleName: string | null = null;
  if (input.name !== undefined && input.name !== null) {
    const trimmedName = String(input.name).trim();
    if (trimmedName.length > 120) return { ok: false, error: 'name must be ≤ 120 characters' };
    if (trimmedName) scheduleName = trimmedName;
  }
  let cronExpr: string | null = null;
  let timezone: string | null = null;
  const rawCron = input.cronExpr !== undefined && input.cronExpr !== null ? String(input.cronExpr).trim() : '';
  const rawTz = input.timezone !== undefined && input.timezone !== null ? String(input.timezone).trim() : '';
  if (rawTz) {
    const vt = validateTimezone(rawTz);
    if (!vt.valid || !vt.normalized) return { ok: false, error: vt.error || 'Invalid timezone' };
    timezone = vt.normalized;
  }
  let cronFirstRun: Date | null = null;
  if (rawCron) {
    if (input.kind !== 'recurring') {
      return { ok: false, error: 'cronExpr is supported only for recurring schedules' };
    }
    const vc = validateCronExpr(rawCron);
    if (!vc.valid || !vc.normalized) return { ok: false, error: vc.error || 'Invalid cron expression' };
    cronExpr = vc.normalized;
    cronFirstRun = nextCronOccurrence(cronExpr, timezone ?? 'UTC', new Date());
    if (!cronFirstRun) return { ok: false, error: 'Could not compute next run time for cron expression' };
  }

  let interval = input.intervalSec !== undefined ? Math.round(Number(input.intervalSec)) : (cronExpr ? MIN_INTERVAL_SEC : NaN);
  if (!Number.isFinite(interval) || interval < MIN_INTERVAL_SEC) {
    return { ok: false, error: `interval must be ≥ ${MIN_INTERVAL_SEC}s (15 min) — the minimum between self-runs` };
  }

  // True perpetual schedules (owner directive 2026-12-31, P0): a recurring
  // schedule with NO deliberate finite run count stores maxRuns NULL — it runs
  // until its rolling expiresAt (30 days) or it is cancelled. Every rail stays:
  // the 48/day firing cap, dormant parking, duration-fit stretch, cap-cadence
  // guard, near-cap alerting and renewOnExhaustion all key off an explicit cap
  // where relevant and treat NULL as unbounded. An explicit finite maxRuns
  // (e.g. 50 / 84 / 90 / 180 / 500) is stored EXACTLY (clamped to MAX_RUNS as
  // before); one-shots stay maxRuns 1.
  const maxRuns = input.kind === 'once'
    ? 1
    : (input.maxRuns == null ? null : Math.min(MAX_RUNS, Math.max(1, input.maxRuns)));

  // Arm-time duration fit (finding B3, 2026-09-27): a MACHINE recurring cadence
  // shorter than 2× this lane's p50 run length is STRETCHED to fit (the row
  // carries the stretched interval; the result says so) — a cadence shorter
  // than the run only busy-skips. Runs BEFORE the cap-cadence guard so every
  // downstream check (cap math, dedup, same-cadence collapse, clock drift)
  // sees the interval the row will actually carry. Owner arms are advised,
  // never overridden. Fail-open.
  let durationWarning: string | undefined;
  let stretchedFrom: number | undefined;
  // First-firing delay (fixer pass on B3, 2026-09-27): the stretch is a
  // RECURRENCE change only — the first firing keeps the REQUESTED delay
  // (min(requested, stretched)), so a lane that ends its run with
  // `schedule_self recurring 15 min` to continue is picked up in 15 min when it
  // is idle; a still-busy lane rides the sweeper's +3-min busy-skip retry
  // (fires within 3 min of going idle — exactly the pre-B3 shape), and the
  // post-fire re-arm (the claim: nextRunAt = firedAt + intervalSec) carries the
  // stretched cadence from then on. SCHEDULE_DURATION_FIT_FIRST_FIRING_STRETCHED=1
  // restores first-firing-waits-the-full-stretched-interval.
  let firstDelaySec = interval;
  if (input.kind === 'recurring') {
    const fit = await durationFitGuard(input.sessionId, interval, input.promptSetBy === 'machine');
    if (fit) {
      durationWarning = fit.warn;
      if (fit.stretched) {
        stretchedFrom = interval;
        interval = fit.intervalSec;
        firstDelaySec = durationFitFirstFiringStretched() ? interval : Math.min(stretchedFrom, interval);
        if (firstDelaySec < interval) {
          durationWarning = `${fit.warn} The FIRST firing keeps your requested delay (+${Math.round(firstDelaySec / 60)} min); the stretched cadence applies from the second firing on.`;
        }
        logger.info(`coding schedule: recurring machine arm for session ${input.sessionId.slice(0, 8)} stretched ${stretchedFrom}s → ${interval}s (first firing +${firstDelaySec}s; p50 run ${Math.round(fit.p50RunMs / 60000)} min over ${fit.samples} runs; finding B3)`);
      }
    }
  }

  // Cap-cadence guard (ticket 2694a581): a recurring cadence whose own
  // projection can NEVER fit the chat's daily firing cap is REFUSED for
  // machine arms (the 15m-at-cap-48 class — the sweeper would skip every
  // firing past the cap and the chat would go deaf to one-shots and hook
  // wakes sharing the counter). Owner arms and ≥75%-of-cap cadences land
  // with a loud warning instead. Placed BEFORE the duplicate-backstop guard
  // so an identical re-arm of an un-fittable cadence gets the actionable
  // refusal, not a silent dedup.
  let cadenceWarning: string | undefined;
  if (input.kind === 'recurring') {
    // A perpetual row (maxRuns NULL) has the runaway bound MAX_RUNS remaining —
    // the cap-cadence math still sees a finite runway (same as before).
    const verdict = await capCadenceGuard(input.sessionId, interval, maxRuns ?? MAX_RUNS, input.promptSetBy === 'machine');
    if (verdict?.refuse) {
      logger.info(`coding schedule: recurring arm refused for session ${input.sessionId.slice(0, 8)} — ${interval}s projects ${verdict.effectiveDaily}/day vs cap ${verdict.cap} (ticket 2694a581)`);
      return { ok: false, error: verdict.refuse };
    }
    cadenceWarning = verdict?.warn;
  }

  // One-shot CHAIN (finding B1, 2026-09-27 — bench 66f0b0c9: 29 one-shots in
  // 26h, every one re-armed by the previous firing's run, and NO recurring
  // control ever saw a cadence: dedupe is per kind, dormancy/renew are
  // recurring-only, maxRuns is 1 so the cap-cadence math projects nothing).
  // A MACHINE `once` arm that names the firing schedule it descends from is a
  // chain LINK: stamp chainedFromScheduleId, walk the chain over the rolling
  // 24h window, and once it reaches ONCE_CHAIN_RECURRING_LINKS govern the link
  // as a recurring cadence — here the cap-cadence guard on the chain's
  // OBSERVED cadence (a 15-min delay behind a 40-min run is a ~55-min
  // cadence). OBSERVE-ONLY: the can-never-fit class lands with the ⚠️ CAP
  // MATH warning (the same text an owner arm gets) and a `warned_cap_cadence`
  // metric — never a refusal on a lane's OWN one-shot re-arm (a blocking gate
  // on machine work). The dedupe below also matches an enabled RECURRING
  // twin; the sweeper applies the fire-time dormancy check (observe-only) and
  // the busy-skip accounting. The arm-time dormancy gate is deliberately NOT
  // evaluated: the arming run is itself a live run, so the predicate can
  // never be dormant here. The parent must be a row of THIS session (a
  // foreign id is dropped, never stamped). Telemetry records every stamped
  // link; the walk fails open.
  const chainLink = await resolveOnceChainLink(input, interval);
  const onceChain: OnceChainVerdict | null = chainLink?.verdict ?? null;
  const chainedFrom: string | null = chainLink?.chainedFrom ?? null;
  const chainWarning = chainLink?.warning;
  const chainRecurringLike = onceChain?.recurringLike === true;
  const chainMetricBase = onceChain && chainedFrom
    ? {
        chainedFrom, rootId: onceChain.rootId, links: onceChain.links, recurringLike: onceChain.recurringLike,
        intervalSec: interval, observedCadenceSec: onceChain.observedCadenceSec, cadenceSec: chainCadenceSec(interval, onceChain),
        guardDisabled: false,
      }
    : null;
  if (chainRecurringLike && onceChain) {
    const cadence = chainCadenceSec(interval, onceChain);
    const projected = Math.floor(SECONDS_PER_DAY / cadence);
    // machineActor=false: the owner-arm shape (warn, never refuse) so a lane's
    // own re-arm always lands.
    const verdict = await capCadenceGuard(input.sessionId, cadence, projected, false);
    if (verdict?.warn && verdict.effectiveDaily > verdict.cap) {
      // The can-never-fit class, observed: the arm lands with the CAP MATH
      // warning; the metric names what enforcement would have done.
      logger.info(`coding schedule: one-shot chain link for session ${input.sessionId.slice(0, 8)} can never fit the cap — chain of ${onceChain.links} links at ~${Math.round(cadence / 60)} min projects ${verdict.effectiveDaily}/day vs cap ${verdict.cap}; armed with a warning (observe-only, finding B1)`);
      recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_ONCE_CHAIN, sessionId: input.sessionId, value: onceChain.links, meta: { ...chainMetricBase, outcome: 'warned_cap_cadence', cap: verdict.cap, wouldRefuse: true } });
    }
    cadenceWarning = [cadenceWarning, verdict?.warn].filter(Boolean).join('\n\n') || undefined;
  }

  // Delta gate (ticket 0b1dbe75): recurring-only, strictly validated BEFORE the
  // dedup guard below — an invalid gate refuses the WHOLE arm (a silently-
  // dropped gate would leave the caller believing the cheap-poll skip is armed
  // while burning full runs).
  let deltaGate: DeltaGate | undefined;
  if (input.deltaGate !== undefined) {
    if (input.kind === 'once') {
      return { ok: false, error: 'deltaGate only applies to recurring schedules (a one-shot fires exactly once — there is nothing to skip). No schedule was created — re-arm with kind \'recurring\' or drop deltaGate.' };
    }
    const v = validateDeltaGate(input.deltaGate);
    if (v.error || !v.gate) return { ok: false, error: `${v.error ?? 'invalid deltaGate'} No schedule was created.` };
    deltaGate = v.gate;
  }

  // Duplicate-backstop guard (ticket 1ead3b52): a MACHINE-authored arm whose
  // normalized prompt EXACTLY matches an already-enabled, still-live schedule
  // of the same kind on this session returns the EXISTING row (deduped:true)
  // instead of stacking a copy — the observed churn was a verdict-waiting lane
  // holding TWO enabled once-schedules ~1 min apart for the same backstop job.
  // Machine arms only: an owner-typed schedule is explicit instruction, never
  // second-guessed. "Live" = runsCount < maxRuns (or uncapped): a one-shot
  // that already FIRED stays enabled until the next sweeper tick disables it
  // and must NOT swallow the lane's next-link re-arm. Placed before the
  // active-count cap so a deduped arm never trips the cap either.
  if (input.promptSetBy === 'machine') {
    // A recurring-like chain link (finding B1) ALSO matches an enabled
    // RECURRING twin: a lane that already holds the recurring version of the
    // job must not stack one-shot links beside it.
    const enabledRows = await prisma.chatSchedule.findMany({
      where: { sessionId: input.sessionId, kind: chainRecurringLike ? { in: ['once', 'recurring'] } : input.kind, enabled: true },
    });
    const want = normalizeArmPrompt(prompt);
    const dupe = enabledRows.find((r) =>
      (r.maxRuns == null || r.runsCount < r.maxRuns) && normalizeArmPrompt(r.prompt) === want);
    if (dupe && chainMetricBase) {
      recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_ONCE_CHAIN, sessionId: input.sessionId, value: onceChain?.links ?? 0, meta: { ...chainMetricBase, outcome: 'deduped', dupeId: dupe.id, dupeKind: dupe.kind } });
    }
    if (dupe) {
      // Delta gate (review finding, ticket 0b1dbe75): a deduped re-arm that
      // CARRIES a gate must not silently drop it — (re)arm it on the EXISTING
      // row when it differs from what's stored (platform-maintained marker/
      // checkedAt/lastError are stripped from both sides before comparing, so
      // an identical config never churns a re-baseline). A replaced gate
      // stores markerless probes → the next evaluation FIRES once to
      // re-baseline. An arm WITHOUT a gate leaves the existing row's gate
      // untouched (clearing is update_schedule's explicit job).
      if (deltaGate) {
        const storedBare = validateDeltaGate((dupe as any).deltaGate).gate;
        const differs = JSON.stringify(storedBare ?? null) !== JSON.stringify(deltaGate);
        let row = dupe;
        if (differs) {
          row = await prisma.chatSchedule.update({ where: { id: dupe.id }, data: { deltaGate: deltaGate as any } });
          logger.info(`coding schedule: delta gate (re)armed on deduped row ${dupe.id} (ticket 0b1dbe75)`);
        }
        const [schedule] = await enrichWithCapState([toView(row)], () => input.sessionId);
        return { ok: true, schedule, deduped: true, gateUpdated: differs };
      }
      logger.info(`coding schedule: duplicate ${input.kind} arm deduped for session ${input.sessionId.slice(0, 8)} — returning existing ${dupe.id} (ticket 1ead3b52)`);
      const [schedule] = await enrichWithCapState([toView(dupe)], () => input.sessionId);
      return { ok: true, schedule, deduped: true };
    }
  }

  // One sweep per supervisor chat (audit 2026-10-06 T4-8): a machine
  // sweep-shaped recurring arm beside the enabled stock sweep is refused with
  // the update_schedule next step.
  const secondSweep = await oneSweepArmRefusal(input, prompt, interval);
  if (secondSweep) return secondSweep;

  // Cap active schedules per session.
  const active = await prisma.chatSchedule.count({ where: { sessionId: input.sessionId, enabled: true } });
  if (active >= MAX_ACTIVE_PER_SESSION) {
    return { ok: false, error: `Too many active schedules (${active}/${MAX_ACTIVE_PER_SESSION}) for this session. cancel_schedule one first.` };
  }

  // Goal-gate (ticket b1d435fd, owner directive 2026-09-18): a MACHINE/SYSTEM
  // recurring wake may arm only while its project has live work (an
  // active/blocked goal, an open todo, a live/queued run, or a live watched
  // resource). Arming on a dormant project is refused with the one-line
  // reason — zero-work heartbeats must never START, not just be parked later.
  // Owner-authored arms (promptSetBy 'user') and one-shots are never gated;
  // the predicate fails open on error.
  if (input.kind === 'recurring') {
    const dormancy = await evaluateScheduleDormancy(input.sessionId, input.promptSetBy);
    if (dormancy.dormant) {
      logger.info(`coding schedule: recurring arm refused for session ${input.sessionId.slice(0, 8)} — ${dormancy.reason}`);
      return {
        ok: false,
        error:
          `Refused: ${dormancy.reason}. No schedule was created — a recurring wake may arm only while its project has live work. ` +
          `The wake path for new work is event hooks, not heartbeats. If the owner explicitly wants this monitor anyway, they can arm it themselves (owner-authored schedules are never gated).`,
      };
    }
  }

  const now = Date.now();
  // Clock-drift advisory (ticket 903249e5): a daily-regime (≥12h) cadence that
  // is not day-aligned marches around the clock — the owner's 1219m "daily"
  // digest landed 221 min earlier every firing and woke them at 4 AM. NON-
  // blocking (the arm lands, exactly like the cap-cadence advisory); rides the
  // same `warning` field so every tool surface renders it. Computed AFTER every
  // refusal/dedup exit so only a genuinely-created row carries it.
  const driftWarning = clockDriftWarningFor(input.kind, interval, now);
  // wake-cadence-4 (observe-only prompt lint): a machine-authored prompt that
  // carries a cap-driven successor/hand-off clause gets a notice on the tool
  // result + one loop_metrics row — never a refusal. Threat findings were
  // refused above; only non-blocked findings reach this point.
  if (lint) {
    recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_PROMPT_LINT, sessionId: input.sessionId, meta: { rule: lint.rule, seam: 'create', kind: input.kind } });
  }
  // The one-shot chain advisory (finding B1) rides the same field — the arm
  // LANDS; the lane learns it is now a governed cadence and how to re-shape it.
  const armWarning = [durationWarning, chainWarning, cadenceWarning, driftWarning, lint?.notice].filter(Boolean).join('\n\n') || undefined;
  // (maxRuns is computed above — the cap-cadence guard needs it; deltaGate was
  // strictly validated above, before the dedup guard.)
  //
  // Same-cadence collapse (ticket ae20da66): a MACHINE recurring arm SUPERSEDES
  // every other enabled machine/system recurring row on this session at the
  // SAME interval — in the SAME transaction as the create. The mishap: an
  // agent-driven renewal is two separate tool calls (create-new, then
  // cancel-old); a deploy SIGTERM between them left BOTH 120m sweeps enabled on
  // one chat (the 1ead3b52 dedup guard is prompt-identical-only, and the
  // 5ba5f03e deploy resume brief only bars repeating EXECUTED calls — nothing
  // re-ran the stranded cancel), double-burning the chat's daily cap until a
  // supervisor hand-cancelled. Collapsing at the store makes renewal atomic
  // from the caller's side: create-new IS cancel-old, deploy-safe at any
  // interrupt point. Owner-armed rows ('user') and legacy NULL-promptSetBy rows
  // are NEVER collapsed — explicit instruction is never second-guessed (same
  // doctrine as the dedup guard and the dormancy gate); a genuinely different
  // second job rides a different interval. Placed after the 1ead3b52 dedup
  // guard, so an identical-prompt re-arm still ADOPTS the existing row and
  // never reaches here.
  // A STRETCHED arm skips the collapse (fixer pass on B3, 2026-09-27): the fit
  // erases the interval as the job discriminator the collapse relies on — two
  // different machine jobs requested at 15 and 30 min on a 600-min lane both
  // land at the floor, and the collapse would cancel the older one as a
  // "renewal". The requested cadence is not stored on the row, so no finer
  // discriminator exists: a stretched arm never collapses (the 1ead3b52 dedup
  // still adopts an identical prompt; the +3-min busy-skip retry absorbs any
  // overlap). SCHEDULE_DURATION_FIT_COLLAPSE_STRETCHED=1 restores collapse-at-
  // the-stretched-cadence.
  const collapseSkippedForStretch = stretchedFrom !== undefined && !durationFitCollapseStretched();
  const collapseSameCadence = input.kind === 'recurring' && input.promptSetBy === 'machine' && !collapseSkippedForStretch;
  const { row, superseded } = await prisma.$transaction(async (tx) => {
    const created = await tx.chatSchedule.create({
      data: {
        sessionId: input.sessionId,
        userId: input.userId,
        prompt,
        kind: input.kind,
        intervalSec: interval,
        nextRunAt: cronFirstRun ?? new Date(now + firstDelaySec * 1000),
        maxRuns,
        expiresAt: new Date(now + MAX_LIFETIME_MS),
        enabled: true,
        ...(scheduleName ? { name: scheduleName } : {}),
        ...(cronExpr ? { cronExpr } : {}),
        ...(timezone ? { timezone } : {}),
        ...(input.promptSetBy ? { promptSetBy: input.promptSetBy } : {}),
        // Owner-subscription marker (ticket 4565991a): persisted VERBATIM from
        // the gated caller — never defaulted here (a plain machine arm stays
        // NULL/unmarked so wake noise can never launder itself into expanded
        // owner-subscribed render).
        ...(input.ownerSubscribed !== undefined ? { ownerSubscribed: input.ownerSubscribed } : {}),
        ...(deltaGate ? { deltaGate: deltaGate as any } : {}),
        // One-shot CHAIN link (finding B1): the firing schedule this machine
        // one-shot descends from — same-session-checked above; NULL otherwise.
        ...(chainedFrom ? { chainedFromScheduleId: chainedFrom } : {}),
      },
    });
    let stale: Array<{ id: string; runsCount: number }> = [];
    if (collapseSameCadence) {
      // Re-read INSIDE the transaction (not the dedup guard's earlier read) so
      // a sibling run's same-cadence arm racing the create is seen too.
      stale = await tx.chatSchedule.findMany({
        where: {
          sessionId: input.sessionId,
          kind: 'recurring',
          enabled: true,
          intervalSec: interval,
          id: { not: created.id },
          promptSetBy: { in: ['machine', 'system'] },
        },
        select: { id: true, runsCount: true },
      });
      if (stale.length) {
        await tx.chatSchedule.updateMany({
          where: { id: { in: stale.map((s) => s.id) } },
          data: { enabled: false, lastStatus: 'cancelled', cancelledBy: 'machine', disabledAt: new Date() },
        });
      }
    }
    return { row: created, superseded: stale };
  });
  logger.info(
    `coding schedule: created ${row.id} (${input.kind}, every ${interval}s${firstDelaySec !== interval ? `, first firing +${firstDelaySec}s` : ''}) for session ${input.sessionId.slice(0, 8)}` +
    (superseded.length ? ` — atomically superseded ${superseded.length} same-cadence row(s): ${superseded.map((s) => s.id).join(', ')} (ticket ae20da66)` : '') +
    (collapseSkippedForStretch ? ' — same-cadence collapse skipped: stretched cadence (fixer B3)' : ''),
  );
  // One schedule_disabled per superseded row, emitted OUTSIDE the transaction
  // (the emission does its own prisma/redis work). successorId = the new row ⇒
  // non-alarm class (hooks.service.isAlarmEvent) and the "lane is NOT deaf"
  // note — this is a routine rollover, not a stopped cadence.
  for (const s of superseded) {
    await emitScheduleDisabled(
      { id: s.id, sessionId: input.sessionId, kind: 'recurring' },
      'cancelled', s.runsCount,
      { successorId: row.id },
    );
  }
  // Lane revival (SA0906): a fresh enabled schedule closes any open
  // stopped-schedule decision on this chat — the successor IS the resolution
  // (named in the resolution note, v1#12; only a RECURRING row counts).
  if (input.kind === 'recurring') await resolveStoppedScheduleDecisionsSafe(input.sessionId, row.id);
  // One-shot chain telemetry (finding B1): every stamped link records, guard
  // on or off — the chain's shape (links / observed cadence) is the signal.
  if (chainMetricBase && onceChain) {
    recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_ONCE_CHAIN, sessionId: input.sessionId, value: onceChain.links, meta: { ...chainMetricBase, scheduleId: row.id, outcome: 'armed' } });
    if (chainRecurringLike) {
      logger.info(`coding schedule: ${row.id} is link ${onceChain.links} of a one-shot chain on session ${input.sessionId.slice(0, 8)} (observed cadence ~${Math.round((onceChain.observedCadenceSec ?? interval) / 60)} min) — governed as a recurring cadence (finding B1)`);
    }
  }
  const [schedule] = await enrichWithCapState([toView(row)], () => input.sessionId);
  return {
    ok: true,
    schedule,
    ...(armWarning ? { warning: armWarning } : {}),
    ...(superseded.length ? { superseded: superseded.map((s) => s.id) } : {}),
    ...(stretchedFrom !== undefined ? { stretchedFrom } : {}),
  };
}

/** All schedules for a session (both enabled and finished/cancelled). ENABLED
 *  rows are queried EXPLICITLY and never windowed by the history cap — the old
 *  newest-50 window silently dropped a long-lived ACTIVE recurring schedule
 *  once 50+ newer (mostly terminal) rows accumulated, so list_schedules
 *  reported a live monitor as gone (ticket dd0d37ac; getScheduleHealth below
 *  carries the same fix for the status payload). Terminal history stays capped. */
export async function listSchedules(sessionId: string): Promise<ScheduleView[]> {
  const [enabled, terminal] = await Promise.all([
    prisma.chatSchedule.findMany({ where: { sessionId, enabled: true }, orderBy: { createdAt: 'desc' } }),
    prisma.chatSchedule.findMany({ where: { sessionId, enabled: false }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);
  // A row flipping enabled between the two parallel reads could land in BOTH
  // halves — dedup by id, active wins (same race handled in
  // listSchedulesForUser). Merged list stays newest-first.
  const byId = new Map<string, (typeof enabled)[number]>();
  for (const s of [...enabled, ...terminal]) if (!byId.has(s.id)) byId.set(s.id, s);
  const rows = [...byId.values()].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  return enrichWithCapState(rows.map(toView), () => sessionId);
}

/** Cancel (disable) a schedule owned by this session. Returns false if not found.
 *  v1#13: stamps cancelledBy + disabledAt. The only production caller is the
 *  workspace-panel Schedules tab (platform.service.cancelChatSchedule — an
 *  explicit OWNER action), so the default attribution is 'owner'; a machine
 *  caller must say so via opts so the digest backstop can re-offer its lane. */
export async function cancelSchedule(sessionId: string, id: string, opts?: { initiator?: 'owner' | 'machine'; actorChatId?: string | null }): Promise<boolean> {
  const row = await prisma.chatSchedule.findFirst({ where: { id, sessionId } });
  if (!row) return false;
  await prisma.chatSchedule.update({
    where: { id },
    data: { enabled: false, lastStatus: 'cancelled', cancelledBy: opts?.initiator ?? 'owner', disabledAt: new Date() },
  });
  logger.info(`coding schedule: cancelled ${id} for session ${sessionId.slice(0, 8)} (initiator ${opts?.initiator ?? 'owner'})`);
  await emitScheduleDisabled({ ...row, sessionId }, 'cancelled', row.runsCount, opts?.actorChatId ? { actorChatId: opts.actorChatId } : undefined);
  return true;
}

/**
 * Ticket bf656696 — the ticket-lane archive deadlock. archiveChat REFUSES
 * while a chat has enabled schedules (platform.service 409 "This chat has
 * enabled schedules — pause or cancel them before archiving"), and a finished
 * ticket lane legitimately leaves schedules behind: the verdict-wait BACKSTOP
 * (schedule_self, ticket 1ead3b52 posture) and other continuation lanes arm
 * ≥20-min one-shots that nobody cancels when the ticket closes. The dispatcher
 * retried the archive every drain (30 min) forever — "not archived yet …
 * retrying next drain" — while the still-armed schedules kept the lane reading
 * LIVE, so its slot never freed: prod sat 3/3 occupied all afternoon with the
 * queue climbing. The dispatcher now pauses the lane's enabled schedules
 * itself (it OWNS the lane chat — it spawned it) before archiving, exactly
 * what an owner would do by hand on the Schedules tab.
 *
 * PAUSE (enabled:false + cancelledBy 'machine'), never DELETE: the row stays
 * inspectable/resumable, and every disable site emits ONE schedule_disabled
 * hook event (the cadence self-noticing doctrine, 2026-08-24 fix 2) so a
 * subscribed supervisor learns the cadence stopped the minute it happens.
 * One event PER ROW — the doctrine is per disable, not per batch. Returns the
 * number paused; never throws (the archive attempt proceeds regardless).
 */
export async function pauseSchedulesForLaneArchive(
  sessionId: string,
  actor: { actorChatId?: string | null; archiveRetire?: { detail: string }; keptLane?: { reason: string } } = {},
): Promise<number> {
  // Lane lifecycle fourth review (2026-10-22): `keptLane` — the dispatcher's
  // pause-ONLY cure for a closed ticket's lane a house rule KEEPS (an owner
  // question, a human in it, …) that was still running past the 30-min window:
  // the rows pause exactly as the plain path does ('lane_archive', alarm-class,
  // never remembered), but the event says the lane is KEPT, never "being archived".
  // ARCHIVED-TARGET-RETIRE (d, 2026-10-20): the coding session API's archive
  // passes archiveRetire — its rows pause as 'paused:archived' with a
  // target_archived (non-alarm) event and are REMEMBERED so a restore re-arms
  // exactly them. The ticket dispatcher's call (no archiveRetire) is unchanged.
  const retire = actor.archiveRetire && !archivedTargetRetireDisabled() ? actor.archiveRetire : null;
  try {
    const rows = await prisma.chatSchedule.findMany({ where: { sessionId, enabled: true } });
    for (const row of rows) {
      await prisma.chatSchedule.update({
        where: { id: row.id },
        data: { enabled: false, lastStatus: retire ? ARCHIVED_SCHEDULE_LAST_STATUS : 'lane_archive', cancelledBy: 'machine', disabledAt: new Date() },
      });
      if (retire) {
        logger.info(`coding schedule: paused ${row.id} for session ${sessionId.slice(0, 8)} (session archived — archived-target-retire)`);
        await emitScheduleDisabled({ id: row.id, sessionId, kind: row.kind }, 'target_archived', row.runsCount, { detail: retire.detail });
        continue;
      }
      logger.info(`coding schedule: paused ${row.id} for session ${sessionId.slice(0, 8)} (lane archive — ticket bf656696${actor.keptLane ? ', lane kept' : ''})`);
      const detail = actor.keptLane
        ? `the ticket dispatcher paused this kept lane's schedules (kept: ${actor.keptLane.reason})`
        : 'the ticket dispatcher archived this lane chat';
      await emitScheduleDisabled(
        { id: row.id, sessionId, kind: row.kind },
        'lane_archive',
        row.runsCount,
        { ...(actor.actorChatId ? { actorChatId: actor.actorChatId } : {}), detail, ...(actor.keptLane ? { keptLane: true } : {}) },
      );
    }
    if (retire && rows.length) {
      await rememberArchivePausedSchedules(sessionId, rows.map((r) => r.id));
      recordArchivedTargetRetire(sessionId, { surface: 'schedule', action: 'paused', seam: 'session_archive', chatId: sessionId, scheduleIds: rows.map((r) => r.id).slice(0, 20) }, rows.length);
    }
    return rows.length;
  } catch (err: any) {
    logger.warn(`coding schedule: lane-archive pause failed for ${sessionId.slice(0, 8)} (non-fatal): ${err?.message ?? err}`);
    return 0;
  }
}

/**
 * ARCHIVED-TARGET-RETIRE (2026-10-20): merge schedule ids into the chat's
 * archive-paused record (read-modify-write, the hooks.service
 * rememberArchivePausedHooks twin). Best-effort — a miss leaves the row for
 * one resume_schedule.
 */
export async function rememberArchivePausedSchedules(chatId: string, ids: string[]): Promise<void> {
  if (!chatId || !ids.length) return;
  try {
    const store = await import('../memory/context-store');
    const prev = await store.storeGet<{ ids?: unknown }>(ARCHIVE_PAUSED_SCHEDULES_NS(chatId), 'ids').catch(() => null);
    const merged = [...new Set([...(Array.isArray(prev?.ids) ? (prev!.ids as unknown[]).map(String) : []), ...ids])];
    await store.storePut(ARCHIVE_PAUSED_SCHEDULES_NS(chatId), 'ids', { ids: merged, at: new Date().toISOString() });
  } catch { /* best-effort */ }
}

/**
 * ARCHIVED-TARGET-RETIRE (2026-10-20) — the RESTORE half: re-enable exactly the
 * schedules the archive paused (the remembered ids that are still this chat's,
 * still disabled and still 'paused:archived' — a row someone cancelled since
 * stays cancelled). Each row resumes through setScheduleEnabledForChat, so the
 * completed / active-cap / stale-nextRunAt / lapsed-expiry rules apply exactly
 * as for an owner resume. Called by every unarchive path (archiveChat restore,
 * the session API's archived:false, the user-turn dispatch heal). Never
 * throws; returns the number resumed.
 */
export async function resumeSchedulesForRestoredChat(chatId: string): Promise<number> {
  if (!chatId || archivedTargetRetireDisabled()) return 0;
  try {
    const store = await import('../memory/context-store');
    const rec = await store.storeGet<{ ids?: unknown }>(ARCHIVE_PAUSED_SCHEDULES_NS(chatId), 'ids');
    const ids = Array.isArray(rec?.ids) ? (rec!.ids as unknown[]).map(String).filter(Boolean) : [];
    if (!ids.length) return 0;
    const rows = await prisma.chatSchedule.findMany({
      where: { id: { in: ids }, sessionId: chatId, enabled: false, lastStatus: ARCHIVED_SCHEDULE_LAST_STATUS },
      select: { id: true },
    });
    const resumed: string[] = [];
    for (const r of rows ?? []) {
      const res = await setScheduleEnabledForChat(chatId, r.id, true, { restore: true }).catch(() => null);
      if (res?.ok && res.changed) resumed.push(r.id);
    }
    await store.storeDelete(ARCHIVE_PAUSED_SCHEDULES_NS(chatId), 'ids').catch(() => {});
    logger.info(`coding schedule: chat ${chatId.slice(0, 8)} restored — re-armed ${resumed.length}/${ids.length} schedule(s) its archive paused (archived-target-retire)`);
    recordArchivedTargetRetire(chatId, { surface: 'schedule', action: 'restored', chatId, scheduleIds: resumed.slice(0, 20), remembered: ids.length }, resumed.length);
    return resumed.length;
  } catch (err: any) {
    logger.warn(`coding schedule: restore-time re-arm for chat ${chatId.slice(0, 8)} failed (non-fatal): ${err?.message ?? err}`);
    return 0;
  }
}

/**
 * Post-cancel deaf-lane warning for the cancel_schedule TOOL result (same
 * 2026-08-30 incident as the emitScheduleDisabled suffix): the cancelling agent
 * hears IMMEDIATELY when it just disabled the chat's last enabled schedule —
 * the hook event above only reaches a SUBSCRIBED supervisor. Returns null when
 * the chat still has enabled schedules (nothing to warn about) or the id does
 * not resolve for this user.
 */
export async function deafLaneWarningForUser(userId: string, id: string): Promise<string | null> {
  const scheduleId = await resolveScheduleIdForUser(userId, id);
  if (!scheduleId) return null;
  const row = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId }, select: { sessionId: true } });
  if (!row) return null;
  const remaining = await prisma.chatSchedule.count({ where: { sessionId: row.sessionId, enabled: true } });
  if (remaining > 0) return null;
  return `WARNING — chat ${row.sessionId} now has NO enabled schedules: if it runs standing work (monitors, assigned goal todos), it is DEAF until re-armed. Arm the replacement NOW with schedule_message — never defer a re-arm to a note or state doc (notes get compacted away; only an armed schedule fires).`;
}

// NOTE: session-scoped schedule updates are handled by the platform-level
// update_schedule tool (updateScheduleForUser below) — a session-scoped variant
// here would be shadowed by platform dispatch and drift out of sync.

// ── Pause / resume (workspace-panel Schedules tab REST surface) ────────────────

export type SetScheduleEnabledResult =
  | { ok: true; schedule: ScheduleView; changed: boolean }
  | { ok: false; reason: 'not_found' | 'completed' | 'too_many_active' | 'dormant' | 'archived'; error: string };

/**
 * Pause (enabled:false) or resume (enabled:true) ONE schedule on a chat — the
 * workspace panel's Schedules tab (owner-only REST; the chat-ownership gate
 * lives in platform.service.setChatScheduleEnabled). Chat-scoped lookup: the
 * id must belong to sessionId — a wrong-chat id is indistinguishable from a
 * missing one ('not_found', no existence leak).
 *
 * Pause follows the enabled:false doctrine (see emitScheduleDisabled: EVERY
 * disable site emits ONE schedule_disabled hook event) with reason 'paused' —
 * lastStatus says 'paused' (so a resume is an expected follow-up), and a
 * subscribed supervisor still hears the cadence stop, deaf-lane suffix
 * included (a paused last schedule leaves the lane just as deaf).
 *
 * Resume respects the platform's cadence rules rather than blindly flipping
 * the bit:
 *   - a COMPLETED schedule (runsCount ≥ maxRuns — every fired 'once' included)
 *     stays terminal: re-enabling would only have the sweeper disable it again
 *     as 'expired' on its next tick. Honest error instead.
 *   - MAX_ACTIVE_PER_SESSION is re-checked — a resume arms a schedule exactly
 *     like a create does.
 *   - a STALE nextRunAt (in the past — the usual state after any pause longer
 *     than the gap to the next firing) is recomputed to now + intervalSec so a
 *     resume never triggers an immediate catch-up fire.
 *   - a lapsed expiresAt slides to now + MAX_LIFETIME_MS (the sliding-expiry
 *     doctrine: an explicit owner resume is at least as alive as a firing).
 *
 * Both directions are IDEMPOTENT: a row already in the requested state is a
 * quiet no-op (changed:false) — no duplicate hook event, and no lastStatus
 * rewrite (a re-pause must not relabel a 'cancelled' row as 'paused').
 * Resuming a 'cancelled' row IS allowed — cancel persists as enabled:false +
 * lastStatus, nothing else is destroyed, and this is what the UI's short
 * "Cancelled — Undo" affordance calls.
 */
export async function setScheduleEnabledForChat(sessionId: string, scheduleId: string, enabled: boolean, opts?: { actorChatId?: string | null; restore?: boolean }): Promise<SetScheduleEnabledResult> {
  const row = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, sessionId } });
  if (!row) return { ok: false, reason: 'not_found', error: 'Schedule not found' };

  if (row.enabled === enabled) {
    const [schedule] = await enrichWithCapState([toView(row)], () => sessionId);
    return { ok: true, schedule, changed: false };
  }

  if (!enabled) {
    const updated = await prisma.chatSchedule.update({ where: { id: row.id }, data: { enabled: false, lastStatus: 'paused', cancelledBy: 'owner', disabledAt: new Date() } });
    logger.info(`coding schedule: paused ${row.id} for session ${sessionId.slice(0, 8)}`);
    await emitScheduleDisabled(row, 'paused', row.runsCount, opts?.actorChatId ? { actorChatId: opts.actorChatId } : undefined);
    const [schedule] = await enrichWithCapState([toView(updated)], () => sessionId);
    return { ok: true, schedule, changed: true };
  }

  // ARCHIVED-TARGET-RETIRE (b, 2026-10-20): a resume on an ARCHIVED chat would
  // only be refused at every firing — refuse it with the next step. The
  // restore path (resumeSchedulesForRestoredChat, opts.restore) IS the
  // unarchive and skips the check. Fail-open; kill switch
  // ARCHIVED_TARGET_RETIRE_DISABLED=1.
  if (!opts?.restore && await isArchivedScheduleTarget(sessionId)) {
    recordArchivedTargetRetire(sessionId, { surface: 'arm', action: 'refused', arm: 'resume', scheduleId: row.id, chatId: sessionId });
    return { ok: false, reason: 'archived', error: archivedTargetRefusal(sessionId, 'resume') };
  }

  // Resume — cadence rules first.
  if ((row.maxRuns != null && row.runsCount >= row.maxRuns) || (row.kind === 'once' && row.runsCount >= 1)) {
    return {
      ok: false, reason: 'completed',
      error: `Schedule already completed its run${row.maxRuns != null && row.maxRuns > 1 ? `s (${row.runsCount}/${row.maxRuns})` : ''} — it cannot resume; create a new schedule instead.`,
    };
  }
  const active = await prisma.chatSchedule.count({ where: { sessionId, enabled: true } });
  if (active >= MAX_ACTIVE_PER_SESSION) {
    return {
      ok: false, reason: 'too_many_active',
      error: `Too many active schedules (${active}/${MAX_ACTIVE_PER_SESSION}) on this chat — cancel or pause one first.`,
    };
  }
  // Dormancy-aware re-arm (ticket b101ad89): a goal-gate AUTO-PARKED row
  // ('parked:dormant', ticket b1d435fd) resumes only if the underlying
  // dormancy has actually lifted. Resuming while the project stays dormant
  // would violate the owner's standing zero-wake directive AND be futile —
  // the fire-time gate re-parks the row on its very next tick (park → resume
  // → park churn). The row stays parked with the honest one-line reason;
  // the way back is the same as every other dormant lane: live work
  // reappears (goal/todo/run) and the ensure/resume paths re-arm a RECURRING
  // row. The gate predicate never throws (fail-open), and an OWNER-authored row
  // (promptSetBy 'user'/NULL) is never gated by design — the owner's own
  // explicit instruction is exactly the override this check honors.
  if (row.lastStatus === DORMANT_LAST_STATUS) {
    const dormancy = await evaluateScheduleDormancy(sessionId, row.promptSetBy);
    if (dormancy.dormant) {
      logger.info(`coding schedule: resume refused for ${row.id} — still dormant: ${dormancy.reason}`);
      const wayBack = 'it re-arms itself once the project has live work again (an active goal, an open todo, or a live run), or you can resume it from that project\'s chat once work resumes.';
      return {
        ok: false, reason: 'dormant',
        error: `This schedule is auto-parked because ${dormancy.reason}. Resuming it now would violate the zero-wake rule for dormant projects — ${wayBack}`,
      };
    }
  }
  const now = Date.now();
  // busySkips: 0 — a resume starts a FRESH streak: the old count already spent
  // its alarm crossings, so a resumed-then-blocked lane could never alarm again.
  const data: { enabled: true; lastStatus: string; cancelledBy: null; disabledAt: null; busySkips: 0; nextRunAt?: Date; expiresAt?: Date } =
    { enabled: true, lastStatus: 'resumed', cancelledBy: null, disabledAt: null, busySkips: 0 }; // a re-enabled row is no longer a stop (v1#13)
  const nextAt = new Date(row.nextRunAt as any).getTime();
  if (!Number.isFinite(nextAt) || nextAt <= now) data.nextRunAt = new Date(now + (row.intervalSec ?? MIN_INTERVAL_SEC) * 1000);
  const expAt = row.expiresAt ? new Date(row.expiresAt as any).getTime() : null;
  if (expAt !== null && expAt <= now) data.expiresAt = new Date(now + MAX_LIFETIME_MS);
  const updated = await prisma.chatSchedule.update({ where: { id: row.id }, data });
  logger.info(`coding schedule: resumed ${row.id} for session ${sessionId.slice(0, 8)}${data.nextRunAt ? ' (stale nextRunAt recomputed)' : ''}${data.expiresAt ? ' (lapsed expiry slid)' : ''}`);
  // Lane revival (SA0906): a resume closes the chat's open stopped-schedule
  // decisions — the re-enabled cadence IS the resolution. v1#12: only a
  // RECURRING row is a successor (a resumed one-shot is not a lane heartbeat).
  if (row.kind === 'recurring') await resolveStoppedScheduleDecisionsSafe(sessionId, row.id);
  const [schedule] = await enrichWithCapState([toView(updated)], () => sessionId);
  return { ok: true, schedule, changed: true };
}

/* ── Durable owner-answer wake retry (remediation P2 v1#6, 2026-09-09) ────────
 * The owner-questions answer wake is fire-and-forget (fireScheduleTarget): a
 * busy chat, a spent daily budget, or a mid-call process death parked the
 * OWNER'S ANSWER until the chat's next organic wake. This arms a DB-backed
 * one-shot retry through the existing sweeper — the row survives deploys,
 * busy-skips re-arm every ~3 min, cap-skips retry each interval, and the 24h
 * expiresAt bounds it. The prompt LEADS with a machine-readable marker
 * ([owner-answer-retry:<oq id>]) used for the per-question dedupe below.
 * Direct row create (not createSchedule): the 15-min interval floor and the
 * per-session active cap are agent-fan-out guardrails; this is ONE harness-
 * authored retry per answered question, wanted within minutes.
 */
export const OWNER_ANSWER_RETRY_MARKER_PREFIX = '[owner-answer-retry:';
const OWNER_ANSWER_RETRY_DELAY_SEC = 180; // first attempt ~3 min out; busy re-arms keep the same pace
const OWNER_ANSWER_RETRY_LIFETIME_MS = 24 * 60 * 60 * 1000;

export async function armOwnerAnswerRetrySchedule(opts: {
  sessionId: string;
  prompt: string;
  marker: string;
}): Promise<{ ok: boolean; scheduleId?: string; reason?: string }> {
  try {
    const marker = String(opts.marker || '').slice(0, 120);
    if (!marker.startsWith(OWNER_ANSWER_RETRY_MARKER_PREFIX)) {
      return { ok: false, reason: 'bad_marker' };
    }
    // Per-question dedupe: one live retry row per marker.
    const existing = await prisma.chatSchedule.findFirst({
      where: { sessionId: opts.sessionId, enabled: true, prompt: { startsWith: marker } },
      select: { id: true },
    });
    if (existing) return { ok: true, scheduleId: existing.id };
    const retireOn = !archivedTargetRetireDisabled();
    const chat = await prisma.crossModelChat.findUnique({
      where: { id: opts.sessionId },
      select: retireOn ? { userId: true, archivedAt: true, codingState: { select: { status: true } } } : { userId: true },
    });
    if (!chat) return { ok: false, reason: 'not_found' };
    // ARCHIVED-TARGET-RETIRE (b, 2026-10-20): never arm a retry ONTO an
    // archived chat — every attempt would be refused for 24 h (the owner
    // answer is re-routed to a supervisor upstream, owner-questions.ts).
    if (retireOn && isArchivedTargetRow(chat as any)) {
      recordArchivedTargetRetire(opts.sessionId, { surface: 'arm', action: 'refused', arm: 'owner_answer_retry', marker, chatId: opts.sessionId });
      logger.info(`coding schedule: owner-answer retry refused on ARCHIVED chat ${opts.sessionId.slice(0, 8)} (${marker}) — archived-target-retire`);
      return { ok: false, reason: 'archived' };
    }
    const now = Date.now();
    const prompt = `${marker}\n${String(opts.prompt || '').trim()}`.slice(0, MAX_PROMPT_CHARS);
    const row = await prisma.chatSchedule.create({
      data: {
        sessionId: opts.sessionId,
        userId: chat.userId,
        prompt,
        kind: 'once',
        intervalSec: OWNER_ANSWER_RETRY_DELAY_SEC,
        nextRunAt: new Date(now + OWNER_ANSWER_RETRY_DELAY_SEC * 1000),
        maxRuns: 1,
        expiresAt: new Date(now + OWNER_ANSWER_RETRY_LIFETIME_MS),
        enabled: true,
        promptSetBy: 'system', // harness-authored — never counts as autonomous drift
      },
      select: { id: true },
    });
    logger.info(`coding schedule: owner-answer durable retry ${row.id} armed on ${opts.sessionId.slice(0, 8)} (${marker})`);
    return { ok: true, scheduleId: row.id };
  } catch (err: any) {
    return { ok: false, reason: String(err?.message ?? err).slice(0, 200) };
  }
}

/** Compact heartbeat view of a session's schedules for status payloads. */
export async function getScheduleHealth(sessionId: string): Promise<{ active: number; terminal: number; items: Array<Pick<ScheduleView, 'id' | 'kind' | 'intervalSec' | 'nextRunAt' | 'lastFiredAt' | 'lastStatus' | 'runsCount' | 'maxRuns' | 'busySkips'>> }> {
  // Active rows are queried EXPLICITLY (bounded by MAX_ACTIVE_PER_SESSION, so no
  // take needed) — the old newest-50-then-filter window dropped a long-lived
  // recurring row once 50+ newer terminal rows accumulated, reporting a live
  // monitor as dead (active: 0) and inviting a duplicate recreation.
  const [rows, terminal] = await Promise.all([
    prisma.chatSchedule.findMany({ where: { sessionId, enabled: true }, orderBy: { createdAt: 'desc' } }),
    prisma.chatSchedule.count({ where: { sessionId, enabled: false } }),
  ]);
  const items = rows.map(r => ({
    id: r.id, kind: r.kind, intervalSec: r.intervalSec ?? null,
    nextRunAt: r.nextRunAt instanceof Date ? r.nextRunAt.toISOString() : (r.nextRunAt as string),
    lastFiredAt: r.lastFiredAt ? (r.lastFiredAt instanceof Date ? r.lastFiredAt.toISOString() : (r.lastFiredAt as string)) : null,
    lastStatus: r.lastStatus ?? null, runsCount: r.runsCount, maxRuns: r.maxRuns ?? null,
    // A lane held busy is invisible in lastStatus alone — surface the streak.
    busySkips: r.busySkips ?? 0,
  }));
  return { active: items.length, terminal, items };
}

// ── User-scoped variants (P1 platform unification) ────────────────────────────
// The platform tools / future REST API operate as the USER, not as one session.

/** Minimum length for an id PREFIX to resolve (8 = the prefix style agent-facing
 *  truncation produces). Shorter inputs stay exact-only. */
export const MIN_SCHEDULE_ID_PREFIX_LEN = 8;

/**
 * Exact-id-or-unique-prefix resolution (owner-scoped) — same contract as the
 * hook tools' resolveHookIdForUser (nightly-lane postmortem 2026-08-27): a lane
 * holding only a severed prefix ("6bdedc2a-…", from a message-content cap or
 * the 8-char citation style) dead-ended with "No such schedule". Order: exact
 * id → unique ≥8-char prefix. Zero matches → null; MULTIPLE → throw listing the
 * candidate full ids — never guess. Plain Error (not AppError): this module is
 * imported by jest suites that do not mock the error-handler (its config/env
 * chain exits the worker at import), and the tool surface renders any
 * rejection's message to the model either way.
 */
export async function resolveScheduleIdForUser(userId: string, idOrPrefix: string): Promise<string | null> {
  const id = String(idOrPrefix || '').trim();
  if (!id) return null;
  const exact = await prisma.chatSchedule.findFirst({ where: { id, userId } });
  if (exact) return exact.id;
  if (id.length < MIN_SCHEDULE_ID_PREFIX_LEN) return null;
  const matches = await prisma.chatSchedule.findMany({
    where: { userId, id: { startsWith: id } },
    select: { id: true },
    take: 5,
  });
  if (!matches.length) {
    // audit 2026-10-08 W3-3: the shared heal tier — a ≥8-char suffix / prefix+suffix splice, owner-scoped.
    const { healIdRef } = await import('../platform/id-ref');
    const healed = await healIdRef(id, {
      byPrefix: async (prefix, take) => (await prisma.chatSchedule.findMany({ where: { userId, id: { startsWith: prefix } }, select: { id: true }, take })).map((r) => r.id),
      bySuffix: async (suffix, take) => (await prisma.chatSchedule.findMany({ where: { userId, id: { endsWith: suffix } }, select: { id: true }, take })).map((r) => r.id),
    }, 'schedule');
    if (healed.ok) return healed.id;
    if (healed.reason === 'ambiguous') {
      throw new Error(`Ambiguous schedule id "${id}" — matches ${healed.candidates.length} of your schedules: ${healed.candidates.join(', ')}. Pass the full id.`);
    }
    return null;
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous schedule id prefix "${id}" — matches ${matches.length} of your schedules: ${matches.map((m) => m.id).join(', ')}. Pass the full id.`);
  }
  return matches[0].id;
}

export interface UserScheduleView extends ScheduleView {
  /** The target chat (== crossmodel_chats.id; a coding session iff it carries a workspace satellite). */
  sessionId: string;
}

/**
 * ONE of this user's schedules, ANY status, by exact id or unique ≥8-char
 * prefix (ticket 03aef0da): the listing behind schedule_get keeps every active
 * row but only the newest-100 TERMINAL rows, so a schedule stopped after a
 * [FLEET ATTENTION] block named it (and older than that window) read "No such
 * schedule" — an id the harness itself had just printed. Owner-scoped; an
 * ambiguous prefix throws with the candidates (resolveScheduleIdForUser).
 */
export async function getScheduleForUser(userId: string, idOrPrefix: string): Promise<UserScheduleView | null> {
  const id = await resolveScheduleIdForUser(userId, idOrPrefix);
  if (!id) return null;
  const row = await prisma.chatSchedule.findFirst({ where: { id, userId } });
  if (!row) return null;
  const [view] = await enrichWithCapState([{ ...toView(row), sessionId: row.sessionId }], (v) => v.sessionId);
  return view ?? null;
}

/** All of a user's schedules across every chat (both enabled and finished),
 *  newest first. */
export async function listSchedulesForUser(userId: string): Promise<UserScheduleView[]> {
  // ACTIVE rows are queried EXPLICITLY (per-chat actives are bounded by
  // MAX_ACTIVE_PER_SESSION, so no take needed) and never windowed out by the
  // history cap — the same live-monitor-invisible bug as listSchedules
  // (ticket dd0d37ac / feedback dd0d37ac: an active 242-run recurring schedule
  // vanished from two consecutive full listings while it kept firing — the old
  // newest-first take window dropped it once enough newer terminal rows piled
  // up, and "the listing looked complete"). Terminal history stays capped at
  // the newest 100. A row flipping enabled between the two parallel reads
  // could land in BOTH halves — dedup by id, active wins. The merged list is
  // re-sorted newest-first (matches listSchedules above).
  const [active, terminal] = await Promise.all([
    prisma.chatSchedule.findMany({ where: { userId, enabled: true }, orderBy: { createdAt: 'desc' } }),
    prisma.chatSchedule.findMany({ where: { userId, enabled: false }, orderBy: { createdAt: 'desc' }, take: 100 }),
  ]);
  const byId = new Map<string, (typeof active)[number]>();
  for (const s of [...active, ...terminal]) if (!byId.has(s.id)) byId.set(s.id, s);
  const rows = [...byId.values()].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  return enrichWithCapState(rows.map((s) => ({ ...toView(s), sessionId: s.sessionId })), (v) => v.sessionId);
}

/**
 * Cancel (disable) a schedule owned by this USER. Returns false if not found.
 * `initiator` (SA0906): 'owner' (default — REST DELETE, fleet dashboard,
 * user-anchored cancel_schedule) is an explicit human choice and files NO
 * stopped-schedule decision; 'machine' (a machine-triggered run's tool call —
 * platform-tools passes ctx.userTurnAt ? 'owner' : 'machine') queues the
 * delayed lane-liveness re-check exactly like a cap/expiry stop.
 */
export async function cancelScheduleForUser(
  userId: string,
  id: string,
  opts?: { initiator?: 'owner' | 'machine'; actorChatId?: string | null },
): Promise<boolean> {
  const scheduleId = await resolveScheduleIdForUser(userId, id);
  if (!scheduleId) return false;
  const row = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId } });
  if (!row) return false;
  // v1#13: persist WHO disabled it + WHEN — the digest backstop re-offers
  // machine-cancelled recurring lanes durably (the 12-min timer is only the
  // lossy fast path), and forensics stop guessing from lastStatus alone.
  await prisma.chatSchedule.update({
    where: { id: row.id },
    data: { enabled: false, lastStatus: 'cancelled', cancelledBy: opts?.initiator === 'machine' ? 'machine' : 'owner', disabledAt: new Date() },
  });
  logger.info(`schedule: cancelled ${row.id} for user ${userId.slice(0, 8)} (initiator ${opts?.initiator ?? 'owner'})`);
  await emitScheduleDisabled(row, 'cancelled', row.runsCount, opts?.actorChatId ? { actorChatId: opts.actorChatId } : undefined);
  if (opts?.initiator === 'machine' && row.kind === 'recurring') {
    await queueStoppedScheduleAlertSafe(row.id, 'cancelled');
  }
  return true;
}

/**
 * Update a schedule owned by this USER (feedback c6147f39): prompts and cadence
 * were immutable, so multi-day autonomous work left STALE schedules firing
 * superseded instructions — a production hazard when a phase transition makes
 * an old prompt actively wrong. Mutable here: prompt and/or intervalSec
 * (recurring cadence). kind/maxRuns stay immutable — cancel + recreate for
 * those. An interval change keeps the current nextRunAt: the next firing
 * happens on the old timing, subsequent ones on the new cadence.
 */
export async function updateScheduleForUser(
  userId: string,
  id: string,
  updates: {
    prompt?: string;
    intervalSec?: number;
    name?: string | null;
    cronExpr?: string | null;
    timezone?: string | null;
    promptSetBy?: string;
    requiredProbes?: unknown;
    deltaGate?: unknown;
    ownerSubscribed?: boolean;
  },
): Promise<{ ok: boolean; schedule?: UserScheduleView; error?: string; warning?: string; stretchedFrom?: number }> {
  const scheduleId = await resolveScheduleIdForUser(userId, id);
  if (!scheduleId) return { ok: false, error: `No such schedule "${id}".` };
  const row = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId } });
  if (!row) return { ok: false, error: `No such schedule "${id}".` };
  // CanLaw B1: updating a DISABLED/terminal row used to "succeed" silently —
  // the caller believed its cadence was re-steered while the row would never
  // fire again. Refuse with an honest envelope naming the state and the fix.
  if (!row.enabled) {
    return {
      ok: false,
      error: `Schedule ${row.id} is DISABLED (last status: ${row.lastStatus ?? 'unknown'}) — it will never fire again, so updating it changes nothing. ` +
        `Nothing was updated. ${row.lastStatus === 'paused' || row.lastStatus === 'cancelled' || row.lastStatus === 'parked:dormant' ? 'Resume it first (resume_schedule, or the Schedules tab), or ' : ''}create a fresh schedule with schedule_message/schedule_self instead.`,
    };
  }
  const data: {
    prompt?: string;
    intervalSec?: number;
    name?: string | null;
    cronExpr?: string | null;
    timezone?: string | null;
    nextRunAt?: Date;
    promptSetBy?: string;
    requiredProbes?: any;
    deltaGate?: any;
    ownerSubscribed?: boolean;
  } = {};
  if (updates.name !== undefined) {
    if (updates.name === null || !String(updates.name).trim()) {
      data.name = null;
    } else {
      const trimmed = String(updates.name).trim();
      if (trimmed.length > 120) return { ok: false, error: 'Name must be ≤ 120 characters.' };
      data.name = trimmed;
    }
  }
  if (updates.timezone !== undefined) {
    if (updates.timezone === null || !String(updates.timezone).trim()) {
      data.timezone = null;
    } else {
      const vt = validateTimezone(String(updates.timezone).trim());
      if (!vt.valid || !vt.normalized) return { ok: false, error: vt.error || 'Invalid timezone.' };
      data.timezone = vt.normalized;
    }
  }
  if (updates.cronExpr !== undefined) {
    if (updates.cronExpr === null || !String(updates.cronExpr).trim()) {
      data.cronExpr = null;
    } else {
      if (row.kind !== 'recurring') return { ok: false, error: 'cronExpr is supported only for recurring schedules.' };
      const vc = validateCronExpr(String(updates.cronExpr).trim());
      if (!vc.valid || !vc.normalized) return { ok: false, error: vc.error || 'Invalid cron expression.' };
      const tz = data.timezone !== undefined ? (data.timezone ?? 'UTC') : ((row as any).timezone ?? 'UTC');
      const nextAt = nextCronOccurrence(vc.normalized, tz, new Date());
      if (!nextAt) return { ok: false, error: 'Could not compute next run time for cron expression.' };
      data.cronExpr = vc.normalized;
      data.nextRunAt = nextAt;
    }
  } else if (data.timezone !== undefined && (row as any).cronExpr) {
    const nextAt = nextCronOccurrence((row as any).cronExpr, data.timezone ?? 'UTC', new Date());
    if (nextAt) data.nextRunAt = nextAt;
  }
  // Once-row retime (82c13b77): set when this update retimes a kind:'once'
  // row — the 'retimed' line is logged AFTER the write so a later
  // whole-update refusal never reports a retime that did not land (review C3).
  let onceRetime = false;
  if (updates.prompt !== undefined) {
    const prompt = updates.prompt.trim();
    if (!prompt) return { ok: false, error: 'Prompt cannot be empty.' };
    // Threat-scan enforcement: a prompt rewrite the schedule threat scanner
    // blocks is REFUSED — nothing written.
    const promptThreat = lintSchedulePrompt(prompt, updates.promptSetBy);
    if (promptThreat?.blocked) {
      logger.warn(`coding schedule: prompt update refused — blocked by schedule threat scan (${promptThreat.threatId ?? 'threat'}; schedule ${row.id.slice(0, 8)}, by ${updates.promptSetBy ?? 'unspecified'})`);
      return {
        ok: false,
        error: `${promptThreat.notice} Nothing was updated — rewrite the prompt without the flagged content (scheduled prompts must not contain injection or secret-exfiltration payloads) and call again.`,
      };
    }
    data.prompt = prompt;
    // A prompt rewrite re-stamps authorship (an interval-only tweak keeps it).
    if (updates.promptSetBy) data.promptSetBy = updates.promptSetBy;
  }
  // Owner-subscription marking (ticket 4565991a): true marks the row's
  // firings as owner-subscribed content (renders EXPANDED); false unmarks.
  // Deliberately INDEPENDENT of a prompt rewrite — a machine update_schedule
  // that rewrites the prompt (restamping promptSetBy 'machine') passes
  // ownerSubscribed undefined and PRESERVES the mark (the 6ef770a1 latent
  // hole: the mark used to live in promptSetBy and collapsed the digest
  // again on every machine rewrite). The gates live in platform-tools: a
  // real user turn, or a firing that was ITSELF owner-subscribed updating
  // its OWN chat's row (ladder inheritance) — never a plain machine arm.
  if (updates.ownerSubscribed !== undefined) data.ownerSubscribed = updates.ownerSubscribed;
  if (updates.intervalSec !== undefined) {
    if (!Number.isFinite(updates.intervalSec) || updates.intervalSec < MIN_INTERVAL_SEC) {
      return { ok: false, error: `Interval must be at least ${Math.round(MIN_INTERVAL_SEC / 60)} minutes.` };
    }
    // ── wake-cadence-3 (2026-09-27 tt-rd audit): STOCK-SWEEP FLOOR. The tt-rd
    //    project supervisor halved its own stock sweep to 30 min during an
    //    outage wake (receipt f089cbf4, 2026-09-24 01:55Z) and nothing ever
    //    restored it — the only project sweep in the fleet below default, 48
    //    sweeps/day at 76 % no-op. A MACHINE turn may not set a stock sweep
    //    (fleet or project opener) below its default cadence; owner turns may. ──
    if (row.kind === 'recurring') {
      const floorRefusal = stockSweepFloorRefusal({ cls: classifySweepPrompt(row.prompt), machineActor: updates.promptSetBy === 'machine', intervalSec: Math.round(updates.intervalSec) });
      if (floorRefusal) {
        recordLoopMetric({ kind: LOOP_METRIC_KINDS.SWEEP_BACKOFF, sessionId: row.sessionId, meta: { chatId: row.sessionId, scheduleId: row.id, kind: 'floor_refused', from: row.intervalSec ?? null, to: Math.round(updates.intervalSec) } });
        logger.info(`schedule: interval update refused for stock sweep ${row.id} — ${Math.round(updates.intervalSec / 60)} min is below the stock-sweep floor (wake-cadence-3)`);
        return { ok: false, error: `Refused: ${floorRefusal}` };
      }
    }
    // ── Once-row retime (2026-09-21, Fleet-reported d2e1f633 class) ──────────
    // intervalMinutes on a kind:'once' row used to be a SILENT NO-OP with a
    // lying envelope: intervalSec was stored (meaningless — the row fires once
    // and dies at runsCount>=1, maybeRenewOnExhaustion refuses non-recurring)
    // while nextRunAt never moved, so the caller's "fire later" intent was
    // dropped — yet the response printed "now every N min", which the CanLaw
    // supervisor read as a flip to a recurring 27-minute cadence, and the lane
    // burned 3 cancel+re-arm rows (d2e1f633/da38d705/c79a0960) getting the
    // timing right. Create-time semantics (createSchedule line ~368) make
    // intervalSec the DELAY to the single firing — retiming now means exactly
    // that: nextRunAt = now + interval, kind stays 'once', and the log line
    // records the retime.
    if (row.kind === 'once') {
      const newRunAt = new Date(Date.now() + Math.round(updates.intervalSec) * 1000);
      // Review C1 (2026-09-22): expiresAt is a HARD lifetime ceiling the sweeper
      // enforces BEFORE firing (processDueScheduleRow disables 'expired' first) —
      // a retime landing past it would return ok:true for a row that can NEVER
      // fire (a NEW lost-firing mode; the old no-op at least kept the original
      // firing time). Refuse honestly, naming the ceiling.
      if (row.expiresAt && newRunAt.getTime() > row.expiresAt.getTime()) {
        return {
          ok: false,
          error: `Schedule ${row.id} is a ONE-SHOT whose lifetime expires at ${row.expiresAt.toISOString()} — a retime to +${Math.round(updates.intervalSec / 60)} min would land past that ceiling and the row would be disabled 'expired' WITHOUT ever firing. ` +
            `Nothing was updated. Pick a firing time before the expiry, or cancel this row and arm a fresh one-shot.`,
        };
      }
      data.intervalSec = Math.round(updates.intervalSec);
      data.nextRunAt = newRunAt;
      onceRetime = true;
      // The 'retimed' line is logged AFTER the write (review C3): later
      // whole-update refusals (requiredProbes / deltaGate / the prompt-rewrite
      // cap) must never report a retime that did not land.
    } else {
      data.intervalSec = Math.round(updates.intervalSec);
    }
  }
  // Required probes (P7 G13): null clears the gate; an array must survive
  // parseRequiredProbes (tool required; argPattern a valid regex) or the whole
  // update is refused with the shape spelled out — a silently-dropped probe
  // list would leave the caller believing the gate is armed.
  if (updates.requiredProbes !== undefined) {
    if (updates.requiredProbes === null || (Array.isArray(updates.requiredProbes) && updates.requiredProbes.length === 0)) {
      // Prisma nullable-Json contract: JS null is rejected at runtime — DbNull
      // writes an SQL NULL (the project-digest etaSummary pattern).
      data.requiredProbes = Prisma.DbNull as any;
    } else {
      const probes = parseRequiredProbes(updates.requiredProbes);
      if (!probes.length) {
        return { ok: false, error: 'requiredProbes must be an array of {tool, argPattern?} entries (tool = the receipt tool name; argPattern = an optional VALID regex tested against the receipt ids envelope), or null/[] to clear. Nothing was updated.' };
      }
      data.requiredProbes = probes as any;
    }
  }
  // Delta gate (ticket 0b1dbe75): null clears the gate (Prisma.DbNull — the
  // requiredProbes contract above); otherwise strict validation — the whole
  // update is refused with the shape spelled out. A REPLACED gate stores
  // markerless probes (validateDeltaGate strips platform-maintained fields),
  // so the next evaluation FIRES once to re-baseline. 'once' rows are refused:
  // a single firing has nothing to skip.
  if (updates.deltaGate !== undefined) {
    if (updates.deltaGate === null) {
      data.deltaGate = Prisma.DbNull as any;
    } else {
      if (row.kind === 'once') {
        return { ok: false, error: 'deltaGate only applies to recurring schedules (a one-shot fires exactly once — there is nothing to skip). Nothing was updated.' };
      }
      const v = validateDeltaGate(updates.deltaGate);
      if (v.error || !v.gate) {
        return { ok: false, error: `${v.error ?? 'invalid deltaGate'} Shape: {probes: [{url (https only, no credentials), headers? (≤8 name/value pairs), jsonPath? | pattern? — exactly one}], heartbeatHours? (1-168, default 6)}; or null to clear. Nothing was updated.` };
      }
      data.deltaGate = v.gate as any;
    }
  }
  if (!Object.keys(data).length) return { ok: false, error: 'Nothing to update — pass prompt, intervalMinutes, requiredProbes and/or deltaGate.' };

  // Cap-cadence guard (ticket 2694a581) — the same math as createSchedule,
  // keyed off the runs the row has LEFT (a nearly-exhausted row cannot burn
  // the cap). A refusal rejects the WHOLE update — nothing half-applies.
  let cadenceWarning: string | undefined;
  let durationWarning: string | undefined;
  let stretchedFrom: number | undefined;
  if (data.intervalSec !== undefined && row.kind === 'recurring') {
    // Arm-time duration fit (finding B3, 2026-09-27) — the same math as
    // createSchedule: a MACHINE cadence shorter than 2× the lane's p50 run
    // length is stretched; the cap guard below evaluates the stretched value.
    const fit = await durationFitGuard(row.sessionId, data.intervalSec, updates.promptSetBy === 'machine', row.id);
    if (fit) {
      durationWarning = fit.warn;
      if (fit.stretched) {
        logger.info(`schedule: interval update for ${row.id} stretched ${data.intervalSec}s → ${fit.intervalSec}s (p50 run ${Math.round(fit.p50RunMs / 60000)} min over ${fit.samples} runs; finding B3)`);
        stretchedFrom = data.intervalSec;
        data.intervalSec = fit.intervalSec;
      }
    }
    // Perpetual rows (maxRuns NULL) are unbounded — a 500-run runway would hit
    // 0 remaining after 500 runs and silently bypass the cap guard (review
    // finding, 2026-12-31).
    const remaining = remainingRunBudget(row);
    const verdict = await capCadenceGuard(row.sessionId, data.intervalSec, remaining, updates.promptSetBy === 'machine');
    if (verdict?.refuse) {
      logger.info(`schedule: interval update refused for ${row.id} — ${data.intervalSec}s projects ${verdict.effectiveDaily}/day vs cap ${verdict.cap} (ticket 2694a581)`);
      return { ok: false, error: `${verdict.refuse} Nothing was updated.` };
    }
    cadenceWarning = verdict?.warn;
  }
  // ── P6 (N4): prompt-rewrite ledger + machine-rewrite cap. Applies only to a
  // REAL prompt change (interval-only tweaks and no-op rewrites skip both). ──
  if (data.prompt !== undefined && data.prompt !== row.prompt) {
    const author = updates.promptSetBy || 'user';
    if (author === 'machine') {
      // Count today's machine rewrites from the ledger (fail-open on a read
      // error — uncertainty must never block a legitimate update).
      const since = new Date(Date.now() - 24 * 3600 * 1000);
      const rewrites = await prisma.schedulePromptHistory
        .count({ where: { scheduleId: row.id, author: 'machine', createdAt: { gte: since } } })
        .catch(() => 0);
      if (rewrites >= MACHINE_PROMPT_REWRITES_PER_DAY) {
        // Gate flip 2026-09-11 (owner: full steam): the cap LOGS instead of
        // refusing — the rewrite falls through to the ledger append + update
        // below.
        logger.warn(`schedule: machine prompt-rewrite cap crossed for ${row.id} (${rewrites} in 24h ≥ ${MACHINE_PROMPT_REWRITES_PER_DAY}/day) — observed; the rewrite lands`);
      }
    }
    // Preserve the OUTGOING prompt BEFORE overwriting (append-only ledger; also
    // the cap's counting record and the fire-time "prompt changed (vN)" notice).
    // Best-effort: a ledger hiccup must not block a legitimate update.
    await prisma.schedulePromptHistory
      .create({ data: { scheduleId: row.id, prompt: row.prompt, author } })
      .catch((err: any) => logger.warn(`schedule: prompt-history append failed for ${row.id} (non-fatal): ${err?.message}`));
  }
  // Clock-drift advisory (ticket 903249e5) — the same math as createSchedule,
  // evaluated against the cadence the row will CARRY after the update (the new
  // interval when changing it, else the unchanged stored one: a prompt-only
  // rewrite of an already-drifting row surfaces the drift too). Computed after
  // every refusal so only a genuinely-written update carries it;
  // non-blocking — the update lands, the warning rides the response.
  const postInterval = data.intervalSec !== undefined ? data.intervalSec : row.intervalSec;
  const driftWarning = clockDriftWarningFor(row.kind, postInterval, Date.now());
  // wake-cadence-4 (observe-only prompt lint) — same rule as createSchedule, on a REAL prompt change only.
  const lint = data.prompt !== undefined && data.prompt !== row.prompt ? lintSchedulePrompt(data.prompt, updates.promptSetBy) : null;
  if (lint) {
    recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_PROMPT_LINT, sessionId: row.sessionId, meta: { rule: lint.rule, seam: 'update', scheduleId: row.id } });
  }
  const armWarning = [durationWarning, cadenceWarning, driftWarning, lint?.notice].filter(Boolean).join('\n\n') || undefined;
  const updated = await prisma.chatSchedule.update({ where: { id: row.id }, data });
  logger.info(`schedule: updated ${row.id} for user ${userId.slice(0, 8)} (${Object.keys(data).join('+')})`);
  // Owner-armed cadence edited by a MACHINE run (fixer 2026-09-27, AUDIT CHURN
  // finding 1): the supervisors' doctrine scopes "lengthen its cadence" to
  // machine-armed rows and says an owner-armed cadence (promptSetBy user, or a
  // legacy NULL — the same reading the project-supervisor heal uses) is
  // reported UP, never edited. This row measures the residual; it never
  // refuses (gates on machine lanes stay observe-only). The update above has
  // already landed.
  if (data.intervalSec !== undefined && updates.promptSetBy === 'machine' && (row.promptSetBy === 'user' || row.promptSetBy == null)
      && data.intervalSec !== row.intervalSec) {
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.SCHEDULE_OWNER_CADENCE_EDIT,
      sessionId: row.sessionId,
      meta: { scheduleId: row.id, kind: row.kind, fromIntervalSec: row.intervalSec ?? null, toIntervalSec: data.intervalSec, promptSetBy: row.promptSetBy ?? null },
    });
    logger.info(`schedule: machine run changed the cadence of OWNER-ARMED schedule ${row.id} (${row.intervalSec ?? '∅'}s → ${data.intervalSec}s) — observed (doctrine: report UP, never edit)`);
  }
  // wake-cadence-3 (fixer 2026-09-27): ATTRIBUTE a recurring row's interval
  // write to its author — the stock-sweep floor heal
  // (project-supervisor.service ensureProjectSweepSchedule) reads the newest
  // attributed `schedule.update` row and leaves an OWNER-lowered stock sweep
  // alone (the floor refusal promises "An owner turn may still set it lower").
  // Same discriminator as the floor refusal: promptSetBy 'machine' is a machine
  // turn (the update_schedule tool always passes the actor); anything else —
  // the Schedules-tab REST edit, a real user turn — is the owner. Best-effort:
  // the Activity write never blocks the update.
  if (row.kind === 'recurring' && data.intervalSec !== undefined && data.intervalSec !== row.intervalSec) {
    try {
      await prisma.activity.create({
        data: {
          userId, action: 'schedule.update', resource: 'platform',
          metadata: {
            scheduleId: row.id, chatId: row.sessionId, fields: ['intervalSec'],
            source: updates.promptSetBy === 'machine' ? INTERVAL_ATTRIBUTION_MACHINE_SOURCE : INTERVAL_ATTRIBUTION_OWNER_SOURCE,
            from: row.intervalSec ?? null, to: data.intervalSec,
          },
        },
      });
    } catch { /* attribution is best-effort */ }
  }
  if (onceRetime) {
    logger.info(`schedule: retimed one-shot ${row.id} — single firing now at ${updated.nextRunAt instanceof Date ? updated.nextRunAt.toISOString() : updated.nextRunAt}`);
  }
  const [schedule] = await enrichWithCapState([{ ...toView(updated), sessionId: updated.sessionId }], (v) => v.sessionId);
  return { ok: true, schedule, ...(armWarning ? { warning: armWarning } : {}), ...(stretchedFrom !== undefined ? { stretchedFrom } : {}) };
}

/**
 * Trigger one of the user's schedules on demand (`POST /crossmodel/jobs/:id/run`).
 * Fires immediately without shifting a recurring clock-time schedule's `nextRunAt`.
 */
export async function runScheduleNowForUser(
  userId: string,
  idOrPrefix: string,
): Promise<
  | { ok: true; schedule: UserScheduleView; started: true; queued: boolean; steered: boolean }
  | { ok: false; reason: 'not_found' | 'disabled' | 'not_started'; error: string }
> {
  const scheduleId = await resolveScheduleIdForUser(userId, idOrPrefix);
  if (!scheduleId) return { ok: false, reason: 'not_found', error: 'Schedule not found' };
  const row = await prisma.chatSchedule.findFirst({ where: { id: scheduleId, userId } });
  if (!row) return { ok: false, reason: 'not_found', error: 'Schedule not found' };
  if (!row.enabled) {
    return { ok: false, reason: 'disabled', error: 'Schedule is paused or disabled — resume it before running.' };
  }
  const res = await fireScheduleTarget({ id: row.id, sessionId: row.sessionId, prompt: row.prompt });
  if (!res.started) {
    return { ok: false, reason: 'not_started', error: `Could not start schedule run (${res.reason ?? 'busy'}).` };
  }
  const now = new Date();
  const nextRunsCount = row.runsCount + 1;
  const reachedCap = row.kind === 'once' || (row.maxRuns != null && nextRunsCount >= row.maxRuns);
  const updated = await prisma.chatSchedule.update({
    where: { id: row.id },
    data: {
      runsCount: nextRunsCount,
      lastFiredAt: now,
      lastStatus: 'started',
      busySkips: 0,
      ...(((row as any).consecFailures ?? 0) > 0 ? { consecFailures: 0 } : {}),
      ...(reachedCap ? { enabled: false, disabledAt: now } : {}),
    },
  });
  const [schedule] = await enrichWithCapState([{ ...toView(updated), sessionId: updated.sessionId }], (v) => v.sessionId);
  return { ok: true, schedule, started: true, queued: res.queued === true, steered: res.steered === true };
}
