#!/usr/bin/env node
// attest.mjs — record an INDEPENDENT REVIEW ATTESTATION on a pull request.
//
// This is the only supported way to satisfy the gate. It takes a review report
// from a reviewer that is NOT the implementer, binds it to the EXACT head SHA it
// reviewed, computes a digest over the canonical payload, and posts it as a
// hidden-marker comment on the PR. `gate.mjs` then re-validates everything.
//
// USAGE (the recurring lane runs this after handing the head to a reviewer):
//
//   node scripts/maintainer/attest.mjs \
//     --pr 21 \
//     --report /tmp/review.json \
//     --reviewer-identity "reviewer:digby-code-seat" \
//     --reviewer-model "glm-5.3" \
//     --author-identity "lane:b3228585" \
//     --author-model "deepseek-flash"
//
// SIGNING (2026-12-07, staged rollout): while policy.attestation.
// require_signed_attestation is false an unsigned attestation remains valid.
// To sign — required once enforcement flips on — also pass:
//     --key-id "prod-attest-1"
// with the Ed25519 PRIVATE key in $MAINTAINER_ATTESTATION_SIGNING_KEY, as a
// PKCS#8 PEM (literal "\n" sequences are normalised) OR a raw 32-byte seed
// in hex or single-line base64 — the envelope is transport, not key material
// (base64 is STRICT: the re-encoded form must match the input, so a corrupted
// seed cannot sign under a different key). The
// private key lives ONLY in prod Digby's encrypted coding credentials — never
// in a repository, never on the selfhost fork. The matching PUBLIC key is
// pinned in policy.attestation.verification_keys, which is what the gate
// verifies against: a signature is the one proof the fork cannot mint.
//
// To derive that public half — the paste-ready policy entry for the
// enforcement flip — run with --print-public-key --key-id <id> (same env var;
// no PR is touched and nothing is posted, only the entry is printed):
//     { "key_id": "<id>", "alg": "ed25519", "public_key": "<base64 DER SPKI>" }
//
// `--report` shape (the reviewer writes this; unknown keys are ignored):
//   {
//     "verdict": "pass" | "fail",
//     "findings": [{"severity":"blocker|major|minor|note","summary":"…","resolved":bool}],
//     "tests": {"fail_first": true, "command": "…", "waiver_reason": "docs-only …"},
//     "security_reviewed": true,
//     "security_paths_reviewed": ["backend/src/x/auth/y.ts"]
//   }
//
// SAFETY: this script never checks out or runs the PR's code. It reads the report
// file the reviewer produced and the PR's metadata. Attestation claims are only
// as good as the review behind them — which is why the reviewer identity, model
// and digest are all recorded and independently checked by the gate.

import { createHash, createPrivateKey, createPublicKey, sign as signWithKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson, digestOf } from '../../.github/maintainer/gate.mjs';
import { api, getCheckRuns, getFiles, getPr, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
}

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Parse Ed25519 private-key material the credential vault may deliver: a
 * PKCS#8 PEM (literal "\n" sequences are normalised, matching how vaults
 * deliver PEMs) OR a raw 32-byte seed in hex (64 characters) or base64.
 * The envelope is transport, not key material — one key in any envelope parses
 * to the same Ed25519 key, so parity is checkable and drift is impossible.
 *
 * Base64 seeds are STRICT: `Buffer.from(s, 'base64')` is lenient (junk
 * characters and unused bit-padding are silently ignored), which would let
 * the decoded bytes silently DIVERGE from the written string — the seed is
 * accepted only when re-encoding the decoded bytes reproduces the input
 * (modulo trailing '=' padding, a spelling variant of the same bytes). Hex
 * is strict by regex. A SUBSTITUTED character is a different VALID seed —
 * no syntax can tell "corrupted" from "another key" — and rejecting that is
 * the gate's job (verifyAttestationSignature against the pinned key), not
 * the signer's. Multi-line material belongs in a PEM.
 *
 * @returns an Ed25519 private-key KeyObject.
 * @throws on non-Ed25519 material and anything unparseable — never a weak
 *   fallback: a signer that cannot tell which key it holds must stop.
 */
export function parseSigningKey(material) {
  const raw = String(material || '');
  const text = raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;

  let key;
  if (text.trim().startsWith('-----')) {
    try {
      key = createPrivateKey({ key: text, format: 'pem' });
    } catch (err) {
      throw new Error(`cannot parse the signing key as a PKCS#8 PEM (${err && err.message})`);
    }
  } else {
    // Raw seed: exactly 64 hex chars, or a STRICT base64 string that decodes
    // to exactly 32 bytes and re-encodes to itself. Hex wins the tie — the
    // two languages are length-disjoint (64 b64 chars decode to 48 bytes).
    const s = text.trim();
    const hexSeed = /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, 'hex') : null;
    let b64Seed = null;
    if (!hexSeed) {
      const decoded = Buffer.from(s, 'base64');
      // Strict modulo PADDING ONLY: trailing '=' is a spelling variant of the
      // same bytes (a 32-byte seed's canonical form is 44 chars with one '='),
      // so both sides are compared padding-stripped — every other difference
      // (substituted characters, ignored junk, wrong length) is a refusal.
      const canonical = decoded.toString('base64').replace(/=+$/, '');
      const normalized = s.replace(/=+$/, '');
      if (decoded.length === 32 && canonical === normalized) b64Seed = decoded;
    }
    const seed = hexSeed || b64Seed;
    if (!seed) {
      throw new Error(
        'cannot parse the signing key: expected a PKCS#8 PEM or a raw 32-byte Ed25519 seed (64 hex chars, or strict single-line base64)',
      );
    }
    // Minimal Ed25519 PKCS#8 DER wrapper (RFC 5958 + RFC 8410):
    // 302e020100300506032b657004220420 || <32-byte seed>.
    const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
    key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  }

  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`expected an Ed25519 private key, got ${key.asymmetricKeyType}`);
  }
  return key;
}

/**
 * Sign an attestation payload's canonical core with Ed25519 (2026-12-07).
 *
 * The signature binds exactly the bytes the digest covers — every payload
 * field — so a signed payload cannot have ANY field altered without the
 * gate's verifyAttestationSignature failing, no matter who recomputes the
 * digest. The PUBLIC half of the key is pinned in
 * policy.attestation.verification_keys; the PRIVATE half lives ONLY in prod
 * Digby's encrypted coding credentials — which is what makes a signature the
 * one proof the selfhost fork cannot mint.
 *
 * signingKey: a PKCS#8 PEM or a raw 32-byte seed (hex or base64) — see
 * parseSigningKey. Literal "\n" sequences in PEMs are normalised.
 */
export function signCore(corePayload, signingKey, keyId) {
  if (!String(keyId || '').trim()) {
    throw new Error('signCore: keyId is required (policy.attestation.verification_keys[].key_id)');
  }
  const key = parseSigningKey(signingKey);
  const value = signWithKey(null, Buffer.from(canonicalJson(corePayload), 'utf8'), key);
  return { key_id: String(keyId), alg: 'ed25519', value: Buffer.from(value).toString('base64') };
}

/**
 * Derive the PUBLIC half of the Ed25519 signing key — the exact shape a
 * policy verification_keys entry pins (base64 DER SPKI), plus a fingerprint
 * for eyeball-matching the pinned entry and the PEM form for humans. Accepts
 * the same envelopes the signer accepts, because keygen and signing read
 * ONE env var: pin what you derived from what you sign with.
 *
 * The public half is not a secret (owner security-posture ruling 2026-11-05:
 * a public verification key carries no production credential) — which is
 * what makes --print-public-key safe to print.
 */
export function publicKeyOf(privateKeyMaterial) {
  const privateKey = parseSigningKey(privateKeyMaterial);
  const publicKey = createPublicKey(privateKey);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    b64: Buffer.from(der).toString('base64'),
    fingerprint: createHash('sha256').update(der).digest('hex').slice(0, 16),
    pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/**
 * The CLI's signing contract, as a pure seam: `--key-id` and
 * $MAINTAINER_ATTESTATION_SIGNING_KEY are BOTH present or BOTH absent.
 * Neither → unsigned (valid while policy keeps require_signed_attestation
 * false). A provided key id is INTENT to sign: without key material that
 * fails closed (both-or-neither), with material but a blank-after-trim id it
 * fails closed too — a caller asking to sign must never silently degrade to
 * an unsigned attestation the moment enforcement flips on. The id is trimmed
 * for use, so a padded flag value cannot mint an unusable policy entry.
 *
 * @param {string|null} keyId null when the CLI flag is absent; the flag value
 *   otherwise (any string, including whitespace).
 * @returns {{signing: {privateKey: string, keyId: string} | null}}
 */
export function resolveSigningInput({ keyId = null, signingKey = '' } = {}) {
  const provided = keyId !== null && keyId !== undefined;
  const id = provided ? String(keyId).trim() : '';
  const material = String(signingKey || '').trim();
  if (!provided && !material) return { signing: null };
  if (!material) {
    throw new Error(
      'signing needs BOTH --key-id and MAINTAINER_ATTESTATION_SIGNING_KEY (or neither: unsigned stays valid until policy flips require_signed_attestation on)',
    );
  }
  if (!id) {
    throw new Error('signing needs a non-blank --key-id (policy.attestation.verification_keys[].key_id)');
  }
  return { signing: { privateKey: material, keyId: id } };
}

export function buildPayload({ pr, policy, report, reviewer, author, checksReviewed, now, signing = null }) {
  const base = {
    schema_version: policy.attestation.schema_version,
    head_sha: pr.head.sha,
    base_sha: (pr.base && pr.base.sha) || null,
    pr: pr.number,
    verdict: report.verdict === 'pass' ? 'pass' : 'fail',
    generated_at: now,
    author,
    reviewer,
    checks_reviewed: checksReviewed,
    findings: Array.isArray(report.findings) ? report.findings : [],
    tests: report.tests || { fail_first: false },
    security_reviewed: report.security_reviewed === true,
    security_paths_reviewed: Array.isArray(report.security_paths_reviewed) ? report.security_paths_reviewed : [],
  };
  const payload = { ...base, digest: digestOf(base) };
  // The signature covers the SAME canonical core as the digest (base carries
  // neither envelope field), so digest and signature stay independent proofs
  // of one byte range — see canonicalCoreOf in gate.mjs.
  if (signing) {
    payload.signature = signCore(base, signing.privateKey, signing.keyId);
  }
  return payload;
}

export function renderComment(payload) {
  return [
    '<!-- digby-maintainer-attestation:begin -->',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '<!-- digby-maintainer-attestation:end -->',
    '',
    `Independent review attestation for head \`${payload.head_sha}\` — verdict **${payload.verdict}**.`,
    `Reviewer: \`${payload.reviewer.model}\` via \`${payload.reviewer.identity}\`; implementer: \`${payload.author.model}\` via \`${payload.author.identity}\`.`,
    `Digest \`${payload.digest}\` covers every field above, so any later edit to this block is detectable.`,
    ...(payload.signature
      ? [
          `Signature: Ed25519, key \`${payload.signature.key_id}\`, over the same canonical core — verified by the gate against the public key pinned in policy. This is the prod-side authenticity proof a fork cannot mint.`,
        ]
      : []),
    '',
    '_Bound to this exact head SHA: a new commit invalidates it and requires a fresh review._',
  ].join('\n');
}

async function main() {
  // Derive-and-print mode (--print-public-key): the keygen runbook's
  // paste-ready policy entry, straight from the vault key. No PR is touched
  // and nothing is posted, so it runs before every PR-dependent validation.
  if (process.argv.includes('--print-public-key')) {
    const { signing } = resolveSigningInput({
      keyId: arg('key-id', null),
      signingKey: process.env.MAINTAINER_ATTESTATION_SIGNING_KEY,
    });
    if (!signing) {
      throw new Error(
        '--print-public-key needs BOTH --key-id and MAINTAINER_ATTESTATION_SIGNING_KEY in the environment',
      );
    }
    const derived = publicKeyOf(signing.privateKey);
    console.log(JSON.stringify({ key_id: signing.keyId, alg: 'ed25519', public_key: derived.b64 }, null, 2));
    console.error(
      `public key fingerprint: ${derived.fingerprint} — pin the entry above in policy.attestation.verification_keys`,
    );
    return;
  }

  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const n = Number(arg('pr', process.env.PR_NUMBER || 0));
  if (!Number.isFinite(n) || n <= 0) throw new Error('pass --pr <number>');

  const reportPath = arg('report');
  if (!reportPath) throw new Error('pass --report <path to the reviewer JSON>');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));

  // Fail fast on a missing/placeholder reviewer model. The gate rejects these too
  // (`reviewer_model_placeholder`), but a lane should never get that far: passing
  // no --reviewer-model must not silently satisfy the independence requirement.
  const FORBIDDEN = ['unset', 'unknown', 'n/a', 'none', ''];
  const reviewerModel = arg('reviewer-model', '');
  const authorModel = arg('author-model', '');
  if (FORBIDDEN.includes(String(reviewerModel).toLowerCase())) {
    throw new Error('--reviewer-model is required and must name the model that performed the review');
  }
  if (FORBIDDEN.includes(String(authorModel).toLowerCase())) {
    throw new Error('--author-model is required and must name the model that implemented the change');
  }
  if (reviewerModel === authorModel) {
    throw new Error(`refusing to attest: reviewer model ${reviewerModel} is the implementer model — that is not an independent review`);
  }
  if (!report.verdict) throw new Error('the report must carry a verdict ("pass" or "fail")');

  // SIGNING (2026-12-07, staged): optional until policy flips
  // require_signed_attestation on. The key comes from the environment — prod
  // Digby's encrypted coding credentials hold it; it is never a file in any
  // repository and never travels through argv. Both-or-neither is enforced by
  // resolveSigningInput so the CLI rule and the tests share one seam.
  const signing = resolveSigningInput({
    keyId: arg('key-id', null),
    signingKey: process.env.MAINTAINER_ATTESTATION_SIGNING_KEY,
  }).signing;

  const pr = await getPr(n);
  const head = arg('head', pr.head.sha);
  if (head !== pr.head.sha) {
    throw new Error(`refusing to attest: --head ${head} is not the current head ${pr.head.sha}`);
  }

  const checks = await getCheckRuns(pr.head.sha);
  const checksReviewed = arg('checks-reviewed')
    ? arg('checks-reviewed').split(',').map((s) => s.trim())
    : (policy.required_checks || []);

  const payload = buildPayload({
    pr,
    policy,
    report,
    reviewer: {
      identity: arg('reviewer-identity', ''),
      model: reviewerModel,
      role: arg('reviewer-role', 'independent-reviewer'),
    },
    author: {
      identity: arg('author-identity', ''),
      model: authorModel,
    },
    checksReviewed,
    now: new Date().toISOString(),
    signing,
  });

  if (!payload.reviewer.identity) throw new Error('--reviewer-identity is required (who performed the review)');
  if (!payload.author.identity) throw new Error('--author-identity is required (who implemented the change)');
  if (payload.reviewer.identity === payload.author.identity && policy.attestation.require_distinct_identity) {
    throw new Error('refusing to attest: reviewer identity equals implementer identity');
  }

  const body = renderComment(payload);
  const { body: posted } = await api(`/repos/${owner}/${repo}/issues/${n}/comments`, { method: 'POST', body: { body } });

  console.log(
    JSON.stringify(
      {
        pr: n,
        head_sha: pr.head.sha,
        verdict: payload.verdict,
        digest: payload.digest,
        signature_key_id: (payload.signature && payload.signature.key_id) || null,
        signature_public_key_fingerprint:
          (signing && payload.signature && publicKeyOf(signing.privateKey).fingerprint) || null,
        comment_id: posted && posted.id,
        checks_on_head: checks.filter((c) => c.head_sha === pr.head.sha).map((c) => `${c.name}=${c.conclusion}`),
        // getFiles returns { files, declaredCount, truncated, source, ... } — the
        // count is .files.length (the old `.length` on the INFO object read
        // undefined on every attestation).
        changed_files: (await getFiles(n)).files.length,
      },
      null,
      2,
    ),
  );
}

export function shortSha(sha) {
  return createHash('sha256').update(String(sha)).digest('hex').slice(0, 8);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('attest failed:', err && err.message);
    process.exit(2);
  });
}