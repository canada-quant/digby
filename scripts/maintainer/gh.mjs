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

/** Changed files, with the PR's own count so a truncated list is detectable. */
export async function getFiles(n) {
  const { owner, repo } = repoRef();
  const pr = await getPr(n);
  const files = await paginate(`/repos/${owner}/${repo}/pulls/${n}/files`);
  return {
    files: files.map((f) => ({ filename: f.filename, status: f.status, sha: f.sha, additions: f.additions, deletions: f.deletions })),
    declaredCount: typeof pr.changed_files === 'number' ? pr.changed_files : null,
    truncated: typeof pr.changed_files === 'number' ? pr.changed_files > files.length : false,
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