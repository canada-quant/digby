/**
 * ChatAgentRunArgs — the input contract of one chat-agent turn. Split out of chat-agent.service.ts
 * (SEC-10, 2026-11-20; a pure move). chat-agent.service.ts re-exports it; import from there.
 */

import type { ChatImage } from '../coding/chat-images';
import { LegacySend } from './sse-adapter';
import { type ChatRerun } from './chat-rerun'; // CHAT-2 regenerate / edit-and-resend
// Turn continuation + the task-card contract (cohesive-chat wave 2026-09-28).
import { type ContinuationRun } from './turn-continuation';
import { type DeployResumeBrief } from './deploy-resume-brief';
import { type TurnPlan } from '../platform/turn-plan';
// WI-C (2026-09-25): type-only — the outcome label itself is a dynamic import at finalize.
import { type DecisionStash } from '../platform/decision-gate';
import { type NextRung } from './compute-policy-wiring';

export interface ChatAgentRunArgs {
  /** Ghost mode (owner 2026-10-22): per-send ghost opt-in — the GUEST toggle
   *  (guests have no chat row). For a chat with a row the stored flag wins. */
  ghost?: boolean,
  /**
   * Decision-outcome label (WI-C, 2026-09-25): the shadow decision-gate stash
   * (wake_triage for a hook wake, delta_material for a delta-gate firing,
   * drain_triage for a drained agent-message batch — N6, 2026-09-25) this
   * machine run's finalize labels from what the run did — set ONLY by
   * fireScheduleTarget and drainChatQueue; never by the interactive path.
   */
  decision?: DecisionStash | null;
  /** null for anonymous users — prisma writes + memory are guarded on presence. */
  userId: string | null;
  /** null for anonymous users (and as a fallback when chat auto-create failed). */
  chatId: string | null;
  /** Anonymous session id (cm_session cookie) — context + history when userId is null. */
  sessionId?: string | null;
  message: string;
  mode: 'single_thinking' | 'thinking' | 'deep_research' | 'deep_research_all';
  /** Pre-fetched integration data (integration-context.ts) → system prompt. */
  additionalContext?: string;
  /** Paired + online Mac bridge agent — runs the post-answer iMessage draft classifier. */
  imessagePairedAgentId?: string | null;
  /** Validated image attachments for the CURRENT user turn (forces a vision orchestrator). */
  userImages?: ChatImage[];
  /** Extracted document/PDF text block appended to the agent's user message. */
  documentText?: string;
  /**
   * Attachment summary for the persisted user row's metadata.attachments
   * (filename + type + the staged uploadId — never base64) so transcripts can
   * render the file chips after a reload. The uploadId (ticket c6e8edda) is
   * the join key to the durable ChatFile row persisted at consumption:
   * getChatById resolves chips → fileId at read time so image chips render
   * inline. Set by callers that resolved uploads (the SSE stream path, the
   * fleet supervisor send, the busy-queue drain); chips from older rows have
   * no uploadId and keep rendering as plain filename chips.
   */
  attachmentMeta?: Array<{ filename: string; type: string; uploadId?: string }>;
  /**
   * Set ONLY for runs triggered by a REAL user message (UI stream, REST
   * send, or a user-confirmed send_chat_message): the request-arrival time.
   * The run's confirmation anchor (platform/pending-confirmations.ts) is the
   * persisted user row's createdAt, falling back to this value. Machine
   * triggers (schedule firings) MUST leave it undefined — those runs can
   * register pending confirmations but can never confirm them.
   */
  userTurnAt?: Date;
  /**
   * Fleet origin marking (Management): who/what this run's message is from.
   *   - 'user'     — a real human turn (REST send, UI stream, fleet queue drain).
   *   - 'schedule' — a ChatSchedule firing (machine wake).
   *   - 'hook'     — an event-hook wake delivery (hooks.service outbox — NOT a
   *                  schedule; audit p10: hook wakes used to be mis-stamped
   *                  'schedule', sending overnight-run investigations to the
   *                  wrong subsystem).
   *   - 'agent'    — another chat's agent (in-loop send_chat_message tool).
   * Persisted as metadata.origin (+ metadata.sourceChatId for 'agent') on BOTH
   * the user row and the assistant reply, so the fleet views can tell machine
   * noise apart from the interactive thread. Undefined = legacy/unmarked.
   */
  messageOrigin?: 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';
  /** For messageOrigin 'agent': the SENDING chat's id (the run's own session). */
  originSourceChatId?: string;
  /**
   * Owner-dispatch (2026-10-01): set ONLY by platform sendChatMessage for an
   * owner-dispatch-eligible agent send that STARTS this run (never the queue
   * drain). With messageOrigin 'agent' + userTurnAt the run is NOT
   * machine-triggered (machineOriginRun / isOwnerDispatchRun); the persisted
   * rows keep metadata.origin 'agent'.
   */
  ownerDispatch?: boolean;
  /**
   * Owner-armed schedule firing (ticket 6ef770a1): set ONLY when
   * messageOrigin 'schedule' AND the firing schedule row's promptSetBy ===
   * 'user' — the owner armed the digest from a real user turn
   * (schedule_message), so the fired content is DELIVERED CONTENT, not
   * internal wake noise. Persists metadata.scheduleOwnerArmed:true on the
   * user row, which the frontend machine-turn grouping reads off the group's
   * ANCHOR row to render the whole machine turn EXPANDED with a "requested"
   * marker. ALSO stamps metadata.kind 'owner_digest' (OWNER_DIGEST_KIND) on
   * the run's ASSISTANT row (ticket 77c3a7e9) so the digest ANSWER renders as
   * a normal visible assistant bubble, not accordion chrome. Legacy NULL
   * promptSetBy and machine/system rows never set it — they render collapsed
   * exactly as today. The busy-queue drain re-threads it from the Redis
   * origin stash (PendingSendOrigin.ownerArmed).
   */
  scheduleOwnerArmed?: boolean;
  /**
   * One-shot CHAIN provenance (finding B1, 2026-09-27): the coding_schedules
   * row whose firing started this run — set by fireScheduleTarget (origin
   * 'schedule') and the busy-queue drain (PendingSendOrigin.scheduleId);
   * threaded into the agent loop's ToolContext so the run's own-chat `once`
   * re-arms stamp chainedFromScheduleId (schedule-once-chain.ts).
   */
  firedByScheduleId?: string;
  /**
   * Child→parent result-hook wake (ticket 56d6b204): set ONLY when
   * messageOrigin 'hook' AND the delivering hook is the auto-wired
   * sub-session result path (isChildResultTemplate — hooks.service
   * deliverHookGroup). The spawn that requested this session is waiting on
   * its verdict, so the wake turn is DELIVERED CONTENT, not internal wake
   * noise. Persists metadata.childResult:true on the user row, which the
   * frontend machine-turn grouping reads off the group's ANCHOR row to render
   * the whole machine turn EXPANDED with a "results" marker — the 2026-09-25
   * incident (chat 6e36c834): the sub-session's completed DB-audit work was
   * folded behind a collapsed machine accordion the owner never opened.
   * Guarded at the compose on origin 'hook' exactly like the schedule guard
   * above: a stray flag on any other origin must never stamp.
   */
  childResult?: boolean;
  /**
   * Owner-ask wake (fixer 2026-09-27, finding upward-chatter-1): set ONLY by
   * hooks.service (via fireScheduleTarget) when messageOrigin 'hook' AND the
   * delivered rows carry payload.kind 'owner_ask_unanswered' — the [OWNER ASK
   * UNANSWERED] re-wake (platform/owner-asks.ts) or the [FOLLOW-THROUGH] nudge
   * (fleet/follow-through.service.ts). The owner crossmodel_messages row ids
   * those wakes were raised for. Effects at finalize: a REAL reply (not an
   * envelope, not a 'WAKE: no-op' close) closes each ask via closeAskOnReply
   * (source 'machine_wake') and stamps metadata.ownerAskReply:true on the
   * reply row (fleet/supervisor-reply-row accepts it as the supervisor's
   * answer); the wake user row is stamped ownerAskReply:true at persist so the
   * frontend grouping mounts the turn EXPANDED (the answer must not fold behind
   * the machine accordion). Guarded on origin 'hook' exactly like childResult.
   */
  ownerAskMessageIds?: string[];
  /**
   * Shared-project author attribution (ticket f89d1213): the account that
   * actually WROTE this message, when it differs from the run's identity.
   * The busy-queue drain runs under the FINISHING run's userId (memory/
   * integrations scope stays untouched), but the pending row remembers who
   * enqueued — the drain threads that here so the persisted user row's
   * metadata.authorId names the real sender. Defaults to userId. Only
   * human-origin rows (messageOrigin absent or 'user') are stamped.
   */
  authorUserId?: string;
  /**
   * MERGE-1 cutover kill-window fix (2026-11-05) — the `pending_chat_messages`
   * rows whose CONTENT this run carries. drainChatQueue no longer deletes them
   * right after the claim; it threads their ids here so the run's own user-row
   * persist consumes them in ONE transaction with the transcript write
   * (message-queue.service createMessagesConsumingPending). That closes both
   * halves of the handover window: a kill before the commit leaves the row
   * queued for redelivery (no loss), a kill after it leaves both effects
   * exactly once (no duplication). Absent = not a queue drain.
   */
  drainedPendingIds?: string[];
  /** Per-row payload for a multi-row coalesced batch so atomic claim-time
   *  partial cancellation rebuilds the prompt/attachments strictly from the
   *  surviving claimed row ids (never persisting or executing a cancelled row). */
  drainedBatchItems?: import('./message-queue.service').CoalescedBatchItem[];
  /** Staged upload ids from drainChatQueue — deleted from Redis only after the
   *  drained user row durably commits (never before persist succeeds). */
  queuedUploadIdsToConsume?: string[];
  send: LegacySend;
  isCancelled?: () => boolean;
  /**
   * P4 Auto router: when the message arrived as mode='auto', the heuristic
   * router's decision. Emitted as a 'routing' SSE event right after 'init'
   * and persisted into the assistant message metadata so the transcript can
   * show which level Auto picked. `mode` above is already the RESOLVED level.
   */
  routing?: {
    level: string; reason: string; suggestCode: boolean;
    /** Patience plan 1a (2026-09-25): code-selected reason, judge, allowance clamp, the client's requested mode / modeSource. */
    reasonKey?: string; source?: string; clamped?: string; requestedMode?: string; modeSource?: string; confidence?: number; backend?: string;
  };
  /**
   * Patience plan 1a (2026-09-25): how this turn's level was chosen —
   * 'auto_heuristic' | 'auto_decision' (an Auto send), 'user_picked' |
   * 'user_default' | 'user_explicit' (an explicit level, by the client's
   * modeSource), 'machine'. Persisted as metadata.routingSource on the
   * assistant row and stamped (with `mode`) on the turn's run_spend /
   * chat_search_usage rows so cost per level reads without joins.
   */
  routingSource?: string;
  /** The human channel a CHATLESS send came from (audit 2026-09-26 routing-unify-6): 'telegram' stamps the compute_policy segment — never derived from the sessionId prefix. */
  channel?: 'telegram';
  /**
   * Machine-triggered run (schedule firing / hook wake via fireScheduleTarget —
   * never user messages, never queue drains). Effects (postmortem 2026-08-11,
   * docs/ONE_SESSION_PLATFORM.md Part 2-P1):
   *  1. the freshness preamble is prepended to the prompt (machine-wake.ts);
   *  2. the L2 cross-checker is skipped (a checker draft on an event digest is
   *     pure noise — the supervisor litigated it in every note; and since
   *     owner 2026-09-03 the peer checker is a full agentic run, so skipping
   *     it on wakes is also a hard cost gate);
   *  3. history slice deepens 8 → 24 (machine runs aren't latency-bound).
   *  (The old forced B1 SERP skip is moot — the forced search was removed for
   *  ALL lanes on 2026-09-03; every run keeps its on-demand web tools.)
   */
  machineWake?: boolean;
  /**
   * DEPLOY-INTERRUPT SOFT CHECKPOINT (mishap ticket 5ba5f03e): set ONLY by the
   * orphan-recovery re-fire paths when the previous attempt of THIS turn died
   * to a deploy mid-run. The SIGTERM ritual's receipt-backed harvest of what
   * the dead attempt ALREADY executed — rendered into the context (the
   * additionalContext seam) so the re-fired turn CONTINUES the work instead of
   * repeating completed side effects (the from-scratch re-run double-sent
   * messages / double-wrote lane ledgers). Absent on every normal send.
   */
  resumeBrief?: DeployResumeBrief;
  /**
   * ORPHAN-RECOVERY machine re-fire (ticket bb2eca92): the PRE-PREAMBLE
   * message of a machineWake run, captured by startDetachedChatRun right
   * before it prepends machineWakePreamble, and persisted as
   * metadata.machineMessage on the user row. The orphan sweeper re-fires a
   * dead machineWake turn from THIS clean copy with machineWake:true — a
   * fresh preamble + supervisor state block + clock get re-baked here, so
   * nothing doubles and no machine traffic runs down the interactive path.
   * Never set by callers; startDetachedChatRun stamps it internally.
   */
  machineWakeOriginalMessage?: string;
  /**
   * audit 2026-10-08 W6-1: when this supervisor MACHINE wake's prompt carries
   * the [SINCE YOUR LAST WAKE] ledger diff, the ISO time it was read. Set ONLY
   * by startDetachedChatRun. It (a) trims the wake's transcript history to its
   * last few own notes + owner-typed rows (the diff replaces the 24-message
   * replay) and (b) becomes the supervisor's next high-water mark at finalize.
   */
  wakeLedgerAt?: string;
  /**
   * ORPHAN-RECOVERY re-fire (ticket 68bc5aec): set ONLY by the chat-orphan
   * sweeper (chat-agent/orphan-recovery.ts) when re-firing a user row whose
   * original run DIED mid-flight (deploy/restart) after persisting the row.
   * The value is that row's id. Effects — every message-driven side effect in
   * this function was audited for this path (2026-08-28):
   *  1. HISTORY LOAD: buildChatQueryContext excludes this message id (threaded
   *     to context.service loadChatContext + getEnrichedContext) — the row is
   *     ALREADY persisted, so loading it would show the model the current
   *     question twice (the 2026-07-14 "models saw it twice" regression the
   *     load-before-persist ordering fixed).
   *  2. USER-ROW PERSIST: SKIPPED — the row exists; re-creating it would
   *     double the transcript. The recovery caller threads the row's ORIGINAL
   *     createdAt as userTurnAt, so the confirmation anchor matches the send
   *     the user actually made (pendings live ~14 min and the sweep grace is
   *     30 min, so in practice any pre-orphan pending has expired — the anchor
   *     is for parity, not liveness).
   *  3. TITLING: the titling count (countHumanVisibleMessages) excludes the
   *     orphan row too, so the up-front/repair gates see EXACTLY the prior-turn
   *     count the original send saw — a turn-1 orphan re-fires the up-front
   *     title chain; its CAS staleness guard stands down if the dead run's own
   *     title chain already landed.
   *  4. SUPERVISOR DIRECTIVE CAPTURE: SKIPPED — appendDirective runs right
   *     after the persist in the original run, so the dead run already captured
   *     it (the row's presence proves the persist — and therefore the capture
   *     — happened); appendDirective is NOT idempotent (fresh uuid per call),
   *     so re-capturing would duplicate the directive.
   *  5. CHAT updatedAt BUMP: kept — mirrors the original persist-time bump;
   *     the assistant-persist bumps it again at finalize as usual.
   *  6. MEMORY EXTRACTION (updateContextAsync, finalize): UNCHANGED — it runs
   *     after the assistant persist in program order, so a run that died
   *     before persisting its answer never reached it; no double extraction.
   *  7. SSE/queue/gates (routing event, cross-checkers, action guard /
   *     verifier, iMessage classifier, hook emissions, the finally's queue
   *     drain): UNCHANGED — all derive from the answer produced THIS run.
   *  8. ATTACHMENTS: NOT RECOVERABLE (honest degradation) — the original
   *     send's resolved userImages/documentText lived only in the dead
   *     process's memory (staged blobs expire in ~15 min; the sweep grace is
   *     30), so the recovery re-fires the TEXT content only. The persisted
   *     row's metadata.attachments chips remain on the transcript row.
   *  9. METADATA RECOVERY MARKER: the sweeper's {recovery:{firedAt,by}} stamp
   *     on the row survives untouched — this run never rewrites the user row.
   */
  recoveryForMessageId?: string;
  /**
   * CHAT-2 RERUN (regenerate / edit-and-resend — chat-agent/chat-rerun.ts):
   * set ONLY by streamQuery from a token the message-actions routes minted
   * (the composer's own stream entry point, so every send policy already ran).
   * startDetachedChatRun applies the transcript change UNDER the run claim
   * (applyChatRerunTruncation: the kept user row's later rows deleted, an
   * edit's new text written onto it) and returns null — nothing changed —
   * when the transcript moved since the token was minted. On success the run
   * continues with recoveryForMessageId = rerun.userMessageId: the kept row is
   * never re-persisted and is excluded from the history load (items 1-5 of the
   * recovery contract above apply unchanged).
   */
  rerun?: ChatRerun;
  /**
   * DIG DEEPER escalation (compute policy, 2026-09-26): this run is the NEXT
   * rung on an earlier assistant message of the same chat — `ofMessageId` is
   * that row, `rung` 'verify' (a Level-2-class re-verify with the Double
   * Checker) or 'research' (the council, run INLINE on this same stream —
   * the ordinary deep_research path, because the controller rewrote `mode`;
   * `council:'background'` on the plan is a label no harness path detaches
   * on (only the chip suppressor, the budget flag and telemetry read it), so
   * the run survives a client disconnect, a deploy drain REQUEUES it as an
   * escalation (shutdown-interrupt.ts; only a hard box restart kills it); its
   * result posts as a NEW "Deeper findings" message +
   * notify_user when Telegram is linked).
   * Effects: NO user row is persisted (the question is the original one), the
   * chat is never re-titled, the plan is `escalationPlan(rung)` (source
   * 'escalation'), the assistant row carries metadata.kind 'deeper_findings'
   * + escalationOf, and the ORIGINAL row's metadata.depth.escalations gains
   * the rung so the next tap runs the rung after it (or none).
   */
  escalation?: { ofMessageId: string; rung: NextRung };
  /**
   * TURN CONTINUATION (cohesive-chat wave 2026-09-28; turn-continuation.ts):
   * this run is round N of the harness finishing a HUMAN ask that the
   * previous run handed back mid-task. Set ONLY by drainChatQueue from the
   * queued row's PendingSendOrigin.continuation (messageOrigin 'schedule',
   * never machineWake — no wake preamble, no supervisor state). Effects: NO
   * user row is persisted (the prompt is the harness's), the assistant row
   * carries metadata.kind 'continuation_result' + metadata.continuation and
   * NO machine origin (it renders as a normal bubble — the result the user
   * was promised), and the finalize flips the task card on `ofMessageId`
   * (done / failed / waiting_user) or arms the next round under the cap.
   */
  continuation?: ContinuationRun;
  /**
   * Roster 2026-10-06 A-3 (platform/lane-depth.ts routeResearchLane): the turn plan the CONTROLLER already asked for
   * this send (a research-routing canary / act sender) — the run reuses it instead of asking turn_plan twice. Set only
   * on human, non-escalation sends; absent / null ⇒ the run asks as before.
   */
  turnPlanPrefetched?: TurnPlan | null;
}
