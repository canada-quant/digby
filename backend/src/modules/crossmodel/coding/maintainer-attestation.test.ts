/**
 * MAINTAINER ATTESTATION — the TS port's tests (ticket a946e48f, 2026-11-19).
 *
 * The merge tool builds the attestation payload the repo's gate validates. The
 * digest MUST match the .mjs implementation byte-for-byte (a mismatch means the
 * gate rejects every payload the tool posts, with `digest_mismatch`), so the
 * parity test pins the digest the .mjs code computes for a FIXED payload.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  attestationDigest,
  attestationSemanticDigest,
  buildAttestationPayload,
  canonicalJson,
  describeGateNextStep,
  extractReasonsFromStatusDescription,
  isTransientGateReason,
  renderAttestationComment,
  sha256,
  validateAttestationArgs,
} from './maintainer-attestation';

const POLICY = {
  attestation: { schema_version: 1 },
  required_checks: [
    'backend · typecheck + lint',
    'backend · jest',
    'frontend · typecheck + lint + test + build',
    'secret scan (gitleaks)',
  ],
};

const PR = {
  number: 58,
  head: { sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' },
  base: { sha: '0000000000000000000000000000000000000000' },
};

const ARGS = {
  verdict: 'pass',
  headSha: PR.head.sha,
  reviewer: { identity: 'reviewer:reviewer-seat', model: 'glm-5.3', role: 'independent-reviewer' },
  author: { identity: 'lane:f9f9fed9', model: 'deepseek-flash' },
  findings: [{ severity: 'minor', summary: 'naming could be clearer', resolved: true }],
  tests: { fail_first: true, command: 'cd backend && npx jest src/modules/crossmodel/coding' },
};

const NOW = '2026-11-19T13:00:00.000Z';

// Computed with the .mjs implementation (scripts/maintainer/attest.mjs's
// buildPayload + .github/maintainer/gate.mjs's digestOf) for this exact payload —
// see the fixture script in the ticket lane's worktree. If either side changes
// the canonicalization, this assertion fails and the gate would reject payloads.
const EXPECTED_DIGEST = '7ee4c8e3d26f08fbd57e9c7a4789f42e143c0019ada30480a2c3b939f639074c';

describe('maintainer-attestation (ticket a946e48f)', () => {
  it('PARITY: the TS digest matches the .mjs implementation byte-for-byte for a fixed payload', () => {
    const payload = buildAttestationPayload({ policy: POLICY, pr: PR, args: ARGS, now: NOW });
    expect(attestationDigest(payload)).toBe(EXPECTED_DIGEST);
  });

  it('the payload carries every field the gate validates, with the digest last', () => {
    const payload = buildAttestationPayload({ policy: POLICY, pr: PR, args: ARGS, now: NOW });
    expect(payload).toMatchObject({
      schema_version: 1,
      head_sha: PR.head.sha,
      base_sha: PR.base.sha,
      pr: 58,
      verdict: 'pass',
      generated_at: NOW,
      author: { identity: 'lane:f9f9fed9', model: 'deepseek-flash' },
      reviewer: { identity: 'reviewer:reviewer-seat', model: 'glm-5.3', role: 'independent-reviewer' },
      checks_reviewed: POLICY.required_checks,
      findings: [{ severity: 'minor', summary: 'naming could be clearer', resolved: true }],
      tests: { fail_first: true, command: 'cd backend && npx jest src/modules/crossmodel/coding' },
      security_reviewed: false,
      security_paths_reviewed: [],
    });
    expect(Object.keys(payload)).toContain('digest');
    // The digest covers every field except itself (deleting it and re-hashing reproduces it).
    const clone = { ...payload } as Record<string, unknown>;
    delete clone.digest;
    expect(attestationDigest(clone as Record<string, unknown>)).toBe(payload.digest);
  });

  it('a fail verdict is carried through verbatim (the gate refuses to merge on it)', () => {
    const payload = buildAttestationPayload({ policy: POLICY, pr: PR, args: { ...ARGS, verdict: 'fail' }, now: NOW });
    expect(payload.verdict).toBe('fail');
    expect(payload.digest).not.toBe(EXPECTED_DIGEST);
  });

  it('canonicalJson sorts object keys and rejects undefined (the gate would share digests otherwise)', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson([-0, 0])).toBe('[0,0]');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(true)).toBe('true');
    expect(() => canonicalJson({ a: undefined })).toThrow('undefined value for key "a"');
    expect(() => canonicalJson(undefined)).toThrow('undefined is not representable');
    expect(() => canonicalJson(NaN)).toThrow('non-finite');
  });

  it('sha256 is utf8-hex (the gate computes the digest over the same bytes)', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('the comment is wrapped in the hidden markers the gate parses', () => {
    const payload = buildAttestationPayload({ policy: POLICY, pr: PR, args: ARGS, now: NOW });
    const comment = renderAttestationComment(payload, 'digby-maintainer-attestation');
    expect(comment).toContain('<!-- digby-maintainer-attestation:begin -->');
    expect(comment).toContain('<!-- digby-maintainer-attestation:end -->');
    expect(comment).toContain(JSON.stringify(payload, null, 2));
    expect(comment).toContain(`Independent review attestation for head \`${PR.head.sha}\``);
  });

  describe('validateAttestationArgs — the fail-fast checks (the gate re-validates on re-read)', () => {
    it('accepts a well-formed pass attestation', () => {
      expect(validateAttestationArgs(ARGS)).toBeNull();
    });
    it('refuses a missing/invalid verdict', () => {
      expect(validateAttestationArgs({ ...ARGS, verdict: 'maybe' })).toContain('verdict must be "pass" or "fail"');
      expect(validateAttestationArgs({ ...ARGS, verdict: undefined })).toContain('verdict must be');
    });
    it('refuses a placeholder reviewer model (unset is not a different model)', () => {
      for (const m of ['unset', 'unknown', 'n/a', 'none', '']) {
        expect(validateAttestationArgs({ ...ARGS, reviewer: { ...ARGS.reviewer, model: m } })).toContain('reviewer.model is required');
      }
    });
    it('refuses a placeholder author model', () => {
      expect(validateAttestationArgs({ ...ARGS, author: { ...ARGS.author, model: '' } })).toContain('author.model is required');
    });
    it('refuses reviewer model == author model (not an independent review)', () => {
      expect(validateAttestationArgs({ ...ARGS, reviewer: { ...ARGS.reviewer, model: 'deepseek-flash' } })).toContain('not an independent review');
    });
    it('refuses missing reviewer/author identity', () => {
      expect(validateAttestationArgs({ ...ARGS, reviewer: { ...ARGS.reviewer, identity: '' } })).toContain('reviewer.identity is required');
      expect(validateAttestationArgs({ ...ARGS, author: { ...ARGS.author, identity: '' } })).toContain('author.identity is required');
    });
    it('refuses reviewer identity == author identity', () => {
      expect(validateAttestationArgs({ ...ARGS, reviewer: { ...ARGS.reviewer, identity: 'lane:f9f9fed9' } })).toContain('must differ');
    });
    it('refuses a missing or malformed headSha but accepts a valid one (Major 3)', () => {
      expect(validateAttestationArgs({ ...ARGS, headSha: undefined })).toContain('headSha is required');
      expect(validateAttestationArgs({ ...ARGS, headSha: 'not-a-sha' })).toContain('commit sha');
      expect(validateAttestationArgs({ ...ARGS, headSha: 'a1b2c3d' })).toBeNull();
    });
    it('refuses non-object or invalid-severity findings (Major 4)', () => {
      expect(validateAttestationArgs({ ...ARGS, findings: ['plain string' as any] })).toContain('findings items must be objects');
      expect(validateAttestationArgs({ ...ARGS, findings: [{ severity: 'critical', summary: 'x' } as any] })).toContain('severity must be one of');
      expect(validateAttestationArgs({ ...ARGS, findings: [{ severity: 'minor', summary: '' }] })).toContain('non-empty summary');
      expect(validateAttestationArgs({ ...ARGS, findings: [{ severity: 'minor', summary: 'x', resolved: 'true' as any }] })).toContain('resolved must be a boolean');
    });
    it('normalizes mixed-case finding severity to lowercase in built payload', () => {
      const payload = buildAttestationPayload({
        policy: POLICY,
        pr: PR,
        args: { ...ARGS, findings: [{ severity: 'Blocker', summary: 'fix', resolved: true }] },
        now: NOW,
      });
      expect((payload.findings as any[])[0].severity).toBe('blocker');
    });
    it('validates tests object fields (fail_first boolean, command string)', () => {
      expect(validateAttestationArgs({ ...ARGS, tests: 'pytest' as any })).toContain('tests must be an object');
      expect(validateAttestationArgs({ ...ARGS, tests: { fail_first: 'true' as any } })).toContain('fail_first must be a boolean');
      expect(validateAttestationArgs({ ...ARGS, tests: { fail_first: true, command: 123 as any } })).toContain('command must be a string');
    });
    it('refuses a non-object attestation', () => {
      expect(validateAttestationArgs(null)).toContain('attestation is required');
      expect(validateAttestationArgs(undefined)).toContain('attestation is required');
    });
  });

  describe('semantic digest, transient reason parsing, and gate.mjs vocabulary parity', () => {
    it('attestationSemanticDigest ignores generated_at/digest and findings order, but changes when tests or security fields change', () => {
      const f1 = { severity: 'minor', summary: 'a', resolved: true };
      const f2 = { severity: 'note', summary: 'b', resolved: true };
      const p1 = buildAttestationPayload({ policy: POLICY, pr: PR, args: { ...ARGS, findings: [f1, f2] }, now: '2026-11-19T13:00:00.000Z' });
      const p2 = buildAttestationPayload({ policy: POLICY, pr: PR, args: { ...ARGS, findings: [f2, f1] }, now: '2026-11-19T14:30:00.000Z' });
      const pFixedTests = buildAttestationPayload({ policy: POLICY, pr: PR, args: { ...ARGS, tests: { fail_first: false } }, now: '2026-11-19T13:00:00.000Z' });
      const pSec = buildAttestationPayload({ policy: POLICY, pr: PR, args: { ...ARGS, security_reviewed: true }, now: '2026-11-19T13:00:00.000Z' });
      expect(attestationSemanticDigest(p1)).toBe(attestationSemanticDigest(p2));
      expect(attestationSemanticDigest(p1)).not.toBe(attestationSemanticDigest(pFixedTests));
      expect(attestationSemanticDigest(p1)).not.toBe(attestationSemanticDigest(pSec));
    });

    it('isTransientGateReason handles check_missing, multi-reason status descriptions, and fails closed on truncated/mixed reasons', () => {
      expect(isTransientGateReason('check_missing:backend · jest')).toBe(true);
      expect(isTransientGateReason('check_stale:backend · jest')).toBe(true);
      expect(isTransientGateReason('check_not_green:backend · jest=in_progress')).toBe(true);
      expect(isTransientGateReason('BLOCK — 2 reason(s): check_not_green:backend · jest=in_progress, check_missing:frontend · build')).toBe(true);
      expect(isTransientGateReason('BLOCK — 2 reason(s): check_not_green:backend · jest=in_progress, base_not_current')).toBe(false);
      expect(isTransientGateReason('BLOCK — 2 reason(s): check_not_green:backend · jest=in_progress…')).toBe(false);
      expect(isTransientGateReason('check_not_green:backend · jest=failure')).toBe(false);
      expect(extractReasonsFromStatusDescription('BLOCK — 2 reason(s): check_missing:a, check_not_green:b=queued')).toEqual([
        'check_missing:a',
        'check_not_green:b=queued',
      ]);
    });

    it('PARITY: every terminal reason code pushed in .github/maintainer/gate.mjs maps to non-retry advice in describeGateNextStep', () => {
      const gatePath = resolve(__dirname, '../../../../../.github/maintainer/gate.mjs');
      const src = readFileSync(gatePath, 'utf8');
      const codes = new Set<string>();
      for (const m of src.matchAll(/(?:reasons|problems)\.push\(\s*['"`]([a-z0-9_]+:?)/g)) {
        codes.add(m[1]);
      }
      expect(codes.size).toBeGreaterThanOrEqual(40);
      // Only genuinely transient codes may map to "retry merge_pull_request".
      const TRANSIENT_ALLOWLIST = new Set([
        'attestation_missing_for_head',
        'check_missing:',
        'check_stale:',
      ]);
      const unexpectedRetry: string[] = [];
      for (const code of codes) {
        if (TRANSIENT_ALLOWLIST.has(code)) continue;
        const sample = code === 'check_not_green:'
          ? 'check_not_green:backend · jest=failure'
          : code.endsWith(':')
            ? `${code}1`
            : code;
        const advice = describeGateNextStep([sample]);
        if (advice.includes('retry merge_pull_request')) {
          unexpectedRetry.push(code);
        }
      }
      expect(unexpectedRetry).toEqual([]);
    });

    it('SIGNATURE (2026-12-07): attestation_signature_* block reasons advise a signed attestation, never a blind retry', () => {
      // The rollout-gated missing-signature and fail-closed unconfigured-keys
      // classes: only the prod-side lane holds the signing key, so retrying the
      // merge cannot satisfy them.
      for (const code of ['attestation_signature_missing', 'attestation_keys_unconfigured']) {
        const advice = describeGateNextStep([code]);
        expect(advice).not.toContain('retry merge_pull_request');
        expect(advice).toContain('signed attestation');
      }
      // Present-but-wrong signatures: forgery or corruption, never transient.
      for (const code of [
        'attestation_signature_invalid',
        'attestation_signature_key_unknown',
        'attestation_signature_alg_unsupported',
        'attestation_signature_public_key_invalid',
        'attestation_signature_malformed:not_an_object',
      ]) {
        const advice = describeGateNextStep([code]);
        expect(advice).not.toContain('retry merge_pull_request');
      }
    });
  });
});
