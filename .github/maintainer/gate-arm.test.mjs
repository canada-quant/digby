// Behavioural tests for the enableAutoMerge merge-arm step: the UNIVERSAL
// native-auto-merge refusal and the sha-pinned merge it lands (gate-run.mjs). The
// arm-confirmation history below is why the arm was removed.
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
// Ticket d25b3e87 removed the arm entirely: enableAutoMerge now refuses native
// auto-merge on EVERY class (0bae72e6 had refused it on the workflow-file class
// first), reads the live state, disarms whatever is armed, and lands the
// sha-pinned PUT whose merge sha main() dispatches maintainer-postmerge against.
// Those two runs are WHY: an arm that CAN fire fires UNVERIFIED (run 874), and
// an arm that cannot fire stalls the merge (run 870).
//
// FAIL-FIRST: reverting enableAutoMerge to the pre-d25b3e87 ordinary-class
// shape (GraphQL arm on an ordinary PASS, no live-state read, no refusal
// evidence) fails every d25b3e87 test below; reverting only the class scope
// restores exactly the reported bug. The 8eb3b4c7/0bae72e6 section keeps its
// own fail-first note.

import test from 'node:test';
import assert from 'node:assert/strict';

import { enableAutoMerge, annotateCheck, dispatchCI, dispatchPostmerge, failVerdictCheck } from '../../scripts/maintainer/gate-run.mjs';
import { jobExitCode, mergeArmAnnotation, nativeAutoMergeAnnotation, nativeRefusalBlocksMerge } from '../../.github/maintainer/gate.mjs';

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
    calls.push({ url: u, method: (init && init.method) || 'GET', body: bodyText, headers: (init && init.headers) || null });
    for (const [match, handler] of routes) {
      const [urlPart, bodyPart] = match;
      if (!u.includes(urlPart)) continue;
      if (bodyPart && !bodyText.includes(bodyPart)) continue;
      if (handler.throw) throw new Error(handler.throw);
      // A null-body status (204 — GitHub's workflow_dispatch answer) must carry
      // NO body: undici's Response constructor throws on a body with 204, which
      // would fake a transport failure the real API never produces.
      const resBody = handler.json === undefined || handler.json === null ? null : JSON.stringify(handler.json);
      return new Response(resBody, {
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

/**
 * Set the repo/token env, optionally provisioning the arm-only merge token
 * (ticket 8eb3b4c7). With no `mergeToken` option the secret is ABSENT — the
 * documented default, and the kill switch.
 */
async function withRepoEnv(fn, { mergeToken } = {}) {
  const saved = {
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    MAINTAINER_MERGE_TOKEN: process.env.MAINTAINER_MERGE_TOKEN,
  };
  process.env.GITHUB_REPOSITORY = REPO;
  process.env.GITHUB_TOKEN = 'stub-token';
  if (mergeToken === undefined) delete process.env.MAINTAINER_MERGE_TOKEN;
  else process.env.MAINTAINER_MERGE_TOKEN = mergeToken;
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

// 0bae72e6: the workflow-file class reads the LIVE auto-merge state before the
// sha-pinned PUT (the standing-arm refusal). The two payloads below carry
// `autoMergeRequest` exactly as GitHub returns it.
const NOT_ARMED = { json: { data: { repository: { pullRequest: { number: 23, autoMergeRequest: null } } } } };
const ARMED = {
  json: { data: { repository: { pullRequest: { number: 23, autoMergeRequest: { enabledAt: '2026-11-21T00:00:00Z' } } } } },
};
const DISARMED_OK = { json: { data: { disablePullRequestAutoMerge: { pullRequest: { number: 23, autoMergeRequest: null } } } } };
const DISARM_ERROR = { json: { errors: [{ message: 'Resource not accessible by integration' }] } };

test('d25b3e87: an ordinary PASS REFUSES native auto-merge — live state read, no arm mutation, sha-pinned PUT with the restricted run token', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false, 'native auto-merge is never enabled on any class');
        assert.equal(r.native_auto_merge, 'refused');
        assert.equal(r.skipped_arm, 'ordinary_class');
        assert.equal(r.was_armed, false);
        assert.equal(
          calls.filter((c) => c.body.includes('enablePullRequestAutoMerge')).length,
          0,
          'the arm mutation is gone — d25b3e87 removed it from every class',
        );
        const put = calls.find((c) => c.url.includes('/pulls/23/merge'));
        assert.ok(put, 'the refusal must LAND the merge via the sha-pinned PUT');
        assert.equal(put.method, 'PUT');
        assert.equal(JSON.parse(put.body).sha, SHA, 'the merge is pinned to the exact evaluated head');
        assert.equal(JSON.parse(put.body).merge_method, 'squash');
        assert.equal(put.headers.Authorization, 'Bearer stub-token', 'the ordinary class keeps the restricted run token');
        assert.ok(r.fallback_merge && r.fallback_merge.merged === true, 'the shape main() computes mergeOutcome from');
        assert.ok(r.fallback_merge.merge_sha, 'mergeOutcome.merged needs the merge sha the postmerge dispatch is pinned to');
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
        assert.equal(nativeAutoMergeAnnotation(r), null, 'a quiet was_armed:false annotates nothing');
      },
    );
  });
});

test('d25b3e87: a STANDING arm on an ordinary PR is read and DISARMED before the PUT — annotated with the ordinary-class marker, exit 0', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, ARMED],
        [DISARM, DISARMED_OK],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false);
        assert.equal(r.native_auto_merge, 'refused');
        assert.equal(r.was_armed, true, 'the standing arm is REPORTED, not silently skipped');
        assert.equal(r.disarm.disarmed, true);
        const readAt = calls.findIndex((c) => c.url.includes('/graphql') && c.body.includes('query($owner'));
        const disarmAt = calls.findIndex((c) => c.body.includes('disablePullRequestAutoMerge'));
        const putAt = calls.findIndex((c) => c.url.includes('/pulls/23/merge'));
        assert.ok(readAt !== -1 && disarmAt !== -1 && putAt !== -1, 'read → disarm → PUT');
        assert.ok(readAt < disarmAt && disarmAt < putAt, 'the standing arm is disabled BEFORE the merge PUT fires');
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: ordinary_native_auto_merge_disabled/);
        assert.match(ann, /ordinary PR/);
        assert.doesNotMatch(ann, /refusal_failed/);
        assert.equal(nativeRefusalBlocksMerge(r, r.fallback_merge), false, 'a confirmed disarm does not block');
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
      },
    );
  });
});

test('d25b3e87 fail-closed: an UNREADABLE live state on an ordinary PR whose PUT does not merge — was_armed null, BLOCK via the required check, exit 1', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, { json: { errors: [{ message: 'bad credentials' }] } }],
        [MERGE, { json: { merged: false, message: 'Pull Request is not mergeable' } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false);
        assert.equal(r.was_armed, null, 'never assumed to mean "no arm"');
        assert.equal(r.disarm.failed, true);
        assert.equal(r.fallback_merge.merged, false);
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: ordinary_native_auto_merge_refusal_failed/);
        assert.match(ann, /This merge is BLOCKED/);
        assert.equal(nativeRefusalBlocksMerge(r, r.fallback_merge), true);
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 1, 'an unconfirmed refusal keeps the run RED');
      },
    );
  });
});

test('d25b3e87 review-finding-5 shape on the ordinary class: unreadable state + a MERGED pull request — audit trail, never a blocking claim', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, { json: { errors: [{ message: 'bad credentials' }] } }],
        [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: ordinary_native_auto_merge_refusal_failed/);
        assert.match(ann, /cannot auto-merge/);
        assert.match(ann, /audit trail/);
        assert.doesNotMatch(ann, /BLOCKED/);
        assert.equal(nativeRefusalBlocksMerge(r, r.fallback_merge), false, 'a merged pull request cannot auto-merge');
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
      },
    );
  });
});

test('d25b3e87: an ordinary PUT refusal keeps the pre-8eb3b4c7 quiet shape — exit 0, no merge-arm annotation', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { json: { merged: false, message: 'Pull Request is not mergeable' } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
        assert.equal(r.enabled, false);
        assert.equal(r.fallback_merge.merged, false);
        assert.equal(nativeAutoMergeAnnotation(r), null, 'no standing arm, no refusal annotation');
        assert.equal(mergeArmAnnotation(r.fallback_merge), null, 'ordinary refusals stay quiet (workflow-class-only annotations)');
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0, 'the verdict was delivered');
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

// --- ticket 8eb3b4c7: the workflow-file merge class ----------------------------------
//
// REPLAY of the live failure (gate run 44868773028, PR #145, 2026-11-21T05:00:40Z):
// a PASS on a PR whose diff touches .github/workflows/** — the native arm never took
// (zero auto_merge events on the PR timeline) and the sha-pinned PUT answered the
// VERBATIM 403 below, which THREW out of api() (403 was not an allowed status) and
// left a green gate check next to a failed run nobody could tell apart from a real
// failure. The pins: no arm attempt on that class, the PUT routed by the OPTIONAL
// arm-only merge token, the 403 CLASSIFIED and ANNOTATED instead of thrown, and the
// ordinary-PR path byte-identical. FAIL-FIRST: reverting the plan routing in
// enableAutoMerge/mergeAtHead (arm attempted on the class; 403 thrown again) fails
// every test in this section.
const WF_RESULT = {
  ...PASS_RESULT,
  evidence: { head_sha: SHA, merge_token_paths_touched: ['.github/workflows/ci.yml'] },
};
const OBSERVED_403_MESSAGE =
  'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission';

test('8eb3b4c7 REPLAY (run 44868773028 / PR #145): workflow-file PR, secret ABSENT — arm never attempted, PUT carries the run token, the verbatim 403 is CLASSIFIED, not thrown', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[READ, NOT_ARMED], [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }]], async (calls) => {
      const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
      assert.equal(
        calls.filter((c) => c.body.includes('enablePullRequestAutoMerge')).length,
        0,
        'the native arm must NOT be attempted on the workflow-file class (it can never take there)',
      );
      const put = calls.find((c) => c.url.includes('/pulls/23/merge'));
      assert.ok(put, 'the sha-pinned PUT must fire');
      assert.equal(put.method, 'PUT');
      assert.equal(put.headers.Authorization, 'Bearer stub-token', 'with the secret absent the PUT carries the restricted run token');
      assert.equal(r.enabled, false);
      assert.equal(r.skipped_arm, 'workflow_files_class');
      assert.equal(r.fallback_merge.merged, false);
      assert.equal(r.fallback_merge.status, 403);
      assert.equal(r.fallback_merge.classification, 'workflow_files_no_merge_token');
      assert.equal(r.fallback_merge.merge_token_used, false);
      assert.equal(r.fallback_merge.workflow_class, true);
    });
  });
});

test('8eb3b4c7: workflow-file PR, secret CONFIGURED — the PUT carries ONLY the merge token and lands the merge', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[READ, NOT_ARMED], [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }]], async (calls) => {
      const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
      assert.equal(calls.filter((c) => c.body.includes('enablePullRequestAutoMerge')).length, 0);
      const put = calls.find((c) => c.url.includes('/pulls/23/merge'));
      assert.equal(put.headers.Authorization, 'Bearer pat-8eb3b4c7', 'the sha-pinned PUT must carry the arm-only merge token');
      assert.equal(r.fallback_merge.merged, true);
      assert.equal(r.fallback_merge.merge_token_used, true);
      assert.equal(r.fallback_merge.classification, null);
    });
  }, { mergeToken: 'pat-8eb3b4c7' });
});

test('8eb3b4c7: workflow-file PR, secret CONFIGURED but still refused — classified as the TOKEN\'s problem, not the run token\'s', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [
          MERGE,
          {
            status: 403,
            json: {
              message:
                'refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope',
            },
          },
        ],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.fallback_merge.merged, false);
        assert.equal(r.fallback_merge.merge_token_used, true);
        assert.equal(r.fallback_merge.classification, 'workflow_files_merge_token_refused');
      },
    );
  }, { mergeToken: 'pat-8eb3b4c7' });
});

test('8eb3b4c7 (least privilege): an ORDINARY PR never touches the merge token, even when the secret is configured', async () => {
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
        assert.ok(r.fallback_merge && r.fallback_merge.merged, 'the ordinary fallback path is unchanged');
        assert.equal(r.fallback_merge.merge_token_used, false);
        const put = calls.find((c) => c.url.includes('/pulls/23/merge'));
        assert.equal(put.headers.Authorization, 'Bearer stub-token', 'the merge token is for the workflow-file class ONLY');
      },
    );
  }, { mergeToken: 'pat-8eb3b4c7' });
});

test('8eb3b4c7: an UNRELATED 403 on the merge PUT still THROWS — the pre-fix loud handling is preserved for unknown shapes', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[READ, NOT_ARMED], [MERGE, { status: 403, json: { message: 'Resource not accessible by integration' } }]], async () => {
      await assert.rejects(() => enableAutoMerge(PR_OBJ, WF_RESULT, POLICY), /pulls\/23\/merge -> 403/);
    });
  });
});

test('8eb3b4c7: the documented degradation is ANNOTATED onto the verdict check run', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }],
        ['/check-runs/777', { json: { id: 777 } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        const out = await annotateCheck({ published: true, id: 777 }, PR_OBJ, WF_RESULT, mergeArmAnnotation(r.fallback_merge));
        assert.equal(out.published, true);
        const patch = calls.find((c) => c.url.includes('/check-runs/777'));
        assert.ok(patch, 'the verdict check run must be PATCHed with the annotation');
        assert.equal(patch.method, 'PATCH');
        const body = JSON.parse(patch.body);
        assert.match(body.output.summary, /merge-arm: workflow_files_no_merge_token/);
        assert.match(body.output.summary, /owner merge/i);
        assert.equal(body.output.title, `PASS — ${SHA.slice(0, 8)}`);
      },
    );
  });
});

test('8eb3b4c7: annotateCheck without a published check run is an honest no-op, never a crash or a phantom write', async () => {
  await withRepoEnv(async () => {
    await stubFetch([], async (calls) => {
      const out = await annotateCheck({ published: false, reason: 'token_cannot_create_check_runs' }, PR_OBJ, WF_RESULT, 'x');
      assert.equal(out.published, false);
      assert.equal(out.reason, 'check_not_published');
      assert.equal(calls.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// The 8eb3b4c7 follow-up pins (MN-2, MN-4 behavioural, MG-2) — the best-effort
// annotation catch, the non-403 workflow-class refusal, and the post-merge
// dispatch for gate-landed merges.
// ---------------------------------------------------------------------------

// MN-2: the annotation PATCH is best-effort BY DESIGN (the verdict was already
// delivered when it runs), so a failed PATCH must be REPORTED, never thrown — a
// red job check here would pin the PR head at UNSTABLE for an annotation's sake
// (the PR #48/#50 trap). This pins the catch in gate-run.mjs annotateCheck.
test('MN-2 (8eb3b4c7 follow-up): a FAILED annotation PATCH is reported, never thrown — best-effort by design', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { status: 409, json: { message: 'head sha does not match' } }],
        ['/check-runs/777', { throw: 'PATCH check-runs/777 -> 403' }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        const out = await annotateCheck({ published: true, id: 777 }, PR_OBJ, WF_RESULT, mergeArmAnnotation(r.fallback_merge));
        assert.equal(out.published, false);
        assert.equal(out.reason, 'annotation_patch_failed');
        assert.match(out.detail, /PATCH check-runs\/777/);
      },
    );
  });
});

// MN-4 (behavioural): the workflow-file class, secret ABSENT, refused with a
// NON-403 (here 409 — GitHub's head-moved answer): the verdict check run must
// still carry the merge-arm annotation.
test('MN-4 (8eb3b4c7 follow-up): a NON-403 refusal on the workflow-file class is ANNOTATED onto the verdict check run', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { status: 409, json: { message: 'head sha does not match' } }],
        ['/check-runs/777', { json: { id: 777 } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.fallback_merge.merged, false);
        assert.equal(r.fallback_merge.status, 409);
        assert.equal(r.fallback_merge.classification, null);
        assert.equal(r.fallback_merge.workflow_class, true);
        assert.equal(r.fallback_merge.merge_token_used, false);
        const out = await annotateCheck({ published: true, id: 777 }, PR_OBJ, WF_RESULT, mergeArmAnnotation(r.fallback_merge));
        assert.equal(out.published, true);
        const patch = calls.find((c) => c.url.includes('/check-runs/777'));
        assert.ok(patch, 'the verdict check run must be PATCHed');
        const body = JSON.parse(patch.body);
        assert.match(body.output.summary, /merge-arm: workflow_files_merge_refused/);
        assert.match(body.output.summary, /head sha does not match/);
      },
    );
  });
});

// MG-2: a merge the GATE landed fires no push events (GitHub suppresses them for
// App-authored commits — PR #149's merge commit 8fe6a263 carried ZERO
// push-triggered suites; PR #147's bot-landed native-auto-merge commit carried
// zero ci.yml runs too, its nine check runs being the gate's own evaluate
// runs), so the gate dispatches maintainer-postmerge itself, pinned to the
// merge sha and carrying the attested PR head. 204 is GitHub's
// workflow_dispatch answer.
const POSTMERGE_DISPATCH = [`/repos/${REPO}/actions/workflows/maintainer-postmerge.yml/dispatches`, null];

test('MG-2 (8eb3b4c7 follow-up): a gate-landed merge dispatches maintainer-postmerge pinned to the merge sha', async () => {
  await withRepoEnv(async () => {
    const mergeSha = 'e'.repeat(40);
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { status: 200, json: { merged: true, sha: mergeSha, message: 'Pull Request successfully merged' } }],
        [POSTMERGE_DISPATCH, { status: 204, json: null }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.fallback_merge.merged, true);
        assert.equal(r.fallback_merge.merge_sha, mergeSha, 'the merge outcome must carry the merge commit sha');
        const out = await dispatchPostmerge(r.fallback_merge.merge_sha, PR_OBJ, WF_RESULT, POLICY);
        assert.equal(out.dispatched, true);
        assert.equal(out.status, 204);
        assert.equal(out.head, SHA, 'the dispatch outcome records the attested head it passed');
        const post = calls.find((c) => c.url.includes('/actions/workflows/maintainer-postmerge.yml/dispatches'));
        assert.ok(post, 'the dispatch must fire');
        assert.equal(post.method, 'POST');
        assert.equal(post.headers.Authorization, 'Bearer stub-token', 'the dispatch uses the restricted run token — never the merge token');
        const body = JSON.parse(post.body);
        assert.equal(body.ref, 'main');
        assert.equal(body.inputs.sha, mergeSha);
        // The App-token merge commit carries NO check runs of its own (it fires
        // no push events), so the dispatch must also carry the ATTESTED PR head —
        // postmerge verifies the required checks on it when
        // tree(merge) === tree(head) (adversarial review of PR #150, the blocker).
        assert.equal(body.inputs.head, SHA);
      },
    );
  });
});

test('MG-2 (8eb3b4c7 follow-up): a refused dispatch is REPORTED, never thrown — the merge already landed', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[POSTMERGE_DISPATCH, { status: 403, json: { message: 'Resource not accessible by integration' } }]], async () => {
      const out = await dispatchPostmerge('f'.repeat(40), PR_OBJ, WF_RESULT, POLICY);
      assert.equal(out.dispatched, false);
      assert.equal(out.reason, 'dispatch_failed');
      assert.match(out.detail, /403/);
    });
  });
});

test('MG-2 (8eb3b4c7 follow-up): a legacy PR or a missing merge sha never dispatches', async () => {
  await withRepoEnv(async () => {
    await stubFetch([], async (calls) => {
      assert.deepEqual(await dispatchPostmerge('f'.repeat(40), PR_OBJ, LEGACY_RESULT, POLICY), {
        dispatched: false,
        reason: 'legacy_pr',
      });
      assert.deepEqual(await dispatchPostmerge(null, PR_OBJ, WF_RESULT, POLICY), {
        dispatched: false,
        reason: 'no_merge_sha',
      });
      assert.equal(calls.length, 0, 'no network call at all');
    });
  });
});

test('MG-2 (8eb3b4c7 follow-up): a bad environment is REPORTED, never thrown — the merge already landed', async () => {
  // repoRef() sits INSIDE the dispatch's try (adversarial review of PR #150): a
  // missing GITHUB_REPOSITORY must surface as dispatch_failed evidence, not
  // crash a run whose merge and verdict were already delivered.
  const saved = process.env.GITHUB_REPOSITORY;
  delete process.env.GITHUB_REPOSITORY;
  try {
    const out = await dispatchPostmerge('f'.repeat(40), PR_OBJ, WF_RESULT, POLICY);
    assert.equal(out.dispatched, false);
    assert.equal(out.reason, 'dispatch_failed');
    assert.match(out.detail, /GITHUB_REPOSITORY/);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = saved;
  }
});

// CI-ON-MERGE (observed live, 2026-12-21): the SAME App-token merge commit
// also carries ZERO ci.yml runs — the required CI contexts exist only on the
// PR head — so the gate dispatches ci.yml on the default branch right after
// the merge. workflow_dispatch is exempt from the App-token push suppression,
// and the run's head_sha is main HEAD, which is the merge commit at that
// instant (main HEAD c225fdec carried the postmerge verify run and zero
// ci.yml check runs before the gate dispatched it). 204 is GitHub's answer.
const CI_DISPATCH = [`/repos/${REPO}/actions/workflows/ci.yml/dispatches`, null];

test('CI-on-merge (2026-12-21): a gate-landed merge dispatches ci.yml on the default branch', async () => {
  await withRepoEnv(async () => {
    const mergeSha = 'd'.repeat(40);
    await stubFetch(
      [
        [READ, NOT_ARMED],
        [MERGE, { status: 200, json: { merged: true, sha: mergeSha, message: 'Pull Request successfully merged' } }],
        [CI_DISPATCH, { status: 204, json: null }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.fallback_merge.merged, true);
        assert.equal(r.fallback_merge.merge_sha, mergeSha, 'the merge outcome must carry the merge commit sha');
        const out = await dispatchCI(r.fallback_merge.merge_sha, WF_RESULT, POLICY);
        assert.equal(out.dispatched, true);
        assert.equal(out.status, 204);
        assert.equal(out.workflow, 'ci.yml');
        assert.equal(out.ref, 'main');
        assert.equal(out.sha, mergeSha);
        const post = calls.find((c) => c.url.includes('/actions/workflows/ci.yml/dispatches'));
        assert.ok(post, 'the ci.yml dispatch must fire');
        assert.equal(post.method, 'POST');
        assert.equal(post.headers.Authorization, 'Bearer stub-token', 'the dispatch uses the restricted run token — never the merge token');
        const body = JSON.parse(post.body);
        assert.equal(body.ref, 'main');
        assert.equal(body.inputs, undefined, 'ci.yml declares no workflow_dispatch inputs — the branch ref pins the run head');
      },
    );
  });
});

test('CI-on-merge (2026-12-21): a refused ci.yml dispatch is REPORTED, never thrown — the merge already landed', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[CI_DISPATCH, { status: 403, json: { message: 'Resource not accessible by integration' } }]], async () => {
      const out = await dispatchCI('f'.repeat(40), WF_RESULT, POLICY);
      assert.equal(out.dispatched, false);
      assert.equal(out.reason, 'dispatch_failed');
      assert.match(out.detail, /403/);
    });
  });
});

test('CI-on-merge (2026-12-21): a legacy PR or a missing merge sha never dispatches ci.yml', async () => {
  await withRepoEnv(async () => {
    await stubFetch([], async (calls) => {
      assert.deepEqual(await dispatchCI('f'.repeat(40), LEGACY_RESULT, POLICY), {
        dispatched: false,
        reason: 'legacy_pr',
      });
      assert.deepEqual(await dispatchCI(null, WF_RESULT, POLICY), {
        dispatched: false,
        reason: 'no_merge_sha',
      });
      assert.equal(calls.length, 0, 'no network call at all');
    });
  });
});

// ---------------------------------------------------------------------------
// Ticket 0bae72e6: the native/bot auto-merge path on the WORKFLOW-FILE class.
//
// REPLAY of the gap (docs §9 KNOWN GAP; reviewer note N-1 on PR #150): the
// workflow_files branch of enableAutoMerge skipped the gate's OWN arm and nothing
// else — a STANDING auto-merge (armed by an earlier gate revision, a bot, or any
// other writer) survived a PASS untouched, and once the sha-pinned PUT was
// refused (secret absent: the App-token 403; or any non-403 refusal) that arm
// bot-landed the workflow PR with neither a push event (GitHub suppresses them
// for App-authored commits) nor the gate's own dispatch: a green-looking merge
// with NO post-merge verification at all. The pins below hold the fix to the
// ticket's option (b): the live state is READ, a standing arm is actively
// DISARMED before the PUT, the refusal is recorded on the evidence and annotated
// with its own machine-greppable marker, the run stays LOUD (exit 1) while a
// surviving arm cannot be ruled out and the PUT did not land the PR, and the
// ordinary class keeps arming exactly as before.
// FAIL-FIRST: reverting the workflow_files branch to the skip-only shape (no
// live-state read, no disarm, no native_auto_merge evidence) fails the FIVE
// behavioural pins of this section (the ordinary-class regression survives by
// design). Reverting main()'s WIRING instead — dropping the composed annotation
// or the nativeRefusalBlocksMerge republish — fails the source-correlation pins
// in gate.test.mjs: each mutation has its own pin (review findings 3 and 4).
// ---------------------------------------------------------------------------

test('0bae72e6: a STANDING arm on a workflow-file PR is read and DISARMED before the sha-pinned PUT — refusal recorded, annotated, run stays green', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, ARMED],
        [DISARM, DISARMED_OK],
        [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.native_auto_merge, 'refused', 'the native path is REFUSED on this class, not merely skipped');
        assert.equal(r.was_armed, true, 'the standing arm is on the record');
        assert.equal(r.skipped_arm, 'workflow_files_class');
        assert.equal(r.enabled, false);
        assert.equal(r.disarm.disarmed, true);
        assert.equal(r.fallback_merge.merged, false);
        assert.equal(r.fallback_merge.classification, 'workflow_files_no_merge_token');
        // Order matters: read -> disarm -> PUT. A disarm that lands only AFTER a
        // failed PUT leaves the danger window open for however long it takes.
        const readIdx = calls.findIndex((c) => c.url.includes('/graphql') && c.body.includes('query($owner'));
        const disarmIdx = calls.findIndex((c) => c.body.includes('disablePullRequestAutoMerge'));
        const putIdx = calls.findIndex((c) => c.url.includes('/pulls/23/merge'));
        assert.ok(readIdx !== -1 && disarmIdx !== -1 && putIdx !== -1, 'read, disarm and PUT must all fire');
        assert.ok(readIdx < disarmIdx, 'the live state is read BEFORE the disarm');
        assert.ok(disarmIdx < putIdx, 'the disarm lands BEFORE the sha-pinned PUT');
        assert.equal(calls.filter((c) => c.body.includes('enablePullRequestAutoMerge')).length, 0, 'the gate itself never arms on this class');
        // The refusal is CONFIRMED (disarmed) — the documented quiet degradation keeps exit 0.
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: workflow_files_native_auto_merge_disabled/);
        assert.doesNotMatch(ann, /refusal_failed/);
        assert.match(ann, /disabled it/i);
      },
    );
  });
});

test('0bae72e6: a standing arm the disarm FAILS to remove keeps the run LOUD (exit 1) and annotated with the refusal_failed marker', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, ARMED],
        [DISARM, DISARM_ERROR],
        // disableAutoMerge re-reads the live state after a GraphQL error; the arm
        // SURVIVED — the exact unverified bot-merge danger the ticket names.
        [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.was_armed, true);
        assert.equal(r.disarm.failed, true);
        assert.equal(r.disarm.enabled, true, 'the live re-read confirms the arm survived');
        assert.equal(r.fallback_merge.merged, false);
        // Two live reads: the standing read + disableAutoMerge's confirmation read.
        assert.equal(calls.filter((c) => c.url.includes('/graphql') && c.body.includes('query($owner')).length, 2);
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 1, 'a surviving arm on a workflow-file head must stay loud');
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: workflow_files_native_auto_merge_refusal_failed/);
        assert.match(ann, /This merge is BLOCKED/);
        assert.match(ann, /failed to disable it/i);
      },
    );
  });
});

test('0bae72e6: an UNREADABLE live state never assumes no arm — was_armed:null, run stays LOUD (fail closed)', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, { json: { errors: [{ message: 'Bad credentials' }] } }],
        [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.was_armed, null, 'the state was never confirmed — neither armed nor not-armed');
        assert.equal(r.disarm.failed, true);
        assert.match(r.disarm.reason, /auto-merge state unreadable: Bad credentials/);
        assert.equal(r.fallback_merge.merged, false);
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 1, 'an unconfirmable refusal must stay loud');
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /merge-arm: workflow_files_native_auto_merge_refusal_failed/);
        assert.match(ann, /could not be read/i);
        assert.match(ann, /This merge is BLOCKED/);
      },
    );
  });
});

test('0bae72e6: a workflow-file PR with NO standing arm stays exactly the documented quiet degradation — no disarm call, no annotation, exit 0', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[READ, NOT_ARMED], [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }]], async (calls) => {
      const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
      assert.equal(r.was_armed, false);
      assert.equal(r.disarm, null, 'nothing to disarm — no mutation is spent');
      assert.equal(r.native_auto_merge, 'refused');
      assert.equal(calls.filter((c) => c.body.includes('disablePullRequestAutoMerge')).length, 0, 'no disarm call when not armed');
      assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
      assert.equal(nativeAutoMergeAnnotation(r), null, 'a quiet not-armed state annotates nothing');
    });
  });
});

test('0bae72e6: a surviving arm goes QUIET once the gate\'s PUT landed the PR — a merged pull request cannot auto-merge', async () => {
  await withRepoEnv(async () => {
    const mergeSha = 'd'.repeat(40);
    await stubFetch(
      [
        [READ, ARMED],
        [DISARM, DISARM_ERROR],
        [READ, ARMED],
        [MERGE, { status: 200, json: { merged: true, sha: mergeSha, message: 'Pull Request successfully merged' } }],
      ],
      async () => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        assert.equal(r.was_armed, true);
        assert.equal(r.disarm.failed, true, 'the disarm itself failed');
        assert.equal(r.fallback_merge.merged, true, 'but the gate\'s PUT landed the PR anyway');
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0, 'a merged PR cannot auto-merge — no loud exit');
        // The annotation still reports the refusal honestly (with its failed
        // disarm) — but review finding 5: NEVER a blocking or red-run claim on a
        // pull request that is already merged.
        const ann = nativeAutoMergeAnnotation(r);
        assert.match(ann, /refusal_failed/);
        assert.match(ann, /cannot auto-merge/);
        assert.doesNotMatch(ann, /BLOCKED/);
        assert.doesNotMatch(ann, /red on purpose/);
        // ...and main() must NOT republish the required check as a failure for it
        assert.equal(nativeRefusalBlocksMerge(r, r.fallback_merge), false);
      },
    );
  }, { mergeToken: 'pat-0bae72e6' });
});

test('0bae72e6 review finding 1: an unconfirmed refusal REPUBLISHES the required verdict check as a failure — the only thing that blocks an armed auto-merge', async () => {
  await withRepoEnv(async () => {
    await stubFetch(
      [
        [READ, ARMED],
        [DISARM, DISARM_ERROR],
        // disableAutoMerge's confirmation re-read: the arm SURVIVED
        [MERGE, { status: 403, json: { message: OBSERVED_403_MESSAGE } }],
        ['/check-runs/777', { json: { id: 777 } }],
      ],
      async (calls) => {
        const r = await enableAutoMerge(PR_OBJ, WF_RESULT, POLICY);
        // main() runs failVerdictCheck exactly when this predicate holds
        assert.equal(nativeRefusalBlocksMerge(r, r.fallback_merge), true);
        const out = await failVerdictCheck({ published: true, id: 777 }, PR_OBJ, WF_RESULT, nativeAutoMergeAnnotation(r));
        assert.equal(out.failed, true);
        const patch = calls.filter((c) => c.url.includes('/check-runs/777')).pop();
        assert.ok(patch, 'the verdict check run must be PATCHed');
        assert.equal(patch.method, 'PATCH');
        const body = JSON.parse(patch.body);
        assert.equal(body.conclusion, 'failure', 'the REQUIRED check must carry conclusion failure');
        assert.equal(body.status, 'completed');
        assert.match(body.output.title, /native auto-merge refusal unconfirmed/i);
        assert.match(body.output.summary, /workflow_files_native_auto_merge_refusal_failed/);
        // the run is red too
        assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 777 }, autoMerge: r }), 1);
      },
    );
  });
});

test('0bae72e6 review finding 1: failVerdictCheck is an honest no-op without a published check run or on a legacy PR', async () => {
  await withRepoEnv(async () => {
    await stubFetch([], async (calls) => {
      assert.deepEqual(await failVerdictCheck({ published: false, reason: 'token_cannot_create_check_runs' }, PR_OBJ, WF_RESULT, 'x'), {
        failed: false,
        reason: 'check_not_published',
      });
      assert.deepEqual(await failVerdictCheck({ published: true, id: 777 }, PR_OBJ, LEGACY_RESULT, 'x'), {
        failed: false,
        reason: 'legacy_pr',
      });
      assert.equal(calls.length, 0, 'no network call at all');
    });
  });
});

test('0bae72e6 review finding 7: a payload-less 200 is NOT a confirmed disarm — the state is unconfirmed, fail closed', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[DISARM, { status: 200, json: {} }]], async () => {
      const r = await enableAutoMerge(PR_OBJ, BLOCK_RESULT, POLICY);
      assert.equal(r.disarmed, false);
      assert.equal(r.failed, true);
      assert.equal(r.enabled, null);
      assert.match(r.reason, /no payload/);
    });
  });
});

test('d25b3e87 (class scope): an ORDINARY PR gets the SAME refusal machinery as the workflow-file class — the ordinary class no longer arms', async () => {
  await withRepoEnv(async () => {
    await stubFetch([[READ, NOT_ARMED], [MERGE, { json: { merged: true, sha: 'm'.repeat(40) } }]], async (calls) => {
      const r = await enableAutoMerge(PR_OBJ, PASS_RESULT, POLICY);
      assert.equal(r.enabled, false, 'the ordinary class no longer arms — the reported bug, fixed');
      assert.equal(r.native_auto_merge, 'refused', 'refusal evidence now exists on the ordinary class');
      assert.equal(r.skipped_arm, 'ordinary_class');
      assert.ok(calls.some((c) => c.url.includes('/graphql') && c.body.includes('query($owner')), 'the standing-arm read runs on the ordinary class too');
      assert.equal(
        calls.filter((c) => c.body.includes('enablePullRequestAutoMerge')).length,
        0,
        'no class arms native auto-merge anymore',
      );
      assert.equal(jobExitCode({ decision: 'pass', checkRunId: { published: true, id: 1 }, autoMerge: r }), 0);
    });
  });
});
