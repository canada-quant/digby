// Intake triage — turns a GitHub issue (or a PR that arrived without a lane) into
// a deterministic, auditable priority + routing decision.
//
// Same design rule as gate.mjs: pure functions, no network, no checkout of
// untrusted code, and every decision carries machine-readable codes.

import { checkVerdictFor, classifyFiles, matchesAnyPath } from './gate.mjs';

const SECURITY_HINTS = [
  /\bsecurity\b/i,
  /\bvulnerab/i,
  /\bcve-\d{4}-\d+/i,
  /\bxss\b/i,
  /\bcsrf\b/i,
  /\bsql injection\b/i,
  /\bssrf\b/i,
  /\bauth(?:n|z)? bypass\b/i,
  /\bpriv(?:ilege)? escalation\b/i,
  /\bsecret leak|leaked (?:key|token|credential)/i,
];

const BREAK_HINTS = [
  /\bwon'?t (?:start|boot|install|build|connect)\b/i,
  /\bcan'?t (?:start|boot|install|build|connect|log ?in)\b/i,
  /\bcrash(?:es|ed)?\b/i,
  /\bdata loss|lost (?:my )?(?:data|database|messages)\b/i,
  /\bupgrade (?:fails|failed|breaks)\b/i,
  /\bregression\b/i,
];

const P3_HINTS = [/\btypo\b/i, /\bdocs?\b/i, /\bdocumentation\b/i, /\bnit\b/i, /\bcosmetic\b/i, /\bwould be nice\b/i];

function bodyOf(issue) {
  return String((issue && issue.body) || '');
}

function titleOf(issue) {
  return String((issue && issue.title) || '');
}

/**
 * @returns {{priority:'P0'|'P1'|'P2'|'P3', labels:string[], reasons:string[],
 *            route:'security'|'lane'|'question'|'docs'}}
 */
export function triageIssue(issue, policy = {}) {
  const title = titleOf(issue);
  const body = bodyOf(issue);
  const text = title + '\n' + body;
  const reasons = [];
  const labels = [];

  const existing = ((issue && issue.labels) || []).map((l) => (typeof l === 'string' ? l : l.name));
  const alreadySensitive = (policy.security_label && existing.includes(policy.security_label)) || false;

  const securityHit = alreadySensitive || SECURITY_HINTS.some((re) => re.test(text));
  if (securityHit) reasons.push('security_hint');

  // A report that touches a security-sensitive area by name is treated as
  // sensitive even without a security keyword — under-classifying is the
  // expensive mistake.
  const pathHit = (policy.security_sensitive_paths || []).some((g) => {
    const plain = g.replace(/\*\*/g, '').replace(/[?]/g, '').replace(/\*/g, '');
    return plain.length > 4 && text.toLowerCase().includes(plain.toLowerCase().replace(/\/$/, ''));
  });
  if (pathHit) reasons.push('security_path_named');

  const breakHit = BREAK_HINTS.some((re) => re.test(text));
  if (breakHit) reasons.push('breakage_reported');

  const hasRepro = /(^|\n)\s*(reproduc|steps to reproduce|minimal reproduction)/i.test(body) ||
    /```/.test(body);
  if (hasRepro) reasons.push('reproduction_present');

  const p3Hit = P3_HINTS.some((re) => re.test(text));

  let priority = 'P2';
  let route = 'lane';

  if (securityHit || pathHit) {
    priority = 'P0';
    route = 'security';
  } else if (breakHit && hasRepro) {
    priority = 'P1';
  } else if (p3Hit && !breakHit) {
    // Docs/typo/polish reads as P3 even without a reproduction — asking a typo
    // report for "steps to reproduce" is noise, not rigour.
    priority = 'P3';
    route = 'docs';
    if (!hasRepro) reasons.push('needs_repro');
  } else if (!hasRepro) {
    priority = 'P2';
    route = 'lane';
    reasons.push('needs_repro');
  }

  if (securityHit && policy.security_label && !alreadySensitive) labels.push(policy.security_label);
  if (route === 'lane' && policy.triaged_label) labels.push(policy.triaged_label);
  if (route === 'docs' && policy.triaged_label) labels.push(policy.triaged_label);
  if (reasons.includes('needs_repro') && policy.needs_repro_label) labels.push(policy.needs_repro_label);

  return { priority, labels: [...new Set(labels)], reasons, route, has_repro: hasRepro };
}

// CONCRETE security-claim semantics, used for PULL REQUESTS only. A pull request
// is security-parked when its text makes a specific, concrete vulnerability
// claim — a CVE id, a named injection/bypass/escalation class, a leaked
// credential. The bare word "security" is deliberately ABSENT: an ordinary
// change whose description says it "improves security" or "hardens the security
// of the login flow" is exactly the false positive this split exists to remove
// (PR #125/#133-era noise: every PR that mentions `docker-compose*.yml` or
// `.github/workflows/**` in prose was parked P0 by triageIssue's text match).
//
// Route-deciding regularity: these mirror the CONCRETE members of SECURITY_HINTS
// (the ones that name a vulnerability class), not the soft ones.
const SECURITY_CLAIM_RE = [
  /\bcve-\d{4}-\d+\b/i,
  /\bvulnerab/i,
  /\bxss\b/i,
  /\bcsrf\b/i,
  /\bssrf\b/i,
  /\bsql injection\b/i,
  /\bauth(?:n|z)? bypass\b/i,
  /\bpriv(?:ilege)? escalation\b/i,
  /\bsecret leak|leaked (?:key|token|credential)/i,
];

/**
 * Classify a PULL REQUEST. Issues and PRs are different objects:
 *
 *   - an ISSUE is a report from the world: its TEXT is all we have, so text
 *     heuristics (including the soft "security" word and path names in prose)
 *     stay the right tool — under-classifying a real report is the expensive
 *     mistake there, and triageIssue keeps that posture unchanged;
 *   - a PR is OUR OWN work with MACHINE-READABLE metadata: what it changes is
 *     known exactly (the changed-file list), so text keyword matches on a PR
 *     body are noise, not signal. Security relevance comes from WHAT THE DIFF
 *     TOUCHES (policy.security_sensitive_paths, already enforced by the gate's
 *     classifyFiles) and the only text that parks a PR is a CONCRETE
 *     vulnerability claim (SECURITY_CLAIM_RE).
 *
 * Deliberately does NOT read the item's existing labels: routing is a pure
 * function of text + files. Whether a stale `security-sensitive` label may be
 * lifted is a separate, conservative decision (labelTransition) that requires
 * THIS pipeline's own prior evidence — a human-applied label is never removed.
 *
 * @returns {{priority:'P0'|'P1'|'P2'|'P3', labels:string[], reasons:string[],
 *            route:'security'|'lane'|'docs', kind:'pr', has_repro:true,
 *            security_sensitive_files:string[], docs_only:boolean}}
 */
export function classifyPullRequest(item, files = [], policy = {}) {
  const title = titleOf(item);
  const body = bodyOf(item);
  const text = title + '\n' + body;
  const reasons = [];
  const labels = [];

  const claim = SECURITY_CLAIM_RE.some((re) => re.test(text));
  if (claim) reasons.push('security_claim');

  // Changed-file metadata, via the GATE's own classifier — intake and the gate
  // must never disagree about what counts as a security-sensitive change.
  const cls = classifyFiles(files, policy);
  if (cls.securitySensitive.length > 0) reasons.push('security_sensitive_files_changed');

  const docsOnly = cls.waivable;

  let priority = 'P2';
  let route = 'lane';
  if (claim) {
    // A PR that reports/fixes a concrete vulnerability is handled in the private
    // channel like an issue report, whatever files it touches.
    priority = 'P0';
    route = 'security';
  } else if (docsOnly) {
    priority = 'P3';
    route = 'docs';
    reasons.push('docs_only_change');
  } else if (cls.securitySensitive.length > 0) {
    // Touches a security-sensitive area without claiming a vulnerability: NOT
    // parked — the GATE already holds this class to the security-review
    // attestation requirements (security_reviewed + security_paths_reviewed).
    // Intake marks it P1 so the lane treats it with care, and records why.
    priority = 'P1';
  }

  if (route === 'security' && policy.security_label) labels.push(policy.security_label);
  if ((route === 'lane' || route === 'docs') && policy.triaged_label) labels.push(policy.triaged_label);

  return {
    priority,
    labels: [...new Set(labels)],
    reasons,
    route,
    kind: 'pr',
    // A pull request is actionable by construction — the "reproduction" is the
    // diff plus its CI. needs_repro never applies to a PR.
    has_repro: true,
    security_sensitive_files: cls.securitySensitive,
    docs_only: docsOnly,
  };
}

/**
 * The prior decision recorded in ONE intake evidence comment, or null. Reads
 * both the current machine-readable fence and the legacy prose shape, so
 * reclassification works on comments posted before this split landed.
 *
 * Legacy prose shape (pre-split): `### Maintainer triage — **P0** · route `security``
 * followed by `- reasons: \`security_hint\`, \`security_path_named\``.
 */
export function parsePriorDecision(commentBody) {
  const body = String(commentBody || '');
  const fence = body.match(/```json\s*\n(\{[\s\S]*?\})\n```/);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1]);
      if (parsed && typeof parsed === 'object' && parsed.route && Array.isArray(parsed.reasons)) return parsed;
    } catch {
      /* fall through to the prose parser */
    }
  }
  const head = body.match(/### Maintainer triage — \*\*(P\d)\*\* · route `(\w+)`/);
  if (!head) return null;
  const reasonsLine = body.match(/^- reasons: (.+)$/m);
  const reasons = reasonsLine
    ? reasonsLine[1].split(',').map((r) => r.trim().replace(/^`|`$/g, '')).filter(Boolean)
    : [];
  return { priority: head[1], route: head[2], reasons };
}

/**
 * May this pipeline LIFT labels it previously applied? The one-way ratchet that
 * makes stale false positives fixable without ever touching a real security
 * signal:
 *
 *   - ISSUES never have labels lifted: their classification is still text-based,
 *     so the same text yields the same decision — there is no "stale" state.
 *   - A PR's security parking is lifted ONLY when EVERY prior INTAKE decision
 *     that routed it `security` did so for purely text-only reasons
 *     (`security_hint` / `security_path_named`) AND the file-based
 *     classification now says it is not security. ANY prior security decision
 *     with a CONCRETE reason (or with no parseable reasons at all — fail
 *     closed) keeps its labels forever. This ratchet is ALL-priors, not
 *     latest-only: an attacker cannot bury a concrete-claim decision under a
 *     later text-only-looking one (adversarial review B1, 2026-11-22).
 *   - Only `security_label` is ever lifted here — `maintainer:blocked` is the
 *     GATE's parking state too (gate-run applies it for ANY block), so intake
 *     evidence alone must never remove it (review m5). The runner does not
 *     even pass blocked_label to this transition.
 *   - Authenticity of the prior decisions is the RUNNER's job: it only feeds
 *     this function comments authored by the pipeline's own identities
 *     (intake-run.mjs), so a forged marker comment by the PR author never
 *     counts as evidence (review B1).
 */
export function labelTransition({ kind, decision, existingLabels = [], priorIntakeDecisions = [], policy = {}, filesTruncated = false }) {
  const existing = [...new Set(existingLabels)];
  const add = decision.labels.filter((l) => !existing.includes(l));
  const remove = [];
  let note = null;

  if (kind !== 'pr') return { add, remove, note };
  if (decision.route === 'security') return { add, remove, note };

  const securityRoutings = [...priorIntakeDecisions].filter(Boolean).filter((d) => d.route === 'security');
  if (securityRoutings.length === 0) return { add, remove, note };

  // EVERY security routing must be provably text-only (reasons present AND all
  // in the text-only set). Unknown, missing, or concrete reasons anywhere in
  // the history ⇒ not liftable, ever.
  const TEXT_ONLY = new Set(['security_hint', 'security_path_named']);
  const allTextOnly = securityRoutings.every(
    (d) => Array.isArray(d.reasons) && d.reasons.length > 0 && d.reasons.every((r) => TEXT_ONLY.has(r)),
  );
  if (!allTextOnly) {
    note = 'prior_security_routing_had_concrete_reasons_labels_kept';
    return { add, remove, note };
  }

  // PARTIAL FILE LIST ⇒ NO LIFT (deepseek-flash review minor, 2026-11-22):
  // getFiles() may still return a truncated list when completeness cannot be
  // proven (it now completes large lists from the git trees API; truncated is
  // true only when that proof fails — see gh.mjs getFiles), and a truncated
  // list can understate a PR's security relevance — an "ordinary"
  // classification drawn from partial data is not evidence enough to remove a
  // security label. The lift is the only action that trusts an ordinary
  // classification; parking/adding is unaffected, and the gate separately
  // blocks truncated-list PRs from merging (changed_files_truncated).
  if (policy.security_label && existing.includes(policy.security_label)) {
    if (filesTruncated) {
      note = 'files_truncated_lift_refused_partial_classification';
      return { add, remove, note };
    }
    remove.push(policy.security_label);
    note = 'lifted_text_only_false_positive';
  }
  return { add, remove, note };
}

/**
 * Decide what the recurring lane should do with one open item, so firings are
 * idempotent: the ledger (labels + evidence comments) is the state machine.
 */
export function nextAction({ kind, item, checks = [], attestation = null, policy = {} }) {
  const labels = ((item && item.labels) || []).map((l) => (typeof l === 'string' ? l : l.name));
  const has = (name) => Boolean(name) && labels.includes(name);

  // A revert item outranks everything: it is a rollback in progress.
  if (has(policy.revert_label)) return { action: 'revert', reason: 'revert_label' };

  if (kind === 'issue') {
    // Security is checked BEFORE the blocked label: intake parks a P0 on
    // `maintainer:blocked` as well, and testing the generic park first made the
    // security hand-off branch unreachable — the lane would have sat in "wait"
    // on a security report instead of routing it.
    if (has(policy.security_label)) return { action: 'security_handoff', reason: 'security_sensitive' };
    if (has(policy.blocked_label)) return { action: 'wait', reason: 'blocked_label_present' };
    if (has(policy.triaged_label)) return { action: 'implement_or_wait', reason: 'already_triaged' };
    return { action: 'triage', reason: 'not_triaged' };
  }

  // A pull request.
  if (has(policy.blocked_label)) return { action: 'wait', reason: 'blocked_label_present' };
  if (!attestation) return { action: 'review', reason: 'no_attestation_for_head' };
  if (attestation.verdict !== 'pass') return { action: 'repair', reason: 'attestation_not_pass' };
  const required = policy.required_checks || [];
  const headSha = item.head && item.head.sha;
  const red = required.filter((name) => {
    const { verdict, ok } = checkVerdictFor(name, checks, headSha);
    return !ok || verdict === 'missing' || verdict === 'stale';
  });
  if (red.length > 0) return { action: 'repair', reason: 'ci_not_green:' + red.join('|') };
  return { action: 'merge', reason: 'all_gates_green' };
}