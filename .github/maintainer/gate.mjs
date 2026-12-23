// The exact-head merge gate — pure, dependency-free decision logic.
//
// DESIGN RULE: this module NEVER touches the network and NEVER sees a checkout of
// the pull request's own code. Its inputs are GitHub API *metadata* (PR object,
// check runs, comments, changed files). That is what makes the gate safe to run
// from a workflow that holds a write-scoped token: there is no untrusted code on
// the machine to run.
//
// The decision is deterministic: same inputs => same verdict. Every blocking
// reason has a stable machine-readable code so a lane can act on it without
// parsing prose.

import { createHash, createPublicKey, verify as verifyEd25519 } from 'node:crypto';

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Stable JSON: object keys sorted, arrays in order.
 * `undefined` is REJECTED rather than coerced — JSON cannot carry it, so silently
 * stringifying it would let two different payloads share one digest.
 */
export function canonicalJson(value) {
  if (value === undefined) throw new Error('canonicalJson: undefined is not representable');
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    for (const k of keys) {
      if (value[k] === undefined) {
        throw new Error(`canonicalJson: undefined value for key "${k}" (JSON cannot carry it)`);
      }
    }
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: non-finite number');
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (typeof value === 'boolean') return JSON.stringify(value);
  return JSON.stringify(String(value));
}

/**
 * The canonical bytes an attestation's integrity (digest) and authenticity
 * (signature, 2026-12-07) both bind: the payload with the `digest` and
 * `signature` envelope fields removed. ONE core definition is what keeps the
 * two proofs independent — a tampered payload field breaks both, while a
 * tampered `signature.value` alone breaks only the signature.
 */
export function canonicalCoreOf(payload) {
  const clone = { ...payload };
  delete clone.digest;
  delete clone.signature;
  return canonicalJson(clone);
}

/** Digest of an attestation payload: everything except the digest and signature fields. */
export function digestOf(payload) {
  return sha256(canonicalCoreOf(payload));
}

/** Minimal glob: ** (any depth), * (one segment), ? (one char). No brace expansion. */
export function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('.+^$()[]{}|\\'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return new RegExp(out + '$');
}

export function matchesAnyPath(filename, globs = []) {
  const name = String(filename || '');
  return globs.some((g) => globToRegExp(g).test(name));
}

const HARD_CI_RE = /^\.github\/|^scripts\/maintainer\//;

function categoryOf(filename) {
  const f = String(filename || '');
  if (/(^|\/)package-lock\.json$/.test(f)) return 'deps';
  if (HARD_CI_RE.test(f)) return 'ci';
  if (/(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f)) return 'tests';
  if (/(^docs\/|\.mdx?$|^LICENSE|^CODE_OF_CONDUCT\.md$|^selfhost\.env\.example$|^README)/.test(f)) return 'docs';
  return 'source';
}

/**
 * Classify a PR's changed files.
 * `waivable` = every touched file is docs/tests/ci/lockfile, i.e. the change
 * cannot alter shipped behaviour and a fail-first behavioural test would be
 * meaningless. Derived from `policy.waivable_paths`, minus `policy.never_waivable_paths`
 * (the gate's own code can never be waived, however it is categorised).
 */
export function classifyFiles(files = [], policy = {}) {
  const waivableGlobs = policy.waivable_paths || [];
  const neverGlobs = policy.never_waivable_paths || [];
  const entries = files.map((f) => {
    const filename = typeof f === 'string' ? f : f.filename;
    const category = categoryOf(filename);
    const never = matchesAnyPath(filename, neverGlobs);
    const waivable =
      !never && (matchesAnyPath(filename, waivableGlobs) || category === 'docs' || category === 'tests' || category === 'deps');
    return { filename, category, waivable, never_waivable: never };
  });
  const securitySensitive = entries
    .filter((e) => matchesAnyPath(e.filename, policy.security_sensitive_paths || []))
    .map((e) => e.filename);
  // Paths whose diff the run's GITHUB_TOKEN can never MERGE (ticket 8eb3b4c7):
  // GitHub refuses an App installation token for merges that modify workflow files —
  // the `workflows` permission exists for PATs and Apps holding that grant, and it is
  // NOT a `permissions:` key a workflow can set on GITHUB_TOKEN. A pull request
  // touching these needs the arm-only MAINTAINER_MERGE_TOKEN; see mergeTokenPlan().
  const mergeTokenFiles = entries
    .filter((e) => matchesAnyPath(e.filename, policy.merge_token_paths || []))
    .map((e) => e.filename);
  const categories = [...new Set(entries.map((e) => e.category))].sort();
  const waivable = entries.length > 0 && entries.every((e) => e.waivable && !e.never_waivable);
  return { entries, securitySensitive, mergeTokenFiles, categories, waivable };
}

/** Extract fenced attestation payloads from PR comments, in comment order. */
export function parseAttestations(comments = [], marker = 'digby-maintainer-attestation') {
  const re = new RegExp(
    '<!--\\s*' + marker + ':begin\\s*-->([\\s\\S]*?)<!--\\s*' + marker + ':end\\s*-->',
    'g',
  );
  const found = [];
  for (const comment of comments) {
    const body = String((comment && comment.body) || '');
    let m;
    while ((m = re.exec(body)) !== null) {
      const inner = m[1];
      const fence = inner.match(/```json\s*\n([\s\S]*?)\n```/);
      const raw = (fence ? fence[1] : inner).trim();
      try {
        found.push({
          comment_id: comment.id,
          comment_author: (comment.user && comment.user.login) || null,
          created_at: comment.created_at || null,
          payload: JSON.parse(raw),
          parse_error: null,
        });
      } catch (err) {
        found.push({
          comment_id: comment.id,
          comment_author: (comment.user && comment.user.login) || null,
          created_at: comment.created_at || null,
          payload: null,
          parse_error: String((err && err.message) || err),
        });
      }
    }
  }
  return found;
}

function str(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Content digest of the PR's changed files, for the identity-bound approval's
 * exact-diff binding: sha256 over the canonical [{filename, blob sha, status}]
 * list, sorted by filename. The blob sha is GitHub's own content hash of the
 * file at the head — two different contents cannot share it — so a payload
 * carrying this digest is bound to the exact diff it approved. approve.mjs
 * computes the same digest from the same files API, so both sides agree without
 * sharing any secret.
 */
export function filesDigest(files = []) {
  const entries = files
    .map((f) => (typeof f === 'string' ? { filename: f, sha: null, status: null } : { filename: f.filename, sha: f.sha || null, status: f.status || null }))
    .map((e) => ({ filename: String(e.filename), sha: e.sha, status: e.status }))
    .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  return { digest: sha256(canonicalJson(entries)), entries };
}

/**
 * Identity-bound approval check runs on this head (checks arrive pre-filtered
 * to the head by the caller). Each carries a fenced JSON payload in
 * output.summary posted by approve.mjs.
 */
export function parseApprovals(checks = [], name = 'maintainer · identity-bound approval') {
  const found = [];
  for (const run of checks || []) {
    if (!run || run.name !== name) continue;
    const body = String((run.output && run.output.summary) || '');
    const fence = body.match(/```json\s*\n(\{[\s\S]*?\})\n```/);
    let payload = null;
    let parse_error = null;
    if (fence) {
      try {
        payload = JSON.parse(fence[1]);
      } catch (err) {
        parse_error = String((err && err.message) || err);
      }
    } else {
      parse_error = 'no_json_fence_in_summary';
    }
    found.push({ run, payload, parse_error });
  }
  return found;
}

/**
 * Fail-closed validation of one identity-bound approval against the gate
 * context. An approval is VALID only when EVERY binding holds:
 *
 *   identity — the check run was authored by the GitHub App named in
 *     policy.approval.app_slug. Only that App's installation token can create
 *     such a check run: the run's `app` is server-set by GitHub from the token
 *     that created it. A run created any other way — the run token of an
 *     ordinary workflow (the github-actions App, a different slug), or a token
 *     whose run carries no app at all — fails the identity check. The App's
 *     private key never enters this repository — it lives in a PROTECTED environment
 *     (or only on the owner's machine), so the authoring lane cannot mint its
 *     token. THIS is the authenticity boundary the free-text attestation
 *     cannot provide.
 *   exact head — payload.head_sha === pr.head.sha AND the check run itself is
 *     on that head (a moved head invalidates the approval).
 *   exact base — payload.base_sha === the current main head (when known): an
 *     approval of yesterday's prospective merge result is not an approval of
 *     today's.
 *   exact diff — payload.files_digest === filesDigest(files).digest (the
 *     payload described different content: forged, edited, or the files list
 *     is incomplete).
 *   recency/verdict — within policy.approval.max_age_hours and verdict 'pass'.
 *
 * @returns {string[]} problems — empty means the approval is valid.
 */
export function validateApproval({ run, payload, parse_error }, ctx) {
  const { pr, policy, nowMs, mainHead = null, filesDigest: digest } = ctx;
  const a = (policy && policy.approval) || {};
  const problems = [];

  const appSlug = run && run.app && run.app.slug ? String(run.app.slug) : null;
  // Fail CLOSED on an unconfigured policy (adversarial review M3, 2026-11-22):
  // policy.json is DATA — an approval policy without app_slug must never mean
  // "any app is trusted", and the base binding below must never silently
  // degrade to best-effort when the caller has no main head.
  if (!a.app_slug) problems.push('approval_app_slug_unconfigured');
  if (!appSlug) problems.push('approval_not_app_authored');
  else if (appSlug !== a.app_slug) problems.push('approval_wrong_app:' + appSlug);

  if (!run || run.status !== 'completed' || run.conclusion !== 'success') {
    problems.push('approval_not_success:' + ((run && (run.conclusion || run.status)) || 'missing'));
  }
  if (run && run.head_sha !== pr.head.sha) problems.push('approval_check_not_on_head');
  // Context-level binding (does not depend on the payload): without the
  // current main head there is nothing to compare base_sha against — an
  // approval of an unknown base is an approval of an unknown merge result
  // (review M3). Checked BEFORE the payload parse so a missing payload cannot
  // mask an unbound base.
  if (!mainHead) problems.push('approval_base_unbound');

  if (parse_error || !payload) {
    problems.push(parse_error ? 'approval_payload_unparseable:' + parse_error.slice(0, 80) : 'approval_payload_missing');
    return problems;
  }

  if (payload.schema_version !== (a.schema_version || 1)) problems.push('approval_schema_version_mismatch');
  if (payload.pr !== pr.number) problems.push('approval_wrong_pr');
  if (payload.head_sha !== pr.head.sha) problems.push('approval_head_moved');
  if (payload.base_sha !== mainHead) problems.push('approval_base_moved');
  if (digest && payload.files_digest !== digest) problems.push('approval_files_digest_mismatch');
  if (payload.verdict !== 'pass') problems.push('approval_verdict_not_pass');

  const at = Date.parse(payload.generated_at || '');
  if (!Number.isFinite(at)) problems.push('approval_generated_at_invalid');
  else if (nowMs - at > (a.max_age_hours || 72) * 3600 * 1000) problems.push('approval_expired');
  else if (at - nowMs > 15 * 60 * 1000) problems.push('approval_generated_at_in_future');

  return problems;
}

/** Newest-first by created_at, with comment id as a stable tiebreak. */
function newestFirst(a, b) {
  const ta = Date.parse(a.created_at || '') || 0;
  const tb = Date.parse(b.created_at || '') || 0;
  if (tb !== ta) return tb - ta;
  return Number(b.comment_id || 0) - Number(a.comment_id || 0);
}

/**
 * AUTHENTICITY of an attestation (2026-12-07 hardening): an Ed25519 detached
 * signature over the canonical core — the same bytes the digest covers —
 * verified against PUBLIC keys pinned in policy.attestation.verification_keys.
 *
 * WHY (the incident this closes): PRs #182/#183 (selfhost Waves 2/3) merged
 * ~25-32 minutes after open on exact-head attestations posted from the FORK
 * side under the shared maintainer account, with self-declared author/reviewer
 * identity strings, while the prod-side reviewer lane was still mid-review.
 * Every textual control passes that shape: the comment author is the one
 * allowed login, the reviewer MODEL is caller-supplied free text, and the
 * digest is an unkeyed hash the poster recomputes at will (the honesty note in
 * validateAttestation says exactly this). The one thing the fork cannot mint
 * is a signature by a private key that exists ONLY in prod Digby's encrypted
 * coding credentials — a PUBLIC verification key pinned here is not a secret
 * and carries no production credential into this repository.
 *
 * ROLLOUT (staged, deliberate): policy.attestation.require_signed_attestation
 * starts FALSE — signature status is recorded in the evidence (shadow) and
 * ordinary unsigned attestations keep passing, so the fork's PR flow and every
 * in-flight PR are untouched. Enforcement flips on ONLY after the prod-side
 * reviewer lane has proven it can mint a valid signed attestation end-to-end;
 * from that moment an unsigned attestation blocks with
 * `attestation_signature_missing` and a fork-side PR simply WAITS for the
 * prod lane's attestation instead of self-merging.
 *
 * Problem classes, by design:
 *   `attestation_keys_unconfigured` — enforcement ON with no verification keys
 *     in policy. policy.json is DATA: a flag without keys must never mean
 *     "skip the check" (the same fail-closed shape as
 *     approval_app_slug_unconfigured).
 *   `attestation_signature_missing` — enforcement ON, no signature block. The
 *     only rollout-gated problem: absent while require_signed_attestation is
 *     false.
 *   `attestation_signature_malformed:*` / `attestation_signature_key_unknown` /
 *   `attestation_signature_alg_unsupported` / `attestation_signature_invalid` /
 *   `attestation_signature_public_key_invalid` — a signature is PRESENT but
 *     wrong. These block regardless of the enforcement flag: a present-but-bad
 *     signature is forgery or corruption, never a rollout state.
 *
 * @returns {{problems: string[], status: {required: boolean, present: boolean, valid: boolean, key_id: string|null, alg: string|null}}}
 */
export function verifyAttestationSignature(payload, policy) {
  const a = (policy && policy.attestation) || {};
  const keys = Array.isArray(a.verification_keys) ? a.verification_keys : [];
  const required = a.require_signed_attestation === true;
  const problems = [];
  const status = { required, present: false, valid: false, key_id: null, alg: null };
  const sig = payload ? payload.signature : null;

  // Fail closed on the configuration itself, whatever the payload says.
  if (required && keys.length === 0) problems.push('attestation_keys_unconfigured');

  if (sig === null || sig === undefined) {
    if (required) problems.push('attestation_signature_missing');
    return { problems, status };
  }
  status.present = true;
  if (typeof sig !== 'object' || Array.isArray(sig)) {
    problems.push('attestation_signature_malformed:not_an_object');
    return { problems, status };
  }

  status.key_id = str(sig.key_id) ? String(sig.key_id) : null;
  status.alg = str(sig.alg) ? String(sig.alg) : null;
  if (!status.key_id) {
    problems.push('attestation_signature_malformed:key_id');
    return { problems, status };
  }
  const key = keys.find((k) => k && String(k.key_id) === status.key_id);
  if (!key) {
    problems.push('attestation_signature_key_unknown');
    return { problems, status };
  }
  if (String(sig.alg) !== 'ed25519' || String(key.alg || 'ed25519') !== 'ed25519') {
    problems.push('attestation_signature_alg_unsupported');
    return { problems, status };
  }
  if (!str(sig.value)) {
    problems.push('attestation_signature_malformed:value');
    return { problems, status };
  }

  const keyObject = publicKeyObject(key);
  if (!keyObject) {
    problems.push('attestation_signature_public_key_invalid');
    return { problems, status };
  }
  const data = Buffer.from(canonicalCoreOf(payload), 'utf8');
  let ok = false;
  try {
    ok = verifyEd25519(null, data, keyObject, Buffer.from(String(sig.value), 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) {
    problems.push('attestation_signature_invalid');
    return { problems, status };
  }
  status.valid = true;
  return { problems, status };
}

/** A policy verification key -> a node:crypto key object, or null when unparseable. */
function publicKeyObject(key) {
  try {
    const material = String(key.public_key || '').trim();
    if (!material) return null;
    if (material.startsWith('-----')) {
      const pem = material.includes('\\n') ? material.replace(/\\n/g, '\n') : material;
      return createPublicKey({ key: pem, format: 'pem' });
    }
    return createPublicKey({ key: Buffer.from(material, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/** Schema + semantic validation of one attestation payload against the gate context. */
export function validateAttestation(payload, ctx) {
  const { pr, policy, nowMs, securitySensitive = [], waivable = false, requiredChecks = [] } = ctx;
  const a = policy.attestation || {};
  const problems = [];
  const p = payload || {};

  if (p.schema_version !== a.schema_version) problems.push('schema_version_mismatch');
  if (p.head_sha !== pr.head.sha) problems.push('attestation_not_bound_to_head');
  // An attestation is only about the PR it was posted on. A payload naming a
  // different PR is either a copy-paste or an attempt to reuse a strong
  // attestation from elsewhere; neither is acceptable.
  if (p.pr !== undefined && p.pr !== pr.number) problems.push('attestation_wrong_pr');
  if (p.verdict !== 'pass') problems.push('verdict_not_pass');

  const reviewer = p.reviewer || {};
  const author = p.author || {};
  if (!str(reviewer.identity)) problems.push('reviewer_identity_missing');
  if (!str(reviewer.model)) problems.push('reviewer_model_missing');
  if (!str(reviewer.role)) problems.push('reviewer_role_missing');
  if (!str(author.identity)) problems.push('author_identity_missing');

  // Placeholder values must never satisfy the independence check: a reviewer
  // model of "unset" is not a different model, it is a missing one.
  const forbidden = (a.forbidden_reviewer_models || []).map((m) => String(m).toLowerCase());
  if (forbidden.includes(String(reviewer.model || '').toLowerCase())) problems.push('reviewer_model_placeholder');
  if (forbidden.includes(String(author.model || '').toLowerCase())) problems.push('author_model_placeholder');

  if (a.require_distinct_reviewer_model && str(reviewer.model) && reviewer.model === author.model) {
    problems.push('reviewer_model_equals_author_model');
  }
  if (a.require_distinct_identity && str(reviewer.identity) && reviewer.identity === pr.user.login) {
    problems.push('reviewer_identity_equals_pr_author');
  }
  if (str(reviewer.identity) && str(author.identity) && reviewer.identity === author.identity) {
    problems.push('reviewer_identity_equals_implementer');
  }

  const generatedMs = Date.parse(p.generated_at || '');
  if (!Number.isFinite(generatedMs)) problems.push('generated_at_invalid');
  else if (nowMs - generatedMs > (a.max_age_hours || 72) * 3600 * 1000) problems.push('attestation_expired');
  else if (generatedMs - nowMs > 15 * 60 * 1000) problems.push('generated_at_in_future');

  // HONESTY NOTE: the digest detects accidental or hand edits. It is an unkeyed
  // hash over public data, so anyone who rewrites the payload can recompute it.
  // The real control is WHO posted the comment (checked in evaluate()) plus the
  // reviewer identity record. The digest is integrity, not authenticity.
  if (str(p.digest) && p.digest !== digestOf(p)) problems.push('digest_mismatch');
  if (!str(p.digest)) problems.push('digest_missing');

  // AUTHENTICITY (2026-12-07): the honesty note above is the exact limit PRs
  // #182/#183 reached live — a fork-side poster under the shared maintainer
  // login recomputes the digest as easily as it writes the reviewer model. The
  // Ed25519 signature layer is the bound the fork cannot mint; see
  // verifyAttestationSignature for the problem classes and the staged rollout.
  problems.push(...verifyAttestationSignature(p, policy).problems);

  if (!Array.isArray(p.checks_reviewed)) {
    problems.push('checks_reviewed_missing');
  } else {
    const missing = requiredChecks.filter((name) => !p.checks_reviewed.includes(name));
    if (missing.length > 0) problems.push('checks_not_reviewed:' + missing.join('|'));
  }

  if (!Array.isArray(p.findings)) {
    problems.push('findings_missing');
  } else {
    const blocking = p.findings.filter(
      (f) => f && (a.blocking_severities || ['blocker', 'major']).includes(f.severity) && f.resolved !== true,
    );
    if (blocking.length > 0) problems.push('open_blocking_findings:' + blocking.length);
    const bad = p.findings.filter((f) => !f || !(a.allowed_severities || []).includes(f.severity));
    if (bad.length > 0) problems.push('finding_severity_invalid');
  }

  if (securitySensitive.length > 0) {
    if (p.security_reviewed !== true) problems.push('security_review_missing');
    if (Array.isArray(p.security_paths_reviewed)) {
      const missed = securitySensitive.filter((f) => !p.security_paths_reviewed.includes(f));
      if (missed.length > 0) problems.push('security_paths_not_reviewed:' + missed.length);
    } else {
      problems.push('security_paths_reviewed_missing');
    }
  }

  const tests = p.tests || {};
  if (!waivable) {
    if (tests.fail_first !== true) problems.push('no_fail_first_test');
    if (typeof tests.command !== 'string' || tests.command.trim() === '') problems.push('test_command_missing');
  } else if (tests.fail_first !== true) {
    if (!str(tests.waiver_reason)) problems.push('waiver_reason_missing');
  }

  return problems;
}

/**
 * One required check, on this head, newest run wins.
 *
 * GitHub returns check runs NEWEST FIRST, so taking the last element would read
 * the OLDEST run of a re-run job — a green that has since gone red. We sort
 * explicitly instead of trusting the order.
 */
export function checkVerdictFor(name, checks, headSha) {
  const onHead = (checks || []).filter((c) => c && c.name === name && c.head_sha === headSha);
  if (onHead.length === 0) {
    const anyName = (checks || []).some((c) => c && c.name === name);
    return { verdict: anyName ? 'stale' : 'missing', run: null };
  }
  const sorted = [...onHead].sort((a, b) => {
    const ta = Date.parse(a.completed_at || a.started_at || '') || 0;
    const tb = Date.parse(b.completed_at || b.started_at || '') || 0;
    if (tb !== ta) return tb - ta;
    return Number(b.id || 0) - Number(a.id || 0);
  });
  const latest = sorted[0];
  const ok = latest.status === 'completed' && latest.conclusion === 'success';
  return {
    verdict: latest.status === 'completed' ? latest.conclusion : latest.status,
    ok,
    run: latest,
  };
}

function checkVerdict(checks, pr, requiredChecks) {
  const reasons = [];
  const perCheck = {};
  const runIds = {};
  for (const name of requiredChecks) {
    const { verdict, ok, run } = checkVerdictFor(name, checks, pr.head.sha);
    perCheck[name] = verdict;
    if (run) runIds[name] = run.id;
    if (verdict === 'missing') reasons.push('check_missing:' + name);
    else if (verdict === 'stale') reasons.push('check_stale:' + name);
    else if (!ok) reasons.push('check_not_green:' + name + '=' + verdict);
  }
  return { reasons, perCheck, runIds };
}

/**
 * The gate decision.
 *
 * @returns {{decision:'pass'|'block', reasons:string[], notes:string[],
 *            evidence:object, eligible_for_auto_merge:boolean}}
 */
export function evaluate({
  pr,
  checks = [],
  comments = [],
  files = [],
  policy,
  now = new Date().toISOString(),
  mainHead = null,
  mergeBase = null,
  behindBy = null,
  hasMergeToken = false,
  filesMeta = null,
}) {
  if (!pr || !pr.head || !pr.head.sha) throw new Error('evaluate: pr.head.sha is required');
  if (!policy) throw new Error('evaluate: policy is required');

  const nowMs = Date.parse(now);
  const a = policy.attestation || {};
  const requiredChecks = policy.required_checks || [];
  const cls = classifyFiles(files, policy);
  const reasons = [];
  const notes = [];
  const evidence = {
    gate_version: policy.schema_version,
    head_sha: pr.head.sha,
    base_ref: (pr.base && pr.base.ref) || null,
    pr_number: pr.number,
    author: (pr.user && pr.user.login) || null,
    required_checks: requiredChecks,
    changed_files: cls.entries.length,
    categories: cls.categories,
    security_sensitive_paths: cls.securitySensitive,
    merge_token_paths_touched: cls.mergeTokenFiles,
    waivable: cls.waivable,
    generated_at: now,
  };
  if (filesMeta) {
    evidence.changed_files_meta = {
      source: filesMeta.source || null,
      complete: filesMeta.complete !== false,
      ...(filesMeta.reason ? { reason: filesMeta.reason } : {}),
    };
  }

  // 1. Legacy window. A FINITE list of pull request NUMBERS that were already open
  //    when this gate landed; their own binding wave rule governs them. A PR number
  //    is unique and immutable, so an entry can only ever mean that one pull
  //    request, and it stops mattering once it closes.
  //
  //    There is deliberately NO date-based exemption. One was tried and removed: a
  //    fixed cutoff instant silently exempts every PR opened before it (including
  //    the pull request that introduced this gate) and, worse, keeps re-exempting
  //    every FUTURE head pushed to those branches — a permanent hole for a
  //    brand-new unreviewed commit. An explicit list cannot do that.
  //
  //    A legacy PR is never BLOCKED and never auto-merged: it takes the pre-gate
  //    path exactly as before. gate-run.mjs also skips label reconciliation, so
  //    the pipeline never mutates someone else's pull request.
  const legacyList = Array.isArray(a.legacy_prs) ? a.legacy_prs : [];
  if (legacyList.includes(pr.number)) {
    notes.push('legacy_pr_exempt');
    notes.push('legacy_by_explicit_list');
    evidence.legacy = true;
    evidence.legacy_prs = legacyList;
    return { decision: 'pass', reasons, notes, evidence, eligible_for_auto_merge: false };
  }

  // 2. Shape of the PR.
  if (pr.state && pr.state !== 'open') reasons.push('pr_not_open:' + pr.state);
  if (pr.draft === true) reasons.push('pr_is_draft');
  if (pr.base && pr.base.ref !== policy.default_branch) reasons.push('base_not_default_branch:' + pr.base.ref);
  if (cls.securitySensitive.length > 0) notes.push('security_sensitive_paths_touched');
  if (cls.mergeTokenFiles.length > 0) notes.push('merge_token_paths_touched');

  // 2b. BASE CURRENCY (2026-11-22 hardening — the documented strict:false gap in
  //     docs/AUTONOMOUS_MAINTAINER.md §6 "Branch protection"). Before this, the
  //     gate proved the four required checks were green ON THE HEAD but never
  //     proved anything about WHERE MAIN WAS: a PR based on last week's main,
  //     tested against last week's main, could merge onto today's main having
  //     never run a single test of the content that actually lands.
  //
  //     The enforceable repo-side rule, compatible with the exact-head
  //     sha-pinned squash: the merge-base of head and main must EQUAL the current
  //     main head. Then the head already contains all of main, so the squash
  //     result's tree IS the head's own tree — the very tree the green required
  //     checks tested — and postmerge.mjs's tree(merge)===tree(head) proof holds
  //     by construction instead of by luck. Anything else (behind, diverged) is
  //     `base_not_current`: update the branch, let CI re-run on the new head,
  //     re-attest. mainHead is OPTIONAL here only because evaluate() is a pure
  //     function that cannot fetch; the ONE networked caller (gate-run.mjs
  //     buildVerdict) supplies it or FAILS LOUD (exit 2) — and a policy that sets
  //     require_current_base:true without being given mainHead blocks rather
  //     than guessing (`base_currency_unverified`).
  const requireCurrentBase = policy.require_current_base === true;
  if (mainHead) {
    const current = mergeBase === mainHead;
    evidence.base = { main_head: mainHead, merge_base: mergeBase, behind_by: behindBy, current };
    if (!current) {
      if (requireCurrentBase) {
        reasons.push('base_not_current');
        notes.push('base_not_current:update_branch_rerun_ci_retest');
      } else {
        notes.push('base_not_current_not_enforced');
      }
    }
  } else if (requireCurrentBase) {
    reasons.push('base_currency_unverified');
  } else {
    notes.push('base_currency_not_evaluated');
  }

  // 3. Truncation guard: a PARTIAL changed-file list would silently drop a
  //    security-sensitive file — and with it the security review requirement. The
  //    PR object carries the true count for free, and a caller that could not
  //    prove completeness (scripts/maintainer/gh.mjs getFiles -> truncated) also
  //    feeds a count above the entries here, so the gate blocks either way. For a
  //    PR over GitHub's 3,000-file files-API cap, getFiles completes the list from
  //    the git trees API (metadata only) and the count no longer exceeds the list.
  if (typeof pr.changed_files === 'number' && pr.changed_files > cls.entries.length) {
    reasons.push(`changed_files_truncated:${cls.entries.length}/${pr.changed_files}`);
  }

  // 4. Required CI on the exact head.
  const checksResult = checkVerdict(checks, pr, requiredChecks);
  reasons.push(...checksResult.reasons);
  evidence.checks = checksResult.perCheck;
  evidence.check_run_ids = checksResult.runIds;

  // 5. The attestation, bound to this exact head AND posted by an authorised identity.
  const parsed = parseAttestations(comments, a.marker);
  const forHead = parsed.filter((p) => p.payload && p.payload.head_sha === pr.head.sha);
  const otherHeads = parsed.filter((p) => p.payload && p.payload.head_sha !== pr.head.sha);
  if (otherHeads.length > 0) notes.push('attestations_for_other_heads_ignored:' + otherHeads.length);

  if (forHead.length === 0) {
    const malformed = parsed.filter((p) => p.parse_error);
    if (malformed.length > 0) reasons.push('attestation_unparseable');
    reasons.push('attestation_missing_for_head');
  } else {
    const allowedAuthors = (a.allowed_attestation_authors || []).map((x) => String(x).toLowerCase());
    // WHO may post an attestation. Two separate concerns, deliberately separated:
    //
    //   (i)  An attestation from an arbitrary commenter must never count — anyone
    //        who can comment could otherwise post themselves a "pass" and merge.
    //        So the comment author must be an authorised maintainer identity.
    //   (ii) Whether that maintainer may be the PR AUTHOR is a different question,
    //        and on this repository the honest answer is yes: there is exactly ONE
    //        account with write access, so a "commenter must differ from the PR
    //        author" rule would make the pipeline impossible and push work around
    //        it. Independence is therefore enforced at the REVIEWER MODEL level
    //        (a different model reviewed it) and recorded in the payload — not
    //        faked by an identity check that cannot hold here.
    //
    //        When the repository gains a second maintainer, set
    //        `require_distinct_identity: true` and this becomes a real check.
    const trusted = allowedAuthors.length
      ? forHead.filter((p) => allowedAuthors.includes(String(p.comment_author || '').toLowerCase()))
      : [];

    const untrusted = forHead.filter((p) => !trusted.includes(p));
    if (untrusted.length > 0) notes.push('untrusted_attestations_ignored:' + untrusted.length);
    if (trusted.length === 0) reasons.push('attestation_author_not_authorised');

    // Visible, not silent: when the attestation was posted by the same account that
    // opened the PR, say so in the evidence so the residual risk is on the record.
    if (trusted.some((p) => String(p.comment_author || '').toLowerCase() === String((pr.user && pr.user.login) || '').toLowerCase())) {
      notes.push('attestation_posted_by_pr_author_identity_model_separation_governs');
    }

    // A FAIL on this head is sticky: a lone "pass" comment cannot erase a
    // reviewer's block. This is scoped to the CURRENT head, so fixing the code
    // produces a new head with a clean slate — the block is cleared by repairing
    // the work, never by out-commenting it.
    const anyFail = forHead.find((p) => p.payload && p.payload.verdict !== 'pass');
    if (anyFail) reasons.push('attestation_fail_on_record');

    const newest = [...trusted].sort(newestFirst)[0];
    if (newest) {
      const problems = validateAttestation(newest.payload, {
        pr,
        policy,
        nowMs,
        securitySensitive: cls.securitySensitive,
        waivable: cls.waivable,
        requiredChecks,
      });
      reasons.push(...problems);
      evidence.attestation = {
        comment_id: newest.comment_id,
        comment_author: newest.comment_author,
        verdict: newest.payload.verdict,
        reviewer: newest.payload.reviewer || null,
        author: newest.payload.author || null,
        generated_at: newest.payload.generated_at,
        digest: newest.payload.digest || null,
        problems,
      };
      // Signature status is on EVERY verdict while the rollout is staged, so
      // the flip moment is observable on the evidence rather than inferred.
      const sigCheck = verifyAttestationSignature(newest.payload, policy);
      evidence.attestation.signature = sigCheck.status;
      // Shadow-mode visibility: keys pinned, enforcement still off, no
      // signature on the newest trusted attestation — this PR would block the
      // moment the flag flips. Say so in notes (not reasons — stage 1 keeps
      // the fork flow green by design).
      if (
        !sigCheck.status.required &&
        !sigCheck.status.present &&
        Array.isArray(a.verification_keys) &&
        a.verification_keys.length > 0
      ) {
        notes.push('attestation_signature_pending_enforcement');
      }
    }
    evidence.independence = (a.require_distinct_identity ? 'identity' : 'model') + '-level';
  }

  // 5b. IDENTITY-BOUND APPROVAL for security-sensitive changes (2026-11-22
  //     hardening). The comment attestation's honesty note above is the limit of
  //     what it can prove: with ONE maintainer account, the attestation author is
  //     structurally the PR author, and reviewer/author MODEL strings are
  //     caller-supplied free text — different strings do not prove a different
  //     reviewer ran. What DOES bind identity on GitHub is a CHECK RUN authored
  //     by a dedicated GitHub App (see validateApproval): only that App's token
  //     can create it, and its private key is deliberately out of this
  //     repository's reach. For PRs touching security-sensitive paths such an
  //     approval — bound to the exact head, the exact base and the exact diff —
  //     is the authenticity boundary for this class; the comment attestation
  //     stays as the structured-findings record.
  //
  //     2026-11-24 (todo 4ccb3354, Fleet disposition on the PR #154 landing):
  //     the candidates are now computed for EVERY security-sensitive PR, not
  //     only under the strict flag, because the FAIL-CLOSED guard below must
  //     see whether ANY approval channel exists. The soft-launch flag may
  //     defer the App-check REQUIREMENT; it may never let this class merge
  //     with NO approval channel configured at all.
  const approvalPolicy = policy.approval || null;
  if (approvalPolicy && cls.securitySensitive.length > 0) {
    const approvalRequired = approvalPolicy.required_for_security_sensitive === true;
    const digestInfo = filesDigest(files);
    // Incomplete file metadata (no blob shas) cannot verify the diff binding:
    // fail closed rather than approve an unbound payload.
    const metadataComplete = digestInfo.entries.every((e) => e.sha);
    const candidates = parseApprovals(checks, approvalPolicy.check_name || 'maintainer · identity-bound approval');
    const validated = candidates.map((c) => ({
      check_run_id: c.run && c.run.id,
      app: c.run && c.run.app ? c.run.app.slug : null,
      problems: metadataComplete
        ? validateApproval(c, { pr, policy, nowMs, mainHead, filesDigest: digestInfo.digest })
        : [...validateApproval(c, { pr, policy, nowMs, mainHead, filesDigest: null }), 'approval_files_metadata_incomplete'],
    }));
    const valid = validated.filter((v) => v.problems.length === 0);
    evidence.identity_bound_approval = {
      required: approvalRequired,
      files_digest: digestInfo.digest,
      files_metadata_complete: metadataComplete,
      candidates: validated,
      verified: valid.length > 0,
      merge_token_configured: hasMergeToken === true,
    };
    if (approvalRequired) {
      if (valid.length === 0) {
        const newest = validated[validated.length - 1];
        if (validated.length === 0) {
          reasons.push('identity_bound_approval_missing');
          notes.push('identity_bound_approval:run_scripts/maintainer/approve.mjs_or_dispatch_maintainer-approve');
        } else {
          reasons.push('identity_bound_approval_invalid');
          reasons.push(...newest.problems);
        }
      } else {
        notes.push('identity_bound_approval_verified');
        // A verified App approval — not a model-name string — is what independence
        // means on this class now.
        evidence.independence = 'app-check';
      }
    } else if (valid.length === 0 && hasMergeToken !== true) {
      // FAIL-CLOSED for the security-sensitive class (2026-11-24, todo 4ccb3354 —
      // Fleet disposition on the PR #154 landing). PR #154 — a workflow-file +
      // gate-policy diff whose only approval evidence was a self-posted comment
      // attestation under the single maintainer identity — was auto-merged by
      // this gate on the run token alone: the soft-launch flag skipped this
      // block entirely, the digby-maintainer-approver App was never installed
      // (no check run on the head carried its identity) and MAINTAINER_MERGE_TOKEN
      // was unset. That flag is POLICY DATA in this repository, so it can never
      // be what keeps this class safe: a future PR could hold it off — or flip
      // it back off after the owner turns it on — and self-serve its approval
      // away. This guard is CODE, not policy. A security-sensitive PR (the
      // predicate is policy.security_sensitive_paths: workflow files, this
      // gate's own code and policy, auth/secret/credential/tenant/crypto
      // paths, prisma, server.ts, the gitleaks config, compose files and the
      // deploy/publish trees) may reach PASS only when at least one REAL
      // approval prerequisite exists:
      //
      //   * a VERIFIED identity-bound App approval above, or
      //   * the owner-minted MAINTAINER_MERGE_TOKEN (an owner console action
      //     by construction — the run token is NOT one).
      //
      // Neither present -> approval_prerequisites_unconfigured: decision BLOCK,
      // the red required attestation check blocks the merge for every writer
      // (admins included — enforce_admins is on), and enableAutoMerge performs
      // no merge PUT at all. The plainly NON-sensitive class is untouched:
      // nothing in this guard applies outside security_sensitive_paths, so
      // the ordinary class keeps its fail-open exactly as before.
      reasons.push('approval_prerequisites_unconfigured');
      notes.push('approval_prerequisites:install_digby-maintainer-approver_app_or_set_MAINTAINER_MERGE_TOKEN_secret');
    } else if (valid.length > 0) {
      notes.push('identity_bound_approval_verified');
      // A verified App approval — not a model-name string — is what independence
      // means on this class now.
      evidence.independence = 'app-check';
    } else {
      // Soft-launch with the owner-minted merge token configured and no App
      // approval: the gate may land this PR — the PUT carries the
      // MAINTAINER_MERGE_TOKEN only when the diff ALSO touches
      // policy.merge_token_paths (the workflow-file class, ticket 8eb3b4c7
      // routing); a non-workflow sensitive PR is PUT on the ordinary run token.
      // Either way the prerequisite is an owner action by construction (minting
      // the secret). Recorded so the channel actually governing this class is
      // on the evidence, not inferred.
      notes.push('approval_prerequisites:merge_token_configured');
    }
  }

  const unique = [...new Set(reasons)];
  return {
    decision: unique.length === 0 ? 'pass' : 'block',
    reasons: unique,
    notes,
    evidence,
    eligible_for_auto_merge: unique.length === 0,
  };
}

/**
 * What to do with GitHub's native auto-merge for this verdict: 'enable', 'disable' or
 * 'skip'. The vocabulary is historical (ticket d25b3e87): 'enable' no longer arms
 * native auto-merge — it means "run the merge arm step", which refuses native
 * auto-merge on every class and lands the attested sha-pinned merge
 * (gate-run.mjs → enableAutoMerge, whose name is historical the same way, like
 * the workflow's --enable-auto-merge flag).
 *
 * WHY A PURE FUNCTION. Native auto-merge is a STANDING instruction: once armed, GitHub
 * merges as soon as the required checks are green, without re-consulting this gate. So
 * "do nothing" on a BLOCK is a defect — an auto-merge armed by an earlier PASS would
 * survive a later commit the gate rejected. Since 2026-11-20 the attestation check is
 * a REQUIRED context on `main` (docs/AUTONOMOUS_MAINTAINER.md §6), which blocks
 * that merge on its own; the ACTIVE disarm stays as defence-in-depth for the day the
 * required-context list is narrowed again. Every non-pass verdict must therefore map
 * to an ACTIVE disarm, and this function is the single place that decision is made so
 * the behaviour is testable without a network.
 *
 * 'skip' is reserved for a LEGACY pull request (policy.attestation.legacy_prs): those
 * predate the gate and their own wave rule governs them, so the pipeline must not write
 * to them at all — including disarming an auto-merge a human armed. Keeping this here
 * (rather than only in the caller) means the "never mutate a legacy PR" rule is covered
 * by the same test as the disarm rule.
 */
export function autoMergeAction(result) {
  if (result && result.evidence && result.evidence.legacy) return 'skip';
  return result && result.eligible_for_auto_merge ? 'enable' : 'disable';
}

/**
 * HOW the merge arm runs for this verdict: which token each merge-class call uses
 * (ticket 8eb3b4c7). Since ticket d25b3e87 the native auto-merge arm is attempted
 * on NO class at all — enableAutoMerge refuses it everywhere.
 *
 * WHY A SEPARATE CLASS. The run's GITHUB_TOKEN is a GitHub App installation token,
 * and GitHub refuses it for merges whose diff modifies workflow files: the
 * `workflows` permission is not a `permissions:` key a workflow can grant that
 * token. Observed live (PR #145, gate run 44868773028): the native arm never takes
 * on this class (zero auto_merge events) and the sha-pinned PUT answers 403
 * "…without `workflows` permission". Ordinary pull requests are UNTOUCHED: the
 * restricted run token merges them fine, so the optional MAINTAINER_MERGE_TOKEN is
 * deliberately NOT used for them — least privilege, smallest change.
 *
 * Native auto-merge is refused on every class (ticket 0bae72e6 for the
 * workflow-file class; ticket d25b3e87 for the ordinary class, where the gate
 * itself was the one arming it): the arm is a standing instruction whose
 * behaviour with a workflow-scoped PAT is undocumented and whose bot-landed
 * merge fires no push events and no gate dispatch, while the sha-pinned PUT is
 * synchronous, deterministic and reports GitHub's own refusal message. At a PASS
 * every required check is green by definition, so the arm's one value —
 * deferring the merge until checks finish — is nil.
 */
export function mergeTokenPlan(result, { hasMergeToken = false } = {}) {
  const touched =
    result && result.evidence && Array.isArray(result.evidence.merge_token_paths_touched)
      ? result.evidence.merge_token_paths_touched
      : [];
  if (touched.length === 0) return { klass: 'ordinary', arm: 'github_token', put: 'github_token', files: [] };
  return {
    klass: 'workflow_files',
    arm: 'skip',
    put: hasMergeToken ? 'merge_token' : 'github_token',
    files: touched,
  };
}

/**
 * Classify a refused sha-pinned merge PUT, or null when it is not a shape this gate
 * knows. The two 403 shapes it distinguishes (ticket 8eb3b4c7):
 *   - the run token hitting the workflows-permission wall — observed VERBATIM on
 *     gate run 44868773028 (PR #145): "refusing to allow a GitHub App to create or
 *     update workflow `.github/workflows/ci.yml` without `workflows` permission";
 *   - the configured merge token STILL being refused (wrong scope, expired…) —
 *     GitHub words the PAT shape "without `workflow` scope".
 * Anything else returns null and the caller keeps its loud handling: an
 * unclassified failure is never quietly re-labelled.
 */
export function classifyMergeFailure(status, message, { workflowFiles = [], hasMergeToken = false } = {}) {
  const workflowClass = Array.isArray(workflowFiles) && workflowFiles.length > 0;
  if (status !== 403 || !workflowClass) return null;
  if (!/without\s+`?workflows?`?\s+(?:permission|scope)/i.test(String(message || ''))) return null;
  return hasMergeToken ? 'workflow_files_merge_token_refused' : 'workflow_files_no_merge_token';
}

/**
 * The merge-arm annotation to append to the verdict check run's summary, or null
 * when there is nothing to say. Markers are machine-greppable (`merge-arm: <code>`)
 * so a lane can detect the state without parsing prose.
 *
 * The DOCUMENTED degradation (workflow-file PR, no merge token configured) must be
 * self-explaining ON THE CHECK RUN: the verdict is PASS and that check is green,
 * so a failed job log alone was indistinguishable from a real gate failure — the
 * rediscovery trap ticket 8eb3b4c7 exists to remove.
 */
export function mergeArmAnnotation(outcome) {
  if (!outcome || outcome.merged) return null;
  if (outcome.skipped || outcome.reason === 'gate_blocked') return null;
  if (outcome.classification === 'workflow_files_no_merge_token') {
    return [
      '### ⚠ merge arm: workflow-file PR — automated merge unavailable (`merge-arm: workflow_files_no_merge_token`)',
      '',
      'The verdict is **PASS** and this check is green. The diff touches `.github/workflows/**`, and GitHub refuses the run’s `GITHUB_TOKEN` (a GitHub App installation token) for workflow-file merges — 403 “without `workflows` permission”, a permission a workflow cannot grant its own token. Native auto-merge is refused outright on this class (ticket 0bae72e6): any standing arm is disarmed before the PUT, and an arm the gate cannot disarm or even read BLOCKS the merge via this required check.',
      '',
      '**An owner merge is required** (squash, this exact head), or set the `MAINTAINER_MERGE_TOKEN` repository secret — a fine-grained PAT scoped to this repository only (Contents read/write + Workflows read/write — the recommended form), or a classic PAT with `repo` + `workflow` scope (works, but those scopes are repo-wide) — and the gate merges this class itself, sha-pinned. That token is used ONLY to merge: every evaluation, label and check-run write keeps the restricted run token. See `docs/AUTONOMOUS_MAINTAINER.md` §6.',
    ].join('\n');
  }
  if (outcome.classification === 'workflow_files_merge_token_refused') {
    return [
      '### ⚠ merge arm: workflow-file PR — MAINTAINER_MERGE_TOKEN refused the merge (`merge-arm: workflow_files_merge_token_refused`)',
      '',
      `GitHub answered: ${String(outcome.message || '?').slice(0, 400)}`,
      '',
      'The merge token is configured but GitHub still refused a workflow-file merge — check that token’s `workflow` scope (classic) or Workflows permission (fine-grained) and its expiry. An owner merge (squash, this exact head) remains available while the secret is fixed.',
    ].join('\n');
  }
  if (outcome.merge_token_used) {
    return [
      '### ⚠ merge arm: workflow-file PR — the configured merge token did not land the merge (`merge-arm: workflow_files_merge_failed`)',
      '',
      `GitHub answered: ${String(outcome.message || '?').slice(0, 400)}`,
      '',
      'The gate PASSed and `MAINTAINER_MERGE_TOKEN` is configured, but the sha-pinned merge did not complete — this run stays red on purpose. Check the message above; an owner merge (squash, this exact head) remains available.',
    ].join('\n');
  }
  // MN-3 (8eb3b4c7 follow-up): a NON-403 refusal — 405/409/422, GitHub's merge
  // conflict / head-moved / validation answers — on the WORKFLOW-FILE class with
  // the run token must STILL annotate. Without this branch such a refusal leaves
  // the verdict check run green and silent while only the job log explains the
  // un-merged PR: exactly the indistinguishable shape the ticket exists to remove.
  // Workflow-class ONLY — an ordinary-PR refusal keeps its pre-8eb3b4c7 quiet
  // shape, and an unclassified 403 on EITHER class still THROWS in gate-run.mjs
  // (the loud handling is preserved there).
  if (outcome.workflow_class) {
    return [
      '### ⚠ merge arm: workflow-file PR — the sha-pinned merge was refused (`merge-arm: workflow_files_merge_refused`)',
      '',
      `GitHub answered ${outcome.status}: ${String(outcome.message || '?').slice(0, 400)}`,
      '',
      'The verdict is **PASS** and this check is green. The diff touches `.github/workflows/**`, and the sha-pinned merge PUT with the run’s `GITHUB_TOKEN` was refused for a reason OTHER than the workflows-permission wall — the message above is GitHub’s own. Push to the PR and the gate re-evaluates the new head; an owner merge (squash, this exact head) also remains available.',
    ].join('\n');
  }
  return null;
}

/**
 * True when a REFUSED native auto-merge could not be confirmed away: a standing arm
 * that failed to disarm, or a live state that could not be read at all (ticket
 * 0bae72e6; extended from the workflow-file class to every class by ticket
 * d25b3e87).
 *
 * This is the ONE predicate behind both consumers so they cannot drift apart:
 * jobExitCode keeps exactly these states LOUD (exit 1) and nativeAutoMergeAnnotation
 * marks exactly these `<class>_native_auto_merge_refusal_failed`. An
 * unreadable state is NEVER assumed to mean "no arm" — the same fail-closed rule
 * disableAutoMerge applies to its own confirmation reads.
 */
export function nativeRefusalUnconfirmed(arm) {
  if (!arm || arm.native_auto_merge !== 'refused') return false;
  if (arm.was_armed === false) return false;
  const d = arm.disarm || null;
  if (arm.was_armed === true) return !d || d.failed === true || d.enabled === true;
  // was_armed null/undefined: the live state was never confirmed — fail closed.
  return true;
}

/**
 * True when an unconfirmed native-path refusal must BLOCK the merge, not merely
 * alarm: the refusal is unconfirmed AND the gate's own PUT did not land the pull
 * request (a merged PR cannot auto-merge) (ticket 0bae72e6, review finding 1).
 *
 * This one predicate drives BOTH consumers so they cannot drift apart: the job
 * exit code keeps the RUN red, and main() republishes the gate's REQUIRED
 * attestation check as a failure (failVerdictCheck) — the `evaluate` JOB check
 * is not a required context (and on workflow_run re-triggers its job check lands
 * on the default-branch sha, not the PR head), so only the gate's own required
 * check can actually stop an armed native auto-merge.
 */
export function nativeRefusalBlocksMerge(autoMerge, merge) {
  if (!nativeRefusalUnconfirmed(autoMerge)) return false;
  const outcome = merge || (autoMerge && autoMerge.fallback_merge) || null;
  return !(outcome && outcome.merged);
}

/**
 * The NATIVE auto-merge refusal annotation (ticket 0bae72e6 for the workflow-file
 * class; ticket d25b3e87 extended the refusal to the ordinary class), or null
 * when there is nothing to say.
 *
 * WHY THIS EXISTS. On `.github/workflows/**` diffs the gate does not merely skip
 * its own native auto-merge arm — it REFUSES the path: any standing arm (armed by
 * an earlier gate revision, a bot, or any other writer) is read and actively
 * disabled, because a bot-landed auto-merge fires neither a push event (GitHub
 * suppresses them for App-authored commits) nor the gate's own post-merge
 * dispatch, so it would land workflow changes with NO post-merge verification
 * (docs §9; reviewer note N-1 on PR #150). The refusal only annotates when
 * something actually happened: a quiet `was_armed: false` annotates nothing (the
 * class refusal itself is already stated on every merge-arm annotation), while a
 * disarmed arm — or one that could not be confirmed away — is evidence the
 * native/bot path was live on this pull request and belongs on the record.
 * Markers stay machine-greppable (`merge-arm: <code>`) like every other
 * merge-arm annotation.
 */
export function nativeAutoMergeAnnotation(arm) {
  if (!arm || arm.native_auto_merge !== 'refused') return null;
  if (arm.was_armed === false) return null;
  const disarm = arm.disarm || null;
  const unconfirmed = nativeRefusalUnconfirmed(arm);
  // Review finding 5: a merged pull request cannot auto-merge, so an unconfirmed
  // refusal on a merged PR is audit-trail evidence, NOT a blocking claim — the
  // prose must never say the run is red or the merge blocked when jobExitCode
  // answers 0 and the merge already happened.
  const merged = Boolean(arm.fallback_merge && arm.fallback_merge.merged);
  const reason = disarm && disarm.reason ? ` — ${String(disarm.reason).slice(0, 300)}` : '';
  // Ticket d25b3e87 extended this refusal from the workflow-file class to every
  // class; the markers and prose stay CLASS-PREFIXED so a grep can still tell
  // which class a given refusal came from.
  const wf = Boolean(arm.plan && arm.plan.klass === 'workflow_files');
  const klass = wf ? 'workflow_files' : 'ordinary';
  const klassLabel = wf ? 'workflow-file PR' : 'ordinary PR';
  const lines = [
    unconfirmed
      ? `### ⚠ merge arm: ${klassLabel} — native auto-merge REFUSED, the refusal is NOT confirmed (\`merge-arm: ${klass}_native_auto_merge_refusal_failed\`)`
      : `### ⚠ merge arm: ${klassLabel} — native auto-merge REFUSED, standing arm disabled (\`merge-arm: ${klass}_native_auto_merge_disabled\`)`,
    '',
    wf
      ? 'Native auto-merge is refused outright for diffs touching `.github/workflows/**` (ticket 0bae72e6): a bot-landed auto-merge fires no push events and no gate dispatch, so it would merge workflow changes with **no post-merge verification at all**. The merge path for this class is the gate’s attested sha-pinned PUT — which dispatches `maintainer-postmerge` on the exact merge sha — or an owner merge (a user-authored merge fires the push-triggered verification).'
      : 'Native auto-merge is refused outright on the ordinary class too (ticket d25b3e87 — the gap MG-2 left open when 0bae72e6 closed the workflow-file class): a bot-landed auto-merge fires no push events and no gate dispatch, so it would merge with **no post-merge verification at all** — PR #147 landed exactly that way. The merge path is the gate’s attested sha-pinned PUT — which dispatches `maintainer-postmerge` on the exact merge sha — or an owner merge (a user-authored merge fires the push-triggered verification).',
  ];
  if (arm.was_armed === true) {
    lines.push(
      '',
      unconfirmed
        ? merged
          ? `A standing auto-merge was ARMED on this pull request (by an earlier gate revision, a bot, or any other writer) and this run **failed to disable it**${reason}. The gate’s own sha-pinned PUT landed the pull request anyway — a merged pull request cannot auto-merge — and the failed disarm is recorded here for the audit trail.`
          : `A standing auto-merge was ARMED on this pull request (by an earlier gate revision, a bot, or any other writer) and this run **failed to disable it**${reason}. **This merge is BLOCKED**: an armed auto-merge left standing on this head would bot-land it unverified, so the gate republished its REQUIRED attestation check as a failure — it turns green again on the next gate run that confirms no arm stands. Re-run the gate (any pull request event) or remove the arm manually.`
        : 'A standing auto-merge was ARMED on this pull request (by an earlier gate revision, a bot, or any other writer) and this run **disabled it** before the sha-pinned merge. If the merge PUT below did not land the pull request, an owner merge remains available.',
    );
  } else {
    lines.push(
      '',
      merged
        ? `The live auto-merge state could not be read${reason}, so the refusal could not be confirmed. The gate’s own sha-pinned PUT landed the pull request anyway — a merged pull request cannot auto-merge — and the unreadable state is recorded here for the audit trail.`
        : `The live auto-merge state could not be read${reason}, so the refusal cannot be confirmed. **This merge is BLOCKED** rather than assuming no arm exists: an armed auto-merge left standing on this head would bot-land it unverified, so the gate republished its REQUIRED attestation check as a failure — it turns green again on the next gate run that confirms no arm stands. Re-run the gate (any pull request event) or remove the arm manually.`,
    );
  }
  return lines.join('\n');
}

/**
 * The workflow JOB's exit code (PR #50, independent-review blocker).
 *
 * The verdict is carried by the `maintainer · exact-head attestation` CHECK RUN that
 * publishCheck() stamps on the pull request head — never by the gate job's own check
 * run. This matters because of WHEN each trigger fires:
 *
 *   - `pull_request_target` fires the moment a PR is opened/synchronized — BEFORE CI
 *     has finished, so the honest verdict is BLOCK (check_not_green:*=in_progress).
 *     The job's own check run lands ON THE PR HEAD and is NEVER repainted: the
 *     post-CI `workflow_run` re-trigger is a run whose head_sha is the DEFAULT
 *     BRANCH commit, so its job check lands on main's sha, not the head's. A
 *     non-zero exit on the early BLOCK therefore leaves a permanently-failing
 *     non-required check on every PR head (mergeStateStatus is computed from ALL
 *     check runs, and is name-agnostic — renaming the job does not help), which
 *     pins the PR at UNSTABLE and makes enablePullRequestAutoMerge refuse with
 *     "Pull request is in unstable status" even after a later PASS. Observed live:
 *     PR #48 — attestation SUCCESS + `gate` FAILURE + all required checks SUCCESS,
 *     auto-merge refused three times; PR #50 head 483ebdd — CI green, UNSTABLE.
 *
 * So the exit code reflects whether the gate run DELIVERED its verdict, not the
 * verdict itself. A BLOCK that was published (or honestly skipped) is a successful
 * gate run: exit 0. The failing attestation check run on the head IS the block —
 * that is what disarm+label+UNSTABLE enforce.
 *
 * Two failures must still exit 1:
 *   - the verdict was NOT delivered (publishCheck failed, not merely skipped for a
 *     legacy PR or a token that cannot create check runs — both documented skips);
 *   - a BLOCK-side disarm FAILED (autoMerge.failed, or autoMerge still enabled after
 *     a disable attempt): an armed auto-merge left on a blocked head is the one
 *     block-side danger, and it must stay loud.
 */
export function jobExitCode({ decision, checkRunId, autoMerge, merge } = {}) {
  const delivered = Boolean(
    checkRunId &&
      (checkRunId.published ||
        checkRunId.skipped === 'legacy_pr' ||
        checkRunId.reason === 'token_cannot_create_check_runs'),
  );
  if (!delivered) return 1;
  if (
    decision !== 'pass' &&
    autoMerge &&
    (autoMerge.failed === true || autoMerge.enabled === true)
  ) {
    return 1;
  }
  // Pass-side merge-arm outcome (ticket 8eb3b4c7). The DOCUMENTED degradation — a
  // workflow-file PR the gate cannot merge because no MAINTAINER_MERGE_TOKEN is
  // configured — is a HANDLED state: the verdict was delivered and the check run
  // carries the self-explaining `merge-arm:` annotation, so the run stays green like
  // every other delivered verdict (a non-zero exit here would pin the PR head at
  // UNSTABLE — the PR #48/#50 trap — and read as a gate failure). A CONFIGURED merge
  // token that fails to land the PR is NOT handled: the arm promised the merge and
  // did not deliver it, and that stays loud. Ordinary-class merged:false keeps the
  // pre-8eb3b4c7 quiet shape.
  const outcome = merge || (autoMerge && autoMerge.fallback_merge) || null;
  if (decision === 'pass' && outcome && !outcome.merged && !outcome.skipped && outcome.reason !== 'gate_blocked') {
    // The ONLY loud pass-side shape is a CONFIGURED merge token that failed to
    // land the PR (above). Every other non-merged shape — the documented
    // no-token degradation, the MN-3 annotated non-403 workflow-class refusal,
    // an ordinary-class merged:false — stays green via the fall-through
    // return 0 below, for the reasons documented in the comment above this
    // branch. (Two explicit `return 0` lines used to sit here; they were
    // behaviourally dead — the fall-through already returned 0 — and were
    // removed after the adversarial review of PR #150 flagged the vacuous one.
    // The tests pin the exit-0 OUTCOME, which the fall-through provides.)
    if (outcome.merge_token_used === true) return 1;
  }
  // Pass-side native-path refusal (ticket 0bae72e6, review finding 1; ticket
  // d25b3e87 extended it to the ordinary class): the gate REFUSES native
  // auto-merge and disarms any standing arm on every class. A refusal it could
  // not confirm — an arm that survived the disarm, or a live state that could
  // not be read — is the pass-side danger:
  // it bot-lands the merge with no push events and no dispatch, i.e. with NO
  // post-merge verification. This exit keeps the RUN red, but the BLOCK is
  // enforced by main() republishing the gate's REQUIRED attestation check as a
  // failure (failVerdictCheck): the evaluate JOB check is not a required context
  // — and on workflow_run re-triggers its job check lands on the default-branch
  // sha, not the PR head — so a red exit alone cannot stop an armed auto-merge.
  if (decision === 'pass' && nativeRefusalBlocksMerge(autoMerge, merge)) {
    return 1;
  }
  return 0;
}

/**
 * May this pipeline WRITE to the pull request at all (check run, label, auto-merge)?
 *
 * A LEGACY pull request (policy.attestation.legacy_prs) predates the gate and its own wave
 * rule governs it, so the answer is no — for every write path, not just auto-merge. This
 * exists as ONE predicate because the rule was previously enforced in some call sites and
 * not others: `publishCheck` stamped an attestation check onto PRs 13/15-20 on every gate
 * event (verified: all seven carried one) while the doc promised they were "never mutated".
 * A single predicate with a test is what keeps the promise true.
 */
export function mayMutate(result) {
  return !(result && result.evidence && result.evidence.legacy);
}

export function summarise(result) {
  const lines = [];
  lines.push(`**${result.decision === 'pass' ? 'PASS' : 'BLOCK'}** — exact-head gate for \`${result.evidence.head_sha}\``);
  if (result.evidence.legacy) {
    lines.push('');
    lines.push(
      'Legacy pull request (open before the gate landed; exempt by number). The gate does not block it, and this pipeline will never auto-merge or mutate it.',
    );
  }
  if (result.reasons.length > 0) {
    lines.push('');
    lines.push('Blocking reasons:');
    for (const r of result.reasons) lines.push(`- \`${r}\``);
    // Self-explaining remediation for the base-currency reasons — a lane (or an
    // owner) reading the check run must not need the source to act.
    if (result.reasons.includes('base_not_current')) {
      lines.push('');
      lines.push(
        '`base_not_current`: the pull request no longer contains the whole of `main` (main moved, or the branches diverged). The green checks above tested the HEAD tree, not the tree a squash would land onto today. **Update the branch from main, let CI re-run on the new head, and re-attest** — then this gate re-evaluates. Branch-protection `strict` + a merge queue would enforce the same at the GitHub layer (owner/admin step, see docs/AUTONOMOUS_MAINTAINER.md §6).',
      );
    }
    if (result.reasons.includes('base_currency_unverified')) {
      lines.push('');
      lines.push(
        '`base_currency_unverified`: `policy.json` demands a current base but this evaluation was not given the current `main` head, so currency cannot be proven. The gate runner must fetch it (or fail the run) — never merge on an unproven base.',
      );
    }
  }
  if (result.notes.length > 0) {
    lines.push('');
    lines.push('Notes: ' + result.notes.map((n) => `\`${n}\``).join(', '));
  }
  const checks = Object.entries(result.evidence.checks || {});
  if (checks.length > 0) {
    lines.push('');
    lines.push('| required check | result | run |');
    lines.push('| --- | --- | --- |');
    for (const [name, verdict] of checks) {
      const id = (result.evidence.check_run_ids || {})[name];
      lines.push(`| ${name} | ${verdict} | ${id ? `[\`${id}\`](https://github.com/check-runs/${id})` : '—'} |`);
    }
  }
  if (result.evidence.attestation) {
    const at = result.evidence.attestation;
    lines.push('');
    lines.push(
      `Attestation: comment \`${at.comment_id}\` by \`${at.comment_author}\`, reviewer \`${(at.reviewer && at.reviewer.model) || '?'}\` ` +
        `(\`${(at.reviewer && at.reviewer.identity) || '?'}\`), digest \`${String(at.digest).slice(0, 12)}\`.`,
    );
  } else {
    lines.push('');
    lines.push('No attestation bound to this head. See `docs/AUTONOMOUS_MAINTAINER.md` § Attestation.');
  }
  lines.push('');
  lines.push('_Policy: `.github/maintainer/policy.json`. Nothing here is satisfied by author identity._');
  return lines.join('\n');
}