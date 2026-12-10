// BASE-CURRENCY tests for the exact-head gate (2026-11-22 hardening).
//
// REGRESSION (maintainer review 2026-11-22, docs/AUTONOMOUS_MAINTAINER.md §6
// "Branch protection"): `strict:false` + a gate with NO ahead/behind logic let a
// PR whose four required checks ran against an OLD base merge onto a NEW main —
// green tests on an old head/base, untested merge result. The fix: the
// merge-base of head and main must EQUAL the current main head, so a squash of
// the head reproduces the head's own tree (the exact tree CI tested green) and
// postmerge.mjs's tree(merge)===tree(head) proof holds by construction.
//
// FAIL-FIRST: reverting the `2b. BASE CURRENCY` block in gate.mjs (or the
// policy flag) makes every `base_not_current` / `base_currency_unverified`
// case below fail — the gate goes back to merging on stale bases.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

import { digestOf, evaluate } from './gate.mjs';
import { signCore } from '../../scripts/maintainer/attest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE_POLICY = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));
// The enforcement flip (2026-12-08) makes a SIGNED attestation required, so
// this suite's "green and attested" fixture models the enforcement-on world:
// each run mints a throwaway Ed25519 keypair (hermetic) pinned in the fixture
// policies, exactly as gate-signature.test.mjs models it. The live policy pins
// the real prod-attest-1 key; this fixture pins its own throwaway key.
const TEST_SIGNING = generateKeyPairSync('ed25519');
const TEST_SIGNING_PEM = TEST_SIGNING.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const FIXTURE_BASE = {
  ...BASE_POLICY,
  attestation: {
    ...BASE_POLICY.attestation,
    verification_keys: [{
      key_id: 'test-attest-base-currency',
      alg: 'ed25519',
      public_key: TEST_SIGNING.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    }],
  },
};

const HEAD = 'b'.repeat(40);
const MAIN_HEAD = 'a'.repeat(40);
const OLD_MERGE_BASE = 'c'.repeat(40);

function policy(overrides = {}) {
  return { ...FIXTURE_BASE, ...overrides };
}

function greenChecks(required) {
  const now = new Date().toISOString();
  return required.map((name, i) => ({
    id: 1000 + i,
    name,
    head_sha: HEAD,
    status: 'completed',
    conclusion: 'success',
    started_at: now,
    completed_at: now,
  }));
}

function attestationComment(overrides = {}) {
  const payload = {
    schema_version: 1,
    head_sha: HEAD,
    base_sha: MAIN_HEAD,
    pr: 200,
    verdict: 'pass',
    generated_at: new Date().toISOString(),
    author: { identity: 'lane:test', model: 'deepseek-flash' },
    reviewer: { identity: 'reviewer:seat', model: 'glm-5.3', role: 'independent-reviewer' },
    checks_reviewed: BASE_POLICY.required_checks,
    findings: [],
    tests: { fail_first: true, command: 'node --test .github/maintainer/' },
    security_reviewed: true,
    security_paths_reviewed: [],
    ...overrides,
  };
  // Sign while `payload` is the pure core (before the digest lands on it).
  payload.signature = signCore(payload, TEST_SIGNING_PEM, 'test-attest-base-currency');
  payload.digest = digestOf(payload);
  return { id: 42, user: { login: 'pasta-paul' }, created_at: new Date().toISOString(), body: ['<!-- digby-maintainer-attestation:begin -->', '```json', JSON.stringify(payload, null, 2), '```', '<!-- digby-maintainer-attestation:end -->'].join('\n') };
}

/** A PR that is green and attested — the only remaining variable is base currency. */
function greenPr() {
  return {
    number: 200,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'feature/x' },
    base: { sha: OLD_MERGE_BASE, ref: BASE_POLICY.default_branch },
    changed_files: 1,
  };
}

function evaluateGreen(extra = {}) {
  const p = policy(extra.policy || {});
  return evaluate({
    pr: greenPr(),
    checks: greenChecks(p.required_checks),
    comments: [attestationComment()],
    files: [{ filename: 'docs/note.md' }],
    policy: p,
    ...extra.args,
  });
}

test('base current (merge-base === main head) + flag on: no base reason, eligible', () => {
  const result = evaluateGreen({ policy: { require_current_base: true }, args: { mainHead: MAIN_HEAD, mergeBase: MAIN_HEAD, behindBy: 0 } });
  assert.equal(result.decision, 'pass', `expected pass, got ${JSON.stringify(result.reasons)}`);
  assert.equal(result.evidence.base.current, true);
  assert.deepEqual(result.evidence.base.main_head, MAIN_HEAD);
});

test('REGRESSION base stale (merge-base !== main head) + flag on: BLOCK base_not_current', () => {
  const result = evaluateGreen({ policy: { require_current_base: true }, args: { mainHead: MAIN_HEAD, mergeBase: OLD_MERGE_BASE, behindBy: 3 } });
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('base_not_current'));
  assert.equal(result.evidence.base.current, false);
  assert.equal(result.evidence.base.behind_by, 3);
});

test('flag on but main head NOT supplied: BLOCK base_currency_unverified (fail-closed)', () => {
  const result = evaluateGreen({ policy: { require_current_base: true } });
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('base_currency_unverified'));
});

test('flag absent + no main head: back-compat note only, never blocks (pins old callers)', () => {
  // "Flag absent" must mean the KEY is missing — the real policy.json now sets
  // require_current_base:true, so strip it explicitly.
  const { require_current_base: _stripped, ...withoutFlag } = FIXTURE_BASE;
  const off = evaluate({
    pr: greenPr(),
    checks: greenChecks(withoutFlag.required_checks),
    comments: [attestationComment()],
    files: [{ filename: 'docs/note.md' }],
    policy: { ...withoutFlag, require_current_base: false },
  });
  assert.equal(off.decision, 'pass', JSON.stringify(off.reasons));
  assert.ok(off.notes.includes('base_currency_not_evaluated'));
  const unset = evaluate({
    pr: greenPr(),
    checks: greenChecks(withoutFlag.required_checks),
    comments: [attestationComment()],
    files: [{ filename: 'docs/note.md' }],
    policy: withoutFlag,
  });
  assert.equal(unset.decision, 'pass', JSON.stringify(unset.reasons));
  assert.ok(unset.notes.includes('base_currency_not_evaluated'));
});

test('flag absent + stale base observed: note base_not_current_not_enforced, no block (observation mode)', () => {
  const result = evaluateGreen({ policy: { require_current_base: false }, args: { mainHead: MAIN_HEAD, mergeBase: OLD_MERGE_BASE } });
  assert.notEqual(result.decision, 'block', JSON.stringify(result.reasons));
  assert.ok(result.notes.includes('base_not_current_not_enforced'));
});

test('a LEGACY PR is exempt from base currency exactly as from the attestation', () => {
  const p = policy({ require_current_base: true, attestation: { ...BASE_POLICY.attestation, legacy_prs: [200] } });
  const result = evaluate({
    pr: greenPr(),
    checks: [],
    comments: [],
    files: [],
    policy: p,
    mainHead: MAIN_HEAD,
    mergeBase: OLD_MERGE_BASE,
  });
  assert.equal(result.decision, 'pass');
  assert.ok(result.notes.includes('legacy_pr_exempt'));
  assert.equal(result.eligible_for_auto_merge, false);
});

test('diverged head (merge-base behind main) is base_not_current, not a pass', () => {
  const result = evaluateGreen({ policy: { require_current_base: true }, args: { mainHead: MAIN_HEAD, mergeBase: OLD_MERGE_BASE, behindBy: 5 } });
  assert.ok(result.reasons.includes('base_not_current'));
});

test('summarise() explains base_not_current remediation on the check run', async () => {
  const { summarise } = await import('./gate.mjs');
  const result = evaluateGreen({ policy: { require_current_base: true }, args: { mainHead: MAIN_HEAD, mergeBase: OLD_MERGE_BASE } });
  const text = summarise(result);
  assert.match(text, /base_not_current/);
  assert.match(text, /Update the branch from main/);
});

// ---------------------------------------------------------------------------
// The networked caller must FETCH the fact or fail loudly — a silent skip
// re-opens the gap the pure function cannot close on its own.
// ---------------------------------------------------------------------------

/** Set the env gh.mjs needs (repoRef/token) around one async fn, restoring after. */
async function withRepoEnv(fn) {
  const saved = { GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GITHUB_REPOSITORY = 'canada-quant/digby';
  process.env.GITHUB_TOKEN = 'test-token';
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('REGRESSION (deepseek-flash review 2026-11-22): getCompare reads the LIVE compare shape merge_base_commit.sha — a top-level merge_base_sha does not exist', async () => {
  // The blocker this pins: the first version of getCompare read
  // body.merge_base_sha — a field GitHub's compare API never returns — so the
  // merge base was null for EVERY PR and require_current_base blocked
  // everything (proven live on PR #154: behind_by 0, merge base == main head,
  // yet base_not_current). This stub carries ONLY the real shape and expects
  // the gate to read it; reverting the read to the invented field makes
  // merge_base null and THIS test fails.
  const { buildVerdict } = await import('../../scripts/maintainer/gate-run.mjs');
  const real = globalThis.fetch;
  const prBody = {
    number: 200,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'feature/x' },
    base: { sha: OLD_MERGE_BASE, ref: 'main' },
    changed_files: 1,
  };
  const checks = { total_count: 0, check_runs: [] };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: MAIN_HEAD } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/compare/')) {
      // The REAL GitHub response shape: merge base at merge_base_commit.sha;
      // no top-level merge_base_sha key exists at all.
      return new Response(JSON.stringify({ status: 'ahead', merge_base_commit: { sha: MAIN_HEAD }, ahead_by: 9, behind_by: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/pulls/200') && !u.includes('/files')) return new Response(JSON.stringify(prBody), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/commits/') && u.includes('/check-runs')) return new Response(JSON.stringify(checks), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/issues/200/comments')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/pulls/200/files')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    await withRepoEnv(async () => {
      const built = await buildVerdict(200, { policy: policy({ require_current_base: true }) });
      assert.equal(built.base.merge_base, MAIN_HEAD, 'the merge base must be read from merge_base_commit.sha — the only place the live API carries it');
      assert.equal(built.base.behind_by, 0, 'a head containing all of main reads behind_by 0 through the REAL API shape (current is evaluate()-internal; the reasons assertion below is the contract)');
      assert.ok(!built.result.reasons.includes('base_not_current'), `a current base must not carry base_not_current: ${JSON.stringify(built.result.reasons)}`);
    });
  } finally {
    globalThis.fetch = real;
  }
});

test('buildVerdict (gate-run) fails LOUD when the main-head read fails with the flag on', async () => {
  const { buildVerdict } = await import('../../scripts/maintainer/gate-run.mjs');
  const real = globalThis.fetch;
  const sha = HEAD;
  const prBody = {
    number: 200,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha, ref: 'feature/x' },
    base: { sha: OLD_MERGE_BASE, ref: 'main' },
    changed_files: 1,
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ message: 'Not Found', documentation_url: 'x' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/pulls/200')) return new Response(JSON.stringify(prBody), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/commits/') && u.includes('/check-runs')) {
      return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/issues/200/comments')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/pulls/200/files')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    await withRepoEnv(() =>
      assert.rejects(
        () => buildVerdict(200, { policy: policy({ require_current_base: true }) }),
        /unreadable|Not Found|404|ref\/heads/i,
        'a failed main-head read must throw (run exits 2), never evaluate without the fact',
      ),
    );
  } finally {
    globalThis.fetch = real;
  }
});

test('buildVerdict (gate-run) supplies base currency to evaluate and BLOCKS a stale base', async () => {
  const { buildVerdict } = await import('../../scripts/maintainer/gate-run.mjs');
  const real = globalThis.fetch;
  const prBody = {
    number: 200,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'feature/x' },
    base: { sha: OLD_MERGE_BASE, ref: 'main' },
    changed_files: 1,
  };
  const now = new Date().toISOString();
  const checks = { total_count: 0, check_runs: [] };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { sha: MAIN_HEAD } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/compare/')) {
      // REAL GitHub compare shape (deepseek-flash review, 2026-11-22): the
      // merge base rides at merge_base_commit.sha; there is no top-level
      // merge_base_sha field. Fabricating one here is what kept the suite
      // green over a dead gate.
      return new Response(JSON.stringify({ status: 'behind', merge_base_commit: { sha: OLD_MERGE_BASE }, ahead_by: 2, behind_by: 3 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/pulls/200') && !u.includes('/files')) return new Response(JSON.stringify(prBody), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/commits/') && u.includes('/check-runs')) return new Response(JSON.stringify(checks), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/issues/200/comments')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/pulls/200/files')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    await withRepoEnv(async () => {
      const built = await buildVerdict(200, { policy: policy({ require_current_base: true }), now });
      assert.equal(built.base.main_head, MAIN_HEAD);
      assert.equal(built.base.merge_base, OLD_MERGE_BASE);
      assert.ok(built.result.reasons.includes('base_not_current'), JSON.stringify(built.result.reasons));
      assert.equal(built.result.decision, 'block');
    });
  } finally {
    globalThis.fetch = real;
  }
});
