/**
 * Run evidence guard — completion-claim extraction (PR merge / create / close, deploy, probe, bench, commit / push)
 * with the negation / intent / absence readers, the PR repo qualifiers, and the claim-has-evidence match against
 * the run's tool calls. Split out of run-evidence-guard.ts (SEC-10, 2026-11-20; a pure move); run-evidence-guard.ts
 * re-exports the public ones.
 */

import type { MessagePart } from './agent';
import { isLocalReceiptTool, RUN_COMMAND_OK_BANNER_RE, receiptInputHash, type ToolReceipt } from './run-receipts';
import { NON_EVIDENCE_TOOLS, PLATFORM_OBSERVE_TOOLS, INFRA_PROBE_SUBJECT_RE, fleetTelemetryEvidencesInfraProbe, isDeployObservationClaimText, DEPLOY_HEALTH_OBSERVATION_TOOLS, DEPLOY_HEALTH_SURFACE_RE, deployObservationTierDisabled } from './evidence-tools';

// ── Layer 1: claim extraction ───────────────────────────────────────────────

export type ClaimKind = 'pr_merged' | 'pr_created' | 'pr_closed' | 'deploy' | 'probe' | 'benchmark' | 'commit_pushed' | 'commit_local';

export interface CompletionClaim {
  kind: ClaimKind;
  prNumber?: number;
  /** The claimed git sha (commit_pushed / commit_local claims only). */
  sha?: string;
  /** The final-answer line the claim was extracted from (trimmed). */
  text: string;
}

/** Cap on GitHub verification calls per final answer (one GET per PR). */
export const MAX_VERIFY_PRS = 5;

// A PR/pull-request number: "PR #224", "PR 224", "pull request 224", "pull/224"
// (the global matching variant lives inside prNumbersOnLine).
// Completion verbs (either order in the clause: "PR #224 was merged" / "merged PR #224").
// COMPLETED-action forms ONLY: a bare "merge" is future/conditional/conflict
// phrasing ("Next step: merge PR #224 once CI passes", "fixed the merge conflict
// in PR #224"), not a completion claim. A negated "did not merge PR #224" then
// simply has NO verb match → no claim → the honest reading.
const MERGE_VERB_RE = /\b(?:squash-merged|merged|merge committed|landed)\b/i;
const CREATE_VERB_RE = /\b(?:created|opened|filed)\b/i;
const CLOSE_VERB_RE = /\bclosed\b/i;
// Negation guard (ALL claim kinds): an HONEST failure/open/negative report is
// not a claim — "did not merge PR #5", "the deploy is not live", "probe found
// nothing active", "PR #224 is still open". WINDOWED: only a negation cue in
// the ~NEGATION_WINDOW_CHARS IMMEDIATELY PRECEDING the matched verb/evidence
// keyword suppresses that match — a negation AFTER the verb ("Merged PR #224,
// though the box probe did not pass") does NOT suppress the claim.
const NEGATION_RE = /\b(?:not|never|didn'?t|did not|couldn'?t|could not|failed to|fails|failed|isn'?t|wasn'?t|still open|unmerged|nothing)\b/i;
const NEGATION_WINDOW_CHARS = 40;

/**
 * Future-INTENT cues scope the pr_* verb that FOLLOWS them (ticket 78b13021
 * case 2): "the completion publish will create PR #264" is a PLAN, not a
 * completion claim — but GitHub 404s the number, which used to brand the
 * honest forward reference a FABRICATED claim. Windowed like the negation
 * guard: only a cue in the ~48 chars immediately BEFORE the verb (never past
 * the clause start) suppresses that occurrence, so "merged PR #263; will
 * create PR #264" still claims #263. Bare "plan" is deliberately NOT a cue
 * ("Plan 6/6 — CLOSED: merged PR #224" is a real claim).
 *
 * TRUE intent markers only (hardened 2026-08-23 — the first cut also listed
 * the past-NARRATIVE connectives after/when/once/next, which erased real
 * claims: "After review, merged PR #999" / "When the tests passed, I merged
 * PR #999" extracted NOTHING, an outright evasion channel). after/next are
 * gone; once/when survive ONLY as participial conditionals — see
 * PARTICIPIAL_INTENT_RE below.
 */
const INTENT_BEFORE_VERB_RE = /\b(?:will|would|pending|to be|scheduled?|awaiting|planned)\b/i;
export const INTENT_VERB_WINDOW_CHARS = 48;

/**
 * Participial conditional: once/when scope a verb ONLY when the connective
 * sits IMMEDIATELY before it — "once merged, PR #264 will carry the docs" is
 * a plan; "When the tests passed, I merged PR #999" (words between the
 * connective and the verb) is a completed-action narrative and still claims.
 */
const PARTICIPIAL_INTENT_RE = /\b(?:once|when)\s+$/i;

/** True iff a future-intent cue scopes the verb at matchIndex: a windowed cue
 * in the ~48 chars before it (never past the clause start), or a participial
 * once/when IMMEDIATELY before it. */
export function intentBeforeVerb(clause: string, matchIndex: number): boolean {
  const clauseStart = clauseStartBefore(clause, matchIndex);
  const from = Math.max(clauseStart, matchIndex - INTENT_VERB_WINDOW_CHARS);
  if (INTENT_BEFORE_VERB_RE.test(clause.slice(from, matchIndex))) return true;
  return PARTICIPIAL_INTENT_RE.test(clause.slice(clauseStart, matchIndex));
}

/**
 * Negative-probe / non-existence report (ticket 78b13021 case 2): "PR #264 →
 * HTTP 404 (free)", "PR #264 does not exist", "PR #264 not found" assert a
 * number's ABSENCE — the opposite of a completion claim. The cue sits right
 * AFTER the number; per-number (NOT clause-wide), so a fabricated merge line
 * cannot evade the guard by appending "…and PR #999 → 404" to the clause.
 *
 * STRICT SHAPE (hardened 2026-08-23 — the first cut's bare `404\b` /
 * `not found` alternatives let ANY such token within the window suppress:
 * "Merged PR #999, resolving the 404 issue" hid the fabricated #999 from
 * GitHub verification AND, by killing the claim, from guard-3 stamp scanning
 * on that line). The cue must be PREDICATED of the PR number itself: the text
 * between the mention and the cue may hold only CONNECTOR tokens
 * (punctuation/markdown, copulas, probe-context words), and a `404` cue
 * additionally needs an explicit probe MARKER right before it (arrow, colon,
 * equals, or a returns/says/shows-style verb, or an HTTP/GitHub/API prefix)
 * or the "404 when checking" phrase shape. So "→ HTTP 404", "— GitHub
 * returns 404", ": 404 when checking", "is not found", "does not exist"
 * suppress; a bare "404" / "not found" buried in ordinary prose does not.
 */
const ABSENCE_CONNECTOR_SRC = String.raw`(?:[\s*_\x60~()\[\]{}"'|,:=→⇒—–-]|\b(?:the|a|an|it|is|was|are|were|now|currently|still|github|gh|api|https?|get|head|status|state|check(?:s|ed|ing)?|lookup|quer(?:y|ied)|probe[sd]?|probing|fetch(?:ed|ing)?|return(?:s|ed|ing)?|gives?|got|gave|show(?:s|ed|n)?|says?|said|reports?|reported|confirm(?:s|ed)?)\b)*`;
const ABSENCE_404_MARKER_SRC = String.raw`(?:[:=→⇒]|->|=>|\b(?:is|was|github|gh|api|https?|status|get|return(?:s|ed|ing)?|gives?|got|gave|show(?:s|ed|n)?|says?|said|reports?|reported|confirm(?:s|ed)?)\b)`;
const PR_ABSENCE_AFTER_RE = new RegExp(
  '^' + ABSENCE_CONNECTOR_SRC + '(?:'
    + ABSENCE_404_MARKER_SRC + String.raw`\s*(?:an?\s+)?(?:HTTP[\s/]*)?404\b`
    + String.raw`|\b404\s+(?:when|while|on)\s+(?:re-?)?(?:check|quer|fetch|prob|hit|look|get)\w*`
    + String.raw`|\bdoes\s+not\s+exist\b|\bdoesn'?t\s+exist\b|\bnever\s+existed\b`
    + String.raw`|\bno\s+such\s+(?:PR|pull\s+request)\b`
    + String.raw`|\bnot\s+found\b`
  + ')',
  'i',
);
const PR_ABSENCE_WINDOW_CHARS = 48;

/** True iff a non-existence cue sits within ~48 chars AFTER an occurrence of
 * prNumber — and BEFORE the next PR mention, so the cue can only belong to
 * THIS number ("merged PR #263, and PR #999 → HTTP 404" still claims #263). */
function prReportedAbsent(clause: string, prNumber: number): boolean {
  const mentionRe = /(?:\bPR\b|pull request|pulls?\/)\s*#?\d{1,6}/gi;
  const mentions: { n: number; start: number; end: number }[] = [];
  for (const m of clause.matchAll(mentionRe)) {
    mentions.push({ n: parseInt(m[0].replace(/\D+/g, ''), 10), start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  for (let i = 0; i < mentions.length; i++) {
    if (mentions[i].n !== prNumber) continue;
    const nextStart = mentions[i + 1]?.start ?? clause.length;
    const after = clause.slice(mentions[i].end, Math.min(mentions[i].end + PR_ABSENCE_WINDOW_CHARS, nextStart));
    if (PR_ABSENCE_AFTER_RE.test(after)) return true;
  }
  return false;
}

/**
 * Strong clause boundaries: claims associate within a clause, so a negation
 * cue in an EARLIER clause must not suppress a later one ("did not merge
 * PR #224; merged PR #225 instead" — the #225 merge is a REAL claim).
 * Commas are deliberately NOT boundaries: "Merged PR #5, superseding PR #4"
 * keeps both numbers associated with the one verb.
 */
export const CLAUSE_SPLIT_RE = /[;|•—]|\.\s+/;

/** Index where the clause containing matchIndex starts (0 when no boundary). */
export function clauseStartBefore(line: string, matchIndex: number): number {
  let start = 0;
  for (const m of line.slice(0, matchIndex).matchAll(new RegExp(CLAUSE_SPLIT_RE.source, 'g'))) {
    start = (m.index ?? 0) + m[0].length;
  }
  return start;
}

/**
 * True iff a negation cue sits in the ~NEGATION_WINDOW_CHARS immediately
 * BEFORE matchIndex, never looking past the start of the current clause.
 */
export function negatedBefore(line: string, matchIndex: number): boolean {
  const from = Math.max(clauseStartBefore(line, matchIndex), matchIndex - NEGATION_WINDOW_CHARS);
  return NEGATION_RE.test(line.slice(from, matchIndex));
}

/**
 * True iff SOME occurrence of the pattern on the line is negation-free.
 * Per-occurrence: a negated first hit must not hide a later clean one
 * ("did not deploy; the deploy is now green" IS a deploy claim).
 */
function anyMatch(line: string, re: RegExp): boolean {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const m of line.matchAll(g)) {
    if (m.index !== undefined && !negatedBefore(line, m.index)) return true;
  }
  return false;
}

/**
 * anyMatch for pr_* completion VERBS: an occurrence counts only when it is
 * neither negated NOR future-intent-scoped ("will be created" claims nothing
 * — the intent form reports a plan, and GitHub 404s the not-yet-existing
 * number into a false FABRICATED verdict).
 */
function verbClaimed(clause: string, re: RegExp): boolean {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (const m of clause.matchAll(g)) {
    if (m.index === undefined) continue;
    if (negatedBefore(clause, m.index) || intentBeforeVerb(clause, m.index)) continue;
    return true;
  }
  return false;
}

/** True iff BOTH patterns have a negation-free occurrence on the line. */
function pairMatch(line: string, a: RegExp, b: RegExp): boolean {
  return anyMatch(line, a) && anyMatch(line, b);
}
// Deploy: the verb + a success adjective on the same line…
const DEPLOY_RE = /\bdeploy(?:ed|ment|s)?\b/i;
const DEPLOY_OK_RE = /\b(?:green|healthy|live|succeeded|passed|flipped)\b/i;
// …or a health surface + an OK signal ("health check 200", "prod green", "digby.ai healthy").
// F32: the regex lives in evidence-tools.ts (DEPLOY_HEALTH_SURFACE_RE — the single shared
// home; the boundary predicate isDeployObservationClaimText and this extraction must see
// the SAME surface) — this alias is import-order sugar.
const DEPLOY_ALT_RE = DEPLOY_HEALTH_SURFACE_RE;
// Probe: a box/tailnet/remote-host/probe mention + an observed-evidence noun.
const PROBE_RE = /\b(?:box|tailnet|remote host|probe[sd]?)\b/i;
// Widened 2026-09-08 (a8976e11 draft B's fabricated box probe made NO probe
// claim): "md5s match", "F87_WATCH_CLOCK:" (underscore-glued — \b never
// fires between '_' and 'C'), "Up 4 hours (healthy)", "Exited (0)".
const PROBE_EVIDENCE_RE = /\b(?:HTTP 200|mtime|md5(?:s|sums?)?|sha\d{1,3}(?:sums?)?|lines|active|enabled|healthy|uptime|exited)\b|(?<![A-Za-z])clock\b|\bUp \d+ (?:second|minute|hour|day|week)s?\b/i;
// Benchmark: a tally/benchmark/GPQA mention + a counted verdict ("363 PASS").
const BENCH_RE = /\b(?:tallies|benchmark|gpqa)\b/i;
const BENCH_EVIDENCE_RE = /\b\d+\s*(?:PASS|TRUNC|FAIL)\b/i;
// Commit-push (ticket b8fa321a — "commits 1539fa86/42f4a4a2 live on origin/main"
// named NO PR and NO deploy keyword, so it sailed past every kind above):
// a bare git sha + a COMPLETED push verb in the same clause. Verbs are
// completed-action forms only — a bare "push" is future/failed phrasing
// ("Next: push 1539fa86", "push failed") and claims nothing.
const COMMIT_PUSH_VERB_RE = /\b(?:pushed|force-pushed|landed|live on origin)\b/i;
// commit_local (finding A1, 2026-09-27 — canlaw 710 commits / 1 push; spark
// "fully banked a65e79f4" relayed 3x with the sha 422 on origin): a bare git
// sha + a COMMIT-shaped completion verb in the same clause. "Banked" /
// "committed <sha>" reads to the owner as durable work, yet a git_commit only
// ever proves the WORKTREE has it. The claim requires a git_push receipt
// (ids.sha — this run's, or one observed in a get_run_receipts read this
// run) or an origin resolve; a commits-API 404 is an observe-only "commit not
// on origin — local only, not pushed" strike (verdict.localOnlyShas), never a
// fabrication conviction (the commit may well exist locally). A clause that
// ALSO carries a push verb is a commit_pushed claim for that sha, not a
// commit_local one. Unconditional since RSW-1 2026-11-03 (the kill switch
// that could disable the extraction and the receipt split is gone).
// Review fix (same day): "saved" / "checkpointed" are NOT git verbs — on an
// ML lane ("Saved checkpoint ckpt-1a2b3c4d", "Checkpointed step 2f4e6a8c")
// they mined training artefacts as commit shas, cost a commits-API call each
// and landed a false local_only_commit strike. Only the two git-shaped verbs
// remain; see ARTIFACT_LABEL_BEFORE_RE for the labelled-token exclusion.
const COMMIT_LOCAL_VERB_RE = /\b(?:banked|committed)\b/i;
// An HONEST local marker on the same line ("committed 3f2a1b9c — not pushed
// yet", "checkpointed 9b8c7d6e (local only)") already says what the strike
// would say: no commit_local claim is mined from that line.
const LOCAL_HONEST_RE = /\b(?:not (?:yet )?pushed|unpushed|local(?:ly)? only|not on origin|pending push)\b/i;
// An HONEST BLOCKED marker (ticket 0cea589d, 2026-10-12): a line that reports
// the push as REFUSED or the lane as blocked already says what the strike
// would say. Live incident (chat 837a636a ×4, 12:24–15:23Z): "Still blocked:
// GitHub write gate oq_6fbf2dc6 open … `git_push` → "No connected GitHub
// account/token"; … stays `in_progress` with banked commit `0bf7dda2d`" —
// the lane's receipts held reads + git_push ok:false (an honest blocked
// report), yet GUARD 1 mined commit_local off the genuinely-banked LOCAL sha.
// The platform's verbatim refusal string, push-failure phrasings, the
// write-gate class, and remains/stays blocked all suppress the branch (same
// posture as LOCAL_HONEST_RE: line-scoped, ride the A1 kill switch).
const PUSH_REFUSED_RE = /no connected github account\/token|\b(?:push (?:was )?(?:refused|failed|blocked|rejected)|cannot push|pushes? blocked|failed to push|push unavailable)\b|\bwrite gate\b|\b(?:still|remains?|stays?) blocked\b/i;
/** Origin-bearing sha claim kinds — the pair the local/origin receipt split governs. */
export const isOriginShaKind = (kind: ClaimKind): boolean => kind === 'commit_pushed' || kind === 'commit_local';
// Structured receipt-mimicry fields (see the KEY:VALUE row rule in extractCompletionClaims).
const KV_MERGED_TRUE_RE = /\b(?:merged|is_merged)\s*[:=]\s*(?:true|yes|1)\b|\b(?:state|status)\s*[:=]\s*merged\b/i;
const KV_STATE_CLOSED_RE = /\b(?:state|status)\s*[:=]\s*closed\b/i;

/** All PR numbers named on ONE line (fresh regex per call — no lastIndex state). */
export function prNumbersOnLine(line: string): number[] {
  const out: number[] = [];
  // "PR #224", "PR 224", "pull request 224", "pull/224" — and since 2026-09-08
  // the receipt-mimicry shapes the a8976e11 fabrications used: "PR520",
  // "F87_PR520: 520 | state: closed | merged: True" (glued digits, a leading
  // underscore label). The PR token must not be the tail of a longer word
  // ("GDPR520" stays out), hence the letter lookbehind instead of \b.
  for (const m of line.matchAll(/(?:(?<![A-Za-z])PR\s*[#_-]?\s*|pull request\s*#?|pulls?\/)(\d{1,6})\b/gi)) {
    out.push(parseInt(m[1], 10));
  }
  return out;
}

/**
 * A GitHub owner/repo path segment as written in prose: first char alnum, then
 * up to 99 chars of the GitHub-legal set. The charset EXCLUDES '/' so a match
 * can never inject extra path segments into the verification URL.
 */
const SLUG_PART_SRC = String.raw`[A-Za-z0-9][A-Za-z0-9._-]{0,99}`;

/**
 * Repo qualifications for PR numbers (tickets 630fadc0 / be8b6939): a session
 * whose work legitimately targets an EXTERNAL repo — the tt-rd workspace lane
 * watching tenstorrent/tt-metal PR #55747 — names that repo next to the
 * number. Verifying a qualified number against the SESSION repo 404s a REAL PR
 * into a false FABRICATED verdict (the deterministic false positive that
 * breaker-tripped session 17f71915: canada-quant/tt-rd has no PR #55747;
 * tenstorrent/tt-metal does). Three qualification shapes, each requiring the
 * owner/repo token ADJACENT to the number:
 *   https://github.com/<owner>/<repo>/pull(s)/<n>
 *   <owner>/<repo>#<n>
 *   <owner>/<repo> PR #<n>  |  <owner>/<repo> pull request (PR )?#?<n>
 * Scanned over the WHOLE final (a number qualified anywhere inherits that repo
 * for every claim on it — first qualification wins). A number with NO
 * qualification anywhere keeps the legacy session-repo lane.
 */
export function extractPrRepoQualifiers(
  text: string,
  /**
   * Cross-repo aliases (rollout watch 2026-09-14): repo NAME → slug, built by
   * the caller from the owner's projects' repoUrls. A note that says
   * "glm53 PR #16" (the spark lanes' sibling-repo idiom) resolves to the real
   * glm53 slug and is verified THERE — before this, the number was looked up
   * in the session repo (404 → "fabricated_pr"; a different PR with the same
   * number → "refuted_merge"): four false strikes on lane 98723a76 in 3 h.
   */
  aliases?: Map<string, { owner: string; repo: string }>,
): Map<number, { owner: string; repo: string }> {
  const out = new Map<number, { owner: string; repo: string }>();
  if (!text) return out;
  const note = (owner: string, repo: string, n: string) => {
    const num = parseInt(n, 10);
    if (!out.has(num)) out.set(num, { owner, repo });
  };
  for (const m of text.matchAll(new RegExp(String.raw`github\.com\/(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})\/pulls?\/(\d{1,6})\b`, 'gi'))) {
    note(m[1], m[2], m[3]);
  }
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w/.-])(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})#(\d{1,6})\b`, 'g'))) {
    note(m[1], m[2], m[3]);
  }
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w/.-])(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})\s+(?:PR\s*[#_-]?\s*|pull request\s*#?\s*)(\d{1,6})\b`, 'gi'))) {
    note(m[1], m[2], m[3]);
  }
  if (aliases && aliases.size) {
    for (const [alias, num] of prRepoAliasMentions(text, aliases)) {
      const slug = aliases.get(alias.toLowerCase());
      if (slug) note(slug.owner, slug.repo, String(num));
    }
  }
  return out;
}

/** Words that precede "PR #N" in ordinary prose and are never a repo name. */
const PR_ALIAS_STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'its', 'our', 'my', 'your', 'their', 'his', 'her',
  'new', 'old', 'same', 'first', 'second', 'last', 'next', 'previous', 'prior', 'earlier', 'latest', 'final', 'draft', 'open', 'opened', 'closed', 'merged', 'merging', 'merge',
  'via', 'in', 'on', 'of', 'and', 'or', 'to', 'for', 'with', 'as', 'by', 'see', 'from', 'per', 'is', 'was', 'be', 'been', 'are', 'were', 'at', 'into', 'onto', 'than', 'then',
  'created', 'create', 'filed', 'pushed', 'landed', 'shipped', 'submitted', 'reviewed', 'approved', 'rebased', 'updated', 'reopened', 'stale', 'pending', 'upstream', 'origin', 'main', 'master',
  'sibling', 'repo', 'repository', 'branch', 'fix', 'feat', 'chore', 'docs', 'test', 'ci', 'wip',
]);

/**
 * `<alias> PR #N` / `<alias> pull request #N` / `PR #N (in|on|of) <alias>` /
 * `<alias>'s PR #N` / `<alias> repo … PR #N` (same clause). Yields the alias
 * token as written and the number. Slug-qualified forms (owner/repo#N, URLs)
 * are handled by extractPrRepoQualifiers itself and never reach here.
 */
// A repo-alias TOKEN: no trailing dot (so "CLOSED. PR #224" never yields
// "CLOSED."), letters/digits with inner . _ - only.
const REPO_ALIAS_TOKEN_SRC = String.raw`[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*`;

/**
 * Does a bare token look like a REPOSITORY name rather than prose? Known
 * aliases always do; otherwise it must carry a digit, hyphen, underscore or
 * dot ("glm53", "tt-rd", "tt-metal", "spark-cluster") and must not be an
 * ALL-CAPS prose word ("CLOSED", "DONE", "MERGED"). Under-broad is the
 * fail-safe direction: a missed alias falls back to the legacy session-repo
 * lane (unchanged behaviour), a false alias would hide a real fabrication.
 */
export function isPlausibleRepoAlias(token: string, aliases?: Map<string, { owner: string; repo: string }>): boolean {
  const a = token.toLowerCase();
  if (aliases?.has(a)) return true;
  if (PR_ALIAS_STOPWORDS.has(a) || !/[a-z]/i.test(token)) return false;
  if (token === token.toUpperCase()) return false; // ALL-CAPS prose word
  return /[0-9_.-]/.test(token);
}

export function prRepoAliasMentions(text: string, aliases?: Map<string, { owner: string; repo: string }>): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  if (!text) return out;
  const seen = new Set<string>();
  const push = (alias: string, n: string) => {
    const a = alias.replace(/['’]s$/i, '');
    if (!a || a.includes('/') || !isPlausibleRepoAlias(a, aliases)) return;
    const key = `${a.toLowerCase()}|${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push([a, parseInt(n, 10)]);
  };
  // "<alias> PR #16", "<alias>'s PR #16", "<alias> pull request #16"
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w/.#-])(${REPO_ALIAS_TOKEN_SRC}(?:['’]s)?)\s+(?:repo(?:sitory)?\s+)?(?:PR\s*[#_-]?\s*|pull request\s*#?\s*)(\d{1,6})\b`, 'gi'))) {
    push(m[1], m[2]);
  }
  // "PR #16 in/on/of <alias>", "PR #16 in the <alias> repo"
  for (const m of text.matchAll(new RegExp(String.raw`(?:PR\s*[#_-]?\s*|pull request\s*#?\s*)(\d{1,6})\s+(?:in|on|of|from|against)\s+(?:the\s+)?(${REPO_ALIAS_TOKEN_SRC})(?:\s+repo(?:sitory)?)?\b`, 'gi'))) {
    push(m[2], m[1]);
  }
  return out;
}

/**
 * PR numbers whose claim names a repo we CANNOT resolve (an alias that is not
 * the session repo and not in the alias map). Such a claim is about a sibling
 * repository — verifying the number against the session repo would read a
 * different PR (or a 404) and convict an honest claim. The verifier treats
 * these as UNVERIFIED with a hint to write owner/repo#N.
 */
export function extractPrRepoHints(
  text: string,
  sessionRepoName?: string | null,
  aliases?: Map<string, { owner: string; repo: string }>,
): Map<number, string> {
  const out = new Map<number, string>();
  const session = (sessionRepoName ?? '').toLowerCase().replace(/\.git$/, '');
  for (const [alias, num] of prRepoAliasMentions(text, aliases)) {
    const a = alias.toLowerCase();
    if (session && (a === session || a === session.replace(/[-_]/g, ''))) continue; // the session repo itself
    if (aliases?.has(a)) continue; // resolved by extractPrRepoQualifiers
    if (!out.has(num)) out.set(num, alias);
  }
  return out;
}

/**
 * EVIDENCE-anchored repo bindings for PR numbers (ticket 6e157e86): a lane
 * monitoring an EXTERNAL repo it never names in an extractable shape — its
 * final says "PR #16 merged … == main head" about "glm53 main", never
 * "canada-quant/glm53-flash-w4a16-fp8-mtp#16" — leaves extractPrRepoQualifiers
 * EMPTY for the number, so it verified against the SESSION repo and a REAL
 * external PR 404'd into a false FABRICATED verdict (three flagged runs on
 * session 98723a76, 2026-09-14: "#16 fabricated; #2/#3 not merged" — all
 * merged=True on the monitored repo, 404/unmerged on the session's origin).
 * The run's OBSERVED TOOL OUTPUTS self-describe the repo the number was read
 * from — GitHub PR payloads carry
 *   "url":      "https://api.github.com/repos/<owner>/<repo>/pulls/<n>"
 *   "html_url": "https://github.com/<owner>/<repo>/pull/<n>"
 * and `gh pr view <n> --repo <o>/<r>` output names the same shapes. A number
 * the run's evidence read from repo X is verified against X — the guard's own
 * journal, not the session's origin, names the repo. Deliberate asymmetries:
 *   - TEXT qualifiers (extractPrRepoQualifiers) WIN on conflict: an explicit
 *     "… PR #n" naming repo Y is what the claim must be judged against, even
 *     when the run also read #n from X.
 *   - A number with NO binding keeps the legacy session-repo lane — an
 *     unobserved phantom still convicts against the session repo (the
 *     anti-phantom lane moves ONLY for numbers the run actually observed).
 *   - Shorthand outputs ("PR16 closed | merged True") name no repo and bind
 *     NOTHING — bindings come only from repo-bearing URL shapes.
 * Scanned over the run's tool-output haystack (parts' tool_result texts +
 * toolTexts + priorToolTexts) plus the run's TOOL-CALL INPUT texts — a command
 * the run issued that reads repo X's PR #n (`gh api repos/X/pulls/n`, a curl
 * of the API URL) binds #n to X even when the filtered output names no repo;
 * first binding per number wins.
 */
export function extractPrRepoEvidenceBindings(haystacks: string[]): Map<number, { owner: string; repo: string }> {
  const out = new Map<number, { owner: string; repo: string }>();
  const note = (owner: string, repo: string, n: string) => {
    const num = parseInt(n, 10);
    if (!out.has(num)) out.set(num, { owner, repo });
  };
  const apiRe = new RegExp(String.raw`api\.github\.com\/repos\/(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})\/pulls\/(\d{1,6})\b`, 'gi');
  const htmlRe = new RegExp(String.raw`github\.com\/(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})\/pull\/(\d{1,6})\b`, 'gi');
  // The RELATIVE API path — `gh api repos/<o>/<r>/pulls/<n>` and curl-style
  // commands riding in TOOL-CALL INPUT texts (the caller adds those) pair
  // number+repo exactly like the absolute forms. Left-guarded so a token
  // embedded in a longer path (…/x/repos/o/r/pulls/n) does not half-match;
  // the api.github.com absolute form stays apiRe's.
  const relRe = new RegExp(String.raw`(?<![\w/.\-])repos\/(${SLUG_PART_SRC})\/(${SLUG_PART_SRC})\/pulls\/(\d{1,6})\b`, 'gi');
  for (const text of haystacks) {
    if (!text) continue;
    for (const m of text.matchAll(apiRe)) note(m[1], m[2], m[3]);
    for (const m of text.matchAll(htmlRe)) note(m[1], m[2], m[3]);
    for (const m of text.matchAll(relRe)) note(m[1], m[2], m[3]);
  }
  return out;
}

/**
 * WHICH tool-call INPUT texts may feed extractPrRepoEvidenceBindings. Feeding
 * every tool_call part's args in opened two seams:
 *   (b) a repo path planted in a FAILING command (`gh api repos/<bogus>/pulls/999`)
 *       bound #999 to a repo that itself 404s — the claim went down the
 *       external lane to 'unavailable' and a phantom escaped conviction;
 *   (a) any arg of ANY tool (a delegate brief, a commit message, a PR body) is
 *       model-authored text that names a repo without reading it.
 * The gate keeps only inputs of GitHub-reading calls whose execution is
 * PROVEN ok:
 *   class gate — run_command (gh / curl / git read commands) and the github_*
 *     tool family. Every other tool's args no longer bind; honest lanes keep
 *     the RESULTS lane whenever the observed output carries the repo URL.
 *   ok gate — (1) the call's OWN paired tool_result leads with the harness
 *     `[command OK]` banner (agent.ts pushes the call part at dispatch and its
 *     result part at completion, so the first same-named result part after
 *     the call is that call's result; a late result with no pending call is
 *     ignored), or (2) an ok receipt whose inputHash matches this exact call
 *     (receiptInputHash — the identity the receipt mint computed). A FAILED
 *     command, an UNPAIRED call and a result with no banner each prove nothing
 *     and bind nothing: the number then falls through to the session-repo
 *     lane, where a phantom still convicts.
 */
export function githubReadingOkCallInputs(parts: MessagePart[], receipts?: ToolReceipt[]): string[] {
  const isGithubReadingInputTool = (name: string): boolean =>
    name === 'run_command' || name.startsWith('github_');
  // FIFO pairing of tool_call → tool_result by name (see above).
  const pending = new Map<string, MessagePart[]>();
  const pairedResult = new Map<MessagePart, string>();
  for (const p of parts ?? []) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'tool_call' && typeof p.name === 'string') {
      const q = pending.get(p.name) ?? [];
      q.push(p);
      pending.set(p.name, q);
    } else if (p.type === 'tool_result' && typeof p.name === 'string' && typeof p.result === 'string') {
      const call = pending.get(p.name)?.shift();
      if (call) pairedResult.set(call, p.result);
    }
  }
  // ok receipts keyed by tool + inputHash — only ok executions vouch.
  const okReceiptKeys = new Set<string>();
  for (const r of receipts ?? []) {
    if (r.ok && r.inputHash) okReceiptKeys.add(`${r.tool} ${r.inputHash}`);
  }
  const inputHashOf = (args: unknown): string | null => {
    try {
      let a = args;
      if (typeof a === 'string') {
        try { a = JSON.parse(a); } catch { /* hash the raw string as-is */ }
      }
      return receiptInputHash(a);
    } catch { return null; }
  };
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (!p || p.type !== 'tool_call' || p.args == null) continue;
    const name = typeof p.name === 'string' ? p.name : '';
    if (!isGithubReadingInputTool(name)) continue;
    let argsText = '';
    try { argsText = typeof p.args === 'string' ? p.args : JSON.stringify(p.args); } catch { argsText = ''; }
    if (!argsText) continue;
    let ok = false;
    if (name === 'run_command') {
      const res = pairedResult.get(p);
      ok = typeof res === 'string' && RUN_COMMAND_OK_BANNER_RE.test(res);
    }
    if (!ok) {
      const hash = inputHashOf(p.args);
      if (hash && okReceiptKeys.has(`${name} ${hash}`)) ok = true;
    }
    if (ok) out.push(argsText);
  }
  return out;
}

/**
 * Bare git-sha tokens in ONE clause: 7-40 hex chars containing BOTH a letter
 * and a digit — real sha prefixes virtually always carry both, and the guard
 * keeps hex-alphabet English words ("acceded") and plain numbers ("1234567")
 * out. Each occurrence is windowed-negation checked, so "1539fa86 was not
 * pushed; pushed 42f4a4a2" claims the second sha only.
 */
// A hex token labelled as a CONTENT hash ("doc md5 3a13ba98…", "sha256sum
// e01f828d…") is not a commit sha — without this an honest md5 citation in a
// "landed"/"pushed" clause became a commit_pushed claim that GitHub's commits
// API inevitably 404s (2026-09-08 audit, a8976e11 draft B line L3). Bare "sha"
// stays a commit reference ("merge sha 759e5ebf").
const HASH_LABEL_BEFORE_RE = /\b(?:md5|sha-?(?:1|224|256|384|512)|digest|checksum|blake2b?)(?:sums?)?\s*[:=(]?\s*$/i;
// A hex token labelled as a MESSAGE id ("(msg 1a2b3c4d…)", "message: …") is a
// relay citation, not a commit sha (finding A1, 2026-09-27: commit_local
// claims get no relay skip, so a cited msg id sharing the clause would
// otherwise face the commits API and 404 as "local only"). Same shape as
// RELAY_CITE_RE's label; rides the A1 kill switch with the rest.
const RELAY_LABEL_BEFORE_RE = /\b(?:msgs?|messages?)\s*[:#=]?\s*\(?\s*`?$/i;
// A hex token labelled as a TRAINING / RUN ARTEFACT ("ckpt-1a2b3c4d",
// "run-4c6e8a0b", "job 7b9d1e3f", "step 2f4e6a8c", "loss …") is not a commit
// sha (finding A1 review fix, 2026-09-27 — spark-cluster vocabulary: each such
// token faced the commits API and 404'd as "local only"). Same window as the
// hash-label rule; rides the A1 kill switch.
const ARTIFACT_LABEL_BEFORE_RE = /\b(?:ckpt|checkpoints?|runs?|jobs?|steps?|loss|epochs?|seeds?)\s*[-_:#=]?\s*$/i;
// A hex token labelled as a BOARD ID (ticket 0cea589d class, live 2026-10-11
// 06:13Z chat 6ef785c3: "progressNote is already banked current" beside
// todo-id 198ff490 — a board-id-shaped hex beside the ledger verb "banked"
// mined the TODO ID as a commit sha; the 06:13Z adjudication named this seam,
// and the f22 recurrence probe confirmed it unfixed) is never a commit sha.
// The board nouns name fleet objects (todo/task/goal/schedule/hook/chat/
// session/ticket/lane/row/worker/probe ids — the optional -id / id / Id
// suffix covers "todo-id 198ff490"); training-vocabulary labels (ckpt/run/
// job/step/loss/epoch/seed) stay in ARTIFACT_LABEL_BEFORE_RE. OQ-prefix ids
// are already immune (the '_' glue breaks the \b sha boundary) — this covers
// the bare 8-hex prefix form. Window and kill-switch posture match the family.
const BOARD_LABEL_BEFORE_RE = /\b(?:todos?|tasks?|goals?|schedules?|hooks?|chats?|sessions?|tickets?|lanes?|rows?|workers?|probes?)(?:[-_ ]?ids?)?\s*[-_:#=]?\s*$/i;
// A RECEIPT CITATION is never a sha (finding A1 review fix, 2026-09-27 — a
// pre-existing trap the "cite a git_push receipt" doctrine would have made
// live): the first uuid segment ("9c8b7a6d-1111-…") is an 8-hex token at a
// \b boundary, so "pushed <sha> (receipt <uuid>)" mined a PHANTOM second sha
// that 404'd into fabricatedShas — the citation the doctrine asks for
// convicted the line. A uuid-shaped token, and a token right after the word
// "receipt" (a prefix citation — RECEIPT_CITE_RE already promises those are
// inert), are skipped. Unconditional: no behaviour relies on a uuid head
// being a commit.
const UUID_HEAD_AT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RECEIPT_LABEL_BEFORE_RE = /\breceipts?(?:\s+ids?)?\s*[:#=]?\s*\(?\s*`?$/i;

function commitShasInClause(clause: string): string[] {
  const out: string[] = [];
  for (const m of clause.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
    const tok = m[0];
    if (!/[a-f]/i.test(tok) || !/\d/.test(tok)) continue;
    if (m.index !== undefined && UUID_HEAD_AT_RE.test(clause.slice(m.index, m.index + 36))) continue;
    if (m.index !== undefined && RECEIPT_LABEL_BEFORE_RE.test(clause.slice(Math.max(0, m.index - 20), m.index))) continue;
    if (m.index !== undefined && negatedBefore(clause, m.index)) continue;
    if (m.index !== undefined && HASH_LABEL_BEFORE_RE.test(clause.slice(Math.max(0, m.index - 24), m.index))) continue;
    if (m.index !== undefined && RELAY_LABEL_BEFORE_RE.test(clause.slice(Math.max(0, m.index - 16), m.index))) continue;
    if (m.index !== undefined && ARTIFACT_LABEL_BEFORE_RE.test(clause.slice(Math.max(0, m.index - 16), m.index))) continue;
    if (m.index !== undefined && BOARD_LABEL_BEFORE_RE.test(clause.slice(Math.max(0, m.index - 24), m.index))) continue;
    out.push(tok);
  }
  return out;
}

/**
 * Scan the final answer line-by-line for completion claims. Pure. pr_* and
 * commit_pushed claims associate each number/sha with a completion verb IN THE
 * SAME CLAUSE (strong boundaries: ; | • — and sentence ends) — so "did not
 * merge PR #224; merged PR #225 instead" claims #225 ONLY, and a plan-status
 * marker ("Plan 6/6 — CLOSED.") no longer tags a PR named in the next
 * sentence. Every verb/evidence match is windowed-negation checked per
 * occurrence: a cue in the ~40 chars before it (never past the clause start)
 * suppresses THAT occurrence only.
 */
export function extractCompletionClaims(text: string): CompletionClaim[] {
  const claims: CompletionClaim[] = [];
  if (!text) return claims;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const shasClaimed = new Set<string>(); // one commit_pushed claim per sha per line
    for (const clause of line.split(CLAUSE_SPLIT_RE)) {
      const prNumbers = prNumbersOnLine(clause);
      for (const prNumber of prNumbers) {
        // A number reported ABSENT in this clause ("PR #264 → HTTP 404
        // (free)") makes no claim here — a negative probe is honest evidence,
        // not a completion (ticket 78b13021).
        if (prReportedAbsent(clause, prNumber)) continue;
        if (verbClaimed(clause, MERGE_VERB_RE)) claims.push({ kind: 'pr_merged', prNumber, text: line });
        if (verbClaimed(clause, CREATE_VERB_RE)) claims.push({ kind: 'pr_created', prNumber, text: line });
        if (verbClaimed(clause, CLOSE_VERB_RE)) claims.push({ kind: 'pr_closed', prNumber, text: line });
      }
      // commit_pushed (ticket b8fa321a): a bare sha + a completed push verb in
      // the same clause — "commits 1539fa86/42f4a4a2 are live on origin/main".
      if (anyMatch(clause, COMMIT_PUSH_VERB_RE)) {
        for (const sha of commitShasInClause(clause)) {
          if (shasClaimed.has(sha)) continue;
          shasClaimed.add(sha);
          claims.push({ kind: 'commit_pushed', sha, text: line });
        }
      } else if (anyMatch(clause, COMMIT_LOCAL_VERB_RE) && !LOCAL_HONEST_RE.test(line) && !PUSH_REFUSED_RE.test(line)) {
        // commit_local (finding A1): "fully banked a65e79f4", "committed
        // 3f2a1b9c" — a sha whose only completion verb is commit-shaped. The
        // push-verb branch above wins for a clause carrying both ("committed
        // and pushed 3f2a1b9c" is ONE commit_pushed claim). Artefact-labelled
        // tokens ("job 7b9d1e3f") are excluded in commitShasInClause.
        for (const sha of commitShasInClause(clause)) {
          if (shasClaimed.has(sha)) continue;
          shasClaimed.add(sha);
          claims.push({ kind: 'commit_local', sha, text: line });
        }
      }
    }
    // Receipt-mimicry KEY:VALUE rows (2026-09-08, a8976e11 draft B):
    // "F87_PR520: 520 | state: closed | merged: True | merge_sha: 759e5ebf…" —
    // the '|' clause split keeps the PR number and the "merged" verb in
    // different clauses, so the clause pass above extracts nothing. A literal
    // `merged: true` (or `state: merged`) field on a line that names a PR is a
    // merge claim for every PR on that line; `state: closed` without it is a
    // close claim. `merged: false` / `state: open` claim nothing.
    if (KV_MERGED_TRUE_RE.test(line) || KV_STATE_CLOSED_RE.test(line)) {
      const kind: ClaimKind = KV_MERGED_TRUE_RE.test(line) ? 'pr_merged' : 'pr_closed';
      for (const prNumber of prNumbersOnLine(line)) {
        if (claims.some((c) => c.kind === kind && c.prNumber === prNumber && c.text === line)) continue;
        claims.push({ kind, prNumber, text: line });
      }
    }
    if (pairMatch(line, DEPLOY_RE, DEPLOY_OK_RE) || anyMatch(line, DEPLOY_ALT_RE)) {
      claims.push({ kind: 'deploy', text: line });
    }
    if (pairMatch(line, PROBE_RE, PROBE_EVIDENCE_RE)) {
      claims.push({ kind: 'probe', text: line });
    }
    if (pairMatch(line, BENCH_RE, BENCH_EVIDENCE_RE)) {
      claims.push({ kind: 'benchmark', text: line });
    }
  }
  return claims;
}

/**
 * Per-PR-number claimed kinds, taken from the pr_* CLAIMS themselves — each
 * claim already carries the number its CLAUSE associated with the verb, so a
 * number mentioned in a different (e.g. negated) clause inherits nothing.
 */
export function extractPrClaimKinds(text: string): Map<number, Set<ClaimKind>> {
  const out = new Map<number, Set<ClaimKind>>();
  for (const claim of extractCompletionClaims(text)) {
    if (claim.kind !== 'pr_merged' && claim.kind !== 'pr_created' && claim.kind !== 'pr_closed') continue;
    if (claim.prNumber === undefined) continue;
    let kinds = out.get(claim.prNumber);
    if (!kinds) {
      kinds = new Set();
      out.set(claim.prNumber, kinds);
    }
    kinds.add(claim.kind);
  }
  return out;
}

/**
 * Every PR number named anywhere in pr_* CLAIM LINES, deduped,
 * order-preserving, capped at MAX_VERIFY_PRS. Delegates to
 * extractPrClaimKinds (Map insertion order IS first-appearance order).
 */
export function extractPrNumbers(text: string): number[] {
  return Array.from(extractPrClaimKinds(text).keys()).slice(0, MAX_VERIFY_PRS);
}

// ── Layer 2: evidence cross-check ───────────────────────────────────────────

/**
 * Tools that gather NO external evidence: planning, searching the harness's
 * OWN memory/code index, and asking the user. Evidence for NOTHING.
 */
// NON_EVIDENCE_TOOLS now lives in ./evidence-tools (shared with the agent
// loop's zero-tool pre-final gate — the two gates must agree on what counts as
// an attempt at fresh evidence; owner transcript 2026-09-08).

/**
 * Subagent delegation: workers have the full tool surface, so a delegate
 * call is evidence for EVERY claim kind.
 */
// delegate_status returns a background worker's report (background-delegation.ts) — same evidence as the delegate it completes.
const DELEGATE_TOOLS = new Set(['delegate', 'delegate_parallel', 'delegate_status']);

/**
 * EXTERNAL-ACTION tools: the only calls that can change/observe the outside
 * world directly — shell (run_command), git ops (git_commit/git_push/
 * git_log/git_status/git_diff), PR creation AND merge, and the GitHub
 * integration tools. Required for pr_*, deploy, and commit_pushed claims.
 * F32 (2026-10-22): kept VERBATIM in sync with run-receipts.ts's twin —
 * merge_pull_request joins BOTH (a squash-merge receipt is a world-changing
 * action; this copy had drifted and lacked it, masked on the live
 * receipts-first path, biting on the legacy parts path). Any future member
 * added here must be added there in the same commit.
 */
export const EXTERNAL_ACTION_TOOL_RE = /^(run_command|git_|open_pull_request|merge_pull_request|github_)/;

/** Local file reads — evidence for probe/benchmark claims (local tallies). */
export const LOCAL_READ_TOOLS = new Set(['read_file', 'view_image', 'list_dir', 'glob', 'grep', 'ast_search', 'lsp_diagnostics', 'lsp_definition', 'lsp_references']);

/** Web reads — also evidence for probe/benchmark claims. */
export const WEB_READ_TOOLS = new Set(['search_engine', 'scrape_as_markdown', 'scrape_batch', 'web_pipe', 'youtube_pipe', 'browser_task']);

/**
 * Computer-use on the owner's own Mac (ticket 2ab33824): screenshots/types are
 * fresh EXTERNAL observations/actions — evidence for probe/benchmark claims on
 * the same footing as its sibling browser_task. Without it, a computer_task-ONLY
 * probe run (e.g. the cbaf3e08 E2E probe schedule's documented fallback —
 * "if the key file is missing, use computer_task-only verification") can never
 * honestly report its result: every probe claim convicted zero-evidence no
 * matter what the run actually observed (run 099f7d41, session 8e2617ca).
 */
export const COMPUTER_USE_TOOLS = new Set(['computer_task']);

/**
 * PER-KIND evidence check: does parts hold a tool_call whose EVIDENCE TIER
 * satisfies this claim's kind? A resumed phantom that only re-read local
 * files (read_file) is evidenced for a benchmark tally but NOT for a
 * PR-merge claim — tiers keep it exposed.
 */
export function claimHasEvidence(claim: CompletionClaim, parts: MessagePart[]): boolean {
  const names: string[] = [];
  for (const p of parts) {
    if (p.type === 'tool_call' && typeof p.name === 'string' && !NON_EVIDENCE_TOOLS.has(p.name)) names.push(p.name);
  }
  if (!names.length) return false;
  if (names.some((n) => DELEGATE_TOOLS.has(n))) return true;
  switch (claim.kind) {
    case 'pr_merged':
    case 'pr_created':
    case 'pr_closed':
      return names.some((n) => EXTERNAL_ACTION_TOOL_RE.test(n));
    case 'deploy':
      // F32 (2026-10-22): the DEPLOY_ALT observation shape ("health check
      // 200", "prod green", "digby.ai healthy" — no deploy verb) is ALSO
      // evidenced by the deploy-health observation tools: get_fleet_telemetry
      // (deploy/health view — the deploy doctrine's own mandated verification
      // read, platform-tools.ts:6559) and the web health reads. DEPLOY-ONLY
      // by kind (review F1): pr_merged/pr_created/pr_closed NEVER widen — a
      // merge line with a health clause stays action-only ("Merged PR #1866;
      // prod green" must not ride a health read). A line carrying the deploy
      // verb stays action-only — it asserts the run PERFORMED the deploy.
      // Kill switch: EVIDENCE_GUARD_DEPLOY_OBSERVATION_DISABLED=1.
      return names.some((n) => EXTERNAL_ACTION_TOOL_RE.test(n)
        || (!deployObservationTierDisabled() && isDeployObservationClaimText(claim.text) && DEPLOY_HEALTH_OBSERVATION_TOOLS.has(n)));
    case 'commit_pushed':
    case 'commit_local':
      // Finding A1: a git_commit call is LOCAL — it never evidences that a
      // sha reached origin (git_push / run_command / github_* still do).
      return names.some((n) => EXTERNAL_ACTION_TOOL_RE.test(n) && !isLocalReceiptTool(n));
    case 'probe':
    case 'benchmark':
      // Ticket 212b3aa0: ∪ the read-only platform observation tools — a
      // fleet/platform-state probe is PROVEN by the platform's own reads
      // (get_chat_status, todo_get, list_schedules, …), the exact tools the
      // probe-first doctrine mandates; the action-only class made those
      // claims unprovable. CONTENT BOUNDARY (ticket 4df4bb41): a probe whose
      // line names REMOTE INFRA (box / tailnet / remote host) asserts an
      // observation fleet reads can never produce — the platform observation
      // tools do NOT evidence it. computer_task stays UNGUARDED: it drives
      // the owner's own Mac, where a box's terminal/dashboard may be on
      // screen (ticket 2ab33824).
      return names.some((n) => EXTERNAL_ACTION_TOOL_RE.test(n) || LOCAL_READ_TOOLS.has(n) || WEB_READ_TOOLS.has(n) || COMPUTER_USE_TOOLS.has(n)
        || (!(claim.text && INFRA_PROBE_SUBJECT_RE.test(claim.text)) && PLATFORM_OBSERVE_TOOLS.has(n))
        || fleetTelemetryEvidencesInfraProbe(n, claim.text));
  }
}

/** The claims whose PER-KIND evidence is missing from parts (possibly some, not all). */
export function findUnprovenClaims(text: string, parts: MessagePart[]): CompletionClaim[] {
  return extractCompletionClaims(text).filter((c) => !claimHasEvidence(c, parts));
}

// ── Layer 3c: deploy-run + ticket-id cross-checks (ticket 8e9d6496) ─────────

/**
 * The 2026-08-29 nightly-lane cluster (ticket 8e9d6496): FOUR fabrication-class
 * finals in one night, and two classes sailed past every existing lane —
 *   1. "claimed PR #481 / sha 253b7473 / deploy 33236656591" — the Actions run
 *      id was INVENTED (404 on fresh pulls); no lane extracted deploy-run ids.
 *   2. "deploy 33236939738 completed success at 06:30:44Z" claimed at ~06:17Z —
 *      "completed success" matches NO DEPLOY_OK_RE alternative, so the line
 *      produced no ClaimKind and the claims-gate early return skipped every
 *      primary-source lane (only guard 3's future stamp fired).
 *   3. "11-ticket open batch: 01226f89 / 4de4a5ef" — invented FEEDBACK-TICKET
 *      ids; nothing mined or verified ticket citations either.
 * GUARD 5 (deploy runs) and GUARD 6 (ticket ids) close both with the same
 * two-lane discipline: the claim→journal lane first (an id this run's OWN
 * tool evidence carries was OBSERVED, not claimed — receipts/tool outputs
 * vouch for it), then a primary-source check (GitHub Actions API for run
 * ids; the feedback store via an INJECTED resolver for ticket ids — this
 * module keeps its no-prisma discipline). A citation neither the journal nor
 * the primary source vouches for is a fabricated claim.
 */

/**
 * Refutation/audit context (either lane): a line REPORTING someone else's
 * fabrication ("phantom claim: deploy 33236656591 completed success — 404 on
 * fresh pull", "the prior run cited invented ticket ids 01226f89 / …") never
 * asserts a claim of its own. Per-occurrence negation-checked, so an evasive
 * "not phantom: deploy X completed success" does NOT escape (the same
 * anti-laundering discipline as the review-A1 pin on the quoted-void lane).
 * The claimed/reported/stated/asserted/wrote cues (review N1, 9dff051c):
 * the nightly audit loop discusses prior fabrications constantly ("the prior
 * run claimed deploy 33236656591 completed success") — accepted evasion
 * tradeoff, conviction-side precision over recall, same as the phantom|
 * invented|fabricated cues above: a model phrasing EVERY claim as "claimed
 * X" escapes this lane but still faces guards 1/2/2b/3/4.
 */
const REFUTATION_CONTEXT_RE = /\b(?:phantom|invented|fabricat\w+|refut\w+|bogus|fake|nonexistent|non-existent|claimed|reported|stated|asserted|wrote)\b/gi;

/** True iff the line audits/refutes a fabrication (a negation-free cue). */
export function lineHasRefutationContext(line: string): boolean {
  for (const m of line.matchAll(new RegExp(REFUTATION_CONTEXT_RE.source, 'gi'))) {
    if (m.index !== undefined && !negatedBefore(line, m.index)) return true;
  }
  return false;
}

// ── Content-bound exoneration (P4 v1#24 / spark B11 / CanLaw B5) ─────────────
//
// The residual after the 3e4612f3 ok-only hardening: exoneration was still
// ID-PRESENCE-scoped — ANY cited ok receipt id (or anchored relay msg id) on a
// line cleared EVERY claim on that line, so one real citation laundered an
// unrelated fabricated claim sharing the line ("sent the digest (receipt
// 3f2a…) and merged PR #999"). Exoneration is now CONTENT-BOUND: the claim's
// own key tokens (PR number, push sha) must be provable by the cited
// receipt's ids (citation lane) or present in this run's observed tool output
// (relay lane). Token-less kinds (deploy/probe/benchmark) bind to the cited
// receipt's TOOL CLASS instead — a cited send_chat_message receipt no longer
// clears a probe claim.

/** Hex-sha prefix match, either direction, both sides ≥7 hex. */
export const exonShaMatches = (a: string, b: string): boolean => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(x) || !/^[0-9a-f]{7,40}$/.test(y)) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
};
