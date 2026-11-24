// Unit tests for the MG-2 head-verification tier in scripts/maintainer/postmerge.mjs.
//
// WHY THIS FILE EXISTS (adversarial review of PR #150, 2026-11-21 — the review's
// BLOCKER): the dispatched post-merge verification could never pass for a merge
// the gate itself landed. A merge commit authored by the run's GITHUB_TOKEN
// fires no push events, so no workflow ever reports on it — live, PR #149's
// gate-landed merge 8fe6a263 carried exactly one check run (an unrelated
// scheduled `suite`/`skipped` Nightly run) and NONE of the four required
// checks, and the real postmerge.mjs at the PR head answered verdict:"failed",
// exit 1, `absent:` ×4 after a 30-minute wait, while the owner-merge control
// (push CI: four `success`) verified. Every good gate merge would have produced
// a red run and — per the runbook — a revert of a good merge.
//
// WHAT THIS PINS. The gate dispatches with the ATTESTED PR HEAD. When
// tree(merge) === tree(head) (the squash of a head current with base) the
// required checks are verified on the head (fixture: a merge commit carrying
// ZERO required-check runs); when the trees differ the leg fails closed with
// `merge_tree_differs`; a red head check still fails; without a head the
// pre-MG-2 behaviour is unchanged (absent required checks still fail).
//
// MG-2b (round-2 review, 2026-11-21): the /git/commits stubs use the REAL
// envelope — `tree` is an OBJECT {sha, url}, not a string (observed live:
// {"tree":{"sha":"7aaa4d8f…","url":…}}). An earlier version stubbed `tree`
// as a bare string, so the guard's `String(body.tree)` comparison looked
// correct in tests while collapsing every real object to "[object Object]" in
// production: tree equality was vacuously true and a genuinely mismatched head
// (8fe6a263's tree 7aaa4d8f… vs 5386e890's f40167fd…) verified exit 0. The
// mismatch test below now pins the object shape, and the MG-2b test pins the
// defensive branches (a sha-less tree object can never read as equal).
//
// FAIL-FIRST (verified by mutation while writing this file):
//   - reverting verifyMainChecks to ignore headSha makes tests 1 and 2 fail
//     (both degrade to absent×4 on the merge commit);
//   - removing the tree-equality guard (verifying on the head whenever a head
//     is passed, regardless of the trees) makes test 3 fail — landed content
//     that is not the attested content must never read as verified;
//   - dropping `head` from the gate's dispatch input fails the MG-2 test in
//     gate-arm.test.mjs.
//
// The transport is stubbed at global fetch (the single egress point of gh.mjs
// api()), so the real envelope-shaping code runs — the same idiom as
// gate-arm.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decideVerdict, verifyMainChecks } from '../../scripts/maintainer/postmerge.mjs';

const REPO = 'canada-quant/digby';
const MERGE_SHA = 'e'.repeat(40);
const HEAD_SHA = 'd'.repeat(40);
const TREE = '9c9c0f7d1b2a3e4f5a6b7c8d9e0f1a2b3c4d5e6f7';
const OTHER_TREE = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const REQUIRED = [
  'backend · typecheck + lint',
  'backend · jest',
  'frontend · typecheck + lint + test + build',
  'secret scan (gitleaks)',
];

const checkRunsPayload = (runs) => ({ total_count: runs.length, check_runs: runs });

const greenRuns = (sha) =>
  REQUIRED.map((name, i) => ({
    id: 1000 + i,
    name,
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-21T10:00:00Z',
    completed_at: '2026-11-21T10:05:00Z',
  }));

// The live 8fe6a263 shape: the App-token merge commit carries ONE unrelated
// check run (a scheduled Nightly `suite`, skipped) and none of the required
// checks. This is the fixture the adversarial review asked for: a merge commit
// whose required checks carry ZERO runs.
const appTokenMergeRuns = [
  {
    id: 999,
    name: 'suite',
    head_sha: MERGE_SHA,
    status: 'completed',
    conclusion: 'skipped',
    started_at: null,
    completed_at: null,
  },
];

const redHeadRuns = () => greenRuns(HEAD_SHA).map((r, i) => (i === 0 ? { ...r, conclusion: 'failure' } : r));

/** Routes: [urlSubstring, handler]; handler = {status, json} — the gate-arm idiom. */
async function stubFetch(routes, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: (init && init.method) || 'GET' });
    for (const [match, handler] of routes) {
      if (!u.includes(match)) continue;
      if (handler.throw) throw new Error(handler.throw);
      const resBody = handler.json === undefined || handler.json === null ? null : JSON.stringify(handler.json);
      return new Response(resBody, {
        status: handler.status || 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

async function withRepoEnv(fn) {
  const saved = { GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GITHUB_REPOSITORY = REPO;
  process.env.GITHUB_TOKEN = 'stub-token';
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// The stub routes for the gate-dispatched shape: an App-token merge commit with
// zero required-check runs, an attested head, and (by default) equal trees —
// the squash of a head current with base. The /git/commits responses use the
// REAL envelope: `tree` is an OBJECT {sha, url}, never a bare string (MG-2b).
function gateLandedRoutes({ headRuns = greenRuns(HEAD_SHA), headTree = { sha: TREE } } = {}) {
  return [
    [`/commits/${MERGE_SHA}/check-runs`, { status: 200, json: checkRunsPayload(appTokenMergeRuns) }],
    [`/commits/${HEAD_SHA}/check-runs`, { status: 200, json: checkRunsPayload(headRuns) }],
    [`/git/commits/${MERGE_SHA}`, { status: 200, json: { sha: MERGE_SHA, tree: { sha: TREE } } }],
    [`/git/commits/${HEAD_SHA}`, { status: 200, json: { sha: HEAD_SHA, tree: headTree } }],
  ];
}

test('MG-2 fix: an App-token merge (zero required-check runs on the merge commit) verifies on the attested head when tree(merge) === tree(head)', async () => {
  await withRepoEnv(async () => {
    await stubFetch(gateLandedRoutes(), async (calls) => {
      const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { headSha: HEAD_SHA, timeoutMs: 5, pollMs: 1 });
      assert.equal(ci.ok, true, JSON.stringify(ci.problems));
      assert.equal(ci.checks_source, 'head');
      assert.equal(ci.merge_commit_tree_matches_head, true);
      assert.deepEqual(ci.problems, []);
      for (const name of REQUIRED) assert.equal(ci.per[name], 'success');
      // The merge commit's own check-run list is recorded as evidence — the
      // live 8fe6a263 shape: one unrelated scheduled run, no required checks.
      assert.deepEqual(ci.merge_commit_checks, ['suite:skipped']);
      // Both commits were read for the tree comparison.
      assert.ok(calls.some((c) => c.url.includes(`/git/commits/${MERGE_SHA}`)));
      assert.ok(calls.some((c) => c.url.includes(`/git/commits/${HEAD_SHA}`)));
    });
  });
});

test('MG-2 fix: a tree mismatch NEVER reads as verified — merge_tree_differs fails closed (real object envelope, MG-2b regression pin)', async () => {
  await withRepoEnv(async () => {
    await stubFetch(gateLandedRoutes({ headTree: { sha: OTHER_TREE } }), async () => {
      const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { headSha: HEAD_SHA, timeoutMs: 5, pollMs: 1 });
      assert.equal(ci.ok, false);
      assert.equal(ci.checks_source, 'merge_commit');
      assert.ok(ci.problems.includes('merge_tree_differs'), JSON.stringify(ci.problems));
      assert.equal(ci.merge_tree_differs.merge_tree, TREE);
      assert.equal(ci.merge_tree_differs.head_tree, OTHER_TREE);
      // The merge-commit verification still ran underneath: for the App-token
      // shape its required checks are absent, and that is still reported.
      assert.ok(ci.problems.some((p) => p.startsWith('absent:')));
    });
  });
});

test('MG-2b: defensive tree reads — a sha-less tree object never reads as equal; a legacy string tree still reads', async () => {
  await withRepoEnv(async () => {
    // An object envelope WITHOUT .sha (malformed/unknown shape) reads as null
    // and can never equal a real tree: the leg fails closed rather than
    // vacuously passing — the exact class of miss that made the pre-fix guard
    // compare "[object Object]" === "[object Object]".
    await stubFetch(gateLandedRoutes({ headTree: { url: 'https://example.invalid/tree' } }), async () => {
      const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { headSha: HEAD_SHA, timeoutMs: 5, pollMs: 1 });
      assert.equal(ci.ok, false);
      assert.ok(ci.problems.includes('merge_tree_differs'), JSON.stringify(ci.problems));
      assert.equal(ci.merge_tree_differs.merge_tree, TREE);
      assert.equal(ci.merge_tree_differs.head_tree, null);
    });
    // A legacy/stub string envelope still reads as itself (defensive compat;
    // mixed shapes compare by the extracted sha).
    await stubFetch(gateLandedRoutes({ headTree: TREE }), async () => {
      const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { headSha: HEAD_SHA, timeoutMs: 5, pollMs: 1 });
      assert.equal(ci.ok, true, JSON.stringify(ci.problems));
      assert.equal(ci.checks_source, 'head');
    });
  });
});

test('MG-2 fix: a red required check on the attested head still fails the leg', async () => {
  await withRepoEnv(async () => {
    await stubFetch(gateLandedRoutes({ headRuns: redHeadRuns() }), async () => {
      const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { headSha: HEAD_SHA, timeoutMs: 5, pollMs: 1 });
      assert.equal(ci.ok, false);
      assert.equal(ci.checks_source, 'head');
      assert.ok(ci.problems.some((p) => p.startsWith('red:')), JSON.stringify(ci.problems));
    });
  });
});

test('without a head the leg is unchanged: absent required checks on the merge commit still fail (push-trigger shape)', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [[`/commits/${MERGE_SHA}/check-runs`, { status: 200, json: checkRunsPayload(appTokenMergeRuns) }]],
      async () => {
        const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, { timeoutMs: 5, pollMs: 1 });
        assert.equal(ci.ok, false);
        assert.equal(ci.checks_source, 'merge_commit');
        assert.ok(ci.problems.some((p) => p.startsWith('absent:')));
        assert.ok(ci.problems.some((p) => p.startsWith('checks_did_not_settle')));
      },
    );
  });
});

test('control (live-verified shape): an owner/PAT merge whose commit carries the four green checks verifies on the merge commit', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [[`/commits/${MERGE_SHA}/check-runs`, { status: 200, json: checkRunsPayload(greenRuns(MERGE_SHA)) }]],
      async () => {
        const ci = await verifyMainChecks(MERGE_SHA, REQUIRED, {});
        assert.equal(ci.ok, true, JSON.stringify(ci.problems));
        assert.equal(ci.checks_source, 'merge_commit');
      },
    );
  });
});

// ---------------------------------------------------------------------------
// FAIL-CLOSED overall verdict (2026-11-22 hardening, maintainer review).
//
// REGRESSION: the pre-fix line was
//   const verdict = ci.ok && dogfood.ok !== false ? 'verified' : 'failed';
// With DOGFOOD_HEALTH_URL unset the leg answered ok:null — not !== false — so
// an UNCONFIGURED health target printed "verified" and exited 0, contradicting
// the runbook's own "unset is honest, not a pass" language. These pin the
// exact case and every combination. FAIL-FIRST: restoring the old line makes
// the first test below fail (verdict 'verified', exit 0).
// ---------------------------------------------------------------------------

const UNCONFIGURED = { configured: false, ok: null, why: 'DOGFOOD_HEALTH_URL unset — the deployment health leg is not configured for this repository' };
const CI_OK = { ok: true, problems: [] };
const CI_BAD = { ok: false, problems: ['red:backend · jest=failure'] };
const REQUIRE = { postmerge: { require_health_target: true } };

 test('REGRESSION unconfigured health target + green CI: NOT verified — verdict unverified, exit 3 (distinct from failed/1), action_required names the bootstrap step', () => {
  const d = decideVerdict({ ci: CI_OK, dogfood: UNCONFIGURED, policy: REQUIRE });
  assert.notEqual(d.verdict, 'verified');
  assert.equal(d.verdict, 'unverified');
  assert.equal(d.exitCode, 3, 'unverified carries its OWN exit code — a consumer keyed on the job status must not confuse configure-the-variable with revert-the-merge');
  assert.match(d.action_required, /DOGFOOD_HEALTH_URL/);
  assert.match(d.action_required, /revision/);
});

test('unconfigured health target + red CI: failed, exit 1 (a real content failure keeps its shape)', () => {
  const d = decideVerdict({ ci: CI_BAD, dogfood: UNCONFIGURED, policy: REQUIRE });
  assert.equal(d.verdict, 'failed');
  assert.equal(d.exitCode, 1);
});

test('configured + green ci + matching revision: verified, exit 0', () => {
  const d = decideVerdict({ ci: CI_OK, dogfood: { configured: true, ok: true }, policy: REQUIRE });
  assert.equal(d.verdict, 'verified');
  assert.equal(d.exitCode, 0);
});

test('configured + revision mismatch: failed, exit 1 (the `ok !== false` shape is gone for good)', () => {
  const d = decideVerdict({ ci: CI_OK, dogfood: { configured: true, ok: false, why: 'want aaa got bbb' }, policy: REQUIRE });
  assert.equal(d.verdict, 'failed');
  assert.equal(d.exitCode, 1);
});

test('configured leg answering ok:null (a probe that never concluded) never verifies', () => {
  const d = decideVerdict({ ci: CI_OK, dogfood: { configured: true, ok: null }, policy: REQUIRE });
  assert.equal(d.verdict, 'failed');
  assert.equal(d.exitCode, 1, 'dogfood.ok === true is now REQUIRED, not merely not-false');
});

test('flag off (legacy callers): unconfigured + green ci keeps the legacy verified/0 — the policy flag is the explicit production-required mode', () => {
  const d = decideVerdict({ ci: CI_OK, dogfood: UNCONFIGURED, policy: {} });
  assert.equal(d.verdict, 'verified');
  assert.equal(d.exitCode, 0);
});

test('policy.json declares postmerge.require_health_target explicitly (soft-launch false until DOGFOOD_HEALTH_URL is configured)', () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const policy = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));
  assert.equal(typeof (policy.postmerge && policy.postmerge.require_health_target), 'boolean');
  assert.equal(policy.postmerge.require_health_target, false);
});
