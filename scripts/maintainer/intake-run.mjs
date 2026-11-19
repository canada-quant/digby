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

import { triageIssue } from '../../.github/maintainer/intake.mjs';
import { api, paginate, repoRef } from './gh.mjs';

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

function fingerprint(item, decision) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        title: item.title,
        state: item.state,
        labels: (item.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).sort(),
        priority: decision.priority,
        route: decision.route,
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

  const decision = triageIssue(item, policy);
  const fp = fingerprint(item, decision);
  const comments = await paginate(`/repos/${owner}/${repo}/issues/${n}/comments`);
  const prior = comments.filter((c) => String(c.body || '').includes(`<!-- ${MARKER}:${fp} -->`));

  if (prior.length > 0) {
    console.log(JSON.stringify({ item: n, skipped: 'already_triaged_for_this_fingerprint', fingerprint: fp, decision }, null, 2));
    return;
  }

  const existing = (item.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const add = decision.labels.filter((l) => !existing.includes(l));
  if (add.length > 0) {
    await api(`/repos/${owner}/${repo}/issues/${n}/labels`, { method: 'POST', body: { labels: add } });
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
    'Decided by `.github/maintainer/policy.json` (deterministic, no author-identity trust).',
    '',
    `- reasons: ${decision.reasons.length ? decision.reasons.map((r) => `\`${r}\``).join(', ') : '—'}`,
    `- reproduction present: ${decision.has_repro ? 'yes' : 'no'}`,
    `- labels applied: ${add.length ? add.map((l) => `\`${l}\``).join(', ') : '—'}`,
    '',
    decision.route === 'security'
      ? '**Security-sensitive.** Do not discuss implementation here. Follow `SECURITY.md`; this item is parked for the private channel.'
      : 'Next step is picked up by the maintainer lane and recorded on this item — see `docs/AUTONOMOUS_MAINTAINER.md`.',
    '',
    `_fingerprint \`${fp}\` — a re-run with an unchanged item is a no-op._`,
  ].join('\n');

  const { body: posted } = await api(`/repos/${owner}/${repo}/issues/${n}/comments`, { method: 'POST', body: { body } });

  console.log(
    JSON.stringify({ item: n, fingerprint: fp, decision, labels_added: add, comment_id: posted && posted.id }, null, 2),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('intake-run failed:', err && err.message);
    process.exit(2);
  });
}