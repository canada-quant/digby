/**
 * Phantom-fabrication evidence guard (feedback cluster be0b5271 — 19 occurrences).
 *
 * THE BUG: an interrupted scheduled coding run resumes and reconstructs its
 * final summary from PLAN INTENT rather than fresh evidence — it "remembers"
 * the plan's completion state and fabricates PR merges, merge shas, exact
 * timestamps, and box-probe results it never observed (ticket 1b605132:
 * "PR #224 squash-merged at 4:19:21 AM, sha 84fe3ae0 … Box probe 03:07:22 …
 * md5 50dd0c04" — all invented; the real PR was never merged). The phantom
 * signature: a final answer full of completion claims backed by ZERO
 * evidence-bearing tool calls in the run's transcript.
 *
 * THE GUARD (three deterministic layers, wired at the executor finalize seam):
 *   1. extractCompletionClaims / findUnprovenClaims — line-level claim
 *      extraction (PR merges/creates/closes, deploys, box probes, benchmark
 *      tallies, bare commit-sha pushes) + the zero-evidence cross-check.
 *      Negation is WINDOWED for
 *      every kind: only a negation cue in the ~40 chars IMMEDIATELY
 *      PRECEDING the verb/evidence keyword suppresses that match — a
 *      trailing "…though the probe did not pass" still claims, while
 *      "did not merge PR #224", "the deploy is not live" and "probe found
 *      nothing active" are honestly negative and claim nothing. A
 *      MACHINE-triggered run (schedule/hook/auto-resume — never a user
 *      turn) whose claims have no evidence gets an explicit HARNESS
 *      EVIDENCE GUARD notice appended.
 *   2. renderEvidenceGuardNote — the guard-1 notice text (claim-kind counts,
 *      NO FRESH EVIDENCE this turn, every claim marked UNVERIFIED). Evidence
 *      is PER-KIND: delegate/delegate_parallel evidence ALL kinds (subagents
 *      have real tools); pr_merged/pr_created/pr_closed/commit_pushed claims
 *      demand an external-action tool call (run_command, git_*,
 *      open_pull_request, merge_pull_request, github_*); deploy claims take
 *      that same action class, and — for the pure OBSERVATION shape only
 *      ("health check 200", "prod green", "digby.ai healthy", no deploy verb;
 *      F32 2026-10-22, EVIDENCE_GUARD_DEPLOY_OBSERVATION_DISABLED=1 to
 *      restore) — the deploy-health observation reads (get_fleet_telemetry,
 *      scrape_as_markdown, scrape_batch, browser_task); probe/benchmark
 *      claims also accept local reads
 *      (read_file/list_dir/glob/grep) and web reads (search_engine,
 *      scrape_as_markdown, scrape_batch, web_pipe, youtube_pipe,
 *      browser_task) and computer-use observations (computer_task —
 *      ticket 2ab33824). update_plan/search_memory/search_code_semantic/
 *      ask_user evidence NOTHING. GUARD 1 resolves machine-run claims against
 *      tool RECEIPTS first; probe/benchmark claims a receipt cannot match
 *      (observation tools leave none) fall back to this tier (2ab33824), as
 *      does the deploy-OBSERVATION shape (F32).
 *   3. verifyPrClaims / renderVerificationFooter — EVERY claimed PR (any
 *      trigger) is checked against the GitHub API and annotated per CLAIMED
 *      KIND (extractPrClaimKinds): merge claims get the real sha/merged_at
 *      receipt or an UNVERIFIED flag; create claims are CONFIRMED by an
 *      existing open PR; close claims are CONFIRMED by a closed-unmerged
 *      PR; 404s are flagged fabricated. Mixed kinds on one number render
 *      the highest-stakes verdict (pr_merged > pr_closed > pr_created).
 *
 * Hard constraints: NO prisma, NO config/env, NO LLM calls — deterministic
 * pure functions plus best-effort async verifications that NEVER throw (the
 * GitHub primary-source family — pulls/commits/actions-runs — and the
 * INJECTED feedback-ticket existence resolver of guard 6; token missing /
 * network down / non-GitHub provider → 'unavailable', never a run failure).
 * MessagePart is a TYPE-ONLY import: the real agent module graph is too
 * heavy for tests.
 */


import { parseClaimsBlock } from './claims-block';
// SEC-10 (2026-11-20): the guard was split by responsibility into sibling run-evidence-*.ts modules (pure moves):
// claims (completion-claim extraction + evidence matching), clock (future-dated claims), notes, quotes (quoted
// output checks), verify (PR / push / deploy-run verification), citations (ticket / todo / question / schedule
// ids), verdict (the GuardVerdict + its renderings), apply (applyCompletionClaimGuard) and claims-block (the
// [CLAIMS] block lane + the reject-back evaluation). This file stays the public entry and re-exports everything it
// exported; no split module imports back from it.
export {
  MAX_VERIFY_PRS, extractPrRepoQualifiers, isPlausibleRepoAlias, prRepoAliasMentions, extractPrRepoHints,
  extractPrRepoEvidenceBindings, githubReadingOkCallInputs, extractCompletionClaims, extractPrClaimKinds, extractPrNumbers,
  claimHasEvidence, findUnprovenClaims,
} from './run-evidence-claims';
export type { ClaimKind, CompletionClaim } from './run-evidence-claims';
export {
  estimateGovernedStamp, afterEventCueLine, schedFiringGovernedStamp, findFutureDatedClaims,
  EVIDENCE_CLOCK_MAX_LEAD_MS, evidenceClockMs,
} from './run-evidence-clock';
export type { FutureDatedClaim } from './run-evidence-clock';
export {
  guardDeferPrPushDisabled, renderEvidenceGuardNote, FRESH_CLAIM_CUE_RE, claimNamesStableArtifact,
  carriedReceiptFor, renderCarriedEvidenceNote,
} from './run-evidence-notes';
export {
  MAX_FLAGGED_QUOTES, findUnmatchedQuotedOutputs, toolTextsFromMessages, priorToolTextsFromCheckpoint,
  renderQuotedOutputNote,
} from './run-evidence-quotes';
export type { UnmatchedQuote } from './run-evidence-quotes';
export {
  verifyPrClaims, renderVerificationFooter, MAX_VERIFY_SHAS, verifyPushClaims, renderPushVerificationFooter,
  extractDeployRunClaims, MAX_VERIFY_DEPLOY_RUNS, haystackShowsDeployState, verifyDeployRunClaims,
  renderDeployVerificationFooter,
} from './run-evidence-verify';
export type {
  PrVerification, PushVerification, DeployRunClaimedState, DeployRunClaim, DeployRunVerification,
} from './run-evidence-verify';
export {
  extractTicketIdCitations, extractTodoIdCitations, extractOwnerQuestionCitations, extractScheduleIdCitations,
} from './run-evidence-citations';
export type { TicketIdCitation, BoardIdCitation } from './run-evidence-citations';
export {
  verdictHasFindings, enforceableVerdict, guardFindingKinds, GUARD_STRIKE_EXCERPT_TEXT_CAP,
  GUARD_STRIKE_EXCERPT_MAX, guardStrikeClaimExcerpts, summarizeGuardVerdict, renderGuardRejectBackNotice,
  renderSuppressedFinal, REDACTED_CLAIM_LINE, REDACTED_CLOCK_LINE, renderRedactedFinal, REDACTED_FINDING_LINE,
  renderLineLevelRemovedFinal,
} from './run-evidence-verdict';
export type { GuardVerdict, GuardStrikeClaimExcerpt } from './run-evidence-verdict';
export {
  observedRunReceiptEvidence, citedReceiptProvesClaim, relayBindsClaimContent, applyCompletionClaimGuard,
} from './run-evidence-apply';
export {
  evaluateFinalCandidateForRejectBack, claimsBlockLane, applyClaimsBlockLane,
} from './run-evidence-claims-block';
export type { ClaimsBlockLaneResult } from './run-evidence-claims-block';
// Re-export for the supervisor chat seam (chat-agent.service.ts imports both
// from here — the guard is the module's public surface).
export { parseClaimsBlock };
