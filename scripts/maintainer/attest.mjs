#!/usr/bin/env node
// attest.mjs — record an INDEPENDENT REVIEW ATTESTATION on a pull request.
//
// This is the only supported way to satisfy the gate. It takes a review report
// from a reviewer that is NOT the implementer, binds it to the EXACT head SHA it
// reviewed, computes a digest over the canonical payload, and posts it as a
// hidden-marker comment on the PR. `gate.mjs` then re-validates everything.
//
// USAGE (the recurring lane runs this after handing the head to a reviewer):
//
//   node scripts/maintainer/attest.mjs \
//     --pr 21 \
//     --report /tmp/review.json \
//     --reviewer-identity "reviewer:digby-code-seat" \
//     --reviewer-model "glm-5.3" \
//     --author-identity "lane:b3228585" \
//     --author-model "deepseek-flash"
//
// `--report` shape (the reviewer writes this; unknown keys are ignored):
//   {
//     "verdict": "pass" | "fail",
//     "findings": [{"severity":"blocker|major|minor|note","summary":"…","resolved":bool}],
//     "tests": {"fail_first": true, "command": "…", "waiver_reason": "docs-only …"},
//     "security_reviewed": true,
//     "security_paths_reviewed": ["backend/src/x/auth/y.ts"]
//   }
//
// SAFETY: this script never checks out or runs the PR's code. It reads the report
// file the reviewer produced and the PR's metadata. Attestation claims are only
// as good as the review behind them — which is why the reviewer identity, model
// and digest are all recorded and independently checked by the gate.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestOf } from '../../.github/maintainer/gate.mjs';
import { api, getCheckRuns, getFiles, getPr, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
}

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function buildPayload({ pr, policy, report, reviewer, author, checksReviewed, now }) {
  const base = {
    schema_version: policy.attestation.schema_version,
    head_sha: pr.head.sha,
    base_sha: (pr.base && pr.base.sha) || null,
    pr: pr.number,
    verdict: report.verdict === 'pass' ? 'pass' : 'fail',
    generated_at: now,
    author,
    reviewer,
    checks_reviewed: checksReviewed,
    findings: Array.isArray(report.findings) ? report.findings : [],
    tests: report.tests || { fail_first: false },
    security_reviewed: report.security_reviewed === true,
    security_paths_reviewed: Array.isArray(report.security_paths_reviewed) ? report.security_paths_reviewed : [],
  };
  return { ...base, digest: digestOf(base) };
}

export function renderComment(payload) {
  return [
    '<!-- digby-maintainer-attestation:begin -->',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    '<!-- digby-maintainer-attestation:end -->',
    '',
    `Independent review attestation for head \`${payload.head_sha}\` — verdict **${payload.verdict}**.`,
    `Reviewer: \`${payload.reviewer.model}\` via \`${payload.reviewer.identity}\`; implementer: \`${payload.author.model}\` via \`${payload.author.identity}\`.`,
    `Digest \`${payload.digest}\` covers every field above, so any later edit to this block is detectable.`,
    '',
    '_Bound to this exact head SHA: a new commit invalidates it and requires a fresh review._',
  ].join('\n');
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const n = Number(arg('pr', process.env.PR_NUMBER || 0));
  if (!Number.isFinite(n) || n <= 0) throw new Error('pass --pr <number>');

  const reportPath = arg('report');
  if (!reportPath) throw new Error('pass --report <path to the reviewer JSON>');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));

  // Fail fast on a missing/placeholder reviewer model. The gate rejects these too
  // (`reviewer_model_placeholder`), but a lane should never get that far: passing
  // no --reviewer-model must not silently satisfy the independence requirement.
  const FORBIDDEN = ['unset', 'unknown', 'n/a', 'none', ''];
  const reviewerModel = arg('reviewer-model', '');
  const authorModel = arg('author-model', '');
  if (FORBIDDEN.includes(String(reviewerModel).toLowerCase())) {
    throw new Error('--reviewer-model is required and must name the model that performed the review');
  }
  if (FORBIDDEN.includes(String(authorModel).toLowerCase())) {
    throw new Error('--author-model is required and must name the model that implemented the change');
  }
  if (reviewerModel === authorModel) {
    throw new Error(`refusing to attest: reviewer model ${reviewerModel} is the implementer model — that is not an independent review`);
  }
  if (!report.verdict) throw new Error('the report must carry a verdict ("pass" or "fail")');

  const pr = await getPr(n);
  const head = arg('head', pr.head.sha);
  if (head !== pr.head.sha) {
    throw new Error(`refusing to attest: --head ${head} is not the current head ${pr.head.sha}`);
  }

  const checks = await getCheckRuns(pr.head.sha);
  const checksReviewed = arg('checks-reviewed')
    ? arg('checks-reviewed').split(',').map((s) => s.trim())
    : (policy.required_checks || []);

  const payload = buildPayload({
    pr,
    policy,
    report,
    reviewer: {
      identity: arg('reviewer-identity', ''),
      model: reviewerModel,
      role: arg('reviewer-role', 'independent-reviewer'),
    },
    author: {
      identity: arg('author-identity', ''),
      model: authorModel,
    },
    checksReviewed,
    now: new Date().toISOString(),
  });

  if (!payload.reviewer.identity) throw new Error('--reviewer-identity is required (who performed the review)');
  if (!payload.author.identity) throw new Error('--author-identity is required (who implemented the change)');
  if (payload.reviewer.identity === payload.author.identity && policy.attestation.require_distinct_identity) {
    throw new Error('refusing to attest: reviewer identity equals implementer identity');
  }

  const body = renderComment(payload);
  const { body: posted } = await api(`/repos/${owner}/${repo}/issues/${n}/comments`, { method: 'POST', body: { body } });

  console.log(
    JSON.stringify(
      {
        pr: n,
        head_sha: pr.head.sha,
        verdict: payload.verdict,
        digest: payload.digest,
        comment_id: posted && posted.id,
        checks_on_head: checks.filter((c) => c.head_sha === pr.head.sha).map((c) => `${c.name}=${c.conclusion}`),
        changed_files: (await getFiles(n)).length,
      },
      null,
      2,
    ),
  );
}

export function shortSha(sha) {
  return createHash('sha256').update(String(sha)).digest('hex').slice(0, 8);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('attest failed:', err && err.message);
    process.exit(2);
  });
}