/**
 * MAINTAINER ATTESTATION (ticket a946e48f, 2026-11-19) — the lane-facing way to
 * BIND an exact-head review attestation from the merge_pull_request tool.
 *
 * THE GAP THIS CLOSES. The repo's maintainer gate (`.github/maintainer/gate.mjs`,
 * driven by `docs/AUTONOMOUS_MAINTAINER.md`) refuses to merge a head without an
 * attestation: a fenced JSON payload posted as a PR comment, bound to the EXACT
 * head sha, from an allowed author, recording a reviewer whose MODEL differs from
 * the implementer's. The write path existed only as a shell script
 * (`scripts/maintainer/attest.mjs`) the lane had to discover and run by hand — so
 * a code-green PR on a fresh head deadlocked at the merge gate
 * (`attestation_missing_for_head`) while the refusal named no tool.
 *
 * THIS MODULE is the TypeScript half of that surface: it builds the SAME payload
 * the script builds, computes the SAME digest the gate validates, and renders the
 * SAME marker comment. The gate itself stays the only authority — it re-reads the
 * comment and re-validates every field (this module's pre-checks are fail-fast
 * conveniences, never a substitute for the gate's own verdict).
 *
 * PARITY IS PINNED BY A TEST: `maintainer-attestation.test.ts` computes a
 * digest for a fixed payload here and asserts it equals the digest the .mjs
 * implementation produces (hard-coded fixture). If either side changes the
 * canonicalization, the test fails — the gate would silently reject every payload
 * this module posts otherwise.
 */

import { createHash } from 'crypto';

/** Port of `.github/maintainer/gate.mjs` sha256 — utf8, hex. */
export function sha256(text: string): string {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Port of `.github/maintainer/gate.mjs` canonicalJson — stable JSON: object keys
 * sorted, arrays in order. `undefined` is REJECTED rather than coerced (JSON
 * cannot carry it; silently stringifying it would let two different payloads
 * share one digest). Numbers: -0 serializes as 0; non-finite is rejected.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) throw new Error('canonicalJson: undefined is not representable');
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    for (const k of keys) {
      if (obj[k] === undefined) {
        throw new Error(`canonicalJson: undefined value for key "${k}" (JSON cannot carry it)`);
      }
    }
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (typeof value === 'boolean') return JSON.stringify(value);
  return JSON.stringify(String(value));
}

/** Port of `scripts/maintainer/attest.mjs` buildPayload — the digest covers every field except itself. */
export function attestationDigest(payload: Record<string, unknown>): string {
  const clone: Record<string, unknown> = { ...payload };
  delete clone.digest;
  return sha256(canonicalJson(clone));
}

/** The reviewer models that never satisfy the independence requirement (policy.forbidden_reviewer_models). */
const FORBIDDEN_REVIEWER_MODELS = ['unset', 'unknown', 'n/a', 'none', ''];

export interface AttestationArgs {
  verdict?: unknown;
  reviewer?: { identity?: unknown; model?: unknown; role?: unknown } | null;
  author?: { identity?: unknown; model?: unknown } | null;
  findings?: unknown;
  tests?: unknown;
  security_reviewed?: unknown;
  security_paths_reviewed?: unknown;
  /** The head sha the review was performed against. When given and the PR's head has moved, the tool refuses — an attestation for a sha that is no longer the head would be dishonest. */
  headSha?: unknown;
}

/**
 * The fail-fast validation the merge tool runs BEFORE posting anything — the same
 * checks `scripts/maintainer/attest.mjs` main() enforces, so a lane never posts a
 * payload the gate is guaranteed to reject. The GATE remains the authority: it
 * re-validates the posted payload against the repo's own policy on re-read.
 *
 * @returns null when the args are usable, else the reason string.
 */
export function validateAttestationArgs(args: AttestationArgs | null | undefined): string | null {
  if (!args || typeof args !== 'object') return 'attestation is required (an object)';
  if (args.verdict !== 'pass' && args.verdict !== 'fail') {
    return 'attestation.verdict must be "pass" or "fail"';
  }
  const reviewerModel = args.reviewer && typeof args.reviewer === 'object' ? String(args.reviewer.model ?? '') : '';
  const authorModel = args.author && typeof args.author === 'object' ? String(args.author.model ?? '') : '';
  if (FORBIDDEN_REVIEWER_MODELS.includes(reviewerModel.toLowerCase())) {
    return 'attestation.reviewer.model is required and must name the model that performed the review';
  }
  if (FORBIDDEN_REVIEWER_MODELS.includes(authorModel.toLowerCase())) {
    return 'attestation.author.model is required and must name the model that implemented the change';
  }
  if (reviewerModel === authorModel) {
    return `refusing to attest: reviewer model ${reviewerModel} is the implementer model — that is not an independent review`;
  }
  const reviewerIdentity = args.reviewer && typeof args.reviewer === 'object' ? String(args.reviewer.identity ?? '') : '';
  if (!reviewerIdentity.trim()) {
    return 'attestation.reviewer.identity is required (who performed the review, e.g. "reviewer:<chat-id>")';
  }
  const authorIdentity = args.author && typeof args.author === 'object' ? String(args.author.identity ?? '') : '';
  if (!authorIdentity.trim()) {
    return 'attestation.author.identity is required (who implemented the change, e.g. "lane:<chat-id>")';
  }
  if (reviewerIdentity === authorIdentity) {
    return 'attestation.reviewer.identity must differ from attestation.author.identity';
  }
  if (args.headSha == null || !/^[0-9a-f]{7,40}$/.test(String(args.headSha).toLowerCase())) {
    return 'attestation.headSha is required and must be a commit sha (7-40 hex chars)';
  }
  if (args.findings != null) {
    if (!Array.isArray(args.findings)) return 'attestation.findings must be an array';
    const ALLOWED_SEVERITIES = new Set(['blocker', 'major', 'minor', 'note']);
    for (const f of args.findings) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) {
        return 'attestation.findings items must be objects ({severity, summary, resolved?})';
      }
      const sev = String((f as any).severity ?? '').toLowerCase();
      if (!ALLOWED_SEVERITIES.has(sev)) {
        return `attestation.findings severity must be one of blocker|major|minor|note (got "${sev || 'missing'}")`;
      }
      if (!String((f as any).summary ?? '').trim()) {
        return 'attestation.findings items require a non-empty summary';
      }
    }
  }
  return null;
}

export interface BuildPayloadInput {
  policy: {
    attestation?: { schema_version?: number } | null;
    required_checks?: string[] | null;
  };
  pr: { number: number; head: { sha: string }; base?: { sha?: string | null } | null };
  args: AttestationArgs;
  now: string;
}

/**
 * Port of `scripts/maintainer/attest.mjs` buildPayload: the canonical payload the
 * gate parses. `checks_reviewed` is the repo's OWN required_checks list — the gate
 * refuses a payload that does not name every required check
 * (`checks_not_reviewed`), so the tool must list them all.
 */
export function buildAttestationPayload(input: BuildPayloadInput): Record<string, unknown> {
  const { policy, pr, args, now } = input;
  const a = policy.attestation || {};
  const reviewer = (args.reviewer || {}) as Record<string, unknown>;
  const author = (args.author || {}) as Record<string, unknown>;
  const base: Record<string, unknown> = {
    schema_version: a.schema_version ?? 1,
    head_sha: pr.head.sha,
    base_sha: (pr.base && pr.base.sha) || null,
    pr: pr.number,
    verdict: args.verdict === 'pass' ? 'pass' : 'fail',
    generated_at: now,
    author: { identity: String(author.identity ?? ''), model: String(author.model ?? '') },
    reviewer: {
      identity: String(reviewer.identity ?? ''),
      model: String(reviewer.model ?? ''),
      role: String(reviewer.role ?? 'independent-reviewer'),
    },
    checks_reviewed: Array.isArray(policy.required_checks) ? policy.required_checks : [],
    findings: Array.isArray(args.findings) ? args.findings : [],
    tests: (args.tests && typeof args.tests === 'object' ? args.tests : { fail_first: false }) as unknown,
    security_reviewed: args.security_reviewed === true,
    security_paths_reviewed: Array.isArray(args.security_paths_reviewed) ? args.security_paths_reviewed : [],
  };
  return { ...base, digest: attestationDigest(base) };
}

/**
 * Port of `scripts/maintainer/attest.mjs` renderComment: the hidden-marker block
 * the gate's parseAttestations looks for. The markers make it render as prose for
 * a human and parse as data for the gate.
 */
export function renderAttestationComment(payload: Record<string, unknown>, marker: string): string {
  return [
    `<!-- ${marker}:begin -->`,
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    `<!-- ${marker}:end -->`,
    '',
    `Independent review attestation for head \`${payload.head_sha}\` — verdict **${payload.verdict}**.`,
    `Reviewer: \`${(payload.reviewer as Record<string, unknown> | undefined)?.model}\` via \`${(payload.reviewer as Record<string, unknown> | undefined)?.identity}\`; implementer: \`${(payload.author as Record<string, unknown> | undefined)?.model}\` via \`${(payload.author as Record<string, unknown> | undefined)?.identity}\`.`,
    `Digest \`${payload.digest}\` covers every field above, so any later edit to this block is detectable.`,
    '',
    '_Bound to this exact head SHA: a new commit invalidates it and requires a fresh review._',
  ].join('\n');
}
