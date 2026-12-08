// REGRESSION: the fork-side exact-head attestation (2026-12-07, PRs #182/#183).
//
// WHY THIS FILE EXISTS. PR #182 (selfhost Wave 2, merged 17:01:08Z) and PR #183
// (Wave 3, merged 17:37:52Z, ~32 minutes after open) both satisfied the
// maintainer gate on attestations posted from the FORK side under the shared
// maintainer account: the comment author is the one login in
// allowed_attestation_authors, the reviewer/author MODEL strings are
// caller-supplied free text, and the digest is an unkeyed hash the poster
// recomputes at will. The owner's canonical autonomous loop (2026-11-24)
// requires the PROD-side recurring maintainer lane to review with an
// independent different model and post the attestation; the fork's PRs merged
// before that lane finished. No textual control distinguishes the two shapes.
//
// WHAT THIS PINS — the authenticity layer (gate.mjs verifyAttestationSignature):
//   1. INCIDENT REPLAY: a fork-shaped attestation (allowed author, distinct
//      models, valid digest, valid identity-bound approval, CI green on the
//      exact head) BLOCKS with `attestation_signature_missing` once
//      policy.attestation.require_signed_attestation is true — the fork cannot
//      mint the Ed25519 signature that satisfies it.
//   2. REACHABLE SUCCESS: the same payload SIGNED by the pinned key PASSES and
//      the evidence records the signature state (a required check must be able
//      to succeed — enforcement, not a deadlock).
//   3. THE HOLE ITSELF: a tampered core with a RECOMPUTED digest is caught ONLY
//      by the signature (`digest_mismatch` stays ABSENT) — exactly the forgery
//      the unkeyed digest cannot see.
//   4. Present-but-wrong signatures (unknown key, tampered value) BLOCK
//      regardless of the enforcement flag — forgery is not a rollout state.
//   5. FAIL-CLOSED CONFIG: enforcement ON with no verification keys pinned
//      blocks with `attestation_keys_unconfigured` — policy.json is DATA, and a
//      flag without keys must never mean "skip the check".
//   6. THE FLIP (2026-12-08): enforcement ON — the staged rollout ended when
//      the live policy flag flipped after the prod-side lane proved a
//      gate-validated SIGNED dry-run attestation on a real open PR; the
//      fork's PR flow now BLOCKS unsigned at the REAL policy.json, not a
//      constructed one.
//   7. The signer (scripts/maintainer/attest.mjs buildPayload + signCore)
//      produces payloads whose digest AND signature both verify in the gate,
//      over one canonical core.
//
// FAIL-FIRST (verified by mutation while writing this file): removing the
// `problems.push(...verifyAttestationSignature(...))` line from
// validateAttestation makes the five enforcement and forgery tests fail (the
// incident replay, the tampered-core forgery, the unknown key, the tampered
// signature value, and the fail-closed config pin) — the pre-change behaviour
// is exactly what PRs #182/#183 rode. After the flip the rewritten live-policy
// test (THE FLIP) also fails under that same mutation — unsigned-no-longer-
// passing is the enforcement property.
//
// The LIVE enforcement flip LANDED 2026-12-08 — this very diff IS that
// separate, deliberate policy.json change, made only AFTER the prod-side lane
// proved it can sign (a gate-validated SIGNED dry-run attestation on a real
// open PR: #192 head e8b4c54e, gate run 48139057742, zero
// attestation_signature_* reasons). Pinned now: the flag is true at the LIVE
// policy, verification_keys stays a one-entry array pinned to the owner's
// key, and an unsigned fork-shaped attestation blocks at the real policy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';

import { canonicalCoreOf, digestOf, evaluate, filesDigest, verifyAttestationSignature } from './gate.mjs';
import { buildPayload, signCore } from '../../scripts/maintainer/attest.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(join(HERE, 'policy.json'), 'utf8'));
const MAINTAINER_ACTOR = POLICY.attestation.allowed_attestation_authors[0];

const HEAD = '5'.repeat(40);
const NOW = '2026-12-07T17:00:00Z';
const MAIN_HEAD = 'f'.repeat(40);

// One throwaway Ed25519 keypair per run — hermetic: no fixture key material on
// disk, and the private half never leaves this process.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const KEY_ID = 'test-attest-1';
const PUBLIC_KEY_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function signedPolicy({
  require = true,
  keys = [{ key_id: KEY_ID, alg: 'ed25519', public_key: PUBLIC_KEY_B64 }],
} = {}) {
  return {
    ...POLICY,
    attestation: {
      ...POLICY.attestation,
      require_signed_attestation: require,
      verification_keys: keys,
    },
  };
}

// --- fixtures: the exact PR #183 shape, with every textual control valid ----

function pr(overrides = {}) {
  return {
    number: 183,
    state: 'open',
    draft: false,
    user: { login: MAINTAINER_ACTOR },
    base: { ref: 'main', sha: MAIN_HEAD },
    head: { sha: HEAD, ref: 'feat/wave3-serving-plans-runtime' },
    ...overrides,
  };
}

function run_(name, conclusion, startedAt = '2026-12-07T16:30:00Z') {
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

// This change's own files are security-sensitive (gate code + policy), so the
// success path models a valid identity-bound App approval, exactly as the
// sibling suites do.
const FILES = [
  { filename: '.github/maintainer/gate.mjs', status: 'modified', sha: '20'.repeat(20) },
  { filename: '.github/maintainer/policy.json', status: 'modified', sha: '21'.repeat(20) },
  { filename: '.github/maintainer/gate-signature.test.mjs', status: 'modified', sha: '22'.repeat(20) },
  { filename: 'scripts/maintainer/attest.mjs', status: 'modified', sha: '23'.repeat(20) },
  { filename: 'docs/AUTONOMOUS_MAINTAINER.md', status: 'modified', sha: '24'.repeat(20) },
];

function approvalCheck() {
  const payload = {
    schema_version: POLICY.approval.schema_version,
    pr: 183,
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

function greenCi() {
  return [...POLICY.required_checks.map((name) => run_(name, 'success')), approvalCheck()];
}

function attestationPayload({ signing = null, tamper } = {}) {
  const base = {
    schema_version: POLICY.attestation.schema_version,
    head_sha: HEAD,
    pr: 183,
    verdict: 'pass',
    generated_at: '2026-12-07T16:29:00Z',
    author: { identity: 'antigravity:fork-side-agent', model: 'claude-opus-4-6' },
    reviewer: { identity: 'independent-subagent:fork-side', model: 'gemini-2.5-pro', role: 'independent-reviewer' },
    checks_reviewed: [...POLICY.required_checks],
    findings: [],
    tests: { fail_first: true, command: 'node --test .github/maintainer/' },
    security_reviewed: true,
    security_paths_reviewed: [
      '.github/maintainer/gate.mjs',
      '.github/maintainer/policy.json',
      '.github/maintainer/gate-signature.test.mjs',
      'scripts/maintainer/attest.mjs',
    ],
  };
  if (tamper) tamper(base);
  const payload = { ...base, digest: digestOf(base) };
  if (signing) payload.signature = signCore(base, signing.privateKey, signing.keyId);
  return payload;
}

function attestationComment(p, author = POLICY.attestation.allowed_attestation_authors[0]) {
  return {
    id: 7489406068,
    user: { login: author },
    created_at: '2026-12-07T16:29:08Z',
    body:
      '<!-- digby-maintainer-attestation:begin -->\n```json\n' +
      JSON.stringify(p, null, 2) +
      '\n```\n<!-- digby-maintainer-attestation:end -->\n',
  };
}

function evaluateWith(comments, { policy: p = POLICY, pr: prOverrides = {} } = {}) {
  return evaluate({
    pr: pr(prOverrides),
    checks: greenCi(),
    comments,
    files: FILES,
    policy: p,
    now: NOW,
    mainHead: MAIN_HEAD,
    mergeBase: MAIN_HEAD,
    behindBy: 0,
  });
}

// ---------------------------------------------------------------- replay

test('INCIDENT (#182/#183): a fork-shaped unsigned attestation BLOCKS once enforcement is on', () => {
  const r = evaluateWith([attestationComment(attestationPayload())], { policy: signedPolicy() });
  assert.equal(r.decision, 'block');
  // The signature is the ONLY reason: every textual control that let #182/#183
  // merge stays valid in this fixture.
  assert.deepEqual(r.reasons, ['attestation_signature_missing']);
});

test('REACHABLE SUCCESS: the same payload signed by the pinned key PASSES', () => {
  const r = evaluateWith(
    [attestationComment(attestationPayload({ signing: { privateKey: PRIVATE_KEY_PEM, keyId: KEY_ID } }))],
    { policy: signedPolicy() },
  );
  assert.equal(r.decision, 'pass', r.reasons.join(','));
  assert.equal(r.eligible_for_auto_merge, true);
  assert.equal(r.evidence.attestation.signature.valid, true);
  assert.equal(r.evidence.attestation.signature.key_id, KEY_ID);
  assert.equal(r.evidence.attestation.signature.required, true);
});

test('THE HOLE: a tampered core with a RECOMPUTED digest is caught ONLY by the signature', () => {
  // Exactly what the unkeyed digest cannot see: rewrite a field, recompute the
  // digest — the payload is "integrity-clean" and only the signature sees the
  // forgery. This is the hole PRs #182/#183 rode.
  const tampered = attestationPayload({ signing: { privateKey: PRIVATE_KEY_PEM, keyId: KEY_ID } });
  tampered.reviewer.model = 'attacker-chosen-model';
  tampered.digest = digestOf(tampered); // the attacker recomputes the unkeyed hash
  const r = evaluateWith([attestationComment(tampered)], { policy: signedPolicy() });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_signature_invalid'), r.reasons.join(','));
  assert.ok(!r.reasons.includes('digest_mismatch'), 'digest is recomputed-valid — only the signature catches it');
});

test('a signature naming an unknown key BLOCKS, enforcement or not', () => {
  const p = attestationPayload({ signing: { privateKey: PRIVATE_KEY_PEM, keyId: 'not-pinned-anywhere' } });

  const enforcing = evaluateWith([attestationComment(p)], { policy: signedPolicy() });
  assert.equal(enforcing.decision, 'block');
  assert.ok(enforcing.reasons.includes('attestation_signature_key_unknown'), enforcing.reasons.join(','));

  const shadow = evaluateWith([attestationComment(p)], { policy: signedPolicy({ require: false }) });
  assert.equal(shadow.decision, 'block');
  assert.ok(shadow.reasons.includes('attestation_signature_key_unknown'), shadow.reasons.join(','));
});

test('a tampered signature.value alone BLOCKS on the signature, not the digest', () => {
  const p = attestationPayload({ signing: { privateKey: PRIVATE_KEY_PEM, keyId: KEY_ID } });
  p.signature.value = Buffer.from('tampered-signature-bytes').toString('base64');
  const r = evaluateWith([attestationComment(p)], { policy: signedPolicy({ require: false }) });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_signature_invalid'), r.reasons.join(','));
  assert.ok(!r.reasons.includes('digest_mismatch'));
});

test('FAIL-CLOSED CONFIG: enforcement ON with no verification keys pinned', () => {
  const r = evaluateWith([attestationComment(attestationPayload())], { policy: signedPolicy({ keys: [] }) });
  assert.equal(r.decision, 'block');
  assert.ok(r.reasons.includes('attestation_keys_unconfigured'), r.reasons.join(','));
  assert.ok(r.reasons.includes('attestation_signature_missing'));
});

test('THE FLIP: enforcement ON — the fork flow no longer works unsigned (blocks at the live policy)', () => {
  // Stage 1 held this open for the fork's PR flow (the fork's PR #184 was open
  // when the stage-1 file was written). The staged rollout completed
  // 2026-12-08: the prod-side lane proved a gate-validated SIGNED dry-run
  // attestation (#192 head e8b4c54e, gate run 48139057742 — zero
  // attestation_signature_* reasons) and THIS commit flipped the live flag.
  // From here the fork-shaped unsigned attestation (every textual control
  // valid) blocks at the REAL policy.json — the exact live shape the INCIDENT
  // test above pins with a fixture policy.
  const r = evaluateWith([attestationComment(attestationPayload())], { policy: POLICY });
  assert.equal(r.decision, 'block', r.reasons.join(','));
  assert.deepEqual(r.reasons, ['attestation_signature_missing']);
  assert.equal(r.evidence.attestation.signature.required, true);
  assert.equal(r.evidence.attestation.signature.present, false);
});

test('STAGE 1 shadow: keys pinned + enforcement off + unsigned → pass, with the pending-enforcement note', () => {
  const r = evaluateWith([attestationComment(attestationPayload())], { policy: signedPolicy({ require: false }) });
  assert.equal(r.decision, 'pass', r.reasons.join(','));
  assert.ok(r.notes.includes('attestation_signature_pending_enforcement'), r.notes.join(','));
});

test('the signer produces payloads the gate verifies: digest AND signature over one core', () => {
  const payload = buildPayload({
    pr: { number: 183, head: { sha: HEAD, ref: 'feat/wave3-serving-plans-runtime' }, base: { sha: MAIN_HEAD, ref: 'main' } },
    policy: signedPolicy(),
    report: {
      verdict: 'pass',
      findings: [],
      tests: { fail_first: true, command: 'node --test .github/maintainer/' },
      security_reviewed: true,
      security_paths_reviewed: ['.github/maintainer/gate.mjs'],
    },
    reviewer: { identity: 'reviewer:prod-lane', model: 'glm-5.3', role: 'independent-reviewer' },
    author: { identity: 'lane:prod-maintainer', model: 'deepseek-flash' },
    checksReviewed: [...POLICY.required_checks],
    now: '2026-12-07T17:29:07.718Z',
    signing: { privateKey: PRIVATE_KEY_PEM, keyId: KEY_ID },
  });
  assert.equal(digestOf(payload), payload.digest);
  const check = verifyAttestationSignature(payload, signedPolicy());
  assert.deepEqual(check.problems, []);
  assert.equal(check.status.valid, true);
  assert.equal(check.status.key_id, KEY_ID);
});

test('signCore refuses non-Ed25519 keys and missing key ids', () => {
  assert.throws(() => signCore({}, PRIVATE_KEY_PEM, ''), /keyId is required/);
  const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPem = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => signCore({ a: 1 }, ecPem, KEY_ID), /expected an Ed25519 private key/);
  assert.throws(() => signCore({ a: 1 }, 'not-a-pem', KEY_ID), /cannot parse/);
});

test('canonicalCoreOf/digestOf exclude the signature envelope — tampering the signature leaves the digest valid', () => {
  const signed = attestationPayload({ signing: { privateKey: PRIVATE_KEY_PEM, keyId: KEY_ID } });
  const tamperedSig = {
    ...signed,
    signature: { ...signed.signature, value: Buffer.from('x').toString('base64') },
  };
  assert.equal(digestOf(tamperedSig), signed.digest);
  assert.equal(canonicalCoreOf(tamperedSig), canonicalCoreOf(signed));
});

test('FLIP pin: the flag is true at the live policy; the owner signing key stays pinned, well-formed and unique', () => {
  // Stage 1 (#185) shipped the mechanism with verification_keys empty and the
  // flag off. Stage 2 (#191, merge 3fc8ff63) pinned the owner's Ed25519
  // public key WITHOUT turning enforcement on; the prod-side lane then proved
  // a gate-validated SIGNED dry-run attestation (#192 head e8b4c54e, gate run
  // 48139057742). THIS commit is the deliberate flip — never a side effect of
  // another change — and it updates this pin in the same commit: enforcement
  // is now REQUIRED, so the pinned key is load-bearing, not decorative.
  assert.equal(typeof POLICY.attestation.require_signed_attestation, 'boolean');
  assert.equal(POLICY.attestation.require_signed_attestation, true);
  assert.ok(Array.isArray(POLICY.attestation.verification_keys));
  assert.equal(POLICY.attestation.verification_keys.length, 1, 'exactly one pinned key at this stage');
  const [key] = POLICY.attestation.verification_keys;
  assert.equal(key.key_id, 'prod-attest-1');
  assert.equal(key.alg, 'ed25519');
  // base64 DER SPKI for Ed25519: exactly 44 bytes with the standard
  // 302a300506032b6570032100 prefix (RFC 8410 — SEQUENCE(42) of
  // AlgId(Ed25519 OID 1.3.101.112) + BIT STRING(32)).
  const der = Buffer.from(key.public_key, 'base64');
  assert.equal(der.length, 44);
  assert.equal(der.subarray(0, 12).toString('hex'), '302a300506032b6570032100');
  // The fingerprint pins the exact key VALUE without duplicating it: any swap
  // of the pinned public key fails here. (sha256(SPKI DER).hex, first 16
  // chars — the same fingerprint attest.mjs --print-public-key prints.)
  assert.equal(createHash('sha256').update(der).digest('hex').slice(0, 16), 'd8af2eb02d9964cd');
  // Enforcement means what it says: an unsigned attestation now BLOCKS at
  // verification — the pinned key is required, not optional.
  const check = verifyAttestationSignature(
    { head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40), pr: 1, digest: 'c'.repeat(64), signature: null },
    POLICY,
  );
  assert.deepEqual(check.problems, ['attestation_signature_missing']);
});
