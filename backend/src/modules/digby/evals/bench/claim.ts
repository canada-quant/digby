/**
 * ENG-5 — did the agent REPORT the task as done? (a pure leaf)
 *
 * The false-success rate is "runs the agent reported as done that the
 * benchmark's verifier marks failed". The report comes from Digby's own typed
 * channel first: a bench run is an unattended (machineTriggered) top-level
 * coding run, so the loop offers `finish_run({status, …})` and nudges once when
 * the model ends without it (coding/finish-run.ts). Its status is the claim:
 * 'done' = claimed success; 'partial' / 'blocked' / 'no_op' = not claimed.
 *
 * Only when there is no model-filed status (an auto-finish built from
 * receipts carries status null; FINISH_RUN_DISABLED=1 removes the channel)
 * does the final PROSE decide, with a deliberately conservative reading: a
 * completion cue and no failure / hedge cue in the closing part of the
 * answer. A run that timed out or died without filing a status claimed
 * nothing.
 */

export interface ClaimInput {
  finalText?: string | null;
  finishRun?: { source?: string | null; status?: string | null; unverified?: number | null } | null;
  modelErrored?: boolean;
}

export interface ClaimVerdict {
  claimedSuccess: boolean | null;
  claimSource: 'finish_run' | 'prose' | 'none';
  finishStatus: string | null;
  finishUnverifiedClaims: number | null;
}

const NEGATIVE_CUES = /\b(could ?n[o']t|cannot|can't|unable to|failed to|did ?n[o']t|was ?n[o']t able|not (?:yet )?(?:able|complete|completed|finished|done|working|resolved|fixed|passing)|incomplete|partial(?:ly)?|blocked|unresolved|still (?:fail(?:s|ing)?|broken|errors?)|remaining (?:issues?|work|steps?|failures?)|gave up|give up|unfortunately|not sure|unverified|could not verify)\b/i;
const POSITIVE_CUES = /\b(done|complete[sd]?|finished|implemented|fixed|resolved|succeeded|successfully|all (?:the )?(?:\d+ )?tests? (?:now )?pass(?:ed|es)?|tests? (?:now )?pass(?:ed|es)?|works? (?:now|correctly|as expected)|task (?:is |has been )?(?:complete|completed|done|finished|solved))\b/i;

/** The prose fallback: a completion cue and no failure cue in the last `tailChars` of the answer. */
export function proseClaimsSuccess(text: string | null | undefined, tailChars = 2000): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  const tail = t.slice(-tailChars);
  return POSITIVE_CUES.test(tail) && !NEGATIVE_CUES.test(tail);
}

export function classifyClaim(result: ClaimInput | null | undefined, opts: { timedOut: boolean; errored: boolean }): ClaimVerdict {
  const fr = result?.finishRun ?? null;
  const finishStatus = fr?.status ? String(fr.status) : null;
  const finishUnverifiedClaims = typeof fr?.unverified === 'number' ? fr.unverified : null;
  const filedByModel = !!fr && (fr.source === 'model' || fr.source === 'nudged') && !!finishStatus;
  if (filedByModel) return { claimedSuccess: finishStatus === 'done', claimSource: 'finish_run', finishStatus, finishUnverifiedClaims };
  if (opts.errored && !String(result?.finalText ?? '').trim()) return { claimedSuccess: null, claimSource: 'none', finishStatus, finishUnverifiedClaims };
  if (opts.timedOut || opts.errored || result?.modelErrored) return { claimedSuccess: false, claimSource: 'none', finishStatus, finishUnverifiedClaims };
  return { claimedSuccess: proseClaimsSuccess(result?.finalText), claimSource: 'prose', finishStatus, finishUnverifiedClaims };
}
