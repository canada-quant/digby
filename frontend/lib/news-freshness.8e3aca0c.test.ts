/**
 * Home-card freshness chip — ticket 8e3aca0c (2026-11-08).
 *
 * Replays the reported card: "Mass casualty event occurs at Kansas soccer game"
 * published NOV 8 for an event that happened Oct 17. The chip must NOT let that
 * read as today's news. It also pins the non-regressions: a genuinely fresh
 * story keeps its verbatim publication label, and an undated item gets NO chip
 * rather than a fabricated "today".
 *
 * Review-driven cases (2026-11-08): `eventOrigin` is model free-text, so prose
 * must be reduced to its date part rather than rendered whole; and a one-day-old
 * event must not produce the noise "Originally yesterday · 3 hours ago".
 */
import { describe, it, expect } from 'vitest';
import { cleanLabel, extractDatePortion, labelAgeDays, newsFreshnessChip } from './news-freshness';

const NOW = new Date(2026, 10, 8, 12, 0, 0); // Sun 2026-11-08, midday

describe('cleanLabel', () => {
  it('keeps a real label, collapses useless non-dates', () => {
    expect(cleanLabel('  3   hours ago ')).toBe('3 hours ago');
    for (const junk of ['unknown', 'n/a', 'none', 'not available', 'not specified', '', undefined]) {
      expect(cleanLabel(junk as any)).toBe('');
    }
  });
});

describe('extractDatePortion — eventOrigin is free text (review finding)', () => {
  it('reduces prose to the date it names', () => {
    expect(extractDatePortion('The crash occurred on Oct 17')).toBe('Oct 17');
    expect(extractDatePortion('originally reported Oct 17, 2026')).toBe('Oct 17, 2026');
    expect(extractDatePortion('Oct 17, 2026')).toBe('Oct 17, 2026');
    expect(extractDatePortion('2026-10-17')).toBe('2026-10-17');
    expect(extractDatePortion('3 hours ago')).toBe('3 hours ago');
  });

  it('returns "" when the label names no date — no garbled chip', () => {
    expect(extractDatePortion('sometime during the incident')).toBe('');
    expect(extractDatePortion('')).toBe('');
  });
});

describe('labelAgeDays', () => {
  it('ages relative, freshness-word and absolute labels', () => {
    expect(labelAgeDays('today', NOW)).toBe(0);
    expect(labelAgeDays('2 hours ago', NOW)).toBeCloseTo(2 / 24, 5);
    expect(labelAgeDays('3 weeks ago', NOW)).toBe(21);
    // DST-safe: Oct 17 -> Nov 8 2026 crosses the US DST end (Nov 1), so the
    // local-midnight delta is 22 days + 1 hour. The consumer floors this
    // to a whole "N days ago" label, so round here — assert the day count.
    expect(Math.round(labelAgeDays('Oct 17, 2026', NOW) as number)).toBe(22);
    expect(labelAgeDays('2026-11-06', NOW)).toBe(2);
  });

  it('DST regression (PR #52): ages by calendar days across a DST transition', () => {
    // Root-cause coverage for the fractional-age defect #49's review Major 1
    // named: elapsed-ms day math returned 13.04 (or 12.96) where the chip needs
    // the calendar-day count 13. Nov 4 2026 -> Oct 22 2026 in America/New_York
    // spans the Nov 1 fall-back (a 25-hour day), so local-midnight ms deltas are
    // off by an hour. FAILS on the pre-#52 elapsed-ms implementation (13.04),
    // passes on calendar-day math. TZ is set per-case because the rest of the
    // suite (and the reference NOW) must keep the runner's zone.
    const prevTz = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      const now = new Date(2026, 10, 4, 12, 0, 0); // Wed 2026-11-04, midday EST
      expect(labelAgeDays('Oct 22, 2026', now)).toBe(13);
      expect(labelAgeDays('2026-10-22', now)).toBe(13);
      // Spring-forward span: Mar 15 2026 -> Feb 27 2026 crosses Mar 8 2026
      // (a 23-hour day) — calendar days = 16, ms math says 15.96.
      const springNow = new Date(2026, 2, 15, 12, 0, 0);
      expect(labelAgeDays('Feb 27, 2026', springNow)).toBe(16);
      // Same-zone no-transition sanity: unchanged behavior.
      expect(labelAgeDays('Nov 4, 2026', now)).toBe(0);
      expect(labelAgeDays('Nov 3, 2026', now)).toBe(1);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it('returns null on undatable labels (they render verbatim, they do not age)', () => {
    expect(labelAgeDays('', NOW)).toBeNull();
    expect(labelAgeDays('10/28', NOW)).toBeNull();
  });
});

describe('newsFreshnessChip — the reported card (ticket 8e3aca0c)', () => {
  it('REPLAY: a fresh republish of an Oct 17 event is labelled, never shown as today', () => {
    const chip = newsFreshnessChip(
      { published: '2 hours ago', eventOrigin: 'Oct 17, 2026' },
      NOW
    );
    expect(chip.text).toBe('Originally Oct 17, 2026 · 2 hours ago');
    expect(chip.kind).toBe('resurfaced');
    expect(chip.text.toLowerCase()).not.toContain("today's news");
  });

  it('accepts the raw eventDate field as a fallback', () => {
    expect(newsFreshnessChip({ published: '2 hours ago', eventDate: 'Oct 17, 2026' }, NOW).kind)
      .toBe('resurfaced');
  });

  it('prose eventOrigin renders as a date, not a sentence (review finding)', () => {
    const chip = newsFreshnessChip(
      { published: '2 hours ago', eventOrigin: 'The crash occurred on Oct 17' },
      NOW
    );
    expect(chip.text).toBe('Originally Oct 17 · 2 hours ago');
    expect(chip.text).not.toContain('The crash occurred');
  });

  it('a genuinely fresh story keeps its publication label verbatim', () => {
    expect(newsFreshnessChip({ published: '3 hours ago', eventOrigin: 'today' }, NOW))
      .toEqual({ text: '3 hours ago', kind: 'fresh' });
    expect(newsFreshnessChip({ published: 'today' }, NOW)).toEqual({ text: 'today', kind: 'fresh' });
  });

  it('an undated item gets NO chip — never a fabricated freshness', () => {
    expect(newsFreshnessChip({}, NOW)).toEqual({ text: '', kind: 'none' });
    expect(newsFreshnessChip({ published: 'unknown' }, NOW)).toEqual({ text: '', kind: 'none' });
  });

  it('a one-day-old event says "Originally yesterday" WITHOUT the noisy both-facts suffix', () => {
    const chip = newsFreshnessChip({ published: '3 hours ago', eventOrigin: 'yesterday' }, NOW);
    expect(chip.text).toBe('Originally yesterday');
    expect(chip.kind).toBe('fresh'); // inside the week window — reported, not resurfaced
  });

  it('a bare "Originally <date>" when no publication label exists', () => {
    expect(newsFreshnessChip({ eventOrigin: 'originally reported Oct 17, 2026' }, NOW))
      .toEqual({ text: 'Originally Oct 17, 2026', kind: 'resurfaced' });
  });
});