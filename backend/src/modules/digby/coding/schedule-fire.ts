/**
 * Coding schedules — firing one schedule's target (fireScheduleTarget) with the busy-steer rules, the all-complete
 * board marker and the delta-material outcome read. Split out of schedule.service.ts (SEC-10, 2026-11-20; a pure
 * move); schedule.service.ts re-exports the public ones.
 */

import { storedModeToPreset } from '../types';
import prisma from '../../../config/database';
import redisClient from '../../../config/redis';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { type DecisionStash } from '../platform/decision-gate';
import { classifySweepPrompt, rebuildSweepPromptDoctrine } from '../platform/sweep-doctrine-rebuild';
import { formatDeltaLastRunOutcome } from './delta-last-run-outcome';
// wake-cadence (2026-09-27 tt-rd audit): steer dedupe + delta header, adaptive
// cadence stretch, stock-sweep floor + backoff, [SCHEDULE STATE] renewal
// clause, prompt lint, busy re-arm backoff — pure leaf, every piece kill-switched.
import {
  busySteerDeltaBody, cadenceStretchStateLine, scheduleStateRenewClause, isFleetManagedCadence,
  type CadenceStretch,
} from './schedule-cadence';
// Open-ended block escalation (todo 27c215d6): a lane monitor whose firings
// keep reporting the SAME no-end-date blocker backs off instead of re-reporting.
import { blockStreakStateLine, type BlockStreakBackoff } from './block-escalation';
import { appendInfraBlockerNotice } from './infra-blockers.service';
import { appendBatchTrainNotice } from './batch-train.service';
import { defaultScheduleNotepad, frameDeltaDiffForPrompt } from './schedule-resilience';
// Supervisor OFF switch (owner 2026-09-26): a firing on a switched-off
// supervisor chat is skipped at the sweeper (before triage / caps) and
// refused by fireScheduleTarget as the backstop for every other caller.
import { supervisorWakeSkip, SUPERVISOR_SWITCH_SKIP_REASON } from '../platform/supervisor-switch';
import { archivedTargetRetireDisabled } from '../platform/archived-target-retire';
import { namedAgentScheduleHold, NAMED_AGENT_PAUSED_SKIP_REASON } from './schedule-core';
import { capStateForSession } from './schedule-caps';
import {
  consumeProbeNotice, requiredProbesPauseEnabled, REQUIRED_PROBE_PAUSE_THRESHOLD, restoreProbeNotice,
  consumeCapSkipNotice, restoreCapSkipNotice,
} from './schedule-alarms';
import { appendTerminalStopNotice } from './schedule-continuation';

/**
 * Fire ONE claimed schedule row against its target chat (P1 generalization —
 * schedules now target ANY chat, not just coding sessions):
 *   - a chat WITH a workspace satellite → the existing coding run path
 *     (startScheduledRun). P5-B: the satellite is the marker (mode='code' is
 *     gone); legacy coding chats all carry one, so behavior is preserved.
 *   - any other chat  → a DETACHED chat-agent turn (startDetachedChatRun) for
 *     the queued prompt, no SSE client attached; the answer persists in the chat.
 * The run executes as the CHAT OWNER (resolved from the chat row) — the same
 * identity resolution startScheduledRun uses for coding runs.
 * Returns { started, queued? } or { started: false, reason } ('busy' | 'not_found' | ...).
 * queued:true = the firing did not start inline but is DURABLY queued behind the
 * busy lane (3405e332, kind:'once' only) — the sweeper consumes the row exactly
 * like a started firing.
 *
 * s.origin: fleet origin stamp for the wake. Defaults to 'schedule' (the
 * sweeper's own firings); hooks.service passes 'hook' for event-hook wake
 * deliveries — audit p10: hook wakes used to be mis-stamped 'schedule',
 * pointing overnight-run investigations at a subsystem that never fired.
 */
/*
 * Busy-session firing STEER (owner 2026-09-24: "it makes no sense how … it
 * takes too long waiting … why can't more sessions be launched in parallel"):
 * 462 schedule firings and 40 hook wakes in 48 h queued BEHIND the same
 * session's own running run (53 waited > 10 min, worst 307 min) while agent
 * messages — delivered as steers — never waited. A firing/wake that lands on a
 * coding session with an active (running or queued) run is now delivered INTO
 * that run as a steer, exactly like send_chat_message does: the run sees it at
 * its next step boundary and acts on it, no follow-up run is queued, and the
 * schedule/hook accounting treats it as a real firing.
 * EXCEPTIONS (both deterministic, both 2026-10-09):
 *   - audit 2026-10-06 T4-7: a ONE-SHOT armed while the run was already active
 *     is that run's own follow-up → queued behind it, never steered.
 *   - ticket 2c7cee17: a kind-'once' firing whose stored prompt is a ZERO-TOOL
 *     DELIVERY body (no-tools directive + verbatim/fence marker —
 *     isZeroToolDeliveryPrompt) exists to post ONE standalone transcript row;
 *     a steer is structurally incompatible with that purpose → queued behind
 *     the busy run, never steered.
 */

/** audit 2026-10-06 T4-7: BUSY_STEER_OWN_ONESHOT_QUEUE_DISABLED=1 steers a run's own follow-up one-shot into it again. Read per call. */
export function busySteerOwnOneShotQueueDisabled(): boolean { return process.env.BUSY_STEER_OWN_ONESHOT_QUEUE_DISABLED === '1'; }

/**
 * audit 2026-10-06 T4-7 (others.md F14): TRUE when this one-shot was armed
 * after the session's ACTIVE (running|queued) run started — i.e. it is that
 * run's own follow-up, so a busy-steer would fold it into the very run it is
 * meant to follow. Records ONE loop_metrics row when it decides to queue.
 * Never throws; any lookup error (or a missing createdAt) ⇒ false (steer as before).
 */
export async function oneShotArmedDuringActiveRun(sessionId: string, scheduleId: string, createdAt: Date | null): Promise<boolean> {
  try {
    if (busySteerOwnOneShotQueueDisabled() || !createdAt) return false;
    const armedMs = new Date(createdAt).getTime();
    if (!Number.isFinite(armedMs)) return false;
    const active = await prisma.agentRun.findFirst({
      where: { sessionId, status: { in: ['running', 'queued'] } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, createdAt: true, startedAt: true },
    });
    if (!active) return false;
    const runStart = (active as any).startedAt ?? (active as any).createdAt;
    const runStartMs = runStart ? new Date(runStart).getTime() : NaN;
    if (!Number.isFinite(runStartMs) || armedMs < runStartMs) return false;
    recordLoopMetric({ kind: 'busy_steer_own_oneshot_queued', sessionId, meta: { scheduleId, runId: (active as any).id, armedAfterRunStartMin: Math.round((armedMs - runStartMs) / 60_000) } });
    logger.info(`coding schedule: one-shot ${scheduleId} was armed during the active run ${String((active as any).id).slice(0, 8)} of ${sessionId.slice(0, 8)} — queued behind it, not steered into it (audit 2026-10-06 T4-7)`);
    return true;
  } catch {
    return false;
  }
}
/** ticket 2c7cee17: BUSY_STEER_DELIVERY_RUNG_QUEUE_DISABLED=1 steers a zero-tool
 *  delivery rung into the active run again (reverts this fix). Read per call. */
export function busySteerDeliveryRungQueueDisabled(): boolean { return process.env.BUSY_STEER_DELIVERY_RUNG_QUEUE_DISABLED === '1'; }

// ticket 2c7cee17 — the TWO halves a zero-tool delivery firing must carry to
// skip the busy-steer. Grounded in the incident's stored prompt (msg 701b5fd6,
// schedule 23323ecd): the body opened "ONE-SHOT CLEAN RE-DELIVERY — reply with
// the digest text below VERBATIM as your final answer … Do NOT call any
// tools" and fenced the payload "=== BEGIN DIGEST === … === END DIGEST ===".
// The halves are (1) a no-tools directive AND (2) an EXPLICIT-delivery marker:
// the literal word "verbatim" OR a delimited BEGIN…END fence pair (either
// suffices — review 2c7cee17 F1: requiring BOTH markers made the fence dead
// code and left a fenced body without the word "verbatim" steered, the bug
// persisting for that shape). A no-tools directive ALONE stays a non-match: it
// appears in ordinary short-task prompts ("do not call any tools, answer from
// memory"), and those must keep the busy-steer. Case-insensitive throughout
// ("Do not call ANY tools", "--- begin digest ---" still match); the fence
// needs BOTH a BEGIN and an END marker so a working prompt that merely quotes
// a lone "=== BEGIN DIGEST ===" does not match.
const NO_TOOLS_DIRECTIVE_RE = /\bdo\s+not\s+call\s+any\s+tools\b/i;
const VERBATIM_DIRECTIVE_RE = /\bverbatim\b/i;
const DELIVERY_FENCE_RE = /(?:===|---|```+)\s*begin\b[\s\S]*?(?:===|---|```+)\s*end\b/i;

/**
 * ticket 2c7cee17: TRUE when a firing's prompt is a ZERO-TOOL VERBATIM
 * DELIVERY body — "reply with the text below VERBATIM, Do NOT call any
 * tools, BEGIN/END fenced payload". Such a firing exists to post ONE clean
 * standalone transcript row (the 4565991a digest re-delivery mitigation):
 * absorbing it as a busy-steer into an active run is structurally
 * incompatible with its purpose — all assistant turns of one run accumulate
 * into ONE final row, so the steered run's row is its own report, never the
 * delivered digest. Pure + total: never throws, never reads the DB, and a
 * non-matching prompt returns false (the busy-steer keeps its 2026-09-24
 * semantics for everything else).
 */
export function isZeroToolDeliveryPrompt(prompt: string | null | undefined): boolean {
  try {
    if (busySteerDeliveryRungQueueDisabled() || !prompt) return false;
    const text = String(prompt);
    if (text.length > 200_000) return false; // a delivery body is a bounded artifact, never a mega-prompt
    return NO_TOOLS_DIRECTIVE_RE.test(text) && (VERBATIM_DIRECTIVE_RE.test(text) || DELIVERY_FENCE_RE.test(text));
  } catch {
    return false;
  }
}

export function busyFiringSteerHeader(origin: 'schedule' | 'hook', id: string): string {
  const what = origin === 'hook' ? 'FLEET EVENT WAKE' : 'SCHEDULED FIRING';
  return `[MACHINE-TRIGGERED ${what} (${id.slice(0, 13)}) — NOT typed by the user — arrived WHILE this run was active and was delivered INTO the run as a steer instead of a queued follow-up run (busy-session steer, 2026-09-24). Treat what follows as new input for THIS run: fold it into your current work at the next natural point, do not start over, and do not wait for a separate run.]`;
}

// ── delta_material state: last-run outcome field (E5, 2026-09-25) ────────────
// The eval doc prescribed a "last run one-line outcome" in the delta_material
// state; the 2026-09-24 site passed only {schedule_prompt, watched_change}. The
// line is HARNESS-derived from the previous delta-gated firing's labelled
// outcome row (decision-outcome-labels.ts: note class + mutating / evidence
// tool counts) — never lane prose — plus the schedule row's own last status.

// ── zero-unfinished continuation skip (agent-decisions prerequisite 5): the
//    fire-time re-read guards EVERY origin. RSW-1 cl30 (2026-11-02): the
//    schedule-only release switch expired 2026-11-12 and was deleted.

// ── ALL-COMPLETE BOARD firings (tt-rd audit 2026-09-27, finding self-audit-
// churn-5): the zero-unfinished skip above guards ONLY prompts that start with
// '[HARNESS CONTINUATION'; a RECURRING schedule firing whose plan board is
// already 100 % complete got the full loop, and lane-authored prompts
// ("EVERY firing ships ≥1 countable delta", "Derive ALL state fresh each
// firing" — 218a2e7f) turned that firing into an audit pass (ddd26be0: three
// consecutive 30-min "self-audit the prior run's claims" ticks while the box
// was dark; ≈ 9 audit-only firings / day × ≈ $2). The firing now carries an
// ADVISORY notice (never a skip) and writes ONE loop_metrics row
// (schedule_allcomplete_firing) so the residual is measurable.
// Fixer 2026-09-27 (finding 2): a board with ANY blocked step is NOT
// all-complete — it is a WAIT lane (the PR-review / bounty-poll shape) whose
// firing is governed by VERDICT_WAIT_POSTURE ("ONE fresh read for the
// signal") and by the harness blocked-board audit ("re-confirm each BLOCKED
// step's blocker … one cheap check"). The first cut counted blocked steps as
// complete, so a wait lane got "do not re-probe" from this notice and
// "probe the external condition" from the audit in the same firing. The
// notice never applies to a blocked board now.

/** Pure: a non-empty plan whose EVERY step is completed. A board with any
 *  blocked step is a wait lane, never all-complete (fixer 2026-09-27, finding 2). */
export function planBoardAllComplete(plan: { steps?: Array<{ status?: string }> } | null | undefined): boolean {
  const steps = plan?.steps ?? [];
  return steps.length > 0 && steps.every((st) => st?.status === 'completed');
}

export const ALL_COMPLETE_BOARD_MARKER = '[ALL-COMPLETE BOARD';

/** The advisory appended to a recurring firing on an all-complete board. Pure. */
export function allCompleteBoardNotice(opts: { at: Date; unchanged: boolean; steps: number }): string {
  return `${ALL_COMPLETE_BOARD_MARKER} — harness-verified at fire time ${opts.at.toISOString()}] Your plan board (${opts.steps} step(s)) is 100% complete (no blocked step)${opts.unchanged ? ' and nothing on it changed since the last firing' : ''}. Either (a) pull the NEXT queued item (todo_list) and write a NEW plan for it, or (b) answer in ONE line and stop. Do not re-audit, re-probe or re-fold the completed board — the harness ran its one audit when the board was finished.`;
}

/** The previous delta-gated firing's labelled outcome for this lane (formatDeltaLastRunOutcome — pure leaf
 *  `delta-last-run-outcome.ts`); null on any failure. Never throws. */
export async function deltaMaterialLastRunOutcome(
  s: { sessionId: string; lastStatus?: string | null; lastFiredAt?: Date | null },
  now: Date,
): Promise<string | null> {
  try {
    const prev = await prisma.loopMetric.findFirst({
      where: {
        sessionId: s.sessionId,
        kind: LOOP_METRIC_KINDS.DECISION_GATE,
        AND: [
          { meta: { path: ['purpose'], equals: 'delta_material' } },
          { meta: { path: ['phase'], equals: 'outcome' } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, meta: true },
    });
    return formatDeltaLastRunOutcome(prev ?? null, s, now);
  } catch (err: any) {
    logger.debug(`coding schedule: last-run outcome lookup failed for ${s.sessionId} (field omitted): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * s.decision (WI-C, 2026-09-25): a shadow decision-gate stash (wake_triage from
 * hooks.service, delta_material from fireDue) that rides the STARTED run —
 * RunInput.decision on the coding path, ChatAgentRunArgs.decision on the plain
 * path — so the finalize can label its outcome. `decisionDeferred: true` in the
 * result means a run now carries it; every other result (busy, steer into an
 * active run, plain-chat queue-behind-busy) leaves it with the caller, who
 * closes the decision row unlabelled. Never changes what fires.
 *
 * s.childResult (ticket 56d6b204): set ONLY by hooks.service when the wake is
 * a child→parent RESULT hook delivery (isChildResultTemplate — the auto-wired
 * sub-session verdict path). Threads into BOTH delivery branches so the
 * persisted wake user row carries metadata.childResult:true, which the
 * frontend machine-turn grouping reads off the group's ANCHOR row to render
 * the whole machine turn EXPANDED — the owner's 2026-09-25 report (chat
 * 6e36c834): the sub-session's completed DB-audit work was folded behind a
 * collapsed machine accordion and never read. Guarded at the persist seam on
 * origin 'hook' (a stray flag on any other origin must never stamp), exactly
 * like the scheduleOwnerArmed guard.
 *
 * s.ownerAskMessageIds (fixer 2026-09-27, finding upward-chatter-1): set ONLY
 * by hooks.service when the delivered rows carry payload.kind
 * 'owner_ask_unanswered' (the [OWNER ASK UNANSWERED] re-wake / the
 * [FOLLOW-THROUGH] nudge). Threads into the PLAIN-chat branch only —
 * supervisor chats are plain chats — so the chat-agent finalize can close the
 * ask on the wake's real reply and stamp the reply row metadata.ownerAskReply.
 */
export async function fireScheduleTarget(s: {
  id: string; sessionId: string; prompt: string; origin?: 'schedule' | 'hook'; decision?: DecisionStash | null; childResult?: boolean;
  /** wake-cadence-2: the stretch this firing's claim just wrote (rendered on [SCHEDULE STATE]). */
  cadenceStretch?: CadenceStretch | null;
  /** todo 27c215d6: the block-streak backoff this firing's claim just wrote (rendered on [SCHEDULE STATE]). */
  blockStreakBackoff?: BlockStreakBackoff | null;
  /** One-shot chain link ≥3 in 24h (finding B1): governed as recurring — no queue-behind-busy, the busy re-arm + busySkips accounting applies. */
  onceChainRecurringLike?: boolean;
  ownerAskMessageIds?: string[];
  /**
   * ARCHIVED-TARGET-RETIRE (f, 2026-10-20): the dispatch surface the archived
   * refusal row names when it is not the origin itself — the owner-inbox
   * answer wake rides origin 'hook' but is its own surface ('owner_answer').
   */
  /** Optional unified-diff snippet produced when a deltaGate probe changed. */
  deltaDiffSnippet?: string;
  dispatchSurface?: 'owner_answer';
}): Promise<{
  started: boolean; reason?: string; queued?: boolean; steered?: boolean; decisionDeferred?: boolean;
  /** ALLCOMPLETE-CHARTER-TERMINATION: an idle skip's stretched next firing (the sweep writes it). */
  nextRunAt?: Date;
  /** ALLCOMPLETE-CHARTER-TERMINATION: why a 'charter_done' pause applies (the charter verdict). */
  detail?: string;
}> {
  const origin = s.origin ?? 'schedule';
  const chat = await prisma.crossModelChat.findUnique({
    where: { id: s.sessionId },
    select: { userId: true, mode: true, archivedAt: true, isSupervisor: true, isProjectSupervisor: true, namedAgentId: true, codingState: { select: { id: true } } },
  });
  if (!chat) {
    if (origin === 'schedule') {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SCHEDULE_DELIVERY_OUTCOME,
        sessionId: s.sessionId,
        meta: { scheduleId: s.id, outcome: 'target_missing', reason: 'not_found' },
      });
    }
    return { started: false, reason: 'not_found' };
  }
  // SUPERVISOR OFF SWITCH backstop (owner 2026-09-26): every machine wake —
  // the sweeper (already gated upstream), hook deliveries, todo wakes, the
  // owner-inbox answer wake — funnels through here; a switched-off supervisor
  // chat starts no run. Distinct reason: hooks terminal-mark the rows, the
  // sweeper stamps skipped:supervisor_off with no busy re-arm. A user turn
  // never comes through this path, so it is never refused. Fail-open.
  const supervisorOff = await supervisorWakeSkip(chat as any, `dispatch:${origin}`, s.sessionId);
  if (supervisorOff) {
    logger.info(`coding schedule: ${s.id} targets ${supervisorOff} supervisor chat ${s.sessionId.slice(0, 8)} while its switch is OFF — ${origin} wake skipped`);
    if (origin === 'schedule') {
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.SCHEDULE_DELIVERY_OUTCOME,
        sessionId: s.sessionId,
        meta: { scheduleId: s.id, outcome: 'skipped_policy', reason: SUPERVISOR_SWITCH_SKIP_REASON },
      });
    }
    return { started: false, reason: SUPERVISOR_SWITCH_SKIP_REASON };
  }
  // SUP-2 (named agents) backstop: a firing or hook wake on a PAUSED / STOPPED
  // agent's chat starts no run (the sweeper already skipped its own rows
  // upstream; this covers hook deliveries and every other dispatch). Distinct
  // reason, no busy re-arm: the sweeper stamps skipped:agent_paused and the
  // cadence slides. Costs a read only for a chat that belongs to an agent.
  if ((chat as any).namedAgentId) {
    const agentHold = await namedAgentScheduleHold(s.sessionId);
    if (agentHold) {
      logger.info(`coding schedule: ${s.id} targets a ${agentHold} named agent's chat ${s.sessionId.slice(0, 8)} — ${origin} wake skipped`);
      if (origin === 'schedule') {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_DELIVERY_OUTCOME,
          sessionId: s.sessionId,
          meta: { scheduleId: s.id, outcome: 'skipped_policy', reason: NAMED_AGENT_PAUSED_SKIP_REASON },
        });
      }
      return { started: false, reason: NAMED_AGENT_PAUSED_SKIP_REASON };
    }
  }
  // ARCHIVED target (autonomy loop #13, 2026-09-20): an archive is a stop —
  // the owner's stand-down or the lane-scoped ending — so a schedule firing
  // or hook wake never revives it (lane b95e9df6, archived under the owner's
  // 09-17 order, was woken by a leftover peer hook and silently un-archived).
  // Distinct reason (not 'busy'): the sweep stamps skipped:archived with no
  // 3-min re-arm and no busy-skip; hooks retire the rows. Both surfaces
  // (plain + coding) funnel through here. A user turn restores, never this.
  if ((chat as any).archivedAt) {
    logger.info(`coding schedule: ${s.id} targets ARCHIVED chat ${s.sessionId.slice(0, 8)} — ${origin} wake refused (the archive is a stop; a user turn restores it)`);
    // ARCHIVED-TARGET-RETIRE (f, 2026-10-20): meta.surface names WHAT aimed at
    // the archived chat — schedule | hook | owner_answer — so the residual can
    // be attributed to its source (the sweeper retires schedule rows, the
    // owner inbox re-routes, hooks retire at delivery); the chat kind moves to
    // chatSurface. Kill switch ARCHIVED_TARGET_RETIRE_DISABLED=1 restores the
    // pre-fix {origin, surface: coding|plain} row.
    const chatSurface = chat.codingState ? 'coding' : 'plain';
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.MACHINE_DISPATCH_ARCHIVED_REFUSED, sessionId: s.sessionId,
      meta: archivedTargetRetireDisabled()
        ? { origin, surface: chatSurface }
        : { origin, surface: s.dispatchSurface ?? origin, chatSurface, ...(origin === 'schedule' ? { scheduleId: s.id } : {}) },
    });
    return { started: false, reason: 'archived' };
  }

  // Stale-firing guard (fbe65673): the sweeper claims due rows with an atomic
  // conditional update, but a cancel/expire landing BETWEEN that claim and this
  // fire used to queue the run anyway — observed overriding an explicit owner
  // pause 3 min after the schedule was cancelled (2026-08-27). Re-read the row
  // at fire time: gone or disabled → the cancel wins. Hook wakes carry
  // synthetic `hook-*` ids (no schedule row exists) and are scoped out by the
  // origin check. A read ERROR never skips — uncertainty must not drop a real
  // firing (same doctrine as the continuation guard below).
  // promptSetBy (ticket 6ef770a1): the owner-armed signal — 'user' rows were
  // armed by a real owner turn (schedule_message / platform-tools.ts stamps
  // promptSetBy 'user' from ctx.userTurnAt), so their fired content is
  // DELIVERED CONTENT, not internal wake noise. Threading it (below) lets the
  // persisted wake user row carry metadata.scheduleOwnerArmed so the frontend
  // renders the turn EXPANDED. Legacy NULL and machine/system rows are NOT
  // owner-armed — only the explicit 'user' stamp counts.
  // ownerSubscribed (ticket 4565991a): the SUBSCRIPTION signal — orthogonal to
  // promptSetBy because promptSetBy flips to 'machine' on every machine prompt
  // rewrite while the owner's subscription persists. Covers (a) the ONE-SHOT
  // LADDER: dormant-gated chats cannot hold machine recurring rows, so an
  // owner-requested digest re-arms itself daily with promptSetBy 'machine' on
  // every rung — platform-tools stamps the successor ownerSubscribed when the
  // FIRING run was itself owner-subscribed; and (b) the 6ef770a1 latent hole:
  // a machine update_schedule that rewrites an owner-armed row's prompt
  // restamps promptSetBy 'machine', which alone would re-collapse the digest.
  // Either signal renders the firing EXPANDED ("requested" marker).
  let scheduleRow: { enabled: boolean; kind: string; runsCount: number; maxRuns: number | null; expiresAt: Date | null; lastFiredAt: Date | null; promptSetBy: string | null; ownerSubscribed: boolean | null; renewOnExhaustion?: boolean | null; intervalSec?: number | null; createdAt?: Date | null; prompt?: string | null } | null | undefined;
  if (origin === 'schedule') {
    scheduleRow = await prisma.chatSchedule.findUnique({
      where: { id: s.id },
      // renewOnExhaustion + intervalSec (wake-cadence-4 / -1): the [SCHEDULE
      // STATE] renewal clause and the busy-steer delta header read them.
      // createdAt (audit 2026-10-06 T4-7): a one-shot armed DURING the active
      // run is that run's own follow-up and is never steered into it.
      // prompt (ticket 2c7cee17): the STORED body decides whether this one-shot
      // is a zero-tool verbatim delivery rung (never steered into a busy run).
      select: { enabled: true, kind: true, runsCount: true, maxRuns: true, expiresAt: true, lastFiredAt: true, promptSetBy: true, ownerSubscribed: true, renewOnExhaustion: true, intervalSec: true, createdAt: true, prompt: true },
    }).catch(() => undefined);
    if (scheduleRow !== undefined && !scheduleRow?.enabled) {
      logger.info(`coding schedule: ${s.id} cancelled/expired before fire — skipping stale firing`);
      return { started: false, reason: 'cancelled' };
    }
    // SUP-5 (proactive agents): an agent's MANAGED proactive schedule runs the
    // pass pipeline, never a free-form turn (the pause and archived gates above
    // already ran). null = not a proactive firing; anything else is final.
    if ((chat as any).namedAgentId) {
      const { proactiveScheduleDispatch } = await import('../named-agents/proactive/proactive-schedule');
      const proactive = await proactiveScheduleDispatch({ id: s.id, sessionId: s.sessionId, prompt: scheduleRow?.prompt ?? s.prompt });
      if (proactive) return proactive;
    }
  }

  // Continuation staleness guard (feedback fb8b609f): a [HARNESS CONTINUATION]
  // once-schedule bakes the unfinished-step count in at SCHEDULE time, but fires
  // ~15 min later — by which point a follow-up turn has usually finished the
  // work. The stale wake then burns a full run re-auditing a completed board
  // (observed ×3 in one night on session b92ef13f, plus Tenstorrent/Spark lanes)
  // and can trip the evidence guard. Re-read the plan at FIRE time: zero
  // unfinished steps → skip the wake; the sweeper disables the one-shot row on
  // reason 'obsolete'. A plan READ ERROR never skips — uncertainty must not
  // drop a real resumption. A drifted-but-nonzero count rewrites the prompt so
  // the fired run gets truthful context.
  let prompt = s.prompt;
  // agent-decisions prerequisite 5 (2026-09-27): the fire-time re-read used to
  // guard ONLY origin 'schedule' — a hook-origin (or any other) continuation
  // wake on a completed board still ran the full loop to a "Continuation
  // no-op" one-liner (39 machine + 11 hook of the 85 no-op finals / 14 d, $73
  // of $84; design §2.7 step 0). Every origin is guarded now, and each skip
  // writes ONE loop_metrics row (kind schedule_continuation_skip) so the
  // residual can be measured. (RSW-1 cl30, 2026-11-02: the schedule-only
  // release switch expired 2026-11-12 and was deleted — the guard is
  // unconditional on every origin.)
  // The claim-time twin for queued rows lives in run-executor.ts.
  const continuationGuarded = prompt.startsWith('[HARNESS CONTINUATION');
  if (continuationGuarded) {
    const { getPlanStrict, CONTINUATION_COUNT_RE, continuationCountSentence } = await import('./plan.service');
    const plan = await getPlanStrict(s.sessionId).catch(() => undefined);
    if (plan !== undefined) {
      const unfinished = (plan?.steps ?? []).filter((st: any) => st.status === 'pending' || st.status === 'in_progress');
      if (unfinished.length === 0) {
        logger.info(`coding schedule: ${s.id} continuation obsolete (origin ${origin}) — plan board already complete; skipping wake`);
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_CONTINUATION_SKIP, sessionId: s.sessionId,
          meta: { scheduleId: s.id, origin, seam: 'fire', steps: (plan?.steps ?? []).length },
        });
        return { started: false, reason: 'obsolete' };
      }
      prompt = prompt.replace(
        CONTINUATION_COUNT_RE,
        continuationCountSentence(unfinished.length, { verifiedAtFireTime: true }),
      );
    }
  }

  // ── ALL-COMPLETE BOARD (tt-rd audit 2026-09-27 finding 5 — see the helpers
  //    next to planBoardAllComplete): a RECURRING schedule firing on a plan
  //    board that is already 100 % complete (every step completed — a blocked
  //    step makes it a wait lane, which never takes this path) is told so
  //    (advisory, appended) and counted. getPlan (error-swallowing) is
  //    deliberate here: a plan READ ERROR must never add a notice. ──
  //    ALLCOMPLETE-CHARTER-TERMINATION (2026-10-20, ./allcomplete-charter.ts):
  //    an all-complete board UNCHANGED since the last firing reads the lane's
  //    charter — DONE ⇒ would_retire (the opt-in SCHEDULE_CHARTER_TERMINATION_ENFORCE
  //    pauses a machine row: reason 'charter_done'), OPEN ⇒ the advisory becomes
  //    [RE-PLAN FROM CHARTER] with the open todos, NO charter + an empty lane
  //    ledger ⇒ skipped 'all_complete_idle' with a stretched next firing (1 in 10
  //    fires as a control). Any read error fires with today's advisory. Kill
  //    switch SCHEDULE_ALLCOMPLETE_IDLE_SKIP_DISABLED=1 (advisory only). ──
  if (origin === 'schedule' && scheduleRow?.kind === 'recurring' && !continuationGuarded) {
    try {
      const { getPlan } = await import('./plan.service');
      const plan = await getPlan(s.sessionId);
      if (plan && planBoardAllComplete(plan)) {
        const now = new Date();
        const lastFired = scheduleRow.lastFiredAt ? new Date(scheduleRow.lastFiredAt) : null;
        const planAt = plan.updatedAt ? new Date(plan.updatedAt) : null;
        const unchanged = !!(lastFired && planAt && !Number.isNaN(planAt.getTime()) && planAt.getTime() <= lastFired.getTime());
        const decision = unchanged
          ? await import('./allcomplete-charter')
            .then((m) => m.decideAllCompleteFiring({
              scheduleId: s.id, sessionId: s.sessionId, promptSetBy: scheduleRow?.promptSetBy ?? null, ownerSubscribed: scheduleRow?.ownerSubscribed ?? null,
              lastFiredAt: lastFired, intervalSec: scheduleRow?.intervalSec ?? null, steps: plan.steps.length, now,
            }))
            .catch(() => null)
          : null;
        // 'retire_requested': the sweep's guarded pause records the follow-up 'retired' / 'retire_lost' row.
        const action = !decision || decision.action === 'notice' ? 'notice' : decision.action === 'retire' ? 'retire_requested' : decision.action;
        const decisionMeta = decision && !(decision.action === 'notice' && decision.why === 'disabled')
          ? {
            why: decision.why,
            ...(decision.action === 'would_retire' ? { ownerRow: decision.ownerRow } : {}),
            ...(decision.action === 'replan' ? { openTodos: decision.openTodos } : {}),
            ...(decision.action === 'idle_skip' ? { nextRunAt: decision.nextRunAt.toISOString(), delayMin: Math.round(decision.delayMs / 60_000) } : {}),
            ...(decision.action === 'idle_control' ? { control: true } : {}),
          }
          : {};
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_ALLCOMPLETE_FIRING, sessionId: s.sessionId,
          meta: { scheduleId: s.id, steps: plan.steps.length, planUnchangedSinceLastFire: unchanged, action, ...decisionMeta },
        });
        if (decision?.action === 'retire') {
          logger.info(`coding schedule: ${s.id} charter done on an unchanged all-complete board (${decision.why}) — pausing the row (SCHEDULE_CHARTER_TERMINATION_ENFORCE)`);
          return { started: false, reason: 'charter_done', detail: decision.why };
        }
        if (decision?.action === 'idle_skip') {
          logger.info(`coding schedule: ${s.id} idle-skipped — all-complete board, no charter, empty lane ledger since ${lastFired?.toISOString()}; next firing ${decision.nextRunAt.toISOString()}`);
          await import('./allcomplete-charter').then((m) => m.noticeAllCompleteIdleSkipOnce({ id: s.id, sessionId: s.sessionId }, decision.nextRunAt)).catch(() => false);
          return { started: false, reason: 'all_complete_idle', nextRunAt: decision.nextRunAt };
        }
        prompt = decision?.action === 'replan'
          ? `${prompt}\n\n${decision.notice}`
          : `${prompt}\n\n${allCompleteBoardNotice({ at: now, unchanged, steps: plan.steps.length })}`;
      }
    } catch (err: any) {
      logger.warn(`coding schedule: all-complete board check failed for ${s.id} (firing proceeds without it): ${err?.message ?? err}`);
    }
  }

  // [SCHEDULE STATE] injection (v1#14 / spark G1 / CanLaw L1): every schedule
  // firing's wake context carries the row's OWN exhaustion state — before
  // this, a lane could not know it was on its final firing (or one skip from
  // its daily cap) and lanes died mid-plan with no warning in-context.
  // Appended (never prepended — title seeds and the [HARNESS CONTINUATION
  // startsWith contract read the head). Best-effort: a state-build hiccup
  // must never skip a real firing.
  // wake-cadence-1: the built block is kept aside — a busy-steer delta header
  // carries it (short) instead of the whole prompt.
  let scheduleStateBlock: string | null = null;
  if (origin === 'schedule' && scheduleRow && typeof scheduleRow.runsCount === 'number') {
    try {
      const capState = await capStateForSession(s.sessionId);
      const firingNo = scheduleRow.runsCount + 1;
      const maxLabel = scheduleRow.maxRuns != null ? String(scheduleRow.maxRuns) : '∞';
      const expLabel = scheduleRow.expiresAt ? new Date(scheduleRow.expiresAt).toISOString().slice(0, 10) : 'never';
      const dailyLabel = `${capState.dailyFiresUsed ?? '?'}/${capState.dailyCapLimit}`;
      // wake-cadence-4 (2026-09-27 tt-rd audit): the block used to read like a
      // death clock ("firing 332 of 500") — a lane-authored "SUCCESSOR at
      // 480/500" clause then spawned a new chat + owner card + lost context at
      // 480 while the harness would have armed a same-cadence successor
      // anyway. The clause is computed with the SAME derivation
      // maybeRenewOnExhaustion uses.
      const renewClause = scheduleStateRenewClause({ kind: scheduleRow.kind, maxRuns: scheduleRow.maxRuns, promptSetBy: scheduleRow.promptSetBy, renewOnExhaustion: scheduleRow.renewOnExhaustion ?? null, fleetManaged: isFleetManagedCadence(s.id) });
      // wake-cadence-2: the claim that fired this row just stretched its cadence — say so in-context.
      const stretchLine = s.cadenceStretch ? cadenceStretchStateLine(s.cadenceStretch) : null;
      // todo 27c215d6: same visibility for the block-streak backoff.
      const blockStreakLine = s.blockStreakBackoff ? blockStreakStateLine(s.blockStreakBackoff) : null;
      // Docs-only PR churn (tt-rd audit 2026-09-27, finding docs-churn-log-1):
      // the lane sees how many of ITS OWN PRs in the last 24 h were docs-only
      // (every changed file markdown — the open_pull_request receipt flag) so
      // "a PR per firing" is visible to the lane that does it. Best-effort.
      let docsOnlyLabel = '';
      try {
        const pds = await import('./pr-diff-shape');
        {
          const { getRecentChatReceipts } = await import('./run-receipts.service');
          // Tool-filtered at the DB (fixer 2026-09-27): the unfiltered 500-row
          // cap reached back < 24 h on a busy lane, truncating this count.
          const n = pds.docsOnlyPrCount(await getRecentChatReceipts(s.sessionId, pds.docsOnlyPrBatchMs(), { tools: ['open_pull_request'] }), new Date(), pds.docsOnlyPrBatchMs());
          if (n > 0) docsOnlyLabel = ` · docs-only PRs opened by this lane in the last ${Math.round(pds.docsOnlyPrBatchMs() / 3_600_000)}h: ${n} (a results/tracker append is a record, not a change — batch appends, one PR per day)`;
        }
      } catch { /* the churn line is best-effort */ }
      // Adoption ladder (tt-rd audit 2026-09-27, finding 3): the lane sees its
      // own experiments-since-last-KPI-move so it can self-close a ladder.
      // Best-effort; '' on any read miss (ADOPTION_LADDER_DISABLED=1 too).
      let ladderClause = '';
      try {
        const { ladderForLane, renderLaneLadderClause } = await import('../platform/adoption-ladder');
        const ladder = await ladderForLane(s.sessionId);
        if (ladder && ladder.experiments > 0) ladderClause = ` · ${renderLaneLadderClause(ladder)}`;
      } catch { /* the firing never waits on the ladder */ }
      scheduleStateBlock = `[SCHEDULE STATE] firing ${firingNo} of ${maxLabel} · expires ${expLabel} · daily ${dailyLabel}${renewClause ? ` · ${renewClause}` : ''}${ladderClause}${docsOnlyLabel}${stretchLine ? `\n[SCHEDULE STATE] ${stretchLine}` : ''}${blockStreakLine ? `\n[SCHEDULE STATE] ${blockStreakLine}` : ''}`;
      prompt = `${prompt}\n\n${scheduleStateBlock}`;
      // ── Terminal-step checklist (ticket 0973bdd7, 2026-11-01) ────────────
      // A digest prompt that ends "…THEN call notify_user with a 1-3 line
      // summary" states a REQUIRED terminal side-effect, but as prose at the
      // end of a 1,600-char instruction it reads as an afterthought — and a
      // run that spends all 8 chatProfile('thinking') rounds on the data pull
      // reaches the tools-off final turn without ever making the call. This
      // block promotes the mandate to a checklist item WITH a budget rule,
      // so the obligation is weighed BEFORE the pull instead of discovered at
      // the wall. Appended like every other [SCHEDULE STATE]-family block
      // (never prepended — the prompt HEAD is read by title seeds and the
      // [HARNESS CONTINUATION] startsWith contract). Emitted ONLY when the
      // schedule's OWN stored prompt declares the step, so schedules that ask
      // for no ping pay no prompt cost. Best-effort: a detector hiccup must
      // never skip a real firing.
      try {
        const { declareTerminalStep, renderTerminalStepBrief } = await import('../chat-agent/terminal-step-brief');
        const terminalBlock = renderTerminalStepBrief(declareTerminalStep(String(scheduleRow.prompt ?? '')));
        if (terminalBlock) prompt = `${prompt}\n\n${terminalBlock}`;
      } catch { /* the brief block is best-effort — the firing itself must never be blocked */ }
    } catch (err: any) {
      logger.warn(`coding schedule: [SCHEDULE STATE] block build failed for ${s.id} (firing proceeds without it): ${err?.message ?? err}`);
    }
  }

  // ── P6 (N4): prompt-change wake notice. When the schedule's prompt was
  // rewritten since its LAST firing (ledger row newer than lastFiredAt), the
  // fired run is told — a lane whose brief silently changed under it must know
  // it is running the CURRENT version, not the one it remembers. Best-effort;
  // only when the stale-guard read above succeeded (scheduleRow known).
  // APPENDED after the exhaustion block (never prepended — title seeds and the
  // [HARNESS CONTINUATION startsWith contract read the head of the prompt). ──
  // wake-cadence-1: the busy-steer delta header reuses this verdict — a prompt
  // that changed since the last firing is delivered in full, and (fixer
  // 2026-09-27) it also bypasses the once-per-run steer dedupe, so a rewrite
  // reaches a run that already holds a steer instead of waiting for the next
  // fresh start (the supervisor doctrine steers clauses OUT of a lane's prompt
  // with update_schedule — that rewrite must land in the running run).
  let promptChangedSinceLastFiring = false;
  if (origin === 'schedule' && scheduleRow) {
    try {
      const latest = await prisma.schedulePromptHistory.findFirst({
        where: { scheduleId: s.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, author: true },
      });
      if (latest && (!scheduleRow.lastFiredAt || latest.createdAt > scheduleRow.lastFiredAt)) {
        promptChangedSinceLastFiring = true;
        const versions = await prisma.schedulePromptHistory.count({ where: { scheduleId: s.id } });
        prompt = `${prompt}\n\n[SCHEDULE STATE: this schedule's prompt CHANGED since its last firing (now v${versions + 1}, last rewritten by ${latest.author || 'unknown'}). The message above is the CURRENT prompt — do not act on remembered older versions of it.]`;
      }
    } catch { /* notice is best-effort — the firing itself must never be blocked */ }
  }

  // ── P7 (G13): required-probe notice. When the schedule's PREVIOUS machine
  // firing finished without its required probe receipts, this firing is told —
  // appended like the other [SCHEDULE STATE] blocks (never prepended). Consumed
  // atomically here; restored below when the firing does not start, so a
  // busy-skip never eats the notice.
  let probeNotice: string | null = null;
  // wake-cadence-1: kept aside so a busy-steer delta header can carry it.
  let probeNoticeBlock: string | null = null;
  if (origin === 'schedule') {
    probeNotice = await consumeProbeNotice(s.id);
    if (probeNotice) {
      probeNoticeBlock = `[SCHEDULER NOTICE] Your previous firing finished WITHOUT the receipts this schedule REQUIRES (${probeNotice}). Run those probes THIS firing and let their tool receipts land${requiredProbesPauseEnabled() ? ` — after ${REQUIRED_PROBE_PAUSE_THRESHOLD} consecutive probe-less firings this schedule is paused` : ' — consecutive probe-less firings are counted and journaled'}.`;
      prompt = `${prompt}\n\n${probeNoticeBlock}`;
    }
  }

  // ── Terminal-stop contract (feedback 065caccb) — see appendTerminalStopNotice. ──
  prompt = await appendTerminalStopNotice(prompt, s.id);
  // ── Infra-blocker advisory (feedback 2b45941b): a deploy-runbook firing rides
  //    the fleet-wide blocker registry — see appendInfraBlockerNotice. ──
  prompt = await appendInfraBlockerNotice(prompt, s.id);
  // ── Batch-train advisory (T2c, todo 9c89ab21): while a train is boarding,
  //    a deploy-runbook firing learns it BEFORE it merges a code PR into
  //    main — the merge gate refuses it, but the notice is the cheaper
  //    teacher. Same advisory/fail-open doctrine as the blocker notice. ──
  prompt = await appendBatchTrainNotice(prompt, s.id);

  // ── Delta-gate unified diff snippet (when present) & per-schedule KV notepad ──
  // renderNotepadSection returns "" when empty → zero prompt-cache drift.
  // The snippet is derived from an untrusted remote https body: scan it before
  // embedding, frame a clean one as untrusted data, and omit a blocked one for
  // a short safe notice (the firing proceeds).
  if (s.deltaDiffSnippet) {
    const framedDelta = frameDeltaDiffForPrompt(s.deltaDiffSnippet);
    if (framedDelta.text) prompt = `${prompt}\n\n${framedDelta.text}`;
    if (framedDelta.omitted) {
      logger.warn(`coding schedule: ${s.id} delta-gate snippet omitted from firing prompt — matched threat rule '${framedDelta.threatId ?? 'threat'}'`);
    }
  }
  if (origin === 'schedule') {
    const notepadSection = await defaultScheduleNotepad.renderNotepadSection(s.id);
    if (notepadSection) {
      prompt = `${prompt}\n\n${notepadSection}`;
    }
  }

  // ── Trigger-keyed sweep-doctrine rebuild (R&D stream 3 experiment #2,
  //    2026-09-18; placement fixed experiment #3 review finding C6): stock
  //    sweep bodies no longer inline the standing doctrine — it rides the
  //    lane's cached system prompt. Probe THAT lane's system prompt at fire
  //    time: doctrine absent there → rebuild it into the firing message (NO
  //    wake ever runs doctrine-less); a legacy pre-heal stored body (doctrine
  //    still inline) passes through un-doubled. Only sweep firings pay the one
  //    extra systemPrompt select. A read ERROR resolves TOWARD doctrine
  //    (systemPrompt null → inline fallback) — uncertainty must never produce
  //    a doctrine-less wake, and never skip a firing.
  //    C6 PLACEMENT (2026-09-18): applied per branch to the FINAL message —
  //    after the [SCHEDULE STATE]/cap/spend/terminal-stop appends — so the
  //    end-injected doctrine is the composite's absolute suffix and the
  //    user-role clip's retained 7,000c tail keeps the whole block (the
  //    doctrine ≤7k tail budget is pinned in sweep-doctrine-rebuild.test.ts).
  //    Exactly one branch runs per firing, so the probe still fires once. ──
  const applySweepDoctrineRebuild = async (text: string): Promise<string> => {
    if (!classifySweepPrompt(text)) return text;
    let laneSystemPrompt: string | null = null;
    try {
      const lane = await prisma.crossModelChat.findUnique({
        where: { id: s.sessionId },
        select: { systemPrompt: true },
      });
      laneSystemPrompt = lane?.systemPrompt ?? null;
    } catch (err: any) {
      logger.warn(`coding schedule: sweep-doctrine probe failed for ${s.sessionId} (rebuild inlines the doctrine): ${err?.message ?? err}`);
      laneSystemPrompt = null;
    }
    const rebuilt = rebuildSweepPromptDoctrine({
      prompt: text,
      systemPrompt: laneSystemPrompt,
      forceInline: process.env.SWEEP_DOCTRINE_FORCE_INLINE === '1',
    });
    if (rebuilt.mode === 'inlined-fallback') {
      logger.warn(`coding schedule: sweep doctrine REBUILT into firing for ${s.sessionId} — lane system prompt lacks the doctrine marker (the stock-prompt heal should repair this)`);
    }
    return rebuilt.prompt;
  };

  if ((chat as any).codingState) {
    const { startScheduledRun } = await import('./coding-stream.controller');
    // Owner-armed/owner-subscribed firing (tickets 6ef770a1 + 4565991a): the
    // SAME signal the plain-chat branch threads to startDetachedChatRun, now
    // on the CODING path too — promptSetBy 'user' (armed from a real user
    // turn) OR ownerSubscribed (the subscription marker that survives machine
    // prompt rewrites and one-shot ladder re-arms). The executor stamps the
    // wake user row's metadata.scheduleOwnerArmed (frontend mounts the whole
    // machine turn EXPANDED with a "requested" marker) and the final answer
    // row's metadata.kind 'owner_digest' (the digest ANSWER renders as a
    // normal visible bubble), and threads the subscription into the agent
    // loop so the firing's own-chat re-arms keep the mark. The plain-chat
    // branch below computes the SAME expression from the same inputs (its own
    // local const predates this change and is left untouched — the two
    // branches are exclusive, so the values can never diverge).
    // Hook wakes (synthetic hook-* ids, origin 'hook') never arm — origin-gated.
    const scheduleOwnerArmed = origin === 'schedule'
      && (scheduleRow?.promptSetBy === 'user' || scheduleRow?.ownerSubscribed === true);
    // Provider-failure attribution (feedback cff523e7): stamp the REAL schedule
    // row id onto the queued run's input so the executor can count consecutive
    // provider-killed runs per schedule. CRITICAL: hook-wake deliveries reuse
    // this path with a synthetic `hook-${hookId}` id (hooks.service.ts) — never
    // stamp those; a hook wake is not a schedule firing and must not feed the
    // schedule's failure counter.
    prompt = await applySweepDoctrineRebuild(prompt);
    // Busy-session steer (see busyFiringSteerHeader): an active run takes the
    // firing as a steer. steerActiveRun self-gates on an active run row and
    // persists the steer as an origin-stamped user row (transcript honesty);
    // a parked ask_user wait receives it as the answer (message-as-answer).
    // Optional-chained so suites that mock the controller partially keep the
    // pre-change start path byte for byte.
    // audit 2026-10-06 T4-7 (others.md F14): a ONE-SHOT armed WHILE the
    // session's current run was already active is that run's own follow-up
    // (a "clean re-delivery" / "after this finishes" wake) — steering it INTO
    // the run it is meant to follow folded the Workspace AI digest's
    // standalone re-delivery into the still-running digest run (posted 75–100
    // min late, the model armed more one-shots). Such a firing skips the
    // busy-steer and takes the queue-behind-busy path below (it starts right
    // after the active run finishes). Deterministic: schedule.createdAt ≥ the
    // active run's start. Recurring rows, hook wakes and one-shots armed
    // before the run started steer as before. Kill switch
    // BUSY_STEER_OWN_ONESHOT_QUEUE_DISABLED=1. Fail-open (lookup error ⇒ steer).
    // ticket 2c7cee17: a ZERO-TOOL VERBATIM DELIVERY one-shot (the digest
    // "clean re-delivery" rung) must never become a steer — its whole purpose
    // is ONE standalone transcript row, and a steer folds it into the active
    // run's own (accumulated) final row, structurally. The T4-7 arm-time
    // carve-out above only catches rungs armed DURING the active run; the
    // incident's rung was armed BEFORE an unrelated ladder run started
    // (23323ecd armed 14:36Z, run e3d3555f started 14:49Z, rung fired 14:51Z
    // → steered). The prompt-shape predicate is deterministic on content, so
    // it covers BOTH orderings. Same kill switch family: steer semantics for
    // everything else are untouched (recurring rows, hook wakes, ordinary
    // working one-shots keep the 2026-09-24 busy-steer).
    const deliveryRungOneShot = origin === 'schedule' && scheduleRow?.kind === 'once'
      ? isZeroToolDeliveryPrompt(scheduleRow?.prompt ?? null)
      : false;
    if (deliveryRungOneShot) {
      recordLoopMetric({ kind: 'busy_steer_delivery_rung_queued', sessionId: s.sessionId, meta: { scheduleId: s.id } });
      logger.info(`coding schedule: one-shot ${s.id} of ${s.sessionId.slice(0, 8)} is a zero-tool verbatim delivery rung (ticket 2c7cee17) — queued behind the active run, never steered into it`);
    }
    const ownFollowUpOneShot = (origin === 'schedule' && scheduleRow?.kind === 'once')
      && (deliveryRungOneShot || await oneShotArmedDuringActiveRun(s.sessionId, s.id, scheduleRow?.createdAt ?? null));
    if (!ownFollowUpOneShot) {
      try {
        const ctl: any = await import('./coding-stream.controller');
        if (typeof ctl?.steerActiveRun === 'function') {
          // ── wake-cadence-1 (2026-09-27 tt-rd audit): a RECURRING schedule
          //    steers at most ONCE into a given active run, and a steer into
          //    the run this schedule itself started carries a SHORT delta
          //    header instead of the whole stored prompt. Before this, every
          //    30-min firing that landed on the running run was delivered in
          //    full with "fold it into your current work" and consumed a
          //    firing, so the run never reached a natural end (117…257-min
          //    runs with 1…8 steers, ~115k prompt tokens re-sent per turn).
          //    Deterministic (an atomic Redis INCR per schedule×run), cheap,
          //    fail-open: any lookup error keeps the pre-change full steer.
          let steerText = `${busyFiringSteerHeader(origin, s.id)}\n\n${prompt}`;
          let activeRun: { id: string; input: any } | null = null;
          const recurringSchedule = origin === 'schedule' && scheduleRow?.kind === 'recurring';
          if (recurringSchedule) {
            try {
              activeRun = await prisma.agentRun.findFirst({
                where: { sessionId: s.sessionId, status: { in: ['queued', 'running'] } },
                orderBy: { createdAt: 'desc' },
                select: { id: true, input: true },
              });
            } catch (err: any) {
              logger.warn(`coding schedule: active-run lookup for the busy-steer dedupe failed for ${s.id} (full steer, no dedupe): ${err?.message ?? err}`);
              activeRun = null;
            }
          }
          if (activeRun) {
            let steersInRun = 0;
            try {
              const key = `cm:sched:steer:${s.id}:${activeRun.id}`;
              const n = await redisClient.incr(key);
              if (n === 1) await redisClient.expire(key, 24 * 3600).catch(() => {});
              steersInRun = Math.max(0, Number(n) - 1);
            } catch (err: any) {
              logger.warn(`coding schedule: busy-steer dedupe counter failed for ${s.id} (steering as before): ${err?.message ?? err}`);
              steersInRun = 0;
            }
            // fixer 2026-09-27: a prompt REWRITTEN since the last firing bypasses
            // the dedupe ONCE — delivered in full (the delta header is gated on
            // the same verdict below). The steer stamps lastFiredAt, so the next
            // unchanged firing is deduped again; the counter keeps counting.
            if (steersInRun >= 1 && !promptChangedSinceLastFiring) {
              logger.info(`coding schedule: ${s.id} NOT steered again into run ${activeRun.id.slice(0, 8)} of ${s.sessionId.slice(0, 8)} — it already holds ${steersInRun} steer(s) from this schedule (wake-cadence-1 dedupe; firing not consumed, cap token refunded)`);
              recordLoopMetric({ kind: LOOP_METRIC_KINDS.SCHEDULE_STEER_DEDUPED, sessionId: s.sessionId, meta: { scheduleId: s.id, runId: activeRun.id, steersInRun } });
              if (probeNotice) await restoreProbeNotice(s.id, probeNotice).catch(() => {});
              return { started: false, reason: 'steer_duplicate' };
            }
            if (steersInRun >= 1) {
              logger.info(`coding schedule: ${s.id} steered AGAIN into run ${activeRun.id.slice(0, 8)} of ${s.sessionId.slice(0, 8)} — its prompt changed since the last firing, so the rewrite is delivered in full (wake-cadence-1 dedupe bypassed once)`);
            }
          }
          if (activeRun && String(activeRun.input?.scheduleId ?? '') === s.id && !promptChangedSinceLastFiring) {
            steerText = `${busyFiringSteerHeader(origin, s.id)}\n\n${busySteerDeltaBody(s.id, [scheduleStateBlock ?? '', probeNoticeBlock ?? ''])}`;
          }
          const steer = await ctl.steerActiveRun(s.sessionId, steerText, { origin, ...(scheduleOwnerArmed ? { scheduleOwnerArmed: true } : {}) });
          if (steer?.steered) {
            logger.info(`coding schedule: ${s.id} (${origin}) delivered as a STEER into the active run of ${s.sessionId.slice(0, 8)} (${steer.reason ?? 'steered'}) — no run queued`);
            // wake-cadence-2: remember that this row's latest firing was a
            // steer — the next fire-time stretch reads it (consumed by the
            // stretch it triggers at that claim; cleared on a real start).
            if (recurringSchedule) {
              try {
                await redisClient.set(`cm:sched:steered:${s.id}`, activeRun?.id ?? '1', { EX: 24 * 3600 });
              } catch { /* best-effort — the stretch has two other triggers */ }
            }
            return { started: true, steered: true };
          }
        }
      } catch (err: any) {
        logger.warn(`coding schedule: busy-session steer probe failed for ${s.id} (falling back to the run start): ${err?.message ?? err}`);
      }
    }
    const res = await startScheduledRun(s.sessionId, prompt, {
      origin,
      ...(origin === 'schedule' ? { scheduleId: s.id } : {}),
      // Owner-subscribed firing (ticket 4565991a coding leg): threads the
      // subscription into the queued RunInput so the executor stamps BOTH
      // rows (wake user row scheduleOwnerArmed + final answer kind
      // 'owner_digest') and the agent loop's own-chat re-arms inherit the
      // mark — the dormant-gate one-shot ladder never loses it again.
      ...(scheduleOwnerArmed ? { scheduleOwnerArmed: true } : {}),
      // Queue-behind-busy (ticket 3405e332): a ONE-SHOT firing on a busy
      // session rides the agent_runs queue BEHIND the active run instead of
      // the sweeper's 3-min skip+re-arm, which can drift it for hours while
      // runs stays 0/1. RECURRING schedules keep the re-arm — queueing every
      // interval would pile runs up behind a long busy stretch. Hook wakes
      // (synthetic hook-* ids, no row read) never take this path. A
      // recurring-like one-shot CHAIN link (finding B1) keeps the re-arm too.
      ...(origin === 'schedule' && scheduleRow?.kind === 'once' && !s.onceChainRecurringLike ? { queueBehindBusy: true } : {}),
      // WI-C: the decision stash rides RunInput.decision (inline start AND the
      // queue-behind-busy row carry the same built input).
      ...(s.decision ? { decision: s.decision } : {}),
      // Child-result wake (ticket 56d6b204): the executor stamps the wake user
      // row's metadata.childResult so the frontend renders the sub-session's
      // delivered result EXPANDED, not folded behind the machine accordion.
      ...(s.childResult ? { childResult: true } : {}),
      // ARCHIVED-TARGET-RETIRE (f): the heal's archived-refusal row names this surface.
      ...(s.dispatchSurface ? { dispatchSurface: s.dispatchSurface } : {}),
    });
    if (!res.started && probeNotice) await restoreProbeNotice(s.id, probeNotice).catch(() => {});
    return res.started && s.decision ? { ...res, decisionDeferred: true } : res;
  }

  // Non-code chat → detached chat-agent turn. Dynamic import: chat-agent.service
  // pulls in the whole agent loop (which imports coding/tools → platform-tools →
  // platform.service → THIS module) — a static import would cycle.
  // machineWake: true — schedule firings AND hook wakes (both funnel through
  // here) get the freshness preamble, skip the forced SERP/cross-checker, and
  // use the deeper history slice (postmortem 2026-08-11, ONE_SESSION_PLATFORM.md).
  const { startDetachedChatRun } = await import('../chat-agent/chat-agent.service');
  // The wake's PRESET (2026-09-26, types.ts storedModeToPreset): a stored
  // level is that level (legacy chats behave identically); the stored default
  // 'auto' is the L2 preset fallback — the chat-agent's compute policy then
  // decides checker / effort per wake (chat-agent.service machinePresetPlan +
  // machine rails: never a checker wait, never an auto council).
  const mode = storedModeToPreset(chat.mode);
  // Cap-skip notice for PLAIN-CHAT lanes (CanLaw B8): the skipped-firings
  // counter was consumed only by the CODING entry paths (startScheduledRun /
  // queueContinuationRun), so a plain chat whose firings were capped never
  // learned it — the notice rides the wake prompt here. Consumed before the
  // start; restored when the run did not start (same contract as the coding
  // paths). Best-effort either way.
  let plainSkipped = 0;
  let plainSpendSkipped = 0;
  let message = prompt;
  try {
    plainSkipped = await consumeCapSkipNotice(s.sessionId);
    if (plainSkipped > 0) {
      message += `\n\n[SCHEDULER NOTICE] ${plainSkipped} scheduled firing(s) were skipped since this chat's last machine run because it hit its daily firing cap. Re-space the cadence (longer interval via update_schedule) or ask the owner to raise scheduleCap via set_chat_autonomy.`;
    }
  } catch { /* best-effort */ }
  // Spend-skip notice parity (P7 N7/S1a): plain-chat lanes learn their firings
  // were spend-capped exactly like the daily-cap notice above. Consumed before
  // the start; restored when the run did not start. Best-effort either way.
  // Ticket 1769c8d1: the parked verdict rides along so the notice NAMES the
  // cap (scope + figure + where it lives), not just "a spend cap".
  try {
    const { consumeSpendCapSkipNotice, spendSkipNoticeText, readParkedSpendCapVerdict } = await import('./spend-cap.service');
    plainSpendSkipped = await consumeSpendCapSkipNotice(s.sessionId);
    if (plainSpendSkipped > 0) {
      const verdict = await readParkedSpendCapVerdict(s.sessionId);
      message += `\n\n[SCHEDULER NOTICE] ${spendSkipNoticeText(plainSpendSkipped, verdict)}`;
    }
  } catch { /* best-effort */ }
  // C6 placement: rebuild on the FINAL message (cap/spend notices already
  // appended) so the end-injected doctrine is the absolute suffix.
  const preDoctrineMessage = message;
  message = await applySweepDoctrineRebuild(message);
  // ── Queued report-up RIDER (hardening loop iteration 7, 2026-09-24): agent
  //    rows queued behind this busy chat ride THIS wake instead of costing a
  //    separate drain turn (message-queue.service peekWakeRider — bounded,
  //    user/upload rows never ride, WAKE_QUEUE_RIDER_DISABLED=1 kills it).
  //    Appended BEFORE the doctrine suffix (a second rebuild on the composite
  //    keeps the C6 tail contract), and ONLY on the message the run starts
  //    with: the queue-behind-busy fallback below enqueues `message` (no
  //    rider) so a busy skip never duplicates the rows. Deleted after the run
  //    STARTS (peek → start → delete, exactly like drainChatQueue). ──
  let rider: import('../chat-agent/message-queue.service').WakeRider | null = null;
  let wakeMessage = message;
  try {
    const mq: any = await import('../chat-agent/message-queue.service');
    if (typeof mq?.peekWakeRider === 'function') rider = await mq.peekWakeRider(s.sessionId);
    if (rider) wakeMessage = await applySweepDoctrineRebuild(`${preDoctrineMessage}\n\n${rider.text}`);
  } catch { rider = null; wakeMessage = message; }
  // Fleet origin marking: a schedule firing or hook wake is a MACHINE wake —
  // stamped metadata.origin ('schedule' or 'hook', per the trigger) on both
  // rows so the fleet views can filter it AND attribute it to the right
  // subsystem. Busy detection is startDetachedChatRun's own ATOMIC gate (local
  // registry + cross-process Redis claim, P5 audit) — a separate pre-check
  // would only reopen the TOCTOU it closes. null = a run owns the chat
  // somewhere.
  // Owner-armed signal (ticket 6ef770a1): promptSetBy 'user' = the owner
  // armed this schedule from a real user turn (schedule_message) — the fired
  // digest is DELIVERED CONTENT, not internal wake noise, and must render
  // EXPANDED in the transcript accordion. Only the explicit 'user' stamp
  // counts: legacy NULL and machine/system rows keep today's collapsed
  // render exactly. Threading here persists metadata.scheduleOwnerArmed on
  // the wake user row (chat-agent.service userMetadata compose), which the
  // frontend grouping reads off the group's ANCHOR row.
  const scheduleOwnerArmed = origin === 'schedule'
    && (scheduleRow?.promptSetBy === 'user' || scheduleRow?.ownerSubscribed === true);
  const started = await startDetachedChatRun({
    // `message` is built from the rewritten `prompt` above (never s.prompt) —
    // the [SCHEDULE STATE] exhaustion block and the P6 prompt-change notice
    // must reach the chat lane too. `wakeMessage` = message (+ the queued
    // report-up rider when one rides this wake).
    userId: chat.userId, chatId: s.sessionId, message: wakeMessage, mode, machineWake: true, messageOrigin: origin,
    ...(scheduleOwnerArmed ? { scheduleOwnerArmed: true } : {}),
    // One-shot chain provenance (finding B1): the fired schedule's id rides
    // to the run's ToolContext so its OWN-chat one-shot re-arms stamp the link.
    ...(origin === 'schedule' ? { firedByScheduleId: s.id } : {}),
    // Child-result wake (ticket 56d6b204): the wake user row's
    // metadata.childResult marks the machine turn as a DELIVERED SUB-SESSION
    // RESULT — content the owner is waiting on, not internal wake noise — so
    // the frontend renders the turn EXPANDED with a "results" marker (the
    // 2026-09-25 incident: the parent's DB-audit answer stayed hidden behind
    // the collapsed accordion while the owner waited for it).
    ...(s.childResult ? { childResult: true } : {}),
    // Owner-ask wake (fixer 2026-09-27): the ask ids the finalize closes on a
    // real reply (chat-agent ownerAskMessageIds).
    ...(s.ownerAskMessageIds?.length ? { ownerAskMessageIds: s.ownerAskMessageIds } : {}),
    // WI-C: the decision stash rides the detached run's args to the chat finalize.
    ...(s.decision ? { decision: s.decision } : {}),
  });
  if (started && rider) {
    try {
      const mq: any = await import('../chat-agent/message-queue.service');
      const removed = typeof mq?.consumeWakeRider === 'function' ? await mq.consumeWakeRider(rider) : 0;
      if (removed !== rider.rows.length) {
        logger.error(`coding schedule: wake rider on ${s.sessionId.slice(0, 8)} deleted ${removed}/${rider.rows.length} queued row(s) — a survivor may re-deliver on the next drain`);
      }
      if (rider.maxDepth > 0) {
        // Depth propagation through the ridden hop (hooks.service ladder) — the
        // same stamp drainChatQueue applies for a coalesced batch.
        const hooksMod: any = await import('../platform/hooks.service').catch(() => null);
        await Promise.resolve(hooksMod?.stampHookDepth?.(s.sessionId, rider.maxDepth)).catch(() => {});
      }
      logger.info(`coding schedule: ${origin} wake on ${s.sessionId.slice(0, 8)} carried ${rider.rows.length} queued agent message(s) as a rider (${rider.text.length} chars${rider.remaining ? `, ${rider.remaining} more still queued` : ''})`);
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.WAKE_QUEUE_RIDER,
        sessionId: s.sessionId,
        value: rider.rows.length,
        meta: { origin, chars: rider.text.length, remaining: rider.remaining, ...(origin === 'schedule' ? { scheduleId: s.id } : { hookId: s.id }) },
      });
    } catch (err: any) {
      logger.error(`coding schedule: wake rider consume failed on ${s.sessionId.slice(0, 8)} (rows may re-deliver): ${err?.message ?? err}`);
    }
  }
  // A recurring-like one-shot CHAIN link (finding B1) keeps the busy re-arm.
  if (!started && origin === 'schedule' && scheduleRow?.kind === 'once' && !s.onceChainRecurringLike) {
    // Queue-behind-busy (ticket 3405e332): a ONE-SHOT firing on a busy plain
    // chat rides pending_chat_messages — the same queue a user/agent message
    // takes while a run is active, drained by the finishing run's finally —
    // instead of the sweeper's 3-min skip+re-arm, which can drift a "check
    // back in 90 minutes" for HOURS on a continuously-busy lane (the Fleet
    // Supervisor one-shots sat runs 0/1 for 7h/3h and fired stale, if ever).
    // The fully-built message ([SCHEDULE STATE] blocks + cap/spend notices)
    // rides the queued row; the drain starts it as machineWake/messageOrigin
    // 'schedule' and enforces cancel-wins against the stashed scheduleId.
    // RECURRING schedules keep the re-arm — queueing every interval would pile
    // runs up. A full queue (20) or any enqueue error falls back to the busy
    // skip below.
    try {
      const { enqueueChatMessage } = await import('../chat-agent/message-queue.service');
      const queuedRow = await enqueueChatMessage({
        chatId: s.sessionId,
        userId: chat.userId,
        content: message,
        mode,
        source: 'schedule',
        origin: { kind: 'schedule', scheduleId: s.id, ...(scheduleOwnerArmed ? { ownerArmed: true } : {}) },
      });
      logger.info(`coding schedule: ${s.id} queued behind busy chat ${s.sessionId.slice(0, 8)} as pending message ${queuedRow.id} (position ${queuedRow.position})`);
      recordLoopMetric({ kind: LOOP_METRIC_KINDS.WAKE_DELIVERED, sessionId: s.sessionId, meta: { lane: 'schedule_queue_behind_busy', scheduleId: s.id, pendingId: queuedRow.id } });
      return { started: true, queued: true };
    } catch (queueErr: any) {
      logger.warn(`coding schedule: ${s.id} queue-behind-busy enqueue failed (${queueErr?.message ?? queueErr}) — falling back to busy re-arm`);
    }
  }
  if (!started && plainSkipped > 0) await restoreCapSkipNotice(s.sessionId, plainSkipped).catch(() => {});
  if (!started && plainSpendSkipped > 0) {
    try {
      const { restoreSpendCapSkipNotice } = await import('./spend-cap.service');
      await restoreSpendCapSkipNotice(s.sessionId, plainSpendSkipped);
    } catch { /* best-effort */ }
  }
  if (!started && probeNotice) await restoreProbeNotice(s.id, probeNotice).catch(() => {});
  return started ? { started: true, ...(s.decision ? { decisionDeferred: true } : {}) } : { started: false, reason: 'busy' };
}
