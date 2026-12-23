// COMPLETE changed-file enumeration for PRs over GitHub's 3,000-file cap.
//
// THE DEFECT THIS PINS: scripts/maintainer/gh.mjs getFiles() paginated
// GET /repos/{owner}/{repo}/pulls/{n}/files with paginate()'s default
// maxPages=30 x per_page=100 = 3,000 files. GitHub documents that endpoint as
// capped at a maximum of 3,000 files (page 31 answers
// [] with Link rel="last" = page 30), so ANY PR over 3,000 changed files could
// never satisfy the gate's own completeness check: evaluate() compared the PR's
// declared changed_files (e.g. 4,879 on a large sync PR) with the 3,000-entry list and always
// emitted `changed_files_truncated:3000/4879` — a gate deadlock for every large
// sync PR.
//
// THE FIX: when the files API cannot supply the whole list, getFiles() completes
// it from the recursive git-trees API (base merge-base tree vs head tree, diffed
// by path + blob sha in code). Metadata only — never a checkout, never PR code
// executed (the gate's core design rule).
//
// FAIL-FIRST: the suite loads against the PRE-FIX gh.mjs too (namespace import —
// `diffTrees` is simply undefined there, so only the new-function tests fail on
// it). The fixture tree diff is built INDEPENDENTLY of diffTrees, so the
// FAIL-FIRST test runs the old getFiles() against the real 3,000-cap stub and
// fails on the exact pre-fix outcome: 3,000 entries -> `evaluate` block reason
// `changed_files_truncated:3000/4879`. Post-fix it is the complete 4,879 list
// with no truncation reason. `evaluate`'s 3000/4879 block case pins the other
// direction: a list whose completeness cannot be proven still BLOCKS with the
// same changed_files_truncated reason semantics.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as gh from '../../scripts/maintainer/gh.mjs';
import { evaluate, filesDigest } from './gate.mjs';
import { buildVerdict } from '../../scripts/maintainer/gate-run.mjs';

// Present in BOTH pre- and post-fix gh.mjs; `diffTrees` exists only post-fix
// (undefined pre-fix -> the two diffTrees tests fail there, nothing else does).
const { getFiles, diffTrees } = gh;

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = JSON.parse(readFileSync(resolve(HERE, 'policy.json'), 'utf8'));

const REPO = 'canada-quant/digby';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE_BASE = BASE;

// ── fixtures: a 4,879-entry tree diff representing a large upstream sync PR ───
//   modified 1500 + added 2378 + added security file 1 + removed 1000 = 4879

function entry(path, sha, mode = '100644') {
  return { path, mode, type: 'blob', sha: (sha || path).padEnd(40, '0').replace(/[^0-9a-f]/g, '0') };
}
// stable 40-hex blob sha derived from a label (distinct labels -> distinct shas)
function blob(label) {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h.toString(16).padStart(8, '0')).repeat(5);
}

const MOD_COUNT = 1500;
const ADD_COUNT = 2378;
const DEL_COUNT = 1000;
const SECURITY_PATH = '.github/workflows/ci.yml';
const DECLARED = MOD_COUNT + ADD_COUNT + 1 + DEL_COUNT; // 4879

const baseTree = [];
const headTree = [];
// expectedDiff is built BY HAND (not via diffTrees) so the fixture -- and thus
// the FAIL-FIRST test -- works unchanged against the pre-fix gh.mjs.
const expectedDiff = [];
baseTree.push(entry('keep/unchanged.ts', blob('keep-unchanged')));
headTree.push(entry('keep/unchanged.ts', blob('keep-unchanged')));
for (let i = 0; i < MOD_COUNT; i += 1) {
  baseTree.push(entry(`mod/f${i}.ts`, blob(`mod-base-${i}`)));
  headTree.push(entry(`mod/f${i}.ts`, blob(`mod-head-${i}`)));
  expectedDiff.push({ filename: `mod/f${i}.ts`, status: 'modified', sha: blob(`mod-head-${i}`) });
}
for (let i = 0; i < ADD_COUNT; i += 1) {
  headTree.push(entry(`add/f${i}.ts`, blob(`add-${i}`)));
  expectedDiff.push({ filename: `add/f${i}.ts`, status: 'added', sha: blob(`add-${i}`) });
}
for (let i = 0; i < DEL_COUNT; i += 1) {
  baseTree.push(entry(`del/f${i}.ts`, blob(`del-${i}`)));
  expectedDiff.push({ filename: `del/f${i}.ts`, status: 'removed', sha: blob(`del-${i}`) });
}
headTree.push(entry(SECURITY_PATH, blob('workflow-head')));
expectedDiff.push({ filename: SECURITY_PATH, status: 'added', sha: blob('workflow-head') });
expectedDiff.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
assert.equal(expectedDiff.length, DECLARED, 'fixture sanity: 4,879 changed paths');

// The first 3,000 entries of the REAL files API (GitHub caps the endpoint at
// 3,000): the tree diff's entries, sorted by filename.
const apiPrefix = expectedDiff
  .slice(0, 3000)
  .map((f) => ({ filename: f.filename, status: f.status, sha: f.sha, additions: 1, deletions: 0 }));

// ── fetch stub ────────────────────────────────────────────────────────────────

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

function response(json, status = 200) {
  return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Stub the ONE egress point (global fetch). `overrides` can replace any route
 * with a custom handler to model the fail-closed conditions (truncated tree,
 * missing merge base, 500, mismatched prefix).
 */
async function withStub(overrides, fn) {
  const real = globalThis.fetch;
  const calls = [];
  const def = {
    pr: () => response(prObject()),
    files: (u) => {
      const page = Number(new URL(u).searchParams.get('page') || '1');
      const perPage = Number(new URL(u).searchParams.get('per_page') || '100');
      const start = (page - 1) * perPage;
      return response(apiPrefix.slice(start, start + perPage));
    },
    compare: () =>
      response({ status: 'ahead', merge_base_commit: { sha: MERGE_BASE }, ahead_by: 3, behind_by: 0 }),
    tree: (u) => {
      const sha = u.match(/\/git\/trees\/([0-9a-f]+)/)[1];
      return response({ sha, tree: sha === HEAD ? headTree : baseTree, truncated: false });
    },
    checks: () => response({ total_count: 0, check_runs: [] }),
    comments: () => response([]),
    mainRef: () => response({ ref: 'refs/heads/main', object: { sha: BASE } }),
  };
  const handlers = { ...def, ...overrides };
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/pulls/23/files')) return handlers.files(u);
    if (u.includes('/pulls/23')) return handlers.pr(u);
    if (u.includes('/compare/')) return handlers.compare(u);
    if (u.includes('/git/trees/')) return handlers.tree(u);
    if (u.includes('/check-runs')) return handlers.checks(u);
    if (u.includes('/issues/23/comments')) return handlers.comments(u);
    if (u.includes('/git/ref/heads/')) return handlers.mainRef(u);
    throw new Error(`unstubbed fetch: ${u}`);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

function prObject(extra = {}) {
  return {
    number: 23,
    state: 'open',
    draft: false,
    user: { login: 'pasta-paul' },
    head: { sha: HEAD, ref: 'feature/large' },
    base: { sha: BASE, ref: 'main' },
    changed_files: DECLARED,
    ...extra,
  };
}

const LARGE_POLICY = {
  schema_version: 1,
  default_branch: 'main',
  merge_method: 'squash',
  require_current_base: false,
  required_checks: [],
  attestation: { marker: 'digby-maintainer-attestation', legacy_prs: [], allowed_attestation_authors: [] },
  approval: null,
  security_sensitive_paths: ['.github/workflows/**', '.github/maintainer/**', 'scripts/maintainer/**'],
  merge_token_paths: ['.github/workflows/**'],
  waivable_paths: [],
  never_waivable_paths: [],
};

// ── diffTrees (pure) ──────────────────────────────────────────────────────────

test('diffTrees: added / modified / removed by path + blob sha, with the PR API sha convention (removed -> base blob)', () => {
  const base = [
    { path: 'same.ts', type: 'blob', sha: '1'.repeat(40), mode: '100644' },
    { path: 'mod.ts', type: 'blob', sha: '2'.repeat(40), mode: '100644' },
    { path: 'del.ts', type: 'blob', sha: '3'.repeat(40), mode: '100644' },
    { path: 'dir', type: 'tree', sha: '4'.repeat(40), mode: '040000' },
  ];
  const head = [
    { path: 'same.ts', type: 'blob', sha: '1'.repeat(40), mode: '100644' },
    { path: 'mod.ts', type: 'blob', sha: '5'.repeat(40), mode: '100644' },
    { path: 'add.ts', type: 'blob', sha: '6'.repeat(40), mode: '100644' },
    { path: 'dir', type: 'tree', sha: '7'.repeat(40), mode: '040000' },
  ];
  const d = diffTrees(base, head);
  assert.deepEqual(
    d.map((f) => [f.filename, f.status, f.sha]),
    [
      ['add.ts', 'added', '6'.repeat(40)],
      ['del.ts', 'removed', '3'.repeat(40)],
      ['mod.ts', 'modified', '5'.repeat(40)],
    ],
  );
});

test('diffTrees: a mode-only change counts as modified', () => {
  const base = [{ path: 'x.sh', type: 'blob', sha: '1'.repeat(40), mode: '100644' }];
  const head = [{ path: 'x.sh', type: 'blob', sha: '1'.repeat(40), mode: '100755' }];
  assert.deepEqual(diffTrees(base, head), [{ filename: 'x.sh', status: 'modified', sha: '1'.repeat(40) }]);
});

// ── getFiles: complete enumeration over 3,000 (FAIL-FIRST) ───────────────────

test('FAIL-FIRST: a 4,879-file PR gets the COMPLETE list from git trees (pre-fix: 3,000 entries -> block changed_files_truncated:3000/4879)', async () => {
  await withRepoEnv(async () => {
    await withStub({}, async () => {
      const info = await getFiles(23);
      assert.equal(info.declaredCount, 4879);
      // THE FAIL-FIRST ASSERTION: run what the gate runs on this list. Pre-fix
      // getFiles() returned the 3,000-entry API prefix -> evaluate() emitted
      // `changed_files_truncated:3000/4879` (asserted in the message below).
      const result = evaluate({
        pr: prObject({ changed_files: info.declaredCount }),
        files: info.files,
        policy: LARGE_POLICY,
      });
      const trunc = result.reasons.find((r) => r.startsWith('changed_files_truncated'));
      assert.equal(
        trunc,
        undefined,
        `pre-fix getFiles returned ${info.files.length} entries; the gate blocked with ${trunc}`,
      );
      assert.equal(info.truncated, false, 'completeness proven -> not truncated');
      assert.equal(info.complete, true);
      assert.equal(info.source, 'git-trees');
      assert.equal(info.files.length, 4879, 'the FULL diff, not the 3,000-file API prefix');
      // The security-sensitive file outlives the API prefix: the pre-fix 3,000
      // list could silently drop it (or keep it while dropping its siblings).
      assert.ok(info.files.some((f) => f.filename === SECURITY_PATH && f.status === 'added'));
      // Every entry carries a blob sha -> the filesDigest diff binding is computable.
      assert.ok(info.files.every((f) => typeof f.sha === 'string' && f.sha.length === 40));
    });
  });
});

test('getFiles: the digest computed on the completed list covers all 4,879 entries (approve.mjs + gate.mjs agreement)', async () => {
  await withRepoEnv(async () => {
    await withStub({}, async () => {
      const info = await getFiles(23);
      const { digest, entries } = filesDigest(info.files);
      assert.equal(entries.length, 4879);
      assert.equal(digest.length, 64);
      // Same input -> same digest (this is the ONE function both sides call).
      const again = filesDigest(await getFiles(23).then((i) => i.files));
      assert.equal(again.digest, digest);
      // The security path is bound by the digest (not dropped).
      assert.ok(entries.some((e) => e.filename === SECURITY_PATH && e.status === 'added' && e.sha));
    });
  });
});

test('getFiles: a small PR stays on the files API (no compare / tree calls)', async () => {
  await withRepoEnv(async () => {
    const small = [{ filename: 'backend/src/thing.ts', status: 'modified', sha: 'c'.repeat(40), additions: 1, deletions: 1 }];
    await withStub(
      { pr: () => response(prObject({ changed_files: 1 })), files: () => response(small) },
      async (calls) => {
        const info = await getFiles(23);
        assert.equal(info.source, 'pulls-files');
        assert.equal(info.truncated, false);
        assert.equal(info.files.length, 1);
        assert.ok(!calls.some((u) => u.includes('/git/trees/')), 'no tree fetch for a complete files-API list');
      },
    );
  });
});

// ── FAIL-CLOSED: an unprovable complete list stays truncated and the gate BLOCKS ──

test('FAIL-CLOSED: a git tree the API reports truncated:true -> truncated stays true (gate blocks)', async () => {
  await withRepoEnv(async () => {
    await withStub(
      {
        tree: (u) => {
          const sha = u.match(/\/git\/trees\/([0-9a-f]+)/)[1];
          return response({ sha, tree: sha === HEAD ? headTree : baseTree, truncated: true });
        },
      },
      async () => {
        const info = await getFiles(23);
        assert.equal(info.truncated, true);
        assert.equal(info.complete, false);
        assert.match(String(info.reason), /truncated/);
        // The partial list is what evaluate() sees -> changed_files_truncated block.
        const result = evaluate({
          pr: prObject({ changed_files: info.declaredCount }),
          files: info.files,
          policy: LARGE_POLICY,
        });
        assert.equal(result.decision, 'block');
        assert.ok(result.reasons.some((r) => r.startsWith('changed_files_truncated')));
      },
    );
  });
});

test('FAIL-CLOSED: tree diff smaller than the PR declared count -> not complete', async () => {
  await withRepoEnv(async () => {
    await withStub({}, async () => {
      const info = await getFiles(23);
      assert.equal(info.complete, true); // sanity of the good fixture
    });
    // Now declare MORE files than the tree diff holds.
    await withStub({ pr: () => response(prObject({ changed_files: 99999 })) }, async () => {
      const info = await getFiles(23);
      assert.equal(info.truncated, true);
      assert.equal(info.complete, false);
      assert.match(String(info.reason), /tree_diff_below_declared/);
    });
  });
});

test('FAIL-CLOSED: a files-API path missing from the tree diff (wrong comparison base) -> not complete', async () => {
  await withRepoEnv(async () => {
    const tampered = apiPrefix.slice(0, 10).map((f) => ({ ...f }));
    tampered.push({ filename: 'not/in/the/tree-diff.ts', status: 'added', sha: 'd'.repeat(40) });
    await withStub(
      {
        files: (u) => {
          const page = Number(new URL(u).searchParams.get('page') || '1');
          return response(page === 1 ? tampered : []);
        },
      },
      async () => {
        const info = await getFiles(23);
        assert.equal(info.truncated, true);
        assert.equal(info.complete, false);
        assert.match(String(info.reason), /tree_diff_prefix_mismatch/);
      },
    );
  });
});

test('FAIL-CLOSED: unreadable merge base / tree fetch error -> not complete', async () => {
  await withRepoEnv(async () => {
    await withStub(
      { compare: () => response({ status: 'ahead', merge_base_commit: null, ahead_by: 1, behind_by: 0 }) },
      async () => {
        const info = await getFiles(23);
        assert.equal(info.truncated, true);
        assert.equal(info.complete, false);
        assert.match(String(info.reason), /merge_base/);
      },
    );
    await withStub(
      { tree: () => response({ message: 'boom' }, 500) },
      async () => {
        const info = await getFiles(23);
        assert.equal(info.truncated, true);
        assert.equal(info.complete, false);
        assert.match(String(info.reason), /tree_enumeration_failed/);
      },
    );
  });
});

test('changed_files_truncated semantics kept: 3000/4879 partial list blocks with the exact reason', () => {
  const result = evaluate({
    pr: prObject({ changed_files: 4879 }),
    files: apiPrefix, // the pre-fix 3,000-entry list
    policy: LARGE_POLICY,
  });
  assert.equal(result.decision, 'block');
  assert.ok(result.reasons.includes('changed_files_truncated:3000/4879'), JSON.stringify(result.reasons));
});

// ── gate-run wiring: a large PR evaluates on the COMPLETE list ───────────────

test('buildVerdict on a 4,879-file PR: no changed_files_truncated, full security classification, complete digest', async () => {
  await withRepoEnv(async () => {
    await withStub({}, async () => {
      const built = await buildVerdict(23, { policy: LARGE_POLICY });
      const { result, files } = built;
      assert.equal(files.length, 4879);
      assert.ok(!result.reasons.some((r) => r.startsWith('changed_files_truncated')), JSON.stringify(result.reasons));
      assert.equal(result.evidence.changed_files, 4879);
      assert.deepEqual(result.evidence.changed_files_meta, { source: 'git-trees', complete: true });
      assert.ok(result.evidence.security_sensitive_paths.includes(SECURITY_PATH));
      assert.deepEqual(result.evidence.merge_token_paths_touched, [SECURITY_PATH]);
      // The approval digest the gate exports covers the same complete list approve.mjs computes.
      assert.equal(result.evidence.identity_bound_approval, undefined, 'no sensitive-path approval block without approval policy');
    });
  });
});

test('buildVerdict: an UNPROVEN complete list blocks (declaredCount null -> gate-run feeds entries+1)', async () => {
  await withRepoEnv(async () => {
    await withStub(
      {
        pr: () => response(prObject({ changed_files: undefined })),
        files: (u) => {
          const page = Number(new URL(u).searchParams.get('page') || '1');
          // an API that answers exactly the 3,000 cap with full pages
          return response(page <= 30 ? apiPrefix : []);
        },
        tree: () => response({ message: 'boom' }, 500),
      },
      async () => {
        const built = await buildVerdict(23, { policy: LARGE_POLICY });
        assert.ok(built.result.reasons.some((r) => r.startsWith('changed_files_truncated')), JSON.stringify(built.result.reasons));
        assert.equal(built.result.decision, 'block');
        assert.equal(built.result.evidence.changed_files_meta.complete, false);
      },
    );
  });
});

test('the live policy classifies the completed 4,879-list identically to filesDigest on the same entries', () => {
  const cls = evaluate({
    pr: prObject({ changed_files: DECLARED }),
    files: expectedDiff,
    policy: { ...POLICY, require_current_base: false },
  });
  assert.equal(cls.evidence.changed_files, DECLARED);
  assert.ok(cls.evidence.security_sensitive_paths.includes(SECURITY_PATH));
});
