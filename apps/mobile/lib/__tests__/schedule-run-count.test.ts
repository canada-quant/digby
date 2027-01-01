/**
 * Mobile parity for the schedule run-count rule (owner directive 2026-12-31,
 * P0 clean Schedules UI): identical boundaries to
 * frontend/lib/schedule-run-count.test.ts — NULL maxRuns and legacy
 * default-500 renewing rows show "N runs"; deliberate finite caps
 * (50/84/90/180) and a stopping 500 keep "X/Y".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_DEFAULT_MAX_RUNS,
  isLegacyDefaultCapRow,
  renewsAtExhaustion,
  showsRunCap,
  scheduleRunCountLabel,
} from '../schedule-run-count';

const base = {
  kind: 'recurring' as const,
  runsCount: 12,
  maxRuns: null as number | null,
  renewOnExhaustion: null as boolean | null,
  promptSetBy: 'machine' as string | null,
};

test('renewsAtExhaustion derives from authorship when the flag is NULL', () => {
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: true, promptSetBy: 'user' }), true);
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: false, promptSetBy: 'machine' }), false);
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'machine' }), true);
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'system' }), true);
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'user' }), false);
  assert.equal(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: null }), false);
});

test('LEGACY default is 500 and only recurring renewing 500s qualify', () => {
  assert.equal(LEGACY_DEFAULT_MAX_RUNS, 500);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: 500, promptSetBy: 'machine' }), true);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' }), true);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' }), false);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: 500, promptSetBy: 'user' }), false);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: 84, promptSetBy: 'machine' }), false);
  assert.equal(isLegacyDefaultCapRow({ ...base, maxRuns: null }), false);
  assert.equal(isLegacyDefaultCapRow({ ...base, kind: 'once', maxRuns: 1 }), false);
});

test('run-count labels: clean for perpetual/legacy, X/Y only for deliberate caps', () => {
  assert.equal(scheduleRunCountLabel({ ...base, maxRuns: null }), '12 runs');
  assert.equal(scheduleRunCountLabel({ ...base, maxRuns: 500, promptSetBy: 'machine' }), '12 runs');
  assert.equal(scheduleRunCountLabel({ ...base, maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' }), '12 runs');
  for (const cap of [50, 84, 90, 180]) {
    assert.equal(scheduleRunCountLabel({ ...base, maxRuns: cap }), `12/${cap} runs`);
  }
  assert.equal(scheduleRunCountLabel({ ...base, maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' }), '12/500 runs');
  assert.equal(scheduleRunCountLabel({ ...base, maxRuns: 500, promptSetBy: 'user' }), '12/500 runs');
  assert.equal(scheduleRunCountLabel({ ...base, kind: 'once', runsCount: 0, maxRuns: 1, promptSetBy: null }), '0/1 run');
  assert.equal(showsRunCap({ ...base, maxRuns: null }), false);
  assert.equal(showsRunCap({ ...base, maxRuns: 84 }), true);
});
