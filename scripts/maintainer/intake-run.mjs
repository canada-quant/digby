#!/usr/bin/env node
// Intake runner: triage one issue/PR, stamp labels, and post ONE evidence comment.
//
// Idempotent by construction: if the evidence comment marker is already present
// with the same decision, it does nothing. A later firing therefore continues
// from GitHub state and never re-decides work already routed.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { triageIssue, classifyPullRequest, labelTransition, parsePriorDecision } from '../../.github/maintainer/intake.mjs';
import { api, paginate, getFiles, repoRef } from './gh.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const MARKER = 'digby-maintainer-intake';

function loadPolicy() {
  const path = process.env.MAINTAINER_POLICY || resolve(ROOT, '.github/maintainer/policy.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function itemNumber() {
  const raw = process.env.ITEM_NUMBER || (process.env.GITHUB_EVENT_PATH && readEvent());
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error('set ITEM_NUMBER (or run on an issues/pull_request event)');
  return n;
}

function readEvent() {
  try {
    const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    return (ev.issue && ev.issue.number) || (ev.pull_request && ev.pull_request.number) || null;
  } catch {
    return null;
  }
}

function fingerprint(item, kind, decision) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        title: item.title,
        state: item.state,
        kind,
        labels: (item.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).sort(),
        priority: decision.priority,
        route: decision.route,
        reasons: decision.reasons,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

async function main() {
  const policy = loadPolicy();
  const { owner, repo } = repoRef();
  const n = itemNumber();
  const { body: item } = await api(`/repos/${owner}/${repo}/issues/${n}`);

  // A pull request IS an issue to this API, and the issue object says so:
  // `pull_request` is present only for PRs. That is authoritative — more reliable
  // than ITEM_KIND, which a workflow_dispatch caller can typo. The split matters:
  // issues classify by TEXT (a report from the world), pull requests by CHANGED
  // FILES + concrete vulnerability claims (our own work, machine-readable).
  const kind = item.pull_request ? 'pr' : 'issue';

  let decision;
  let files = [];
  let filesTruncated = false;
  if (kind === 'pr') {
    const fileInfo = await getFiles(n);
    files = fileInfo.files;
    // PARTIAL LIST ⇒ PARTIAL CLASSIFICATION (deepseek-flash review minor,
    // 2026-11-22): pagination caps the file list, so an "ordinary" verdict
    // drawn from a truncated list is not trusted to LIFT a prior security
    // parking (labelTransition refuses it). Parking/adding is unaffected, and
    // the gate's own changed_files_truncated guard blocks such PRs from
    // merging regardless.
    filesTruncated = Boolean(fileInfo.truncated);
    decision = classifyPullRequest(item, files, policy);
  } else {
    decision = triageIssue(item, policy);
  }

  const fp = fingerprint(item, kind, decision);
  const allComments = await paginate(`/repos/${owner}/${repo}/issues/${n}/comments`);
  // PRIOR EVIDENCE IS AUTHENTICATED (adversarial review B1, 2026-11-22): the
  // marker string is public, so ANY comment containing it would otherwise
  // count as "this pipeline's prior decision" — and a PR author could forge a
  // text-only-looking decision to have a real security parking lifted. Only
  // comments authored by the pipeline's own identities count: the Actions bot
  // (how this workflow posts) and the accounts trusted to author maintainer
  // evidence (policy.attestation.allowed_attestation_authors — the same trust
  // set the gate already uses for attestations). Everything else is ignored
  // for TRANSITIONS (a human's marker-shaped comment may still be evidence for
  // humans, never for label removal).
  const ownIdentities = new Set([
    'github-actions[bot]',
    ...((policy.attestation && policy.attestation.allowed_attestation_authors) || []).map((x) => String(x).toLowerCase()),
  ]);
  const isOwn = (c) => {
    const login = c && c.user && c.user.login ? String(c.user.login).toLowerCase() : null;
    return login !== null && ownIdentities.has(login);
  };
  const prior = allComments.filter((c) => isOwn(c) && String(c.body || '').includes(`<!-- ${MARKER}`));

  if (prior.some((c) => String(c.body || '').includes(`<!-- ${MARKER}:${fp} -->`))) {
    console.log(JSON.stringify({ item: n, kind, skipped: 'already_triaged_for_this_fingerprint', fingerprint: fp, decision }, null, 2));
    return;
  }

  const existing = (item.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const priorDecisions = prior.map((c) => parsePriorDecision(c.body)).filter(Boolean);
  const transition = labelTransition({ kind, decision, existingLabels: existing, priorIntakeDecisions: priorDecisions, policy, filesTruncated });

  const add = transition.add;
  if (add.length > 0) {
    await api(`/repos/${owner}/${repo}/issues/${n}/labels`, { method: 'POST', body: { labels: add } });
  }
  // Idempotent reclassification: lift ONLY labels this pipeline itself applied on
  // purely text-only grounds (labelTransition refuses everything else — a human's
  // security label, or a prior concrete vulnerability claim, is never lifted).
  for (const name of transition.remove) {
    await api(`/repos/${owner}/${repo}/issues/${n}/labels/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }
  if (decision.priority === 'P0' || decision.route === 'security') {
    await api(`/repos/${owner}/${repo}/issues/${n}/labels`, {
      method: 'POST',
      body: { labels: [policy.blocked_label || 'maintainer:blocked'] },
    });
  }

  const body = [
    `<!-- ${MARKER}:${fp} -->`,
    `### Maintainer triage — **${decision.priority}** · route \`${decision.route}\``,
    '',
    `Decided by \`.github/maintainer/policy.json\` (deterministic, no author-identity trust) — ${kind === 'pr' ? 'classified from the CHANGED FILES + concrete vulnerability claims (pull requests are never parked on text keywords alone)' : 'classified from the report text (issue reports keep the conservative text heuristics)'}.`,
    '',
    '```json',
    JSON.stringify({ kind, priority: decision.priority, route: decision.route, reasons: decision.reasons, security_sensitive_files: decision.security_sensitive_files || [] }, null, 2),
    '```',
    '',
    `- reasons: ${decision.reasons.length ? decision.reasons.map((r) => `\`${r}\``).join(', ') : '—'}`,
    `- reproduction present: ${decision.has_repro ? 'yes' : 'no'}`,
    `- labels applied: ${add.length ? add.map((l) => `\`${l}\``).join(', ') : '—'}`,
    transition.remove.length > 0 ? `- labels REMOVED (this pipeline's own stale text-only security parking, lifted idempotently): ${transition.remove.map((l) => `\`${l}\``).join(', ')}` : '',
    transition.note ? `- note: \`${transition.note}\`` : '',
    '',
    decision.route === 'security'
      ? '**Security-sensitive.** Do not discuss implementation here. Follow `SECURITY.md`; this item is parked for the private channel.'
      : 'Next step is picked up by the maintainer lane and recorded on this item — see `docs/AUTONOMOUS_MAINTAINER.md`.',
    '',
    `_fingerprint \`${fp}\` — a re-run with an unchanged item is a no-op._`,
  ]
    .filter((line) => line !== '')
    .join('\n');

  const { body: posted } = await api(`/repos/${owner}/${repo}/issues/${n}/comments`, { method: 'POST', body: { body } });

  console.log(
    JSON.stringify({ item: n, kind, fingerprint: fp, decision, labels_added: add, labels_removed: transition.remove, comment_id: posted && posted.id }, null, 2),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('intake-run failed:', err && err.message);
    process.exit(2);
  });
}