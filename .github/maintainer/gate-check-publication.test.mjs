// Behavioural tests for SUITE-INDEPENDENT verdict publication (publishCheck).
//
// WHY THIS FILE EXISTS (2026-11-22 PR #154; root fix 2026-11-24 PR #154/#156).
// GitHub's Checks API (`POST /repos/{o}/{r}/check-runs`) has no `check_suite_id`
// parameter (community discussion #24616) and always places API-created check
// runs in the EARLIEST `github-actions` check suite for `head_sha`. Whenever
// `Maintainer · exact-head gate` creates the earliest suite and ANY later
// `pull_request_target` event (`reopened` on PR #154, `edited` on PR #156) opens
// a newer suite for the same workflow, GitHub supersedes the earliest suite and
// branch protection permanently returns:
//   405 `Required status check "maintainer · exact-head attestation" is expected.`
// even when fresh check runs are POSTed per cycle (verified live on PR #154
// after PR #157 and again on PR #156 head 596e9cb).
//
// publishCheck now publishes the authoritative required context (`self_check_name`)
// via the Commit Status API (`POST /repos/{o}/{r}/statuses/{sha}`), which is
// keyed directly on `(head_sha, context)` with NO check-suite association, so it
// can NEVER be shadowed by later workflow runs, PR edits, or reopens. The rich
// markdown breakdown is published best-effort to a separate, NON-COLLIDING Check
// Run (`maintainer · verdict report`, `neutral` on block / `success` on pass)
// and to `$GITHUB_STEP_SUMMARY`.
//
// FAIL-FIRST: reverting publishCheck to POST `policy.self_check_name` to
// `/check-runs` instead of `/statuses/{sha}` fails the status-transport,
// non-colliding-report, repeated-cycles, annotateCheck, and failVerdictCheck
// tests below — reproducing the exact PR #154/#156 suite-shadowing defect.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REPORT_CHECK_NAME,
  annotateCheck,
  failVerdictCheck,
  publishCheck,
  statusDescription,
} from '../../scripts/maintainer/gate-run.mjs';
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

function blockResult(reasons = ['check_not_green:backend · jest=failure']) {
  return {
    decision: 'block',
    reasons,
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

test('PR #154/#156 shadowed-suite fix: required context is published via Commit Status API (never a same-name check run)', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        existingRunRoute,
        ['POST', `/statuses/${SHA}`, { json: { id: 901 } }],
        ['POST', '/check-runs', { json: { id: 222 } }],
        ['PATCH', '/check-runs/', { json: { id: 111 } }],
      ],
      async (calls) => {
        const out = await publishCheck(PR, passResult(), POLICY);
        assert.deepEqual(out, {
          published: true,
          id: 901,
          status_id: 901,
          context: NAME,
          check_run_id: 222,
          transport: 'commit_status',
        });
        assert.equal(calls.filter((c) => c.method === 'GET').length, 0, 'publication is read-free');
        assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0, 'never PATCHes across cycles');

        const statusPosts = calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/repos/${REPO}/statuses/${SHA}`));
        assert.equal(statusPosts.length, 1, 'authoritative verdict goes to POST /statuses/{sha}');
        assert.equal(statusPosts[0].body.context, NAME);
        assert.equal(statusPosts[0].body.state, 'success');
        assert.match(statusPosts[0].body.description, /^PASS — fc41dff7/);
        assert.ok(statusPosts[0].body.description.length <= 140);
        assert.equal(statusPosts[0].body.target_url, `https://github.com/${REPO}/actions`);

        const checkPosts = calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/repos/${REPO}/check-runs`));
        assert.equal(checkPosts.length, 1, 'rich report check run uses a non-colliding name');
        assert.equal(checkPosts[0].body.name, REPORT_CHECK_NAME);
        assert.notEqual(checkPosts[0].body.name, NAME, 'must never create a check run under the required context name');
        assert.equal(checkPosts[0].body.conclusion, 'success');
      },
    );
  });
});

test('repeated evaluation cycles: BLOCK publishes failure Commit Status + neutral report check run (never pins UNSTABLE)', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        existingRunRoute,
        ['POST', `/statuses/${SHA}`, { json: (body, calls) => ({ id: 900 + calls.filter((c) => c.url.includes('/statuses/')).length }) }],
        ['POST', '/check-runs', { json: (body, calls) => ({ id: 220 + calls.filter((c) => c.url.includes('/check-runs')).length }) }],
      ],
      async (calls) => {
        const first = await publishCheck(PR, passResult(), POLICY);
        const second = await publishCheck(PR, blockResult(), POLICY);
        assert.equal(first.published, true);
        assert.equal(second.published, true);
        assert.notEqual(first.status_id, second.status_id);

        const statusPosts = calls.filter((c) => c.url.includes(`/statuses/${SHA}`));
        assert.equal(statusPosts.length, 2);
        assert.equal(statusPosts[0].body.state, 'success');
        assert.equal(statusPosts[1].body.state, 'failure');
        assert.match(statusPosts[1].body.description, /^BLOCK — 1 reason/);

        const reportPosts = calls.filter((c) => c.url.includes('/check-runs'));
        assert.equal(reportPosts.length, 2);
        assert.equal(reportPosts[0].body.conclusion, 'success');
        assert.equal(reportPosts[1].body.conclusion, 'neutral', 'non-required report check run uses neutral on block');
      },
    );
  });
});

test('best-effort report check run: a 403 on POST /check-runs (e.g. PAT) still counts as delivered when Commit Status succeeded', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        ['POST', `/statuses/${SHA}`, { json: { id: 905 } }],
        ['POST', '/check-runs', { status: 403, json: { message: 'You must authenticate via a GitHub App.' } }],
      ],
      async () => {
        const out = await publishCheck(PR, passResult(), POLICY);
        assert.deepEqual(out, {
          published: true,
          id: 905,
          status_id: 905,
          context: NAME,
          check_run_id: null,
          transport: 'commit_status',
        });
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: out, autoMerge: null, merge: null }), 0);
      },
    );
  });
});

test('statusDescription collapses whitespace and enforces GitHub\'s 140-character Commit Status ceiling', () => {
  const longReasons = Array.from({ length: 12 }, (_, i) => `check_not_green:very_long_check_name_${i}=failure`);
  const desc = statusDescription(`BLOCK — 12 reason(s):\n${longReasons.join(', ')}`);
  assert.ok(desc.length <= 140, `expected <= 140 chars, got ${desc.length}`);
  assert.doesNotMatch(desc, /\n/);
  assert.ok(desc.endsWith('…'));
});

test('checkVerdictFor reads the FRESH run as the verdict — newest wins across accumulated cycles (CI checks)', () => {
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

test('a permission-shaped 403 on Commit Status is still the documented honest skip — classified, never a crash, exit 0', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [['POST', `/statuses/${SHA}`, { status: 403, json: { message: 'Resource not accessible by integration' } }]],
      async () => {
        const out = await publishCheck(PR, passResult(), POLICY);
        assert.equal(out.published, false);
        assert.equal(out.reason, 'token_cannot_create_check_runs');
        assert.match(out.note, /statuses: write/);
        assert.equal(
          jobExitCode({ decision: 'pass', checkRunId: out, autoMerge: null, merge: null }),
          0,
          'a read-only dry run still delivered the verdict (documented skip, exit 0)',
        );
      },
    );
  });
});

test('in-cycle annotateCheck updates BOTH the Commit Status description and THIS cycle\'s report check run', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        ['POST', `/statuses/${SHA}`, { json: (body, calls) => ({ id: 900 + calls.filter((c) => c.url.includes('/statuses/')).length }) }],
        ['POST', '/check-runs', { json: { id: 222 } }],
        ['PATCH', '/check-runs/222', { json: { id: 222 } }],
      ],
      async (calls) => {
        const checkId = await publishCheck(PR, passResult(), POLICY);
        const out = await annotateCheck(checkId, PR, passResult(), 'merge-arm: workflow_files_no_merge_token', POLICY);
        assert.equal(out.published, true);
        const statusPosts = calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/statuses/${SHA}`));
        assert.equal(statusPosts.length, 2, 'initial status + annotated status');
        assert.equal(statusPosts[1].body.state, 'success');
        assert.match(statusPosts[1].body.description, /merge-arm: workflow_files_no_merge_token/);
        const patches = calls.filter((c) => c.method === 'PATCH');
        assert.equal(patches.length, 1);
        assert.ok(patches[0].url.endsWith('/check-runs/222'), 'the PATCH targets THIS cycle\'s report check run');
      },
    );
  });
});

test('in-cycle failVerdictCheck with commit_status transport POSTs a failure Commit Status + PATCHes the report check run as neutral', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        ['POST', `/statuses/${SHA}`, { json: (body, calls) => ({ id: 950 + calls.filter((c) => c.url.includes('/statuses/')).length }) }],
        ['POST', '/check-runs', { json: { id: 333 } }],
        ['PATCH', '/check-runs/333', { json: { id: 333 } }],
      ],
      async (calls) => {
        const checkId = await publishCheck(PR, passResult(), POLICY);
        assert.equal(checkId.context, NAME);
        // Works even when policy is omitted because publishCheck records context.
        const out = await failVerdictCheck(checkId, PR, passResult(), 'unconfirmed native auto-merge refusal');
        assert.equal(out.failed, true);
        assert.equal(out.transport, 'commit_status');
        const statusPosts = calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/statuses/${SHA}`));
        assert.equal(statusPosts.length, 2);
        assert.equal(statusPosts[1].body.context, NAME);
        assert.equal(statusPosts[1].body.state, 'failure');
        assert.match(statusPosts[1].body.description, /PASS withheld/);
        const patches = calls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/333'));
        assert.equal(patches.length, 1);
        assert.equal(patches[0].body.conclusion, 'neutral', 'non-required report check stays neutral; required Commit Status enforces failure');
      },
    );
  });
});

test('statusDescription handles astral characters (emoji) without splitting surrogate pairs', () => {
  const input = `${'a'.repeat(138)}🚀tail`;
  const out = statusDescription(input, 140);
  assert.equal(Array.from(out).length, 140);
  assert.ok(out.endsWith('🚀…'), `expected intact rocket before ellipsis, got ${JSON.stringify(out.slice(-4))}`);
  assert.equal(out.isWellFormed(), true, 'no lone UTF-16 surrogates');
});

test('annotateCheck and failVerdictCheck fail closed when neither policy nor checkRunId carries context', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter([], async (calls) => {
      const bare = { published: true, id: 901, transport: 'commit_status' };
      const a = await annotateCheck(bare, PR, passResult(), 'merge-arm: test');
      assert.deepEqual(a, { published: false, reason: 'missing_status_context' });
      const f = await failVerdictCheck(bare, PR, passResult(), 'unconfirmed refusal');
      assert.deepEqual(f, { failed: false, reason: 'missing_status_context' });
      assert.equal(calls.length, 0);
    });
  });
});

test('annotateCheck returns published:false when Commit Status POST fails even if report check PATCH succeeds', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [
        ['POST', `/statuses/${SHA}`, { status: 500, json: { message: 'status boom' } }],
        ['PATCH', '/check-runs/222', { json: { id: 222 } }],
      ],
      async () => {
        const checkId = { published: true, id: 901, status_id: 901, context: NAME, check_run_id: 222, transport: 'commit_status' };
        const out = await annotateCheck(checkId, PR, passResult(), 'merge-arm: workflow_files_no_merge_token', POLICY);
        assert.equal(out.published, false);
        assert.equal(out.reason, 'annotation_patch_failed');
        assert.equal(out.report_updated, true);
      },
    );
  });
});

test('failVerdictCheck reports verdict_check_failure_patch_failed honestly when Commit Status POST throws', async () => {
  await withEnv(baseEnv, async () => {
    await withRouter(
      [['POST', `/statuses/${SHA}`, { status: 500, json: { message: 'status write down' } }]],
      async () => {
        const checkId = { published: true, id: 901, status_id: 901, context: NAME, check_run_id: 222, transport: 'commit_status' };
        const out = await failVerdictCheck(checkId, PR, passResult(), 'unconfirmed refusal', POLICY);
        assert.equal(out.failed, false);
        assert.equal(out.reason, 'verdict_check_failure_patch_failed');
        assert.match(out.note, /standing arm must be removed manually/);
      },
    );
  });
});
