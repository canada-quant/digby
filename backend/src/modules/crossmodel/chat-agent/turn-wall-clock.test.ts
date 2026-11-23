/**
 * The turn-level wall clock.
 *
 * Long waits on one chat question were arithmetic, not bad luck:
 * `AgentProfile.runDeadlineMs` is per ATTEMPT (the agent loop restarts its clock
 * at every `runCodingAgent` call), and one chat turn can run the lead several
 * times — first attempt, empty-completion retry, seat fallback, up to 2
 * plain-text tool-call leak retries, and the claim / state / rule retries.
 * 6 × the thinking profile's 480 s ≈ 48 min for a single question.
 *
 * These tests pin the two properties that make the fix safe:
 *   1. the FIRST attempt is never made SHORTER than its own profile deadline
 *      (so first-token latency, effort, checker and council are untouched), and
 *   2. the tail IS bounded — a late rung gets only what is left, and an exhausted
 *      turn still gets one real model turn rather than a silent no-op.
 */
import {
  attemptDeadline,
  turnLeadBudgetMs,
  turnWallClockApplies,
  CHAT_TURN_WALL_CLOCK_MS,
  EXHAUSTED_ATTEMPT_DEADLINE_MS,
} from './turn-wall-clock';
import { chatProfile, quickChatProfile, supervisorProfile } from '../coding/agent-profiles';

describe('CHAT_TURN_WALL_CLOCK_MS — the turn budget', () => {
  it('is 15 minutes', () => {
    expect(CHAT_TURN_WALL_CLOCK_MS).toBe(900_000);
  });

  it('never cuts the first attempt below its own profile deadline', () => {
    // Every interactive chat profile's own deadline must fit under the cap.
    const single = chatProfile('single_thinking', false);
    const thinking = chatProfile('thinking', false);
    const quick = quickChatProfile();
    expect(CHAT_TURN_WALL_CLOCK_MS).toBeGreaterThanOrEqual(single.runDeadlineMs!);
    expect(CHAT_TURN_WALL_CLOCK_MS).toBeGreaterThanOrEqual(thinking.runDeadlineMs!);
    expect(CHAT_TURN_WALL_CLOCK_MS).toBeGreaterThan(quick.runDeadlineMs!);
  });
});

describe('attemptDeadline — the first attempt is untouched, the tail is bounded', () => {
  const THINKING = chatProfile('thinking', false).runDeadlineMs!; // 480_000

  it('THE QUALITY GUARANTEE: a first attempt at t=0 gets its OWN full deadline, not the cap', () => {
    // This is the property that makes the change safe: nothing about the normal
    // path moves. The turn cap (900 s) sits ABOVE every chat profile's deadline,
    // so the first attempt is never shortened.
    const d = attemptDeadline(THINKING, 0, CHAT_TURN_WALL_CLOCK_MS);
    expect(d).toEqual({ deadlineMs: THINKING, clamped: false, exhausted: false, grace: false, refused: false });
  });

  it('a turn that has burned most of its clock gets only the remainder (this is the fix)', () => {
    // Before: the empty retry / seat fallback / leak retry each restarted a fresh 480 s,
    // so a turn already 840 s deep could still run 8 more minutes.
    const d = attemptDeadline(THINKING, 840_000, CHAT_TURN_WALL_CLOCK_MS);
    expect(d.clamped).toBe(true);
    expect(d.exhausted).toBe(false);
    expect(d.deadlineMs).toBe(60_000);
  });

  it('an exhausted turn still gets ONE real model turn — never a zero-length no-op', () => {
    // A 0 ms deadline would read as "no deadline" (or "already past it") in the loop
    // and could finalize with nothing; the exhausted rung instead gets a short real
    // turn, at the end of which the loop forces its existing tools-off FINAL TURN.
    const d = attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS + 1, CHAT_TURN_WALL_CLOCK_MS);
    expect(d).toMatchObject({ clamped: true, exhausted: true, grace: true, refused: false });
    expect(d.deadlineMs).toBe(EXHAUSTED_ATTEMPT_DEADLINE_MS);
    expect(d.deadlineMs).toBeGreaterThan(0);
    // And it can never EXTEND a profile that is already tighter than the exhausted bound.
    expect(attemptDeadline(30_000, 999_999, CHAT_TURN_WALL_CLOCK_MS).deadlineMs).toBe(30_000);
  });

  it('a disabled cap (0) reproduces the per-attempt behaviour exactly', () => {
    for (const elapsed of [0, 100_000, 5_000_000]) {
      expect(attemptDeadline(THINKING, elapsed, 0)).toEqual({ deadlineMs: THINKING, clamped: false, exhausted: false, grace: false, refused: false });
    }
  });

  it('a non-finite elapsed never produces a NaN deadline', () => {
    const d = attemptDeadline(THINKING, Number.NaN, CHAT_TURN_WALL_CLOCK_MS);
    expect(Number.isFinite(d.deadlineMs)).toBe(true);
    expect(d.deadlineMs).toBe(THINKING);
  });

  it('a profile with NO deadline (coding / council) keeps its contract untouched', () => {
    const d = attemptDeadline(undefined, 0, CHAT_TURN_WALL_CLOCK_MS);
    expect(d).toEqual({ deadlineMs: Number.POSITIVE_INFINITY, clamped: false, exhausted: false, grace: false, refused: false });
  });

  it('THE LADDER CAN NO LONGER STACK FULL BUDGETS: any number of rungs stays under the cap + ONE grace', () => {
    // Replay the ladder: each attempt asks for its deadline, then "runs" it. Before the
    // fix this summed to 6 × 480 s = 48 min of BUDGET for one question. With the turn
    // clock the BUDGET SUM is the cap plus ONE short grace turn for the whole turn —
    // the grace is deliberate (a late empty / leak rung can still RECOVER and deliver
    // an answer instead of nothing); every rung after it is refused (no model call).
    //
    // SCOPE, honestly: this pins the BUDGET SUM, not the wall clock of one wedged
    // attempt — `runDeadlineMs` is only observed at a step boundary and reasoning
    // counts as liveness for the stall watchdog, so a single in-flight turn can still
    // stream past its deadline. That residual is a separate latency path; this module
    // removes the multiplication, and the test proves exactly that.
    const rungs = 9; // first attempt, empty retry, seat fallback, 2 leak retries, 4 claim / state / rule / guard retries
    let elapsed = 0;
    let deadlineSum = 0;
    let graceUsed = false;
    let graces = 0;
    let refused = 0;
    for (let rung = 0; rung < rungs; rung++) {
      const d = attemptDeadline(THINKING, elapsed, CHAT_TURN_WALL_CLOCK_MS, { graceUsed });
      if (d.grace) { graceUsed = true; graces += 1; }
      if (d.refused) { refused += 1; continue; } // no model call
      deadlineSum += d.deadlineMs;
      elapsed += d.deadlineMs;
    }
    expect(graces).toBe(1);
    expect(refused).toBeGreaterThan(0);
    expect(deadlineSum).toBeLessThanOrEqual(CHAT_TURN_WALL_CLOCK_MS + EXHAUSTED_ATTEMPT_DEADLINE_MS);
    // The contrast that motivates the whole change: unbounded per-attempt deadlines stack.
    expect(6 * THINKING).toBe(2_880_000); // 48 min for six rungs — the per-attempt worst-case BUDGET
    expect(deadlineSum).toBeLessThan(rungs * THINKING);
  });
});

describe('attemptDeadline — the 60 s floor is monotonic and granted ONCE per turn', () => {
  const THINKING = chatProfile('thinking', false).runDeadlineMs!;

  it('1 s left gets the same 60 s grace as 0 s left — never a 1 s sliver', () => {
    const oneSecondLeft = attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS - 1_000, CHAT_TURN_WALL_CLOCK_MS);
    const spent = attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS, CHAT_TURN_WALL_CLOCK_MS);
    expect(oneSecondLeft.deadlineMs).toBe(EXHAUSTED_ATTEMPT_DEADLINE_MS);
    expect(spent.deadlineMs).toBe(EXHAUSTED_ATTEMPT_DEADLINE_MS);
    expect(oneSecondLeft.grace && spent.grace).toBe(true);
  });

  it('the deadline never decreases as the time left grows (monotonic)', () => {
    let prev = -1;
    for (let left = 0; left <= CHAT_TURN_WALL_CLOCK_MS; left += 1_000) {
      const d = attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS - left, CHAT_TURN_WALL_CLOCK_MS).deadlineMs;
      expect(d).toBeGreaterThanOrEqual(prev);
      prev = d;
    }
  });

  it('after the one grace attempt, a further rung under the floor is REFUSED (no model call)', () => {
    for (const left of [59_000, 1_000, 0, -500_000]) {
      const d = attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS - left, CHAT_TURN_WALL_CLOCK_MS, { graceUsed: true });
      expect(d).toMatchObject({ refused: true, grace: false, deadlineMs: 0 });
    }
    // With time above the floor left, a used grace changes nothing.
    expect(attemptDeadline(THINKING, CHAT_TURN_WALL_CLOCK_MS - 120_000, CHAT_TURN_WALL_CLOCK_MS, { graceUsed: true }))
      .toMatchObject({ refused: false, deadlineMs: 120_000 });
  });
});

describe('turnLeadBudgetMs — what call_in may plan against', () => {
  it('never exceeds the turn cap, so deadline − elapsed is never more than the turn has left', () => {
    expect(turnLeadBudgetMs(2_700_000, CHAT_TURN_WALL_CLOCK_MS, 240_000)).toBe(CHAT_TURN_WALL_CLOCK_MS);
    expect(turnLeadBudgetMs(480_000, CHAT_TURN_WALL_CLOCK_MS, 240_000)).toBe(480_000);
    expect(turnLeadBudgetMs(undefined, CHAT_TURN_WALL_CLOCK_MS, 240_000)).toBe(240_000);
  });
  it('a disabled cap (supervisor / council) reports the profile unchanged', () => {
    expect(turnLeadBudgetMs(2_700_000, 0, 240_000)).toBe(2_700_000);
  });
});

describe('turnWallClockApplies — the interactive answer only', () => {
  it('applies to an ordinary chat turn', () => {
    expect(turnWallClockApplies({ isCouncil: false, isSupervisorChat: false })).toBe(true);
  });

  it('never touches a research council (no wall clock by design) or a supervisor survey (measured 45 min)', () => {
    expect(turnWallClockApplies({ isCouncil: true, isSupervisorChat: false })).toBe(false);
    expect(turnWallClockApplies({ isCouncil: false, isSupervisorChat: true })).toBe(false);
    expect(turnWallClockApplies({ isCouncil: true, isSupervisorChat: true })).toBe(false);
    // The supervisor survey is far longer than the turn cap — clamping it would cut it.
    expect(supervisorProfile().runDeadlineMs!).toBeGreaterThan(CHAT_TURN_WALL_CLOCK_MS);
  });
});
