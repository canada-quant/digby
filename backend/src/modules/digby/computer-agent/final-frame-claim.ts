/**
 * Ticket f2bcfdd4 — WHAT may the result honestly claim about the final frame?
 *
 * WHY THIS IS A LEAF. The end-of-run report carries `final frame: captured`,
 * and a caller reads that as "the screen this run produced was recorded". For
 * one of the ticket's three failure classes it was not: the sub-agent closed
 * the target window (`Ctrl+Shift+K` / `Alt+F4`) and the output it produced was
 * never read. The loop's `covered` test only asks "did the last dispatch return
 * pixels?", which is TRUE in that case — the driver happily returns a frame of
 * whatever is on screen AFTER the window is gone. So the run asserted the
 * strongest possible claim from the weakest possible evidence, which is the
 * exact defect class the ticket exists to kill.
 *
 * WHAT IS AND IS NOT KNOWABLE. `ComputerObservation` carries no window
 * identity (no windowId/handle — see types.ts), so "the window I was driving
 * was destroyed" is NOT directly provable. It does carry `frontmostApp`, and
 * the loop updates it after every dispatch. A frontmost app that CHANGED — or
 * went to unknown when it was previously known — across the last mutating
 * input is the observable trace of a window going away, and it is what the
 * ticket's own incident left behind. That is the signal this leaf keys on.
 *
 * The honest move is therefore NOT to pretend a post-hoc capture recovers a
 * destroyed window's output (it cannot), but to stop over-claiming: when the
 * trace is present the claim downgrades to `outputObserved: false` plus a
 * caveat the caller reads in the header, and the extra capture is not treated
 * as proof that the lost output was seen.
 *
 * Pure and import-light on purpose, so it is tested EXECUTABLY rather than by
 * grepping computer-loop.ts for a string (the failure mode an adversarial
 * review of this fix named as blocking: a source-pin test that passes with the
 * behaviour completely dead).
 */

/** The last action the run dispatched to the device, and what it changed. */
export interface LastDispatchFacts {
  /** Name of the last dispatched action (null = nothing was dispatched). */
  actionName: string | null;
  /** Frontmost app BEFORE that dispatch (null/undefined = unknown). */
  previousFrontmostApp?: string | null;
  /** Frontmost app reported by the frame the dispatch returned (unknown = null). */
  frontmostApp?: string | null;
  /** True when the last dispatched action was a real input (click/type/key/scroll). */
  mutatingInput: boolean;
}

export interface FinalFrameClaimInput {
  /** The run captured at least one frame (`newestFrameSeq > 0 && lastFrameCapturedAt`). */
  haveFrame: boolean;
  /** The last dispatch was expected to yield pixels but yielded none. */
  unframedDispatch: boolean;
  lastDispatch: LastDispatchFacts;
}

export type FinalFrameClaim =
  /** An end-of-run capture is required — the last dispatch left no pixels. */
  | { kind: 'capture-needed' }
  /** The newest frame IS after the last action; say honestly whether it can show its output. */
  | { kind: 'covered'; outputObserved: boolean; caveat?: string }
  /** Nothing captured and nothing to capture — the result carries no finalFrame. */
  | { kind: 'none' };

/** Caveat text a caller must be able to read without parsing prose elsewhere. */
export const TARGET_CHANGED_CAVEAT =
  'the last input changed the frontmost window (the target may have been closed), so the output it produced was never observed';

/**
 * Cause (3), second shape — adversarial review finding F2 (2026-11-07).
 * The `capture-needed` branch is "the last dispatch returned no pixels at all",
 * so the end-of-run grab is a frame of the screen AFTER an action whose own
 * output was never read. `afterLastAction` is honestly true (the capture does
 * postdate the action), but claiming the OUTPUT was observed is the same
 * over-claim the leaf exists to prevent. The branch used to omit
 * `outputObserved` entirely, which reads as "not determined" and rendered the
 * plain "captured" line.
 */
export const CAPTURED_AFTER_ACTION_CAVEAT =
  'captured after the last action (that action returned no frame, so the output it produced was never observed)';

/**
 * Did the last mutating dispatch leave a trace that its target window went
 * away? A CHANGE, or a KNOWN app becoming UNKNOWN, both count; two unknowns do
 * not (no evidence either way, and inventing one would be the same over-claim
 * in the opposite direction).
 */
export function targetWindowMayHaveChanged(last: LastDispatchFacts): boolean {
  if (!last.mutatingInput) return false;
  const before = (last.previousFrontmostApp ?? '').trim();
  if (!before) return false; // nothing to compare against — no evidence
  const after = (last.frontmostApp ?? '').trim();
  return after !== before;
}

/**
 * The ONE decision the end-of-run report is allowed to make. Keep it here and
 * keep it pure: the whole point is that it is provable by running it.
 */
export function finalFrameClaim(input: FinalFrameClaimInput): FinalFrameClaim {
  if (input.unframedDispatch) return { kind: 'capture-needed' };
  if (!input.haveFrame) return { kind: 'none' };
  if (targetWindowMayHaveChanged(input.lastDispatch)) {
    return { kind: 'covered', outputObserved: false, caveat: TARGET_CHANGED_CAVEAT };
  }
  return { kind: 'covered', outputObserved: true };
}

/** The record the result carries — the shape `ComputerAgentResult.finalFrame`. */
export interface FinalFrameRecord {
  capturedAt: string;
  seq: number;
  ok: boolean;
  afterLastAction: boolean;
  outputObserved?: boolean;
  caveat?: string;
  error?: string;
}

/**
 * BUILD THE RECORD HERE, not at the call site — adversarial review finding F1
 * (2026-11-07).
 *
 * The first cut tested this leaf executably and then, in computer-loop.ts,
 * wrote `outputObserved: claim.outputObserved` by hand. The review proved that
 * line could be replaced with `outputObserved: true` — restoring the exact
 * over-claim the leaf exists to prevent — while all 39 tests stayed green. A
 * tested verdict that is then re-typed by a caller is not actually pinned: the
 * pass-through was a second, untested copy of the decision.
 *
 * So the loop no longer spells the field at all. Both record shapes are built
 * here, from the claim, and the loop only supplies the capture's identity. A
 * caller can no longer disagree with the leaf without deleting a call that the
 * behaviour tests reach.
 */
export function finalFrameRecord(
  claim: Extract<FinalFrameClaim, { kind: 'covered' }>,
  capture: { capturedAt: string; seq: number },
): FinalFrameRecord {
  return {
    capturedAt: capture.capturedAt,
    seq: capture.seq,
    ok: true,
    // The claim's own kind says the newest frame is after the last action, so
    // this is true by construction rather than by assertion.
    afterLastAction: true,
    outputObserved: claim.outputObserved,
    ...(claim.caveat ? { caveat: claim.caveat } : {}),
  };
}

/**
 * Finding F2: the `capture-needed` branch grabs a frame of the screen AFTER an
 * action that returned no pixels of its own. `afterLastAction` is honestly true
 * (the capture postdates the action) but the action's OUTPUT was never read, so
 * the record must say so instead of leaving `outputObserved` absent — absence
 * read as "not determined" and rendered the plain `final frame: captured` line.
 */
export function capturedAfterActionRecord(capture: { capturedAt: string; seq: number }): FinalFrameRecord {
  return {
    capturedAt: capture.capturedAt,
    seq: capture.seq,
    ok: true,
    afterLastAction: true,
    outputObserved: false,
    caveat: CAPTURED_AFTER_ACTION_CAVEAT,
  };
}