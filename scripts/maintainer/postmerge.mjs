#!/usr/bin/env node
// postmerge.mjs — post-merge verification for the Self-Hosted repo.
//
// Runs after a PR lands on main. Two independent legs:
//
//   ci    — the REQUIRED checks all concluded `success` on the merge commit (or
//           on main's current head if the merge commit is not the head). A green
//           PR that lands onto a red main is not a successful merge.
//           When the gate DISPATCHES this workflow (MG-2) it also passes the
//           ATTESTED PR head (`--head` / HEAD_SHA): a merge commit landed by the
//           run's GITHUB_TOKEN fires no push events, so it carries NO check runs
//           at all — if that merge commit's tree IS the head's tree (the squash
//           of a head current with base), the required checks are verified on
//           the head instead: the identical tree is the exact content those
//           pull_request-triggered checks tested green (they do not exercise
//           push/workflow_dispatch/pull_request_target-triggered workflows —
//           tree equality proves content identity, not that every trigger path
//           ran). A tree mismatch never reads as a pass (`merge_tree_differs`
//           — fail-closed).
//   dogfood — the Self-Hosted dogfood deployment reports the SAME revision it was
//           asked to run. This is opt-in and OFF by default: it needs a deployed
//           lab instance and its health URL, which are environment-specific and
//           deliberately NOT hard-coded in a public repository.
//
// Exit codes: 0 verified · 1 failed (content) · 2 error · 3 unverified
// (health target not configured — the bootstrap step in `action_required`, NOT
// the rollback path). On 1 the lane opens a revert / follow-up (see runbook §
// Post-merge failure) — never a force-push; on 3 it configures the health
// target and re-runs.

import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { checkVerdictFor } from '../../.github/maintainer/gate.mjs';
import { api, getCheckRuns, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

/**
 * `revision` in the dogfood health payload must EQUAL the sha we intended to
 * deploy. An earlier version compared with a bidirectional startsWith, which read
 * a truncated one-character revision as a match — a stale instance would have
 * looked verified. Exact equality, shortened only by the documented
 * `revision` being a full 40-char sha.
 */
export function revisionMatches(health, expectedSha) {
  if (!health || typeof health !== 'object') return { ok: false, why: 'no_health_payload' };
  const rev = String(health.revision || health.sha || '').trim().toLowerCase();
  const want = String(expectedSha || '').trim().toLowerCase();
  if (!rev) return { ok: false, why: 'no_revision_in_health' };
  if (rev.length < 7) return { ok: false, why: `revision_too_short:${rev.length}` };
  // A full-length revision must match exactly; a short one must be a prefix of the
  // expected sha (never the other way round, which is what let "4" match).
  const ok = rev.length === want.length ? rev === want : want.startsWith(rev);
  return { ok, why: ok ? 'matches' : `want ${want.slice(0, 12)} got ${rev.slice(0, 12)}` };
}

/**
 * Wait (bounded) for the required checks on a commit to conclude.
 *
 * WHY THIS EXISTS — a real race, caught on this pipeline's first merge: the
 * post-merge workflow is triggered by the same `push` event that starts CI, so it
 * necessarily begins while the checks are still `in_progress`. Reading them
 * immediately classifies every required check as `red:...=in_progress` and fails
 * the verification on a perfectly good merge — which, per the runbook, would have
 * opened a revert for every successful merge. Correct behaviour is to wait for the
 * checks to settle (bounded), and to report `timeout` honestly if they do not.
 */
async function awaitChecks(sha, requiredChecks, { timeoutMs = 30 * 60 * 1000, pollMs = 15_000 } = {}) {
  const started = Date.now();
  let last = null;
  for (;;) {
    const checks = await getCheckRuns(sha);
    const pending = [];
    const per = {};
    for (const name of requiredChecks) {
      const { verdict, run } = checkVerdictFor(name, checks, sha);
      per[name] = verdict;
      const notSettled = run && run.status !== 'completed';
      if (notSettled || verdict === 'missing') pending.push(name);
    }
    last = { checks, per, pending };
    if (pending.length === 0) return { ...last, settled: true, waitedMs: Date.now() - started };
    if (Date.now() - started > timeoutMs) {
      return { ...last, settled: false, waitedMs: Date.now() - started };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function verifyRequiredChecks(sha, requiredChecks, { timeoutMs, pollMs } = {}) {
  const { checks, per, pending, settled } = await awaitChecks(sha, requiredChecks, { timeoutMs, pollMs });
  const problems = [];
  if (!settled) problems.push(`checks_did_not_settle:${pending.join('|')}`);
  for (const name of requiredChecks) {
    const { verdict, ok } = checkVerdictFor(name, checks, sha);
    per[name] = verdict;
    // `absent` is reported honestly and FAILS the leg: a skipped workflow is not a pass.
    if (verdict === 'missing' || verdict === 'stale') problems.push(`absent:${name}`);
    else if (!ok && verdict !== 'in_progress' && verdict !== 'queued') problems.push(`red:${name}=${verdict}`);
    else if (!ok) problems.push(`unsettled:${name}=${verdict}`);
  }
  return { ok: problems.length === 0, per, problems };
}

/**
 * The tree sha out of a `GET /git/commits/{sha}` response, read defensively.
 *
 * WHY THIS EXISTS (MG-2b, round-2 review of PR #150, 2026-11-21): the REAL
 * envelope carries `tree` as an OBJECT — `{"sha":"7aaa4d8f…","url":"…"}`,
 * observed live on api.github.com for 8fe6a263 and 5386e890 — but the guard
 * compared `String(body.tree)`, which collapses every object to
 * "[object Object]": tree equality was vacuously true for ANY two readable
 * commits, `merge_tree_differs` was unreachable, and a genuinely mismatched
 * head (trees 7aaa4d8f… vs f40167fd…) verified `exit 0` against the wrong
 * head's green checks. Read `.sha` explicitly. An object without `.sha`, or a
 * missing `tree`, reads as null and can never equal a real tree sha
 * (fail-closed); a bare-string `tree` (legacy/stub shape) still reads as
 * itself.
 */
const treeOf = (res) => {
  const t = res && res.body && res.body.tree;
  if (!t) return null;
  return typeof t === 'object' ? (t.sha ? String(t.sha) : null) : String(t);
};

async function treeShas(mergeSha, headSha) {
  const { owner, repo } = repoRef();
  const [merge, head] = await Promise.all([
    api(`/repos/${owner}/${repo}/git/commits/${mergeSha}`),
    api(`/repos/${owner}/${repo}/git/commits/${headSha}`),
  ]);
  const mergeTree = treeOf(merge);
  const headTree = treeOf(head);
  return { mergeTree, headTree, equal: Boolean(mergeTree) && mergeTree === headTree };
}

/**
 * MG-2 follow-up (adversarial review of PR #150, 2026-11-21 — the review's
 * BLOCKER): the dispatched post-merge verification could never pass for a merge
 * the gate itself landed.
 *
 * A merge commit authored by the run's GITHUB_TOKEN (an App installation
 * identity) fires NO push events, so no workflow ever reports on it: every
 * required check reads `missing` there — observed live on PR #149's gate-landed
 * merge 8fe6a263, whose only check run was an unrelated scheduled
 * `suite`/`skipped` Nightly run. The pre-fix leg waited the full 30 minutes,
 * then failed with `absent:` for all four required checks — a guaranteed red
 * run (and, per the runbook, a prescribed revert) for every GOOD gate merge.
 *
 * The gate now dispatches with the ATTESTED PR head (`head` input). When that
 * head is present:
 *   - tree(merge) === tree(head)  → verify the required checks ON THE HEAD. For
 *     the policy's `squash` merges of a head that is current with base, tree
 *     equality proves the landed content is EXACTLY the content the head's CI
 *     tested green — the pull_request-triggered required checks (and the gate
 *     only merges heads whose required checks were green). Workflows triggered
 *     only on push/workflow_dispatch/pull_request_target are not exercised by
 *     those checks: tree equality proves content identity, not that every
 *     trigger path ran. The merge commit's own check-run list is recorded as
 *     evidence, never as a gate: an App-token merge carries none by
 *     construction, and a PAT-landed merge's duplicate run of an identical tree
 *     must not turn a verified merge into a flake-driven revert.
 *   - tree(merge) !== tree(head)  → the landed content is NOT the attested
 *     content (the base moved under the merge, or a non-squash method): record
 *     `merge_tree_differs` and verify the merge commit itself — fail-closed.
 * Without a head (a plain push trigger) the leg is unchanged.
 */
export async function verifyMainChecks(sha, requiredChecks, { headSha, timeoutMs, pollMs } = {}) {
  if (!headSha) {
    const direct = await verifyRequiredChecks(sha, requiredChecks, { timeoutMs, pollMs });
    return { ...direct, checks_source: 'merge_commit' };
  }
  const trees = await treeShas(sha, headSha);
  if (trees.equal) {
    const onHead = await verifyRequiredChecks(headSha, requiredChecks, { timeoutMs, pollMs });
    let mergeCommitChecks = null;
    try {
      // Evidence only: what the merge commit itself carries (nothing, for an
      // App-token merge; a duplicate suite for a PAT-landed one).
      mergeCommitChecks = (await getCheckRuns(sha)).map((r) => `${r.name}:${r.conclusion || r.status}`);
    } catch {
      mergeCommitChecks = ['unreadable'];
    }
    return {
      ...onHead,
      checks_source: 'head',
      merge_commit_tree_matches_head: true,
      merge_commit_checks: mergeCommitChecks,
    };
  }
  const onMerge = await verifyRequiredChecks(sha, requiredChecks, { timeoutMs, pollMs });
  return {
    ...onMerge,
    checks_source: 'merge_commit',
    merge_tree_differs: { merge_tree: trees.mergeTree, head_tree: trees.headTree },
    problems: [...onMerge.problems, 'merge_tree_differs'],
    ok: false,
  };
}

async function verifyDogfood(expectedSha) {
  const url = process.env.DOGFOOD_HEALTH_URL;
  if (!url) {
    // FAIL-CLOSED since 2026-11-22 (maintainer review): an unset health target
    // must never let the overall verdict read as verified. Whether it BLOCKS is
    // policy (postmerge.require_health_target) — decided in decideVerdict, not
    // here; this leg just reports the unconfigured state honestly.
    return {
      configured: false,
      ok: null,
      why: 'DOGFOOD_HEALTH_URL unset — the deployment health leg is not configured for this repository',
    };
  }
  // Optional bearer (repository SECRET, not a variable): lets the health
  // surface be AUTHENTICATED instead of public-unauthenticated. The endpoint
  // must stay read-only and non-sensitive; no new public endpoint is created by
  // this repo — use the deployment's existing health/revision surface.
  const headers = { Accept: 'application/json' };
  const bearer = String(process.env.DOGFOOD_HEALTH_TOKEN || '').trim();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => null);
  const match = revisionMatches(body, expectedSha);
  return { configured: true, ok: res.ok && match.ok, status: res.status, why: match.why, revision: body && body.revision };
}

/**
 * The OVERALL verdict. Fail-closed since 2026-11-22 (maintainer review).
 *
 * The pre-fix line was `ci.ok && dogfood.ok !== false ? 'verified' : 'failed'`:
 * with DOGFOOD_HEALTH_URL unset the dogfood leg answered ok:null — which is
 * NOT !== false — so an unconfigured health target printed "verified" and
 * exited 0, contradicting the runbook's own "unset is honest, not a pass"
 * language. Now, with policy.postmerge.require_health_target:
 *
 *   - unset health target + green ci => verdict `unverified`, exit 3 — a
 *     DISTINCT exit code from 1 (adversarial review m4: a consumer keyed on
 *     the job's exit status must tell "configure the variable" apart from
 *     "revert the merge"). NOT a content failure and NEVER the runbook's
 *     revert path; the one remediation is the bootstrap step named in
 *     `action_required` (set the variable).
 *   - unset health target + red ci  => `failed`, exit 1 (a real failure).
 *   - configured => `verified` only when BOTH legs hold: ci.ok AND
 *     dogfood.ok === true (the `!== false` shape is gone for good).
 *
 * @returns {{verdict:'verified'|'unverified'|'failed', exitCode:0|1|3,
 *            action_required?:string}}
 */
export function decideVerdict({ ci, dogfood, policy }) {
  const requireHealth = Boolean(policy && policy.postmerge && policy.postmerge.require_health_target === true);
  if (!dogfood.configured) {
    const action_required =
      'set the DOGFOOD_HEALTH_URL repository VARIABLE to the read-only health/revision URL of the deployment (it must answer JSON {"revision":"<full sha>"} for the revision it actually serves; use the deployment\'s existing health surface — do NOT create a new public unauthenticated endpoint; an authenticated endpoint may put its bearer in the DOGFOOD_HEALTH_TOKEN secret), then re-run this workflow';
    if (requireHealth) {
      return { verdict: ci.ok ? 'unverified' : 'failed', exitCode: ci.ok ? 3 : 1, action_required };
    }
    return { verdict: ci.ok ? 'verified' : 'failed', exitCode: ci.ok ? 0 : 1, action_required };
  }
  const verified = ci.ok && dogfood.ok === true;
  return { verdict: verified ? 'verified' : 'failed', exitCode: verified ? 0 : 1 };
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const sha = arg('sha', process.env.MERGE_SHA);
  const prNumber = arg('pr', process.env.PR_NUMBER);
  // The ATTESTED PR head, passed by the gate's dispatch (MG-2): a GITHUB_TOKEN
  // merge commit carries no check runs of its own, so the required checks are
  // verified on this head when tree(merge) === tree(head).
  const head = arg('head', process.env.HEAD_SHA);
  // Optional bounds for manual/local verification runs. The dispatched workflow
  // relies on the defaults (a 30-minute settle window); a lane probing a
  // tree-mismatch fail-closed against a real App-token merge — whose required
  // checks will never settle — should not have to wait the full window.
  const timeoutMs = Number(arg('timeout-ms', '')) || undefined;
  const pollMs = Number(arg('poll-ms', '')) || undefined;

  let target = sha;
  if (!target) {
    const { body: ref } = await api(`/repos/${owner}/${repo}/git/ref/heads/${policy.default_branch}`);
    target = ref.object.sha;
  }

  const ci = await verifyMainChecks(target, policy.required_checks || [], { headSha: head, timeoutMs, pollMs });
  const dogfood = await verifyDogfood(target);

  const decision = decideVerdict({ ci, dogfood, policy });
  console.log(
    JSON.stringify(
      {
        repository: `${owner}/${repo}`,
        pr: prNumber ? Number(prNumber) : null,
        verified_sha: target,
        attested_head: head || null,
        health_required: Boolean(policy && policy.postmerge && policy.postmerge.require_health_target === true),
        ...(decision.action_required ? { action_required: decision.action_required } : {}),
        verdict: decision.verdict,
        ci,
        dogfood,
      },
      null,
      2,
    ),
  );
  process.exit(decision.exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('postmerge failed:', err && err.message);
    process.exit(2);
  });
}