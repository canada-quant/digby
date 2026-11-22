// Behavioural tests for FRESH-PER-CYCLE verdict check publication (publishCheck).
//
// WHY THIS FILE EXISTS (2026-11-22, PR #154). publishCheck used to PATCH the newest
// existing `maintainer · exact-head attestation` run in place ("newest slot first",
// mirroring checkVerdictFor). A check run's CHECK-SUITE association is fixed at
// CREATION, so a verdict PATCHed onto an earlier evaluation cycle's run stays in
// that earlier cycle's suite — and branch protection resolves required contexts
// against the CURRENT suites for the head sha. PR #154 (head fc41dff, gate PASS,
// all five required contexts green) had every later verdict PATCHed onto its 10:30Z
// run (id 137178459152, suite 121817396930) while CI re-runs opened newer suites
// (121921996189 / 121925301013), and the sha-pinned merge PUT answered 405
// `Required status check "maintainer · exact-head attestation" is expected.`
// twice (gate runs 45054974044 / 45056137742) — a PASS no landing path could act
// on. publishCheck now POSTs a fresh run per evaluation cycle; these tests pin
// that contract from every side that can regress:
//
//   - the shadowed-suite shape (an existing same-name run must NOT divert the
//     verdict into a PATCH),
//   - repeated cycles (each POSTs its OWN run; publication no longer READS
//     existing runs, so nothing can steer it back to a PATCH),
//   - checkVerdictFor read-back (the newest run IS the verdict — the property
//     that makes accumulating runs safe),
//   - the legacy-PR and PAT-refusal edges (unchanged semantics),
//   - and the in-cycle PATCH consumers (annotateCheck lands on THIS cycle's run).
//
// FAIL-FIRST: restoring the PATCH-in-place branch (look up existing same-name
// runs, sort newest-first, PATCH the newest) takes the shadowed-suite and
// repeated-cycles tests from pass to fail — the gate would PATCH /check-runs/111
// instead of POSTing, no fresh run would exist in the current suite, and the GET
// the lookup performs would be recorded (the suite pins publication as
// read-free). Exactly the PR #154 405 shape returns.
//
// BEHAVIOURAL: the transport is stubbed at global fetch (the single egress of
// gh.mjs api()), so the real envelope-shaping and error-classification code runs.
// The router matches on METHOD as well as URL: `POST .../check-runs` (create) and
// `PATCH .../check-runs/{id}` (in-cycle annotation) share a URL prefix, so a
// URL-only router could not tell them apart.

import test from 'node:test';
import assert from 'node:assert/strict';

import { annotateCheck, publishCheck } from '../../scripts/maintainer/gate-run.mjs';
import { checkVerdictFor, jobExitCode } from '../../.github/maintainer/gate.mjs';

const REPO = 'canada-quant/digby';
const SHA = 'fc41dff7a68a6f6003b09b7f634094333a83eded';
const NAME = 'maintainer · exact-head attestation';

const ENV_KEYS = ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'GATE_DETAILS_URL'];

const baseEnv = {
  GITHUB_REPOSITORY: REPO,
  GITHUB_TOKEN: 'stub-token',
  GATE_DETAILS_URL: undefined,
};

/** Run `fn` with a patched process.env, restoring every key afterwards. */
async function withEnv(patch, fn) {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const PR = { number: 154, title: 'fix(maintainer): gate hardening', head: { sha: SHA } };
const POLICY = { self_check_name: NAME };

function passResult() {
  return {
    decision: 'pass',
    reasons: [],
    notes: [],
    eligible_for_auto_merge: true,
    evidence: { head_sha: SHA, checks: {}, check_run_ids: {}, attestation: null },
  };
}

function blockResult() {
  return {
    decision: 'block',
    reasons: ['check_not_green:backend · jest=failure'],
    notes: [],
    eligible_for_auto_merge: false,
    evidence: { head_sha: SHA, checks: {}, check_run_ids: {}, attestation: null },
  };
}

/** A check run fixture as getCheckRuns()/checkVerdictFor consume them. */
function runFixture(id, conclusion, at, overrides = {}) {
  return { id, name: NAME, head_sha: SHA, status: 'completed', conclusion, started_at: at, completed_at: at, ...overrides };
}

/**
 * Route (method, url-substring) → response, recording every call. Unstubbed
 * combinations THROW (an unstubbed fetch is a missing fixture, not a pass).
 * `handler.json` may be a function (body, calls) → payload, so a route can answer
 * with ids that reflect the calls already made (the repeated-cycles shape).
 */
async function withRouter(routes, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const method = (init && init.method) || 'GET';
    const u = String(url);
    let parsedBody = null;
    if (init && init.body) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    calls.push({ method, url: u, body: parsedBody });
    for (const [m, match, handler] of routes) {
      if (method === m && u.includes(match)) {
        if (handler.throw) throw new Error(handler.throw);
        const payload = typeof handler.json === 'function' ? handler.json(parsedBody, calls) : handler.json;
        return new Response(JSON.stringify(payload), {
          status: handler.status || 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    throw new Error(`unstubbed fetch: ${method} ${u}`);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

// The pre-fix code read the existing runs to find its PATCH target. The fixture
// below stays stubbed so a regression BACK to lookup-and-PATCH fails loudly here:
// the GET is recorded, the PATCH is recorded, and no POST exists to satisfy the
// assertions. The fixed code never fetches this route at all.
const existingRunRoute = [
  'GET',
  '/check-runs',
  {
    json: {
      total_count: 1,
      check_runs: [runFixture(111, 'success', '2026-11-22T10:30:19Z')],
    },
  },
];

test('the PR #154 shadowed-suite shape: an existing same-name run on the head does NOT divert the verdict into a PATCH — a fresh run is POSTed into the current cycle', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        existingRunRoute,
        ['POST', '/check-runs', { json: { id: 222 } }],
        ['PATCH', '/check-runs/', { json: { id: 111 } }],
      ],
      async (calls) => {
        const out = await publishCheck(PR, passResult(), POLICY);
        assert.deepEqual(out, { published: true, id: 222 });
        const posts = calls.filter((c) => c.method === 'POST');
        const patches = calls.filter((c) => c.method === 'PATCH');
        assert.equal(posts.length, 1, 'exactly one POST — the fresh per-cycle run');
        assert.equal(patches.length, 0, 'a verdict is never PATCHed across cycles');
        assert.ok(posts[0].url.endsWith(`/repos/${REPO}/check-runs`), 'creation goes to POST /check-runs');
        assert.equal(posts[0].body.name, NAME);
        assert.equal(posts[0].body.head_sha, SHA);
        assert.equal(posts[0].body.status, 'completed');
        assert.equal(posts[0].body.conclusion, 'success');
        assert.match(posts[0].body.output.title, /^PASS — fc41dff7/);
        assert.equal(posts[0].body.details_url, `https://github.com/${REPO}/actions`);
      },
    );
  });
});

test('repeated evaluation cycles: each cycle POSTs its OWN run — never a PATCH, distinct ids, publication reads nothing first', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        existingRunRoute,
        // Sequential ids so the second cycle's run is the NEWEST one, as on a real
        // head where every cycle's run is younger than the last.
        ['POST', '/check-runs', { json: (body, calls) => ({ id: 221 + calls.filter((c) => c.method === 'POST').length }) }],
        ['PATCH', '/check-runs/', { json: { id: 111 } }],
      ],
      async (calls) => {
        const first = await publishCheck(PR, passResult(), POLICY);
        const second = await publishCheck(PR, blockResult(), POLICY);
        assert.deepEqual(first, { published: true, id: 222 });
        assert.deepEqual(second, { published: true, id: 223 });
        const posts = calls.filter((c) => c.method === 'POST');
        assert.equal(posts.length, 2, 'one POST per evaluation cycle');
        assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0, 'never a PATCH');
        assert.equal(calls.filter((c) => c.method === 'GET').length, 0, 'publication is read-free — nothing can steer it back to a PATCH');
        assert.equal(posts[0].body.conclusion, 'success');
        assert.equal(posts[1].body.conclusion, 'failure');
        assert.match(posts[1].body.output.title, /^BLOCK — 1 reason/);
      },
    );
  });
});

test('checkVerdictFor reads the FRESH run as the verdict — newest wins across accumulated cycles (the PR #154 read-back)', () => {
  const old = runFixture(111, 'success', '2026-11-22T10:30:19Z');
  const fresh = runFixture(222, 'failure', '2026-11-22T18:25:38Z');
  const v = checkVerdictFor(NAME, [old, fresh], SHA);
  assert.equal(v.verdict, 'failure');
  assert.equal(v.ok, false);
  assert.equal(v.run.id, 222);

  const v2 = checkVerdictFor(NAME, [runFixture(111, 'failure', '2026-11-22T10:30:19Z'), runFixture(222, 'success', '2026-11-22T18:25:38Z')], SHA);
  assert.equal(v2.verdict, 'success');
  assert.equal(v2.ok, true);
  assert.equal(v2.run.id, 222);

  // A same-name run on ANOTHER head is stale, never a verdict for this head.
  assert.equal(checkVerdictFor(NAME, [runFixture(111, 'success', '2026-11-22T10:30:19Z', { head_sha: '0000000000000000000000000000000000000000' })], SHA).verdict, 'stale');
  assert.equal(checkVerdictFor(NAME, [], SHA).verdict, 'missing');
});

test('a LEGACY pull request is never published — mayMutate honoured before any fetch', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter([], async (calls) => {
      const legacy = passResult();
      legacy.evidence.legacy = true;
      const out = await publishCheck(PR, legacy, POLICY);
      assert.deepEqual(out, { published: false, skipped: 'legacy_pr' });
      assert.equal(calls.length, 0, 'not even a read');
    });
  });
});

test('a PAT-shaped 403 is still the documented honest skip — classified, never a crash, and the verdict still counts as delivered', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [['POST', '/check-runs', { status: 403, json: { message: 'You must authenticate via a GitHub App.' } }]],
      async () => {
        const out = await publishCheck(PR, passResult(), POLICY);
        assert.equal(out.published, false);
        assert.equal(out.reason, 'token_cannot_create_check_runs');
        assert.match(out.note, /personal access token/);
        assert.equal(
          jobExitCode({ decision: 'pass', checkRunId: out, autoMerge: null, merge: null }),
          0,
          'a PAT dry run still delivered the verdict (documented skip, exit 0)',
        );
      },
    );
  });
});

test('in-cycle consumers PATCH THIS cycle\'s fresh run — the annotation lands on the current suite\'s run, never an older cycle\'s', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        ['POST', '/check-runs', { json: { id: 222 } }],
        ['PATCH', '/check-runs/222', { json: { id: 222 } }],
      ],
      async (calls) => {
        const checkId = await publishCheck(PR, passResult(), POLICY);
        const out = await annotateCheck(checkId, PR, passResult(), 'merge-arm: workflow_files_no_merge_token');
        assert.deepEqual(out, { published: true, id: 222 });
        const patches = calls.filter((c) => c.method === 'PATCH');
        assert.equal(patches.length, 1);
        assert.ok(patches[0].url.endsWith('/check-runs/222'), 'the PATCH targets the FRESH run publishCheck just returned');
      },
    );
  });
});
