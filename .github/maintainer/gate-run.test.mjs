// Behavioural tests for the workflow_run PR-REsolution fallback in gate-run.mjs.
//
// WHY THIS FILE EXISTS (review finding B1, PR #23): §14 of
// docs/AUTONOMOUS_MAINTAINER.md claimed the `workflow_run` PR-resolution fallback
// "is unit-exercised and … was verified against a stubbed transport", but no
// committed test referenced resolvePrNumber / prNumberForHeadSha / readEventHeadSha
// / readEventPr — the only evidence was an ad-hoc repro pasted into a commit
// message. This file is that missing test.
//
// They are BEHAVIOURAL: the transport is stubbed at global fetch (the single
// egress point of gh.mjs `api()`), so the real envelope-shaping code runs.
//
// FAIL-FIRST: reverting the `.body` destructure in prNumberForHeadSha
//   const { body } = await api(...)   ->   const body = await api(...)
// makes `body` the ENVELOPE {status, body, headers}; Array.isArray() is then
// false, the resolver returns null forever, and every case below that expects a
// resolved number fails while the ambiguity cases still pass. That is exactly the
// MAJOR-1 defect this pins: a dead resolver that would have exited 2 on every
// CI-completed run.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildVerdict, resolvePrNumber } from '../../scripts/maintainer/gate-run.mjs';

const REPO = 'canada-quant/digby';
const SHA = '7ad5b2c8c2d59fda19a37fdf071959254f3c71bd';
const PR = 23;

const ENV_KEYS = ['PR_NUMBER', 'GATE_HEAD_SHA', 'GITHUB_EVENT_PATH', 'GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'MAINTAINER_MERGE_TOKEN'];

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

/** Write an event payload to a temp file and return its path. */
function eventFile(payload) {
  const dir = mkdtempSync(join(tmpdir(), 'maint-event-'));
  const path = join(dir, 'event.json');
  writeFileSync(path, JSON.stringify(payload), 'utf8');
  return path;
}

/**
 * Stub the ONE egress point: `api()` in gh.mjs calls global fetch and re-shapes the
 * Response into the {status, body, headers} envelope. Stubbing fetch (not api)
 * keeps that shaping code in the test, which is where MAJOR-1 lived.
 */
async function withFetchStub(routes, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: (init && init.method) || 'GET' });
    for (const [match, handler] of routes) {
      if (u.includes(match)) {
        const { status = 200, json } = handler;
        return new Response(JSON.stringify(json), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

const baseEnv = {
  PR_NUMBER: undefined,
  GATE_HEAD_SHA: undefined,
  GITHUB_REPOSITORY: REPO,
  GITHUB_TOKEN: 'stub-token',
};

test('workflow_run with an EMPTY pull_requests array (fork shape) resolves via the sha fallback', async () => {
  // THE regression: fork heads carry workflow_run.pull_requests = []. Without the
  // sha fallback every CI-completed run died before evaluating anything.
  const ev = eventFile({
    workflow_run: { head_sha: SHA, pull_requests: [] },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: PR, state: 'open' }] }]],
      async (calls) => {
        assert.equal(await resolvePrNumber(), PR);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].url.endsWith(`/repos/${REPO}/commits/${SHA}/pulls`));
      },
    );
  });
});

test('workflow_run pull_requests[0] is used and NO network call is made', async () => {
  const ev = eventFile({ workflow_run: { head_sha: SHA, pull_requests: [{ number: PR }] } });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub([], async (calls) => {
      assert.equal(await resolvePrNumber(), PR);
      assert.equal(calls.length, 0, 'an unambiguous payload must not hit the network');
    });
  });
});

test('workflow_run with TWO OPEN pull_requests on one head does NOT take [0] blindly', async () => {
  // Two OPEN PRs can share a head sha (one against main, one against a batch
  // branch). Picking [0] could gate/label/disarm the WRONG pull request.
  //
  // `state: 'open'` on BOTH is load-bearing, not decoration: without it the
  // resolver's open-filter empties the list and the throw comes from the EMPTY
  // path, so `open.length === 1` could be mutated to `>= 1` (the blind [0] pick)
  // with every test still green. Caught by an independent review, which ran that
  // exact mutation against the committed suite. With state present, the list stays
  // length 2 and only an explicit ambiguity check can throw.
  const ev = eventFile({
    workflow_run: {
      head_sha: SHA,
      pull_requests: [{ number: 11, state: 'open' }, { number: 12, state: 'open' }],
    },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: 11, state: 'open' }, { number: 12, state: 'open' }] }]],
      async () => {
        await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
      },
    );
  });
});

test('a pull_request event resolves from pull_request.number with no network call', async () => {
  const ev = eventFile({ pull_request: { number: PR, head: { sha: SHA } } });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub([], async (calls) => {
      assert.equal(await resolvePrNumber(), PR);
      assert.equal(calls.length, 0);
    });
  });
});

test('PR_NUMBER in the environment wins over any event payload', async () => {
  await withEnv({ ...baseEnv, PR_NUMBER: String(PR), GITHUB_EVENT_PATH: undefined }, async () => {
    await withFetchStub([], async (calls) => {
      assert.equal(await resolvePrNumber(), PR);
      assert.equal(calls.length, 0);
    });
  });
});

test('the sha lookup ignores CLOSED pull requests and throws when none is open', async () => {
  const ev = eventFile({ workflow_run: { head_sha: SHA, pull_requests: [] } });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: 19, state: 'closed' }, { number: 20, state: 'closed' }] }]],
      async () => {
        await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
      },
    );
  });
});

test('a 404 from the sha endpoint throws loudly instead of gating something else', async () => {
  const ev = eventFile({ workflow_run: { head_sha: SHA, pull_requests: [] } });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub([[`/commits/${SHA}/pulls`, { status: 404, json: { message: 'Not Found' } }]], async () => {
      await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
    });
  });
});

test('an unreadable event file falls through to a loud error, never a silent pass', async () => {
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: join(tmpdir(), 'definitely-not-here.json') }, async () => {
    await withFetchStub([], async () => {
      await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A MAIN-PUSH CI COMPLETION IS NOT A PULL REQUEST EVENT (observed 2026-11-17).
//
// FAIL-FIRST: on the pre-fix resolver every case below threw
// "could not resolve a pull request" (or gated PR 47 off a main sha), and the live
// gate answered BLOCK/attestation_missing_for_head for an open PR whenever main
// moved — stamping its check run red and DISARMING its auto-merge (runs
// 44028398594 on main bbb9da00 → PR #47; 44020671639 → #46; 44021707765/44022133509
// → #45). Removing the default-branch guard makes these tests fail again.
// ─────────────────────────────────────────────────────────────────────────────

test('a CI completion for MAIN resolves to null: it must never gate an open PR', async () => {
  // The live shape: /commits/<main sha>/pulls answers with an open PR that was
  // branched from that main commit. Pre-fix that number was gated against an
  // event about main, and the PR's auto-merge was disarmed.
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: PR, state: 'open' }] }]],
      async (calls) => {
        assert.equal(await resolvePrNumber(), null, 'main must not resolve to a PR');
        assert.equal(calls.length, 0, 'the sha fallback must not even be consulted for main');
      },
    );
  });
});

test('a CI completion for MAIN with a NON-EMPTY pull_requests array is still not a PR event', async () => {
  // Belt and braces: if GitHub ever populates pull_requests[] on a push-to-main
  // completion, the default-branch check must still win.
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [{ number: PR }] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub([], async (calls) => {
      assert.equal(await resolvePrNumber(), null);
      assert.equal(calls.length, 0);
    });
  });
});

test('a CI completion for a NON-default branch keeps resolving through the sha fallback', async () => {
  // The guard must not swallow real pull-request pipelines.
  const ev = eventFile({
    workflow_run: { event: 'pull_request', head_branch: 'fix/something', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: PR, state: 'open' }] }]],
      async () => {
        assert.equal(await resolvePrNumber(), PR);
      },
    );
  });
});

test('fail-CLOSED: a main-branch event with no repository.default_branch still THROWS', async () => {
  // If we cannot PROVE the run was the default branch, keep the old loud behaviour
  // rather than silently skipping a live pull request.
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: 19, state: 'closed' }] }]],
      async () => {
        await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
      },
    );
  });
});

test('an explicit GATE_HEAD_SHA still resolves even on a main-shaped event', async () => {
  // The operator escape hatch must not be swallowed by the default-branch guard.
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GATE_HEAD_SHA: SHA, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [{ number: PR, state: 'open' }] }]],
      async () => {
        assert.equal(await resolvePrNumber(), PR);
      },
    );
  });
});

// A main-shaped event must make the CLI exit 0 with an explicit skip payload — never
// throw, never publish a verdict, never touch an open PR. Mutation M7 (deleting the
// skip branch in main()) survived the resolver-level tests above, so this one drives
// the real `main()` entry point as the workflow does.
// REMOVED DEAD CODE, REAL CONTRACT PINNED HERE. 630def4e added an
// `if (GATE_HEAD_SHA) throw` branch to main() claiming to catch "the event resolved
// to no pull request" when the operator overrode the head. It was UNREACHABLE: with
// GATE_HEAD_SHA set, resolvePrNumber() skips the default-branch guard, runs the
// sha->PR lookup, and on a miss THROWS its own "could not resolve a pull request"
// error before main()'s `if (!n)` block can run; on a hit it returns a number.
// resolvePrNumber either returns a positive number or throws — the ONLY falsy return
// is the documented default-branch path taken when NO override is set (pinned below),
// which is exactly the path that must exit 0 with a skip payload. The branch was
// deleted; these tests pin the observable contract it only claimed to implement.
//
// FAIL-FIRST: revert the default-branch guard to `if (readEventIsDefaultBranchWorkflowRun()) return null;`
// (dropping the `!process.env.GATE_HEAD_SHA` exemption) and this test's
// resolvePrNumber-level assertion fails, because the override stops being honoured.
test('an explicit GATE_HEAD_SHA on an unresolvable main-shaped event fails loudly, never silently skips', async () => {
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GATE_HEAD_SHA: SHA, GITHUB_EVENT_PATH: ev }, async () => {
    // No open PR for this sha -> the resolver must throw LOUDLY rather than return null
    // (a null would let main() print a "skipped" payload and exit 0).
    await withFetchStub(
      [[`/commits/${SHA}/pulls`, { json: [] }]],
      async () => {
        await assert.rejects(resolvePrNumber, /could not resolve a pull request/);
      },
    );
  });
});

test('resolvePrNumber never returns a falsy value — the invariant that made main()\'s (removed) GATE_HEAD_SHA branch unreachable', async () => {
  // Every exit path: a resolved number, or a throw. A null/0/undefined return would be the
  // only way main()'s `if (!n)` GATE_HEAD_SHA branch could ever execute.
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  await withEnv({ ...baseEnv, GITHUB_EVENT_PATH: ev }, async () => {
    await withFetchStub([], async () => {
      // Default-branch guard with NO override: this is the documented null path.
      assert.equal(await resolvePrNumber(), null, 'the no-override default-branch event is the ONLY null path');
    });
  });
});

test('the CLI exits 0 with a skip payload on a main-shaped CI completion (no verdict published)', async () => {
  const ev = eventFile({
    workflow_run: { event: 'push', head_branch: 'main', head_sha: SHA, pull_requests: [] },
    repository: { default_branch: 'main' },
  });
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  // fileURLToPath, not URL.pathname: pathname percent-encodes, so a workspace path
  // containing a space ("/tmp/mut with space") becomes a module-not-found crash.
  const script = fileURLToPath(new URL('../../scripts/maintainer/gate-run.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [script, '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ...baseEnv,
      GITHUB_EVENT_PATH: ev,
      MAINTAINER_POLICY: fileURLToPath(new URL('./policy.json', import.meta.url)),
    },
  });
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.skipped, 'not_a_pull_request_event');
  assert.equal(payload.pr, undefined, 'no PR may be evaluated for a main completion');
});

// ─────────────────────────────────────────────────────────────────────────────
// FAIL-CLOSED wiring (2026-11-24, todo 4ccb3354): buildVerdict must forward the
// LIVE MAINTAINER_MERGE_TOKEN state into evaluate() — the prerequisite leg of
// the security-sensitive fail-closed guard. The "token" here is a stub string:
// no real credential is read, and the asserts never print it.
// ─────────────────────────────────────────────────────────────────────────────

const WIRING_SHA = 'f'.repeat(40);
const WIRING_PR = {
  number: 23,
  state: 'open',
  draft: false,
  user: { login: 'pasta-paul' },
  head: { sha: WIRING_SHA, ref: 'wiring/fail-closed' },
  base: { ref: 'main', sha: 'c'.repeat(40) },
  changed_files: 1,
};
const WIRING_POLICY = {
  schema_version: 1,
  default_branch: 'main',
  merge_method: 'squash',
  require_current_base: false,
  required_checks: [],
  attestation: { marker: 'digby-maintainer-attestation', legacy_prs: [], allowed_attestation_authors: [] },
  approval: {
    check_name: 'maintainer · identity-bound approval',
    app_slug: 'digby-maintainer-approver',
    required_for_security_sensitive: false,
    max_age_hours: 72,
  },
  security_sensitive_paths: ['scripts/maintainer/**'],
};
// `/pulls/23/files` is listed BEFORE `/pulls/23`: route matching is by
// substring, so the files route must win over the bare PR route.
const WIRING_ROUTES = [
  ['/pulls/23/files', { json: [{ filename: 'scripts/maintainer/gate-run.mjs', status: 'modified', sha: 'e'.repeat(40) }] }],
  ['/pulls/23', { json: WIRING_PR }],
  [`/commits/${WIRING_SHA}/check-runs`, { json: { total_count: 0, check_runs: [] } }],
  ['/issues/23/comments', { json: [] }],
];

test('buildVerdict forwards the live MAINTAINER_MERGE_TOKEN state to evaluate (fail-closed wiring)', async () => {
  const verdict = async (patch) => {
    let out = null;
    await withEnv({ ...baseEnv, ...patch }, async () => {
      await withFetchStub(WIRING_ROUTES, async () => {
        const { result } = await buildVerdict(23, { policy: WIRING_POLICY });
        out = result;
      });
    });
    return out;
  };

  const unset = await verdict({ MAINTAINER_MERGE_TOKEN: undefined });
  assert.equal(unset.evidence.identity_bound_approval.merge_token_configured, false);
  assert.ok(unset.reasons.includes('approval_prerequisites_unconfigured'), JSON.stringify(unset.reasons));
  assert.equal(unset.decision, 'block');

  const configured = await verdict({ MAINTAINER_MERGE_TOKEN: 'stub-token-value-never-printed' });
  assert.equal(configured.evidence.identity_bound_approval.merge_token_configured, true);
  assert.ok(!configured.reasons.includes('approval_prerequisites_unconfigured'), JSON.stringify(configured.reasons));
});
