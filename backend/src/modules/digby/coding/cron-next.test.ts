import {
  MIN_CRON_INTERVAL_MINUTES,
  MIN_CRON_INTERVAL_SEC,
  validateCronExpr,
  validateTimezone,
  parseCronExpr,
  nextCronOccurrence,
  projectCronOccurrences,
  countCronFiringsIn24h,
  estimateCronCadenceSec,
  humanizeCron,
} from './cron-next';

describe('validateTimezone', () => {
  it('accepts valid IANA timezones and trims whitespace', () => {
    for (const tz of [
      'UTC',
      'America/Edmonton',
      'America/New_York',
      'Europe/London',
      'Asia/Tokyo',
      'Australia/Sydney',
      'Australia/Lord_Howe',
      '  America/Vancouver  ',
    ]) {
      const res = validateTimezone(tz);
      expect(res.valid).toBe(true);
      expect(res.normalized).toBe(tz.trim());
    }
  });

  it('rejects empty, non-string, and invalid timezones', () => {
    for (const bad of ['', '   ', 'Mars/Olympus', 'America/Not_A_City', 'NotATimezone/XYZ', 'x'.repeat(101)]) {
      expect(validateTimezone(bad).valid).toBe(false);
    }
    expect(validateTimezone(null as any).valid).toBe(false);
    expect(validateTimezone(undefined as any).valid).toBe(false);
  });
});

describe('validateCronExpr & parseCronExpr', () => {
  it('exports the 15-minute minimum cadence constants', () => {
    expect(MIN_CRON_INTERVAL_MINUTES).toBe(15);
    expect(MIN_CRON_INTERVAL_SEC).toBe(900);
  });

  it('accepts valid 5-field expressions including wildcards, steps, ranges, lists, aliases, and Sunday 0/7', () => {
    for (const expr of [
      '0 8 * * 1-5',
      '30 7 * * *',
      '*/15 * * * *',
      '0,15,30,45 * * * *',
      '*/30 * * * *',
      '0 */2 * * *',
      '0 9 1,15 * *',
      '0 20 * * 0',
      '0 20 * * 7',
      '0 9 * * 5-7',
      '0 9 * * MON,WED,FRI',
      '0 9 * * FRI-SUN',
      '0 8 1 JAN,JUN,DEC *',
      '0 8 29 2 *',
      '*/25 8 * * *', // single hour: 08:00, 08:25, 08:50 -> 25m gaps
      '5,55 0,23 * * 1', // Mondays only: no adjacent-day midnight wrap
    ]) {
      const res = validateCronExpr(expr);
      expect(res).toMatchObject({ valid: true });
    }
  });

  it('normalizes day-of-week 7 to Sunday (0)', () => {
    const a = parseCronExpr('0 20 * * 0');
    const b = parseCronExpr('0 20 * * 7');
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.parsed.daysOfWeek).toEqual([0]);
      expect(b.parsed.daysOfWeek).toEqual([0]);
    }
    const range = parseCronExpr('0 9 * * 5-7');
    expect(range.ok).toBe(true);
    if (range.ok) expect(range.parsed.daysOfWeek).toEqual([0, 5, 6]);
  });

  it('rejects malformed syntax, wrong field counts, out-of-bounds values, and impossible calendar dates', () => {
    for (const bad of [
      '',
      '   ',
      '0 8 * *',
      '0 8 * * * *',
      '60 8 * * *',
      '0 24 * * *',
      '0 8 0 * *',
      '0 8 32 * *',
      '0 8 * 0 *',
      '0 8 * 13 *',
      '0 8 * * 8',
      '0 17-9 * * *',
      '*/0 * * * *',
      '*/-5 * * * *',
      '1/2/3 * * * *',
      '1,,3 * * * *',
      ',1 * * * *',
      '0 8 31 2 *', // Feb 31 never exists
      '0 8 31 4 *', // Apr 31 never exists
      'abc 8 * * *',
    ]) {
      expect(validateCronExpr(bad).valid).toBe(false);
    }
  });

  it('rejects cadences faster than 15 minutes (<15m safety guard), including cross-hour and midnight wraps', () => {
    for (const fast of [
      '* * * * *',          // every 1 min
      '*/5 * * * *',        // every 5 min
      '*/10 * * * *',       // every 10 min
      '*/14 * * * *',       // every 14 min (and 4m across hour)
      '0,10 * * * *',       // 10m intra-hour
      '0,14 8 * * *',       // 14m intra-hour
      '55,5 * * * *',       // 10m across adjacent hours (08:55 -> 09:05)
      '*/25 * * * *',       // :50 -> next hour :00 is 10m!
      '5,55 0,23 * * *',    // 23:55 -> 00:05 next day is 10m!
    ]) {
      const res = validateCronExpr(fast);
      expect(res.valid).toBe(false);
      expect(res.error).toMatch(/minimum cadence is 15 minutes/i);
    }
  });
});

describe('nextCronOccurrence — clock times, weekdays, timezones, and DST', () => {
  it('computes exact weekday mornings in America/Edmonton (MST -07:00) and skips weekends', () => {
    // 2026-01-16 is Friday. 08:00 MST = 15:00Z.
    const friBefore = new Date('2026-01-16T14:59:00.000Z');
    const friExact = new Date('2026-01-16T15:00:00.000Z');
    const friLate = new Date('2026-01-16T15:00:17.000Z');

    expect(nextCronOccurrence('0 8 * * 1-5', 'America/Edmonton', friBefore).toISOString())
      .toBe('2026-01-16T15:00:00.000Z');
    // Strictly after: at/after Friday 8:00 AM, next weekday is Monday Jan 19 8:00 AM MST (15:00Z).
    expect(nextCronOccurrence('0 8 * * 1-5', 'America/Edmonton', friExact).toISOString())
      .toBe('2026-01-19T15:00:00.000Z');
    // Even if fired 17s late, next occurrence snaps to 08:00:00.000 sharp (zero drift).
    expect(nextCronOccurrence('0 8 * * 1-5', 'America/Edmonton', friLate).toISOString())
      .toBe('2026-01-19T15:00:00.000Z');
  });

  it('treats day-of-week 0 and 7 identically as Sunday', () => {
    const sat = new Date('2026-01-17T12:00:00.000Z');
    const a = nextCronOccurrence('0 20 * * 0', 'UTC', sat);
    const b = nextCronOccurrence('0 20 * * 7', 'UTC', sat);
    expect(a.toISOString()).toBe('2026-01-18T20:00:00.000Z');
    expect(b.toISOString()).toBe(a.toISOString());
  });

  it('supports Vixie cron OR semantics when both DOM and DOW are restricted', () => {
    // 15th of the month OR Mondays at 09:00 UTC.
    // 2026-01-11 is Sunday -> Monday is Jan 12; 15th is Thursday Jan 15.
    const start = new Date('2026-01-11T00:00:00.000Z');
    const first = nextCronOccurrence('0 9 15 * 1', 'UTC', start);
    const second = nextCronOccurrence('0 9 15 * 1', 'UTC', first);
    expect(first.toISOString()).toBe('2026-01-12T09:00:00.000Z');  // Monday
    expect(second.toISOString()).toBe('2026-01-15T09:00:00.000Z'); // 15th
  });

  it('handles leap day (Feb 29) across multi-year gap', () => {
    const from = new Date('2025-03-01T00:00:00.000Z');
    expect(nextCronOccurrence('0 8 29 2 *', 'UTC', from).toISOString())
      .toBe('2028-02-29T08:00:00.000Z');
  });

  it('holds exact 08:00 local wall-clock time across DST spring-forward (America/Edmonton 2026-03-08)', () => {
    // Sat 2026-03-07 08:00 MST (-07:00) = 15:00Z
    const satMorning = new Date('2026-03-07T15:00:00.000Z');
    // Sun 2026-03-08 08:00 MDT (-06:00) = 14:00Z (23h elapsed, exact 8:00 AM local!)
    const sunMorning = nextCronOccurrence('0 8 * * *', 'America/Edmonton', satMorning);
    expect(sunMorning.toISOString()).toBe('2026-03-08T14:00:00.000Z');
    expect((sunMorning.getTime() - satMorning.getTime()) / 3_600_000).toBe(23);
  });

  it('resolves non-existent spring-forward gap time (02:30 on 2026-03-08) to 03:00 MDT without double-firing', () => {
    // 2026-03-08 01:00 MST = 08:00Z. Clocks jump 01:59 MST -> 03:00 MDT (09:00Z).
    const beforeGap = new Date('2026-03-08T08:00:00.000Z');
    const fire = nextCronOccurrence('30 2 * * *', 'America/Edmonton', beforeGap);
    expect(fire.toISOString()).toBe('2026-03-08T09:00:00.000Z'); // 03:00 MDT
    // Subsequent occurrence advances to Mon 2026-03-09 02:30 MDT (08:30Z) — no double fire.
    const nextDay = nextCronOccurrence('30 2 * * *', 'America/Edmonton', fire);
    expect(nextDay.toISOString()).toBe('2026-03-09T08:30:00.000Z');
  });

  it('holds exact 08:00 local wall-clock time across DST fall-back (America/Edmonton 2025-11-02)', () => {
    // Historical 2025 fall-back (immutable across tzdata updates):
    // Sat 2025-11-01 08:00 MDT (-06:00) = 14:00Z
    const satMorning = new Date('2025-11-01T14:00:00.000Z');
    // Sun 2025-11-02 08:00 MST (-07:00) = 15:00Z (25h elapsed, exact 8:00 AM local!)
    const sunMorning = nextCronOccurrence('0 8 * * *', 'America/Edmonton', satMorning);
    expect(sunMorning.toISOString()).toBe('2025-11-02T15:00:00.000Z');
    expect((sunMorning.getTime() - satMorning.getTime()) / 3_600_000).toBe(25);
  });

  it('fires ONCE on ambiguous fall-back repeated hour (01:30 on 2025-11-02 America/Edmonton)', () => {
    // Historical 2025 fall-back: 2025-11-02 01:00 MDT = 07:00Z. 01:30 occurs at 07:30Z (MDT) and 08:30Z (MST).
    const beforeRepeat = new Date('2025-11-02T07:00:00.000Z');
    const first = nextCronOccurrence('30 1 * * *', 'America/Edmonton', beforeRepeat);
    expect(first.toISOString()).toBe('2025-11-02T07:30:00.000Z'); // FIRST occurrence (MDT)
    // Calling again after firing MUST skip the repeated 01:30 MST (08:30Z) and advance to Nov 3 01:30 MST (08:30Z).
    const nextDay = nextCronOccurrence('30 1 * * *', 'America/Edmonton', first);
    expect(nextDay.toISOString()).toBe('2025-11-03T08:30:00.000Z');
  });

  it('fires ONCE on positive-offset Southern Hemisphere fall-back (Australia/Sydney 2026-04-05 02:30)', () => {
    // Sydney clocks fall back 03:00 AEDT (+11) -> 02:00 AEST (+10) at 2026-04-04T16:00:00Z.
    // First 02:30 is 2026-04-04T15:30:00Z (AEDT); second is 16:30:00Z (AEST).
    const before = new Date('2026-04-04T15:00:00.000Z');
    const first = nextCronOccurrence('30 2 * * *', 'Australia/Sydney', before);
    expect(first.toISOString()).toBe('2026-04-04T15:30:00.000Z');
    const nextDay = nextCronOccurrence('30 2 * * *', 'Australia/Sydney', first);
    expect(nextDay.toISOString()).toBe('2026-04-05T16:30:00.000Z');
  });

  it('throws on invalid cronExpr or invalid timezone', () => {
    expect(() => nextCronOccurrence('*/5 * * * *', 'UTC')).toThrow(/minimum cadence/i);
    expect(() => nextCronOccurrence('0 8 * * *', 'Not/AZone')).toThrow(/Invalid IANA timezone/i);
  });
});

describe('projectCronOccurrences, countCronFiringsIn24h, estimateCronCadenceSec, humanizeCron', () => {
  it('projects multiple occurrences and counts 24h firings accurately', () => {
    const start = new Date('2026-01-15T14:00:00.000Z');
    const projected = projectCronOccurrences('0 8 * * 1-5', 'America/Edmonton', start, 3);
    expect(projected).toEqual([
      '2026-01-15T15:00:00.000Z', // Thu
      '2026-01-16T15:00:00.000Z', // Fri
      '2026-01-19T15:00:00.000Z', // Mon
    ]);
    expect(countCronFiringsIn24h('0 8 * * *', 'UTC', start)).toBe(1);
    expect(countCronFiringsIn24h('*/30 * * * *', 'UTC', start)).toBe(48);
    expect(estimateCronCadenceSec('*/30 * * * *', 'UTC', start)).toBe(1800);
  });

  it('humanizes common cron patterns cleanly', () => {
    expect(humanizeCron('0 8 * * 1-5', 'America/Edmonton')).toBe('Every weekday at 8:00 AM (America/Edmonton)');
    expect(humanizeCron('30 19 * * *', 'UTC')).toBe('Every day at 7:30 PM (UTC)');
    expect(humanizeCron('0 9 * * 0,6', 'America/New_York')).toBe('Weekends at 9:00 AM (America/New_York)');
    expect(humanizeCron('0 20 * * 7')).toBe('Every Sunday at 8:00 PM');
    expect(humanizeCron('*/15 * * * *', 'UTC')).toBe('Every 15 minutes (UTC)');
    expect(humanizeCron('0 * * * *', 'UTC')).toBe('Every hour (UTC)');
    expect(humanizeCron('0 */4 * * *', 'UTC')).toBe('Every 4 hours (UTC)');
    expect(humanizeCron('0 9 1 * *', 'America/Edmonton')).toBe('Day 1 of every month at 9:00 AM (America/Edmonton)');
  });
});
