// Tests for the exact-head merge gate. Plain `node --test` (no install step, no
// extra dependency) so the gate's own logic runs in seconds inside ci.yml.
//
// These are BEHAVIOURAL tests: each one pins a specific way the gate could be
// talked into merging something it must not merge. Several of them are
// regression tests for defects found by an adversarial review of this very
// change — they are marked "REGRESSION" with the defect they pin.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  autoMergeAction,
  canonicalJson,
  jobExitCode,
  checkVerdictFor,
  classifyFiles,
  classifyMergeFailure,
  digestOf,
  evaluate,
  globToRegExp,
  matchesAnyPath,
  mayMutate,
  mergeArmAnnotation,
  mergeTokenPlan,
  nativeAutoMergeAnnotation,
  nativeRefusalBlocksMerge,
  nativeRefusalUnconfirmed,
  parseAttestations,
  sha256,
  summarise,
  validateAttestation,
} from './gate.mjs';
import { nextAction, triageIssue } from './intake.mjs';

const POLICY = {
  schema_version: 1,
  default_branch: 'main',
  merge_method: 'squash',
  self_check_name: 'maintainer · exact-head attestation',
  auto_merge_label: 'maintainer:merge-ready',
  blocked_label: 'maintainer:blocked',
  revert_label: 'maintainer:revert',
  triaged_label: 'maintainer:triaged',
  needs_repro_label: 'maintainer:needs-repro',
  security_label: 'security-sensitive',
  required_checks: ['backend · jest', 'secret scan (gitleaks)'],
  attestation: {
    marker: 'digby-maintainer-attestation',
    schema_version: 1,
    max_age_hours: 72,
    legacy_prs: [],
    allowed_attestation_authors: ['example-org'],
    forbidden_reviewer_models: ['unset', 'unknown', 'n/a', 'none', ''],
    require_distinct_identity: false,
    require_distinct_reviewer_model: true,
    allowed_severities: ['blocker', 'major', 'minor', 'note'],
    blocking_severities: ['blocker', 'major'],
  },
  security_sensitive_paths: [
    'backend/src/**/auth/**',
    'backend/src/**/*auth*',
    '.github/workflows/**',
    'scripts/maintainer/**',
  ],
  waivable_paths: ['docs/**', '**/*.md', '**/*.test.mjs', 'package-lock.json'],
  never_waivable_paths: ['.github/workflows/**', '.github/maintainer/**', 'scripts/maintainer/**'],
};

const NOW = '2026-11-12T00:00:00Z';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);

function pr(overrides = {}) {
  return {
    number: 42,
    state: 'open',
    draft: false,
    created_at: '2026-11-11T20:00:00Z',
    user: { login: 'example-org' },
    base: { ref: 'main', sha: 'c'.repeat(40) },
    head: { sha: HEAD, ref: 'fix/thing' },
    ...overrides,
  };
}

function run_(headSha, name, conclusion, startedAt = '2026-11-11T23:00:00Z') {
  return {
    id: Math.floor(Math.random() * 1e6),
    name,
    head_sha: headSha,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion: conclusion || null,
    started_at: startedAt,
    completed_at: conclusion ? startedAt : null,
  };
}

function greenChecks(headSha = HEAD) {
  return [run_(headSha, 'backend · jest', 'success'), run_(headSha, 'secret scan (gitleaks)', 'success')];
}

function payload(overrides = {}) {
  const base = {
    schema_version: 1,
    head_sha: HEAD,
    pr: 42,
    verdict: 'pass',
    generated_at: '2026-11-11T23:00:00Z',
    author: { identity: 'lane:b3228585', model: 'deepseek-flash' },
    reviewer: { identity: 'reviewer:seat', model: 'glm-5.3', role: 'independent-reviewer' },
    checks_reviewed: ['backend · jest', 'secret scan (gitleaks)'],
    findings: [{ severity: 'minor', summary: 'naming', resolved: true }],
    tests: { fail_first: true, command: 'node --test .github/maintainer/gate.test.mjs' },
    security_reviewed: true,
    security_paths_reviewed: [],
    ...overrides,
  };
  return { ...base, digest: digestOf(base) };
}

let nextCommentId = 1000;
function comment(p, overrides = {}) {
  nextCommentId += 1;
  return {
    id: nextCommentId,
    user: { login: 'example-org' },
    created_at: '2026-11-11T23:05:00Z',
    body:
      'Independent review recorded.\n\n<!-- digby-maintainer-attestation:begin -->\n```json\n' +
      JSON.stringify(p, null, 2) +
      '\n```\n<!-- digby-maintainer-attestation:end -->\n',
    ...overrides,
  };
}

function run(overrides = {}) {
  return evaluate({
    pr: pr(),
    checks: greenChecks(),
    comments: [comment(payload())],
    files: [{ filename: 'backend/src/thing.ts' }],
    policy: POLICY,
    now: NOW,
    ...overrides,
  });
}

// ---------------------------------------------------------------- happy path

test('passes when CI is green on the head and a valid attestation is bound to it', () => {
  const r = run();
  assert.equal(r.decision, 'pass', r.reasons.join(','));
  assert.equal(r.eligible_for_auto_merge, true);
  assert.deepEqual(r.reasons, []);
});

// ------------------------------------------------------- the exact-head rules

test('blocks when no attestation exists for the head', () => {
  const r = run({ comments: [] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_missing_for_head'));
});

test('an attestation for a DIFFERENT head does not carry over (new head invalidates it)', () => {
  const stale = comment(payload({ head_sha: OLD_HEAD }));
  const r = run({ comments: [stale] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_missing_for_head'));
  assert.ok(r.notes.some((n) => n.startsWith('attestations_for_other_heads_ignored')));
});

test('a stale head check run does not count even when the same check is green on a newer head', () => {
  const checks = [run_(OLD_HEAD, 'backend · jest', 'success'), run_(HEAD, 'secret scan (gitleaks)', 'success')];
  const r = run({ checks });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('check_stale:backend · jest'));
});

test('a failing required check blocks', () => {
  const checks = [run_(HEAD, 'backend · jest', 'failure'), run_(HEAD, 'secret scan (gitleaks)', 'success')];
  const r = run({ checks });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('check_not_green:backend · jest')));
});

test('a pending required check blocks (queued is not green)', () => {
  const checks = [run_(HEAD, 'backend · jest', null), run_(HEAD, 'secret scan (gitleaks)', 'success')];
  const r = run({ checks });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('check_not_green:backend · jest')));
});

// REGRESSION (review finding 9): GitHub returns check runs NEWEST FIRST, so
// taking the last element read the OLDEST run — a job that was re-run from green
// to red still read as green.
test('REGRESSION: the NEWEST run of a re-run check wins, not the oldest', () => {
  const checks = [
    run_(HEAD, 'backend · jest', 'failure', '2026-11-11T23:30:00Z'), // newest, listed first
    run_(HEAD, 'backend · jest', 'success', '2026-11-11T23:00:00Z'), // older
    run_(HEAD, 'secret scan (gitleaks)', 'success'),
  ];
  assert.equal(checkVerdictFor('backend · jest', checks, HEAD).verdict, 'failure');
  const r = run({ checks });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('check_not_green:backend · jest')));
});

test('REGRESSION: a re-run from red to green also resolves correctly', () => {
  const checks = [
    run_(HEAD, 'backend · jest', 'success', '2026-11-11T23:30:00Z'),
    run_(HEAD, 'backend · jest', 'failure', '2026-11-11T23:00:00Z'),
    run_(HEAD, 'secret scan (gitleaks)', 'success'),
  ];
  assert.equal(checkVerdictFor('backend · jest', checks, HEAD).verdict, 'success');
  assert.equal(run({ checks }).decision, 'pass');
});

// ------------------------------------------------------------- the attestation

test('attestation verdict "fail" blocks even with green CI', () => {
  const r = run({ comments: [comment(payload({ verdict: 'fail' }))] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('verdict_not_pass'));
});

test('an UNRESOLVED blocker/major finding blocks; a resolved one does not', () => {
  const blocking = [comment(payload({ findings: [{ severity: 'major', summary: 'race', resolved: false }] }))];
  assert.ok(run({ comments: blocking }).reasons.some((x) => x.startsWith('open_blocking_findings')));

  const resolved = [comment(payload({ findings: [{ severity: 'major', summary: 'race', resolved: true }] }))];
  assert.equal(run({ comments: resolved }).decision, 'pass');
});

test('tampering with the payload after the fact is caught by the digest', () => {
  const p = payload();
  p.verdict = 'fail'; // digest no longer matches
  const r = run({ comments: [comment(p)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('digest_mismatch'));
});

test('a forged digest is caught', () => {
  const p = payload();
  p.digest = sha256('nonsense');
  const r = run({ comments: [comment(p)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('digest_mismatch'));
});

test('an expired attestation blocks', () => {
  const r = run({ comments: [comment(payload({ generated_at: '2026-11-01T00:00:00Z' }))] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_expired'));
});

test('the reviewer model must differ from the implementer model', () => {
  const same = payload({ reviewer: { identity: 'r', model: 'deepseek-flash', role: 'x' } });
  const r = run({ comments: [comment(same)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('reviewer_model_equals_author_model'));
});

test('the reviewer identity must not be the implementer identity', () => {
  const same = payload({ reviewer: { identity: 'lane:b3228585', model: 'glm-5.3', role: 'x' } });
  const r = run({ comments: [comment(same)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('reviewer_identity_equals_implementer'));
});

// REGRESSION (review finding 13): attest.mjs defaulted the reviewer model to the
// literal string "unset", which is truthy, so omitting --reviewer-model silently
// satisfied the independence check.
test('REGRESSION: a placeholder reviewer model never satisfies independence', () => {
  const p = payload({ reviewer: { identity: 'reviewer:seat', model: 'unset', role: 'x' } });
  const r = run({ comments: [comment(p)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('reviewer_model_placeholder'));
});

test('the reviewer must list every required check it reviewed', () => {
  const p = payload({ checks_reviewed: ['backend · jest'] });
  const r = run({ comments: [comment(p)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('checks_not_reviewed')));
});

// REGRESSION (review finding 2): the comment author was never checked, so any
// account able to comment could post itself a "pass".
test('REGRESSION: an attestation from an unauthorised commenter does not count', () => {
  const outsider = comment(payload(), { user: { login: 'outside-contributor' } });
  const r = run({ comments: [outsider] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_author_not_authorised'));
  assert.ok(r.notes.some((n) => n.startsWith('untrusted_attestations_ignored')));
});

// REGRESSION (review finding 3): "newest attestation wins" let a later comment
// erase a reviewer's block.
test('REGRESSION: a fail on this head is STICKY — a later pass does not erase it', () => {
  const bad = comment(payload({ verdict: 'fail' }), { created_at: '2026-11-11T22:00:00Z' });
  const sneaky = comment(payload(), { created_at: '2026-11-11T23:30:00Z' });
  const r = run({ comments: [bad, sneaky] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_fail_on_record'));
});

test('fixing the code makes a new head with a clean slate (the block is not permanent)', () => {
  // The fail was recorded against the OLD head; the new head has only a pass.
  const badOldHead = comment(payload({ head_sha: OLD_HEAD, verdict: 'fail' }));
  const r = run({ comments: [badOldHead, comment(payload())] });
  assert.equal(r.decision, 'pass', r.reasons.join(','));
});

test('REGRESSION: an attestation naming a different PR is refused', () => {
  const r = run({ comments: [comment(payload({ pr: 777 }))] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_wrong_pr'));
});

test('an unparseable attestation comment is reported, not ignored', () => {
  const broken = {
    id: 1,
    user: { login: 'example-org' },
    created_at: '2026-11-11T23:00:00Z',
    body: '<!-- digby-maintainer-attestation:begin -->\n```json\n{not json\n```\n<!-- digby-maintainer-attestation:end -->',
  };
  const r = run({ comments: [broken] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_unparseable'));
});

test('among several authorised passes for one head, the newest is the recorded one', () => {
  const older = comment(payload(), { created_at: '2026-11-11T22:00:00Z' });
  const newer = comment(payload({ findings: [{ severity: 'note', summary: 'newer', resolved: true }] }), {
    created_at: '2026-11-11T23:30:00Z',
  });
  const r = run({ comments: [older, newer] });
  assert.equal(r.decision, 'pass');
  assert.equal(r.evidence.attestation.comment_id, newer.id);
});

// ---------------------------------------------------------------- security

test('a security-sensitive path without a security review blocks', () => {
  const files = [{ filename: 'backend/src/modules/auth/login.ts' }];
  const noReview = payload({ security_reviewed: false, security_paths_reviewed: [] });
  const r = run({ files, comments: [comment(noReview)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('security_review_missing'));
});

test('a security path that was not actually reviewed blocks', () => {
  const files = [{ filename: 'backend/src/modules/auth/login.ts' }];
  const p = payload({ security_reviewed: true, security_paths_reviewed: ['backend/src/other.ts'] });
  const r = run({ files, comments: [comment(p)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('security_paths_not_reviewed')));
});

// REGRESSION (review finding 4): the gate's OWN code was classified "waivable CI"
// and was not security-sensitive — a PR rewriting the merge logic needed neither a
// test nor a security review.
test('REGRESSION: the gate\'s own scripts are security-sensitive and never waivable', () => {
  const files = [{ filename: 'scripts/maintainer/gate-run.mjs' }];
  const cls = classifyFiles(files, POLICY);
  assert.equal(cls.waivable, false);
  assert.ok(cls.securitySensitive.includes('scripts/maintainer/gate-run.mjs'));

  const weak = payload({
    security_reviewed: false,
    security_paths_reviewed: [],
    tests: { fail_first: false, waiver_reason: 'it is only CI' },
  });
  const r = run({ files, comments: [comment(weak)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('no_fail_first_test'));
  assert.ok(r.reasons.includes('security_review_missing'));
});

// REGRESSION (review finding 7): >2000 changed files truncated the list, dropping a
// security-sensitive file and silently waiving both the security review and the test.
test('REGRESSION: a truncated changed-file list blocks instead of waiving silently', () => {
  const files = [{ filename: 'docs/a.md' }];
  const r = run({
    pr: pr({ changed_files: 2500 }),
    files,
    comments: [comment(payload({ tests: { fail_first: false, waiver_reason: 'docs only' }, security_reviewed: false }))],
  });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('changed_files_truncated')));
});

// ---------------------------------------------------------------- tests policy

test('a source change needs a fail-first test', () => {
  const noTest = payload({ tests: { fail_first: false } });
  const r = run({ comments: [comment(noTest)] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('no_fail_first_test'));
});

test('a docs-only change may waive the fail-first test WITH a reason, never silently', () => {
  const files = [{ filename: 'docs/SELF_HOST.md' }];
  const waived = payload({ tests: { fail_first: false, waiver_reason: 'docs only' } });
  const ok = run({ files, comments: [comment(waived)] });
  assert.equal(ok.decision, 'pass', ok.reasons.join(','));
  assert.equal(ok.evidence.waivable, true);

  const silent = payload({ tests: { fail_first: false } });
  const bad = run({ files, comments: [comment(silent)] });
  assert.equal(bad.decision, 'block');
  assert.ok(bad.reasons.includes('waiver_reason_missing'));
});

// -------------------------------------------------------------------- shape

test('a draft pull request is never merge-eligible', () => {
  const r = run({ pr: pr({ draft: true }) });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('pr_is_draft'));
});

test('a pull request based on something other than main blocks', () => {
  const r = run({ pr: pr({ base: { ref: 'release/1.0', sha: 'd'.repeat(40) } }) });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.some((x) => x.startsWith('base_not_default_branch')));
});

// ------------------------------------------------------------------- legacy

// REGRESSION (review finding 5): a DATE-based legacy cutoff exempted every PR
// opened before the cutoff — including the gate's own PR — and kept re-exempting
// every future unreviewed head pushed to those branches. Replaced by a finite list.
test('REGRESSION: there is no date-based legacy exemption (an old PR is still gated)', () => {
  const r = run({ pr: pr({ created_at: '2026-11-01T00:00:00Z' }), comments: [], checks: [] });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_missing_for_head'));
});

test('REGRESSION: the gate does not exempt its own pull request', () => {
  const r = run({ pr: pr({ number: 21, created_at: '2026-11-11T17:49:58Z' }), comments: [] });
  assert.equal(r.decision, 'block');
});

test('an explicitly listed legacy PR is exempt, and is never auto-merged', () => {
  const policy = { ...POLICY, attestation: { ...POLICY.attestation, legacy_prs: [42] } };
  const r = evaluate({ pr: pr(), checks: [], comments: [], files: [{ filename: 'backend/src/x.ts' }], policy, now: NOW });
  assert.equal(r.decision, 'pass');
  assert.equal(r.eligible_for_auto_merge, false);
  assert.equal(r.evidence.legacy, true);
  assert.ok(r.notes.includes('legacy_by_explicit_list'));
});

test('the legacy list does not exempt a different PR number', () => {
  const policy = { ...POLICY, attestation: { ...POLICY.attestation, legacy_prs: [41] } };
  const r = evaluate({ pr: pr(), checks: [], comments: [], files: [], policy, now: NOW });
  assert.equal(r.decision, 'block');
});

// ---------------------------------------------------------------- primitives

test('summarise() states the verdict, the head and the reasons', () => {
  const r = run({ comments: [] });
  const md = summarise(r);
  assert.match(md, /BLOCK/);
  assert.ok(md.includes(HEAD));
  assert.ok(md.includes('attestation_missing_for_head'));
});

test('canonicalJson is stable across key order and rejects undefined outright', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: '1' }));
  // REGRESSION (review finding 14): undefined was stringified, colliding with the
  // literal string "undefined" and changing form across a JSON round-trip. It is
  // now REFUSED, so a payload carrying one can neither be digested nor attested.
  assert.throws(() => canonicalJson({ a: undefined }), /undefined is not representable|undefined value/);
  assert.throws(() => digestOf({ a: undefined }), /undefined is not representable|undefined value/);
  // and the two forms can never collide, because the undefined one does not exist
  assert.equal(digestOf({ a: 'undefined' }), sha256(canonicalJson({ a: 'undefined' })));
});

test('glob matching: ** spans segments, * does not', () => {
  assert.ok(globToRegExp('docs/**').test('docs/a/b/c.md'));
  assert.ok(globToRegExp('backend/src/**/*auth*').test('backend/src/modules/x/auth.ts'));
  assert.ok(!globToRegExp('backend/src/*.ts').test('backend/src/a/b.ts'));
  assert.ok(matchesAnyPath('.github/workflows/ci.yml', POLICY.security_sensitive_paths));
  assert.ok(!matchesAnyPath('backend/src/thing.ts', POLICY.security_sensitive_paths));
});

test('classifyFiles marks only genuinely non-shipping changes waivable', () => {
  assert.equal(classifyFiles([{ filename: 'docs/a.md' }], POLICY).waivable, true);
  assert.equal(classifyFiles([{ filename: 'x.test.mjs' }], POLICY).waivable, true);
  assert.equal(classifyFiles([{ filename: 'package-lock.json' }], POLICY).waivable, true);
  assert.equal(classifyFiles([{ filename: 'backend/src/a.ts' }], POLICY).waivable, false);
  assert.equal(classifyFiles([{ filename: 'backend/src/a.ts' }, { filename: 'docs/x.md' }], POLICY).waivable, false);
  assert.equal(classifyFiles([], POLICY).waivable, false);
  assert.equal(classifyFiles([{ filename: '.github/maintainer/gate.mjs' }], POLICY).waivable, false);
});

test('parseAttestations tolerates prose around the block and multiple blocks per comment', () => {
  const one = comment(payload());
  const two = comment(payload({ head_sha: OLD_HEAD }));
  const merged = { id: 5, user: { login: 'example-org' }, created_at: NOW, body: two.body + '\n\nmore prose\n\n' + one.body };
  const parsed = parseAttestations([merged], POLICY.attestation.marker);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed.map((p) => p.payload.head_sha).sort(), [HEAD, OLD_HEAD].sort());
});

test('validateAttestation reports schema drift rather than throwing', () => {
  const problems = validateAttestation(
    { schema_version: 99 },
    { pr: pr(), policy: POLICY, nowMs: Date.parse(NOW), securitySensitive: [], waivable: false, requiredChecks: POLICY.required_checks },
  );
  assert.ok(problems.includes('schema_version_mismatch'));
});

// -------------------------------------------------------------------- intake

test('triage: a security report becomes P0 + the security label, never a public discussion', () => {
  const t = triageIssue({ title: 'Auth bypass in admin route', body: 'steps to reproduce:\n1. ...' }, POLICY);
  assert.equal(t.priority, 'P0');
  assert.equal(t.route, 'security');
  assert.ok(t.labels.includes('security-sensitive'));
});

test('triage: a crash with a reproduction outranks a typo report', () => {
  const crash = triageIssue({ title: 'Instance crashes on upgrade', body: 'reproduce:\n```\nup -d\n```' }, POLICY);
  const typo = triageIssue({ title: 'typo in docs', body: 'minor' }, POLICY);
  assert.equal(crash.priority, 'P1');
  assert.equal(typo.priority, 'P3');
});

test('triage: a report without a reproduction is flagged needs-repro', () => {
  const t = triageIssue({ title: 'something feels off', body: 'it broke' }, POLICY);
  assert.ok(t.labels.includes('maintainer:needs-repro'));
  assert.ok(t.reasons.includes('needs_repro'));
});

test('nextAction is idempotent from labels alone (a re-fired lane does not redo work)', () => {
  assert.equal(
    nextAction({ kind: 'issue', item: { labels: [{ name: 'maintainer:triaged' }] }, policy: POLICY }).action,
    'implement_or_wait',
  );
  assert.equal(nextAction({ kind: 'issue', item: { labels: [] }, policy: POLICY }).action, 'triage');
});

// REGRESSION (review finding 12): intake parks a P0 on the blocked label too, and
// the generic park was tested first — making the security hand-off unreachable.
test('REGRESSION: a security issue routes to security_handoff even though it is also parked', () => {
  const t = nextAction({
    kind: 'issue',
    item: { labels: [{ name: 'security-sensitive' }, { name: 'maintainer:blocked' }] },
    policy: POLICY,
  });
  assert.equal(t.action, 'security_handoff');
});

test('nextAction: a PR with no attestation is reviewed, a blocked label parks it', () => {
  const item = { head: { sha: HEAD }, labels: [] };
  assert.equal(nextAction({ kind: 'pr', item, policy: POLICY }).action, 'review');
  assert.equal(
    nextAction({ kind: 'pr', item: { ...item, labels: [{ name: 'maintainer:blocked' }] }, policy: POLICY }).action,
    'wait',
  );
  assert.equal(
    nextAction({ kind: 'pr', item: { ...item, labels: [{ name: 'maintainer:revert' }] }, policy: POLICY }).action,
    'revert',
  );
});

test('nextAction: a red required check sends the item to repair, not merge', () => {
  const item = { head: { sha: HEAD }, labels: [] };
  const checks = [run_(HEAD, 'backend · jest', 'failure'), run_(HEAD, 'secret scan (gitleaks)', 'success')];
  const act = nextAction({ kind: 'pr', item, checks, attestation: { verdict: 'pass' }, policy: POLICY });
  assert.equal(act.action, 'repair');
  assert.ok(act.reason.startsWith('ci_not_green'));
});

// REGRESSION (adversarial review, 2026-11-11): native auto-merge is a STANDING
// instruction — GitHub merges when the required checks go green without re-consulting
// the gate. The gate used to merely decline to re-arm on a BLOCK, so an auto-merge armed
// by an earlier PASS survived a later blocked commit and would have merged it on the four
// ci.yml checks alone (at the time — 2026-11-11 — the attestation was not a required
// context; it has been required on `main` since 2026-11-20, which is now the primary
// barrier and makes this ACTIVE disarm defence-in-depth). Every non-pass verdict
// must map to an ACTIVE 'disable'. This test fails if anyone reintroduces "do nothing".
test('REGRESSION: every non-pass verdict ACTIVELY disarms native auto-merge', () => {
  assert.equal(autoMergeAction({ eligible_for_auto_merge: true }), 'enable');
  assert.equal(autoMergeAction({ eligible_for_auto_merge: false }), 'disable');
  // The dangerous shape: a blocked verdict must never read as "leave it alone".
  assert.equal(autoMergeAction({ decision: 'block', eligible_for_auto_merge: false }), 'disable');
  assert.equal(autoMergeAction({ decision: 'pass', eligible_for_auto_merge: false }), 'disable');
  // A malformed/undefined verdict must fail CLOSED (disarm), never open.
  assert.equal(autoMergeAction(undefined), 'disable');
  assert.equal(autoMergeAction({}), 'disable');
});

// REGRESSION (adversarial review round 3): a legacy PR must never be WRITTEN to, on ANY
// write path. The rule used to live only in some call sites, so publishCheck stamped an
// attestation check onto PRs 13/15-20 on every gate event (verified: all seven carried
// one) while the doc promised they were "never mutated". mayMutate is now the single
// predicate; this test pins the decision.
test('REGRESSION: mayMutate refuses every write to a legacy PR', () => {
  assert.equal(mayMutate({ evidence: { legacy: true } }), false);
  assert.equal(mayMutate({ evidence: { legacy: true }, eligible_for_auto_merge: true }), false);
  assert.equal(mayMutate({ evidence: {} }), true);
  assert.equal(mayMutate({}), true);
  assert.equal(mayMutate(undefined), true);
});

// REGRESSION (adversarial review round 3): moving a rule into a pure function pins the
// DECISION, not the WIRING — deleting the caller's guard left all tests green. This reads
// the caller's own source and fails if any write path stops consulting the predicate.
// It is deliberately a source assertion: there is no way to unit-test the wiring of a
// top-level script that runs main() on import, and a missing guard is exactly the defect.
test('REGRESSION: every write path in gate-run.mjs consults mayMutate BEFORE writing', () => {
  const src = readFileSync(new URL('../../scripts/maintainer/gate-run.mjs', import.meta.url), 'utf8');
  const fnBody = (name) => {
    const start = src.indexOf(`async function ${name}(`);
    assert.ok(start !== -1, `${name} not found`);
    const next = src.indexOf('\nasync function ', start + 1);
    return src.slice(start, next === -1 ? src.length : next);
  };
  // Strip comments so a mention in prose cannot satisfy the assertion — review round 4
  // showed `// mayMutate(result) would go here` passed the naive regex.
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const fn of ['publishCheck', 'reconcileLabels', 'enableAutoMerge', 'mergeAtHead']) {
    const code = stripComments(fnBody(fn));
    const guardAt = code.search(/mayMutate\s*\(|action\s*===\s*'skip'/);
    assert.ok(
      guardAt !== -1,
      `${fn} must consult mayMutate() (a legacy PR must never be mutated) — a comment does not count`,
    );
    // ORDERING: the guard must precede the first write. Review round 4 showed that moving
    // the real guard below the POST still passed, which is the defect wearing a fix.
    const firstWriteAt = code.search(/\bapi\s*\(|check-runs/);
    if (firstWriteAt !== -1) {
      assert.ok(
        guardAt < firstWriteAt,
        `${fn} must check mayMutate() BEFORE its first write (guard at ${guardAt}, write at ${firstWriteAt})`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// jobExitCode — the WORKFLOW job's exit code (PR #50 independent-review blocker).
//
// The early pull_request_target evaluation honestly BLOCKs while CI is still
// running (check_not_green:*=in_progress), and that job's own check run lands on
// the PR head NEVER to be repainted (the post-CI workflow_run re-trigger's job
// check lands on the default-branch sha). A non-zero exit there pinned every PR
// at UNSTABLE — mergeStateStatus is computed from ALL check runs and is
// name-agnostic, so the 630def4e job rename did not fix it. The exit code must
// therefore reflect whether the verdict was DELIVERED, not the verdict itself.
// FAIL-FIRST: revert jobExitCode to `return result.decision === 'pass' ? 0 : 1`
// and the "block delivered" cases below fail.
// ---------------------------------------------------------------------------
test('jobExitCode: a PUBLISHED block exits 0 — the attestation check run carries the block', () => {
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 1 } }), 0);
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 1 }, autoMerge: { enabled: false, disarmed: true } }), 0);
  // An UPDATE of an existing check run is also a delivery.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 123, updated: true } }), 0);
});

test('jobExitCode: a published PASS exits 0, including with auto-merge armed', () => {
  assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 } }), 0);
  assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: { enabled: true } }), 0);
});

test('jobExitCode: a verdict NOT delivered exits 1, whatever the decision', () => {
  // publishCheck threw for a non-403 reason — no check run on the head at all.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: false, reason: 'publish_failed' } }), 1);
  assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: false, reason: 'publish_failed' } }), 1);
  // Missing entirely (defensive: main() always passes one, but the contract must hold).
  assert.equal(jobExitCode({ decision: 'pass' }), 1);
});

test('jobExitCode: DOCUMENTED skips still delivered the verdict (exit 0), unknown skips do not', () => {
  // A legacy PR is never mutated by design — skipping the check run IS the delivery.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: false, skipped: 'legacy_pr' } }), 0);
  // A PAT running the gate locally cannot create check runs; the evaluation is
  // still valid and the workflow never runs this path.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: false, reason: 'token_cannot_create_check_runs' } }), 0);
  // Any OTHER skip shape is not a documented delivery — fail loud.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: false, skipped: 'something_new' } }), 1);
});

test('jobExitCode: a block-side disarm FAILURE stays loud (exit 1)', () => {
  // The one block-side danger: an auto-merge left ARMED on a blocked head.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 1 }, autoMerge: { failed: true } }), 1);
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 1 }, autoMerge: { enabled: true, disarmed: false, failed: false } }), 1);
  // A disable that succeeded is fine — that is the block being enforced.
  assert.equal(jobExitCode({ decision: 'block', checkRunId: { published: true, id: 1 }, autoMerge: { enabled: false, disarmed: true } }), 0);
});

test('REGRESSION: main()\'s publish path uses jobExitCode, never decision alone', () => {
  const src = readFileSync(new URL('../../scripts/maintainer/gate-run.mjs', import.meta.url), 'utf8');
  const mainStart = src.indexOf('async function main()');
  assert.ok(mainStart !== -1, 'main() not found');
  // main() ends at its own closing brace, directly before the module-entry
  // `if (import.meta.url ...)` wrapper (whose catch carries the exit(2)).
  const entryAt = src.indexOf('if (import.meta.url', mainStart);
  assert.ok(entryAt !== -1, 'module-entry wrapper not found');
  const body = src.slice(mainStart, entryAt);
  // Strip comments: a prose mention of jobExitCode must not satisfy the pin.
  const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const exitLines = stripped.split('\n').filter((l) => l.includes('process.exit('));
  // Exactly three exits live in main(): the default-branch skip (0), the --json
  // read (verdict-coded), and the publish path (delivery-coded).
  assert.equal(exitLines.length, 3, `expected 3 exits in main(), found ${exitLines.length}: ${JSON.stringify(exitLines)}`);
  const [skipExit, jsonExit, publishExit] = exitLines;
  assert.match(skipExit, /exit\(0\)/, 'the default-branch skip must exit 0');
  assert.match(jsonExit, /decision === 'pass' \? 0 : 1/, 'the --json branch (no writes) keeps the verdict exit code');
  assert.match(publishExit, /jobExitCode\(/, 'the publish path must exit via jobExitCode()');
  assert.ok(!/decision === 'pass' \? 0 : 1/.test(publishExit), 'the publish path must not exit on the verdict alone');
});

// REGRESSION (ticket 8eb3b4c7, review finding M2): the helpers were pinned in
// isolation but main()'s WIRING of them was not — a refactor that dropped the
// annotateCheck call or the merge: argument into jobExitCode failed nothing. This
// reads main()'s own source, like the pin above.
test('REGRESSION (8eb3b4c7): main() annotates the merge-arm outcome and threads it into the exit code', () => {
  const src = readFileSync(new URL('../../scripts/maintainer/gate-run.mjs', import.meta.url), 'utf8');
  const mainStart = src.indexOf('async function main()');
  assert.ok(mainStart !== -1, 'main() not found');
  const entryAt = src.indexOf('if (import.meta.url', mainStart);
  assert.ok(entryAt !== -1, 'module-entry wrapper not found');
  const body = src.slice(mainStart, entryAt);
  // Strip comments so prose cannot satisfy the pin.
  const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  // The merge outcome must cover BOTH modes: --merge evidence and the
  // --enable-auto-merge fallback.
  assert.match(
    stripped,
    /mergeOutcome = evidence\.merge \|\| \(evidence\.auto_merge && evidence\.auto_merge\.fallback_merge\)/,
    'the merge outcome must be derived from both modes evidence',
  );
  assert.match(
    stripped,
    /mergeArmAnnotation\(mergeOutcome\)/,
    'the annotation text must come from mergeArmAnnotation',
  );
  assert.match(
    stripped,
    /nativeAutoMergeAnnotation\(evidence\.auto_merge\)/,
    'the native-refusal annotation must be wired from the auto-merge evidence (ticket 0bae72e6)',
  );
  // Review finding 4: pinning the CALL was too weak — dropping nativeAnnotation
  // from the composed join passed the pin. Pin the composition itself.
  assert.match(
    stripped,
    /const annotation = \[mergeAnnotation, nativeAnnotation\]\.filter\(Boolean\)\.join\('\\n\\n'\)/,
    'the composed annotation must INCLUDE the native-refusal annotation, not merely call it',
  );
  // Review finding 1: the BLOCK is the required-check republish, wired to the
  // one predicate the exit code uses.
  assert.match(
    stripped,
    /nativeRefusalBlocksMerge\(evidence\.auto_merge, mergeOutcome\)/,
    'the required-check failure republish must be wired to the blocking predicate',
  );
  assert.match(
    stripped,
    /failVerdictCheck\(\s*checkId,/,
    'the republish must call failVerdictCheck with the published check-run id',
  );
  assert.match(
    stripped,
    /if \(annotation\) \{\s*\n\s*evidence\.merge_arm_annotation = await annotateCheck\(/,
    'a non-null annotation must be published onto the verdict check run',
  );
  assert.match(
    stripped,
    /jobExitCode\(\{[^}]*merge: evidence\.merge/,
    'the publish-path exit must thread the --merge outcome into jobExitCode',
  );
});

// ---------------------------------------------------------------------------
// The workflow-file merge class (ticket 8eb3b4c7).
//
// Observed live (gate run 44868773028, PR #145, 2026-11-21T05:00:40Z): a PASS on a
// PR whose diff touches .github/workflows/** — the native arm never took (zero
// auto_merge events) and the sha-pinned PUT answered 403 "refusing to allow a GitHub
// App to create or update workflow `.github/workflows/ci.yml` without workflows
// permission", which THREW (exit 2) and left a green gate check next to a failed
// run nobody could tell apart from a real failure. These pin the fix: an arm-only
// OPTIONAL merge token for exactly that class, a classified + annotated degradation,
// and exit codes that keep every other shape exactly as it was.
// FAIL-FIRST: reverting mergeTokenPlan/classifyMergeFailure/mergeArmAnnotation and
// the jobExitCode pass-side block fails every test in this section.
// ---------------------------------------------------------------------------

test('8eb3b4c7 classifyFiles: workflow files are flagged as the merge-token class from policy.merge_token_paths', () => {
  const withPaths = classifyFiles(
    [{ filename: '.github/workflows/ci.yml' }, { filename: 'docs/a.md' }],
    { ...POLICY, merge_token_paths: ['.github/workflows/**'] },
  );
  assert.deepEqual(withPaths.mergeTokenFiles, ['.github/workflows/ci.yml']);
  // An older policy without the key (or any policy change removing it) must not
  // crash or silently classify everything — it is the ordinary class.
  const withoutPaths = classifyFiles([{ filename: '.github/workflows/ci.yml' }], POLICY);
  assert.deepEqual(withoutPaths.mergeTokenFiles, []);
});

test('8eb3b4c7 mergeTokenPlan: an ORDINARY PR keeps the restricted run token for arm and PUT — even when a merge token is configured', () => {
  const result = { evidence: { head_sha: 'a'.repeat(40), merge_token_paths_touched: [] } };
  assert.deepEqual(mergeTokenPlan(result, { hasMergeToken: true }), {
    klass: 'ordinary',
    arm: 'github_token',
    put: 'github_token',
    files: [],
  });
  assert.deepEqual(mergeTokenPlan(result, { hasMergeToken: false }), {
    klass: 'ordinary',
    arm: 'github_token',
    put: 'github_token',
    files: [],
  });
});

test('8eb3b4c7 mergeTokenPlan: a workflow-file PR SKIPS the native arm; the PUT uses the merge token only when the secret is configured', () => {
  const result = { evidence: { head_sha: 'a'.repeat(40), merge_token_paths_touched: ['.github/workflows/ci.yml'] } };
  assert.deepEqual(mergeTokenPlan(result, { hasMergeToken: true }), {
    klass: 'workflow_files',
    arm: 'skip',
    put: 'merge_token',
    files: ['.github/workflows/ci.yml'],
  });
  assert.deepEqual(mergeTokenPlan(result, { hasMergeToken: false }), {
    klass: 'workflow_files',
    arm: 'skip',
    put: 'github_token',
    files: ['.github/workflows/ci.yml'],
  });
});

test('8eb3b4c7 mergeTokenPlan: a result computed before this change (no merge_token_paths_touched) is the ordinary class — never a crash', () => {
  assert.equal(mergeTokenPlan({ evidence: { head_sha: 'a'.repeat(40) } }, { hasMergeToken: true }).klass, 'ordinary');
  assert.equal(mergeTokenPlan(null, {}).klass, 'ordinary');
});

test('8eb3b4c7 classifyMergeFailure: REPLAY of the verbatim observed 403 (gate run 44868773028 / PR #145) classifies; every other shape does not', () => {
  const observed =
    'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission';
  assert.equal(
    classifyMergeFailure(403, observed, { workflowFiles: ['.github/workflows/ci.yml'], hasMergeToken: false }),
    'workflow_files_no_merge_token',
  );
  assert.equal(
    classifyMergeFailure(403, observed, { workflowFiles: ['.github/workflows/ci.yml'], hasMergeToken: true }),
    'workflow_files_merge_token_refused',
  );
  // The PAT-shaped refusal ("without `workflow` scope") classifies too.
  assert.equal(
    classifyMergeFailure(403, 'refusing to allow a Personal Access Token to create or update workflow `x.yml` without `workflow` scope', {
      workflowFiles: ['.github/workflows/x.yml'],
      hasMergeToken: true,
    }),
    'workflow_files_merge_token_refused',
  );
  // NOT this class: no workflow files, another status, or an unrelated 403.
  assert.equal(classifyMergeFailure(403, observed, { workflowFiles: [], hasMergeToken: false }), null);
  assert.equal(classifyMergeFailure(409, observed, { workflowFiles: ['.github/workflows/ci.yml'], hasMergeToken: false }), null);
  assert.equal(
    classifyMergeFailure(403, 'Resource not accessible by integration', {
      workflowFiles: ['.github/workflows/ci.yml'],
      hasMergeToken: false,
    }),
    null,
  );
});

test('8eb3b4c7 mergeArmAnnotation: machine-greppable markers, and ONLY the merge-arm states annotate', () => {
  assert.equal(mergeArmAnnotation(null), null);
  assert.equal(mergeArmAnnotation({ merged: true, classification: null }), null);
  assert.equal(mergeArmAnnotation({ merged: false, reason: 'gate_blocked' }), null);
  assert.equal(mergeArmAnnotation({ merged: false, skipped: 'legacy_pr' }), null);
  assert.equal(
    mergeArmAnnotation({ merged: false, status: 409, message: 'head moved', merge_token_used: false }),
    null,
    'an ordinary-class merged:false keeps the pre-8eb3b4c7 quiet shape',
  );
  const noToken = mergeArmAnnotation({
    merged: false,
    status: 403,
    classification: 'workflow_files_no_merge_token',
    merge_token_used: false,
  });
  assert.match(noToken, /merge-arm: workflow_files_no_merge_token/);
  assert.match(noToken, /owner merge/i);
  const refused = mergeArmAnnotation({
    merged: false,
    status: 403,
    message: 'without `workflow` scope',
    classification: 'workflow_files_merge_token_refused',
    merge_token_used: true,
  });
  assert.match(refused, /merge-arm: workflow_files_merge_token_refused/);
  assert.match(refused, /workflow` scope/);
  const generic = mergeArmAnnotation({ merged: false, status: 405, message: 'Pull Request is not mergeable', merge_token_used: true });
  assert.match(generic, /merge-arm: workflow_files_merge_failed/);
});

test('8eb3b4c7 jobExitCode: the DOCUMENTED degradation (workflow-file PR, no merge token) exits 0 — verdict delivered, annotated on the check run', () => {
  const checkRunId = { published: true, id: 1 };
  const degraded = {
    merged: false,
    status: 403,
    classification: 'workflow_files_no_merge_token',
    merge_token_used: false,
    workflow_class: true,
  };
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: { enabled: false, skipped_arm: 'workflow_files_class', fallback_merge: degraded },
    }),
    0,
  );
  assert.equal(jobExitCode({ decision: 'pass', checkRunId, merge: degraded }), 0);
});

test('8eb3b4c7 jobExitCode: a CONFIGURED merge token that fails to land the PR stays LOUD (exit 1)', () => {
  const checkRunId = { published: true, id: 1 };
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        enabled: false,
        fallback_merge: { merged: false, status: 403, classification: 'workflow_files_merge_token_refused', merge_token_used: true },
      },
    }),
    1,
  );
  assert.equal(
    jobExitCode({ decision: 'pass', checkRunId, merge: { merged: false, status: 405, message: 'not mergeable', merge_token_used: true } }),
    1,
  );
});

test('8eb3b4c7 jobExitCode: an ordinary PR whose PUT did not merge keeps the pre-fix exit 0', () => {
  const checkRunId = { published: true, id: 1 };
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        enabled: false,
        reason: 'clean status',
        fallback_merge: { merged: false, status: 409, message: 'head moved', merge_token_used: false, classification: null },
      },
    }),
    0,
  );
});

// ---------------------------------------------------------------------------
// The 8eb3b4c7 follow-up pins (MN-1, MN-3/MN-4) — the policy pin and the
// workflow-class non-403 refusal.
// ---------------------------------------------------------------------------

// MN-1 (mutation M6 survivor): nothing pinned policy.json ITSELF — an edit to
// the merge_token_paths globs in the real policy would silently re-scope which
// pull requests the gate treats as the workflow-file class (and which it will
// merge with the arm-only token). This reads the REAL policy file, not a fixture.
test('MN-1 (8eb3b4c7 follow-up): policy.json pins merge_token_paths to exactly the workflow-file class', () => {
  const policy = JSON.parse(readFileSync(new URL('./policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.merge_token_paths, ['.github/workflows/**']);
  // The class must stay inside BOTH the security-sensitive and the never-waivable
  // globs: a merge-token path outside them would demand an escalated merge token
  // for paths the gate reviews LESS.
  assert.ok(
    (policy.security_sensitive_paths || []).includes('.github/workflows/**'),
    'merge_token_paths must remain a subset of security_sensitive_paths',
  );
  assert.ok(
    (policy.never_waivable_paths || []).includes('.github/workflows/**'),
    'merge_token_paths must remain a subset of never_waivable_paths',
  );
});

// MN-3/MN-4 (PROMOTED from follow-ups): a NON-403 refusal (405/409/422 — merge
// conflict, head moved, validation) on the workflow-file class with the run
// token must STILL annotate the published verdict check run. Before this branch
// the check run stayed green and silent while only the job log explained the
// un-merged PR — the indistinguishable shape the ticket exists to remove.
// FAIL-FIRST: removing the `outcome.workflow_class` branch of mergeArmAnnotation
// (and the matching jobExitCode line) fails both tests below.
test('MN-3 (8eb3b4c7 follow-up): a NON-403 refusal on the workflow-file class still annotates; the ordinary class stays quiet', () => {
  for (const [status, message] of [
    [405, 'Pull Request is not mergeable'],
    [409, 'head sha does not match'],
    [422, 'Validation Failed'],
  ]) {
    const text = mergeArmAnnotation({
      merged: false,
      status,
      message,
      classification: null,
      workflow_class: true,
      merge_token_used: false,
    });
    assert.ok(text, `status ${status} must annotate on the workflow-file class`);
    assert.match(text, /merge-arm: workflow_files_merge_refused/);
    assert.match(text, /owner merge/i);
  }
  // The ordinary class keeps the pre-8eb3b4c7 quiet shape (no annotation).
  assert.equal(
    mergeArmAnnotation({ merged: false, status: 409, message: 'head moved', merge_token_used: false, classification: null }),
    null,
  );
  // The 403 classifications still win over the generic branch.
  assert.match(
    mergeArmAnnotation({
      merged: false,
      status: 403,
      classification: 'workflow_files_no_merge_token',
      workflow_class: true,
      merge_token_used: false,
    }),
    /merge-arm: workflow_files_no_merge_token/,
  );
});

test('MN-4 (8eb3b4c7 follow-up): jobExitCode keeps the annotated non-403 workflow-class refusal green (exit 0)', () => {
  const checkRunId = { published: true, id: 1 };
  const refused = {
    merged: false,
    status: 409,
    message: 'head sha does not match',
    classification: null,
    workflow_class: true,
    merge_token_used: false,
  };
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: { enabled: false, skipped_arm: 'workflow_files_class', fallback_merge: refused },
    }),
    0,
  );
  assert.equal(jobExitCode({ decision: 'pass', checkRunId, merge: refused }), 0);
  // An ordinary-class refusal is unchanged: 0 through the default path.
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      merge: { merged: false, status: 409, message: 'head moved', merge_token_used: false, classification: null },
    }),
    0,
  );
});

// ---------------------------------------------------------------------------
// The native/bot auto-merge refusal on the workflow-file class (ticket
// 0bae72e6) — pure-logic pins. The behavioural replay lives in gate-arm.test.mjs;
// these pin the helpers themselves: the single predicate behind the loud exit and
// the annotation marker, the annotation's distinct markers and quiet shape, and
// jobExitCode's pass-side rule. FAIL-FIRST: deleting nativeRefusalUnconfirmed /
// nativeAutoMergeAnnotation and the jobExitCode pass-side block fails every test
// in this section.
// ---------------------------------------------------------------------------

test('0bae72e6 nativeRefusalUnconfirmed: loud exactly for armed-and-not-disarmed and unreadable; quiet for the rest', () => {
  // quiet: nothing refused (no arm object, or the ordinary-class shape)
  assert.equal(nativeRefusalUnconfirmed(null), false);
  assert.equal(nativeRefusalUnconfirmed({ enabled: true }), false);
  assert.equal(nativeRefusalUnconfirmed({ native_auto_merge: 'skipped' }), false);
  // quiet: refused and confirmed NOT armed
  assert.equal(nativeRefusalUnconfirmed({ native_auto_merge: 'refused', was_armed: false }), false);
  // quiet: armed AND successfully disarmed
  assert.equal(
    nativeRefusalUnconfirmed({
      native_auto_merge: 'refused',
      was_armed: true,
      disarm: { disarmed: true, failed: false, enabled: false },
    }),
    false,
  );
  // loud: armed, disarm failed (every failure shape)
  assert.equal(
    nativeRefusalUnconfirmed({ native_auto_merge: 'refused', was_armed: true, disarm: { disarmed: false, failed: true } }),
    true,
  );
  assert.equal(
    nativeRefusalUnconfirmed({ native_auto_merge: 'refused', was_armed: true, disarm: { enabled: true, disarmed: false } }),
    true,
  );
  assert.equal(nativeRefusalUnconfirmed({ native_auto_merge: 'refused', was_armed: true, disarm: null }), true);
  // loud: unreadable (null) or missing (undefined) live state — never assume no arm
  assert.equal(nativeRefusalUnconfirmed({ native_auto_merge: 'refused', was_armed: null, disarm: { failed: true } }), true);
  assert.equal(nativeRefusalUnconfirmed({ native_auto_merge: 'refused' }), true);
});

test('0bae72e6 nativeAutoMergeAnnotation: distinct markers, and ONLY the refusal states annotate', () => {
  // quiet shapes annotate nothing
  assert.equal(nativeAutoMergeAnnotation(null), null);
  assert.equal(nativeAutoMergeAnnotation({ enabled: true }), null);
  assert.equal(nativeAutoMergeAnnotation({ native_auto_merge: 'refused', was_armed: false }), null);
  // a disarmed standing arm: the HANDLED marker
  const disabled = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: true,
    disarm: { disarmed: true, failed: false, enabled: false },
    plan: { klass: 'workflow_files' },
  });
  assert.match(disabled, /merge-arm: workflow_files_native_auto_merge_disabled/);
  assert.doesNotMatch(disabled, /refusal_failed/);
  assert.match(disabled, /disabled it/i);
  assert.match(disabled, /no post-merge verification/i);
  // a surviving arm: the LOUD marker and BLOCKING prose (review finding 1: the
  // required attestation check is republished as a failure — a red exit alone
  // cannot stop an armed auto-merge, the `evaluate` job check is not required)
  const failed = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: true,
    disarm: { disarmed: false, failed: true, reason: 'disarm call failed (network)' },
    plan: { klass: 'workflow_files' },
  });
  assert.match(failed, /merge-arm: workflow_files_native_auto_merge_refusal_failed/);
  assert.match(failed, /This merge is BLOCKED/);
  assert.match(failed, /REQUIRED attestation check as a failure/);
  assert.match(failed, /disarm call failed/);
  assert.doesNotMatch(failed, /red on purpose/);
  // an unreadable state: the same loud marker, never assuming no arm
  const unreadable = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: null,
    disarm: { failed: true, reason: 'auto-merge state unreadable: bad credentials' },
    plan: { klass: 'workflow_files' },
  });
  assert.match(unreadable, /merge-arm: workflow_files_native_auto_merge_refusal_failed/);
  assert.match(unreadable, /could not be read/i);
  assert.match(unreadable, /This merge is BLOCKED/);
  // review finding 5: on a MERGED pull request the same marker carries
  // audit-trail prose only — never a blocking or red-run claim (jobExitCode
  // answers 0 there)
  const mergedFailed = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: true,
    disarm: { failed: true, reason: 'disarm call failed (network)' },
    fallback_merge: { merged: true, merge_sha: 'd'.repeat(40) },
    plan: { klass: 'workflow_files' },
  });
  assert.match(mergedFailed, /merge-arm: workflow_files_native_auto_merge_refusal_failed/);
  assert.match(mergedFailed, /cannot auto-merge/);
  assert.match(mergedFailed, /audit trail/);
  assert.doesNotMatch(mergedFailed, /BLOCKED/);
  assert.doesNotMatch(mergedFailed, /red on purpose/);
});

test('d25b3e87 nativeAutoMergeAnnotation: the ordinary class carries its OWN class-prefixed markers and prose', () => {
  // The refusal shape enableAutoMerge returns for the ordinary class since
  // d25b3e87 carries plan.klass 'ordinary' (a shape with no plan reads as
  // ordinary too — the pre-d25b3e87 shapes carried no plan at all).
  const disabled = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: true,
    disarm: { disarmed: true, failed: false, enabled: false },
    plan: { klass: 'ordinary' },
  });
  assert.match(disabled, /merge-arm: ordinary_native_auto_merge_disabled/);
  assert.doesNotMatch(disabled, /workflow_files/);
  assert.match(disabled, /ordinary PR/);
  assert.match(disabled, /ticket d25b3e87/);
  assert.match(disabled, /no post-merge verification/i);
  assert.doesNotMatch(disabled, /refusal_failed/);
  const failed = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: null,
    disarm: { failed: true, reason: 'auto-merge state unreadable: bad credentials' },
  });
  assert.match(failed, /merge-arm: ordinary_native_auto_merge_refusal_failed/);
  assert.match(failed, /ordinary PR/);
  assert.match(failed, /This merge is BLOCKED/);
  assert.match(failed, /could not be read/i);
  const mergedQuiet = nativeAutoMergeAnnotation({
    native_auto_merge: 'refused',
    was_armed: false,
    plan: { klass: 'ordinary' },
  });
  assert.equal(mergedQuiet, null, 'a quiet was_armed:false annotates nothing on the ordinary class too');
});

test('0bae72e6 review finding 1: nativeRefusalBlocksMerge — the ONE predicate behind the exit code and the required-check republish', () => {
  // quiet: nothing refused / the ordinary-class shape / confirmed not armed /
  // armed but successfully disarmed
  assert.equal(nativeRefusalBlocksMerge(null, null), false);
  assert.equal(nativeRefusalBlocksMerge({ enabled: true }, null), false);
  assert.equal(nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: false }, { merged: false }), false);
  assert.equal(
    nativeRefusalBlocksMerge(
      { native_auto_merge: 'refused', was_armed: true, disarm: { disarmed: true, failed: false, enabled: false } },
      { merged: false },
    ),
    false,
  );
  // blocking: unconfirmed AND the PUT did not merge — via the merge argument OR
  // the autoMerge evidence's own fallback_merge
  assert.equal(nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: true, disarm: { failed: true } }, { merged: false }), true);
  assert.equal(
    nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: true, disarm: { failed: true }, fallback_merge: { merged: false } }, null),
    true,
  );
  assert.equal(nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: null }, { merged: false }), true);
  // quiet: unconfirmed BUT the PUT merged — a merged PR cannot auto-merge
  assert.equal(
    nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: true, disarm: { failed: true }, fallback_merge: { merged: true } }, null),
    false,
  );
  assert.equal(nativeRefusalBlocksMerge({ native_auto_merge: 'refused', was_armed: null }, { merged: true }), false);
});

test('0bae72e6 jobExitCode: a workflow-class PASS stays GREEN only when the native refusal is confirmed or the PUT merged', () => {
  const checkRunId = { published: true, id: 1 };
  // quiet: not armed at all, PUT not merged (the documented no-token degradation)
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        native_auto_merge: 'refused',
        was_armed: false,
        fallback_merge: { merged: false, classification: 'workflow_files_no_merge_token' },
      },
    }),
    0,
  );
  // quiet: armed and disarmed, PUT not merged
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        native_auto_merge: 'refused',
        was_armed: true,
        disarm: { disarmed: true, failed: false, enabled: false },
        fallback_merge: { merged: false },
      },
    }),
    0,
  );
  // loud: armed, disarm failed, PUT did not merge — the unverified bot-merge danger
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        native_auto_merge: 'refused',
        was_armed: true,
        disarm: { failed: true, enabled: true },
        fallback_merge: { merged: false, classification: 'workflow_files_no_merge_token' },
      },
    }),
    1,
  );
  // loud: state unreadable, PUT did not merge
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: { native_auto_merge: 'refused', was_armed: null, fallback_merge: { merged: false } },
    }),
    1,
  );
  // quiet: the disarm failed BUT the gate's PUT already landed the PR — a merged
  // PR cannot auto-merge
  assert.equal(
    jobExitCode({
      decision: 'pass',
      checkRunId,
      autoMerge: {
        native_auto_merge: 'refused',
        was_armed: true,
        disarm: { failed: true },
        fallback_merge: { merged: true, merge_sha: 'a'.repeat(40) },
      },
    }),
    0,
  );
  // the ordinary class is untouched: an armed ordinary arm on a PASS stays exit 0
  assert.equal(jobExitCode({ decision: 'pass', checkRunId, autoMerge: { enabled: true } }), 0);
});
