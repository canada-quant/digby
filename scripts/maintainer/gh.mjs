// Shared GitHub REST helpers for the maintainer pipeline.
//
// No dependency: Node 20 ships global fetch. Every call defaults to the EPHEMERAL
// GITHUB_TOKEN of the run. The ONE deliberate exception (ticket 8eb3b4c7) is the
// merge arm: `mergeToken()` exposes the OPTIONAL `MAINTAINER_MERGE_TOKEN`
// repository secret — a workflow-scoped PAT that can merge pull requests whose
// diff touches `.github/workflows/**`, the one class GitHub refuses to the run's
// own App installation token (403 "…without `workflows` permission", observed on
// gate run 44868773028 / PR #145). It is passed EXPLICITLY and ONLY by
// gate-run.mjs's mergeAtHead (`authToken`); since 2026-11-24 the evaluation path
// ALSO consults its PRESENCE — `Boolean(mergeToken())` in buildVerdict, a boolean
// for the security-sensitive fail-closed guard (gate.mjs §5b), never the VALUE:
// no evaluation, label, check-run or read call carries it as a credential.
// Labels, check runs and every read never see the token itself. Secret absent
// (the default, and the kill switch): mergeToken() is empty, the guard treats
// the class as unconfigured (fail CLOSED), and every call uses the run token,
// exactly as before.

const API = 'https://api.github.com';

export function token() {
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!t) throw new Error('no token: set GITHUB_TOKEN');
  return t;
}

/**
 * The OPTIONAL arm-only merge token (ticket 8eb3b4c7): empty when the
 * MAINTAINER_MERGE_TOKEN repository secret is absent. Callers must never use it
 * for anything but a MERGE-class call (see the module comment).
 */
export function mergeToken() {
  return String(process.env.MAINTAINER_MERGE_TOKEN || '').trim();
}

export function repoRef() {
  const slug = process.env.GITHUB_REPOSITORY;
  if (!slug || !slug.includes('/')) throw new Error('set GITHUB_REPOSITORY=owner/repo');
  const [owner, repo] = slug.split('/');
  return { owner, repo, slug };
}

export async function api(path, { method = 'GET', body, accept, allowStatus = [], authToken } = {}) {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    method,
    headers: {
      Authorization: `Bearer ${authToken || token()}`,
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'digby-maintainer',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok && !allowStatus.includes(res.status)) {
    throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 800)}`);
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/**
 * All pages of a LIST endpoint (per_page=100).
 *
 * `maxPages` is explicit because a silent stop is a correctness bug here: a
 * truncated changed-file list would drop a security-sensitive path and with it the
 * security-review requirement. Callers compare the returned length against the
 * authoritative count on the object they are reading (see `getFiles`).
 */
export async function paginate(path, { maxPages = 30 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const sep = path.includes('?') ? '&' : '?';
    const { body } = await api(`${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(body)) break;
    out.push(...body);
    if (body.length < 100) break;
  }
  return out;
}

export async function getPr(n) {
  const { owner, repo } = repoRef();
  const { body } = await api(`/repos/${owner}/${repo}/pulls/${n}`);
  return body;
}

/**
 * Check runs for a commit.
 *
 * IMPORTANT: `/commits/{ref}/check-runs` returns an OBJECT `{total_count, check_runs}`,
 * NOT an array. Running it through `paginate()` (which is array-only) silently
 * yields `[]`, which makes every required check read as `check_missing` (no PR can
 * ever pass) and every post-merge verification read `absent` (a self-revert loop on
 * every merge). This was a real defect caught in review — the fix is to read
 * `.check_runs` out of each page explicitly.
 */
export async function getCheckRuns(sha) {
  const { owner, repo } = repoRef();
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const { body } = await api(
      `/repos/${owner}/${repo}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`,
    );
    const runs = Array.isArray(body) ? body : (body && body.check_runs) || [];
    all.push(...runs);
    const total = body && typeof body.total_count === 'number' ? body.total_count : all.length;
    if (runs.length < 100 || all.length >= total) break;
  }
  return all.map((r) => ({
    id: r.id,
    name: r.name,
    head_sha: r.head_sha,
    status: r.status,
    conclusion: r.conclusion,
    started_at: r.started_at,
    completed_at: r.completed_at,
    details_url: r.details_url,
    // WHO authored the check run — the identity the identity-bound approval is
    // validated against (gate.mjs parseApprovals): only a token of the App whose
    // slug policy.approval.app_slug names can produce a check run with that app.
    app: r.app ? { id: r.app.id, slug: r.app.slug } : null,
    // output is where approve.mjs carries the bound payload (fenced JSON in
    // output.summary). Kept verbatim; gate.mjs parses it.
    output: r.output ? { title: r.output.title, summary: r.output.summary } : null,
  }));
}

export async function getComments(n) {
  const { owner, repo } = repoRef();
  return paginate(`/repos/${owner}/${repo}/issues/${n}/comments`);
}

/**
 * Pure diff of two COMPLETE git tree listings (from GET /git/trees/{sha}?recursive=1)
 * by path + blob sha (+ mode): the complete set of changed paths between the two
 * trees. Renames appear as a removed old path plus an added new path — a superset
 * of GitHub's changed-file entries (which collapse an unchanged rename into one
 * `renamed` entry) and therefore never drops a path.
 *
 * Blob shas follow the PR files API's own convention (verified live on a removed
 * file: the API returns the BASE blob sha for `removed`):
 *   added/modified -> head blob sha; removed -> base blob sha.
 */
export function diffTrees(baseEntries = [], headEntries = []) {
  const toMap = (entries) => {
    const m = new Map();
    for (const e of entries || []) {
      if (!e || e.type === 'tree') continue;
      m.set(String(e.path), { sha: e.sha, mode: e.mode, type: e.type });
    }
    return m;
  };
  const base = toMap(baseEntries);
  const head = toMap(headEntries);
  const files = [];
  for (const [filename, h] of head) {
    const b = base.get(filename);
    if (!b) files.push({ filename, status: 'added', sha: h.sha });
    else if (b.sha !== h.sha || b.mode !== h.mode) files.push({ filename, status: 'modified', sha: h.sha });
  }
  for (const [filename, b] of base) {
    if (!head.has(filename)) files.push({ filename, status: 'removed', sha: b.sha });
  }
  files.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  return files;
}

async function getGitTree(owner, repo, sha) {
  const { body } = await api(`/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`);
  if (!body || !Array.isArray(body.tree)) throw new Error(`git/trees/${sha}: response carries no tree array`);
  return { sha: body.sha || null, tree: body.tree, truncated: body.truncated === true };
}

/**
 * COMPLETE changed-file list for a PR from GITHUB METADATA ONLY (never a checkout):
 * the recursive git trees of the merge base and the head, diffed in code by path +
 * blob sha. Used when the PR files endpoint cannot supply the whole list — GitHub
 * caps GET /pulls/{n}/files at 3,000 files, so any larger PR is truncated there no
 * matter how far you paginate.
 *
 * FAIL-CLOSED: `complete: false` whenever a complete list cannot be PROVEN —
 * missing refs, unreadable merge base, a tree the API reports as `truncated: true`,
 * a prefix path the tree diff does not contain (wrong comparison base), a diff
 * smaller than the PR's own declared count, or any API error. The caller must then
 * keep the partial list marked truncated so the gate BLOCKS.
 */
export async function getCompleteChangedFiles(pr, apiPrefix = []) {
  const { owner, repo } = repoRef();
  const baseSha = pr && pr.base && pr.base.sha;
  const headSha = pr && pr.head && pr.head.sha;
  if (!baseSha || !headSha) return { complete: false, reason: 'missing_base_or_head_sha', files: [] };
  try {
    // The PR diff is the THREE-DOT diff (merge base -> head), not base tip -> head:
    // a base that moved since the branch point must not show main's newer commits
    // as changes of this PR.
    const cmp = await getCompare(baseSha, headSha);
    const mergeBase = cmp.merge_base_sha;
    if (!mergeBase) return { complete: false, reason: 'merge_base_unreadable', files: [] };
    const [baseTree, headTree] = await Promise.all([
      getGitTree(owner, repo, mergeBase),
      getGitTree(owner, repo, headSha),
    ]);
    if (baseTree.truncated || headTree.truncated) {
      return { complete: false, reason: 'git_tree_truncated', files: [] };
    }
    const files = diffTrees(baseTree.tree, headTree.tree);
    // Integrity cross-check: every path the PR files API did report (including a
    // rename's previous_filename) must be in the tree diff. A miss means the tree
    // diff compared a different base than GitHub's PR diff — so it cannot be
    // trusted as THE PR's complete list: fail closed rather than pass on it.
    const paths = new Set(files.map((f) => f.filename));
    let mismatched = 0;
    for (const f of apiPrefix) {
      if (f && f.filename && !paths.has(f.filename)) mismatched += 1;
      if (f && f.previous_filename && !paths.has(f.previous_filename)) mismatched += 1;
    }
    if (mismatched > 0) {
      return { complete: false, reason: `tree_diff_prefix_mismatch:${mismatched}`, files: [] };
    }
    if (typeof pr.changed_files === 'number' && files.length < pr.changed_files) {
      return { complete: false, reason: `tree_diff_below_declared:${files.length}/${pr.changed_files}`, files: [] };
    }
    return { complete: true, reason: null, files };
  } catch (err) {
    return { complete: false, reason: 'tree_enumeration_failed:' + String((err && err.message) || err).slice(0, 200), files: [] };
  }
}

/**
 * Changed files, with the PR's own count so a truncated list is detectable.
 *
 * GitHub documents GET /pulls/{n}/files as capped at 3,000 files (page 31
 * returns [] with Link rel="last" = page 30), so for a PR over
 * that cap the list is completed from the git trees API instead (metadata only —
 * no checkout, no PR code executed). `truncated` stays true ONLY when completeness
 * could not be proven; `source` says which route produced the list ('pulls-files'
 * for a complete files-API list, 'git-trees' for the completed one). Every
 * consumer (gate-run.mjs, approve.mjs, attest.mjs, intake-run.mjs) reads this ONE
 * function, so the file set and its filesDigest stay identical across them.
 */
export async function getFiles(n) {
  const { owner, repo } = repoRef();
  const pr = await getPr(n);
  const raw = await paginate(`/repos/${owner}/${repo}/pulls/${n}/files`);
  const mapFile = (f) => ({ filename: f.filename, status: f.status, sha: f.sha, additions: f.additions, deletions: f.deletions });
  const declaredCount = typeof pr.changed_files === 'number' ? pr.changed_files : null;
  const partial = (declaredCount !== null && declaredCount > raw.length) || (declaredCount === null && raw.length >= 3000);
  if (!partial) {
    return {
      files: raw.map(mapFile),
      declaredCount,
      truncated: false,
      complete: true,
      source: 'pulls-files',
      reason: null,
    };
  }
  const complete = await getCompleteChangedFiles(pr, raw);
  if (complete.complete) {
    return {
      files: complete.files.map((f) => ({ filename: f.filename, status: f.status, sha: f.sha, additions: 0, deletions: 0 })),
      declaredCount,
      truncated: false,
      complete: true,
      source: 'git-trees',
      reason: null,
    };
  }
  return {
    files: raw.map(mapFile),
    declaredCount,
    truncated: true,
    complete: false,
    source: 'pulls-files',
    reason: complete.reason,
  };
}

/**
 * The current head sha of the DEFAULT branch — the fact every base-currency
 * check is measured against (policy.require_current_base, 2026-11-22
 * hardening). Never guessed: a missing/unreadable ref THROWS so the caller
 * fails loudly rather than evaluating a gate that cannot prove the base.
 */
export async function getMainHeadSha(branch = 'main') {
  const { owner, repo } = repoRef();
  const { body } = await api(`/repos/${owner}/${repo}/git/ref/heads/${branch}`, { allowStatus: [404] });
  const sha = body && body.object && body.object.sha;
  if (!sha) throw new Error(`default branch '${branch}' unreadable — cannot verify base currency (ref/heads/${branch})`);
  return sha;
}

/**
 * compare(base...head): how the PR head relates to the CURRENT main head.
 * `merge_base_commit.sha === main head` is the exact condition "the head
 * contains all of main" — i.e. a squash of this head onto main reproduces the
 * head's own tree, so the green checks ON THE HEAD tested precisely the
 * content that will land (see gate.mjs § base currency).
 *
 * FIELD NAME (deepseek-flash review blocker, 2026-11-22): GitHub's REST
 * compare endpoint has NO top-level `merge_base_sha` — the merge base rides
 * at `merge_base_commit.sha` (verified live on PR #154: the top-level keys
 * are ahead_by, base_commit, behind_by, commits, diff_url, files, html_url,
 * merge_base_commit, patch_url, permalink_url, status, total_commits, url;
 * the repo's own pre-existing revert.mjs already read this shape). Reading an
 * invented field returned null for EVERY PR, which with
 * require_current_base:true blocked every pull request with base_not_current
 * — fail-closed in direction, but the autonomous merge path was dead. The
 * suite was blind because the fixtures fabricated the invented field; they
 * now pin the REAL shape. The returned key keeps the `merge_base_sha` name
 * (the internal contract gate-run.mjs reads); only the API-body source
 * changed. A missing merge_base_commit still yields null => the gate fails
 * closed on base currency rather than guessing.
 */
export async function getCompare(baseSha, headSha) {
  const { owner, repo } = repoRef();
  const { body } = await api(`/repos/${owner}/${repo}/compare/${baseSha}...${headSha}`);
  return {
    status: body && body.status,
    merge_base_sha: (body && body.merge_base_commit && body.merge_base_commit.sha) || null,
    ahead_by: body && typeof body.ahead_by === 'number' ? body.ahead_by : null,
    behind_by: body && typeof body.behind_by === 'number' ? body.behind_by : null,
  };
}