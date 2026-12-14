// REGRESSION: the reviewer-path bypass (2026-11-20 governance audit, corrected
// scope per the audit lane's revision).
//
// WHY THIS FILE EXISTS. Between 2026-11-19T07:45Z (#78) and 2026-11-20T18:34Z
// (#144), 71 of the 72 merged pull requests in the audit's 79-PR set (every
// Claude-authored or claude/*-branch PR, found by a comment-signature sweep
// over the whole PR list) merged with exact-head CI green but NO independent
// non-author distinct-model attestation — while the gate's own
// `maintainer · exact-head attestation` check run reported BLOCK
// (`attestation_missing_for_head`) and labelled them `maintainer:blocked` on
// every one. That was possible because the check was ADVISORY: branch
// protection on `main` required only the four ci.yml contexts, so the merge
// API accepted a merge with the gate red. The merging sessions said so openly
// in PR comments ("It isn't a required check. I'll merge only once the four
// required checks pass on this exact head..."). One merged PR (#140) went
// through the full verified path; #141 (open) carries a valid attestation.
//
// WHAT THIS PINS — the FULL class, not a branch-name sample. The gate's
// verdict must not depend on the head branch's name or the writer, so the
// replay runs over claude/* AND non-claude head shapes in both directions:
//   1. The replay: all four CI checks green on the exact head + no
//      attestation => BLOCK, for every head shape (the state all 71 bypass
//      merges were in). The gate's verdict was always correct — only its
//      enforcement was missing.
//   2. The reachable success path: the same heads + a valid distinct-model
//      attestation => PASS, for every head shape (the #140/#141 shape:
//      implementer `glm-5.3`, independent reviewer `glm-5.3-flash`). A
//      required check must be able to succeed; this is what makes requiring
//      it enforcement instead of a deadlock.
//   3. The class is WRITER-agnostic, not actor-shaped: all 72 merges share ONE
//      actor login (`pasta-paul`, a shared credential — actor attribution is
//      NOT individual proof), and that same login is the one allowed to POST
//      attestations (policy.attestation.allowed_attestation_authors). So the
//      verdict must not vary with the PR author either: no trusted-author
//      shortcut may ever substitute for the attestation, and no writer is
//      exempt from producing one.
//   4. Independence stays real: a same-model reviewer does not pass.
//   5. The configuration: `policy.json -> required_contexts` (the in-tree
//      mirror of branch protection on `main`) must include `self_check_name`,
//      must keep every one of the four `required_checks` CI contexts
//      required, and must add exactly one context beyond them — the gate's
//      own. `required_checks` itself must NOT contain the self-check: the
//      gate evaluates-then-publishes, so demanding its own verdict check
//      green inside the evaluation would deadlock the very run that turns it
//      green.
//   6. The legacy carve-out is untouched by the enforcement: legacy PRs
//      (policy.attestation.legacy_prs) still evaluate exempt and are still
//      never mutated by the pipeline.
//
// FAIL-FIRST (verified by mutation while writing this test): reverting
// `policy.json` to its pre-2026-11-20 shape (no `required_contexts` key)
// makes the configuration tests below fail — exactly the configuration gap
// the audit found. The behavioural replay tests pass on the old policy too,
// deliberately: the gate's verdict was never wrong, only its enforcement.
//
// The LIVE branch-protection state is not testable from the tree; it is
// recorded in docs/AUTONOMOUS_MAINTAINER.md §6/§14 and re-verified with:
//   gh api repos/OWNER/REPO/branches/main/protection \
//     --jq '.required_status_checks.contexts'

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

import { digestOf, evaluate, filesDigest, mayMutate } from './gate.mjs';
import { signCore } from '../../scripts/maintainer/attest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(join(HERE, 'policy.json'), 'utf8'));
// The enforcement flip (2026-12-08) makes a SIGNED attestation required, so
// the "valid distinct-model attestation" fixture models the enforcement-on
// world: each run mints a throwaway Ed25519 keypair (hermetic) pinned in the
// fixture policy, exactly as gate-signature.test.mjs models it. The live
// policy pins the real prod-attest-1 key; this fixture pins its own throwaway key.
const TEST_SIGNING = generateKeyPairSync('ed25519');
const TEST_SIGNING_PEM = TEST_SIGNING.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_POLICY = {
  ...POLICY,
  attestation: {
    ...POLICY.attestation,
    verification_keys: [{
      key_id: 'test-attest-required',
      alg: 'ed25519',
      public_key: TEST_SIGNING.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    }],
  },
};

const HEAD = 'd'.repeat(40);
const NOW = '2026-11-20T18:00:00Z';

// The head shapes of the audited set: the claude/* wave, and the non-claude
// branches the comment-signature sweep pulled into scope. The verdict must be
// identical for all of them — the branch name is not an input to trust.
const HEAD_REFS = [
  'claude/epic-ramanujan-w08cev',      // the wave shape (most of the 71)
  'feat/worker-worktree-isolation',    // non-claude feature branch (open #133)
  'fix/api-no-store',                  // non-claude fix branch (merged #64)
  'test/owner-turn-context-ordering',  // the #141 branch shape, unattested twin
];

// --- fixtures model the exact head state the audit found on the 71 PRs ------

function pr(overrides = {}) {
  return {
    number: 150,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    base: { ref: 'main', sha: 'e'.repeat(40) },
    head: { sha: HEAD, ref: 'claude/epic-ramanujan-w08cev' },
    ...overrides,
  };
}

function run_(name, conclusion, startedAt = '2026-11-20T17:00:00Z') {
  return {
    id: Math.floor(Math.random() * 1e6),
    name,
    head_sha: HEAD,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion: conclusion || null,
    started_at: startedAt,
    completed_at: conclusion ? startedAt : null,
  };
}

// All four required CI checks, green, ON THE EXACT HEAD — the state every
// bypass merge had.
function greenCi() {
  // 2026-11-22: this remediation's FILES are security-sensitive (workflows,
  // maintainer code, policy), so policy.approval now ALSO demands an
  // identity-bound App approval on the head. The reachable success path for
  // this file's fixtures models one, exactly as the gate runner sees after the
  // owner runs approve.mjs / the maintainer-approve workflow.
  return [...POLICY.required_checks.map((name) => run_(name, 'success')), approvalCheck()];
}

function attestationPayload(overrides = {}) {
  const base = {
    schema_version: POLICY.attestation.schema_version,
    head_sha: HEAD,
    pr: 150,
    verdict: 'pass',
    generated_at: '2026-11-20T17:30:00Z',
    author: { identity: 'lane:implementer', model: 'glm-5.3' },
    reviewer: { identity: 'reviewer:independent-seat', model: 'glm-5.3-flash', role: 'independent-reviewer' },
    checks_reviewed: [...POLICY.required_checks],
    findings: [],
    tests: { fail_first: true, command: 'node --test .github/maintainer/' },
    security_reviewed: true,
    security_paths_reviewed: [
      '.github/workflows/maintainer-gate.yml',
      '.github/workflows/ci.yml',
      '.github/maintainer/policy.json',
      '.github/maintainer/gate.mjs',
      '.github/maintainer/gate-required-attestation.test.mjs',
      'scripts/maintainer/gate-run.mjs',
    ],
    ...overrides,
  };
  // digest AND signature over one canonical core — the buildPayload order.
  return { ...base, digest: digestOf(base), signature: signCore(base, TEST_SIGNING_PEM, 'test-attest-required') };
}

function attestationComment(p) {
  return {
    id: 4242,
    user: { login: POLICY.attestation.allowed_attestation_authors[0] },
    created_at: '2026-11-20T17:31:00Z',
    body:
      '<!-- digby-maintainer-attestation:begin -->\n```json\n' +
      JSON.stringify(p, null, 2) +
      '\n```\n<!-- digby-maintainer-attestation:end -->\n',
  };
}

// The changed files of the remediation itself: security-sensitive and
// never-waivable, so the payload must carry the security review and the
// fail-first test.
const FILES = [
  { filename: '.github/workflows/maintainer-gate.yml', status: 'modified', sha: '10'.repeat(20) },
  { filename: '.github/workflows/ci.yml', status: 'modified', sha: '11'.repeat(20) },
  { filename: '.github/maintainer/policy.json', status: 'modified', sha: '12'.repeat(20) },
  { filename: '.github/maintainer/gate.mjs', status: 'modified', sha: '13'.repeat(20) },
  { filename: '.github/maintainer/gate-required-attestation.test.mjs', status: 'modified', sha: '14'.repeat(20) },
  { filename: 'scripts/maintainer/gate-run.mjs', status: 'modified', sha: '15'.repeat(20) },
  { filename: 'docs/AUTONOMOUS_MAINTAINER.md', status: 'modified', sha: '16'.repeat(20) },
];

/** A valid identity-bound approval check run for THIS fixture's head/base/diff. */
function approvalCheck() {
  const payload = {
    schema_version: POLICY.approval.schema_version,
    pr: 150,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    files_digest: filesDigest(FILES).digest,
    verdict: 'pass',
    generated_at: NOW,
  };
  return {
    ...run_(POLICY.approval.check_name, 'success'),
    app: { id: 999999, slug: POLICY.approval.app_slug },
    output: { title: 'APPROVED', summary: ['```json', JSON.stringify(payload, null, 2), '```'].join('\n') },
  };
}

// 2026-11-22: policy.json now sets require_current_base:true, and gate-run
// always supplies the live main head. This file's scope is the ATTESTATION
// dimension, so the helper models a CURRENT base (merge-base === main head)
// exactly as the runner does; the base-currency dimension is owned by
// gate-base-currency.test.mjs.
const MAIN_HEAD = 'f'.repeat(40);

function evaluateWith(comments, overrides = {}) {
  return evaluate({
    pr: pr(overrides),
    checks: greenCi(),
    comments,
    files: FILES,
    policy: TEST_POLICY,
    now: NOW,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
    behindBy: 0,
  });
}

// ------------------------------------------------------------------ replay

test('REGRESSION (2026-11-20 bypass): CI green on the exact head with NO attestation is BLOCK, for every head shape', () => {
  for (const ref of HEAD_REFS) {
    const r = evaluateWith([], { head: { sha: HEAD, ref } });
    assert.equal(r.decision, 'block', `${ref}: expected block`);
    assert.ok(r.reasons.includes('attestation_missing_for_head'), `${ref}: ${r.reasons.join(',')}`);
  }
  // 71 merges landed in exactly this state across these head shapes: the gate
  // said BLOCK and branch protection did not require the gate. The verdict
  // half is pinned here; the branch-protection half is pinned by the
  // configuration tests below.
});

test('REGRESSION: the same heads with a valid distinct-model attestation PASS (reachable success path, #140/#141 shape)', () => {
  for (const ref of HEAD_REFS) {
    const r = evaluateWith([attestationComment(attestationPayload())], { head: { sha: HEAD, ref } });
    assert.equal(r.decision, 'pass', `${ref}: ${r.reasons.join(',')}`);
    assert.equal(r.eligible_for_auto_merge, true, `${ref}: expected auto-merge eligibility`);
  }
});

test('a same-model reviewer does not satisfy independence on this head', () => {
  const r = evaluateWith([
    attestationComment(attestationPayload({ reviewer: { identity: 'reviewer:same-model', model: 'glm-5.3', role: 'independent-reviewer' } })),
  ]);
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('reviewer_model_equals_author_model'), r.reasons.join(','));
});

// The corrected audit scope, writer dimension: the bypass class is defined by
// the MISSING ATTESTATION, never by who wrote the PR. All 72 merges share the
// actor login `pasta-paul` — which is also the login allowed to POST
// attestations (policy.attestation.allowed_attestation_authors) — so if the
// gate ever grew a trusted-author shortcut, that is exactly the login it would
// trust. These legs pin that it cannot: every writer needs the attestation,
// and every writer can pass with one.
const WRITER_LOGINS = [
  'pasta-paul',                                     // the shared credential behind all 72 merges
  'some-individual-contributor',                    // any other human writer
  'digby-maintainer[bot]',                          // a bot writer
  'some-org-ci',                                    // a machine writer
  ...POLICY.attestation.allowed_attestation_authors, // the attestation-AUTHORING logins, as PR writers: not exempt
];

test('REGRESSION (corrected audit scope): the verdict is WRITER-agnostic — no attestation blocks every writer; a valid attestation passes for every writer', () => {
  for (const login of WRITER_LOGINS) {
    const blocked = evaluateWith([], { user: { login } });
    assert.equal(blocked.decision, 'block', `${login}: expected block with no attestation`);
    assert.ok(blocked.reasons.includes('attestation_missing_for_head'), `${login}: ${blocked.reasons.join(',')}`);

    const passed = evaluateWith([attestationComment(attestationPayload())], { user: { login } });
    assert.equal(passed.decision, 'pass', `${login}: ${passed.reasons.join(',')}`);
    assert.equal(passed.eligible_for_auto_merge, true, `${login}: expected auto-merge eligibility with a valid attestation`);
  }
});

// ---------------------------------------------------------- configuration

test('REGRESSION (2026-11-20 bypass): policy.json declares the branch-protection required contexts including the gate', () => {
  assert.ok(
    Array.isArray(POLICY.required_contexts),
    'required_contexts is missing — branch protection on main is not mirrored in the tree (the 2026-11-20 audit found the attestation check was not required; this key is the in-tree mirror of the fix)',
  );
  for (const name of POLICY.required_checks) {
    assert.ok(POLICY.required_contexts.includes(name), `required_contexts must keep the CI check "${name}" required`);
  }
  assert.equal(
    POLICY.required_checks.length,
    4,
    'the four existing ci.yml checks must all stay required — enforcement adds the gate, it never replaces CI',
  );
  assert.ok(
    POLICY.required_contexts.includes(POLICY.self_check_name),
    `required_contexts must include the gate's own check "${POLICY.self_check_name}" — without it a red gate does not block merges (the 71-merge bypass)`,
  );
  const extra = POLICY.required_contexts.filter((c) => !POLICY.required_checks.includes(c));
  assert.deepEqual(
    extra,
    [POLICY.self_check_name],
    'required_contexts adds exactly one context beyond required_checks: the gate itself',
  );
});

test('policy.json never demands its own verdict check in required_checks (evaluate-then-publish deadlock guard)', () => {
  assert.ok(
    !POLICY.required_checks.includes(POLICY.self_check_name),
    'required_checks must NOT include self_check_name: the gate evaluates the head and THEN publishes its verdict check; demanding that check green inside the evaluation would block the very run that turns it green (permanent BLOCK on every PR)',
  );
});

// ------------------------------------------------------ legacy carve-out

test('the legacy carve-out is untouched by the enforcement: legacy PRs stay exempt and unmutated', () => {
  const legacyNumber = POLICY.attestation.legacy_prs[0];
  const r = evaluateWith([], { number: legacyNumber });
  assert.equal(r.decision, 'pass', 'a legacy PR takes the pre-gate path — the gate does not block it');
  assert.ok(r.notes.includes('legacy_pr_exempt'), r.notes.join(','));
  assert.equal(r.eligible_for_auto_merge, false, 'and is never auto-merged');
  assert.equal(mayMutate(r), false, 'and the pipeline never writes to it (check run, labels, auto-merge)');
});
