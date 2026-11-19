#!/usr/bin/env node
// revert.mjs — open a REVERT pull request for a landed commit.
//
// Policy: main is never force-pushed and never history-rewritten. A bad merge is
// undone by a normal revert PR that travels through the SAME gate (required CI +
// an independent attestation on ITS OWN head), so the recovery path cannot be
// used to smuggle a change past review.
//
// TRUST: a revert operates on TRUSTED main history — never on a contributor's
// branch and never on untrusted PR code. The working copy this script clones is
// main, and the inverse patch is produced by `git revert` over a commit that is
// already an ancestor of main.
//
// USAGE (from the maintainer lane, which has a clone + a contents:write token):
//   GH_TOKEN=… node scripts/maintainer/revert.mjs \
//     --sha <landed sha> --reason "post-merge verification failed: …" --original-pr 21

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { api, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function revertBranchName(sha) {
  return `maintainer/revert-${String(sha).slice(0, 12)}`;
}

export function revertPrBody({ sha, reason, originalPr }) {
  return [
    `Reverts \`${sha}\`${originalPr ? ` (landed as #${originalPr})` : ''}.`,
    '',
    '## Why',
    '',
    reason || 'Post-merge verification failed.',
    '',
    '## How this PR is treated',
    '',
    'This is an ordinary pull request: it needs the required checks and an independent-review',
    'attestation on its own head, exactly like any other change. Reverting is not a bypass.',
    '',
    'Main was NOT force-pushed and no history was rewritten.',
    '',
    '_Opened automatically by `scripts/maintainer/revert.mjs`; policy `.github/maintainer/policy.json`._',
  ].join('\n');
}

function git(cwd, args, env) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo, slug } = repoRef();
  const sha = arg('sha', process.env.MERGE_SHA);
  if (!sha) throw new Error('pass --sha <the landed commit to revert>');
  const reason = arg('reason', process.env.REVERT_REASON || '');
  const originalPr = arg('original-pr', process.env.PR_NUMBER || '');
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error('a contents:write token is required (GH_TOKEN)');
  const base = policy.default_branch || 'main';
  const branch = revertBranchName(sha);

  // Refuse to revert anything that is not an ancestor of the default branch.
  // `compare` does NOT 404 for a commit that exists but is unmerged — it answers
  // 200 with the divergence counts — so 404 alone is not a usable guard (an
  // earlier version made exactly that mistake). We assert ancestry directly.
  const { body: baseRef } = await api(`/repos/${owner}/${repo}/git/ref/heads/${base}`);
  const baseSha = baseRef.object.sha;
  const { body: cmp } = await api(`/repos/${owner}/${repo}/compare/${sha}...${baseSha}`, { allowStatus: [404] });
  const mergeBase = cmp && cmp.merge_base_commit && cmp.merge_base_commit.sha;
  const isAncestor = mergeBase === sha;
  if (!isAncestor) {
    throw new Error(
      `refusing to revert ${sha}: it is not an ancestor of ${base} ` +
        `(merge-base ${mergeBase ? mergeBase.slice(0, 12) : 'unknown'}). Reverting an unmerged commit is not a rollback.`,
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'digby-revert-'));
  try {
    git(tmpdir(), ['clone', '--quiet', '--filter=blob:none', '--no-checkout', `https://x-access-token:${token}@github.com/${slug}.git`, dir]);
    git(dir, ['checkout', '-q', '-b', branch, 'origin/' + base]);
    // A revert that conflicts must FAIL LOUDLY and clean up without masking the
    // real error: `git revert --abort` itself exits non-zero when no revert is in
    // progress, so it is wrapped, not awaited blindly.
    let revertOk = true;
    try {
      git(dir, ['revert', '--no-edit', sha]);
    } catch {
      revertOk = false;
    }
    if (!revertOk) {
      try {
        git(dir, ['revert', '--abort'], { GIT_EDITOR: 'true' });
      } catch {
        /* nothing to abort — the original failure is the one worth reporting */
      }
      throw new Error(`git revert ${sha} did not apply cleanly — resolve it by hand and re-run (no branch was pushed)`);
    }
    const revertSha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['push', '-q', 'origin', `${branch}:${branch}`]);

    const { body: pr, status: prStatus } = await api(`/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      body: { title: `revert: ${String(sha).slice(0, 12)}`, head: branch, base, body: revertPrBody({ sha, reason, originalPr }), draft: false },
      allowStatus: [201, 422],
    });
    const prNumber = pr && (pr.number || (pr.errors && undefined));
    if (prNumber) {
      await api(`/repos/${owner}/${repo}/issues/${prNumber}/labels`, {
        method: 'POST',
        body: { labels: [policy.revert_label || 'maintainer:revert'] },
        allowStatus: [200, 404, 422],
      });
    }

    console.log(
      JSON.stringify(
        {
          revert_pr: prNumber || null,
          pr_create_status: prStatus,
          pr_create_error: prNumber ? null : pr,
          branch,
          base,
          base_sha: baseSha,
          reverts: sha,
          revert_commit: revertSha,
          note: 'this PR now needs the required checks + its own independent attestation before it may merge',
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('revert failed:', err && err.message);
    process.exit(2);
  });
}