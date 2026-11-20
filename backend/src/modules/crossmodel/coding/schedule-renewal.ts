/**
 * Coding schedules — renewal on exhaustion: the renewal chain and its governor, the near-cap emitter and the
 * stopped-schedule alerts. Split out of schedule.service.ts (SEC-10, 2026-11-20; a pure move); schedule.service.ts
 * re-exports the public ones.
 */

import prisma from '../../../config/database';
import { Prisma } from '@prisma/client';
import logger from '../../../utils/logger';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { evaluateScheduleDormancy } from './dormancy-gate.service';
import { MAX_LIFETIME_MS, NEAR_EXPIRY_WINDOW_MS } from './schedule-near-cap';
import type { ScheduleNearCapCause } from './schedule-near-cap';
import {
  emitHookEventSafe, renewMaxGenerations, renewAnchorCheckEnforced, MIN_INTERVAL_SEC, MAX_RUNS,
} from './schedule-core';

/** Normalization for the duplicate-backstop guard (ticket 1ead3b52): trim,
 *  collapse whitespace runs, lowercase — a trivial rewrite of the same job
 *  still counts as the same arm. */
export function normalizeArmPrompt(p: string): string {
  return String(p ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * schedule_near_cap emission (ticket b4d1096c): the PRE-emptive counterpart of
 * emitScheduleDisabled — one hook event per schedule row, fired by the sweeper
 * when scheduleNearCapCause first trips (deduped by the nearCapAlertedAt
 * atomic stamp, claimed by the caller BEFORE this runs). The payload's
 * willAutoRenew is the renewOnExhaustion CONFIG derivation (machine/system
 * rows renew by default, user rows stop by design) so the woken supervisor
 * knows whether "re-arm a replacement" is even its job; the runtime dormancy
 * gate still applies at exhaustion and is not pre-computed here.
 * Best-effort via the same dynamic-import seam — emission never breaks the
 * firing it precedes.
 */
export async function emitScheduleNearCap(
  s: { id: string; sessionId: string; kind: string; runsCount: number; maxRuns: number | null; expiresAt: Date | null; promptSetBy?: string | null; renewOnExhaustion?: boolean | null; renewedFromId?: string | null; ownerSubscribed?: boolean | null },
  cause: ScheduleNearCapCause,
): Promise<void> {
  const configRenew = s.renewOnExhaustion ?? (s.promptSetBy === 'machine' || s.promptSetBy === 'system');
  // Governor preview (review-fixer 2026-09-27): the near-cap event used to
  // promise "auto-renew is ON — no action needed" from the row's config alone,
  // so a chain the governor was about to refuse told the supervisor NOT to
  // act and the lane then stopped. A machine/system row whose config says
  // "renew" is now asked what the self-re-arming governor WILL do at
  // exhaustion. A refusal flips the wording to OFF + the reason so the
  // supervisor re-arms deliberately BEFORE the stop; an observe-only anchor
  // miss keeps ON and adds a note. Any error ⇒ the config derivation (as before).
  let willAutoRenew = !!configRenew;
  let preview: RenewRefusal = {};
  let previewVerdict: 'renew' | 'refuse' | 'observed' = 'renew';
  if (configRenew && renewalGoverned(s)) {
    try {
      const v = await renewalGovernor(s, preview);
      if (!v.renew) { willAutoRenew = false; previewVerdict = 'refuse'; }
      else if (v.observed) previewVerdict = 'observed';
    } catch {
      preview = {};
      previewVerdict = 'renew';
    }
  }
  const renewNote = previewVerdict === 'refuse'
    ? ` Auto-renew (renewOnExhaustion) is configured ON but the self-re-arming governor WILL REFUSE the successor at exhaustion — ${preview.reason ?? preview.kind ?? 'refused'}. The lane goes SILENT at the cap unless a replacement is armed deliberately (schedule_self / schedule_message a fresh row and say why); re-arm NOW if this cadence still matters.`
    : willAutoRenew
    ? ` Auto-renew (renewOnExhaustion) is ON — a same-cadence successor arms at exhaustion; no action needed unless the cadence should change or stop.${previewVerdict === 'observed' && preview.observedReason ? ` Governor note (observe-only today — the successor still arms): ${preview.observedReason}.` : ''}`
    : ' Auto-renew is OFF — the lane goes SILENT at the cap unless a replacement is armed (schedule_message a fresh row, or cancel+recreate); re-arm NOW if this cadence still matters.';
  const summary = cause === 'run_cap'
    ? `Schedule ${s.id} (recurring) is NEAR its run cap: ${s.runsCount}/${s.maxRuns} runs burned (≥90%).${renewNote}`
    : `Schedule ${s.id} (recurring) is NEAR its lifetime expiry: ${s.expiresAt ? s.expiresAt.toISOString() : 'unknown'} — under ${Math.round(NEAR_EXPIRY_WINDOW_MS / 86_400_000)} day(s) left. A FIRING recurring schedule slides its expiry 30 days past its last run, so a row this close is not firing — investigate the lane.${renewNote}`;
  await emitHookEventSafe(s.sessionId, 'schedule_near_cap', summary, {
    scheduleId: s.id, sessionId: s.sessionId, kind: s.kind, cause,
    runsCount: s.runsCount, maxRuns: s.maxRuns ?? null,
    expiresAt: s.expiresAt ? s.expiresAt.toISOString() : null,
    willAutoRenew: !!willAutoRenew,
    // wake-cadence-4: a NON-renewing row alerts at 80 % (schedule-near-cap
    // nearCapFractionFor) and is the owner-visible class — renewing rows are a
    // non-event for the owner (their successor arms itself).
    ownerVisible: !willAutoRenew,
    ...(previewVerdict === 'refuse' && preview.kind ? { renewRefusalKind: preview.kind } : {}),
    ...(previewVerdict === 'observed' && preview.observedKind ? { renewGovernorObserved: preview.observedKind } : {}),
  });
}

/**
 * renewOnExhaustion (v1#14 / spark G1 / CanLaw L1): a machine/self-created
 * RECURRING schedule that spends its final allowed run (runsCount reaching
 * maxRuns) arms a same-cadence SUCCESSOR row instead of letting the lane go
 * deaf — MAX_RUNS is a runaway bound, not a work order to stop. Called BEFORE
 * emitScheduleDisabled so the disable event can carry successorId (and thereby
 * lose its alarm class — hooks.service.isAlarmEvent).
 *
 * Default: row.renewOnExhaustion when set; NULL derives TRUE only for
 * machine/system-authored recurring rows (promptSetBy 'machine' | 'system') —
 * a USER-created maxRuns is a deliberate stop and stays terminal.
 *
 * Idempotency (deploy-boundary proof): the successor stamps
 * renewedFromId = the exhausted row's id, which is DB-UNIQUE — two racing
 * sweepers (blue+green, or the fired-final and already-at-cap branches on
 * consecutive ticks) can never double-create: the read-check catches the
 * common case and the unique index P2002s the race loser, which then re-reads
 * and reports the winner's successor.
 *
 * Duplicate guard (ticket eb710676): the renewedFromId key cannot see a
 * MANUAL/STEERED replacement (it stamps none) — an enabled, still-live
 * recurring row with the same normalized prompt is ADOPTED as the successor
 * instead of stacking a second identical loop on the lane (arm-path parity,
 * ticket 1ead3b52). The exhausted row itself is excluded explicitly
 * (r.id !== s.id): since the f24 crash-window fix BOTH call sites reach here
 * BEFORE their disable write (renewal-first ordering), so the row is still
 * enabled:true at scan time and that clause is LOAD-BEARING — without it the
 * exhausted row would ADOPT ITSELF as its own successor.
 */
/** Out-param for maybeRenewOnExhaustion: `kind`/`reason` are set ONLY when the
 *  renewal was REFUSED by the self-re-arming governor (finding B2) so the call
 *  sites can name the reason in the 🛑 stop note + the schedule_disabled
 *  event. `observedKind`/`observedReason` carry an OBSERVE-ONLY anchor miss
 *  (review-fixer 2026-09-27: the successor still armed; telemetry only).
 *  `generation` is filled whenever the chain walk succeeded. Dormancy /
 *  user-row nulls leave it untouched (those are not refusals of a
 *  renewal that would otherwise have happened under the pre-B2 contract). */
export interface RenewRefusal {
  kind?: 'generation_cap' | 'no_anchor';
  reason?: string;
  generation?: number;
  /** Observe-only verdict (anchor not enforced): what WOULD have refused. */
  observedKind?: 'no_anchor';
  observedReason?: string;
  /** Root author of the renewedFromId chain when the walk reached it. */
  rootPromptSetBy?: string | null;
  /** Crash-window fix (shortfall hunt f24): id of the successor row THIS call
   *  CREATED — set only on the fresh-create path (adoption, idempotent-existing
   *  and P2002-winner returns leave it unset). The fired-final call site arms
   *  the successor BEFORE its disable write and uses this to undo a FRESH
   *  successor when the post-fire bump loses to a mid-fire cancel
   *  (bump.count===0): a deliberate cancel must never be resurrected. */
  createdId?: string;
}

/** Governor verdict: `renew` false ⇒ refused (out.kind/reason set); `observed`
 *  true ⇒ renews, but an observe-only rule would have refused (out.observed*). */
export interface RenewGovernorVerdict { renew: boolean; observed?: boolean }

/** Chain facts from walking the UNIQUE renewedFromId links. */
export interface RenewalChainInfo {
  /** 0 for a root; N for the N-th successor; capped at `limit` ("≥ limit"). */
  generation: number;
  /** True when the walk reached a row with no parent (the root) — false when
   *  it stopped at `rootLimit` hops with links still ahead. */
  rootReached: boolean;
  /** The root row's promptSetBy when reached (undefined = not reached). */
  rootPromptSetBy?: string | null;
  /** The root row's explicit renewOnExhaustion when reached. */
  rootRenewOnExhaustion?: boolean | null;
}

/** Bound on the root-author walk (review-fixer 2026-09-27): only the REFUSAL
 *  path walks past the cap — a chain under the cap reaches its root inside the
 *  cap+1 window at no extra cost. */
export const RENEW_ROOT_WALK_LIMIT = 64;

/**
 * Walk a schedule row's renewOnExhaustion chain (review-fixer 2026-09-27 —
 * generalises `renewalGeneration`): generation 0 for a root (renewedFromId
 * null), N for the N-th successor, counted up to `limit` hops (the cap only
 * needs "≥ cap", never the exact depth); the walk itself may continue past
 * `limit` up to `rootLimit` hops to learn WHO armed the root (its
 * promptSetBy) — the owner-root exemption needs it, and only the refusal path
 * asks for a `rootLimit` above `limit`. `renewedFromId` undefined on the input
 * = the caller did not select it → one lookup. Throws on a DB error — the
 * governor treats that as unknown (fail-open).
 */
export async function renewalChain(
  s: { id: string; renewedFromId?: string | null; promptSetBy?: string | null; renewOnExhaustion?: boolean | null },
  limit: number = renewMaxGenerations() + 1,
  rootLimit: number = limit,
): Promise<RenewalChainInfo> {
  let parentId: string | null | undefined = s.renewedFromId;
  if (parentId === undefined) {
    const row = await prisma.chatSchedule.findUnique({ where: { id: s.id }, select: { renewedFromId: true } });
    parentId = row?.renewedFromId ?? null;
  }
  if (!parentId) {
    return { generation: 0, rootReached: true, rootPromptSetBy: s.promptSetBy ?? null, rootRenewOnExhaustion: s.renewOnExhaustion ?? null };
  }
  let generation = 0;
  let hops = 0;
  const maxHops = Math.max(limit, rootLimit);
  const seen = new Set<string>([s.id]);
  let last: { renewedFromId: string | null; promptSetBy?: string | null; renewOnExhaustion?: boolean | null } | null = null;
  while (parentId && hops < maxHops) {
    hops += 1;
    if (generation < limit) generation += 1;
    if (seen.has(parentId)) break; // defensive — the UNIQUE key makes cycles impossible
    seen.add(parentId);
    const parent: { renewedFromId: string | null; promptSetBy?: string | null; renewOnExhaustion?: boolean | null } | null =
      await prisma.chatSchedule.findUnique({ where: { id: parentId }, select: { renewedFromId: true, promptSetBy: true, renewOnExhaustion: true } });
    last = parent;
    parentId = parent?.renewedFromId ?? null;
  }
  const rootReached = !parentId;
  return {
    generation,
    rootReached,
    ...(rootReached ? { rootPromptSetBy: last?.promptSetBy ?? null, rootRenewOnExhaustion: last?.renewOnExhaustion ?? null } : {}),
  };
}

/**
 * Generation of a schedule row in its renewOnExhaustion chain: 0 for a root
 * (renewedFromId null), N for the N-th successor. Derived by walking the
 * UNIQUE renewedFromId links (bounded at `limit` hops — the cap only needs to
 * know "≥ cap", never the exact depth of a long chain). `renewedFromId`
 * undefined on the input = the caller did not select it → one lookup.
 * Throws on a DB error — the governor treats that as unknown (fail-open).
 */
export async function renewalGeneration(
  s: { id: string; renewedFromId?: string | null },
  limit: number = renewMaxGenerations() + 1,
): Promise<number> {
  return (await renewalChain(s, limit, limit)).generation;
}

/** Owner-authored root (review-fixer 2026-09-27): `user` or a legacy NULL
 *  stamp — the same convention the dormancy gate and the stopped-schedule
 *  alert use for "the owner chose this heartbeat". */
export function isOwnerAuthoredStamp(promptSetBy: string | null | undefined): boolean {
  return promptSetBy == null || promptSetBy === 'user';
}

/** Is this exhausted row in the governor's scope at all? Machine/system rows
 *  only; an owner-subscribed digest (ticket 4565991a) is owner instruction and
 *  is never governed even though its successors are stamped 'system'. */
export function renewalGoverned(s: { promptSetBy?: string | null; ownerSubscribed?: boolean | null }): boolean {
  if (s.ownerSubscribed === true) return false;
  return s.promptSetBy === 'machine' || s.promptSetBy === 'system';
}

/**
 * Self-re-arming governor (finding B2; review-fixer 2026-09-27): may THIS
 * machine/system row arm a fresh successor? Returns {renew:true} (renew),
 * {renew:false} with `out.kind/reason` filled (refused), or {renew:true,
 * observed:true} with `out.observedKind/observedReason` (an observe-only rule
 * would have refused — the successor still arms). Every check is fail-open —
 * any lookup error renews as before — and every check skips supervisor chats
 * (their sweeps are framework heartbeats parked by the dormancy gate and
 * re-armed by the ensure, never a runaway lane watch) and chains whose ROOT
 * was armed by the owner (a successor is stamped 'system', so from generation
 * 1 on the exhausted row itself never says 'user' — the chain's root does).
 */
async function renewalGovernor(
  s: { id: string; sessionId: string; renewedFromId?: string | null; promptSetBy?: string | null; renewOnExhaustion?: boolean | null },
  out: RenewRefusal,
): Promise<RenewGovernorVerdict> {
  let chat: { projectId: string | null; isSupervisor?: boolean | null; isProjectSupervisor?: boolean | null } | null = null;
  try {
    chat = await prisma.crossModelChat.findUnique({
      where: { id: s.sessionId },
      select: { projectId: true, isSupervisor: true, isProjectSupervisor: true },
    }) as any;
  } catch (err: any) {
    logger.warn(`coding schedule: renewal governor chat lookup failed for ${s.id} (fail-open — renewing): ${err?.message ?? err}`);
    return { renew: true };
  }
  if (!chat) return { renew: true }; // row missing — fail-open
  if ((chat as any).isSupervisor === true || (chat as any).isProjectSupervisor === true) return { renew: true };
  const max = renewMaxGenerations();
  // Chain walk: bounded at cap+1 for the generation; the root author is read
  // in the same pass when the root lies inside that window (every chain under
  // the cap) and, for a chain at/over the cap, in a second bounded stretch of
  // the same walk (RENEW_ROOT_WALK_LIMIT) — only the would-refuse path pays it.
  let chainInfo: RenewalChainInfo | null = null;
  try {
    chainInfo = await renewalChain(s, max + 1, max + 1);
    if (!chainInfo.rootReached) chainInfo = await renewalChain(s, max + 1, RENEW_ROOT_WALK_LIMIT);
  } catch (err: any) {
    logger.warn(`coding schedule: renewal generation walk failed for ${s.id} (fail-open on the cap — anchor still judged): ${err?.message ?? err}`);
  }
  if (chainInfo) {
    out.generation = chainInfo.generation;
    if (chainInfo.rootReached) out.rootPromptSetBy = chainInfo.rootPromptSetBy ?? null;
    // Owner-root exemption: the chain was armed by the owner (a 'user' or
    // legacy-NULL root, incl. an explicit renewOnExhaustion:true) — owner
    // instruction is never governed, at any depth, anchored or not.
    if (chainInfo.rootReached && chainInfo.generation > 0 && isOwnerAuthoredStamp(chainInfo.rootPromptSetBy)) {
      return { renew: true };
    }
  }
  if (chainInfo) {
    const generation = chainInfo.generation;
    if (generation >= max) {
      out.kind = 'generation_cap';
      out.reason = `auto-renew generation cap reached (this row is renewal ${generation} of ${max} allowed — RENEW_MAX_GENERATIONS); the watch has re-armed itself ${generation} time(s) without a deliberate re-arm. If it still matters, arm it fresh with schedule_self / schedule_message and say why in the prompt`;
      return { renew: false };
    }
  }
  // Anchor: generation ≥ 1 only — a root's FIRST renewal is the pre-B2
  // contract. "Root" is known from the selected link (null) or the walk (0);
  // an unselected link with a failed walk is unknown ⇒ skipped (fail-open).
  const knownRoot = s.renewedFromId === null || (chainInfo != null && chainInfo.generation === 0);
  const knownSuccessor = (typeof s.renewedFromId === 'string' && s.renewedFromId.length > 0) || (chainInfo != null && chainInfo.generation > 0);
  if (chat.projectId && !knownRoot && knownSuccessor) {
    try {
      const now = new Date();
      const [activeGoals, liveWatched, openArtifacts] = await Promise.all([
        prisma.projectGoal.count({ where: { projectId: chat.projectId, status: { in: ['active', 'blocked'] } } }),
        prisma.watchedResource.count({ where: { projectId: chat.projectId, OR: [{ reservationEndsAt: null }, { reservationEndsAt: { gt: now } }] } }),
        prisma.trainingArtifact.count({ where: { projectId: chat.projectId, durableVerifiedAt: null } }),
      ]);
      if ((Number(activeGoals) || 0) === 0 && (Number(liveWatched) || 0) === 0 && (Number(openArtifacts) || 0) === 0) {
        const reason = 'nothing left to watch — the project has no active/blocked goal, no live watched-resource registration (register_watched_resource) and no registered artifact awaiting verify_durable (register_artifact), so a self-armed watch has no open anchor to renew against. Re-open the goal, register the resource or the artifact before re-arming';
        if (renewAnchorCheckEnforced()) {
          out.kind = 'no_anchor';
          out.reason = reason;
          return { renew: false };
        }
        out.observedKind = 'no_anchor';
        out.observedReason = reason;
        return { renew: true, observed: true };
      }
    } catch (err: any) {
      logger.warn(`coding schedule: renewal anchor check failed for ${s.id} (fail-open — renewing): ${err?.message ?? err}`);
    }
  }
  return { renew: true };
}

export async function maybeRenewOnExhaustion(s: {
  id: string; sessionId: string; userId: string; prompt: string; kind: string;
  intervalSec: number | null; maxRuns: number | null;
  promptSetBy?: string | null; renewOnExhaustion?: boolean | null;
  requiredProbes?: unknown;
  /** Owner-subscription marker (ticket 4565991a) — inherited by the successor row. */
  ownerSubscribed?: boolean | null;
  /** Chain link (finding B2): undefined = not selected → looked up; null = root. */
  renewedFromId?: string | null;
}, out: RenewRefusal = {}): Promise<string | null> {
  try {
    if (s.kind !== 'recurring') return null;
    const shouldRenew = s.renewOnExhaustion ?? (s.promptSetBy === 'machine' || s.promptSetBy === 'system');
    if (!shouldRenew) return null;
    // Goal-gate (ticket b1d435fd): the successor is a machine recurring wake —
    // renewing onto a DORMANT project would re-arm a zero-work heartbeat
    // forever. Refuse the renewal; the exhausted row still expires/terminates
    // normally (no successorId on the disable event). Fail-open via the
    // predicate (an evaluation error renews as before).
    const dormancy = await evaluateScheduleDormancy(s.sessionId, s.promptSetBy);
    if (dormancy.dormant) {
      logger.info(`coding schedule: successor renewal refused for ${s.id} — ${dormancy.reason}`);
      return null;
    }
    const existing = await prisma.chatSchedule.findFirst({ where: { renewedFromId: s.id }, select: { id: true } });
    if (existing) return existing.id; // already renewed (earlier tick / peer instance)
    // Duplicate guard (ticket eb710676): a MANUAL/STEERED replacement stamps no
    // renewedFromId, so the idempotency key above cannot see it — without this
    // check a supervisor-steered re-arm of the same prompt PLUS this
    // auto-successor leaves the lane running TWO identical loops (double burn,
    // duplicate work — the live shape the ticket documented: a steered manual
    // re-arm queued while the exhausted row approached its cap). Arm-path
    // parity (ticket 1ead3b52): an enabled, still-live recurring row on this
    // session with the same normalized prompt IS the renewal — adopt it.
    // "Live" = runsCount < maxRuns (or uncapped): a spent row awaiting the
    // sweeper's disable must not swallow the renewal. The exhausted row is
    // excluded explicitly (r.id !== s.id): since the f24 crash-window fix
    // BOTH call sites reach here BEFORE their disable write (renewal-first
    // ordering), so this row is still enabled:true in the scan above — the
    // clause is LOAD-BEARING, not defense-in-depth: without it the exhausted
    // row would ADOPT ITSELF as its own successor.
    const enabledRows = await prisma.chatSchedule.findMany({
      where: { sessionId: s.sessionId, kind: 'recurring', enabled: true },
      // requiredProbes/expiresAt ride the select for the adoption repairs
      // below (ticket feaca3e8) — a bare adopt could otherwise carry the
      // renewal on a gate-less or near-expiry row.
      select: { id: true, prompt: true, maxRuns: true, runsCount: true, requiredProbes: true, expiresAt: true },
    });
    const want = normalizeArmPrompt(s.prompt);
    const dupe = enabledRows.find((r) =>
      r.id !== s.id && (r.maxRuns == null || r.runsCount < r.maxRuns) && normalizeArmPrompt(r.prompt) === want);
    if (dupe) {
      // Adoption repairs (ticket feaca3e8): the adopted row IS the successor,
      // so it must carry the same contract a fresh arm creates below —
      //  (c) probe-gate parity (P7 G13): inherit the parent's requiredProbes
      //      when the dupe has none — a gate-less adoption would carry the
      //      renewal silently, un-gating a probe-gated lane. A dupe with its
      //      OWN probes keeps them (deliberately armed).
      //  (e) lifetime parity: refresh expiresAt to the standard lifetime a
      //      created successor gets — a near-expiry dupe adopted as-is would
      //      die hours later (expiry NEVER renews; only the max_runs branches
      //      call here) and the lane goes deaf again. Adopt-and-repair (not
      //      skipping the candidate) keeps the eb710676 double-burn guard
      //      intact: skipping would stack a duplicate loop for the overlap
      //      window. A null expiresAt (never-expires) is left untouched.
      // Best-effort: a failed repair must not break the adoption — the lane
      // staying alive dominates (fail-open, same as the outer catch).
      const repair: { requiredProbes?: Prisma.InputJsonValue; expiresAt?: Date } = {};
      if (s.requiredProbes != null && dupe.requiredProbes == null) {
        repair.requiredProbes = s.requiredProbes as Prisma.InputJsonValue;
      }
      if (dupe.expiresAt != null) {
        repair.expiresAt = new Date(Date.now() + MAX_LIFETIME_MS);
      }
      if (Object.keys(repair).length > 0) {
        await prisma.chatSchedule.update({ where: { id: dupe.id }, data: repair }).then(() => {
          logger.info(`coding schedule: renewOnExhaustion repaired adopted ${dupe.id} (${Object.keys(repair).join('+')}, ticket feaca3e8)`);
        }).catch((err: any) => {
          logger.warn(`coding schedule: renewOnExhaustion adoption repair failed for ${dupe.id} (adopting anyway): ${err?.message ?? err}`);
        });
      }
      logger.info(`coding schedule: renewOnExhaustion adopts already-armed ${dupe.id} for exhausted ${s.id} (identical prompt — no duplicate loop, ticket eb710676)`);
      return dupe.id;
    }
    // Self-re-arming governor (finding B2): generation cap + open-anchor
    // requirement for MACHINE/SYSTEM rows. Runs AFTER the adoption guard on
    // purpose — an already-armed manual/steered replacement IS a deliberate
    // re-arm and is reported as the successor regardless of chain depth; only
    // the CREATE of a fresh unattended successor is governed. A user row with
    // an explicit renewOnExhaustion:true, an owner-subscribed digest and a
    // chain whose ROOT the owner armed (review-fixer 2026-09-27 — successors
    // are stamped 'system', the governor reads the root) are owner
    // instruction — never gated. The anchor rule is OBSERVE-ONLY unless
    // RENEW_ANCHOR_CHECK_ENFORCE=1: an observed miss writes the same telemetry
    // row with outcome 'observed' and the successor still arms.
    if (renewalGoverned(s)) {
      const verdict = await renewalGovernor(s, out);
      if (!verdict.renew) {
        logger.info(`coding schedule: renewOnExhaustion REFUSED for ${s.id} (${out.kind}) — ${out.reason}`);
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_RENEW_REFUSED, sessionId: s.sessionId,
          value: out.generation ?? 0,
          meta: { scheduleId: s.id, kind: out.kind, outcome: 'refused', generation: out.generation ?? null, maxGenerations: renewMaxGenerations(), promptSetBy: s.promptSetBy, ...(out.rootPromptSetBy !== undefined ? { rootPromptSetBy: out.rootPromptSetBy } : {}) },
        });
        return null;
      }
      if (verdict.observed) {
        logger.info(`coding schedule: renewOnExhaustion OBSERVED for ${s.id} (${out.observedKind}, observe-only — successor still arms; RENEW_ANCHOR_CHECK_ENFORCE=1 refuses) — ${out.observedReason}`);
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.SCHEDULE_RENEW_REFUSED, sessionId: s.sessionId,
          value: out.generation ?? 0,
          meta: { scheduleId: s.id, kind: out.observedKind, outcome: 'observed', generation: out.generation ?? null, maxGenerations: renewMaxGenerations(), promptSetBy: s.promptSetBy, ...(out.rootPromptSetBy !== undefined ? { rootPromptSetBy: out.rootPromptSetBy } : {}) },
        });
      }
    }
    const now = Date.now();
    const interval = s.intervalSec ?? MIN_INTERVAL_SEC;
    try {
      const row = await prisma.chatSchedule.create({
        data: {
          sessionId: s.sessionId,
          userId: s.userId,
          prompt: s.prompt,
          kind: 'recurring',
          intervalSec: interval,
          nextRunAt: new Date(now + interval * 1000),
          maxRuns: s.maxRuns ?? MAX_RUNS,
          expiresAt: new Date(now + MAX_LIFETIME_MS),
          enabled: true,
          promptSetBy: 'system',
          // Owner-subscription inheritance (ticket 4565991a): the successor
          // serves the SAME subscription as the exhausted row — an owner-
          // subscribed digest stays expanded across run-cap rollovers.
          ...(s.ownerSubscribed === true ? { ownerSubscribed: true } : {}),
          renewOnExhaustion: s.renewOnExhaustion ?? true, // successors keep renewing unless explicitly opted out
          // P7 G13: the successor keeps the parent's probe gate — dropping
          // requiredProbes here un-gated probe-gated lanes at the first maxRuns
          // rollover. Spread-conditional: Prisma rejects JS null on Json? fields.
          ...(s.requiredProbes != null ? { requiredProbes: s.requiredProbes as Prisma.InputJsonValue } : {}),
          renewedFromId: s.id, // UNIQUE — the idempotency key
        },
        select: { id: true },
      });
      logger.info(`coding schedule: renewOnExhaustion armed successor ${row.id} for exhausted ${s.id} (every ${interval}s${out.generation != null ? `, generation ${out.generation + 1}/${renewMaxGenerations()}` : ''})`);
      // Crash-window fix (f24): name the row THIS call created so the fired-
      // final call site (which arms BEFORE its disable write) can undo it if
      // the post-fire bump loses to a mid-fire cancel. Adoption / existing /
      // P2002-winner returns deliberately leave it unset — those successors
      // were not minted by this call and must not be torn down by it.
      out.createdId = row.id;
      // Lane revival: the successor IS the resolution for any open
      // stopped-schedule decision on this chat (same as createSchedule).
      await resolveStoppedScheduleDecisionsSafe(s.sessionId, row.id);
      return row.id;
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Race loser — the peer's successor won; report it.
        const winner = await prisma.chatSchedule.findFirst({ where: { renewedFromId: s.id }, select: { id: true } }).catch(() => null);
        return winner?.id ?? null;
      }
      throw err;
    }
  } catch (err: any) {
    logger.warn(`coding schedule: renewOnExhaustion failed for ${s.id} (lane may go deaf — the stopped-schedule alert is the backstop): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Stopped-schedule decision card, fast lane (SA0906): a recurring schedule
 * that permanently stops by a MACHINE path queues a DELAYED lane-liveness
 * re-check (stopped-schedule-alert.ts) which files an owner decision through
 * the owner-questions queue iff the lane's heartbeat actually died (no enabled
 * successor, no recent runs) and the project has an ACTIVE goal. Self-renewing
 * schedule_self chains (a fresh schedule per spent link — prod lane b95e9df6)
 * therefore never file. Owner-explicit disables (Schedules-tab pause/DELETE,
 * user-anchored cancel_schedule) never reach this. Best-effort via the
 * dynamic-import seam — alerting must never break the stop it reports.
 */
export async function queueStoppedScheduleAlertSafe(
  scheduleId: string,
  cause: 'max_runs' | 'expired' | 'cancelled',
): Promise<void> {
  try {
    const { queueStoppedScheduleAlert } = await import('./stopped-schedule-alert');
    queueStoppedScheduleAlert(scheduleId, cause);
  } catch (err: any) {
    logger.warn(`coding schedule: stopped-schedule alert queue failed for ${scheduleId}: ${err?.message ?? err}`);
  }
}

/**
 * Lane revival auto-resolve (SA0906): EVERY path that arms an enabled schedule
 * on a chat (createSchedule, the Schedules-tab resume) closes any open
 * stopped-schedule decisions on that chat — a successor IS the resolution, so
 * the decision card must stop asking. Best-effort: an inbox hiccup must never
 * break the arm/resume it reacts to.
 */
export async function resolveStoppedScheduleDecisionsSafe(sessionId: string, successorId?: string): Promise<void> {
  try {
    const { resolveStoppedScheduleDecisionsForSession } = await import('../platform/owner-questions');
    await resolveStoppedScheduleDecisionsForSession(sessionId, successorId);
  } catch (err: any) {
    logger.warn(`coding schedule: stopped-schedule decision auto-resolve failed for chat ${sessionId}: ${err?.message ?? err}`);
  }
}
