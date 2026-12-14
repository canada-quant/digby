// REGRESSION: the auto-merge arming 403 (PR "maintainer: gate can arm auto-merge").
//
// WHY THIS FILE EXISTS. The gate workflow's GITHUB_TOKEN carried only
// `contents: read`, so BOTH auto-merge GraphQL mutations
// (enablePullRequestAutoMerge / disablePullRequestAutoMerge) answered
// 403 "Resource not accessible by integration".
//
// THE TWO LIVE RUNS THIS PINS (verified against their logs):
//   - gate run 43167467546 (workflow_dispatch): decision "pass" and
//     eligible_for_auto_merge true — the ENABLE mutation still answered that
//     403. A passing, eligible head that cannot be armed is the direct
//     evidence the workflow permission (not repo settings) was the blocker.
//   - gate run 43168554157 (pull_request_target, PR #30's head): verdict BLOCK
//     with FIVE reasons — four check_not_green:*=in_progress (CI was still
//     running) plus attestation_missing_for_head — and the DISARM mutation
//     answered the same 403. The follow-up state read in that run confirmed
//     the PR was NOT armed, so no harm resulted; the point is the disarm
//     capability was absent with `contents: read`.
//
// WHAT THIS PINS. `permissions:` blocks are declarative YAML that no code path
// exercises, so the only way a future "least privilege" cleanup can be caught
// is by asserting the block itself says what the gate needs. This test reads
// the REAL workflow file from the repository (not a fixture) and fails if the
// arming permission is removed. It does not pin the full permission set —
// `checks:`/`pull-requests:`/`issues:` are asserted only as non-empty keys, so
// a reviewer adding a permission never fights this test; only REMOVING the
// arming permission does.
//
// FAIL-FIRST (verified by mutation while writing this test):
//   reverting `contents: write` back to `contents: read` in the workflow file
//   makes the first test below fail with "contents must be write" — exactly the
//   state that produced the live 403.
//
// This file was reviewed three times by an independent adversarial reviewer
// (rounds at heads 1c0a122 and 2a356d4); each round's findings were fixed and
// the fixes verified. Its structure is intentionally simple.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOW = join(HERE, '..', 'workflows', 'maintainer-gate.yml');

function workflowPermissions() {
  const text = readFileSync(WORKFLOW, 'utf8');
  // One top-level `permissions:` mapping. This workflow has exactly one (at
  // workflow scope, not job scope) — anything else is itself a change the gate
  // owner must review, so match greedily to the first blank line.
  const m = text.match(/^permissions:\n((?:\s+[\w-]+:\s*\w+\n)+)/m);
  if (!m) throw new Error('no top-level permissions: block found in maintainer-gate.yml');
  const entries = {};
  for (const line of m[1].trim().split('\n')) {
    const kv = line.trim().match(/^([\w-]+):\s*(\w+)$/);
    if (kv) entries[kv[1]] = kv[2];
  }
  return entries;
}

test('REGRESSION: the gate workflow grants contents: write so it can disarm standing arms and land the merge PUT', () => {
  const perms = workflowPermissions();
  assert.equal(
    perms.contents,
    'write',
    'maintainer-gate.yml must grant contents: write — disablePullRequestAutoMerge '
      + '(the standing-arm disarm) and the sha-pinned merge PUT are merge-class '
      + 'operations and a contents: read GITHUB_TOKEN answers them 403 "Resource '
      + 'not accessible by integration" (observed live on gate run 43168554157 '
      + '[disarm, on a blocked head]; the enable mutation failed the same way on '
      + 'run 43167467546 before d25b3e87 removed it)',
  );
});

test('REGRESSION: the gate workflow keeps its check/status/label write permissions', () => {
  const perms = workflowPermissions();
  assert.ok(perms.checks, 'checks: permission must be present (non-colliding rich report check run)');
  assert.equal(
    perms.statuses,
    'write',
    'statuses: write must be present — the required attestation context is published via the Commit Status API so it can never be shadowed by later check suites (PR #154/#156 405 fix)',
  );
  assert.ok(perms['pull-requests'], 'pull-requests: permission must be present (label reconciliation)');
  assert.ok(perms.issues, 'issues: permission must be present (label reconciliation)');
});

test('REGRESSION (PR #156): pull_request_target omits edited/labeled/unlabeled (never affect gate verdict, only spawn redundant suites)', () => {
  const text = readFileSync(WORKFLOW, 'utf8');
  const m = text.match(/pull_request_target:[\s\S]*?types:\s*\[([^\]]+)\]/);
  assert.ok(m, 'pull_request_target.types must exist');
  const types = m[1].split(',').map((s) => s.trim());
  for (const noisy of ['edited', 'labeled', 'unlabeled']) {
    assert.ok(!types.includes(noisy), `pull_request_target.types must not include "${noisy}"`);
  }
  for (const required of ['opened', 'reopened', 'synchronize', 'ready_for_review', 'auto_merge_enabled']) {
    assert.ok(types.includes(required), `pull_request_target.types must keep "${required}"`);
  }
});

test('the permissions block is at workflow scope (not per-job), so every path gets it', () => {
  // If the block moved into a job, the arming step could inherit a narrower
  // default. Assert the top-level block exists, that no indented
  // (job-scoped) `permissions:` key exists anywhere — in EITHER spelling:
  // long-form `  permissions:` or short-form `  permissions: {}` /
  // `  permissions: read-all` — and that the parsed block actually captured
  // every `key: value` line that follows it, so a capture truncated by a
  // regex bug cannot silently drop permissions either.
  const text = readFileSync(WORKFLOW, 'utf8');
  const topLevel = /^permissions:/m;
  assert.ok(topLevel.test(text), 'top-level permissions: block must exist');
  // A job-scoped block is a `permissions:` KEY indented by at least one space,
  // whatever follows the colon (nothing, an inline map, or a scope keyword).
  // The regex is anchored at line start and requires the colon to directly
  // follow `permissions`, so `permissions:` inside a comment or a plain word
  // like "permission:" does not match.
  const jobScoped = /^[ \t]+permissions:( |$)/m;
  assert.ok(
    !jobScoped.test(text),
    'no job-scoped permissions: block (long- or short-form) may narrow the gate token',
  );

  // The parser must see every permission line in the real block. Recount
  // STRUCTURALLY — every indented, non-comment line between `permissions:`
  // and the first non-indented line — rather than re-using the parser's own
  // token regex, so the check is independent: a regex bug that truncated both
  // identically would be caught here, not pass vacuously. Trade-off, accepted
  // for a pin test: legitimate edits that put a blank line inside the block,
  // or an inline trailing comment on a permission line, fail LOUD here and
  // must be reconciled by hand — that is this test doing its job.
  const after = text.slice(text.search(/^permissions:/m)).split('\n');
  const expectedKeys = [];
  for (let i = 1; i < after.length; i += 1) {
    const line = after[i];
    if (!/^[ \t]+\S/.test(line)) break; // first non-indented line ends the block
    if (/^[ \t]+#/.test(line)) continue; // indented comments are not keys
    expectedKeys.push(line.trim().split(':')[0]);
  }
  // >= 3 because `contents`/`checks`/`pull-requests`/`issues` are the gate's
  // operating set; a block with fewer keys than that is not this gate.
  assert.ok(expectedKeys.length >= 3, 'expected to find the gate permission keys');
  const parsed = workflowPermissions();
  for (const key of expectedKeys) {
    assert.ok(parsed[key] !== undefined, `parser must capture the "${key}:" permission line`);
  }
});

test('the gate JOB is not named gate (a job id becomes a check-run that pins every PR at UNSTABLE)', () => {
  const text = readFileSync(WORKFLOW, "utf8");
  const jobs = text.slice(text.indexOf("\njobs:"));
  const jobIds = jobs.split("\n").filter((l) => /^ {2}[A-Za-z0-9_-]+:$/.test(l)).map((l) => l.trim().replace(":", ""));
  assert.ok(jobIds.length > 0, "expected to parse at least one job id");
  assert.ok(!jobIds.includes("gate"), `no job may be named gate - it collides with the merge gates own check-run name (found: ${jobIds.join(", ")})`);
  assert.ok(jobIds.includes("evaluate"), `expected the gate job id to be evaluate (found: ${jobIds.join(", ")})`);
});

// REGRESSION (ticket 8eb3b4c7): the OPTIONAL arm-only merge token must be wired to
// the evaluate step — and nowhere else.
//
// WHY THIS PIN. The gate's GITHUB_TOKEN is an App installation token, which GitHub
// refuses for merges that modify workflow files ("without workflows permission",
// observed verbatim on gate run 44868773028 / PR #145); the fix routes ONLY the
// sha-pinned merge PUT through the MAINTAINER_MERGE_TOKEN secret. Two jobs: the
// secret is MAPPED in the evaluate step's env (deleting the env line fails this —
// verified by mutation while writing this test), and the `secrets.` mapping appears
// NOWHERE else in the workflow, so no other step can grow a reference the
// merge-arm-only design does not cover. Prose mentions in comments are allowed —
// only a second MAPPING is a leak.
test('REGRESSION (8eb3b4c7): the OPTIONAL arm-only merge token is mapped in the evaluate step and nowhere else', () => {
  const text = readFileSync(WORKFLOW, 'utf8');
  const mappings = text.match(/\$\{\{ secrets\.MAINTAINER_MERGE_TOKEN \}\}/g) || [];
  assert.equal(
    mappings.length,
    1,
    `secrets.MAINTAINER_MERGE_TOKEN must be mapped exactly once (the evaluate step env) — found ${mappings.length}`,
  );
  const stepStart = text.indexOf('- name: Evaluate and publish the verdict');
  assert.ok(stepStart !== -1, 'evaluate step not found');
  const nextStep = text.indexOf('\n      - name: ', stepStart + 1);
  const step = text.slice(stepStart, nextStep === -1 ? text.length : nextStep);
  assert.match(
    step,
    /^\s+MAINTAINER_MERGE_TOKEN: \$\{\{ secrets\.MAINTAINER_MERGE_TOKEN \}\}$/m,
    'the evaluate step env must map MAINTAINER_MERGE_TOKEN to the repository secret',
  );
  assert.match(step, /^\s+GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m, 'the restricted GITHUB_TOKEN mapping must remain');
});

// REGRESSION (MG-2, 8eb3b4c7 follow-up): the gate must keep `actions: write` so it
// can dispatch maintainer-postmerge after a merge IT landed. A GITHUB_TOKEN-authored
// merge commit fires no push events (PR #149's merge commit 8fe6a263 carried zero
// push-triggered suites; PR #147's bot-landed native-auto-merge commit carried zero
// ci.yml runs too — its nine check runs were the gate's own evaluate runs), so
// without the dispatch — which the actions:write permission enables — a gate-landed
// merge runs no post-merge verification at all.
test('REGRESSION (MG-2): the gate workflow grants actions: write so it can dispatch the post-merge verification', () => {
  const perms = workflowPermissions();
  assert.equal(perms.actions, 'write', 'the gate must be able to workflow_dispatch maintainer-postmerge for a merge it landed');
});

// REGRESSION (MG-2 blocker fix, adversarial review of PR #150, 2026-11-21): the
// dispatched post-merge verification must be able to PASS for a gate-landed
// merge. A GITHUB_TOKEN-authored merge commit carries NO check runs (it fires no
// push events), so verifying the required checks on the merge commit alone can
// never succeed — observed live on PR #149's merge 8fe6a263, where the real
// postmerge.mjs answered verdict:"failed", exit 1, `absent:` ×4. The gate's
// dispatch now carries the ATTESTED PR HEAD, and postmerge verifies on it when
// tree(merge) === tree(head) — the squash of a head current with base.
//
// FAIL-FIRST (verified by mutation while writing this test): removing the `head`
// input declaration, or the HEAD_SHA env mapping, makes this test fail.
const POSTMERGE_WORKFLOW = join(HERE, '..', 'workflows', 'maintainer-postmerge.yml');

test('REGRESSION (MG-2 fix): maintainer-postmerge.yml carries the attested PR head through to postmerge.mjs', () => {
  const text = readFileSync(POSTMERGE_WORKFLOW, 'utf8');
  assert.match(
    text,
    /^      head:\n        description: Attested PR head sha/m,
    'the workflow_dispatch inputs must declare `head`',
  );
  assert.match(
    text,
    /HEAD_SHA: \$\{\{ github\.event\.inputs\.head \|\| '' \}\}/,
    'the verify step must export the head sha to postmerge.mjs as HEAD_SHA',
  );
  assert.match(text, /MERGE_SHA: \$\{\{ github\.event\.inputs\.sha \|\| github\.sha \}\}/, 'the merge sha input wiring must remain');
});

// REGRESSION (adversarial review of PR #150, note): the concurrency group and
// the artifact name are keyed on the sha being VERIFIED, not on github.sha — a
// dispatch's github.sha is the branch head it ran on, which can diverge from
// the merge commit under verification, and the §10 audit trail names the
// artifact `postmerge-<verified sha>`.
test('REGRESSION: postmerge concurrency and artifact key on the VERIFIED sha, not github.sha', () => {
  const text = readFileSync(POSTMERGE_WORKFLOW, 'utf8');
  assert.match(text, /group: maintainer-postmerge-\$\{\{ github\.event\.inputs\.sha \|\| github\.sha \}\}/);
  assert.match(text, /name: postmerge-\$\{\{ github\.event\.inputs\.sha \|\| github\.sha \}\}/);
});

// REGRESSION (adversarial review of PR #154, finding M2 — re-derived at the
// round-2 refreshed head 9d27d71): `maintainer-approve.yml` must keep
// `pull-requests: read`. approve.mjs reads the PR and its files with the run's
// GITHUB_TOKEN (getPr → GET /pulls/{n}, getFiles → GET /pulls/{n}/files); with
// ANY permissions block present, every scope not named in it is `none`, so a
// future "least-privilege cleanup" that drops the scope 403s the documented
// approval path — exactly the defect M2 was (the workflow shipped without it).
// The App's OWN identity never flows through this token (it comes from the
// environment-scoped secret), so `read` is the full requirement here.
//
// Like the maintainer-gate.yml pins above, this reads the REAL workflow file
// (not a fixture) and fails only on REMOVAL — adding a scope never fights it.
// FAIL-FIRST (verified by mutation while writing this test): deleting the
// `pull-requests: read` line makes this test fail; deleting the whole
// permissions block makes the parser throw.
const APPROVE_WORKFLOW = join(HERE, '..', 'workflows', 'maintainer-approve.yml');

function approveWorkflowPermissions() {
  const lines = readFileSync(APPROVE_WORKFLOW, 'utf8').split('\n');
  const start = lines.findIndex((l) => /^permissions:\s*$/.test(l));
  if (start === -1) {
    throw new Error('no top-level permissions: block found in maintainer-approve.yml');
  }
  const entries = {};
  for (const line of lines.slice(start + 1)) {
    // The block ends at the first non-indented line (comment lines inside the
    // block are skipped rather than parsed — this block documents itself).
    if (line && !/^\s/.test(line)) break;
    const kv = line.trim().match(/^([\w-]+):\s*(\w+)$/);
    if (kv) entries[kv[1]] = kv[2];
  }
  return entries;
}

test('REGRESSION (M2): maintainer-approve.yml keeps pull-requests: read so approve.mjs can read the PR', () => {
  const perms = approveWorkflowPermissions();
  assert.equal(
    perms['pull-requests'],
    'read',
    'maintainer-approve.yml must grant pull-requests: read — approve.mjs reads the PR and its files '
      + 'with the run GITHUB_TOKEN, and with a permissions block present every unnamed scope is none, '
      + 'so omitting it 403s the documented approval path (adversarial review M2 on PR #154). '
      + 'The App\'s own identity comes from the environment-scoped secret, not this token.',
  );
  assert.equal(
    perms.contents,
    'read',
    'the run token needs contents: read for the pinned default-branch checkout',
  );
  assert.equal(
    perms.actions,
    'write',
    'maintainer-approve.yml must grant actions: write so approve.mjs can workflow_dispatch maintainer-gate.yml immediately after posting the identity-bound approval',
  );
});
