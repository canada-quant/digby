/**
 * Voice client capability + silence reasons (ticket d6660cd9) — the browser
 * report the chat UI sends and the short inline reasons it shows when
 * read-aloud produces no sound.
 */
import { describe, expect, it, afterEach } from 'vitest';
import {
  collectVoiceClientCapability,
  browserTtsSpeakable,
  readAloudSilenceReason,
  type VoiceClientCapabilityReport,
} from './speech-audio';

const prevWindow = (globalThis as { window?: unknown }).window;
const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

afterEach(() => {
  (globalThis as { window?: unknown }).window = prevWindow;
  if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
  else delete (globalThis as { navigator?: unknown }).navigator;
});

function installWindow(speechSynthesis: unknown) {
  (globalThis as { window?: unknown }).window = speechSynthesis === undefined ? {} : { speechSynthesis };
}

describe('collectVoiceClientCapability (ticket d6660cd9)', () => {
  it('no window (SSR / node) reports an honest unavailable snapshot', () => {
    (globalThis as { window?: unknown }).window = undefined;
    expect(collectVoiceClientCapability()).toEqual({
      speechSynthesis: false, voiceCount: 0, localVoiceCount: 0, englishVoiceCount: 0,
      userActivation: null, audioContextState: 'unavailable',
    });
  });

  it('counts voices, local voices and English voices from speechSynthesis', () => {
    installWindow({
      getVoices: () => [
        { lang: 'en-US', localService: true },
        { lang: 'en-CA', localService: false },
        { lang: 'fr-CA', localService: true },
      ],
    });
    Object.defineProperty(globalThis, 'navigator', { value: { userActivation: { hasBeenActive: true } }, configurable: true });
    const cap = collectVoiceClientCapability();
    expect(cap.speechSynthesis).toBe(true);
    expect(cap.voiceCount).toBe(3);
    expect(cap.localVoiceCount).toBe(2);
    expect(cap.englishVoiceCount).toBe(2);
    expect(cap.userActivation).toBe(true);
    expect(cap.audioContextState).toBe('unavailable'); // no AudioContext in this node env
  });

  it('a browser with speechSynthesis but no voices reports 0 voices (and no crash on a throwing getVoices)', () => {
    installWindow({ getVoices: () => [] });
    expect(collectVoiceClientCapability().voiceCount).toBe(0);
    installWindow({ getVoices: () => { throw new Error('blocked'); } });
    expect(collectVoiceClientCapability().voiceCount).toBe(0);
  });
});

describe('browserTtsSpeakable (ticket d6660cd9)', () => {
  it('false without speechSynthesis, false with zero voices, true with a voice', () => {
    (globalThis as { window?: unknown }).window = undefined;
    expect(browserTtsSpeakable()).toBe(false);
    installWindow({ getVoices: () => [] });
    expect(browserTtsSpeakable()).toBe(false);
    installWindow({ getVoices: () => [{ lang: 'en-US', localService: true }] });
    expect(browserTtsSpeakable()).toBe(true);
  });
});

describe('readAloudSilenceReason (ticket d6660cd9)', () => {
  const healthy: VoiceClientCapabilityReport = {
    speechSynthesis: true, voiceCount: 4, localVoiceCount: 4, englishVoiceCount: 2,
    userActivation: true, audioContextState: 'running',
  };

  it('an autoplay block names the tap-to-allow fix first', () => {
    expect(readAloudSilenceReason(healthy, { playbackErrorName: 'NotAllowedError' })).toMatch(/blocked audio playback/);
    expect(readAloudSilenceReason({ ...healthy, audioContextState: 'suspended' })).toMatch(/blocked audio playback/);
  });

  it('no user gesture yet is named before the voice checks', () => {
    expect(readAloudSilenceReason({ ...healthy, userActivation: false, voiceCount: 0 })).toMatch(/needs a tap on the page/);
  });

  it('server TTS failure + no browser voice / no voices each get a specific reason', () => {
    expect(readAloudSilenceReason({ ...healthy, speechSynthesis: false }, { serverTtsFailed: true })).toMatch(/no built-in voice/);
    expect(readAloudSilenceReason({ ...healthy, voiceCount: 0 }, { serverTtsFailed: true })).toMatch(/no voices are installed/);
  });

  it('zero voices without a server failure still explains device speech cannot read', () => {
    expect(readAloudSilenceReason({ ...healthy, voiceCount: 0 })).toMatch(/No voices are installed/);
  });

  it('the catch-all names muted output / volume (the undetectable case)', () => {
    const msg = readAloudSilenceReason(healthy);
    expect(msg).toContain('Nothing was heard');
    expect(msg).toMatch(/muted|volume/);
  });
});
