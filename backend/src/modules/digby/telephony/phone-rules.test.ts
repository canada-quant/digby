/**
 * SUP-7 — the pure rules: which numbers are never dialled, NANP and the
 * country allowlist, masking, the outbound quiet hours, the audio plumbing
 * and the turn detector.
 *
 * Pins:
 *  - ALWAYS BLOCKED: 911 and its dialled variants (9-1-1, 1-911, +1 911,
 *    9911), 112 and the other emergency codes; N11 (211 … 811, and NANP
 *    numbers whose area code or exchange is N11); 1-900 / 1-976 and 976
 *    exchanges; short codes; garbage;
 *  - NANP by default, other country codes only when allowlisted (+1 is never
 *    an allowlist entry);
 *  - one recipient per action;
 *  - logs mask all but two digits, the UI all but four;
 *  - QUIET HOURS: 9:00–21:30 weekdays and 10:00–18:00 weekends, in the
 *    recipient's zone for Canadian area codes (every zone of a multi-zone
 *    code), else the owner's; the next opening is reported;
 *  - μ-law round-trips, a WAV from the TTS seat becomes 8 kHz μ-law, caller
 *    audio becomes a 16 kHz WAV for the STT seat;
 *  - the turn detector finds speech, its end after the silence budget, and
 *    ignores short blips.
 */

import {
  blockedReason, countryAllowed, formatPhone, isNanpNumber, looksLikeSeveralRecipients, maskPhone, maskPhoneForDisplay, normalizeCountryAllowlist, normalizeE164, normalizeNumberList,
} from './phone-numbers';
import { checkOutboundWindow, insideWindowIn, recipientTimeZones } from './quiet-hours';
import { buildWav, decodeMulaw, encodeMulaw, linearToMulaw, mulawToLinear, mulawToWav16k, parseWav, rms, wavToMulaw8k } from './mulaw';
import { TurnDetector } from './vad';
import { FRAME_BYTES } from './telephony-limits';

describe('blocked numbers (never dialled, never texted)', () => {
  it.each([
    ['911', 'emergency'], ['9-1-1', 'emergency'], ['1-911', 'emergency'], ['+1 911', 'emergency'], ['9911', 'emergency'], ['(911)', 'emergency'],
    ['112', 'emergency'], ['999', 'emergency'], ['000', 'emergency'],
    ['211', 'n11'], ['311', 'n11'], ['411', 'n11'], ['511', 'n11'], ['611', 'n11'], ['711', 'n11'], ['811', 'n11'], ['1-811', 'n11'],
    ['+1 411 555 0123', 'n11'], ['+1 514 411 0123', 'n11'], ['514-911-0123', 'n11'],
    ['1-900-555-0123', 'premium'], ['+1 976 555 0123', 'premium'], ['+1 514 976 0123', 'premium'],
    ['12345', 'short_code'], ['262966', 'short_code'], ['55555', 'short_code'],
    ['', 'invalid'], ['call me', 'invalid'], ['+1 555', 'short_code'],
  ])('%s → %s', (raw, reason) => {
    expect(blockedReason(raw)).toBe(reason);
  });

  it('a normal Canadian or US number is not blocked', () => {
    expect(blockedReason('+1 514 555 0123')).toBeNull();
    expect(blockedReason('(416) 555-0123')).toBeNull();
    expect(blockedReason('+1-212-555-0199')).toBeNull();
    expect(blockedReason('+44 20 7946 0958')).toBeNull();
  });
});

describe('E.164, NANP, the allowlist, masking', () => {
  it('normalises the usual forms and refuses the rest', () => {
    expect(normalizeE164('(514) 555-0123')).toBe('+15145550123');
    expect(normalizeE164('1 514 555 0123')).toBe('+15145550123');
    expect(normalizeE164('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeE164('011 44 20 7946 0958')).toBe('+442079460958');
    expect(normalizeE164('514-555-0123 ext 4')).toBeNull();
    expect(normalizeE164('+1 114 555 0123')).toBeNull();
    expect(normalizeE164('abc')).toBeNull();
    expect(isNanpNumber('+15145550123')).toBe(true);
    expect(isNanpNumber('+15149110123')).toBe(false);
  });

  it('NANP by default; another country only when allowlisted', () => {
    expect(countryAllowed('+15145550123', [])).toBe(true);
    expect(countryAllowed('+442079460958', [])).toBe(false);
    expect(countryAllowed('+442079460958', normalizeCountryAllowlist(['+44']))).toBe(true);
    expect(normalizeCountryAllowlist(['1', '44', 'x', '+33', '44'])).toEqual(['44', '33']);
  });

  it('one recipient per action', () => {
    expect(looksLikeSeveralRecipients('+15145550123')).toBe(false);
    expect(looksLikeSeveralRecipients('+15145550123, +14165550123')).toBe(true);
    expect(looksLikeSeveralRecipients('+15145550123 and +14165550123')).toBe(true);
    expect(looksLikeSeveralRecipients(['+15145550123', '+14165550123'])).toBe(true);
    expect(looksLikeSeveralRecipients('+15145550123 +14165550123')).toBe(true);
  });

  it('masks numbers: two digits in logs, four in the UI; formats the owner\'s own', () => {
    expect(maskPhone('+15145550123')).toBe('+1••••••••23');
    expect(maskPhone('+15145550123')).not.toContain('514');
    expect(maskPhoneForDisplay('+15145550123')).toBe('+1 •••-•••-0123');
    expect(formatPhone('+15145550123')).toBe('+1 514 555 0123');
    expect(normalizeNumberList(['514 555 0123', 'nope', '+15145550123'], 50)).toEqual({ numbers: ['+15145550123'], invalid: ['nope'] });
  });
});

describe('outbound quiet hours (CRTC spirit)', () => {
  const at = (iso: string) => new Date(iso);

  it('a Montreal number: 9:00–21:30 on a weekday, its own time', () => {
    expect(checkOutboundWindow(at('2026-11-18T13:59:00Z'), '+15145550123', 'UTC').allowed).toBe(false); // 08:59 EST
    expect(checkOutboundWindow(at('2026-11-18T14:00:00Z'), '+15145550123', 'UTC').allowed).toBe(true); // 09:00
    expect(checkOutboundWindow(at('2026-11-19T02:29:00Z'), '+15145550123', 'UTC').allowed).toBe(true); // 21:29
    const late = checkOutboundWindow(at('2026-11-19T02:30:00Z'), '+15145550123', 'UTC');
    expect(late).toMatchObject({ allowed: false, basis: 'recipient', zones: ['America/Toronto'] });
    expect(late.nextAllowedAt?.toISOString()).toBe('2026-11-19T14:00:00.000Z');
  });

  it('weekends are 10:00–18:00', () => {
    expect(checkOutboundWindow(at('2026-11-21T14:30:00Z'), '+15145550123', 'UTC').allowed).toBe(false); // Sat 09:30
    expect(checkOutboundWindow(at('2026-11-21T15:00:00Z'), '+15145550123', 'UTC').allowed).toBe(true); // Sat 10:00
    expect(checkOutboundWindow(at('2026-11-21T23:00:00Z'), '+15145550123', 'UTC').allowed).toBe(false); // Sat 18:00
  });

  it('a multi-zone area code must be inside the window in every zone (867: the three territories)', () => {
    const zones = recipientTimeZones('+18675550123')!;
    expect(zones.length).toBeGreaterThan(1);
    // Walk one weekday in 15-minute steps: allowed exactly when EVERY zone is inside its window,
    // and there are instants where one zone is inside and another is not (refused).
    let disagreements = 0;
    for (let t = Date.parse('2026-11-18T10:00:00Z'); t < Date.parse('2026-11-19T10:00:00Z'); t += 15 * 60_000) {
      const at = new Date(t);
      const inside = zones.map((z) => insideWindowIn(at, z));
      expect(checkOutboundWindow(at, '+18675550123', 'UTC').allowed).toBe(inside.every(Boolean));
      if (inside.some(Boolean) && !inside.every(Boolean)) disagreements += 1;
    }
    expect(disagreements).toBeGreaterThan(0);
  });

  it('a US number (zone unknown) is judged in the owner\'s zone', () => {
    expect(recipientTimeZones('+12125550199')).toBeNull();
    const r = checkOutboundWindow(at('2026-11-18T15:00:00Z'), '+12125550199', 'America/Vancouver'); // 07:00 Pacific
    expect(r).toMatchObject({ allowed: false, basis: 'owner', zones: ['America/Vancouver'] });
    expect(checkOutboundWindow(at('2026-11-18T18:00:00Z'), '+12125550199', 'America/Vancouver').allowed).toBe(true);
  });
});

describe('audio plumbing', () => {
  it('μ-law encodes and decodes within the codec\'s step size', () => {
    for (const s of [0, 1, -1, 100, -100, 1000, -1000, 8000, -8000, 32000, -32000]) {
      const back = mulawToLinear(linearToMulaw(s));
      expect(Math.abs(back - s)).toBeLessThanOrEqual(Math.max(8, Math.abs(s) * 0.07));
    }
    expect(linearToMulaw(0)).toBe(0xff);
  });

  it('a 24 kHz WAV (the TTS seat) becomes 8 kHz μ-law of a third the samples', () => {
    const pcm = new Int16Array(24_000).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 24_000)));
    const mulaw = wavToMulaw8k(buildWav(pcm, 24_000))!;
    expect(mulaw.length).toBe(8_000);
    expect(rms(decodeMulaw(mulaw))).toBeGreaterThan(3000);
    expect(wavToMulaw8k(Buffer.from('ID3 not a wav at all, an mp3 header'))).toBeNull();
  });

  it('caller μ-law becomes a 16 kHz mono WAV for speech-to-text', () => {
    const wav = mulawToWav16k(encodeMulaw(new Int16Array(800).fill(1000)));
    const parsed = parseWav(wav)!;
    expect(parsed.sampleRate).toBe(16_000);
    expect(parsed.pcm.length).toBe(1_600);
  });
});

describe('turn detection', () => {
  const tone = (ms: number, amp = 6000) => encodeMulaw(new Int16Array((ms / 1000) * 8000).map((_, i) => Math.round(amp * Math.sin(i / 3))));
  const silence = (ms: number) => encodeMulaw(new Int16Array((ms / 1000) * 8000));
  const feed = (d: TurnDetector, audio: Buffer) => {
    const out: any[] = [];
    for (let i = 0; i < audio.length; i += FRAME_BYTES) { const e = d.push(audio.subarray(i, i + FRAME_BYTES)); if (e) out.push(e); }
    return out;
  };

  it('speech, then the silence budget, ends the turn with the audio', () => {
    const d = new TurnDetector();
    const events = feed(d, Buffer.concat([silence(500), tone(800), silence(800)]));
    expect(events.find((e) => e.type === 'speech_start')).toBeTruthy();
    const end = events.find((e) => e.type === 'turn_end');
    expect(end).toMatchObject({ reason: 'silence' });
    expect(end.speechMs).toBeGreaterThanOrEqual(600);
  });

  it('a short blip is not a turn', () => {
    const d = new TurnDetector();
    expect(feed(d, Buffer.concat([silence(500), tone(100), silence(1000)])).filter((e) => e.type === 'turn_end')).toEqual([]);
  });
});
