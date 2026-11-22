/**
 * SUP-5 — the setting's shape and WHEN a pass runs (pure).
 *
 * Pins:
 *  - normalizeProactiveSettings reads anything defensively (defaults);
 *    mergeProactiveSettings refuses an unknown cadence and backwards working
 *    hours;
 *  - the day's slots: the morning pass at the start of working hours, then
 *    every 2 / 4 / 8 hours inside them; quiet hours drop a slot;
 *  - nextPassAt in the owner's timezone (Toronto, DST included), weekends
 *    skipped when weekdays only; passDueNow never doubles a pass and never
 *    catches up a missed day, and is false in quiet hours;
 *  - the daily cap's window starts at the owner's local midnight.
 */

import {
  DEFAULT_PROACTIVE_SETTINGS, findingKey, isProactivePassPrompt, mergeProactiveSettings, normalizeProactiveSettings, PROACTIVE_PASS_PROMPT,
  type ProactiveSettings,
} from './proactive-limits';
import { inHourWindow, isQuietTime, localDayStart, nextPassAt, passDueNow, previousSlot, safeTimeZone, slotHours, zonedTime } from './proactive-clock';

const TZ = 'America/Toronto';
const S = (over: Partial<ProactiveSettings> = {}): ProactiveSettings => ({ ...normalizeProactiveSettings(null), ...over });

describe('the setting', () => {
  it('reads a missing or malformed blob as the defaults', () => {
    expect(normalizeProactiveSettings(null)).toEqual({ ...DEFAULT_PROACTIVE_SETTINGS, sources: { ...DEFAULT_PROACTIVE_SETTINGS.sources } });
    const odd = normalizeProactiveSettings({ cadenceHours: 3, workStartHour: 30, workEndHour: 2, sources: { mail: 'yes', documents: true }, quietStartHour: -1 });
    expect(odd.cadenceHours).toBe(4);
    expect(odd.workStartHour).toBe(8);
    expect(odd.workEndHour).toBe(9); // end before start is lifted to start + 1
    expect(odd.sources).toEqual({ mail: true, calendar: true, documents: true });
    expect(odd.quietStartHour).toBe(21);
  });

  it('merges a patch and refuses an unknown cadence or backwards hours', () => {
    const base = S();
    expect(mergeProactiveSettings(base, { cadenceHours: 2, sources: { documents: true } })).toEqual({ ok: true, settings: { ...base, cadenceHours: 2, sources: { ...base.sources, documents: true } } });
    expect(mergeProactiveSettings(base, { cadenceHours: 3 as any })).toMatchObject({ ok: false, error: expect.stringMatching(/2, 4, 8/) });
    expect(mergeProactiveSettings(base, { workStartHour: 17, workEndHour: 9 })).toMatchObject({ ok: false, error: expect.stringMatching(/end after/) });
    expect(mergeProactiveSettings(base, { quietEndHour: 24 })).toMatchObject({ ok: false });
  });

  it('the managed schedule is recognised by its marker; finding keys are source + item + kind', () => {
    expect(isProactivePassPrompt(PROACTIVE_PASS_PROMPT)).toBe(true);
    expect(isProactivePassPrompt('Summarise my inbox')).toBe(false);
    expect(findingKey('gmail', 't_abc', 'open_loop')).toBe('gmail:t_abc:open_loop');
  });
});

describe('the day’s slots', () => {
  it('morning pass, then every cadence inside working hours', () => {
    expect(slotHours(S({ cadenceHours: 4 }))).toEqual([8, 12, 16]);
    expect(slotHours(S({ cadenceHours: 2 }))).toEqual([8, 10, 12, 14, 16]);
    expect(slotHours(S({ cadenceHours: 8 }))).toEqual([8, 16]);
    expect(slotHours(S({ cadenceHours: 4, morningPass: false }))).toEqual([12, 16]);
  });

  it('quiet hours drop a slot (wrapping midnight); equal start and end = no quiet hours', () => {
    expect(inHourWindow(23, 21, 7)).toBe(true);
    expect(inHourWindow(6, 21, 7)).toBe(true);
    expect(inHourWindow(7, 21, 7)).toBe(false);
    expect(inHourWindow(12, 9, 9)).toBe(false);
    expect(slotHours(S({ cadenceHours: 4, workStartHour: 6, workEndHour: 22, quietStartHour: 20, quietEndHour: 7 }))).toEqual([10, 14, 18]);
  });
});

describe('nextPassAt / passDueNow in the owner’s timezone', () => {
  it('a valid zone or UTC', () => {
    expect(safeTimeZone('America/Toronto')).toBe(TZ);
    expect(safeTimeZone('Mars/Olympus')).toBe('UTC');
    expect(safeTimeZone(undefined)).toBe('UTC');
  });

  it('local wall-clock times map to the right instants (EST and EDT)', () => {
    expect(zonedTime(2026, 11, 20, 8, 0, TZ).toISOString()).toBe('2026-11-20T13:00:00.000Z');
    expect(zonedTime(2026, 7, 20, 8, 0, TZ).toISOString()).toBe('2026-07-20T12:00:00.000Z');
  });

  it('the next slot today, then tomorrow, skipping the weekend', () => {
    const s = S({ cadenceHours: 4 });
    // Friday 2026-11-20, 09:30 Toronto → 12:00 the same day.
    expect(nextPassAt(new Date('2026-11-20T14:30:00Z'), s, TZ)!.toISOString()).toBe('2026-11-20T17:00:00.000Z');
    // Friday 17:00 Toronto → Monday 08:00 (the morning pass).
    expect(nextPassAt(new Date('2026-11-20T22:00:00Z'), s, TZ)!.toISOString()).toBe('2026-11-23T13:00:00.000Z');
    // Weekends allowed → Saturday 08:00.
    expect(nextPassAt(new Date('2026-11-20T22:00:00Z'), S({ weekdaysOnly: false }), TZ)!.toISOString()).toBe('2026-11-21T13:00:00.000Z');
    // No slot at all (working hours inside quiet hours) → null.
    expect(nextPassAt(new Date('2026-11-20T14:30:00Z'), S({ workStartHour: 22, workEndHour: 24, quietStartHour: 21, quietEndHour: 7 }), TZ)).toBeNull();
  });

  it('due once per slot, within the grace window, never in quiet hours, never a missed-day catch-up', () => {
    const s = S({ cadenceHours: 4 });
    const at1205 = new Date('2026-11-20T17:05:00Z'); // 12:05 Toronto
    expect(previousSlot(at1205, s, TZ)!.toISOString()).toBe('2026-11-20T17:00:00.000Z');
    expect(passDueNow(at1205, s, TZ, null)).toBe(true);
    expect(passDueNow(at1205, s, TZ, new Date('2026-11-20T13:01:00Z'))).toBe(true); // the 08:00 pass ran; 12:00 not yet
    expect(passDueNow(at1205, s, TZ, new Date('2026-11-20T17:00:30Z'))).toBe(false); // the 12:00 pass already ran
    expect(passDueNow(new Date('2026-11-20T19:30:00Z'), s, TZ, null)).toBe(false); // 14:30: 2.5 h after the slot
    expect(passDueNow(new Date('2026-11-21T15:00:00Z'), s, TZ, null)).toBe(false); // Saturday
    expect(isQuietTime(new Date('2026-11-21T03:00:00Z'), s, TZ)).toBe(true); // 22:00 Toronto
  });

  it('the daily window starts at local midnight', () => {
    expect(localDayStart(new Date('2026-11-20T17:05:00Z'), TZ).toISOString()).toBe('2026-11-20T05:00:00.000Z');
    expect(localDayStart(new Date('2026-11-21T03:00:00Z'), TZ).toISOString()).toBe('2026-11-20T05:00:00.000Z');
  });
});
