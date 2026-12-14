// FAIL-CLOSED guard for the security-sensitive class (2026-11-24, todo 4ccb3354 —
// Fleet disposition on the PR #154 landing).
//
// THE HOLE THIS PINS: PR #154 — a workflow-file + gate-policy diff carrying a
// fully valid self-posted attestation and green CI — was auto-merged by this
// gate on the run token alone, because the soft-launch flag
// (approval.required_for_security_sensitive=false) skipped §5b ENTIRELY: no
// digby-maintainer-approver App check existed anywhere on the head (11/11 check
// runs github-actions-authored) and MAINTAINER_MERGE_TOKEN was unset. The flag
// is policy DATA in this repository, so "flag off" can never be what keeps the
// sensitive class safe — a future PR could hold it off, or flip it back off
// after the owner turns it on, and self-serve its approval away. The guard is
// CODE (gate.mjs §5b): a security-sensitive PR reaches PASS only with a REAL
// approval prerequisite — a verified identity-bound App approval, or the
// owner-minted MAINTAINER_MERGE_TOKEN.
//
// FAIL-FIRST: reverting the approval_prerequisites_unconfigured guard in
// gate.mjs evaluate() (or the hasMergeToken wiring in gate-run.mjs
// buildVerdict, pinned in gate-run.test.mjs) makes every `block` case below
// read `pass` instead — the gate goes back to letting a security-sensitive PR
// merge itself with no approval channel configured at all.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

import { digestOf, evaluate, filesDigest } from './gate.mjs';
import { signCore } from '../../scripts/maintainer/attest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));
// The enforcement flip (2026-12-08) makes a SIGNED attestation required, so
// the "fully valid self-posted attestation" fixture models the enforcement-on
// world: each run mints a throwaway Ed25519 keypair (hermetic) pinned in the
// fixture policies, exactly as gate-signature.test.mjs models it. The live
// policy pins the real prod-attest-1 key; these fixtures pin their own
// throwaway key — the PR #154 shape this file pins is unchanged: everything
// textual about the attestation is still valid, it is still self-posted, and
// it STILL cannot approve a sensitive PR without the identity-bound channel.
const TEST_SIGNING = generateKeyPairSync('ed25519');
const TEST_SIGNING_PEM = TEST_SIGNING.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_ATTESTATION = {
  ...POLICY.attestation,
  verification_keys: [{
    key_id: 'test-attest-fail-closed',
    alg: 'ed25519',
    public_key: TEST_SIGNING.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }],
};
// Live policy.json now ships with required_for_security_sensitive: true;
// SOFT_LAUNCH_POLICY explicitly exercises the code guard if a future PR flips
// the flag back to false.
const STRICT_POLICY = {
  ...POLICY,
  approval: { ...POLICY.approval, required_for_security_sensitive: true },
  attestation: TEST_ATTESTATION,
};
const SOFT_LAUNCH_POLICY = {
  ...POLICY,
  approval: { ...POLICY.approval, required_for_security_sensitive: false },
  attestation: TEST_ATTESTATION,
};

const HEAD = '9'.repeat(40);
const MAIN_HEAD = '8'.repeat(40);

// Security-sensitive by the REAL policy — and exactly the PR #154 shape: a
// workflow file, the gate's own policy, and the gate's own code. A PR that
// edits the guard itself is in this class and cannot bypass it.
const SENSITIVE_FILES = [
  { filename: '.github/workflows/ci.yml', status: 'modified', sha: '1'.repeat(40) },
  { filename: '.github/maintainer/policy.json', status: 'modified', sha: '2'.repeat(40) },
  { filename: '.github/maintainer/gate.mjs', status: 'modified', sha: '3'.repeat(40) },
];
// Plainly non-sensitive by the same vocabulary (the retained fail-open class).
const ORDINARY_FILES = [{ filename: 'backend/src/thing.ts', status: 'modified', sha: '4'.repeat(40) }];

function greenChecks(extra = []) {
  const now = new Date().toISOString();
  const base = POLICY.required_checks.map((name, i) => ({
    id: 3000 + i,
    name,
    head_sha: HEAD,
    status: 'completed',
    conclusion: 'success',
    started_at: now,
    completed_at: now,
  }));
  return [...base, ...extra];
}

function pr() {
  return {
    number: 400,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'maintainer/gate-fail-closed-2026-11-24' },
    base: { sha: MAIN_HEAD, ref: 'main' },
    changed_files: SENSITIVE_FILES.length,
  };
}

// A FULLY VALID self-posted attestation — the exact PR #154 evidence shape:
// the one authorised maintainer identity, a distinct reviewer model, every
// sensitive path reviewed, a fail-first test recorded. Before the guard this
// was ALL the approval the class needed to auto-merge on the run token.
function attestationComment({ securityPaths = SENSITIVE_FILES.map((f) => f.filename) } = {}) {
  const payload = {
    schema_version: 1,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    pr: 400,
    verdict: 'pass',
    generated_at: new Date().toISOString(),
    author: { identity: 'author:outside-agent', model: 'gemini-4-neon' },
    reviewer: { identity: 'reviewer:deepseek-flash-adversarial', model: 'deepseek-flash', role: 'independent-reviewer' },
    checks_reviewed: POLICY.required_checks,
    findings: [],
    tests: { fail_first: true, command: 'node --test .github/maintainer/' },
    security_reviewed: true,
    security_paths_reviewed: securityPaths,
  };
  // Sign while `payload` is the pure core (before the digest lands on it).
  payload.signature = signCore(payload, TEST_SIGNING_PEM, 'test-attest-fail-closed');
  payload.digest = digestOf(payload);
  return {
    id: 88,
    user: { login: 'pasta-paul' },
    created_at: new Date().toISOString(),
    body: ['<!-- digby-maintainer-attestation:begin -->', '```json', JSON.stringify(payload, null, 2), '```', '<!-- digby-maintainer-attestation:end -->'].join('\n'),
  };
}

function approvalCheck() {
  const run = {
    id: 6000,
    name: POLICY.approval.check_name,
    head_sha: HEAD,
    status: 'completed',
    conclusion: 'success',
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    app: { id: 999998, slug: POLICY.approval.app_slug },
  };
  const payload = {
    schema_version: POLICY.approval.schema_version,
    pr: 400,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    files_digest: filesDigest(SENSITIVE_FILES).digest,
    verdict: 'pass',
    generated_at: new Date().toISOString(),
  };
  run.output = { title: 'APPROVED', summary: ['```json', JSON.stringify(payload, null, 2), '```'].join('\n') };
  return run;
}

function run(overrides = {}) {
  return evaluate({
    pr: pr(),
    checks: greenChecks(),
    comments: [attestationComment()],
    files: SENSITIVE_FILES,
    policy: SOFT_LAUNCH_POLICY,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
    behindBy: 0,
    ...overrides,
  });
}

test('THE PR #154 SHAPE (negative probe): sensitive diff + fully valid self-posted attestation + green CI + NO approval channel => REFUSED, and the guard is the ONLY reason', () => {
  const r = run();
  assert.equal(r.decision, 'block');
  assert.deepEqual(r.reasons, ['approval_prerequisites_unconfigured'], JSON.stringify(r.reasons));
  assert.equal(r.eligible_for_auto_merge, false);
  assert.equal(r.evidence.identity_bound_approval.verified, false);
  assert.equal(r.evidence.identity_bound_approval.merge_token_configured, false);
});

test('FAIL-CLOSED default: evaluate() given no hasMergeToken input treats unknown as unconfigured (refuses)', () => {
  const r = evaluate({
    pr: pr(),
    checks: greenChecks(),
    comments: [attestationComment()],
    files: SENSITIVE_FILES,
    policy: SOFT_LAUNCH_POLICY,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
    behindBy: 0,
    hasMergeToken: undefined,
  });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('approval_prerequisites_unconfigured'));
});

test('the strict flag stays STRICT (guard does not weaken it): flag on + no App check => identity_bound_approval_missing, not the guard', () => {
  const r = run({ policy: STRICT_POLICY });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('identity_bound_approval_missing'), JSON.stringify(r.reasons));
  assert.ok(!r.reasons.includes('approval_prerequisites_unconfigured'));
});

test('the owner-minted MAINTAINER_MERGE_TOKEN configured => the soft-launch class may pass, with the channel recorded', () => {
  const r = run({ hasMergeToken: true });
  assert.equal(r.decision, 'pass', JSON.stringify(r.reasons));
  assert.ok(r.notes.includes('approval_prerequisites:merge_token_configured'));
  assert.equal(r.evidence.identity_bound_approval.merge_token_configured, true);
  assert.equal(r.eligible_for_auto_merge, true);
});

test('the token does NOT satisfy the strict requirement (flag on still needs the App check)', () => {
  const r = run({ policy: STRICT_POLICY, hasMergeToken: true });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('identity_bound_approval_missing'), JSON.stringify(r.reasons));
});

test('a VERIFIED digby-maintainer-approver App approval present under the soft-launch flag => pass, independence app-check', () => {
  const r = run({ checks: greenChecks([approvalCheck()]) });
  assert.equal(r.decision, 'pass', JSON.stringify(r.reasons));
  assert.ok(r.notes.includes('identity_bound_approval_verified'));
  assert.equal(r.evidence.independence, 'app-check');
  assert.equal(r.evidence.identity_bound_approval.verified, true);
});

test('HAPPY PATH (fail-open retained ONLY for the plainly non-sensitive class): an ordinary diff needs no approval channel at all', () => {
  const r = run({
    files: ORDINARY_FILES,
    comments: [attestationComment({ securityPaths: [] })],
    pr: { ...pr(), changed_files: ORDINARY_FILES.length },
  });
  assert.equal(r.decision, 'pass', JSON.stringify(r.reasons));
  assert.equal(r.evidence.identity_bound_approval, undefined);
  assert.equal(r.eligible_for_auto_merge, true);
});

test('an INVALID App approval does not count as a configured prerequisite (wrong app => guard still refuses under soft-launch)', () => {
  const wrongApp = approvalCheck();
  wrongApp.app = { id: 15368, slug: 'github-actions' };
  const r = run({ checks: greenChecks([wrongApp]) });
  assert.equal(r.decision, 'block');
  assert.deepEqual(r.reasons, ['approval_prerequisites_unconfigured'], JSON.stringify(r.reasons));
});
