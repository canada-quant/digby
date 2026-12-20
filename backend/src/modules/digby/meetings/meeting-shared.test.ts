/**
 * SUP-4 — the pure logic the browser service and the backend share
 * (meeting-shared.ts, mirrored byte for byte in browser-service/src/meeting/
 * shared.ts — see meeting-shared.parity.test.ts). Browser-service tests are
 * not in CI, so CI covers this file here.
 *
 * Pins: platform detection and URL normalisation (lookalikes refused,
 * safelinks unwrapped), REDACTION (no passcode or token ever survives), the
 * guest name, "Digby leave" (typed / spoken), addressed questions, speaker
 * attribution and the caption-line merger (growth, re-punctuation, front
 * trimming, continuations, two speakers, no double emission), chat de-dup.
 */

import {
  CaptionMerger, ChatDeduper, UNKNOWN_SPEAKER, addressedQuestion, botDisplayName, detectMeetingPlatform, diarizedSpeakerName,
  findMeetingLinks, isLeaveCommand, isSelfSpeaker, normalizeSpeaker, parseMeetingUrl, redactMeetingUrl, redactUrlsInText, relateCaption,
  zoomWebClientUrl,
} from './meeting-shared';

describe('meeting URLs', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'meet', 'https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-…-hij'],
    ['meet.google.com/ABC-DEFG-HIJ?authuser=0&pli=1', 'meet', 'https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-…-hij'],
    ['https://zoom.us/j/81234567890?pwd=FAKEpwd123', 'zoom', 'https://zoom.us/j/81234567890?pwd=FAKEpwd123', 'https://zoom.us/j/812…890?pwd=[redacted]'],
    ['https://acme.zoom.us/wc/join/81234567890', 'zoom', 'https://acme.zoom.us/j/81234567890', 'https://acme.zoom.us/j/812…890'],
    ['https://zoom.us/my/fake.room?pwd=FAKE', 'zoom', 'https://zoom.us/my/fake.room?pwd=FAKE', 'https://zoom.us/my/fak…oom?pwd=[redacted]'],
    ['https://teams.microsoft.com/meet/123456789012?p=FAKEp4ss', 'teams', 'https://teams.microsoft.com/meet/123456789012?p=FAKEp4ss', 'https://teams.microsoft.com/meet/123…012?p=[redacted]'],
  ])('%s → %s', (raw, platform, url, redacted) => {
    const p = parseMeetingUrl(raw);
    expect(p).toMatchObject({ platform, url, redacted });
    expect(detectMeetingPlatform(raw)).toBe(platform);
  });

  it('a Teams meetup-join link is redacted down to the host (its path names the tenant and organiser)', () => {
    const raw = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_FAKE%40thread.v2/0?context=%7b%22Tid%22%3a%22fake-tenant%22%2c%22Oid%22%3a%22fake-user%22%7d';
    const p = parseMeetingUrl(raw)!;
    expect(p.platform).toBe('teams');
    expect(p.url).toBe(raw);
    expect(p.redacted).toBe('https://teams.microsoft.com/l/meetup-join/[redacted]');
  });

  it.each([
    'https://meet.google.com.evil.test/abc-defg-hij',
    'https://evil.test/https://meet.google.com/abc-defg-hij',
    'https://user:pass@zoom.us/j/81234567890',
    'https://zoom.us.evil.test/j/81234567890',
    'https://meet.google.com/landing',
    'https://teams.microsoft.com/_#/calendarv2',
    'ftp://zoom.us/j/81234567890',
    'javascript:alert(1)',
    '',
    `https://meet.google.com/abc-defg-hij?${'x'.repeat(3000)}`,
  ])('refuses %s', (raw) => {
    expect(parseMeetingUrl(raw)).toBeNull();
  });

  it('unwraps Outlook safelinks and Google redirects', () => {
    const inner = 'https://zoom.us/j/81234567890?pwd=FAKE';
    expect(parseMeetingUrl(`https://nam12.safelinks.protection.outlook.com/?url=${encodeURIComponent(inner)}&data=FAKE&reserved=0`)?.url).toBe(inner);
    expect(parseMeetingUrl(`https://www.google.com/url?q=${encodeURIComponent('https://meet.google.com/abc-defg-hij')}&sa=D`)?.platform).toBe('meet');
  });

  it('Zoom opens in the browser client, keeping the passcode', () => {
    expect(zoomWebClientUrl(parseMeetingUrl('https://us02web.zoom.us/j/81234567890?pwd=FAKE')!)).toBe('https://us02web.zoom.us/wc/join/81234567890?pwd=FAKE');
  });

  it('redaction: a passcode, token or path never survives into a log line', () => {
    const text = 'start https://zoom.us/j/81234567890?pwd=SECRETPWD and https://example.test/a?token=SECRETTOKEN, then https://teams.microsoft.com/l/meetup-join/SECRETTHREAD/0.';
    const out = redactUrlsInText(text);
    expect(out).not.toMatch(/SECRET/);
    expect(out).toContain('https://zoom.us/j/812…890?pwd=[redacted]');
    expect(out).toContain('https://example.test/[redacted]');
    expect(redactMeetingUrl('not a url at all')).toBe('[redacted url]');
    expect(redactMeetingUrl('::::')).toBe('[redacted url]');
  });

  it('finds the join links in calendar text (deduplicated, bounded)', () => {
    const links = findMeetingLinks('Agenda…\nJoin Google Meet: https://meet.google.com/abc-defg-hij\nAlso https://meet.google.com/abc-defg-hij, or https://zoom.us/j/81234567890.');
    expect(links.map((l) => l.url)).toEqual(['https://meet.google.com/abc-defg-hij', 'https://zoom.us/j/81234567890']);
    expect(findMeetingLinks('no links here')).toEqual([]);
  });
});

describe('the guest name and commands', () => {
  it('names the guest after the owner\'s first name only', () => {
    expect(botDisplayName('Alice Moreau')).toBe('Digby (notes for Alice)');
    expect(botDisplayName(null)).toBe('Digby (notes)');
    expect(botDisplayName('(Alice)')).toBe('Digby (notes for Alice)');
    expect(botDisplayName('Bartholomew-Maximilian-Alexander')).toHaveLength('Digby (notes for )'.length + 24);
  });

  it.each(['Digby leave', 'digby leave', 'Digby, leave', '@Digby leave', 'Digby leave please', 'Digby please leave', 'Digby (notes for Alice) leave', 'hey digby: leave', 'Digby go away'])('typed "%s" is a leave command', (t) => {
    expect(isLeaveCommand(t)).toBe(true);
  });

  it.each(["let's not make Digby leave", 'Digby leaves at five', 'Digby leaving?', 'Digby, what is left?', 'leave, Digby', 'Digbyleave'])('typed "%s" is not', (t) => {
    expect(isLeaveCommand(t)).toBe(false);
  });

  it('spoken (captions): anywhere in the line, still not "leaves"', () => {
    expect(isLeaveCommand('Okay, thanks all. Digby, leave.', { spoken: true })).toBe(true);
    expect(isLeaveCommand('so Digby leaves after this', { spoken: true })).toBe(false);
    expect(isLeaveCommand('Okay, thanks all. Digby, leave.')).toBe(false); // typed must open the message
  });

  it('custom wake words', () => {
    expect(isLeaveCommand('Scribe leave', { wakeWords: ['scribe'] })).toBe(true);
    expect(addressedQuestion('Scribe, recap please', ['scribe'])).toBe('recap please');
  });

  it.each([
    ['Digby, what did we decide about pricing?', 'what did we decide about pricing?'],
    ['@Digby summarize the last ten minutes', 'summarize the last ten minutes'],
    ['Hey Digby: who owns the launch?', 'who owns the launch?'],
    ['Digby what is the deadline', 'what is the deadline'],
    ['Digby can you list the action items', 'can you list the action items'],
    ['Digby the budget is how much?', 'the budget is how much?'],
    ['Digby (notes for Alice), what time is it there?', 'what time is it there?'],
  ])('"%s" asks "%s"', (t, q) => {
    expect(addressedQuestion(t)).toBe(q);
  });

  it.each(['Digby is great', 'Digby leave', 'Thanks Digby', 'I told Digby, earlier', 'Digby,', 'Digby can be wrong', ''])('"%s" is not a question', (t) => {
    expect(addressedQuestion(t)).toBeNull();
  });
});

describe('speaker attribution', () => {
  it('cleans platform suffixes and continues a nameless block', () => {
    expect(normalizeSpeaker('  Ana   Lima (Guest) ')).toBe('Ana Lima');
    expect(normalizeSpeaker('Bo Chen (External)')).toBe('Bo Chen');
    expect(normalizeSpeaker('Cy - Presenting')).toBe('Cy');
    expect(normalizeSpeaker('', 'Ana')).toBe('Ana');
    expect(normalizeSpeaker(undefined)).toBe(UNKNOWN_SPEAKER);
  });

  it('recognises the guest itself', () => {
    expect(isSelfSpeaker('You', 'Digby (notes for Alice)')).toBe(true);
    expect(isSelfSpeaker('Digby (notes for Alice)', 'Digby (notes for Alice)')).toBe(true);
    expect(isSelfSpeaker('Alice Moreau', 'Digby (notes for Alice)')).toBe(false);
  });

  it('diarizer labels become readable', () => {
    expect(diarizedSpeakerName('S1')).toBe('Speaker 1');
    expect(diarizedSpeakerName('SPEAKER_00')).toBe('Speaker 1');
    expect(diarizedSpeakerName('Ana (Guest)')).toBe('Ana');
  });
});

describe('caption merging', () => {
  const w = (s: string) => s.toLowerCase().split(/\s+/);

  it('relates caption texts', () => {
    expect(relateCaption(w('we should'), w('we should ship'))).toEqual({ kind: 'extends', remainder: 1 });
    expect(relateCaption(w('we should ship'), w('should ship'))).toEqual({ kind: 'stale' });
    expect(relateCaption(w('the budget for next quarter'), w('for next quarter is forty'))).toEqual({ kind: 'overlap', overlap: 3 });
    expect(relateCaption(w('i think we ship on friday'), w('i think we ship it on friday'))).toEqual({ kind: 'revision' });
    expect(relateCaption(w('hello there'), w('totally different words'))).toEqual({ kind: 'new' });
  });

  it('one growing, re-punctuated block → one line, emitted once', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    expect(m.push([{ speaker: 'Ana', text: 'so the plan' }], 0)).toEqual([]);
    expect(m.push([{ speaker: 'Ana', text: 'So the plan is to ship' }], 400)).toEqual([]);
    expect(m.push([{ speaker: 'Ana', text: 'So, the plan is to ship on Friday.' }], 800)).toEqual([]);
    const out = m.push([{ speaker: 'Ana', text: 'So, the plan is to ship on Friday.' }], 1900);
    expect(out).toEqual([{ speaker: 'Ana', text: 'So, the plan is to ship on Friday.', startedAt: 0, endedAt: 800 }]);
    expect(m.push([{ speaker: 'Ana', text: 'So, the plan is to ship on Friday.' }], 5000)).toEqual([]);
  });

  it('front-trimmed blocks are stitched', () => {
    const m = new CaptionMerger();
    m.push([{ speaker: 'Bo', text: 'the budget for the next quarter is' }], 0);
    m.push([{ speaker: 'Bo', text: 'for the next quarter is about forty thousand' }], 300);
    m.push([{ speaker: 'Bo', text: 'is about forty thousand dollars total' }], 600);
    expect(m.flush(700).map((l) => l.text)).toEqual(['the budget for the next quarter is about forty thousand dollars total']);
  });

  it('a continuation after a pause emits only the new words', () => {
    const m = new CaptionMerger({ stableMs: 500 });
    m.push([{ speaker: 'Ana', text: 'thanks for coming' }], 0);
    expect(m.push([{ speaker: 'Ana', text: 'thanks for coming' }], 600).map((l) => l.text)).toEqual(['thanks for coming']);
    m.push([{ speaker: 'Ana', text: 'thanks for coming everyone, first item' }], 700);
    expect(m.flush(800).map((l) => l.text)).toEqual(['everyone, first item']);
  });

  it('two speakers interleaved, a nameless block continues the one above', () => {
    const m = new CaptionMerger({ stableMs: 1000 });
    const out = [
      ...m.push([{ speaker: 'Ana', text: 'can we ship friday' }, { speaker: 'Bo', text: 'I think so' }], 0),
      ...m.push([{ speaker: 'Ana', text: 'can we ship Friday?' }, { speaker: 'Bo', text: 'I think so, yes' }, { speaker: null, text: 'unless QA objects' }], 300),
      ...m.flush(400),
    ].map((l) => `${l.speaker}: ${l.text}`);
    // Lines come out as they FINISH (Bo's first line finished when his next began).
    expect([...out].sort()).toEqual(['Ana: can we ship Friday?', 'Bo: I think so, yes', 'Bo: unless QA objects']);
    expect(out.indexOf('Bo: I think so, yes')).toBeLessThan(out.indexOf('Bo: unless QA objects'));
  });

  it('a monologue is cut at maxChars', () => {
    const m = new CaptionMerger({ maxChars: 40 });
    const out = m.push([{ speaker: 'Ana', text: 'this sentence is clearly going to be longer than forty characters' }], 0);
    expect(out).toHaveLength(1);
  });

  it('exposes open text (a spoken "Digby leave" acts before the line settles)', () => {
    const m = new CaptionMerger();
    m.push([{ speaker: 'Ana', text: 'ok Digby leave' }], 0);
    expect(m.openText()).toEqual([{ speaker: 'Ana', text: 'ok Digby leave' }]);
  });
});

describe('chat de-duplication', () => {
  it('counts each sent message once, repeats included', () => {
    const d = new ChatDeduper();
    expect(d.push([{ sender: 'Ana', text: 'hi' }, { sender: null, text: 'agenda?' }])).toEqual([{ sender: 'Ana', text: 'hi' }, { sender: 'Ana', text: 'agenda?' }]);
    expect(d.push([{ sender: 'Ana', text: 'hi' }, { sender: 'Ana', text: 'agenda?' }])).toEqual([]);
    expect(d.push([{ sender: 'Ana', text: 'hi' }, { sender: 'Ana', text: 'agenda?' }, { sender: 'Ana', text: 'hi' }])).toEqual([{ sender: 'Ana', text: 'hi' }]);
  });
});
