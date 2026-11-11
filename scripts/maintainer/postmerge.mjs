#!/usr/bin/env node
// postmerge.mjs — post-merge verification for the Self-Hosted repo.
//
// Runs after a PR lands on main. Two independent legs:
//
//   ci    — the REQUIRED checks all concluded `success` on the merge commit (or
//           on main's current head if the merge commit is not the head). A green
//           PR that lands onto a red main is not a successful merge.
//   dogfood — the Self-Hosted dogfood deployment reports the SAME revision it was
//           asked to run. This is opt-in and OFF by default: it needs a deployed
//           lab instance and its health URL, which are environment-specific and
//           deliberately NOT hard-coded in a public repository.
//
// Exit codes: 0 verified · 1 failed · 2 error. On 1 the lane opens a revert /
// follow-up (see runbook § Post-merge failure) — never a force-push.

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
      const { verdict, ok, run } = checkVerdictFor(name, checks, sha);
      per[name] = verdict;
      const notSettled = run && run.status !== 'completed';
      if (notSettled || verdict === 'missing') pending.push(name);
      void ok;
    }
    last = { checks, per, pending };
    if (pending.length === 0) return { ...last, settled: true, waitedMs: Date.now() - started };
    if (Date.now() - started > timeoutMs) {
      return { ...last, settled: false, waitedMs: Date.now() - started };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function verifyMainChecks(sha, requiredChecks) {
  const { checks, per, pending, settled } = await awaitChecks(sha, requiredChecks);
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

async function verifyDogfood(expectedSha) {
  const url = process.env.DOGFOOD_HEALTH_URL;
  if (!url) return { configured: false, ok: null, why: 'DOGFOOD_HEALTH_URL unset — dogfood leg not configured for this repository' };
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => null);
  const match = revisionMatches(body, expectedSha);
  return { configured: true, ok: res.ok && match.ok, status: res.status, why: match.why, revision: body && body.revision };
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const sha = arg('sha', process.env.MERGE_SHA);
  const prNumber = arg('pr', process.env.PR_NUMBER);

  let target = sha;
  if (!target) {
    const { body: ref } = await api(`/repos/${owner}/${repo}/git/ref/heads/${policy.default_branch}`);
    target = ref.object.sha;
  }

  const ci = await verifyMainChecks(target, policy.required_checks || []);
  const dogfood = await verifyDogfood(target);

  const verdict = ci.ok && dogfood.ok !== false ? 'verified' : 'failed';
  console.log(
    JSON.stringify(
      {
        repository: `${owner}/${repo}`,
        pr: prNumber ? Number(prNumber) : null,
        verified_sha: target,
        verdict,
        ci,
        dogfood,
      },
      null,
      2,
    ),
  );
  process.exit(verdict === 'verified' ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('postmerge failed:', err && err.message);
    process.exit(2);
  });
}