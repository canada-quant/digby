// IDENTITY-BOUND APPROVAL tests (2026-11-22 hardening).
//
// REGRESSION (maintainer review 2026-11-22): with ONE maintainer account the
// comment attestation cannot be an authenticity boundary — the allowed
// attestation author is structurally the PR author (same account), and
// reviewer/author MODEL strings are caller-supplied free text. Different
// model-name strings do not prove a different reviewer ran. The replacement
// boundary for security-sensitive PRs: a CHECK RUN authored by the dedicated
// `digby-maintainer-approver` GitHub App, bound to the exact head, the exact
// CURRENT main head, and the exact diff digest (blob-sha bound).
//
// FAIL-FIRST: reverting the §5b block in gate.mjs evaluate() (or the
// required_for_security_sensitive policy flag) makes every `block` case below
// pass instead — the gate goes back to accepting same-account free text as the
// boundary for auth/secret/workflow changes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appJwt, buildApprovalPayload, dispatchGate } from '../../scripts/maintainer/approve.mjs';
import { signCore } from '../../scripts/maintainer/attest.mjs';
import { digestOf, evaluate, filesDigest, validateApproval } from './gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));
// The enforcement flip (2026-12-08) makes a SIGNED attestation required, so
// this suite's "valid attestation" fixtures model the enforcement-on world:
// each run mints a throwaway Ed25519 keypair (hermetic — no fixture key
// material on disk, private half never leaves the process) pinned in the
// fixture policies, exactly as gate-signature.test.mjs models it. The live
// policy pins the real prod-attest-1 key; these fixtures pin their own
// throwaway key.
const TEST_SIGNING = generateKeyPairSync('ed25519');
const TEST_SIGNING_PEM = TEST_SIGNING.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_ATTESTATION = {
  ...POLICY.attestation,
  verification_keys: [{
    key_id: 'test-attest-approval',
    alg: 'ed25519',
    public_key: TEST_SIGNING.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  }],
};
// Live policy.json enforces strict approval mode (required_for_security_sensitive: true).
const STRICT_POLICY = { ...POLICY, attestation: TEST_ATTESTATION };
const SOFT_LAUNCH_POLICY = {
  ...POLICY,
  approval: { ...POLICY.approval, required_for_security_sensitive: false },
  attestation: TEST_ATTESTATION,
};

const HEAD = '9'.repeat(40);
const MAIN_HEAD = '8'.repeat(40);
const OTHER = '7'.repeat(40);

// Security-sensitive by the REAL policy: backend/src/**/*auth*.
const FILES = [{ filename: 'backend/src/modules/auth/session.ts', status: 'modified', sha: '1'.repeat(40) }];
const DIGEST = filesDigest(FILES).digest;

function greenChecks(extra = []) {
  const now = new Date().toISOString();
  const base = POLICY.required_checks.map((name, i) => ({
    id: 2000 + i,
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
    number: 300,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'feature/sec' },
    base: { sha: MAIN_HEAD, ref: 'main' },
    changed_files: FILES.length,
  };
}

function attestationComment() {
  const payload = {
    schema_version: 1,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    pr: 300,
    verdict: 'pass',
    generated_at: new Date().toISOString(),
    author: { identity: 'lane:test', model: 'deepseek-flash' },
    reviewer: { identity: 'reviewer:seat', model: 'glm-5.3', role: 'independent-reviewer' },
    checks_reviewed: POLICY.required_checks,
    findings: [],
    tests: { fail_first: true, command: 'node --test .github/maintainer/' },
    security_reviewed: true,
    security_paths_reviewed: [FILES[0].filename],
  };
  // Sign while `payload` is still the pure core (no digest, no signature): the
  // signature covers exactly the bytes the digest covers — the buildPayload order.
  payload.signature = signCore(payload, TEST_SIGNING_PEM, 'test-attest-approval');
  payload.digest = digestOf(payload);
  return {
    id: 77,
    user: { login: 'pasta-paul' },
    created_at: new Date().toISOString(),
    body: ['<!-- digby-maintainer-attestation:begin -->', '```json', JSON.stringify(payload, null, 2), '```', '<!-- digby-maintainer-attestation:end -->'].join('\n'),
  };
}

function approvalCheck(overrides = {}) {
  const run = {
    id: 5000,
    name: POLICY.approval.check_name,
    head_sha: HEAD,
    status: 'completed',
    conclusion: 'success',
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    app: { id: 999999, slug: POLICY.approval.app_slug },
    ...overrides.run,
  };
  const payload = {
    schema_version: 1,
    pr: 300,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    files_digest: DIGEST,
    verdict: 'pass',
    generated_at: new Date().toISOString(),
    ...overrides.payload,
  };
  const summary = ['```json', JSON.stringify(payload, null, 2), '```'].join('\n');
  run.output = { title: 'APPROVED', summary: (overrides.summary !== undefined ? overrides.summary : summary) };
  return run;
}

function evaluateWithApproval(extraChecks, args = {}) {
  return evaluate({
    pr: pr(),
    checks: greenChecks(extraChecks),
    comments: [attestationComment()],
    files: FILES,
    policy: STRICT_POLICY,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
    behindBy: 0,
    ...args,
  });
}

test('LIVE POLICY (2026-11-24): policy.json enables required_for_security_sensitive=true, and even if toggled false the fail-closed guard still refuses an unconfigured sensitive PR', () => {
  assert.equal(POLICY.approval && POLICY.approval.required_for_security_sensitive, true);
  // Live strict policy refuses any security-sensitive PR lacking a verified App check.
  const strictRes = evaluateWithApproval([], { policy: POLICY });
  assert.equal(strictRes.decision, 'block');
  assert.ok(strictRes.reasons.includes('identity_bound_approval_missing'), JSON.stringify(strictRes.reasons));
  assert.equal(strictRes.eligible_for_auto_merge, false);

  // Even if a future PR tries to flip required_for_security_sensitive back to
  // false, gate.mjs §5b still fails closed (PR #154 regression; full matrix in
  // gate-fail-closed.test.mjs).
  const softRes = evaluateWithApproval([], { policy: SOFT_LAUNCH_POLICY });
  assert.equal(softRes.decision, 'block');
  assert.ok(softRes.reasons.includes('approval_prerequisites_unconfigured'), JSON.stringify(softRes.reasons));
  assert.equal(softRes.eligible_for_auto_merge, false);
});

test('HAPPY PATH: a valid App approval + valid attestation on a security-sensitive PR PASSES', () => {
  const result = evaluateWithApproval([approvalCheck()]);
  assert.equal(result.decision, 'pass', JSON.stringify(result.reasons));
  assert.ok(result.notes.includes('identity_bound_approval_verified'));
  assert.equal(result.evidence.independence, 'app-check', 'independence is proven by the App identity, not model strings');
  assert.equal(result.evidence.identity_bound_approval.verified, true);
});

test('FAIL-CLOSED reviewer token unavailable: no approval check run at all -> identity_bound_approval_missing', () => {
  // This is exactly the state until the owner creates the App + protected
  // environment: security-sensitive PRs simply cannot pass the gate.
  const result = evaluateWithApproval([]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('identity_bound_approval_missing'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED author=self shape: an approval check run authored by the ACTIONS app (what an authoring lane workflow can mint) is the WRONG app', () => {
  const result = evaluateWithApproval([approvalCheck({ run: { app: { id: 15368, slug: 'github-actions' } } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('identity_bound_approval_invalid'), JSON.stringify(result.reasons));
  assert.ok(result.reasons.some((r) => r.startsWith('approval_wrong_app:github-actions')), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED no app identity at all (a check run the API reports without an app) -> approval_not_app_authored', () => {
  const result = evaluateWithApproval([approvalCheck({ run: { app: null } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_not_app_authored'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED head moved: payload names a different head than the PR -> approval_head_moved', () => {
  const result = evaluateWithApproval([approvalCheck({ payload: { head_sha: OTHER } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_head_moved'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED the check run itself is on another sha -> approval_check_not_on_head', () => {
  const result = evaluateWithApproval([approvalCheck({ run: { head_sha: OTHER } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_check_not_on_head'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED base moved: payload.base_sha is an older main head -> approval_base_moved', () => {
  const result = evaluateWithApproval([approvalCheck({ payload: { base_sha: OTHER } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_base_moved'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED forged/edited payload: files_digest does not match the real diff -> approval_files_digest_mismatch', () => {
  const result = evaluateWithApproval([approvalCheck({ payload: { files_digest: 'f'.repeat(64) } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_files_digest_mismatch'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED unparseable payload: no JSON fence in the summary -> approval_payload_unparseable', () => {
  const result = evaluateWithApproval([approvalCheck({ summary: 'approved, trust me' })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.some((r) => r.startsWith('approval_payload_unparseable') || r.startsWith('approval_payload_missing')), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED incomplete files metadata (no blob shas) cannot verify the diff binding', () => {
  const result = evaluate({
    pr: pr(),
    checks: greenChecks([approvalCheck()]),
    comments: [attestationComment()],
    files: [{ filename: FILES[0].filename, status: 'modified' }],
    policy: STRICT_POLICY,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
  });
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_files_metadata_incomplete'), JSON.stringify(result.reasons));
});

test('FAIL-CLOSED expired approval (older than max_age_hours) -> approval_expired', () => {
  const stale = new Date(Date.now() - (POLICY.approval.max_age_hours + 2) * 3600 * 1000).toISOString();
  const result = evaluateWithApproval([approvalCheck({ payload: { generated_at: stale } })]);
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('approval_expired'), JSON.stringify(result.reasons));
});

test('an ORDINARY (non-security-sensitive) PR does not need the App approval — the attestation path is unchanged', () => {
  const result = evaluate({
    pr: pr(),
    checks: greenChecks(),
    comments: [attestationComment()],
    files: [{ filename: 'docs/note.md', status: 'modified', sha: '2'.repeat(40) }],
    // STRICT_POLICY differs from the live policy only by pinning this suite's
    // throwaway verification key, so the signed fixture attestation verifies.
    policy: STRICT_POLICY,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
  });
  assert.equal(result.decision, 'pass', JSON.stringify(result.reasons));
  assert.equal(result.evidence.identity_bound_approval, undefined);
  assert.equal(result.evidence.independence, 'model-level', 'recorded honestly — model strings are evidence, not identity proof');
});

test('validateApproval returns the identity problems directly (unit surface)', () => {
  const bad = validateApproval(
    { run: approvalCheck({ run: { app: { id: 1, slug: 'some-other-app' } } }), payload: null, parse_error: null },
    { pr: pr(), policy: POLICY, nowMs: Date.now(), mainHead: MAIN_HEAD, filesDigest: DIGEST },
  );
  assert.ok(bad.includes('approval_wrong_app:some-other-app'), JSON.stringify(bad));
  assert.ok(bad.includes('approval_payload_missing'), JSON.stringify(bad));
});

// ---------------------------------------------------------------------------
// approve.mjs surfaces
// ---------------------------------------------------------------------------

test('filesDigest is order-independent, blob-sha-bound and content-sensitive', () => {
  const a = filesDigest([{ filename: 'a.ts', status: 'modified', sha: 'a'.repeat(40) }, { filename: 'b.ts', status: 'added', sha: 'b'.repeat(40) }]);
  const b = filesDigest([{ filename: 'b.ts', status: 'added', sha: 'b'.repeat(40) }, { filename: 'a.ts', status: 'modified', sha: 'a'.repeat(40) }]);
  assert.equal(a.digest, b.digest, 'sorted — file order in the API page does not matter');
  const c = filesDigest([{ filename: 'a.ts', status: 'modified', sha: 'c'.repeat(40) }, { filename: 'b.ts', status: 'added', sha: 'b'.repeat(40) }]);
  assert.notEqual(a.digest, c.digest, 'one changed blob sha changes the digest');
});

test('appJwt is a verifiable RS256 JWT with the GitHub App claim shape', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const nowMs = Date.now();
  const token = appJwt('123456', privateKey.export({ type: 'pkcs8', format: 'pem' }), { nowMs });
  const [h, p, s] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).alg, 'RS256');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.iss, '123456');
  assert.ok(claims.exp > claims.iat);
  const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey.export({ type: 'spki', format: 'pem' }), Buffer.from(s, 'base64url'));
  assert.equal(ok, true, 'the signature must verify with the paired public key');
});

test('appJwt accepts a PEM with escaped newlines (how secret stores often deliver it)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const escaped = pem.replace(/\n/g, '\\n');
  const nowMs = Date.now();
  const token = appJwt('42', escaped, { nowMs });
  const [h, p, s] = token.split('.');
  assert.equal(
    createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey.export({ type: 'spki', format: 'pem' }), Buffer.from(s, 'base64url')),
    true,
  );
});

test('buildApprovalPayload binds pr/head/base/digest/verdict', () => {
  const payload = buildApprovalPayload({ pr: pr(), mainHead: MAIN_HEAD, digest: DIGEST, verdict: 'pass', policy: POLICY, now: '2026-11-22T00:00:00Z' });
  assert.deepEqual(payload, {
    schema_version: POLICY.approval.schema_version,
    pr: 300,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    files_digest: DIGEST,
    verdict: 'pass',
    generated_at: '2026-11-22T00:00:00Z',
  });
});

test('FAIL-CLOSED M3: an approval policy WITHOUT app_slug rejects EVERY app (never "any app is trusted")', () => {
  const bad = validateApproval(
    { run: approvalCheck({ run: { app: { id: 1, slug: POLICY.approval.app_slug } } }), payload: null, parse_error: null },
    { pr: pr(), policy: { approval: { ...POLICY.approval, app_slug: undefined } }, nowMs: Date.now(), mainHead: MAIN_HEAD, filesDigest: DIGEST },
  );
  assert.ok(bad.includes('approval_app_slug_unconfigured'), JSON.stringify(bad));
});

test('FAIL-CLOSED M3: no main head => the base binding is UNBOUND, not skipped', () => {
  const bad = validateApproval(
    { run: approvalCheck(), payload: null, parse_error: null },
    { pr: pr(), policy: POLICY, nowMs: Date.now(), mainHead: null, filesDigest: DIGEST },
  );
  assert.ok(bad.includes('approval_base_unbound'), JSON.stringify(bad));
});

test('resolveApprovalToken fails CLOSED with no credential envs (the pre-setup state)', async () => {
  const { resolveApprovalToken } = await import('../../scripts/maintainer/approve.mjs');
  const saved = { A: process.env.MAINTAINER_APP_ID, B: process.env.MAINTAINER_APP_PRIVATE_KEY, C: process.env.MAINTAINER_APPROVAL_TOKEN };
  delete process.env.MAINTAINER_APP_ID;
  delete process.env.MAINTAINER_APP_PRIVATE_KEY;
  delete process.env.MAINTAINER_APPROVAL_TOKEN;
  try {
    const resolved = await resolveApprovalToken();
    assert.ok(resolved.missing, 'must answer the missing-credential shape, not a partial token');
    assert.match(resolved.missing, /protected environment|owner machine/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) continue;
      if (k === 'A') process.env.MAINTAINER_APP_ID = v;
      if (k === 'B') process.env.MAINTAINER_APP_PRIVATE_KEY = v;
      if (k === 'C') process.env.MAINTAINER_APPROVAL_TOKEN = v;
    }
  }
});

test('dispatchGate posts workflow_dispatch for maintainer-gate.yml using default GITHUB_TOKEN (never App token)', async () => {
  const calls = [];
  const res = await dispatchGate(191, POLICY, {
    repoRefImpl: () => ({ owner: 'canada-quant', repo: 'digby' }),
    apiImpl: async (path, opts) => {
      calls.push({ path, opts });
      return { status: 204, body: null };
    },
  });
  assert.deepEqual(res, { dispatched: true, status: 204 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/repos/canada-quant/digby/actions/workflows/maintainer-gate.yml/dispatches');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(calls[0].opts.body, { ref: POLICY.default_branch || 'main', inputs: { pr: '191' } });
  assert.equal(calls[0].opts.authToken, undefined, 'dispatchGate must use the run GITHUB_TOKEN, never the approver App token');
});

test('dispatchGate is best-effort: non-2xx and thrown errors report dispatched:false without failing an already-posted approval', async () => {
  const refused = await dispatchGate(191, POLICY, {
    repoRefImpl: () => ({ owner: 'canada-quant', repo: 'digby' }),
    apiImpl: async () => ({ status: 403, body: { message: 'Resource not accessible by integration' } }),
  });
  assert.deepEqual(refused, { dispatched: false, status: 403 });

  const thrown = await dispatchGate(191, POLICY, {
    repoRefImpl: () => ({ owner: 'canada-quant', repo: 'digby' }),
    apiImpl: async () => {
      throw new Error('network timeout');
    },
  });
  assert.equal(thrown.dispatched, false);
  assert.match(thrown.error, /network timeout/);

  let called = false;
  const invalid = await dispatchGate(0, POLICY, {
    repoRefImpl: () => ({ owner: 'canada-quant', repo: 'digby' }),
    apiImpl: async () => {
      called = true;
      return { status: 204 };
    },
  });
  assert.deepEqual(invalid, { dispatched: false, reason: 'invalid_pr_number' });
  assert.equal(called, false);
});
