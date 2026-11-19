// Intake triage — turns a GitHub issue (or a PR that arrived without a lane) into
// a deterministic, auditable priority + routing decision.
//
// Same design rule as gate.mjs: pure functions, no network, no checkout of
// untrusted code, and every decision carries machine-readable codes.

import { checkVerdictFor, matchesAnyPath } from './gate.mjs';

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
  if (reasons.includes('needs_repro') && policy.needs_repro_label) labels.push(policy.needs_repro_label);

  return { priority, labels: [...new Set(labels)], reasons, route, has_repro: hasRepro };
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