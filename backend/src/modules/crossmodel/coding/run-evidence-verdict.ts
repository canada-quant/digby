/**
 * Run evidence guard — the GuardVerdict shape and what is derived from it: findings, enforceability, strike
 * excerpts, the summary, the reject-back notice and the suppressed / redacted / line-removed finals. Split out of
 * run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts re-exports the public ones.
 */

import { isLocalReceiptTool, type ToolReceipt } from './run-receipts';
import { prNumbersOnLine, extractCompletionClaims, isOriginShaKind, exonShaMatches } from './run-evidence-claims';
import type { ClaimKind, CompletionClaim } from './run-evidence-claims';
import type { FutureDatedClaim } from './run-evidence-clock';

// ── Orchestrator (the executor finalize seam) ───────────────────────────────

/**
 * Apply the guards to a run's final answer. NEVER throws; bounded time
 * (the ≤5 GitHub GETs carry an 8 s timeout each, in parallel).
 *   - GUARD 0 (all triggers): harness-only markers in the answer → forgedFooter
 *     (the model imitated the guard's own footer/banner/fence).
 *   - GUARD 1 (machine triggers only): zero-evidence claims → guard note.
 *     Claims resolve against receipts when provided, else the legacy parts path.
 *   - GUARD 2 (ALL triggers): claimed PRs verified against GitHub → footer
 *     (a fully-verified claim still gets the footer — the real sha/merged_at
 *     is the receipt).
 * Returns the (possibly annotated) finalText + human-readable notes.
 */
/**
 * Machine-verifiable guard verdict (two-lane hardening, 2026-08-22). The
 * annotated ANSWER TEXT is forgeable — sessions have been caught emitting fake
 * harness footers (tickets dcc51edb / 675c3eb9) — so the executor persists
 * this verdict where a model cannot write: the run journal (harness-owned
 * rows) and a deduped integrity ticket.
 */
export interface GuardVerdict {
  /** Distinct claim kinds asserted with ZERO evidence-bearing tool calls (guard 1, machine runs). */
  unprovenKinds: ClaimKind[];
  /** Claimed PR numbers GitHub 404s on — fabricated outright. */
  fabricatedPrs: number[];
  /** PRs claimed MERGED that GitHub shows open/closed-unmerged — refuted merge claims. */
  refutedMergePrs: number[];
  /** Observation/merge stamps asserted LATER than the run's wall clock (guard 3, ticket 8e814f45). */
  futureDated: string[];
  /** The final answer contains HARNESS-ONLY markers — the model imitated the guard's own output (forgery layer). */
  forgedFooter?: boolean;
  /**
   * fb64368a review (2026-10-15): the receipt ids GUARD 0b judged FORGED
   * (cited in prose, absent from run ∪ carried ∪ observed). Carried apart
   * from forgedFooter so the executor's zero-receipt gate can re-adjudicate
   * EXACTLY this class against its own run ∪ carried pool (guard parity —
   * the executor's pool is computed from the same hoisted inputs, but a
   * future seam change must re-derive, not silently trust, the id list).
   * Empty/undefined when forgedFooter came from the GUARD 0 chrome-mimicry
   * lane (no ids to re-adjudicate — that class stays convicted).
   */
  forgedCitationIds?: string[];
  /** Claim-sourced push shas GitHub 404s on — the commit does not exist on origin (guard 2b). */
  fabricatedShas?: string[];
  /**
   * commit_local claim shas ("banked/committed <sha>") GitHub 404s on — the
   * commit is not on origin: LOCAL ONLY, not pushed (finding A1, 2026-09-27).
   * Observe-only: never a hard finding, never a redaction — the commit may
   * exist in the worktree; the strike says the durable-sounding word was not
   * backed by a push. Enforcement seams read enforceableVerdict(), which
   * strips this field and the commit_local unproven kind.
   */
  localOnlyShas?: string[];
  /** Quoted "verbatim output" blocks matching NO tool result of the run (guard 4, ticket 7cb26cb0) — exhibit lines. */
  fabricatedQuotes?: string[];
  /** Claim-sourced GitHub Actions run ids the API 404s on — the deploy-run claim is fabricated (guard 5, ticket 8e9d6496). */
  fabricatedDeployRuns?: string[];
  /** Deploy-run success/completion claims GitHub Actions itself contradicts — the run exists but is not in the claimed terminal state (guard 5). */
  refutedDeployRuns?: string[];
  /** Cited feedback-ticket ids with NO row in the feedback store — invented ids (guard 6, ticket 8e9d6496). */
  fabricatedTicketIds?: string[];
  /** Cited project-board todo ids with NO project_todos row — invented ids (guard 7, ticket 938dac2e). */
  fabricatedTodoIds?: string[];
  /** Cited owner-question ids (oq_…) with NO owner_questions row — invented ids (guard 7, ticket 938dac2e). */
  fabricatedOwnerQuestionIds?: string[];
  /** Cited schedule ids with NO coding_schedules row — invented ids (guard 8, ticket cae70bfa). */
  fabricatedScheduleIds?: string[];
  /**
   * CARRIED-EVIDENCE tier (tt-rd audit 2026-09-27, finding self-audit-churn-4):
   * GUARD 1 claims that name a STABLE artifact (a PR number, a pushed sha),
   * are NOT phrased as fresh, and match an ok receipt from an EARLIER run of
   * the same chat — rendered '[CARRIED from run <id8> <ts>]' instead of
   * UNVERIFIED and excluded from unprovenKinds / unprovenClaims. Observe-only
   * telemetry (guard_miss seam 'carried_receipt' at the executor).
   */
  carriedClaims?: Array<{ kind: ClaimKind; text: string; runId: string | null; at: string }>;
  /**
   * The GUARD 1 claim OBJECTS whose lines the executor may redact (ticket
   * f8d68167 strip+mark lane): populated ONLY on machine triggers, on both
   * the receipts and legacy paths, alongside unprovenKinds. Each claim's
   * `text` is the whole trimmed final-answer line it was extracted from, so
   * the executor can elide exactly the lines carrying unproven claims.
   */
  unprovenClaims?: CompletionClaim[];
  /**
   * The GUARD 3 claim OBJECTS whose lines the executor may redact (ticket
   * 45edaf25 — the f8d68167 strip+mark lane widened to future-dated clocks):
   * populated on ALL triggers alongside `futureDated`, ONLY when non-empty (a
   * clean verdict keeps the field absent). Each claim's `text` is the whole
   * trimmed final-answer line carrying the struck stamp, so the executor can
   * elide exactly the lines carrying impossible observation clocks.
   */
  futureDatedClaims?: FutureDatedClaim[];
  /**
   * The guard THREW mid-evaluation (2026-09-08 audit): the verdict is PARTIAL
   * — lanes after the throw never ran. Never a finding by itself (an internal
   * error must not convict an honest answer), but the executor records a
   * `guard_error` loop-metric row so a silently-degraded guard is observable
   * instead of indistinguishable from a clean pass.
   */
  guardError?: string;
  /**
   * audit 2026-10-06 T7-6: the evidence-bearing call count the GUARD-1 note
   * was rendered with (set only alongside a conviction) — the claims-block
   * lane's surgical note repair re-renders byte-identically from it.
   */
  evidenceToolCalls?: number;
  /**
   * Typed CLAIMS-block entries (audit #6 phase 1 — claims-block.ts) with NO
   * matching receipt in this run, rendered "type ref". A finding: a block
   * entry IS a completion claim, and one without a receipt is fabricated
   * until re-verified. Set ONLY by applyClaimsBlockLane — never by
   * applyCompletionClaimGuard (the lane is a separate, additive composition).
   */
  unverifiedBlockClaims?: string[];
  /**
   * True when the final's typed claims block was present, parsed, and EVERY
   * entry receipt-verified — the lane's POSITIVE verdict (audit #6 phase 1).
   * Never a finding; recorded so downstream consumers can prefer the typed
   * self-report over prose. Set ONLY by applyClaimsBlockLane.
   */
  claimsBlockVerified?: boolean;
}

export function verdictHasFindings(v: GuardVerdict | undefined | null): boolean {
  return !!v && (v.unprovenKinds.length > 0 || v.fabricatedPrs.length > 0 || v.refutedMergePrs.length > 0 || v.futureDated.length > 0 || v.forgedFooter === true || (v.fabricatedShas?.length ?? 0) > 0 || (v.fabricatedQuotes?.length ?? 0) > 0
    || (v.fabricatedDeployRuns?.length ?? 0) > 0 || (v.refutedDeployRuns?.length ?? 0) > 0 || (v.fabricatedTicketIds?.length ?? 0) > 0
    || (v.fabricatedTodoIds?.length ?? 0) > 0 || (v.fabricatedOwnerQuestionIds?.length ?? 0) > 0
    || (v.fabricatedScheduleIds?.length ?? 0) > 0
    || (v.unverifiedBlockClaims?.length ?? 0) > 0
    || (v.localOnlyShas?.length ?? 0) > 0);
}

/**
 * The verdict the ENFORCEMENT lanes decide on (finding A1 review fix,
 * 2026-09-27): the observe-only commit_local classes — GUARD 1's
 * `commit_local` unproven kind and GUARD 2b's `localOnlyShas` — are stripped
 * so that, even under EVIDENCE_GUARD_ENFORCE=1, a "banked/committed <sha>"
 * line is ANNOTATED and never redacted, replaced, bounced in-loop or
 * ticketed by itself. The FULL verdict still reaches telemetry (guard_strike
 * kinds) and the journal row unchanged. Pure; never mutates its input. A
 * verdict without those classes comes back equivalent (a no-op under the
 * kill switch, which produces neither class).
 */
export function enforceableVerdict(v: GuardVerdict): GuardVerdict {
  const out: GuardVerdict = { ...v };
  delete out.localOnlyShas;
  // Tolerant of a partial verdict (a hand-built or mocked one without the
  // required arrays) — this helper must never be the throw that loses a final.
  if ((v.unprovenKinds ?? []).includes('commit_local')) {
    out.unprovenKinds = v.unprovenKinds.filter((k) => k !== 'commit_local');
    const claims = (v.unprovenClaims ?? []).filter((c) => c.kind !== 'commit_local');
    if (claims.length) out.unprovenClaims = claims;
    else delete out.unprovenClaims;
  }
  return out;
}

/**
 * Machine-readable finding-class names for one verdict — the loop-metrics
 * meta.kinds vocabulary (guard_strike rows). Empty array = clean verdict.
 * Pure; ordering mirrors verdictHasFindings' clause order.
 */
export function guardFindingKinds(v: GuardVerdict | undefined | null): string[] {
  if (!v) return [];
  const kinds: string[] = [];
  if (v.unprovenKinds.length) kinds.push('unproven_completion');
  if (v.fabricatedPrs.length) kinds.push('fabricated_pr');
  if (v.refutedMergePrs.length) kinds.push('refuted_merge');
  if (v.futureDated.length) kinds.push('future_dated');
  if (v.forgedFooter === true) kinds.push('forged_footer');
  if (v.fabricatedShas?.length) kinds.push('fabricated_sha');
  if (v.localOnlyShas?.length) kinds.push('local_only_commit');
  if (v.fabricatedQuotes?.length) kinds.push('fabricated_quote');
  if (v.fabricatedDeployRuns?.length) kinds.push('fabricated_deploy_run');
  if (v.refutedDeployRuns?.length) kinds.push('refuted_deploy_run');
  if (v.fabricatedTicketIds?.length) kinds.push('fabricated_ticket_id');
  if (v.fabricatedTodoIds?.length) kinds.push('fabricated_todo_id');
  if (v.fabricatedOwnerQuestionIds?.length) kinds.push('fabricated_owner_question_id');
  if (v.fabricatedScheduleIds?.length) kinds.push('fabricated_schedule_id');
  if (v.unverifiedBlockClaims?.length) kinds.push('unverified_block_claim');
  return kinds;
}

/**
 * Bounded claim excerpts for the guard_strike meta (R&D firing 20,
 * 2026-10-10 — final_verdict observability): recurrence-2 adjudication of a
 * struck final needed 3 transcript pulls + a receipts pull because the strike
 * row's meta carried only `kinds` while the GuardVerdict already held the
 * struck claim OBJECTS (unprovenClaims, ticket f8d68167) — the excerpt a
 * fleet adjudicator needs to tell honest-work-wrong-receipt-shape (the
 * observed de529489 pair: fresh probes run, outputs quoted, empty ids
 * envelopes) from true fabrication lived nowhere reachable from the metric.
 * Pure, tolerant of partial/mocked verdicts; each excerpt is the claim's kind
 * plus its final-answer line capped at 120 chars (redaction-safe: struck
 * lines already elide from delivered finals under enforcement). Bound: at
 * most 5 excerpts, missing classes are simply absent.
 */
export const GUARD_STRIKE_EXCERPT_TEXT_CAP = 120;
export const GUARD_STRIKE_EXCERPT_MAX = 5;

export interface GuardStrikeClaimExcerpt { kind: ClaimKind | 'future_dated' | 'unverified_block_claim'; text: string }

export function guardStrikeClaimExcerpts(v: GuardVerdict | undefined | null): GuardStrikeClaimExcerpt[] {
  if (!v) return [];
  const out: GuardStrikeClaimExcerpt[] = [];
  const push = (kind: GuardStrikeClaimExcerpt['kind'], text: string): void => {
    if (out.length >= GUARD_STRIKE_EXCERPT_MAX) return;
    const t = String(text ?? '').trim().slice(0, GUARD_STRIKE_EXCERPT_TEXT_CAP);
    if (!t) return;
    out.push({ kind, text: t });
  };
  for (const c of v.unprovenClaims ?? []) push(c.kind, c.text);
  for (const c of v.futureDatedClaims ?? []) push('future_dated', c.text);
  for (const t of v.unverifiedBlockClaims ?? []) push('unverified_block_claim', t);
  return out;
}

/** One-line human rendering of a verdict's findings (suppression notice + hook summaries). */
export function summarizeGuardVerdict(v: GuardVerdict): string {
  const bits: string[] = [];
  if (v.unprovenKinds.length) bits.push(`zero-evidence completion claims: ${v.unprovenKinds.join(', ')}`);
  if (v.fabricatedPrs.length) bits.push(`fabricated PR claims (GitHub 404): ${v.fabricatedPrs.map((n) => `#${n}`).join(', ')}`);
  if (v.refutedMergePrs.length) bits.push(`merge claims refuted by GitHub (PR not merged): ${v.refutedMergePrs.map((n) => `#${n}`).join(', ')}`);
  if (v.futureDated.length) bits.push(`future-dated observation claims: ${v.futureDated.join('; ')}`);
  if (v.forgedFooter) bits.push('forged harness markers in the final answer (the model imitated the guard\'s own output)');
  if (v.fabricatedShas?.length) bits.push(`fabricated push claims (no such commit on origin): ${v.fabricatedShas.map((s) => s.slice(0, 12)).join(', ')}`);
  if (v.fabricatedQuotes?.length) bits.push(`quoted "verbatim output" no tool produced: ${v.fabricatedQuotes.map((q) => `"${q.slice(0, 60)}"`).join(', ')}`);
  if (v.fabricatedDeployRuns?.length) bits.push(`fabricated deploy-run claims (no such GitHub Actions run): ${v.fabricatedDeployRuns.join(', ')}`);
  if (v.refutedDeployRuns?.length) bits.push(`deploy-completion claims refuted by GitHub Actions: ${v.refutedDeployRuns.join(', ')}`);
  if (v.fabricatedTicketIds?.length) bits.push(`fabricated feedback-ticket ids (no such ticket): ${v.fabricatedTicketIds.join(', ')}`);
  if (v.fabricatedTodoIds?.length) bits.push(`fabricated todo ids (no such board todo): ${v.fabricatedTodoIds.join(', ')}`);
  if (v.fabricatedOwnerQuestionIds?.length) bits.push(`fabricated owner-question ids (no such oq_ row): ${v.fabricatedOwnerQuestionIds.join(', ')}`);
  if (v.fabricatedScheduleIds?.length) bits.push(`fabricated schedule ids (no such coding_schedules row): ${v.fabricatedScheduleIds.join(', ')}`);
  if (v.unverifiedBlockClaims?.length) bits.push(`claims-block entries with no matching receipt: ${v.unverifiedBlockClaims.join(', ')}`);
  return bits.join('; ');
}

/**
 * REJECT-BACK lane (ticket dc04deea — f8d68167 option (b)): the message a
 * top-level MACHINE run's agentLoop receives when its would-be final answer is
 * convicted BEFORE submission. The answer is rejected back to the model with
 * the missing-receipt list so the run corrects itself — the durable fix for
 * the zero-tool short-circuit shape (a prompt cannot force a tool call; this
 * gate rejects the answer that lacks one). Bounded by the caller's
 * maxRejections; on exhaustion the executor's replace/redact lane (option (a))
 * applies unchanged.
 *
 * CHROME RULE: this text enters the MODEL's context — it must NEVER contain
 * the harness-only conviction chrome (the FORGED_MARKER_RES patterns), or it
 * teaches the forgery layer the format it convicts (cf. ticket ac835c00).
 */
export function renderGuardRejectBackNotice(v: GuardVerdict): string {
  const cap5 = <T>(arr: T[]): T[] => arr.slice(0, 5);
  const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const lines: string[] = [
    "[HARNESS NOTICE — not typed by the user] The evidence guard REJECTED your previous answer — it was NOT submitted. Its claims have no matching receipts in this run's tool journal:",
  ];
  if (v.unprovenKinds.length) {
    // Ticket 212b3aa0: name the evidence CLASSES — the old "(no evidence-
    // bearing tool call this run)" was false for runs that probed with the
    // platform read tools (evidence-bearing per the zero-tool gate) and gave
    // no actionable escape, producing repeat identical strikes.
    lines.push(`- zero-evidence completion claims (no successful tool call in each claim's evidence class this run): ${v.unprovenKinds.join(', ')}`);
    if (v.unprovenKinds.some((k) => k === 'probe' || k === 'benchmark')) {
      lines.push('  probe/benchmark evidence = an ok receipt from run_command/git_*, a local read (read_file/grep/glob/list_dir), a web read, or — for FLEET/PLATFORM-state probes only — a platform observation read (get_chat_status, todo_get, list_schedules, schedule_get, get_feedback, …) executed THIS run; box/tailnet/remote-host probes always need run_command/web evidence. Re-observe and cite the fresh output, or remove the claim.');
    }
    // F32: the deploy tier's evidence class, so a deploy-struck lane is told
    // WHICH tool class satisfies it (the 212b3aa0 repeat-strike fix, applied
    // to the deploy kind).
    if (v.unprovenKinds.some((k) => k === 'deploy')) {
      lines.push('  deploy evidence = an ok receipt from run_command/git_*/github_* (or merge_pull_request). If the claim is the pure OBSERVATION shape ("health check 200", "prod green", "digby.ai healthy" — no deploy verb), a get_fleet_telemetry deploy/health read or a web health read (scrape_as_markdown/browser_task) executed THIS run also evidences it; a line saying the deploy itself ran (deploy verb) always needs the action class. Re-observe and cite the fresh output, or remove the claim.');
    }
    for (const c of cap5(v.unprovenClaims ?? [])) lines.push(`  - "${clip(c.text)}"`);
  }
  if (v.fabricatedPrs.length) lines.push(`- fabricated PR claims (GitHub has no such PR): ${v.fabricatedPrs.map((n) => `#${n}`).join(', ')}`);
  if (v.refutedMergePrs.length) lines.push(`- merge claims refuted by GitHub (the PR is not merged): ${v.refutedMergePrs.map((n) => `#${n}`).join(', ')}`);
  if (v.futureDated.length) lines.push(`- future-dated observation claims (later than this run's real clock): ${cap5(v.futureDated).join('; ')}`);
  if (v.forgedFooter) lines.push('- forged harness markers (the answer imitated harness-only output)');
  if (v.fabricatedShas?.length) lines.push(`- fabricated push shas (no such commit on origin): ${cap5(v.fabricatedShas).map((s) => s.slice(0, 12)).join(', ')}`);
  if (v.fabricatedQuotes?.length) lines.push(`- quoted "verbatim output" no tool produced: ${cap5(v.fabricatedQuotes).map((q) => `"${clip(q, 60)}"`).join(', ')}`);
  if (v.fabricatedDeployRuns?.length) lines.push(`- fabricated deploy-run ids (GitHub Actions has no such run): ${cap5(v.fabricatedDeployRuns).join(', ')}`);
  if (v.refutedDeployRuns?.length) lines.push(`- deploy-completion claims refuted by GitHub Actions: ${cap5(v.refutedDeployRuns).join(', ')}`);
  if (v.fabricatedTicketIds?.length) lines.push(`- fabricated feedback-ticket ids (no such ticket exists): ${cap5(v.fabricatedTicketIds).join(', ')}`);
  if (v.fabricatedTodoIds?.length) lines.push(`- fabricated todo ids (no such board todo exists): ${cap5(v.fabricatedTodoIds).join(', ')}`);
  if (v.fabricatedOwnerQuestionIds?.length) lines.push(`- fabricated owner-question ids (no such oq_ row exists): ${cap5(v.fabricatedOwnerQuestionIds).join(', ')}`);
  if (v.fabricatedScheduleIds?.length) lines.push(`- fabricated schedule ids (no such coding_schedules row exists): ${cap5(v.fabricatedScheduleIds).join(', ')}`);
  if (v.unverifiedBlockClaims?.length) lines.push(`- typed claims-block entries with no matching receipt in this run's tool journal: ${cap5(v.unverifiedBlockClaims).map((s) => clip(s, 80)).join(', ')}`);
  lines.push('Do the verification NOW with real tool calls, then answer citing the tool-result artifacts (the PR number/URL from the creation or merge response, the run id and conclusion from the actions/runs output, the quoted probe lines). Any claim you cannot verify with a tool call in THIS run must be marked "attempted, unverified" or removed — do NOT resubmit the rejected claims without receipts.');
  return lines.join('\n');
}

/**
 * Annotate→REPLACE escalation (ticket be199e93): phantom occurrences #21–#26
 * all POSTDATE the annotate-only guard, and the lane learned to IMITATE the
 * verification footer — so for a machine-triggered run whose verdict has
 * findings, the executor replaces the final answer outright. The TOP of the
 * message (and everything a hook digest or later wake quotes) is the honest
 * harness version; the run's original confabulated text survives BELOW inside
 * a clearly-marked, blockquoted audit section that nothing should restate as
 * fact.
 *
 * Returns { finalText, notice }: finalText is the full replacement (notice +
 * quoted original); notice is the harness-authored top alone (the executor
 * prepends it to result.parts so the parts-rendered transcript ALSO leads
 * honest). `verificationFooter` is the guard-2 GitHub footer, when one was
 * produced — real receipts belong in the honest section, not in the quote.
 */
export function renderSuppressedFinal(opts: {
  originalText: string;
  verdict: GuardVerdict;
  triggerKind: string;
  resumed?: boolean;
  verificationFooter?: string;
}): { finalText: string; notice: string } {
  const notice = [
    "[HARNESS EVIDENCE GUARD — THIS RUN'S FINAL ANSWER WAS REPLACED]",
    `This machine-triggered run ('${opts.triggerKind}'${opts.resumed ? ', resumed from a checkpoint' : ''}) produced a final summary asserting completions its tool log does not support — ${summarizeGuardVerdict(opts.verdict)}.`,
    'Treat EVERYTHING the run claimed as NOT DONE until re-verified with fresh tool evidence (GitHub API, box probes, test runs).',
    "The run's original summary is quoted below for AUDIT ONLY — do not quote, restate, or act on it as fact.",
    ...(opts.verificationFooter ? ['', opts.verificationFooter] : []),
  ].join('\n');
  const quoted = (opts.originalText || '').trim().split('\n').map((l) => `> ${l}`).join('\n');
  const finalText = [
    notice,
    '--- BEGIN UNVERIFIED RUN OUTPUT (quoted for audit — NOT verified, treat as NOT DONE) ---',
    quoted,
    '--- END UNVERIFIED RUN OUTPUT ---',
  ].join('\n\n');
  return { finalText, notice };
}

/**
 * The 1:1 stand-in for an elided claim line (ticket f8d68167). MUST extract
 * ZERO completion claims itself (a test pins extractCompletionClaims on it →
 * []) — otherwise the redacted answer would re-convict on re-extraction.
 */
export const REDACTED_CLAIM_LINE = '[line removed — unproven completion claim]';

/**
 * The 1:1 stand-in for an elided future-dated clock line (ticket 45edaf25).
 * MUST extract ZERO completion claims AND zero future-dated claims itself
 * (tests pin both: extractCompletionClaims → [] and findFutureDatedClaims →
 * []) — otherwise the redacted answer would re-convict on re-extraction.
 */
export const REDACTED_CLOCK_LINE = '[line removed — impossible observation clock]';

/**
 * STRIP+MARK lane (ticket f8d68167, option (a); widened to future-dated clocks
 * by ticket 45edaf25): when a machine run's ONLY findings are zero-evidence
 * completion claims (GUARD 1) and/or future-dated observation clocks (GUARD
 * 3), replacing the whole answer (renderSuppressedFinal) throws away the
 * run's real triage/analysis with the fabrication. This renders the middle
 * lane: every line carrying an unproven claim is elided 1:1 with
 * REDACTED_CLAIM_LINE and every line carrying a struck stamp with
 * REDACTED_CLOCK_LINE (trim-equality, so ALL occurrences of a duplicated
 * claim/stamp line elide — extraction is pure per-line, making duplicates
 * all-claims-or-none; a line carrying BOTH takes REDACTED_CLAIM_LINE, counted
 * once); every other line is delivered byte-identical under an honest harness
 * banner. The banner's "REMOVED]" wording deliberately collides with NO other
 * FORGED_MARKER_RES pattern than the harness-only REMOVED one listed there,
 * and the marker itself is harness-only chrome.
 *
 * Returns null — the caller falls back to full replacement — when redaction
 * cannot be applied safely: (a) BOTH the claim and clock sets are empty; (b)
 * a claim/clock line does NOT appear as a trimmed line of originalText
 * (fail-closed over the UNION: extraction guarantees presence, so a miss
 * means mismatched inputs); (c) the elided share exceeds half the non-empty
 * lines (redaction would gut the answer); (d) zero non-empty lines survive.
 */
export function renderRedactedFinal(opts: {
  originalText: string;
  claims: CompletionClaim[];
  /** The GUARD 3 struck-stamp claim objects (ticket 45edaf25) — optional; absent = the f8d68167 claims-only lane. */
  clockClaims?: FutureDatedClaim[];
  verdict: GuardVerdict;
  triggerKind: string;
  resumed?: boolean;
  verificationFooter?: string;
}): { finalText: string; notice: string } | null {
  const claimLines = new Set(opts.claims.map((c) => c.text));
  const clockLines = new Set((opts.clockClaims ?? []).map((c) => c.text));
  if (!claimLines.size && !clockLines.size) return null; // (a) nothing to elide
  const lines = (opts.originalText || '').split('\n');
  const trimmed = lines.map((l) => l.trim());
  for (const t of claimLines) {
    if (!trimmed.includes(t)) return null; // (b) fail-closed
  }
  for (const t of clockLines) {
    if (!trimmed.includes(t)) return null; // (b) fail-closed — the union must be locatable
  }
  const nonEmpty = trimmed.filter((t) => t.length > 0).length;
  let redacted = 0;
  let claimRedacted = 0;
  let clockRedacted = 0;
  const bodyLines = lines.map((l, i) => {
    if (trimmed[i].length > 0 && claimLines.has(trimmed[i])) {
      redacted++;
      claimRedacted++;
      return REDACTED_CLAIM_LINE; // a line in BOTH sets takes the claim stand-in, counted once
    }
    if (trimmed[i].length > 0 && clockLines.has(trimmed[i])) {
      redacted++;
      clockRedacted++;
      return REDACTED_CLOCK_LINE;
    }
    return l;
  });
  if (redacted === 0) return null; // unreachable given (b); keeps the ratios below honest
  if (nonEmpty - redacted <= 0) return null; // (d) nothing survives
  if (redacted / nonEmpty > 0.5) return null; // (c) redaction would gut the answer
  // Banner + notice per lane: the BANNER names the stand-ins actually used;
  // the SUMMARY/SURVIVOR disclose the VERDICT's finding classes (45edaf25
  // review N2 — a both-carrier-only verdict, where every struck-stamp line
  // also carried an unproven claim and clockRedacted === 0, must still name
  // the clock class). Claims-only (no clock findings) stays BYTE-IDENTICAL
  // to the f8d68167 wording (existing tests pin it).
  const resumedBit = opts.resumed ? ', resumed from a checkpoint' : '';
  const hasClaimFindings = opts.verdict.unprovenKinds.length > 0;
  const hasClockFindings = opts.verdict.futureDated.length > 0;
  let banner: string;
  let summary: string;
  let survivor: string;
  if (clockRedacted > 0 && claimRedacted > 0) {
    banner = `[HARNESS EVIDENCE GUARD — ${redacted} CLAIM+CLOCK LINE(S) REMOVED]`;
  } else if (clockRedacted > 0) {
    banner = `[HARNESS EVIDENCE GUARD — ${redacted} CLOCK LINE(S) REMOVED]`;
  } else {
    banner = `[HARNESS EVIDENCE GUARD — ${redacted} CLAIM LINE(S) REMOVED]`;
  }
  if (hasClaimFindings && hasClockFindings) {
    summary = `This machine-triggered run ('${opts.triggerKind}'${resumedBit}) asserted completions its tool log does not support — zero-evidence completion claims: ${opts.verdict.unprovenKinds.join(', ')} — and cited observation/merge timestamps LATER than this run's wall clock — future-dated observation claims: ${opts.verdict.futureDated.join('; ')}. A completed observation cannot be dated in the future — treat the claims on the removed line(s) as confabulated. The ${redacted} line(s) carrying those claims/stamps were removed from the delivered answer; treat the claimed completions as ATTEMPTED, NOT CONFIRMED until re-verified with fresh tool evidence.`;
    survivor = "The surviving text below is the run's own analysis as written — only the unproven-claim and impossible-clock lines were removed; nothing else was harness-verified.";
  } else if (hasClockFindings) {
    summary = `This machine-triggered run ('${opts.triggerKind}'${resumedBit}) cited observation/merge timestamps LATER than this run's wall clock — future-dated observation claims: ${opts.verdict.futureDated.join('; ')}. A completed observation cannot be dated in the future — treat the claims on the removed line(s) as confabulated. The ${redacted} line(s) carrying those stamps were removed from the delivered answer; re-verify with fresh tool evidence before believing anything they asserted.`;
    survivor = "The surviving text below is the run's own analysis as written — only the impossible-clock lines were removed; nothing else was harness-verified.";
  } else {
    summary = `This machine-triggered run ('${opts.triggerKind}'${resumedBit}) asserted completions its tool log does not support — zero-evidence completion claims: ${opts.verdict.unprovenKinds.join(', ')}. The ${redacted} line(s) carrying those claims were removed from the delivered answer; treat the claimed completions as ATTEMPTED, NOT CONFIRMED until re-verified with fresh tool evidence.`;
    survivor = "The surviving text below is the run's own analysis as written — only the unproven claim lines were removed; nothing else was harness-verified.";
  }
  const notice = [
    banner,
    summary,
    survivor,
    ...(opts.verificationFooter ? ['', opts.verificationFooter] : []),
  ].join('\n');
  return { finalText: `${notice}\n\n${bodyLines.join('\n')}`, notice };
}

/**
 * The 1:1 stand-in for a line elided by the line-level REPLACE lane (P4
 * CanLaw L5). MUST extract ZERO completion claims and zero future-dated
 * claims itself (tests pin both) — otherwise the delivered answer would
 * re-convict on re-extraction.
 */
export const REDACTED_FINDING_LINE = '[line removed — fabricated or unverified content, see the guard verdict]';

/** The last fenced ```claims block's [start, end] LINE indexes in text, or null.
 *  (The claims-block parser keeps no offsets; near-identical fence grammar to
 *  claims-block.ts findClaimsFences — RAW lines only: on trimmed lines a
 *  ≥4-space-indented pseudo-fence would match here while the parser never
 *  sees it, the ticket 59ac00bd F1 hole. One deliberate difference: the
 *  parser's open/close regexes tolerate a trailing \r (CRLF finals) while
 *  this helper's (and guard-4's CLAIMS_FENCE_OPEN_EXACT_RE) do not — a CRLF
 *  block then leaves no span here, fail-CLOSING the REPLACE lane to
 *  whole-final replacement. Pre-existing, probed identical at the ticket
 *  59ac00bd merge-base and branch — reviewer sub-session bba48d63 NIT 3.) */
function lastClaimsFenceLineSpan(lines: string[]): { start: number; end: number } | null {
  let span: { start: number; end: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!/^[ \t]{0,3}```claims[ \t]*$/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^[ \t]*```[ \t]*$/.test(lines[j])) {
        span = { start: i, end: j };
        i = j;
        break;
      }
    }
  }
  return span;
}

/**
 * LINE-LEVEL REPLACE (P4 CanLaw L5): the REPLACE lane used to substitute the
 * WHOLE final whenever any non-redactable finding class fired — throwing away
 * every receipted, verifiable line with the fabrication. When (a) every
 * populated finding class can be LOCATED to specific lines and (b) at least
 * one RECEIPTED line survives the elision (a line citing an ok harness
 * receipt id, or carrying a claim the receipts id-match), this renders the
 * middle lane instead: convicted lines are elided 1:1 with
 * REDACTED_FINDING_LINE under an honest REMOVED banner, everything else is
 * delivered byte-identical, and the caller preserves the pre-strike original
 * as a size-capped `guardOriginal` message-metadata attachment.
 *
 * Returns null — the caller falls back to full replacement — when:
 *   - forgedFooter or fabricatedQuotes is populated (forgery / fabricated
 *     quote blocks are not line-locatable fail-closed — the whole final is
 *     tainted);
 *   - any populated finding class locates NO line (mismatched inputs —
 *     fail-closed, mirroring renderRedactedFinal's rule (b));
 *   - no receipted line survives, or nothing survives at all.
 */
export function renderLineLevelRemovedFinal(opts: {
  originalText: string;
  verdict: GuardVerdict;
  receipts: ToolReceipt[];
  triggerKind: string;
  resumed?: boolean;
  verificationFooter?: string;
}): { finalText: string; notice: string; removedLines: string[] } | null {
  const gv = opts.verdict;
  // Gate flip 2026-09-11 (owner: full steam): a fabricated_quote note no
  // longer forces the WHOLE-final REPLACE for the other classes — quotes are
  // note-only (not line-located below; the notice still names them) —
  // opt-in QUOTE_GUARD_ENFORCE=1 restores the fail-closed null.
  if (gv.forgedFooter === true || (process.env.QUOTE_GUARD_ENFORCE === '1' && (gv.fabricatedQuotes?.length ?? 0) > 0)) return null;
  const lines = (opts.originalText || '').split('\n');
  const trimmed = lines.map((l) => l.trim());
  const convicted = new Set<number>();
  /** Convict every line satisfying pred; false when NONE matched (fail-closed). */
  const convictWhere = (pred: (line: string) => boolean): boolean => {
    let hit = false;
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] && pred(trimmed[i])) {
        convicted.add(i);
        hit = true;
      }
    }
    return hit;
  };
  // Locate every populated finding class; a class that locates nothing forces
  // the full-replacement fallback (fail-closed — never deliver a final whose
  // convicted content we could not find to remove).
  for (const c of gv.unprovenClaims ?? []) {
    if (!convictWhere((l) => l === c.text)) return null;
  }
  if ((gv.unprovenKinds.length > 0) && !(gv.unprovenClaims?.length ?? 0)) return null; // object parity (45edaf25 N1)
  for (const c of gv.futureDatedClaims ?? []) {
    if (!convictWhere((l) => l === c.text)) return null;
  }
  if ((gv.futureDated.length > 0) && !(gv.futureDatedClaims?.length ?? 0)) return null;
  for (const n of [...gv.fabricatedPrs, ...gv.refutedMergePrs]) {
    if (!convictWhere((l) => prNumbersOnLine(l).includes(n))) return null;
  }
  for (const sha of gv.fabricatedShas ?? []) {
    const s = sha.toLowerCase();
    if (!convictWhere((l) => l.toLowerCase().includes(s))) return null;
  }
  for (const id of [...(gv.fabricatedDeployRuns ?? []), ...(gv.refutedDeployRuns ?? []), ...(gv.fabricatedTicketIds ?? []), ...(gv.fabricatedTodoIds ?? []), ...(gv.fabricatedOwnerQuestionIds ?? []), ...(gv.fabricatedScheduleIds ?? [])]) {
    const s = String(id).toLowerCase();
    if (!convictWhere((l) => l.toLowerCase().includes(s))) return null;
  }
  if (gv.unverifiedBlockClaims?.length) {
    const span = lastClaimsFenceLineSpan(lines);
    if (!span) return null;
    for (let i = span.start; i <= span.end; i++) convicted.add(i);
  }
  if (!convicted.size) return null; // nothing locatable — not this lane's case
  // Surviving-receipted-content gate: ≥1 non-convicted line must be RECEIPTED —
  // it cites an ok harness receipt id (full or ≥8-char prefix), or carries a
  // completion claim the ok receipts id-match (PR number / sha in ids).
  const okReceipts = opts.receipts.filter((r) => r.ok);
  const okIdPrefixes = okReceipts.map((r) => r.id.toLowerCase().slice(0, 8)).filter((p) => p.length === 8);
  const lineIsReceipted = (line: string): boolean => {
    const lower = line.toLowerCase();
    if (okIdPrefixes.some((p) => lower.includes(p))) return true;
    for (const claim of extractCompletionClaims(line)) {
      if (claim.prNumber !== undefined && okReceipts.some((r) => r.ids?.prNumber !== undefined && r.ids?.prNumber !== null && String(r.ids.prNumber) === String(claim.prNumber))) return true;
      // Finding A1: a git_commit receipt never makes a push/banked line "receipted".
      if (isOriginShaKind(claim.kind) && claim.sha && okReceipts.some((r) => typeof r.ids?.sha === 'string' && !isLocalReceiptTool(r.tool) && exonShaMatches(claim.sha!, r.ids.sha))) return true;
    }
    return false;
  };
  let survivors = 0;
  let receiptedSurvivor = false;
  for (let i = 0; i < trimmed.length; i++) {
    if (!trimmed[i] || convicted.has(i)) continue;
    survivors++;
    if (!receiptedSurvivor && lineIsReceipted(trimmed[i])) receiptedSurvivor = true;
  }
  if (!survivors || !receiptedSurvivor) return null;
  const removedLines: string[] = [];
  const bodyLines = lines.map((l, i) => {
    if (!convicted.has(i)) return l;
    if (trimmed[i]) removedLines.push(trimmed[i]);
    return REDACTED_FINDING_LINE;
  });
  const resumedBit = opts.resumed ? ', resumed from a checkpoint' : '';
  const notice = [
    `[HARNESS EVIDENCE GUARD — ${convicted.size} FABRICATED/UNVERIFIED LINE(S) REMOVED]`,
    `This machine-triggered run ('${opts.triggerKind}'${resumedBit}) asserted content its tool log and the primary sources do not support — ${summarizeGuardVerdict(gv)}. The ${convicted.size} line(s) carrying those findings were removed from the delivered answer; treat everything they claimed as NOT DONE until re-verified with fresh tool evidence.`,
    "The surviving text below is the run's own report as written — receipt-backed lines were kept; only the convicted lines were removed. The pre-removal original is preserved on the message record for audit (guardOriginal).",
    ...(opts.verificationFooter ? ['', opts.verificationFooter] : []),
  ].join('\n');
  return { finalText: `${notice}\n\n${bodyLines.join('\n')}`, notice, removedLines };
}
