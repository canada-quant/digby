/**
 * Voice client capability (ticket d6660cd9) — pure contract pins.
 *
 * The assistant could not answer "why can't you read out loud" from platform
 * state. These pins fix the vocabulary the browser report normalizes into and
 * the exact browser-side causes the chat UI + platform tools name.
 */
import {
  normalizeVoiceClientCapability,
  voiceClientProblem,
  voiceClientSentence,
} from './voice-client-capability';

describe('normalizeVoiceClientCapability', () => {
  it('clamps counts, coerces booleans, and stamps reportedAt', () => {
    const now = new Date('2026-12-21T07:00:00.000Z');
    const cap = normalizeVoiceClientCapability({
      speechSynthesis: true,
      voiceCount: 12.7,
      localVoiceCount: 99, // > voiceCount → clamped to voiceCount
      englishVoiceCount: -3, // negative → 0
      userActivation: true,
      audioContextState: 'running',
    }, now);
    expect(cap).toEqual({
      speechSynthesis: true,
      voiceCount: 12,
      localVoiceCount: 12,
      englishVoiceCount: 0,
      userActivation: true,
      audioContextState: 'running',
      reportedAt: '2026-12-21T07:00:00.000Z',
    });
  });

  it('an unknown / malformed body becomes an honest empty report — never throws', () => {
    const cap = normalizeVoiceClientCapability(null, new Date('2026-12-21T07:00:00.000Z'));
    expect(cap.speechSynthesis).toBe(false);
    expect(cap.voiceCount).toBe(0);
    expect(cap.localVoiceCount).toBe(0);
    expect(cap.englishVoiceCount).toBe(0);
    expect(cap.userActivation).toBeNull();
    expect(cap.audioContextState).toBe('unknown');
    expect(normalizeVoiceClientCapability('garbage').voiceCount).toBe(0);
    expect(normalizeVoiceClientCapability({ audioContextState: 'weird' }).audioContextState).toBe('unknown');
  });

  it('no speechSynthesis means zero voices regardless of what was sent', () => {
    const cap = normalizeVoiceClientCapability({ speechSynthesis: false, voiceCount: 21, localVoiceCount: 21 });
    expect(cap.voiceCount).toBe(0);
    expect(cap.localVoiceCount).toBe(0);
  });

  it('userActivation stays null when the browser did not report a boolean', () => {
    expect(normalizeVoiceClientCapability({ userActivation: 'yes' }).userActivation).toBeNull();
    expect(normalizeVoiceClientCapability({ userActivation: false }).userActivation).toBe(false);
  });
});

describe('voiceClientProblem — the silent-read-aloud causes, most actionable first', () => {
  const base = normalizeVoiceClientCapability({
    speechSynthesis: true, voiceCount: 4, localVoiceCount: 4, englishVoiceCount: 2, userActivation: true, audioContextState: 'running',
  });

  it('a suspended audio context (autoplay block) wins over everything else', () => {
    const cap = normalizeVoiceClientCapability({ speechSynthesis: true, voiceCount: 0, userActivation: false, audioContextState: 'suspended' });
    expect(voiceClientProblem(cap)).toMatch(/blocked until you tap the page/);
  });

  it('no user gesture yet is named next', () => {
    const cap = normalizeVoiceClientCapability({ speechSynthesis: true, voiceCount: 4, userActivation: false, audioContextState: 'running' });
    expect(voiceClientProblem(cap)).toMatch(/has not had a tap yet/);
  });

  it('missing speechSynthesis, zero voices, and no English voice each get their own reason', () => {
    expect(voiceClientProblem(normalizeVoiceClientCapability({ speechSynthesis: false }))).toMatch(/no speechSynthesis/);
    expect(voiceClientProblem(normalizeVoiceClientCapability({ speechSynthesis: true, voiceCount: 0 }))).toMatch(/No voices are installed/);
    expect(voiceClientProblem(normalizeVoiceClientCapability({ speechSynthesis: true, voiceCount: 2, englishVoiceCount: 0 }))).toMatch(/No English voice/);
  });

  it('a healthy report has no problem, and no report is not a problem', () => {
    expect(voiceClientProblem(base)).toBeNull();
    expect(voiceClientProblem(null)).toBeNull();
  });
});

describe('voiceClientSentence', () => {
  it('names never-reported when there is no report', () => {
    expect(voiceClientSentence(null)).toContain('No browser speech capability has been reported');
  });

  it('states the facts and appends the likely cause', () => {
    const cap = normalizeVoiceClientCapability({
      speechSynthesis: true, voiceCount: 0, localVoiceCount: 0, englishVoiceCount: 0, userActivation: true, audioContextState: 'running',
    }, new Date('2026-12-21T07:00:00.000Z'));
    const s = voiceClientSentence(cap);
    expect(s).toContain('speechSynthesis available');
    expect(s).toContain('0 voices reported');
    expect(s).toContain('Likely cause: No voices are installed');
    expect(s).toContain('2026-12-21T07:00:00.000Z');
  });
});
