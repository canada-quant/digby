/**
 * Schedule run-count rendering rule (owner directive 2026-12-31, P0 clean
 * Schedules UI) — pins the exact display boundaries:
 *   - maxRuns NULL (true perpetual)           → "N runs" (no suffix);
 *   - legacy default-500 renewing row         → "N runs" (inherited cap hidden);
 *   - explicit finite caps 50 / 84 / 90 / 180 → "N/Y runs" (deliberate);
 *   - a 500 that STOPS (renewal off / user)   → "N/500 runs" (deliberate);
 *   - one-shot                                → "0/1 run".
 */

import { describe, it, expect } from 'vitest';
import {
  LEGACY_DEFAULT_MAX_RUNS,
  renewsAtExhaustion,
  isLegacyDefaultCapRow,
  showsRunCap,
  scheduleRunCountLabel,
} from './schedule-run-count';

const base = {
  kind: 'recurring' as const,
  runsCount: 12,
  maxRuns: null as number | null,
  renewOnExhaustion: null as boolean | null,
  promptSetBy: 'machine' as string | null,
};

describe('renewsAtExhaustion', () => {
  it('explicit true/false wins over authorship', () => {
    expect(renewsAtExhaustion({ renewOnExhaustion: true, promptSetBy: 'user' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: false, promptSetBy: 'machine' })).toBe(false);
  });

  it('NULL derives from authorship (machine/system renew, user/null stop)', () => {
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'machine' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'system' })).toBe(true);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: 'user' })).toBe(false);
    expect(renewsAtExhaustion({ renewOnExhaustion: null, promptSetBy: null })).toBe(false);
  });
});

describe('isLegacyDefaultCapRow', () => {
  it('qualifies a recurring default-500 row that renews', () => {
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'machine' })).toBe(true);
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' })).toBe(true);
  });

  it('never qualifies explicit finite caps, a stopping 500, NULL or one-shots', () => {
    for (const cap of [50, 84, 90, 180]) {
      expect(isLegacyDefaultCapRow({ ...base, maxRuns: cap, promptSetBy: 'machine' })).toBe(false);
    }
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' })).toBe(false);
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'user' })).toBe(false);
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: null })).toBe(false);
    expect(isLegacyDefaultCapRow({ ...base, maxRuns: null })).toBe(false);
    expect(isLegacyDefaultCapRow({ ...base, kind: 'once', maxRuns: 1 })).toBe(false);
  });

  it('uses the documented legacy default of 500', () => {
    expect(LEGACY_DEFAULT_MAX_RUNS).toBe(500);
  });
});

describe('showsRunCap', () => {
  it('false for NULL maxRuns and for a legacy default-500 renewing row', () => {
    expect(showsRunCap({ ...base, maxRuns: null })).toBe(false);
    expect(showsRunCap({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'machine' })).toBe(false);
    expect(showsRunCap({ ...base, maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' })).toBe(false);
  });

  it('true for deliberate finite caps (50/84/90/180) and a stopping 500', () => {
    for (const cap of [50, 84, 90, 180]) {
      expect(showsRunCap({ ...base, maxRuns: cap, promptSetBy: 'machine', renewOnExhaustion: null })).toBe(true);
    }
    expect(showsRunCap({ ...base, maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' })).toBe(true);
    expect(showsRunCap({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'user' })).toBe(true);
    expect(showsRunCap({ ...base, maxRuns: 500, renewOnExhaustion: null, promptSetBy: null })).toBe(true);
  });
});

describe('scheduleRunCountLabel', () => {
  it('perpetual (maxRuns NULL) renders "N runs" with no cap suffix', () => {
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: null })).toBe('12 runs');
    expect(scheduleRunCountLabel({ ...base, runsCount: 1, maxRuns: null })).toBe('1 run');
    expect(scheduleRunCountLabel({ ...base, runsCount: 0, maxRuns: null })).toBe('0 runs');
  });

  it('legacy default-500 renewing row hides the inherited "/500"', () => {
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'machine' })).toBe('12 runs');
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'system' })).toBe('12 runs');
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: true, promptSetBy: 'user' })).toBe('12 runs');
  });

  it('deliberate finite caps show X/Y — including when the row renews at exhaustion', () => {
    for (const cap of [50, 84, 90, 180]) {
      expect(
        scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: cap, renewOnExhaustion: null, promptSetBy: 'machine' }),
      ).toBe(`12/${cap} runs`);
    }
    expect(scheduleRunCountLabel({ ...base, runsCount: 0, maxRuns: 84 })).toBe('0/84 runs');
  });

  it('an intentional stopping 500 keeps "X/500"', () => {
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: false, promptSetBy: 'machine' })).toBe('12/500 runs');
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: null, promptSetBy: 'user' })).toBe('12/500 runs');
    expect(scheduleRunCountLabel({ ...base, runsCount: 12, maxRuns: 500, renewOnExhaustion: null, promptSetBy: null })).toBe('12/500 runs');
  });

  it('one-shot keeps its structural cap ("0/1 run", "1/1 run")', () => {
    expect(scheduleRunCountLabel({ ...base, kind: 'once', runsCount: 0, maxRuns: 1, promptSetBy: null })).toBe('0/1 run');
    expect(scheduleRunCountLabel({ ...base, kind: 'once', runsCount: 1, maxRuns: 1, promptSetBy: null })).toBe('1/1 run');
  });
});
