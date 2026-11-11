#!/usr/bin/env node
// Exact-head gate runner.
//
// Reads GitHub METADATA only (PR, check runs, comments, changed files). It never
// checks out or executes the pull request's code — that is the whole reason this
// can run with a write-scoped token from the trusted default branch.
//
// Modes
//   (default)      evaluate + publish the check run + reconcile labels
//   --json         print the verdict as JSON (no writes; safe for local runs)
//   --enable-auto-merge
//                  after a PASS, turn on native auto-merge for the PR
//   --merge        after a PASS, merge at the EXACT head sha (API refuses a moved head)
//
// Exit codes: 0 pass · 1 block · 2 error

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluate, summarise } from '../../.github/maintainer/gate.mjs';
import { api, getCheckRuns, getComments, getFiles, getPr, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

export function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function prNumberFromEnv() {
  const n = process.env.PR_NUMBER || (process.env.GITHUB_EVENT_PATH && readEventPr());
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) throw new Error('set PR_NUMBER (or run on a pull_request event)');
  return num;
}

function readEventPr() {
  try {
    const raw = readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8');
    const ev = JSON.parse(raw);
    return (ev.pull_request && ev.pull_request.number) || (ev.issue && ev.issue.number) || null;
  } catch {
    return null;
  }
}

export async function buildVerdict(n, { policy = loadPolicy(), now = new Date().toISOString() } = {}) {
  const pr = await getPr(n);
  const [checks, comments, fileInfo] = await Promise.all([getCheckRuns(pr.head.sha), getComments(n), getFiles(n)]);
  const files = fileInfo.files;
  const result = evaluate({ pr: { ...pr, changed_files: fileInfo.declaredCount }, checks, comments, files, policy, now });
  return { pr, checks, comments, files, result };
}

async function publishCheck(pr, result, policy) {
  const { owner, repo } = repoRef();
  const name = policy.self_check_name;
  const body = {
    name,
    head_sha: pr.head.sha,
    status: 'completed',
    conclusion: result.decision === 'pass' ? 'success' : 'failure',
    output: {
      title: result.decision === 'pass' ? `PASS — ${pr.head.sha.slice(0, 8)}` : `BLOCK — ${result.reasons.length} reason(s)`,
      summary: summarise(result).slice(0, 60000),
    },
    details_url: process.env.GATE_DETAILS_URL || `https://github.com/${owner}/${repo}/actions`,
  };

  // Creating a check run requires a GitHub APP token. Inside Actions the
  // ephemeral GITHUB_TOKEN qualifies (with `checks: write`); a personal access
  // token does NOT — it answers 403 "You must authenticate via a GitHub App."
  //
  // That is a real constraint of the environment, not an error to crash on: a lane
  // running the gate locally (a dry run, a bootstrap PR that predates the workflow)
  // should still get the evaluation, the labels and the merge decision, with the
  // missing check stated plainly in the output. Silently swallowing it would be
  // worse — the caller would think a check had been published.
  try {
    const existing = (await getCheckRuns(pr.head.sha)).filter(
      (c) => c.name === name && c.head_sha === pr.head.sha,
    );
    // Newest slot first: sorting mirrors checkVerdictFor so a re-run updates the
    // run the gate will actually read.
    existing.sort((a, b) => {
      const ta = Date.parse(a.completed_at || a.started_at || '') || 0;
      const tb = Date.parse(b.completed_at || b.started_at || '') || 0;
      return tb - ta;
    });
    if (existing.length === 0) {
      const { body: created } = await api(`/repos/${owner}/${repo}/check-runs`, { method: 'POST', body });
      return { published: true, id: created.id };
    }
    const { body: updated } = await api(`/repos/${owner}/${repo}/check-runs/${existing[0].id}`, {
      method: 'PATCH',
      body: { conclusion: body.conclusion, output: body.output, details_url: body.details_url, status: 'completed' },
    });
    return { published: true, id: updated.id };
  } catch (err) {
    const message = String((err && err.message) || err);
    const needsApp = /401|403/.test(message) || /GitHub App/i.test(message);
    return {
      published: false,
      reason: needsApp ? 'token_cannot_create_check_runs' : 'publish_failed',
      detail: message.slice(0, 400),
      note: needsApp
        ? 'a personal access token cannot create check runs; only the workflow (GITHUB_TOKEN / a GitHub App) can. The evaluation above is still valid.'
        : undefined,
    };
  }
}

async function reconcileLabels(pr, result, policy) {
  const { owner, repo } = repoRef();
  // A LEGACY pull request is never mutated by this pipeline — not even labelled.
  // Those PRs were open before the gate existed and their own wave rule governs
  // them; adding a label would be an uninvited write to someone else's item.
  if (result.evidence && result.evidence.legacy) return { skipped: 'legacy_pr' };
  const labels = (pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const want = result.eligible_for_auto_merge ? policy.auto_merge_label : policy.blocked_label;
  const other = result.eligible_for_auto_merge ? policy.blocked_label : policy.auto_merge_label;
  if (labels.includes(other)) {
    await api(`/repos/${owner}/${repo}/issues/${pr.number}/labels/${encodeURIComponent(other)}`, {
      method: 'DELETE',
      allowStatus: [404],
    });
  }
  if (!labels.includes(want)) {
    await api(`/repos/${owner}/${repo}/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [want] } });
  }
}

async function enableAutoMerge(pr, result, policy) {
  const { owner, repo } = repoRef();
  if (!result.eligible_for_auto_merge) return { enabled: false, reason: 'gate_blocked' };
  const query = `mutation($id:ID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH}){pullRequest{number autoMergeRequest{enabledAt}}}}`;
  const { status, body } = await api('/graphql', {
    method: 'POST',
    body: { query, variables: { id: pr.node_id } },
    allowStatus: [200, 400, 422],
  });
  if (body && body.errors) return { enabled: false, reason: body.errors.map((e) => e.message).join('; ') };
  return { enabled: status === 200, status };
}

async function mergeAtHead(pr, result, policy) {
  const { owner, repo } = repoRef();
  if (!result.eligible_for_auto_merge) return { merged: false, reason: 'gate_blocked' };
  // `sha` makes GitHub refuse the merge if the head moved since we evaluated it.
  const { status, body } = await api(`/repos/${owner}/${repo}/pulls/${pr.number}/merge`, {
    method: 'PUT',
    body: {
      sha: pr.head.sha,
      merge_method: policy.merge_method || 'squash',
      commit_title: `${pr.title} (#${pr.number})`,
    },
    allowStatus: [200, 405, 409, 422],
  });
  return { merged: Boolean(body && body.merged), status, message: body && body.message };
}

async function main() {
  const args = process.argv.slice(2);
  const policy = loadPolicy();
  const n = prNumberFromEnv();
  const { pr, result } = await buildVerdict(n, { policy });

  const evidence = {
    pr: n,
    head_sha: pr.head.sha,
    base_sha: pr.base && pr.base.sha,
    decision: result.decision,
    reasons: result.reasons,
    notes: result.notes,
    eligible_for_auto_merge: result.eligible_for_auto_merge,
    evidence: result.evidence,
  };

  if (args.includes('--json')) {
    console.log(JSON.stringify(evidence, null, 2));
    process.exit(result.decision === 'pass' ? 0 : 1);
  }

  const checkId = await publishCheck(pr, result, policy);
  evidence.check_run_id = checkId;
  await reconcileLabels(pr, result, policy);

  if (args.includes('--enable-auto-merge')) {
    evidence.auto_merge = await enableAutoMerge(pr, result, policy);
  }
  if (args.includes('--merge')) {
    evidence.merge = await mergeAtHead(pr, result, policy);
  }

  console.log(JSON.stringify(evidence, null, 2));
  process.exit(result.decision === 'pass' ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('gate-run failed:', err && err.message);
    process.exit(2);
  });
}