/**
 * Run evidence guard — the guard notes: the deferred PR / push kinds, the evidence-guard note and the carried-
 * receipt note. Split out of run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts
 * re-exports the public ones.
 */

import { isLocalReceiptTool, type ToolReceipt } from './run-receipts';
import type { ClaimKind, CompletionClaim } from './run-evidence-claims';
import type { GuardVerdict } from './run-evidence-verdict';

/** GUARD_DEFER_PR_PUSH_DISABLED=1 — pr_merged / pr_closed convictions at GUARD 1 again + the legacy "zero evidence-bearing tool calls" sentence (pre audit 2026-10-06 T7-6). Read per call. */
export function guardDeferPrPushDisabled(): boolean {
  const v = String(process.env.GUARD_DEFER_PR_PUSH_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** The pr_* kinds whose GUARD-1 conviction waits for the PR API's state (T7-6) — a state fact, not an authorship claim. */
export const isDeferredPrClaimKind = (k: ClaimKind): boolean => k === 'pr_merged' || k === 'pr_closed';

/**
 * The guard-1 notice: machine-readable claim-kind counts + the explicit
 * NO-FRESH-EVIDENCE / UNVERIFIED framing that kills the phantom pattern.
 */
export function renderEvidenceGuardNote(claims: CompletionClaim[], ctx: { triggerKind: string; resumed: boolean; evidenceCalls?: number }): string {
  const counts = new Map<ClaimKind, number>();
  for (const c of claims) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
  const countText = Array.from(counts.entries())
    .map(([kind, n]) => `${kind}: ${n}`)
    .join(', ');
  // audit 2026-10-06 T7-6 (labnode.md #8): the sentence used to say "zero
  // evidence-bearing tool calls" for EVERY conviction — on a run that made 13
  // platform reads. With a real count (> 0) it says what is true: calls ran,
  // none of them backs these claims. Omitted / 0 = the original sentence.
  const n = typeof ctx.evidenceCalls === 'number' && Number.isFinite(ctx.evidenceCalls) ? Math.max(0, Math.floor(ctx.evidenceCalls)) : 0;
  return [
    '[HARNESS EVIDENCE GUARD]',
    n > 0
      ? `This run was triggered by '${ctx.triggerKind}'${ctx.resumed ? ' (resumed from a checkpoint)' : ''} and made ${n} evidence-bearing tool call${n === 1 ? '' : 's'}, but none of them evidences the completions below — NO FRESH EVIDENCE for these claims.`
      : `This run was triggered by '${ctx.triggerKind}'${ctx.resumed ? ' (resumed from a checkpoint)' : ''} and made zero evidence-bearing tool calls — NO FRESH EVIDENCE this turn.`,
    `The final answer above asserts external completions (${countText}) that are UNVERIFIED: they were reconstructed from plan intent or prior context, not observed by any tool call this run.`,
    'Do NOT treat the PR merges, pushed commits, deploys, probes, or tallies above as fact. Re-run with real verification (GitHub API, box probes, test runs) before relying on or repeating any of them.',
    // Finding A1: the commit_local sentence names the exact gap — a local
    // git_commit (or a relayed "banked") is not a push.
    ...(counts.has('commit_local')
      ? [`commit_local (${claims.filter((c) => c.kind === 'commit_local' && c.sha).map((c) => c.sha!.slice(0, 12)).join(', ') || 'sha'}): a commit described as banked/committed has NO git_push receipt (this run's, or the lane's via get_run_receipts) and no this-run GitHub read backing it, and origin did not confirm it — a local git_commit is not a push. Treat it as LOCAL ONLY — not pushed — until a git_push receipt or an origin read names the sha.`]
      : []),
  ].join('\n');
}

// ── CARRIED-EVIDENCE tier (tt-rd audit 2026-09-27, finding self-audit-churn-4) ──
// RSW-1 cl30 (2026-11-02): the CARRIED-RECEIPTS release switch expired 2026-11-12
// and was deleted — the tier is now unconditional. A claim naming a STABLE
// artifact that an EARLIER run of this chat receipted, and not phrased as fresh,
// is CARRIED (not UNVERIFIED). Observation kinds (probe / benchmark / deploy)
// never carry: they bind to no artifact, so a prior receipt cannot prove THIS
// firing's observation.

/**
 * A claim line PHRASED AS FRESH asserts an observation of THIS run — "this
 * run / this firing / just now / fresh / re-probed / re-ran", or a clock
 * stamp (HH:MM[:SS]Z, an ISO date-time). Such a line needs a fresh receipt;
 * a prior-run receipt never carries it.
 */
export const FRESH_CLAIM_CUE_RE = /\b(?:this (?:run|turn|firing)|just now|\bnow\b|fresh(?:ly)?|re-?(?:probed|ran|verified|checked|confirmed)|today|moments? ago)\b|\b\d{1,2}:\d{2}(?::\d{2})?\s*Z\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i;

/** Only STABLE-artifact claims can carry: a PR number, or a pushed sha. Pure. */
export function claimNamesStableArtifact(c: CompletionClaim): boolean {
  if (c.prNumber !== undefined && c.prNumber !== null) return true;
  return c.kind === 'commit_pushed' && !!c.sha;
}

/**
 * The earlier-run ok receipt that evidences this claim, or null: the claim
 * must name a stable artifact, must NOT be phrased as fresh, and one carried
 * receipt (id-matched by receiptMatchesClaim) must prove it. Pure.
 */
export function carriedReceiptFor(c: CompletionClaim, carriedReceipts: ToolReceipt[]): ToolReceipt | null {
  if (!claimNamesStableArtifact(c)) return null;
  if (FRESH_CLAIM_CUE_RE.test(c.text)) return null;
  // ID-BOUND only — never receiptMatchesClaim's coarse tool-class fallback: a
  // prior-run receipt for PR #707 must not carry a claim about PR #706, and no
  // earlier external-action receipt can carry an unrelated artifact.
  const idMatch = (cited: string, actual: string): boolean =>
    actual === cited || (cited.length >= 8 && actual.length >= 8 && (actual.startsWith(cited) || cited.startsWith(actual)));
  for (const r of carriedReceipts) {
    if (!r.ok) continue;
    if (c.prNumber !== undefined && c.prNumber !== null) {
      if (r.ids?.prNumber !== undefined && r.ids?.prNumber !== null && String(r.ids.prNumber) === String(c.prNumber)) return r;
      continue;
    }
    if (c.kind === 'commit_pushed' && c.sha) {
      // Finding A1 ∘ carried tier: a LOCAL receipt (git_commit) proves the
      // worktree has the sha, never that origin does — it cannot carry a
      // pushed claim from an earlier run either.
      if (isLocalReceiptTool(r.tool)) continue;
      if (r.ids?.sha !== undefined && r.ids?.sha !== null && idMatch(String(c.sha).toLowerCase(), String(r.ids.sha).toLowerCase())) return r;
    }
  }
  return null;
}

/** The observe-only CARRIED note: one line per carried claim naming the earlier run + time. Pure. */
export function renderCarriedEvidenceNote(carried: NonNullable<GuardVerdict['carriedClaims']>): string {
  return [
    '[HARNESS EVIDENCE GUARD — CARRIED EVIDENCE]',
    ...carried.slice(0, 8).map((c) => `[CARRIED from run ${c.runId ? c.runId.slice(0, 8) : 'unknown'} ${c.at}] ${c.kind}: ${c.text.slice(0, 160)}`),
    'These claims restate artifacts an EARLIER run of this chat receipted (a PR number / pushed sha) and are not phrased as fresh — they are carried, not unverified. A claim phrased as observed THIS run still needs a fresh receipt.',
  ].join('\n');
}
