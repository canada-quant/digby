// Tests for intake triage — the ISSUE vs PULL REQUEST split.
//
// REGRESSION (2026-11-22 maintainer review): triageIssue ran the SAME text
// heuristics on issues and pull requests, so an ordinary PR whose body merely
// contained the word "security" — or NAMED `docker-compose*.yml` /
// `.github/workflows/**` in prose — was parked P0 `security` and stamped
// `maintainer:blocked`. Issues keep the conservative text heuristics (a report
// from the world has nothing but text); pull requests classify from their
// CHANGED FILES plus CONCRETE vulnerability claims. These fixtures fail on the
// pre-split code for every `classifyPullRequest` case.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyPullRequest, labelTransition, parsePriorDecision, triageIssue } from './intake.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));

// ---------------------------------------------------------------------------
// The noisy classes the review reported — each of these was parked P0/security
// by the pre-split text match, and must NOT be now.
// ---------------------------------------------------------------------------

test('REGRESSION noisy class 1: PR whose body says "security" but changes only docs', () => {
  const decision = classifyPullRequest(
    {
      title: 'docs: explain the login flow',
      body: 'This improves the security of the login documentation and mentions security several times. Also see docker-compose.prod.yml and .github/workflows/ci.yml which this PR does NOT touch.',
    },
    [{ filename: 'docs/login.md' }],
    POLICY,
  );
  assert.equal(decision.route, 'docs', 'a docs-only PR must never be security-parked');
  assert.equal(decision.priority, 'P3');
  assert.equal(decision.kind, 'pr');
  assert.ok(!decision.reasons.includes('security_hint'), 'the soft security word is not a PR reason');
  assert.ok(!decision.reasons.includes('security_path_named'), 'naming a sensitive path in PROSE is not a PR reason');
  assert.ok(!decision.labels.includes(POLICY.security_label));
});

test('REGRESSION noisy class 2: licence/benchmark PR that names sensitive paths in prose', () => {
  const decision = classifyPullRequest(
    {
      title: 'chore: update licence header benchmark',
      body: 'Benchmark compares docker-compose.yml vs docker-compose.prod.yml startup. No security impact.',
      labels: [],
    },
    [{ filename: 'LICENSE' }],
    POLICY,
  );
  assert.notEqual(decision.route, 'security');
  assert.notEqual(decision.priority, 'P0');
  assert.ok(!decision.labels.includes(POLICY.security_label));
});

test('REGRESSION noisy class 3: ordinary source PR whose description merely says "hardens security"', () => {
  const decision = classifyPullRequest(
    { title: 'refactor(coding): tidy the run executor', body: 'This hardens the security posture of the run executor loop.' },
    [{ filename: 'backend/src/modules/digby/coding/run-executor.ts' }],
    POLICY,
  );
  assert.equal(decision.route, 'lane');
  assert.equal(decision.priority, 'P2');
  assert.ok(!decision.labels.includes(POLICY.security_label), 'the bare word "security" must not park a PR');
});

// ---------------------------------------------------------------------------
// True security positives — the classes that MUST still route private, on both
// kinds.
// ---------------------------------------------------------------------------

test('TRUE POSITIVE PR: a concrete vulnerability claim routes security whatever the files', () => {
  const decision = classifyPullRequest(
    { title: 'fix: auth bypass in tenant switcher', body: 'The tenant switcher allowed an auth bypass; add the ownership check.' },
    [{ filename: 'backend/src/modules/tenancy/switch.ts' }],
    POLICY,
  );
  assert.equal(decision.route, 'security');
  assert.equal(decision.priority, 'P0');
  assert.ok(decision.reasons.includes('security_claim'));
  assert.ok(decision.labels.includes(POLICY.security_label));
});

test('TRUE POSITIVE PR: a leaked-credential claim routes security even for a docs-only diff', () => {
  const decision = classifyPullRequest(
    { title: 'docs: remove a leaked token from the README example', body: 'The example contained a leaked key; rotate it.' },
    [{ filename: 'README.md' }],
    POLICY,
  );
  assert.equal(decision.route, 'security');
  assert.equal(decision.priority, 'P0');
});

test('TRUE POSITIVE PR: a CVE id routes security', () => {
  const decision = classifyPullRequest(
    { title: 'fix(deps): patch CVE-2026-12345 in the transitive dep', body: 'Bump the dependency.' },
    [{ filename: 'backend/package.json' }, { filename: 'backend/package-lock.json' }],
    POLICY,
  );
  assert.equal(decision.route, 'security');
  assert.equal(decision.priority, 'P0');
});

test('PR touching a security-sensitive path WITHOUT a claim is P1 lane work, never parked', () => {
  const decision = classifyPullRequest(
    { title: 'feat(db): add a column', body: 'Plain schema change, nothing security-related claimed.' },
    [{ filename: 'backend/prisma/schema.prisma' }],
    POLICY,
  );
  assert.equal(decision.route, 'lane');
  assert.equal(decision.priority, 'P1', 'sensitive-area changes are marked for care');
  assert.deepEqual(decision.security_sensitive_files, ['backend/prisma/schema.prisma']);
  assert.ok(decision.reasons.includes('security_sensitive_files_changed'));
  assert.ok(!decision.labels.includes(POLICY.security_label), 'the GATE holds this class, not intake parking');
});

// ---------------------------------------------------------------------------
// Issue semantics are UNCHANGED — pinned here so the split cannot drift.
// ---------------------------------------------------------------------------

test('ISSUE unchanged: the bare word "security" still parks an issue (conservative posture kept)', () => {
  const decision = triageIssue({ title: 'Question about security settings', body: 'How do I configure security headers?' }, POLICY);
  assert.equal(decision.route, 'security');
  assert.equal(decision.priority, 'P0');
});

test('ISSUE unchanged: a concrete vulnerability report with a repro routes security P0', () => {
  const decision = triageIssue(
    {
      title: 'Auth bypass in the session validator',
      body: 'steps to reproduce\n1. craft a cookie\n2. ...\n\n```\ncurl ...\n```',
    },
    POLICY,
  );
  assert.equal(decision.route, 'security');
  assert.equal(decision.priority, 'P0');
  assert.ok(decision.reasons.includes('security_hint'));
});

// ---------------------------------------------------------------------------
// Idempotent reclassification — lifting ONLY this pipeline's own text-only
// parking, never a human's label and never a concrete claim's.
// ---------------------------------------------------------------------------

test('REGRESSION B1: labelTransition lifts ONLY the security label, never maintainer:blocked (the gate owns that one)', () => {
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [POLICY.triaged_label] },
    existingLabels: [POLICY.security_label, POLICY.blocked_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint', 'security_path_named'] }],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, [POLICY.security_label], 'intake evidence may lift only its own security parking, never the gate\'s blocked state');
  assert.equal(t.note, 'lifted_text_only_false_positive');
});

test('REGRESSION (deepseek-flash review minor, 2026-11-22): a TRUNCATED file list never lifts a text-only security parking', () => {
  // getFiles() caps pagination; a partial list can understate security
  // relevance, so the one action that trusts an "ordinary" classification —
  // the lift — is refused on partial data. Fail-first: without the
  // filesTruncated guard this lifts exactly like the fixture above.
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [POLICY.triaged_label] },
    existingLabels: [POLICY.security_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint', 'security_path_named'] }],
    policy: POLICY,
    filesTruncated: true,
  });
  assert.deepEqual(t.remove, [], 'a truncated file list is partial evidence — the security label stays');
  assert.equal(t.note, 'files_truncated_lift_refused_partial_classification');

  const control = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [POLICY.triaged_label] },
    existingLabels: [POLICY.security_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint', 'security_path_named'] }],
    policy: POLICY,
    filesTruncated: false,
  });
  assert.deepEqual(control.remove, [POLICY.security_label], 'a COMPLETE file list still lifts a text-only false positive');
  assert.equal(control.note, 'lifted_text_only_false_positive');
});

test('labelTransition parses the LEGACY prose comment shape (pre-split comments lift too)', () => {
  const legacyComment = [
    '<!-- digby-maintainer-intake:abc -->',
    '### Maintainer triage — **P0** · route `security`',
    '',
    '- reasons: `security_hint`, `security_path_named`',
    '- reproduction present: no',
  ].join('\n');
  const prior = parsePriorDecision(legacyComment);
  assert.equal(prior.route, 'security');
  assert.deepEqual(prior.reasons, ['security_hint', 'security_path_named']);

  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label, POLICY.blocked_label],
    priorIntakeDecisions: [prior],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, [POLICY.security_label], 'a legacy text-only parking lifts the security label only');
});

test('REGRESSION B1 ratchet: a LATER text-only-looking decision cannot bury an earlier CONCRETE-claim security routing', () => {
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label, POLICY.blocked_label],
    priorIntakeDecisions: [
      { priority: 'P0', route: 'security', reasons: ['security_hint', 'security_claim'] },
      { priority: 'P0', route: 'security', reasons: ['security_hint'] },
    ],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, [], 'ANY prior concrete security reason keeps the labels forever');
  assert.equal(t.note, 'prior_security_routing_had_concrete_reasons_labels_kept');
});

test('REGRESSION B1 fail-closed: a security-routing prior with NO parseable reasons is not liftable', () => {
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: [] }],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, []);
  assert.equal(t.note, 'prior_security_routing_had_concrete_reasons_labels_kept');
});

test('labelTransition NEVER lifts a parking whose prior reasons include a concrete claim', () => {
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint', 'security_claim'] }],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, []);
  assert.equal(t.note, 'prior_security_routing_had_concrete_reasons_labels_kept');
});

test('labelTransition NEVER lifts a label with no intake evidence behind it (a human applied it)', () => {
  const t = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label],
    priorIntakeDecisions: [],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, []);
});

test('labelTransition NEVER lifts anything on an issue', () => {
  const t = labelTransition({
    kind: 'issue',
    decision: { route: 'lane', labels: [] },
    existingLabels: [POLICY.security_label, POLICY.blocked_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint'] }],
    policy: POLICY,
  });
  assert.deepEqual(t.remove, []);
});

test('labelTransition is idempotent: after the labels are gone there is nothing left to remove', () => {
  const t1 = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [POLICY.triaged_label] },
    existingLabels: [POLICY.security_label, POLICY.blocked_label],
    priorIntakeDecisions: [{ priority: 'P0', route: 'security', reasons: ['security_hint'] }],
    policy: POLICY,
  });
  assert.equal(t1.remove.length, 1, 'only the security label lifts');
  // Second firing: labels already lifted; the new prior decision is the
  // non-security one, so there is no security parking left to undo.
  const t2 = labelTransition({
    kind: 'pr',
    decision: { route: 'lane', labels: [POLICY.triaged_label] },
    existingLabels: [POLICY.triaged_label],
    priorIntakeDecisions: [
      { priority: 'P0', route: 'security', reasons: ['security_hint'] },
      { priority: 'P2', route: 'lane', reasons: ['security_sensitive_files_changed'] },
    ],
    policy: POLICY,
  });
  assert.deepEqual(t2.remove, []);
  assert.deepEqual(t2.add, [], 'the triaged label already present is not re-added');
});

test('parsePriorDecision reads the machine-readable fence this pipeline now posts', () => {
  const fenced = [
    '<!-- digby-maintainer-intake:def -->',
    '```json',
    JSON.stringify({ kind: 'pr', priority: 'P1', route: 'lane', reasons: ['security_sensitive_files_changed'] }, null, 2),
    '```',
  ].join('\n');
  const prior = parsePriorDecision(fenced);
  assert.equal(prior.route, 'lane');
  assert.deepEqual(prior.reasons, ['security_sensitive_files_changed']);
});

test('a PR decision fingerprint input is stable and complete (route+reasons both count)', () => {
  // Not exported: pinned indirectly — same inputs MUST give the same decision
  // object shape so the runner's fingerprint (title/state/kind/labels/route/
  // reasons) is stable across re-runs.
  const a = classifyPullRequest({ title: 't', body: 'b' }, [{ filename: 'docs/a.md' }], POLICY);
  const b = classifyPullRequest({ title: 't', body: 'b' }, [{ filename: 'docs/a.md' }], POLICY);
  assert.deepEqual(a, b);
});
