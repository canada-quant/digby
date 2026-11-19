// Shared GitHub REST helpers for the maintainer pipeline.
//
// No dependency: Node 20 ships global fetch. Every call is authenticated with the
// EPHEMERAL GITHUB_TOKEN of the run — the pipeline stores no repository secret.

const API = 'https://api.github.com';

export function token() {
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!t) throw new Error('no token: set GITHUB_TOKEN');
  return t;
}

export function repoRef() {
  const slug = process.env.GITHUB_REPOSITORY;
  if (!slug || !slug.includes('/')) throw new Error('set GITHUB_REPOSITORY=owner/repo');
  const [owner, repo] = slug.split('/');
  return { owner, repo, slug };
}

export async function api(path, { method = 'GET', body, accept, allowStatus = [] } = {}) {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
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
    files: files.map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    declaredCount: typeof pr.changed_files === 'number' ? pr.changed_files : null,
    truncated: typeof pr.changed_files === 'number' ? pr.changed_files > files.length : false,
  };
}