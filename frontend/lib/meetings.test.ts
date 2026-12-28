/**
 * SUP-4 — the Meetings tab's pure helpers: the client-side link check (the
 * server re-checks), the send-form validation, durations and transcript
 * merging.
 */

import { describe, expect, it } from 'vitest';
import { MEETING_PLATFORM_LABEL, MEETING_STATE_CLASS, detectMeetingLink, durationParts, isLiveState, mergeTranscript, skipReasonKey, stateKey, validateSendDraft } from './meetings';
import { enCA } from './i18n/catalogs/en-CA';
import { frCA } from './i18n/catalogs/fr-CA';

describe('detectMeetingLink', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'meet'],
    ['meet.google.com/abc-defg-hij?authuser=1', 'meet'],
    ['https://us02web.zoom.us/j/81234567890?pwd=FAKE', 'zoom'],
    ['https://zoom.us/wc/join/81234567890', 'zoom'],
    ['https://zoom.us/my/fake.room', 'zoom'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_FAKE%40thread.v2/0', 'teams'],
    ['https://teams.live.com/meet/9876543210123?p=FAKE', 'teams'],
    [`https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent('https://meet.google.com/abc-defg-hij')}`, 'meet'],
  ])('%s → %s', (raw, platform) => {
    expect(detectMeetingLink(raw)).toBe(platform);
  });

  it.each(['', 'hello', 'https://meet.google.com.evil.test/abc-defg-hij', 'https://user:pw@zoom.us/j/81234567890', 'https://meet.google.com/new', 'ftp://zoom.us/j/81234567890', 'https://example.test/j/81234567890'])('refuses %s', (raw) => {
    expect(detectMeetingLink(raw)).toBeNull();
  });
});

describe('validateSendDraft', () => {
  it('needs a supported link; the title is optional, one line, bounded (catalog keys)', () => {
    expect(validateSendDraft({ url: '', title: '' })).toEqual({ url: 'urlRequired' });
    expect(validateSendDraft({ url: 'https://example.test/x', title: '' })).toEqual({ url: 'urlUnsupported' });
    expect(validateSendDraft({ url: 'https://meet.google.com/abc-defg-hij', title: '' })).toEqual({});
    expect(validateSendDraft({ url: 'https://meet.google.com/abc-defg-hij', title: 'a\nb' })).toEqual({ title: 'titleOneLine' });
    expect(validateSendDraft({ url: 'https://meet.google.com/abc-defg-hij', title: 'x'.repeat(201) })).toEqual({ title: 'titleTooLong' });
    expect(validateSendDraft({ url: `https://meet.google.com/abc-defg-hij?${'x'.repeat(30)}`, title: '' }, { urlMax: 20, titleMax: 10 })).toEqual({ url: 'urlTooLong' });
    // every key the helpers return exists in the catalog
    for (const k of ['urlRequired', 'urlUnsupported', 'urlTooLong', 'titleOneLine', 'titleTooLong']) expect(enCA.meetings).toHaveProperty(k);
  });
});

describe('helpers', () => {
  it('durationParts', () => {
    expect(durationParts('2026-11-20T15:00:00Z', '2026-11-20T15:00:20Z')).toEqual({ key: 'durationUnderMinute', params: {} });
    expect(durationParts('2026-11-20T15:00:00Z', '2026-11-20T15:42:00Z')).toEqual({ key: 'durationMinutes', params: { min: 42 } });
    expect(durationParts('2026-11-20T15:00:00Z', '2026-11-20T16:05:00Z')).toEqual({ key: 'durationHours', params: { h: 1, m: '05' } });
    expect(durationParts(null, null)).toBeNull();
  });

  it('state and skip-reason keys exist in en-CA and fr-CA catalogs', () => {
    for (const s of ['joining', 'lobby', 'joined', 'in_meeting', 'leaving', 'ended', 'failed'] as const) {
      expect(enCA.meetings).toHaveProperty(stateKey(s));
      expect(frCA.meetings).toHaveProperty(stateKey(s));
      expect(MEETING_STATE_CLASS[s]).toBeTruthy();
    }
    expect(MEETING_PLATFORM_LABEL.local).toBe('Local audio');
    for (const r of ['off', 'no_link', 'cancelled', 'declined', 'all_day', 'too_late', 'not_organizer', 'no_external', 'keyword']) expect(enCA.meetings).toHaveProperty(skipReasonKey(r)!);
    expect(skipReasonKey('something_new')).toBeNull();
  });

  it('mergeTranscript keeps order and drops duplicates', () => {
    const l = (seq: number) => ({ seq, speaker: 'A', text: `t${seq}`, source: 'captions', spokenAt: '' });
    expect(mergeTranscript([l(1), l(2)], [l(2), l(3)]).map((x) => x.seq)).toEqual([1, 2, 3]);
    expect(mergeTranscript([l(3)], [l(1)]).map((x) => x.seq)).toEqual([1, 3]);
  });

  it('isLiveState', () => {
    expect(['joining', 'lobby', 'joined', 'in_meeting', 'leaving'].every((s) => isLiveState(s as any))).toBe(true);
    expect(isLiveState('ended')).toBe(false);
    expect(isLiveState('failed')).toBe(false);
  });
});
