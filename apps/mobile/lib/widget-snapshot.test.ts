/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSnapshot, sanitizeSnapshot, signedOutSnapshot, toWidgetSnapshot, type WidgetLabels } from './widget-snapshot';

const labels: WidgetLabels = {
  active: 'Active', paused: 'Paused', stopped: 'Stopped', findings: 'Findings', approvals: 'Approvals',
  lastActivity: 'Last activity', never: 'No activity yet', pickAgent: 'Choose an agent', signedOut: 'Open Digby to sign in', noAgents: 'No agents yet',
};
const AGENT = 'a9e00000-0000-4000-8000-000000000001';
const now = new Date('2026-11-20T12:00:00Z');

test('the summary becomes a compact, counts-only snapshot', () => {
  const snap = toWidgetSnapshot({
    v: 1,
    generatedAt: now.toISOString(),
    agents: [{ id: AGENT, name: 'Inbox triage', emoji: '📬', color: 'blue', status: 'active', running: true, openFindings: 3, pendingApprovals: 1, openQuestions: 2, lastActivityAt: '2026-11-20T11:00:00Z' }],
    totals: { openFindings: 3, pendingApprovals: 1, openQuestions: 2 },
  }, { locale: 'fr-CA', labels, now });
  assert.deepEqual(snap, {
    v: 1, signedIn: true, updatedAt: now.toISOString(), locale: 'fr-CA', labels,
    agents: [{ id: AGENT, name: 'Inbox triage', emoji: '📬', status: 'active', running: true, findings: 3, approvals: 3, lastActivityAt: '2026-11-20T11:00:00.000Z' }],
  });
});

test('the allow-list drops anything that is not a name, a status or a count', () => {
  const snap = sanitizeSnapshot({
    v: 1, signedIn: true, updatedAt: now.toISOString(), labels,
    refreshToken: 'eyJ.secret', accessToken: 'abc',
    agents: [
      { id: AGENT, name: 'A\nB', emoji: '🙂', status: 'weird', findings: -4, approvals: 1e9, lastActivityAt: 'not a date', summary: 'Reply to Sam', instructions: 'private' },
      { id: '../bad', name: 'x' },
    ],
  });
  const wire = JSON.stringify(snap);
  for (const secret of ['eyJ.secret', 'accessToken', 'Reply to Sam', 'private', '../bad']) assert.equal(wire.includes(secret), false, secret);
  assert.deepEqual(snap.agents, [{ id: AGENT, name: 'A B', emoji: '🙂', status: 'paused', running: false, findings: 0, approvals: 999, lastActivityAt: null }]);
});

test('signed out: no agents, even if some were passed', () => {
  const out = signedOutSnapshot({ locale: 'en-CA', labels, now });
  assert.equal(out.signedIn, false);
  assert.deepEqual(out.agents, []);
  assert.deepEqual(sanitizeSnapshot({ signedIn: false, agents: [{ id: AGENT, name: 'x' }] }).agents, []);
});

test('parse is total: bad JSON is a signed-out snapshot', () => {
  assert.equal(parseSnapshot('{nope').signedIn, false);
  assert.equal(parseSnapshot(null).agents.length, 0);
  const round = parseSnapshot(JSON.stringify(signedOutSnapshot({ locale: 'fr-CA', labels, now })));
  assert.equal(round.locale, 'fr-CA');
});
