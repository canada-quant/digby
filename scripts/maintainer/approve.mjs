#!/usr/bin/env node
// approve.mjs — post an IDENTITY-BOUND APPROVAL check run on a pull request.
//
// WHY THIS EXISTS (2026-11-22 hardening). The comment attestation (attest.mjs)
// is a structured-findings RECORD, but with one maintainer account it cannot be
// an authenticity boundary: the allowed attestation author is structurally the
// PR author, and the reviewer/author MODEL strings are caller-supplied free
// text. What binds identity on GitHub is a CHECK RUN authored by a DEDICATED
// GitHub App: `check_run.app` is set by GitHub's server from the token that
// created it — only this App's installation token can produce a check run
// carrying its slug, and this script is the only supported way to post one.
//
// WHERE THE CREDENTIAL LIVES — the point of the design. The App's private key
// must NEVER be a plain repository secret (a lane workflow on main could read
// it and self-approve everything). Two supported homes:
//
//   1. A PROTECTED environment: run this via the maintainer-approve workflow
//      (workflow_dispatch) whose job sits in environment `maintainer-approval`
//      with a required reviewer = the owner. Lane dispatches cannot make the
//      job run without the owner's environment approval.
//   2. The owner's machine only: set MAINTAINER_APP_ID + MAINTAINER_APP_PRIVATE_KEY
//      locally and run this script. The key never touches the repository.
//
// The gate re-validates everything (gate.mjs validateApproval): app slug, exact
// head, exact base (the CURRENT main head at approval time), exact diff digest
// (blob-sha bound), verdict, recency. A payload this script did not post — or
// one whose head/base/diff moved — fails closed.
//
// USAGE (owner or protected environment):
//   node scripts/maintainer/approve.mjs --pr 155
//   node scripts/maintainer/approve.mjs --pr 155 --verdict pass
// Env: MAINTAINER_APP_ID + MAINTAINER_APP_PRIVATE_KEY (PEM), or a pre-minted
//      installation token in MAINTAINER_APPROVAL_TOKEN. GITHUB_TOKEN (any
//      read-capable token) is used for the read-only PR/files/main-head reads.
//
// Exit codes: 0 approval posted · 1 refused (fail-closed) · 2 error.

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { filesDigest } from '../../.github/maintainer/gate.mjs';
import { api, getFiles, getMainHeadSha, getPr, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

/** RS256 JWT for the App, per GitHub's docs — stdlib only, no dependency. */
export function appJwt(appId, privateKeyPem, { nowMs = Date.now() } = {}) {
  // Secret stores often deliver PEMs with literal "\n" sequences; normalise
  // here so every caller gets the same forgiveness.
  const key = String(privateKeyPem).includes('\\n') ? String(privateKeyPem).replace(/\\n/g, '\n') : String(privateKeyPem);
  const now = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = { iat: now - 60, exp: now + 300, iss: String(appId) };
  const signingInput = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(claims));
  const signature = createSign('RSA-SHA256').update(signingInput).sign(key);
  return `${signingInput}.${b64url(signature)}`;
}

/** Resolve the token that carries the App's identity. */
export async function resolveApprovalToken() {
  const direct = String(process.env.MAINTAINER_APPROVAL_TOKEN || '').trim();
  if (direct) return { token: direct, source: 'MAINTAINER_APPROVAL_TOKEN' };

  const appId = String(process.env.MAINTAINER_APP_ID || '').trim();
  const key = String(process.env.MAINTAINER_APP_PRIVATE_KEY || '').trim();
  if (!appId || !key) {
    return {
      missing: 'set MAINTAINER_APP_ID + MAINTAINER_APP_PRIVATE_KEY (or a pre-minted MAINTAINER_APPROVAL_TOKEN) — and only from a protected environment or the owner machine, never as a plain repository secret',
    };
  }
  const normalizedKey = key.includes('\\n') ? key.replace(/\\n/g, '\n') : key;
  const jwt = appJwt(appId, normalizedKey);
  const { owner } = repoRef();

  const installations = [];
  for (let page = 1; page <= 5; page += 1) {
    const res = await fetch(`https://api.github.com/app/installations?per_page=100&page=${page}`, {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'digby-maintainer',
      },
    });
    if (!res.ok) throw new Error(`GET /app/installations -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.json();
    installations.push(...body);
    if (!Array.isArray(body) || body.length < 100) break;
  }
  const installation = installations.find(
    (i) => i && i.account && String(i.account.login).toLowerCase() === String(owner).toLowerCase(),
  );
  if (!installation) throw new Error(`the approver App is not installed on ${owner} (no matching installation)`);
  const res = await fetch(`https://api.github.com/app/installations/${installation.id}/access_tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'digby-maintainer',
    },
  });
  if (!res.ok) throw new Error(`POST access_tokens -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();
  return { token: body.token, source: `app:${appId}/installation:${installation.id}` };
}

export function buildApprovalPayload({ pr, mainHead, digest, verdict, policy, now }) {
  return {
    schema_version: (policy.approval && policy.approval.schema_version) || 1,
    pr: pr.number,
    head_sha: pr.head.sha,
    base_sha: mainHead,
    files_digest: digest,
    verdict,
    generated_at: now,
  };
}

/**
 * Trigger `maintainer-gate.yml` right after posting the identity-bound approval
 * so an owner approval immediately re-evaluates (and lands, if green) the PR
 * without requiring a second manual `workflow_dispatch`.
 *
 * Best-effort by design: the approval check run is already published, so a
 * refused dispatch (e.g., an owner running approve.mjs locally with a read-only
 * GITHUB_TOKEN) is reported in stdout evidence and never fails the approval.
 * Always uses the caller's GITHUB_TOKEN (never the approver App token).
 */
export async function dispatchGate(prNumber, policy, { apiImpl = api, repoRefImpl = repoRef } = {}) {
  const num = Number(prNumber);
  if (!Number.isInteger(num) || num <= 0) {
    return { dispatched: false, reason: 'invalid_pr_number' };
  }
  try {
    const { owner, repo } = repoRefImpl();
    const { status } = await apiImpl(`/repos/${owner}/${repo}/actions/workflows/maintainer-gate.yml/dispatches`, {
      method: 'POST',
      body: {
        ref: (policy && policy.default_branch) || 'main',
        inputs: { pr: String(num) },
      },
    });
    return {
      dispatched: status === 204 || status === 200,
      status,
    };
  } catch (err) {
    return {
      dispatched: false,
      error: String((err && err.message) || err).slice(0, 300),
    };
  }
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const n = Number(arg('pr', process.env.PR_NUMBER || 0));
  if (!Number.isFinite(n) || n <= 0) throw new Error('pass --pr <number>');
  const verdict = arg('verdict', 'pass');
  if (verdict !== 'pass') {
    console.error('refusing: this script posts approvals; record a fail verdict via the reviewer report path instead');
    process.exit(1);
  }

  const resolved = await resolveApprovalToken();
  if (resolved.missing) {
    // Fail-closed BEFORE any write: no credential, no approval.
    console.error(`refusing: ${resolved.missing}`);
    process.exit(1);
  }

  const pr = await getPr(n);
  const head = arg('head', pr.head.sha);
  if (head !== pr.head.sha) {
    console.error(`refusing: --head ${head} is not the current head ${pr.head.sha} — the head moved; re-review and approve the new head`);
    process.exit(1);
  }

  // Bind to the CURRENT main head: the gate compares payload.base_sha against
  // ITS OWN fresh main-head read, so an approval of a stale prospective merge
  // result cannot survive a base move.
  const mainHead = await getMainHeadSha(policy.default_branch);

  const fileInfo = await getFiles(n);
  if (fileInfo.truncated) {
    console.error(`refusing: changed-file list truncated (${fileInfo.files.length}/${fileInfo.declaredCount}) — the diff binding cannot be computed`);
    process.exit(1);
  }
  const { digest, entries } = filesDigest(fileInfo.files);
  if (entries.some((e) => !e.sha)) {
    console.error('refusing: the files API returned no blob sha for at least one file — the diff binding cannot be verified');
    process.exit(1);
  }
  const expected = arg('expected-digest');
  if (expected && expected !== digest) {
    console.error(`refusing: --expected-digest ${expected} != computed ${digest}`);
    process.exit(1);
  }

  const now = new Date().toISOString();
  const payload = buildApprovalPayload({ pr, mainHead, digest, verdict, policy, now });

  const body = {
    name: (policy.approval && policy.approval.check_name) || 'maintainer · identity-bound approval',
    head_sha: pr.head.sha,
    status: 'completed',
    conclusion: 'success',
    output: {
      title: `APPROVED — ${pr.head.sha.slice(0, 8)} @ main ${mainHead.slice(0, 8)}`,
      summary: [
        '```json',
        JSON.stringify(payload, null, 2),
        '```',
        '',
        `Identity-bound approval by the \`${policy.approval.app_slug}\` GitHub App — posted from outside the authoring lane's credential reach (protected environment or owner machine).`,
        '',
        `Bound to head \`${payload.head_sha}\`, base \`${payload.base_sha}\` (the main head at approval time) and the diff digest \`${payload.files_digest.slice(0, 16)}…\` over ${entries.length} file(s). Any later head, base or diff change invalidates it; the gate re-validates all three on every evaluation.`,
      ].join('\n'),
    },
  };

  const { status, body: created } = await api(`/repos/${owner}/${repo}/check-runs`, {
    method: 'POST',
    body,
    authToken: resolved.token,
  });
  if (status !== 201) {
    console.error(`POST check-runs -> ${status}: ${JSON.stringify(created).slice(0, 400)}`);
    process.exit(2);
  }
  const gateDispatch = process.argv.includes('--no-dispatch-gate')
    ? { dispatched: false, reason: 'disabled_by_flag' }
    : await dispatchGate(n, policy);
  console.log(
    JSON.stringify(
      {
        pr: n,
        head_sha: payload.head_sha,
        base_sha: payload.base_sha,
        files_digest: payload.files_digest,
        check_run_id: created.id,
        token_source: resolved.source,
        gate_dispatch: gateDispatch,
      },
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('approve failed:', err && err.message);
    process.exit(2);
  });
}
