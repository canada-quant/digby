/// <reference types="node" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentTogglePatch, applyPatch, defaultPrefs, effective, hasOverrides, quietHoursPatch, stepHour } from './push-prefs';

const A = 'agent-1';

test('effective: the agent switch wins; absent follows the account-wide one', () => {
  const p = { ...defaultPrefs(), categories: { ...defaultPrefs().categories, findings: false }, agents: { [A]: { findings: true } } };
  assert.equal(effective(p, 'findings', A), true);
  assert.equal(effective(p, 'findings', 'other'), false);
  assert.equal(effective(p, 'approvals', A), true);
  assert.equal(effective(p, 'findings'), false);
});

test('a toggle equal to the default clears the override (and the agent entry)', () => {
  const p = defaultPrefs();
  const off = agentTogglePatch(p, A, 'findings', false);
  assert.deepEqual(off, { agents: { [A]: { findings: false } } });
  const p2 = applyPatch(p, off);
  assert.equal(hasOverrides(p2, A), true);
  const back = agentTogglePatch(p2, A, 'findings', true);
  assert.deepEqual(back, { agents: { [A]: null } });
  assert.equal(hasOverrides(applyPatch(p2, back), A), false);
});

test('quiet hours: start == end is off; hours wrap', () => {
  assert.deepEqual(quietHoursPatch(22, 7, 'America/Toronto'), { quietHours: { startHour: 22, endHour: 7 }, timeZone: 'America/Toronto' });
  assert.deepEqual(quietHoursPatch(9, 9, 'UTC'), { quietHours: null, timeZone: 'UTC' });
  assert.deepEqual(quietHoursPatch(null, 7, null), { quietHours: null, timeZone: null });
  assert.equal(stepHour(23, 1), 0);
  assert.equal(stepHour(0, -1), 23);
});

test('applyPatch mirrors the server merge', () => {
  const p = applyPatch(defaultPrefs(), { showPreviews: true, categories: { runs: false }, quietHours: { startHour: 1, endHour: 2 } });
  assert.equal(p.showPreviews, true);
  assert.equal(p.categories.runs, false);
  assert.equal(p.categories.findings, true);
  assert.deepEqual(p.quietHours, { startHour: 1, endHour: 2 });
});
