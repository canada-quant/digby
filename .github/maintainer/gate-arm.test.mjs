// Behavioural tests for the enableAutoMerge arm-CONFIRMATION and merge FALLBACK in
// gate-run.mjs.
//
// WHY THIS FILE EXISTS (observed live, 2026-11-20): two gate runs exposed opposite
// failures of the old `if (body && body.errors) return { enabled: false }` handling:
//   - run 874 (PR #147): the arm SUCCEEDED — github-actions[bot] squash-merged at
//     19:31:26Z — while the response also carried the GraphQL error "Resource not
//     accessible by integration". The old code returned {enabled:false} on ANY
//     body.errors and never looked at body.data, misreporting its own successful
//     arm as failed.
//   - run 870 (PR #146): a PASS evaluated after every required check was already
//     green, so GitHub refused the arm with "Pull request Pull request is in clean
//     status" — native auto-merge can never fire in that shape, and the PR sat
//     mergeable until a manual API merge landed it.
// They are BEHAVIOURAL: the transport is stubbed at global fetch (the single egress
// point of gh.mjs `api()`), so the real envelope-shaping code runs. Routes match on
// BOTH the URL and the JSON body, because the arm mutation and the live-state query
// share the /graphql endpoint.
//
// FAIL-FIRST: reverting enableAutoMerge to the old error handling (return
// {enabled:false} on any body.errors; no live-state read; no fallback) fails five
// of the eight tests (1, 2, 3, 5 and 6). Removing only the merge fallback fails
// the second. Removing only the payload/live-state confirmation fails the first,
// third and fifth.

import test from 'node:test';
import assert from 'node:assert/strict';

import { enableAutoMerge } from '../../scripts/maintainer/gate-run.mjs';

const REPO = 'canada-quant/digby';
const SHA = '48343c97d4b0b555b21f54ecd8971530505e7e9d';
const PR_OBJ = {
  number: 23,
  node_id: 'PR_node_23',
  title: 'fix(maintainer): arm confirmation',
  head: { sha: SHA },
  base: { sha: 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1' },
};
const PASS_RESULT = {
  decision: 'pass',
  eligible_for_auto_merge: true,
  reasons: [],
  notes: [],
  evidence: { head_sha: SHA },
};
const LEGACY_RESULT = { ...PASS_RESULT, eligible_for_auto_merge: false, evidence: { head_sha: SHA, legacy: true } };
const BLOCK_RESULT = { ...PASS_RESULT, eligible_for_auto_merge: false, decision: 'block' };
const POLICY = { merge_method: 'squash' };

/** Routes: [urlSubstring, bodySubstring|null, handler]; handler = {status, json} | {throw}. */
async function stubFetch(routes, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const bodyText = init && init.body ? String(init.body) : '';
    calls.push({ url: u, method: (init && init.method) || 'GET', body: bodyText });
    for (const [match, handler] of routes) {
      const [urlPart, bodyPart] = match;
      if (!u.includes(urlPart)) continue;
      if (bodyPart && !bodyText.includes(bodyPart)) continue;
      if (handler.throw) throw new Error(handler.throw);
      return new Response(JSON.stringify(handler.json), {
        status: handler.status || 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unstubbed fetch: ${u} ${bodyText.slice(0, 140)}`);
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

// The arm mutation and the live-state query both POST /graphql — distinguish by body.
const ARM = ['/graphql', 'enablePullRequestAutoMerge'];
const DISARM = ['/graphql', 'disablePullRequestAutoMerge'];
const READ = ['/graphql', 'query($owner'];
const MERGE = [`/repos/${REPO}/pulls/23/merge`, null];

test('run-874 shape: GraphQL errors AND a successful payload — the arm is reported ENABLED, no fallback', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [
          ARM,
          {
            json: {
              errors: [{ message: 'Resource not accessible by integration' }],
              data: {
                enablePullRequestAutoMerge: {
                  pullRequest: { number: 23, autoMergeRequest: { enabledAt: '2026-11-20T19:31:20Z' } },
                },
              },
            },
          },
        ],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, true, 'payload proof must win over GraphQL errors');
        assert.match(r.reason || '', /despite GraphQL errors/);
        assert.equal(calls.filter((c) => c.url.includes('/pulls/23/merge')).length, 0, 'an armed arm must not fire the merge fallback');
        assert.equal(calls.filter((c) => c.body.includes('query($owner')).length, 0, 'payload proof suffices — no live-state read');
      },
    );
  });
});

test('run-870 shape: "clean status" arm refusal on an all-green PASS — live state confirms not armed, sha-pinned merge fallback fires', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [ARM, { json: { errors: [{ message: 'Pull request Pull request is in clean status' }], data: { enablePullRequestAutoMerge: null } } }],
        [READ, { json: { data: { repository: { pullRequest: { autoMergeRequest: null } } } } }],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false);
        assert.match(r.reason, /clean status/);
        assert.ok(r.fallback_merge, 'a refused arm on a PASS must fall back to the sha-pinned merge');
        assert.equal(r.fallback_merge.merged, true);
        const put = calls.find((c) => c.url.includes('/pulls/23/merge'));
        assert.ok(put, 'a merge PUT was made');
        assert.equal(put.method, 'PUT');
        assert.equal(JSON.parse(put.body).sha, SHA, 'the fallback merge is pinned to the exact evaluated head');
        assert.equal(JSON.parse(put.body).merge_method, 'squash');
      },
    );
  });
});

test('errors with NO payload but a secretly-armed live state — confirmed ENABLED from live state, no fallback', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [ARM, { json: { errors: [{ message: 'Resource not accessible by integration' }] } }],
        [READ, { json: { data: { repository: { pullRequest: { autoMergeRequest: { enabledAt: '2026-11-20T19:31:00Z' } } } } } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, true, 'the live state must override a pessimistic error-only read');
        assert.match(r.reason || '', /live state/);
        assert.equal(calls.filter((c) => c.url.includes('/pulls/23/merge')).length, 0, 'an armed arm must not fire the merge fallback');
      },
    );
  });
});

test('clean success: payload proof, no errors — enabled, and no extra calls', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [
          ARM,
          {
            json: {
              data: {
                enablePullRequestAutoMerge: {
                  pullRequest: { number: 23, autoMergeRequest: { enabledAt: '2026-11-20T19:31:20Z' } },
                },
              },
            },
          },
        ],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, true);
        assert.equal(calls.length, 1, 'success needs exactly one call — the arm mutation');
      },
    );
  });
});

test('arm outcome unconfirmable (live-state read fails too) — failed:true and the fallback still attempts the merge', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [ARM, { json: { errors: [{ message: 'Resource not accessible by integration' }] } }],
        [READ, { json: { errors: [{ message: 'bad credentials' }] } }],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, null, 'unknown state must be reported as unknown, not false');
        assert.equal(r.failed, true);
        assert.match(r.reason, /unconfirmed/);
        assert.equal(r.fallback_merge.merged, true);
      },
    );
  });
});

test('arm call transport failure — live state read decides, fallback covers a not-armed outcome', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [ARM, { throw: 'network down' }],
        [READ, { json: { data: { repository: { pullRequest: { autoMergeRequest: null } } } } }],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false);
        assert.match(r.reason, /arm call failed/);
        assert.equal(r.fallback_merge.merged, true);
      },
    );
  });
});

test('legacy PR: enableAutoMerge mutates nothing (mayMutate honoured before any fetch)', async () => {
  await withRepoEnv(async () => {
    await stubFetch([], async (calls) => {
      const r = await enableAutoMerge(PR_OBJ, LEGACY_RESULT, POLICY);
      assert.deepEqual(r, { skipped: 'legacy_pr' });
      assert.equal(calls.length, 0);
    });
  });
});

test('a BLOCK-side disable never fires the merge fallback', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [DISARM, { json: { errors: [{ message: 'auto-merge is not enabled' }] } }],
        [READ, { json: { data: { repository: { pullRequest: { autoMergeRequest: null } } } } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, BLOCK_RESULT, POLICY);
        assert.equal(r.disarmed, true, 'the disable path is unchanged: error + live state not armed = disarmed');
        assert.equal(r.fallback_merge, undefined, 'a block must never merge');
        assert.equal(calls.filter((c) => c.url.includes('/pulls/23/merge')).length, 0, 'no merge PUT on a block');
      },
    );
  });
});
