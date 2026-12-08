// attest-signing.test.mjs — pins for the SIGNER side of the identity-bound
// attestation chain (stage-2 wiring, 2026-12-08).
//
// WHY THIS FILE EXISTS. gate-signature.test.mjs pins the GATE: what
// verifyAttestationSignature accepts and blocks. This suite pins the tool the
// prod-side lane actually runs — scripts/maintainer/attest.mjs — so the
// signer and the verifier can never drift apart silently:
//   1. RAW SEEDS: $MAINTAINER_ATTESTATION_SIGNING_KEY may hold a PKCS#8 PEM
//      OR a raw 32-byte seed (hex or base64). Both must sign, and ONE key in
//      all three envelopes must produce the SAME signature — the envelope is
//      transport, not key material. Base64 is STRICT (re-encoded form must
//      match): the decoder's lenient junk-ignoring cannot silently change
//      which key you hold. A substituted character is a different VALID seed
//      — the GATE's pinned-key check rejects it (defense in depth).
//   2. PUBLIC-HALF DERIVATION: publicKeyOf() derives the exact public key a
//      policy verification_keys entry pins (base64 DER SPKI, plus a
//      fingerprint), and an entry built from it makes the gate ACCEPT a
//      signature minted with that same material — the keygen→flip round trip
//      in one test, via the real buildPayload() path.
//   3. THE CLI CONTRACT: a provided --key-id is INTENT to sign —
//      half-configured signing is never silently unsigned, a blank-after-trim
//      id fails closed, and the id is trimmed for use (resolveSigningInput).
//   4. REFUSALS: seeds that are not 32 bytes or not canonically encoded,
//      non-Ed25519 keys and garbage are refused with a parse error — never a
//      weak fallback.
//   5. NO-LEAK PIN: no file under scripts/ or .github/ carries the literal
//      "PRIVATE KEY" except the scanners' own detection needles and THIS
//      file's own needle — the throwaway keypairs here are generated
//      in-process and never touch disk, and that must stay the only shape.
//
// FAIL-FIRST (verified by mutation while writing this file): dropping the
// seed branch from parseSigningKey fails the seed and parity tests; making
// publicKeyOf() return the wrong half fails the derivation round trip;
// deleting a throw in resolveSigningInput fails the CLI-contract test;
// dropping the strict re-encode check fails the corrupted-seed refusal;
// committing any PEM fixture file fails the no-leak test.
//
// Run like every maintainer suite: node --test .github/maintainer/

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPayload, parseSigningKey, publicKeyOf, resolveSigningInput, signCore } from '../../scripts/maintainer/attest.mjs';
import { digestOf, verifyAttestationSignature } from './gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const POLICY = JSON.parse(readFileSync(join(HERE, 'policy.json'), 'utf8'));

const KEY_ID = 'test-signer-1';
const HEAD = 'a'.repeat(40);
const MAIN_HEAD = 'b'.repeat(40);

// One throwaway Ed25519 keypair per run — hermetic: no fixture key material
// on disk, the private half never leaves this process.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const DER = privateKey.export({ type: 'pkcs8', format: 'der' });
assert.equal(DER.length, 48, 'fixture: Ed25519 PKCS#8 DER is a 16-byte prefix + 32-byte seed');
const SEED = DER.subarray(16); // the raw 32-byte seed
const SEED_HEX = SEED.toString('hex');
const SEED_B64 = SEED.toString('base64');
const PUBLIC_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const CORE = { head_sha: HEAD, base_sha: MAIN_HEAD, pr: 190, verdict: 'pass' };

function policyWith(entry, require = true) {
  return {
    ...POLICY,
    attestation: {
      ...POLICY.attestation,
      require_signed_attestation: require,
      verification_keys: [entry],
    },
  };
}

// ── 1. RAW SEEDS ────────────────────────────────────────────────────────────

test('RAW SEED (hex): signs a payload the gate verifies against the derived public key', () => {
  const payload = { ...CORE, digest: digestOf(CORE), signature: signCore(CORE, SEED_HEX, KEY_ID) };
  const check = verifyAttestationSignature(payload, policyWith({ key_id: KEY_ID, alg: 'ed25519', public_key: publicKeyOf(SEED_HEX).b64 }));
  assert.deepEqual(check.problems, [], check.problems.join(','));
  assert.equal(check.status.valid, true);
  assert.equal(check.status.key_id, KEY_ID);
});

test('RAW SEED (base64): the same round trip through the gate verifier', () => {
  const payload = { ...CORE, digest: digestOf(CORE), signature: signCore(CORE, SEED_B64, KEY_ID) };
  const check = verifyAttestationSignature(payload, policyWith({ key_id: KEY_ID, alg: 'ed25519', public_key: publicKeyOf(SEED_B64).b64 }));
  assert.deepEqual(check.problems, [], check.problems.join(','));
  assert.equal(check.status.valid, true);
});

test('ENVELOPE PARITY: PEM, hex seed and base64 seed of ONE key produce byte-identical signatures', () => {
  const fromPem = signCore(CORE, PEM, KEY_ID);
  const fromHex = signCore(CORE, SEED_HEX, KEY_ID);
  const fromB64 = signCore(CORE, SEED_B64, KEY_ID);
  assert.deepEqual(fromHex, fromPem);
  assert.deepEqual(fromB64, fromPem);
});

test('ENVELOPE PARITY: literal "\\n" PEM sequences are normalised to the same key', () => {
  const flattened = PEM.replace(/\n/g, '\\n');
  assert.deepEqual(signCore(CORE, flattened, KEY_ID), signCore(CORE, PEM, KEY_ID));
});

// ── 2. PUBLIC-HALF DERIVATION ───────────────────────────────────────────────

test('DERIVATION: publicKeyOf returns the keypair\'s true public half from every envelope', () => {
  for (const [envelope, material] of [
    ['pem', PEM],
    ['hex-seed', SEED_HEX],
    ['base64-seed', SEED_B64],
  ]) {
    const derived = publicKeyOf(material);
    assert.equal(derived.b64, PUBLIC_B64, `b64 mismatch for the ${envelope} envelope`);
    assert.equal(derived.pem, PUBLIC_PEM);
    assert.match(derived.fingerprint, /^[0-9a-f]{16}$/);
  }
});

test('FLIP ROUND TRIP: an entry built from publicKeyOf makes the gate accept the signer\'s own payload', () => {
  // Exactly the paste-ready shape --print-public-key prints, pinned by an
  // entry DERIVED from the material the signer signs with.
  const entry = { key_id: KEY_ID, alg: 'ed25519', public_key: publicKeyOf(PEM).b64 };
  const policy = policyWith(entry);
  const payload = buildPayload({
    pr: { number: 190, head: { sha: HEAD, ref: 'feat/x' }, base: { sha: MAIN_HEAD, ref: 'main' } },
    policy,
    report: { verdict: 'pass', findings: [], tests: { fail_first: true }, security_reviewed: false },
    reviewer: { identity: 'reviewer:test', model: 'model-b', role: 'independent-reviewer' },
    author: { identity: 'lane:test', model: 'model-a' },
    checksReviewed: [],
    now: '2026-12-08T05:00:00Z',
    signing: { privateKey: SEED_HEX, keyId: KEY_ID }, // the seed path through the REAL signer
  });
  const check = verifyAttestationSignature(payload, policy);
  assert.deepEqual(check.problems, [], check.problems.join(','));
  assert.equal(check.status.valid, true);
  assert.equal(digestOf(payload), payload.digest);

  // The gate's pinned-key parser accepts the PEM form of the same public key
  // too (publicKeyObject handles both) — the pin format is free.
  const viaPem = verifyAttestationSignature(payload, policyWith({ key_id: KEY_ID, alg: 'ed25519', public_key: publicKeyOf(SEED_HEX).pem }));
  assert.deepEqual(viaPem.problems, [], viaPem.problems.join(','));
});

// ── 3. THE CLI CONTRACT ─────────────────────────────────────────────────────

test('CLI CONTRACT: a provided --key-id is intent to sign — fail-closed, trimmed for use', () => {
  // absent flag + no material (or whitespace-only material): unsigned,
  // valid while policy keeps require_signed_attestation false.
  assert.deepEqual(resolveSigningInput({ keyId: null, signingKey: '' }), { signing: null });
  assert.deepEqual(resolveSigningInput({ keyId: null, signingKey: '   ' }), { signing: null });
  // any provided id without key material: both-or-neither (never silent unsigned).
  assert.throws(() => resolveSigningInput({ keyId: KEY_ID, signingKey: '' }), /signing needs BOTH/);
  assert.throws(() => resolveSigningInput({ keyId: '  ', signingKey: '' }), /signing needs BOTH/);
  // material with a blank-after-trim id: fail closed on the id, not a usable entry.
  assert.throws(() => resolveSigningInput({ keyId: '  ', signingKey: SEED_HEX }), /non-blank --key-id/);
  assert.throws(() => resolveSigningInput({ keyId: '', signingKey: SEED_HEX }), /non-blank --key-id/);
  // the happy path trims the id, so a padded flag value cannot mint an
  // unusable policy entry (gate str() would reject ' key ' as malformed).
  assert.deepEqual(resolveSigningInput({ keyId: `  ${KEY_ID}  `, signingKey: SEED_HEX }), {
    signing: { privateKey: SEED_HEX, keyId: KEY_ID },
  });
});

// ── 4. REFUSALS ─────────────────────────────────────────────────────────────

test('STRICT BASE64: lenient-decoding divergences are refused; a different seed is the gate\'s job', () => {
  // Junk characters are silently IGNORED by Buffer.from — the decoded bytes
  // would silently diverge from the written string. The strict re-encode
  // check refuses exactly that class.
  assert.throws(() => signCore(CORE, SEED_B64.slice(0, 5) + '!!' + SEED_B64.slice(5), KEY_ID), /cannot parse/);
  assert.throws(() => signCore(CORE, SEED_B64 + ' junk', KEY_ID), /cannot parse/);
  // The padded and unpadded spellings of the same bytes are the same key
  // (trailing '=' is transport, not material).
  assert.deepEqual(signCore(CORE, SEED_B64.replace(/=+$/, ''), KEY_ID), signCore(CORE, SEED_B64, KEY_ID));
  assert.deepEqual(signCore(CORE, SEED_B64 + '=', KEY_ID), signCore(CORE, SEED_B64, KEY_ID));
  // A SUBSTITUTED character is a different VALID 32-byte seed — no syntax
  // can tell "corrupted" from "another key" — so it parses and SIGNS. The
  // layer that rejects it is the gate's pinned-key verification
  // (attestation_signature_invalid), pinned here as defense in depth.
  const substituted = SEED_B64.slice(0, 5) + (SEED_B64[5] === 'A' ? 'B' : 'A') + SEED_B64.slice(6);
  assert.notEqual(substituted, SEED_B64);
  const payload = { ...CORE, digest: digestOf(CORE), signature: signCore(CORE, substituted, KEY_ID) };
  const check = verifyAttestationSignature(
    payload,
    policyWith({ key_id: KEY_ID, alg: 'ed25519', public_key: PUBLIC_B64 }),
  );
  assert.ok(check.problems.includes('attestation_signature_invalid'), check.problems.join(','));
});

test('REFUSALS: non-32-byte seeds, non-Ed25519 keys and garbage never produce a weak fallback', () => {
  assert.throws(() => signCore(CORE, 'abcd', KEY_ID), /cannot parse/);
  assert.throws(() => signCore(CORE, SEED_HEX.slice(0, 62), KEY_ID), /cannot parse/); // 31 bytes
  assert.throws(() => signCore(CORE, SEED_HEX + '00', KEY_ID), /cannot parse/); // 33 bytes
  assert.throws(() => parseSigningKey(''), /cannot parse/);
  assert.throws(() => publicKeyOf('not-a-pem'), /cannot parse/);
  const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecPem = ecKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => signCore(CORE, ecPem, KEY_ID), /expected an Ed25519 private key/);
  assert.throws(() => publicKeyOf(ecPem), /expected an Ed25519 private key/);
  assert.throws(() => signCore(CORE, PEM, '   '), /keyId is required/);
});

// ── 5. NO-LEAK PIN ──────────────────────────────────────────────────────────

test('NO-LEAK PIN: no new "PRIVATE KEY" literals in scripts/ or .github/ beyond the scanners and this file', () => {
  // The needle this test greps for is this file's own hit; the leak scanners
  // keep theirs. Anything else in the diff is a committed private key or a
  // PEM fixture where a throwaway in-process keypair belongs — exactly what
  // the signer's own header forbids.
  const grep = spawnSync('grep', ['-rIl', 'PRIVATE KEY', 'scripts', '.github'], { cwd: ROOT, encoding: 'utf8' });
  const hits = String(grep.stdout || '')
    .split('\n')
    .filter(Boolean)
    .sort();
  const allowed = [
    '.github/maintainer/attest-signing.test.mjs', // this file's own needle
    'scripts/publish/scan-public-tree.sh', // the public-tree leak scanner's own pattern
    'scripts/selfhost/bootstrap-update-key.test.sh', // a selfhost test's own needle
    'scripts/selfhost/sync-upstream.sh', // the upstream-bundle leak scanner's own pattern
  ].sort();
  assert.deepEqual(hits, allowed);
});
