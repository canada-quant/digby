/**
 * TURN-LEVEL WALL CLOCK for ordinary chat turns.
 *
 * WHAT THIS FIXES, stated precisely. `AgentProfile.runDeadlineMs` is per ATTEMPT:
 * the agent loop takes `runStartedAt = Date.now()` at the top of every
 * `runCodingAgent` call (coding/agent.ts) and compares against it at each step
 * boundary. A chat turn is not one attempt — it is a RETRY LADDER of full
 * orchestrations, each of which used to get its OWN fresh deadline. The turn can
 * run the lead many times (`runOrchestrator` call sites in chat-agent.service.ts):
 *
 *    the first attempt
 *    the empty-completion retry            (`firstIsEmpty`)
 *    the seat fallback                     (returned nothing / HTTP 400)
 *    the plain-text tool-call leak retry   (up to MAX_CHAT_LEAK_RETRIES)
 *    the false-capability-negation retry
 *    the unbacked-claim retry
 *    the unread-state retry
 *    the unsaved-standing-rule retry
 *    the pre-delivery guard retry
 *
 * On a plain human chat several of them are reachable in one turn, so the
 * thinking profile's 480 s became a PER-RUNG budget: six rungs ≈ 48 min of
 * BUDGET for one question. That budget stacking is what this module removes:
 * each rung is handed `min(profile.runDeadlineMs, remaining)` against one clock
 * anchored at the turn's start, so a turn that has spent its budget cannot buy
 * another full deadline per rung.
 *
 * WHAT THIS DOES **NOT** FIX — stated so nobody reads more into it than it does.
 * `runDeadlineMs` is only OBSERVED at a step boundary, and a single in-flight
 * model turn has no hard wall-clock kill of its own (the pre-header wait and the
 * token-idle watchdog are separate bounds, and reasoning tokens count as
 * liveness). A rung handed a 60 s exhausted deadline can therefore still STREAM
 * for minutes and only be observed at its next step boundary. So this change
 * bounds the BUDGET SUM, not the wall clock of one wedged model turn; a single
 * stuck attempt remains a separate latency path.
 *
 * WHY THE FIRST ATTEMPT IS SAFE. The cap (900 s) sits above every chat profile's
 * own deadline (thinking 480 s, single_thinking 240 s, Quick 120 s), so in the
 * normal case `remaining >= profileDeadline` and the attempt gets its own
 * deadline UNCHANGED — first-token latency, reasoning effort, the checker and
 * the council are untouched. Only the multiplicative tail is capped.
 *
 * THE FLOOR AND THE ONE GRACE ATTEMPT. A rung that starts with less than
 * EXHAUSTED_ATTEMPT_DEADLINE_MS (60 s) left — spent or not — gets one real 60 s
 * turn rather than a sliver or a zero-length no-op: the empty / leak rungs
 * exist to stop BLANK answers, and a late rung can still recover (a leak retry
 * that comes back empty delivers the ORIGINAL answer). That grace is granted
 * ONCE PER TURN. The deadline is therefore monotonic in the time left (never
 * "1 s left ⇒ a 1 s attempt, 0 s left ⇒ 60 s"), and the budget handed out is
 * at most the cap plus ONE 60 s grace — not one per remaining rung. Any rung
 * after the grace is REFUSED: it starts no model call (`refused`), and the
 * caller ends it the way a spent budget ends inside the loop — the turn
 * finalizes through its normal path with the answer it already has. A spent
 * budget never throws out of the turn.
 *
 * NOT APPLIED to supervisor profiles (a deliberately-measured 45-min survey) or
 * to a research council (no wall clock by design — council-dispatch.ts
 * researchNoWallClock). Those are machine / investigative budgets, not the
 * interactive answer this bound is about. A machine wake on an ordinary chat
 * is an ordinary chat turn and is bounded like one.
 *
 * No env knob: the value is a constant (900 s = 15 min).
 */

/** The turn's wall-clock budget in ms. Sits above every chat profile's own deadline. */
export const CHAT_TURN_WALL_CLOCK_MS = 900_000;

/**
 * The deadline an attempt gets once the turn's clock is already spent: one real
 * model turn, never a zero-length no-op.
 */
export const EXHAUSTED_ATTEMPT_DEADLINE_MS = 60_000;

/**
 * Thrown by the chat turn when a rung is REFUSED (the budget and the one grace
 * attempt are spent): no model call starts. Every retry rung catches a failed
 * attempt and keeps the answer it already has, so the turn finalizes normally.
 */
export class TurnWallClockSpentError extends Error {
  constructor() {
    super('turn wall-clock budget spent (its one grace attempt already used) — no further model call this turn');
    this.name = 'TurnWallClockSpentError';
  }
}

export interface AttemptDeadline {
  /** The deadline to put on the attempt's profile (0 when `refused`). */
  deadlineMs: number;
  /** True when the turn clock — not the profile — is the binding bound (worth a telemetry row). */
  clamped: boolean;
  /** True when less than the 60 s floor was left before this attempt started. */
  exhausted: boolean;
  /** True when this attempt IS the turn's one final grace attempt (the caller records it as used). */
  grace: boolean;
  /** True when the grace was already used: this rung must NOT start a model call. */
  refused: boolean;
}

/**
 * The deadline ONE attempt may use, given how much of the turn's clock is gone
 * and whether the turn already spent its one grace attempt.
 *
 * - cap disabled (0 / non-finite) ⇒ the profile's own deadline, untouched
 * - remaining >= profileDeadline   ⇒ the profile's own deadline (the normal first attempt: NO change)
 * - remaining >= the 60 s floor    ⇒ the remaining turn budget (the retry tail is what gets cut)
 * - remaining <  the 60 s floor    ⇒ the FIRST time: one grace attempt of min(profile, 60 s); after
 *   that: `refused` — the rung starts no model call. The grace attempt is collapsed to its FINAL
 *   (tools-off) turn by the loop's own deadline check; it never buys another full budget.
 */
export function attemptDeadline(
  profileDeadlineMs: number | undefined,
  elapsedMs: number,
  turnCapMs: number,
  opts: { graceUsed?: boolean } = {},
): AttemptDeadline {
  const none = { exhausted: false, grace: false, refused: false };
  // No profile deadline (coding, council) ⇒ nothing to clamp: keep the existing contract exactly.
  if (typeof profileDeadlineMs !== 'number' || !Number.isFinite(profileDeadlineMs)) {
    return { deadlineMs: Number.POSITIVE_INFINITY, clamped: false, ...none };
  }
  if (!Number.isFinite(turnCapMs) || turnCapMs <= 0) return { deadlineMs: profileDeadlineMs, clamped: false, ...none };
  // A non-finite elapsed (a clock read that cannot be a number) must never produce a NaN
  // deadline — NaN slips both loop comparisons and would silently disable the guard.
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const remaining = turnCapMs - elapsed;
  if (remaining >= profileDeadlineMs) return { deadlineMs: profileDeadlineMs, clamped: false, ...none };
  if (remaining >= EXHAUSTED_ATTEMPT_DEADLINE_MS) return { deadlineMs: Math.floor(remaining), clamped: true, ...none };
  if (opts.graceUsed) return { deadlineMs: 0, clamped: true, exhausted: true, grace: false, refused: true };
  return { deadlineMs: Math.min(profileDeadlineMs, EXHAUSTED_ATTEMPT_DEADLINE_MS), clamped: true, exhausted: true, grace: true, refused: false };
}

/**
 * The lead budget a helper inside the turn (call_in) may plan against, as a
 * deadline measured from the TURN's start: the profile's own deadline, clamped
 * to the turn cap when the turn clock applies — so `deadline − elapsed` is never
 * more than the turn's remaining time. A disabled cap reproduces the profile.
 */
export function turnLeadBudgetMs(profileDeadlineMs: number | undefined, turnCapMs: number, fallbackMs: number): number {
  const own = typeof profileDeadlineMs === 'number' && Number.isFinite(profileDeadlineMs) ? profileDeadlineMs : fallbackMs;
  return Number.isFinite(turnCapMs) && turnCapMs > 0 ? Math.min(own, turnCapMs) : own;
}

/**
 * Whether the turn clock applies to this turn at all. Supervisors mount
 * deliberately-measured 45-min surveys and a research council runs with no wall
 * clock by design — neither is the interactive answer this bound is about.
 */
export function turnWallClockApplies(kind: { isCouncil: boolean; isSupervisorChat: boolean }): boolean {
  return !kind.isCouncil && !kind.isSupervisorChat;
}
