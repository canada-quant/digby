/**
 * Busy-chat queue drain and machine-run preemption — split out of chat-agent.service.ts (SEC-10, 2026-11-20;
 * a pure move).
 *
 * drainChatQueue (with the opt-in report-up ack-only drain), preemptMachineRunForUserMessage and the enqueue-side
 * nudgeQueueDrainSoon. A drained message starts through chat-agent.service.ts's startDetachedChatRun, whose
 * finally re-invokes drainChatQueue: the two modules import each other, and every such use is at call time,
 * so the cycle is load-safe. chat-agent.service.ts re-exports the public functions; import from there.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { storedModeToPreset } from '../types';
// Grounding telemetry (owner 2026-09-03 search-force removal): one fire-and-
// forget row per chat run so post-launch grounding rates are chartable.
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { isRunActive, cancelRun } from '../coding/live-runs';
import { isChatBusy, isChatRunMachineTriggered, requestChatRunStop, clearChatRunStopRequest } from './chat-busy';
import { peekOldest, deletePending, readPendingOrigin, latestOwnerRowsAfter, buildSupersededSteerNote, noteDrainAttempt, tripDrainCooldown, isDrainCoolingDown, MAX_DRAIN_ATTEMPTS } from './message-queue.service';
// Turn continuation + the task-card contract (cohesive-chat wave 2026-09-28).
import {
  isContinuationPrompt, recoverContinuationFromPrompt, parseContinuationRound,
  localizedContinuationSupersededLine,
  type ContinuationRun,
} from './turn-continuation';
// Review fixes 4 + 5 (same wave): a lost origin stash is recovered from the row
// (never run as a machine wake) and a user message supersedes a queued round.
import { continuationSupersededByUser, settleContinuationCard, settleLostContinuation } from './continuation-recovery';
// build 2026-10-08 A1: answer-first on OWNER turns in supervisor chats (soft deadline + follow-through continuation).
import { markChatRunPreempted, followThroughHoldMs } from './owner-answer-first';
// Fleet-supervisor durable state (2026-08-22 rebuild) — a LEAF module (prisma +
// logger only), safe to static-import onto the run-start path.
import { markPreemptedInflight } from '../platform/supervisor-state.service';
// WI-C (2026-09-25): type-only — the outcome label itself is a dynamic import at finalize.
import { type DecisionStash } from '../platform/decision-gate';
import type { ChatAgentRunArgs } from './chat-agent-run-args';
import { startDetachedChatRun, chatRunKey, consumeCancelledPreDrainChat } from './chat-agent.service';

/** Modes a queued message may carry into a fresh run (anything else → L1). */
const QUEUED_RUN_MODES = new Set(['single_thinking', 'thinking', 'deep_research', 'deep_research_all']);

/**
 * Busy-chat queue drain — start the OLDEST pending message as a normal
 * detached run when the chat is idle. ONE message per drain: the newly
 * started run's own finally re-invokes this, unrolling the queue FIFO.
 *
 * Never throws (the finally call site catches; defensive for direct callers).
 * 'user' SSE arrivals run as a normal user message; 'agent' tool sends drain
 * with their stashed fleet origin (messageOrigin 'agent' + sourceChatId) and
 * re-stamp the sender's hook wake-depth onto this chat (loop bound — see
 * hooks.service). The drained run is deliberately UNANCHORED (no userTurnAt):
 * the sender typed their message DURING another run — possibly before that
 * run surfaced a confirmation prompt — so it must not launder into a
 * user-anchored turn for pending-confirmation purposes
 * (platform/pending-confirmations.ts).
 *
 * Deletion happens only AFTER a successful start: losing the start race
 * (another drain/first-run won the key between the idle check and
 * tryStartLiveRun) leaves the row in place for the winner's finally to
 * retry — peek → start → delete is the safe order. Cross-process races are
 * closed by startDetachedChatRun's atomic Redis claim (chat-busy), so a
 * drain on instance A can never double-start against a run on instance B.
 */
type PendingSendOriginLike = Awaited<ReturnType<typeof readPendingOrigin>>;

/**
 * REPORT-UP ACK-ONLY DRAIN (OPT-IN — tt-rd audit 2026-09-27, finding
 * upward-chatter-2; platform/report-up.ts). Deterministic + cheap: when every
 * queued row of the batch is an AGENT send whose SOURCE is a project
 * supervisor, the TARGET is the Fleet Supervisor, no user row waits behind the
 * batch, and no body carries an ask or a goal state change, persist the bodies
 * as one agent-origin user row plus the harness ack row, delete the pending
 * rows, record `report_up_ack_only`, and answer true — no model turn starts.
 * Default OFF (REPORT_UP_ACK_ONLY_DRAIN=1 enables; unsetting it is the kill
 * switch). Any error / any unmet condition answers false — the drain proceeds
 * exactly as before. The ack row's origin is NOT a supervisor-note origin, so
 * the watchdog's stuck-note backstop and follow-through never score it.
 */
async function ackOnlyReportUpDrain(input: {
  chatId: string;
  userId: string;
  batchRows: Array<{ id: string; content: string; userId?: string; createdAt?: Date }>;
  batchOrigins: Array<PendingSendOriginLike | null>;
}): Promise<boolean> {
  try {
    const ru: any = await import('../platform/report-up').catch(() => null);
    if (!ru || typeof ru.reportUpAckOnlyDrainEnabled !== 'function' || !ru.reportUpAckOnlyDrainEnabled()) return false;
    const { chatId, userId, batchRows, batchOrigins } = input;
    if (!batchRows.length || batchRows.length !== batchOrigins.length) return false;
    const sourceIds: string[] = [];
    for (const o of batchOrigins) {
      if (!o || o.kind !== 'agent' || !o.sourceChatId) return false;
      sourceIds.push(o.sourceChatId);
    }
    const bodies = batchRows.map((r) => String(r.content ?? ''));
    if (!ru.batchIsStatusOnly(bodies)) return false;
    const target = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { isSupervisor: true } });
    if (target?.isSupervisor !== true) return false;
    const distinctSources = [...new Set(sourceIds)];
    const sources = await prisma.crossModelChat.findMany({ where: { id: { in: distinctSources }, userId }, select: { id: true, isProjectSupervisor: true } });
    if (sources.length !== distinctSources.length || sources.some((c) => c.isProjectSupervisor !== true)) return false;
    // Humans preempt machine traffic — a waiting user row means the chat is about to run anyway.
    const usersWaiting = await prisma.pendingChatMessage.count({ where: { chatId, source: 'user' } });
    if (usersWaiting > 0) return false;
    const chars = bodies.reduce((n, b) => n + b.length, 0);
    const content = `[${batchRows.length} status-only report-up(s) from project supervisor(s) ${distinctSources.map((id) => id.slice(0, 8)).join(', ')} — acked by the harness, no turn started]\n\n${bodies.map((b) => b.trim()).join('\n\n— — —\n\n')}`;
    await prisma.crossModelMessage.create({
      data: { chatId, role: 'user', content, metadata: { origin: 'agent', sourceChatId: distinctSources[0], ackOnly: true, batch: batchRows.length } },
    });
    await prisma.crossModelMessage.create({
      data: { chatId, role: 'assistant', content: ru.REPORT_UP_ACK_NOTE, metadata: { origin: ru.REPORT_UP_ACK_ORIGIN, kind: 'report_up_ack', sources: distinctSources.map((id) => id.slice(0, 8)), batch: batchRows.length } },
    });
    await prisma.crossModelChat.update({ where: { id: chatId }, data: { updatedAt: new Date() } }).catch(() => {});
    for (const row of batchRows) {
      await deletePending(row.id).catch((err: any) => logger.error(`chat-agent: acked row ${row.id} for ${chatId} failed to delete (message may re-run): ${err?.message ?? err}`, { source: 'chat-agent' }));
    }
    recordLoopMetric({ kind: 'report_up_ack_only', sessionId: chatId, value: batchRows.length, meta: { chatId, sources: distinctSources.map((id) => id.slice(0, 8)), chars } });
    logger.info(`chat-agent: acked ${batchRows.length} status-only report-up(s) for ${chatId.slice(0, 8)} without a turn (REPORT_UP_ACK_ONLY_DRAIN)`, { source: 'chat-agent' });
    return true;
  } catch (err: any) {
    logger.warn(`chat-agent: ack-only drain check failed (draining normally): ${err?.message ?? err}`, { source: 'chat-agent' });
    return false;
  }
}

export async function drainChatQueue(chatId: string, userId: string, _repeekDepth = 0): Promise<boolean> {
  try {
    if (await isChatBusy(chatId)) return false; // a run owns the chat — ITS finally drains
    // SUP-2: a paused / stopped named agent's queue is HELD (untouched, no
    // delivery attempt spent) until it resumes — resume nudges this drain.
    if (await import('../named-agents/named-agent-runtime').then((m) => m.namedAgentRunBlocked(chatId)).catch(() => null)) return false;
    let pending = await peekOldest(chatId);
    if (!pending) return false;
    // MERGE-1 kill-window fix (2026-11-05): consume-at-persist means a persist
    // that keeps failing leaves its row queued for redelivery — correct for a
    // transient fault, but the finished run's own finally would re-drain it
    // immediately, turning recovery into a tight retry loop. The bound is
    // enforced at the RUN-START point below (see RUN-START BOUND), not here:
    // counting a drain ENTRY would also charge the drop paths (superseded /
    // cancel-class / ack-only), which make real progress by terminating a row
    // — bounding those would strand a row that should be dropped.
    // Fleet origin + wake-depth stashed at enqueue (message-queue.service): a
    // queued AGENT send must drain MARKED (metadata.origin — otherwise it
    // renders as an interactive human turn in the fleet views) and must carry
    // the sender's hook depth onto this chat, or the MAX_HOOK_DEPTH ladder
    // resets to 0 through every busy-chat hop. Read-only here — deletePending
    // below clears the stash with the row.
    let origin = await readPendingOrigin(pending.id);
    // Cancel-wins for queued ONCE-schedule firings (ticket 3405e332): a
    // one-shot firing enqueued behind a busy run must NOT deliver after its
    // schedule was cancelled or deleted — the drain-time mirror of
    // run-executor's claim-time stale-firing guard. DROP only on certainty:
    // row gone, or a cancel-class lastStatus ('cancelled'/'skipped:cancelled').
    // A consumed firing (enabled:false lastStatus 'started'), an expired row,
    // an enabled row, a lost stash (no scheduleId) and a read ERROR all
    // deliver — uncertainty never drops a real firing. Bounded (5 drops):
    // each dropped row re-peeks; a non-schedule row ends the loop untouched;
    // an exhausted bound leaves the rest queued for the next drain.
    let dropBoundHit = false;
    for (let drops = 0; pending && (pending.source === 'schedule' || origin?.kind === 'schedule'); ) {
      const schedId = origin?.kind === 'schedule' ? origin.scheduleId : undefined;
      let drop = false;
      if (schedId) {
        const sched = await prisma.chatSchedule
          .findUnique({ where: { id: schedId }, select: { lastStatus: true } })
          .catch(() => undefined);
        // 'parked:dormant' (ticket b1d435fd goal-gate) is cancel-class: the
        // auto-park is the durable stop for a dormant project's heartbeat.
        drop = sched === null || (sched != null && (sched.lastStatus === 'cancelled' || sched.lastStatus === 'skipped:cancelled' || sched.lastStatus === 'parked:dormant'));
      }
      if (!drop) break;
      if (++drops > 5) { dropBoundHit = true; break; }
      logger.info(`chat-agent: dropping queued schedule firing ${pending.id} for ${chatId} — schedule ${schedId} was cancelled/deleted after queueing`, { source: 'chat-agent' });
      await deletePending(pending.id).catch(() => {});
      pending = await peekOldest(chatId);
      origin = pending ? await readPendingOrigin(pending.id) : null;
    }
    if (!pending || dropBoundHit) return false;
    // TURN CONTINUATION rows (cohesive-chat wave 2026-09-28; review fixes 4 + 5).
    // The stash is best-effort Redis: a continuation row whose stash is gone
    // must still drain as a CONTINUATION — rebuilt from the marker the prompt
    // carries — never as a machine wake of a plain user chat (wake preamble,
    // origin-stamped reply, a card left "running"). A marker with no fields
    // (pre-fix rows) settles the newest running card as failed and drops the
    // row. A user message typed since the task started (a transcript row newer
    // than the stash, or a user row waiting in this queue) supersedes the
    // round: the row is dropped and the card reads waiting_user with the
    // superseded line — the user's own turn owns the ask now.
    let continuation: ContinuationRun | null = null;
    if (pending.source === 'schedule' && isContinuationPrompt(pending.content)) {
      continuation = origin?.kind === 'schedule' && origin.continuation
        ? origin.continuation
        : recoverContinuationFromPrompt(pending.content, { startedAt: new Date(pending.createdAt) });
      if (!continuation) {
        await deletePending(pending.id).catch(() => {});
        const settledTaskId = await settleLostContinuation(chatId);
        recordLoopMetric({ kind: LOOP_METRIC_KINDS.TURN_CONTINUATION, sessionId: chatId, meta: { chatId, taskId: settledTaskId, round: parseContinuationRound(pending.content)?.round ?? null, reason: 'unknown', outcome: 'stash_lost' } });
        logger.warn(`chat-agent: continuation row ${pending.id} for ${chatId.slice(0, 8)} lost its stash and carries no recoverable marker — dropped, card settled (${settledTaskId ? settledTaskId.slice(0, 8) : 'none found'})`, { source: 'chat-agent' });
        return drainChatQueue(chatId, userId);
      }
      // build 2026-10-08 A1: an answer-first follow-through (a supervisor chat's) is never DROPPED for a newer owner
      // message — it runs after it; a round an owner message preempted waits out the hold so that turn starts first.
      if (continuation.answerFirst) {
        const holdMs = await followThroughHoldMs(chatId);
        if (holdMs > 0) {
          nudgeQueueDrainSoon(chatId, userId, [holdMs + 1_000]);
          logger.info(`chat-agent: answer-first follow-through for ${chatId.slice(0, 8)} held ${Math.round(holdMs / 1000)}s — the preempting owner turn starts first`, { source: 'chat-agent' });
          return false;
        }
      }
      if (!continuation.answerFirst) {
        const superseded = await continuationSupersededByUser(chatId, new Date(continuation.startedAt)).catch(() => null);
        if (superseded) {
          await deletePending(pending.id).catch(() => {});
          await settleContinuationCard(chatId, continuation, 'waiting_user', localizedContinuationSupersededLine(continuation.locale));
          recordLoopMetric({ kind: LOOP_METRIC_KINDS.TURN_CONTINUATION, sessionId: chatId, meta: { chatId, taskId: continuation.taskId, round: continuation.round, reason: continuation.reason, outcome: 'superseded', supersededBy: superseded.kind } });
          logger.info(`chat-agent: continuation round ${continuation.round} for ${chatId.slice(0, 8)} superseded by a newer user message (${superseded.kind}) — dropped`, { source: 'chat-agent' });
          return drainChatQueue(chatId, userId);
        }
      }
    }
    // Hook-starvation YIELD (autonomy loop #11, 2026-09-20): a MACHINE row
    // (agent / webhook / schedule) never jumps a starving hook backlog. The
    // finalize's hooks-first check never reaches this function when hooks
    // starve, but the enqueue nudge and the orphan sweeper call it directly —
    // and did start queued agent steers on an idle chat while its hook rows
    // waited 27+ min. Kick the hook digest instead; ITS finalize drains this
    // queue next. User rows keep priority (humans preempt machine traffic).
    // hooks.service is optional here (partial mocks) — no helper, no yield.
    // A continuation round is the human's own ask being finished — it keeps a
    // user row's priority over machine traffic and never yields.
    if (pending.source !== 'user' && !continuation) {
      const hooksMod: any = await import('../platform/hooks.service').catch(() => null);
      // Loop #15: state this row's own wait so a long-queued machine row is
      // not held behind a hook backlog younger than itself (fairness).
      const queueHead = { ageMs: Math.max(0, Date.now() - new Date(pending.createdAt).getTime()), source: pending.source };
      const starving = typeof hooksMod?.hookBacklogStarving === 'function'
        ? await Promise.resolve(hooksMod.hookBacklogStarving(chatId, undefined, queueHead)).catch(() => false)
        : false;
      if (starving) {
        try { hooksMod?.drainHookEventsForTarget?.(chatId); } catch { /* the kick is best-effort */ }
        logger.info(`chat-agent: queue drain for ${chatId.slice(0, 8)} yields to a starving hook backlog — hook digest kicked; the queued ${pending.source} message runs after that wake`, { source: 'chat-agent' });
        recordLoopMetric({ kind: LOOP_METRIC_KINDS.HOOK_STARVATION_YIELD, sessionId: chatId, meta: { entrant: 'queue_drain', source: pending.source } });
        return false;
      }
    }
    // Coalesced report-up digest (owner 2026-09-14): when the oldest row is an
    // AGENT send with no staged uploads, every consecutive upload-free agent
    // row queued behind it rides the SAME turn — the Fleet Supervisor was
    // spending a full kimi run per one-paragraph lane report-up (24 of its 50
    // turns in 3 h). Each row keeps its own [AGENT-SENT MESSAGE …] provenance
    // header (or gets a minimal one from its stash); the turn carries the
    // FIRST row's origin and the MAX stashed depth. User rows never batch.
    let batchRows: typeof pending[] = [pending];
    let batchOrigins: Array<PendingSendOriginLike | null> = [origin];
    const pendingUploads = Array.isArray(pending.uploadIds) ? (pending.uploadIds as unknown[]).filter((x) => typeof x === 'string' && (x as string).length > 0) : [];
    if (pending.source === 'agent' && !pendingUploads.length) {
      const { peekOldestAgentBatch } = await import('./message-queue.service');
      const batch = await peekOldestAgentBatch(chatId).catch(() => [] as typeof pending[]);
      if (batch.length > 1 && batch[0]?.id === pending.id) {
        batchRows = batch;
        batchOrigins = await Promise.all(batch.map((r, i) => (i === 0 ? Promise.resolve(origin) : readPendingOrigin(r.id))));
        origin = batchOrigins.find((o) => o?.kind === 'agent') ?? origin;
      }
    }
    // Supersession marker (ticket c6db9c72, 2026-09-16): a queued agent steer
    // can be DELIVERED long after its source chat moved on — the owner may
    // have ruled there after the steer was queued, and a receiver ruling on
    // the cold copy inverts the owner's call (the fleet incident: spark's
    // stand-down steer delivered at 23:01Z with the owner's 22:42Z ruling
    // unread in the source chat → an inverted single-executor ruling + ~18
    // min of stalled work). Check each distinct source chat for owner-authored
    // rows NEWER than the row's enqueue time and annotate the delivered copy —
    // advisory, never a drop. USER/webhook rows and stash-less rows are never
    // checked; a lookup hiccup delivers unannotated (marker is best-effort).
    let supersededNotes: Array<string | null> = batchRows.map(() => null);
    try {
      const newestOwner = await latestOwnerRowsAfter(
        batchRows.map((r, i) => ({
          sourceChatId: batchOrigins[i]?.kind === 'agent' ? batchOrigins[i]?.sourceChatId : undefined,
          since: r.createdAt,
        })),
      );
      supersededNotes = batchRows.map((r, i) => {
        const src = batchOrigins[i]?.kind === 'agent' ? batchOrigins[i]?.sourceChatId : undefined;
        const ownerAt = src ? newestOwner.get(src) : null;
        return src && ownerAt && ownerAt > r.createdAt
          ? buildSupersededSteerNote(src, ownerAt, r.createdAt)
          : null;
      });
    } catch { /* the marker is advisory — delivery must never fail on it */ }
    // REPORT-UP ACK-ONLY DRAIN (OPT-IN, tt-rd audit 2026-09-27 finding
    // upward-chatter-2; platform/report-up.ts): when EVERY batched row is an
    // agent send from a PROJECT SUPERVISOR into the FLEET SUPERVISOR, none
    // carries an ask or a goal state change, and no user row waits behind the
    // batch, the harness ACKS the batch (transcript rows + telemetry) instead
    // of starting a full Fleet Supervisor reasoning turn. Default OFF —
    // REPORT_UP_ACK_ONLY_DRAIN=1 enables after a week of `report_up`
    // telemetry; unsetting it is the kill switch. Fail-open to the normal drain.
    if (pending.source === 'agent' && await ackOnlyReportUpDrain({ chatId, userId, batchRows, batchOrigins })) {
      return drainChatQueue(chatId, userId); // the next queued row (if any) drains on this same chain
    }
    // DECISION GATE — DRAIN TRIAGE (N6, 2026-09-25; platform/drain-triage.ts).
    // A queued AGENT batch is put to the decision seat over a code-computed
    // state (row count / senders / ages / question-or-request / sender-awaits-
    // reply / failure cues / superseded markers / open directives / user rows
    // waiting) BEFORE the detached turn. SHADOW (default): nothing changes —
    // the stash rides ChatAgentRunArgs.decision and the run's finalize labels
    // it from what the drained turn did. ACT (designed, not enabled): a
    // confidently quiet batch is PARKED for one bounded defer window (Redis
    // marker = the hook triagedAt/retryAt idiom; the orphan sweeper re-drains
    // it; never re-triaged; never when a USER row waits behind it). User /
    // webhook / schedule rows never enter the gate. Fails open to the drain.
    let drainStash: DecisionStash | null = null;
    // DECISION GATE — SUPERVISOR TURN PRE-TRIAGE (agent-decisions 2026-09-27;
    // platform/supervisor-turn-noop.ts, drain origin): the queued AGENT batch is
    // judged over the TARGET's own record (7-day no-op / action rates,
    // consecutive no-ops, last action, last notes, board counts) with the batch
    // bodies as the pending inputs. SHADOW (default): nothing changes — the
    // stash rides the run beside drain_triage's. ACT (designed, admitted by the
    // readiness ruler only): a confidently quiet batch with no new input / no
    // alarm / no user row waiting is PARKED (Redis marker; the orphan sweeper
    // re-drains it after the defer window; the heartbeat floor bounds the
    // consecutive parks). Fails open to the drain. Once supervisor_turn_noop is
    // in ACT it REPLACES drain_triage at this site (one act consumer per batch);
    // while shadow both ask and both stashes ride the turn (DecisionStash.also).
    // Fixer 2026-09-27: the two asks run CONCURRENTLY under the drain triage's
    // wall clock (turn-noop facts 1.5 s + decide 4 s inside snapshot 3 s + decide
    // 4 s) — the shadow ask adds no serial latency before an agent batch drains,
    // and its Redis / facts reads run only when the purpose is consulted at all.
    let turnNoopStash: DecisionStash | null = null;
    if (pending.source === 'agent') {
      const tn = await import('../platform/supervisor-turn-noop').catch(() => null);
      let turnNoopGoverns = false;
      let askTurnNoop = false;
      try {
        turnNoopGoverns = tn ? tn.supervisorTurnNoopActive() : false;
        askTurnNoop = tn ? tn.supervisorTurnNoopConsulted() : false;
      } catch { turnNoopGoverns = false; askTurnNoop = false; }
      const tnAsk = tn && askTurnNoop ? tn : null;
      const drainAsk = turnNoopGoverns
        ? Promise.resolve(null)
        : import('../platform/drain-triage')
            .then((dt) => dt.preTriageDrainBatch({ chatId, rows: batchRows, origins: batchOrigins, supersededNotes }))
            .catch(() => null); // fail open — the drain proceeds exactly as before
      const turnAsk = tnAsk
        ? (async () => {
            const inputs = await Promise.all(batchRows.map(async (r, i) => {
              const text = String(r.content ?? '');
              return {
                id: r.id, eventType: 'agent_message', sourceChatId: batchOrigins[i]?.kind === 'agent' ? batchOrigins[i]?.sourceChatId : undefined,
                text, depth: batchOrigins[i]?.depth, createdAt: r.createdAt,
                alarm: await tnAsk.pendingInputIsAlarm('agent_message', null, text),
              };
            }));
            return tnAsk.preTriageSupervisorTurn({ origin: 'drain', chatId, pending: inputs });
          })().catch(() => null) // fail open
        : Promise.resolve(null);
      const [drainTriage, turnTriage] = await Promise.all([drainAsk, turnAsk]);
      if (drainTriage?.parked) {
        logger.info(`chat-agent: drain triage parked ${batchRows.length} queued agent row(s) for ${chatId.slice(0, 8)} (${drainTriage.parked.disposition} ${drainTriage.parked.p}) until ${new Date(drainTriage.parked.until).toISOString()} — they drain on their own after the park`, { source: 'chat-agent' });
        // The concurrent turn-noop ask (shadow) never started a turn — close it unlabelled so it still pairs.
        try { tn?.closeUnstartedTurnNoop(turnTriage?.stash ?? null, chatId, 'drain_triage parked'); } catch { /* telemetry never blocks a drain */ }
        return false;
      }
      drainStash = drainTriage?.stash ?? null;
      if (turnTriage?.parked) {
        logger.info(`chat-agent: supervisor turn pre-triage still holds ${batchRows.length} queued agent row(s) for ${chatId.slice(0, 8)} until ${new Date(turnTriage.parked.until).toISOString()}`, { source: 'chat-agent' });
        return false;
      }
      if (turnTriage?.skip) {
        logger.info(`chat-agent: supervisor turn pre-triage parked ${batchRows.length} queued agent row(s) for ${chatId.slice(0, 8)} (will_act ${turnTriage.skip.p.toFixed(2)}, skip ${turnTriage.skip.consecutive}) — they drain on their own after the park`, { source: 'chat-agent' });
        return false;
      }
      turnNoopStash = turnTriage?.stash ?? null;
      if (turnNoopStash && tn) drainStash = tn.withSiblingStash(drainStash, turnNoopStash);
    }
    // MATERIAL-CHANGE GATE (audit 2026-10-08 W6-2; platform/supervisor-wake-ledger.ts):
    // a queued AGENT batch for a SUPERVISOR chat whose every message is a
    // near-duplicate lane report (or a status-only PS → Fleet report-up) and
    // nothing material moved since the last completed wake is ACKED — the
    // bodies persist as one agent-origin row + a harness ack row (the next
    // wake's diff lists them), no turn starts. Fail-open; uploads never gate.
    // Kill switch SUPERVISOR_MATERIAL_GATE_DISABLED=1.
    if (pending.source === 'agent' && !pendingUploads.length) {
      const wl = await import('../platform/supervisor-wake-ledger').catch(() => null);
      if (wl && typeof wl.materialGateForDrain === 'function') {
        const srcIds = batchOrigins.map((o) => (o?.kind === 'agent' ? o.sourceChatId : undefined));
        const mg = await wl.materialGateForDrain({ chatId, rows: batchRows, sourceChatIds: srcIds }).catch(() => null);
        if (mg) wl.recordMaterialGateAgreement(mg, [drainStash]);
        // SUP-WAKE-TIERS (2026-10-20): skipReason 'progress_self_driving' = a progress-only batch from lanes still driving themselves.
        if (mg?.skip && await wl.ackMaterialGateDrain({ chatId, rows: batchRows, sourceChatIds: srcIds, verdict: mg.verdict, ...(mg.skipReason ? { skipReason: mg.skipReason } : {}) })) {
          void wl.closeStashesForGateSkip([drainStash], chatId, 'drain');
          logger.info(`chat-agent: material gate acked ${batchRows.length} queued agent row(s) for supervisor ${chatId.slice(0, 8)} — ${mg.skipReason === 'progress_self_driving' ? 'progress only, the reporting lanes are driving themselves (SUP-WAKE-TIERS 2026-10-20)' : 'no material change since its last wake (audit 2026-10-08 W6)'}`, { source: 'chat-agent' });
          return drainChatQueue(chatId, userId);
        }
      }
    }
    // Queued attachments (ac65d51e): the enqueue persisted staged upload ids
    // (and stretched their Redis TTL). Resolve them EXACTLY like an immediate
    // send (fleet supervisor path): images → userImages, doc/PDF text →
    // documentText, filename+type → attachmentMeta on the user row. An expired
    // blob annotates the message honestly — never a silent drop.
    let message = pending.content;
    if (batchRows.length > 1) {
      const AGENT_HDR = '[AGENT-SENT MESSAGE';
      // audit 2026-10-16 item 3 fix C (todo 21c11618): two IDENTICAL bodies
      // inside one coalesced envelope (Schooltime's 02:13Z report-up arrived
      // twice in ONE "[N agent messages arrived…]" batch; a busy-batch showed
      // the same message twice) — collapse byte-identical bodies into ONE with
      // an ×N marker so the woken supervisor reads one ask, not N copies of it.
      // Window = the batch itself (bounded by coalescing); kill switch
      // CHAT_AGENT_BATCH_DEDUPE_DISABLED=1. Fail-open: any error keeps every body.
      const dedupeOn = process.env.CHAT_AGENT_BATCH_DEDUPE_DISABLED !== '1';
      const bodyList: Array<{ body: string; note: string; src?: string; count: number }> = [];
      for (let i = 0; i < batchRows.length; i++) {
        const body = String(batchRows[i].content ?? '').trim();
        const note = supersededNotes[i] ? `${supersededNotes[i]}\n` : '';
        const src = batchOrigins[i]?.sourceChatId;
        const prev = dedupeOn ? bodyList.find((b) => b.body === body && b.src === src) : undefined;
        if (prev) {
          prev.count += 1;
          continue;
        }
        bodyList.push({ body, note, src, count: 1 });
      }
      const dedupedRows = bodyList.reduce((a, b) => a + b.count, 0) - bodyList.length;
      if (dedupedRows > 0) {
        logger.info(`chat-agent: coalesced batch for ${chatId.slice(0, 8)} collapsed ${dedupedRows} identical body(ies) (audit 2026-10-16 21c11618 fix C)`, { source: 'chat-agent' });
        try {
          const { recordLoopMetric } = await import('../platform/loop-metrics.service');
          recordLoopMetric({ kind: 'chat_agent_batch_dedupe', sessionId: chatId, value: dedupedRows, meta: { batchRows: batchRows.length, kept: bodyList.length } });
        } catch { /* telemetry never blocks the batch */ }
      }
      const bodies = bodyList.map((b) => {
        const dupTag = b.count > 1 ? `[same message delivered ${b.count}× — one copy shown]\n` : '';
        const body = b.body;
        if (body.startsWith(AGENT_HDR)) return `${b.note}${dupTag}${body}`;
        return `${b.note}${dupTag}${b.src ? `[queued agent message from chat ${String(b.src).slice(0, 8)} — another Digby agent, NOT the owner]\n` : ''}${body}`;
      });
      message = `[${batchRows.length} agent messages arrived while this chat was busy — coalesced into ONE turn. Act on asks and state changes; a status-only report from a project supervisor needs no answer — do not narrate it. Owner directives in this transcript govern over all of them.]\n\n${bodies.join('\n\n— — —\n\n')}`;
    } else if (supersededNotes[0]) {
      // A single queued agent row carries the same staleness risk (it waited
      // in the queue too) — annotate it identically, without the digest wrapper.
      message = `${supersededNotes[0]}\n${message}`;
    }
    let userImages: ChatAgentRunArgs['userImages'];
    let documentText: string | undefined;
    let attachmentMeta: ChatAgentRunArgs['attachmentMeta'];
    const queuedUploadIds = Array.isArray(pending.uploadIds)
      ? (pending.uploadIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
    if (queuedUploadIds.length) {
      const uploadMod = await import('../upload.controller');
      const { loadAttachment, combineAttachments } = uploadMod;
      const { mapAttachmentForAgent } = await import('./chat-gate');
      const loaded = await Promise.all(queuedUploadIds.map(async (id) => {
        let a = await loadAttachment(id);
        if (!a && typeof prisma.chatFile?.findFirst === 'function') {
          // Redis staging blob evicted/expired — recover durably from ChatFile
          // (persisted when the message was enqueued) and re-extract text for
          // PDF/DOCX/XLSX/PPTX/ZIP/text so queued docs are never silently dropped
          // (Wave 9A P1 #7). If extraction yields empty/fails on a non-image doc,
          // leave `a = null` so it is honestly counted in `expired`.
          const cf = await prisma.chatFile.findFirst({
            where: { chatId, uploadId: id },
            select: { filename: true, mimeType: true, data: true },
          }).catch(() => null);
          if (cf && cf.data) {
            const buf = Buffer.from(cf.data);
            if (buf.length > 0) {
              const rawMime = String(cf.mimeType || 'application/octet-stream');
              const mime = typeof uploadMod.resolveUploadMime === 'function'
                ? uploadMod.resolveUploadMime(cf.filename, rawMime, buf)
                : rawMime.split(';')[0].trim().toLowerCase();
              const ext = String(cf.filename || '').split('.').pop()?.toLowerCase() || '';
              if (mime.startsWith('image/')) {
                a = { type: 'image', filename: cf.filename, mimeType: mime, base64: buf.toString('base64') };
              } else if (mime.startsWith('audio/')) {
                a = { type: 'audio', filename: cf.filename, mimeType: mime, base64: buf.toString('base64') };
              } else if (mime === 'application/pdf' || ext === 'pdf') {
                const { extractPdfUploadText } = await import('../text-extract');
                const extractedText = (await extractPdfUploadText(buf, cf.filename)).slice(0, 50_000).trim();
                if (extractedText) {
                  a = { type: 'pdf', filename: cf.filename, mimeType: 'application/pdf', base64: buf.toString('base64'), extractedText, uploadId: id };
                }
              } else if (
                mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                || ext === 'docx'
              ) {
                const { extractDocxText } = await import('../text-extract');
                const extractedText = (await extractDocxText(buf)).slice(0, 50_000).trim();
                if (extractedText && !extractedText.startsWith('[DOCX text extraction failed]')) {
                  a = { type: 'document', filename: cf.filename, mimeType: mime, base64: buf.toString('base64'), extractedText };
                }
              } else if (
                mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
                || ext === 'pptx'
              ) {
                const { extractPptxText } = await import('../text-extract');
                const extractedText = (await extractPptxText(buf)).slice(0, 50_000).trim();
                if (extractedText && !extractedText.startsWith('[PPTX text extraction failed]')) {
                  a = { type: 'document', filename: cf.filename, mimeType: mime, base64: buf.toString('base64'), extractedText };
                }
              } else if (
                mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                || mime === 'application/vnd.ms-excel'
                || ext === 'xlsx'
                || ext === 'xls'
              ) {
                const { extractXlsxText } = await import('../text-extract');
                const extractedText = (await extractXlsxText(buf)).slice(0, 20_000).trim();
                if (extractedText && !extractedText.startsWith('[XLSX:')) {
                  a = { type: 'document', filename: cf.filename, mimeType: mime, base64: buf.toString('base64'), extractedText };
                }
              } else if (
                mime === 'application/zip'
                || mime === 'application/x-zip-compressed'
                || mime === 'multipart/x-zip'
                || ext === 'zip'
              ) {
                try {
                  const { validateAndSanitizeZipArchiveAsync, ARCHIVE_MIME } = await import('../archive-upload.service');
                  const validated = await validateAndSanitizeZipArchiveAsync(buf, cf.filename);
                  if (validated.contextText && validated.contextText.trim()) {
                    a = {
                      type: 'document',
                      filename: validated.filename,
                      mimeType: ARCHIVE_MIME,
                      base64: validated.cleanZip.toString('base64'),
                      extractedText: validated.contextText,
                    };
                  }
                } catch {
                  a = null;
                }
              } else if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
                const { extractPlainText } = await import('../text-extract');
                const extractedText = extractPlainText(buf).slice(0, 50_000).trim();
                if (extractedText) {
                  a = { type: 'document', filename: cf.filename, mimeType: mime, base64: buf.toString('base64'), extractedText };
                }
              }
            }
          }
        }
        return { id, a };
      }));
      const resolvedPairs = loaded.filter((l): l is { id: string; a: NonNullable<(typeof loaded)[number]['a']> } => l.a !== null);
      const resolved = resolvedPairs.map((l) => l.a);
      const expired = loaded.length - resolved.length;
      // Persistent chat files (2026-08-25): durable copy of every resolved
      // staged upload. Usually a no-op (the original send persisted at its own
      // consumption — the unique (uploadId, chatId) key dedupes); this is the
      // safety net for queued rows whose blobs survived to drain. Authored by
      // pending.userId (the actual uploader — the drain runs under the
      // finishing run's userId). Fire-and-forget: never blocks the drain.
      if (resolved.length) {
        void import('../chat-files.service')
          .then((m) => m.persistChatUploads({
            chatId,
            userId: pending.userId || userId,
            loaded: resolvedPairs.map((l) => ({ id: l.id, attachment: l.a })),
          }))
          .catch(() => {});
      }
      if (resolved.length) {
        // Chips carry the staged uploadId (ticket c6e8edda): getChatById
        // resolves it against the durable ChatFile row at read time so the
        // transcript can render image chips INLINE (fileId → authed byte route).
        attachmentMeta = resolvedPairs.map((l) => ({ filename: l.a.filename, type: l.a.type, uploadId: l.id }));
        const combined = combineAttachments(resolved);
        if (combined && resolvedPairs.length === 1 && !combined.uploadId) {
          combined.uploadId = resolvedPairs[0].id;
        }
        const mapped = mapAttachmentForAgent(combined);
        if (mapped.userImages?.length) userImages = mapped.userImages;
        if (mapped.documentText) documentText = mapped.documentText;
      }
      if (expired > 0) {
        message = `${message ? `${message}\n\n` : ''}[${expired} attachment(s) expired before this queued message ran — please re-send ${expired === 1 ? 'it' : 'them'}.]`;
      }
      if (!message.trim() && (userImages?.length || documentText)) {
        message = '[Sent with attachment(s) while the chat was busy]';
      }
    }
    // RUN-START BOUND (MERGE-1 kill-window fix, 2026-11-05 rework). The only
    // cycle this bounds is the no-progress one: a run STARTED, its persist
    // failed, the row stayed queued, and the finished run's finally re-drains
    // it. Counting here — not at drain entry — is what keeps the DROP paths
    // free: a superseded / cancel-class / ack-only row terminates WITHOUT
    // starting a run, so it never consumes budget and can always be dropped.
    // Past MAX_DRAIN_ATTEMPTS the row is left QUEUED under an ESCALATING
    // cooldown (the periodic sweep retries it; nothing is ever dropped).
    //
    // LOUDNESS (ticket a9f1f326, 2026-11-10): both lines below used to fire at
    // warn on EVERY cycle, which is what the hourly log-signal sweep filed —
    // ONE poisoned row (cmw9qxzf5000101mee7cvseo3, chat 1519e0ee) produced 64
    // warn rows in 24 h. The condition is real and must stay visible, but it is
    // LEVEL-triggered: announce the FIRST trip once (warn), then record the
    // steady state at info so a row that can never be delivered stops looking
    // like a recurring incident while remaining fully queryable and diagnosable.
    // tripDrainCooldown now escalates the window (60 s → 2 m → … → 30 m cap),
    // so even the info steady-state line decays to ~1 per 30 min.
    if (isDrainCoolingDown(pending.id)) {
      logger.info(`chat-agent: queue row ${pending.id} for ${chatId} is cooling down after exhausting its immediate-delivery budget — left queued for the next sweep`, { source: 'chat-agent' });
      return false;
    }
    const deliverAttempts = await noteDrainAttempt(pending.id);
    if (deliverAttempts > MAX_DRAIN_ATTEMPTS) {
      const trip = await tripDrainCooldown(pending.id);
      const line = `chat-agent: queue row ${pending.id} for ${chatId} exceeded ${MAX_DRAIN_ATTEMPTS} immediate deliveries — cooling down for ${Math.round(trip.cooldownMs / 1000)}s instead of re-arming, left queued for the next sweep (consecutive trip ${trip.trips})`;
      if (trip.announce) logger.warn(line, { source: 'chat-agent' });
      else logger.info(line, { source: 'chat-agent' });
      return false;
    }
    const key = await startDetachedChatRun({
      userId,
      chatId,
      message,
      // A queued row carries the level its send RESOLVED (platform.service routes
      // 'auto' before enqueueing); a defensive stored 'auto' here is the L2
      // preset fallback (types.ts storedModeToPreset, 2026-09-26).
      mode: (QUEUED_RUN_MODES.has(pending.mode || '') ? pending.mode! : storedModeToPreset(pending.mode)) as ChatAgentRunArgs['mode'],
      ...(userImages?.length ? { userImages } : {}),
      ...(documentText ? { documentText } : {}),
      ...(attachmentMeta?.length ? { attachmentMeta } : {}),
      // A drained WEBHOOK send is still a machine wake: pin titling exactly as
      // the immediate-start path does (platform.service) — the stash kind wins,
      // the row's source column is the fallback when the stash expired. A
      // drained SCHEDULE firing (3405e332) gets the same machine-wake frame it
      // would have had on the direct fire path (schedule.service.ts passes
      // machineWake:true) — otherwise a queued one-shot would run as an
      // interactive human turn.
      // A queued TURN CONTINUATION (cohesive-chat wave 2026-09-28) is a
      // machine run of the same chat WITHOUT the wake frame: no freshness
      // preamble / supervisor state, the stash rides as args.continuation
      // (resolved above — from the Redis stash, else rebuilt from the marker).
      ...((origin?.kind ?? pending.source) === 'webhook' || ((origin?.kind ?? pending.source) === 'schedule' && !continuation) ? { machineWake: true } : {}),
      ...(continuation ? { continuation } : {}),
      // Origin preservation (audit p10): the stash (agent sends) also carries
      // sourceChatId + wake-depth; the pending row's source column carries the
      // KIND even when the stash is absent, so a drained send keeps the same
      // provenance it would have had if the chat had been idle on arrival.
      messageOrigin: (origin ? origin.kind : pending.source === 'agent' ? 'agent' : pending.source === 'webhook' ? 'webhook' : pending.source === 'schedule' ? 'schedule' : 'user') as 'agent' | 'webhook' | 'schedule' | 'user',
      ...(origin?.sourceChatId ? { originSourceChatId: origin.sourceChatId } : {}),
      // Owner-armed queue-drain parity (ticket 6ef770a1): a queued ONE-SHOT
      // firing of an owner-armed schedule (promptSetBy 'user', stashed at
      // enqueue as PendingSendOrigin.ownerArmed) keeps the EXPANDED render
      // it would have had on the direct fire path — otherwise the same
      // digest would render collapsed merely because the chat was busy.
      // Stash-less (Redis hiccup) degrades to unmarked, never blocks.
      ...(origin?.kind === 'schedule' && origin.ownerArmed ? { scheduleOwnerArmed: true } : {}),
      // One-shot chain provenance (finding B1): a drained queued firing keeps
      // the schedule id it was enqueued with, so its own-chat re-arms still
      // stamp their chain link exactly like the direct fire path.
      ...(origin?.kind === 'schedule' && origin.scheduleId ? { firedByScheduleId: origin.scheduleId } : {}),
      // Author attribution (f89d1213): the drain runs under the FINISHING
      // run's userId, but the row remembers who actually enqueued — thread it
      // so a teammate's queued message never persists stamped as the drainer.
      ...(pending.userId ? { authorUserId: pending.userId } : {}),
      // N6: the drain_triage shadow stash rides to this run's finalize label.
      ...(drainStash ? { decision: drainStash } : {}),
      // MERGE-1 cutover kill-window fix (2026-11-05): the queued rows this turn
      // CARRIES ride to the run, which consumes them in the same transaction as
      // its transcript row. Never deleted here — see the block below.
      drainedPendingIds: batchRows.map((r) => r.id),
      // Safe upload cleanup: Redis blobs are only cleared AFTER the drained
      // user row has durably committed in startDetachedChatRun / runChatAgentTurn.
      ...(queuedUploadIds.length ? { queuedUploadIdsToConsume: queuedUploadIds } : {}),
    });
    if (!key) {
      // Wave 9A P0 #2: if startDetachedChatRun aborted cleanly because the
      // peeked pending row was cancelled/consumed concurrently, immediately
      // re-peek the next live row (bounded) instead of stranding Q2.
      if (consumeCancelledPreDrainChat(chatId) && _repeekDepth < 5) {
        return drainChatQueue(chatId, userId, _repeekDepth + 1);
      }
      // lost the start race — the winner's finally retries this row (and re-asks); close this ask unlabelled so it still pairs.
      // NOTE (2026-11-05): a lost start race deliberately KEEPS its attempt.
      // Refunding it was tried and reverted — a refund makes the bound
      // unreachable (charge 1, refund, charge 1 …), which reproduces the very
      // hot no-progress retry this bound exists to stop. Charging a rare lost
      // race one slot is the safe side of that trade.
      if (turnNoopStash) { const tn = await import('../platform/supervisor-turn-noop').catch(() => null); tn?.closeUnstartedTurnNoop(turnNoopStash, chatId, 'lost start race'); }
      return false;
    }
    const maxDepth = Math.max(0, ...batchOrigins.map((o) => Number(o?.depth ?? 0) || 0));
    if (maxDepth > 0) {
      // Depth propagation through the queued hop (hooks.service ladder). The
      // stamp lands long before the just-started run's finalize reads it. A
      // coalesced batch stamps the DEEPEST sender's depth.
      await import('../platform/hooks.service')
        .then((m) => m.stampHookDepth(chatId, maxDepth))
        .catch(() => {});
    }
    // MERGE-1 cutover kill-window fix (2026-11-05): the drained rows are NOT
    // deleted here any more — see `drainedPendingIds` on startDetachedChatRun
    // above. The run consumes them in the SAME transaction that persists its
    // transcript row, which is the only ordering where a cutover kill can
    // neither duplicate the message nor lose it.
    logger.info(`chat-agent: drained ${batchRows.length > 1 ? `${batchRows.length} coalesced agent messages` : `queued message ${pending.id} (source=${pending.source})`} into a new run for ${chatId}`, { source: 'chat-agent' });
    return true;
  } catch (err: any) {
    logger.warn(`chat-agent: queue drain failed for ${chatId}: ${err?.message ?? err}`, { source: 'chat-agent' });
    return false;
  }
}

// ── F1: user messages preempt REPLAYABLE machine runs (owner incident 2026-09-04,
// supervisor chat c0e22e36 — the owner's question sat 12 minutes behind machine
// traffic while the UI said "Idle") ─────────────────────────────────────────────

/** Bounded wait for the preempted run's graceful teardown before the caller
 *  falls back to queue-with-priority (F2 is the delivery guarantee). */
const PREEMPT_WAIT_MS = 5_000;
const PREEMPT_POLL_MS = 250;

/**
 * Request cancellation of the chat's ACTIVE run IFF it is machine-triggered
 * (machineWake / schedule / hook / agent / webhook — the Redis claim carries
 * the marker), then wait a bounded ~5s for the slot to free.
 *
 * PLAIN-CHAT LANE ONLY, by construction:
 *   - the machine marker lives on the plain-chat liveness claim — coding runs
 *     never claim it, so they can never test machine-triggered here;
 *   - the local cancel targets ONLY the `chat:<id>` run key (never the bare
 *     coding session key);
 *   - the cross-process stop flag is polled ONLY by the plain-chat run
 *     heartbeat (startDetachedChatRun) — the coding lane's Redis cancel is a
 *     different channel entirely.
 * A USER-triggered run is NEVER cancelled: the gate is the explicit `:machine`
 * claim marker, and every degraded read (Redis hiccup, absent key) answers
 * false — fail-safe toward not preempting.
 *
 * Cancellation is BEST-EFFORT (the loop applies it between steps; a run that
 * is mid-finalize completes its persistence untouched) — the caller must treat
 * `freed:false` as "queue with priority" (F2), never as an error. Machine work
 * is replayable by design: its schedule/hook re-fires, and the orphan sweeper
 * re-fires dead machine turns (bb2eca92), so a cancelled wake is never lost
 * product state.
 *
 * Returns { preempted, freed }: preempted = a machine run was found and its
 * cancellation requested; freed = the chat went idle within the bounded wait
 * (the caller may start the user's run immediately).
 */
export async function preemptMachineRunForUserMessage(
  chatId: string,
  opts: { waitMs?: number } = {},
): Promise<{ preempted: boolean; freed: boolean }> {
  try {
    if (!(await isChatRunMachineTriggered(chatId))) return { preempted: false, freed: false };
    // Ticket a5b36dc6 — the IN-FLIGHT checkpoint stamps HERE, at the single
    // choke point every preempt route shares (REST sendChatMessage AND the
    // SSE stream controller): the interrupted run's side-effecting calls may
    // never settle (journal rows stay pending/unknown — the effects may still
    // land), and without the marker the next turn answers "from earlier
    // context" and retracts claims. Supervisor-class chats only (the state
    // service checks); never throws; kill switch
    // SUPERVISOR_INFLIGHT_PREEMPT_DISABLED=1. BOUNDED (250 ms) rather than
    // fire-and-forget so the user's own run — the turn most likely to ask
    // "did my thing go out?" — starts only after the marker write has either
    // landed or definitively not (a slow write must not delay the preempt;
    // a missed stamp still renders on later wakes within the 2 h window).
    let stampTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      markPreemptedInflight(chatId).finally(() => { if (stampTimer !== undefined) clearTimeout(stampTimer); }),
      new Promise<void>((r) => { stampTimer = setTimeout(r, 250); }),
    ]).catch(() => { /* fail-open — the preempt proceeds regardless */ });
    // build 2026-10-08 A1: an answer-first follow-through round cancelled HERE re-queues after the owner's turn (a Stop never marks).
    await markChatRunPreempted(chatId);
    const key = chatRunKey(chatId);
    const local = isRunActive(key);
    if (local) {
      // Same-process: apply the stop endpoint's exact local semantics — cancel
      // the loop AND release any parked ask_user wait so teardown is prompt.
      cancelRun(key);
      const { resolvePendingForSession } = await import('../coding/question-registry');
      resolvePendingForSession(chatId);
    }
    // Cross-process: the owning instance's run heartbeat polls this flag (it
    // cancels + releases parked waits there). Harmless when the run was local
    // (the next claim clears any leftover).
    await requestChatRunStop(chatId);
    // Withdraw-if-raced: if the machine run ended between the marker read and
    // the stop write, the flag would target the NEXT run — which may be the
    // user's own drained message. Still machine-marked (or re-marked by
    // another machine drain — also a legitimate preemption target) → keep it.
    if (!(await isChatRunMachineTriggered(chatId))) {
      await clearChatRunStopRequest(chatId);
    }
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.CHAT_PREEMPTION,
      sessionId: chatId,
      // No model context here (the preempted run belongs to another turn) —
      // stamp what IS known: the lane, and that a USER message preempted.
      stamp: { profile: 'chat', triggerKind: 'user' },
      meta: { local },
    });
    // Preempted-wake redelivery (spark B21): the machine run being cancelled
    // consumed hook events ('delivered') that it will never act on — requeue
    // them ONCE so the wake re-lands after the user's turn (schedule firings
    // need no analogue: the cadence re-fires on its own). Fire-and-forget;
    // the once-guard lives in the payload (preemptRequeued).
    void import('../platform/hooks.service')
      .then((m) => m.requeuePreemptedHookEvents(chatId))
      .catch(() => {});
    logger.info(`chat-agent: user message preempting machine run in ${chatId} (local=${local})`, { source: 'chat-agent' });
    const deadline = Date.now() + (opts.waitMs ?? PREEMPT_WAIT_MS);
    while (Date.now() < deadline) {
      if (!(await isChatBusy(chatId))) return { preempted: true, freed: true };
      await new Promise((r) => setTimeout(r, PREEMPT_POLL_MS));
    }
    return { preempted: true, freed: !(await isChatBusy(chatId)) };
  } catch (err: any) {
    logger.warn(`chat-agent: preemption attempt failed for ${chatId} (queue-with-priority covers delivery): ${err?.message ?? err}`, { source: 'chat-agent' });
    return { preempted: false, freed: false };
  }
}

/**
 * F2(b) enqueue-side immediate-drain nudge: fire-and-forget drain attempts
 * shortly after a message is queued. Closes the enqueue-vs-finalize race the
 * 2026-09-04 incident exposed — the owner's message was enqueued moments after
 * a machine run's finally had ALREADY drained (the busy check saw the dying
 * run), so nothing delivered it until the sweep's 5-min-grace tick. Each
 * attempt is drainChatQueue itself: cross-instance-safe (its own isChatBusy
 * check + startDetachedChatRun's atomic Redis claim — the same guarantees the
 * sweep relies on) and a harmless no-op when the chat is busy or the queue is
 * empty. The run-finalize drain stays the primary path; the 60s sweep stays
 * the backstop.
 */
export function nudgeQueueDrainSoon(chatId: string, userId: string, delaysMs: number[] = [1_500, 8_000]): void {
  for (const delay of delaysMs) {
    const t = setTimeout(() => {
      void drainChatQueue(chatId, userId).catch(() => {});
    }, delay);
    t.unref?.();
  }
}
