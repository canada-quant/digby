/**
 * Source pins for the shared speech layer's wiring (lib/speech-audio.ts) —
 * the repo convention for browser-bound code (see tts-progress.2774d2b7.test.ts).
 *
 * What these guard against re-introducing (iOS Safari / mobile web):
 *  - Read aloud creating one DOM <audio> element PER CHUNK and calling play()
 *    after the network await, outside the tap's user gesture — iOS refuses to
 *    start it, so every attempt ended in a generic "Failed to play audio".
 *  - DOM <audio> taking the iOS hardware audio session exclusively, which
 *    stops webkitSpeechRecognition from delivering events (dictation dies).
 *  - Toasts that do not name the cause, and new copy that bypasses the i18n
 *    catalogs.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { withCatalogCopy } from '@/lib/i18n/test-helpers';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SPEECH_LAYER_SRC = read('../../../lib/speech-audio.ts');
const TRANSCRIPT_SRC = read('./code-transcript.tsx');
const COMPOSER_SRC = read('./use-voice-composer.ts');

describe('Read aloud plays inside the iOS gesture model', () => {
  it('the tap handler unlocks the shared AudioContext SYNCHRONOUSLY, before the first await', () => {
    const handlerStart = TRANSCRIPT_SRC.indexOf('const handleReadAloudProgressive = async () => {');
    const unlockAt = TRANSCRIPT_SRC.indexOf('unlockSpeechAudio();', handlerStart);
    const firstAwait = TRANSCRIPT_SRC.indexOf('await voiceApi.ttsStream(', handlerStart);
    expect(handlerStart).toBeGreaterThan(-1);
    expect(unlockAt).toBeGreaterThan(handlerStart);
    expect(firstAwait).toBeGreaterThan(-1);
    expect(unlockAt).toBeLessThan(firstAwait);
    // ...and no code awaits between the handler's start and the unlock
    // (comments may say "await" freely).
    const beforeUnlock = TRANSCRIPT_SRC.slice(handlerStart, unlockAt).replace(/\/\/.*$/gm, '');
    expect(beforeUnlock).not.toMatch(/\bawait\b/);
  });

  it('NO DOM <audio> element is created per chunk — clips come from the shared layer', () => {
    expect(TRANSCRIPT_SRC).not.toContain('new Audio(');
    expect(TRANSCRIPT_SRC).toContain('createAudioClip(chunk.mimeType, chunk.audio)');
    expect(TRANSCRIPT_SRC).toContain('new Map<number, SpeechClipHandle>()');
  });

  it('playback rides the SHARED AudioContext (buffer sources), unlocked with resume + one silent sample', () => {
    expect(SPEECH_LAYER_SRC).toContain('let sharedContext: AudioContext | null = null;');
    expect(SPEECH_LAYER_SRC).toContain('createBufferSource');
    expect(SPEECH_LAYER_SRC).toContain('void ctx.resume()');
    expect(SPEECH_LAYER_SRC).toMatch(/source\.start\(0\)/);
    expect(SPEECH_LAYER_SRC).toMatch(/export function unlockSpeechAudio\(\): boolean \{\s*\n\s*primeBrowserSpeechInGesture\(\);/);
  });

  it('a playback failure falls back to the device voice instead of dying (never for a ghost read)', () => {
    expect(TRANSCRIPT_SRC).toContain('toast.error(t(playbackFailureKey(err)), { action: retryReadAloudAction() });');
    expect(TRANSCRIPT_SRC).toContain('speakWithBrowserTts(cleanText, deviceVoiceDone, deviceVoiceLang)');
    expect(TRANSCRIPT_SRC.match(/const degrade = !play(edFirst|ed) && !ghostRead && browserTtsAvailable\(\);/g)?.length).toBe(2);
  });

  it('a stream failure names its cause through the chat catalog, then offers the device voice', () => {
    expect(TRANSCRIPT_SRC).toContain('const specific = t(ttsStreamErrorKey(outcome.error));');
    expect(TRANSCRIPT_SRC).toContain("t('ttsUsingDeviceVoice', { reason: specific })");
    // With no device voice reading, the cause drops the device-voice offer.
    expect(TRANSCRIPT_SRC).toContain('toast.error(t(withoutDeviceVoiceOffer(ttsStreamErrorKey(outcome.error))), { action: retryReadAloudAction() });');
    expect(withCatalogCopy(TRANSCRIPT_SRC, 'chat')).toContain('Using your device’s built-in voice instead.');
  });

  it('every failure toast carries a Retry action (a fresh gesture) labelled from the catalog', () => {
    expect(TRANSCRIPT_SRC).toMatch(/const retryReadAloudAction = \(\) => \(\{\s*\n\s*label: t\('retry'\),/);
  });

  it('the device voice stays stoppable, never overlaps a retry, and ends its hands-free session', () => {
    expect(TRANSCRIPT_SRC).toMatch(/stopPlainReadAloud = \(\) => \{ cancelBrowserTts\(\); setSpeaking\(false\); stopPlainReadAloud = null; \};/);
    expect(TRANSCRIPT_SRC.match(/cancelBrowserTts\(\);/g)?.length).toBeGreaterThanOrEqual(3);
    expect(TRANSCRIPT_SRC).toContain('chainDeviceVoiceEnd();');
    expect(TRANSCRIPT_SRC).toContain('readAloudPlaying(deviceVoiceToken)');
  });

  it('no hard-coded English toast is left in the Read aloud handler', () => {
    const start = TRANSCRIPT_SRC.indexOf('const handleReadAloudProgressive = async () => {');
    const end = TRANSCRIPT_SRC.indexOf('// CHAT-7 hands-free: the view hands the newest reply', start);
    const handler = TRANSCRIPT_SRC.slice(start, end);
    expect(handler).not.toMatch(/toast\.(error|info)\('/);
    expect(handler).not.toContain('Failed to play audio');
  });
});

describe('dictation: capability pre-flight + real error names', () => {
  it('the mic tap checks speechInputAvailable BEFORE starting, with a catalog message', () => {
    const at = COMPOSER_SRC.indexOf('if (!speechInputAvailable()) {');
    expect(at).toBeGreaterThan(-1);
    expect(COMPOSER_SRC.indexOf('if (startingRef.current) return;', at)).toBeGreaterThan(at);
    expect(COMPOSER_SRC).toContain("toast.error(tComposer('voiceInputUnsupportedUseKeyboard'));");
  });

  it('engine errors map through speechInputErrorKey and the composer translator', () => {
    expect(COMPOSER_SRC).toContain("opts.onErrorToast(t(speechInputErrorKey(event.error ?? '')));");
    expect(COMPOSER_SRC).toContain('t: tComposer,');
    expect(SPEECH_LAYER_SRC).toContain("case 'service-not-allowed':");
  });

  it('the hook exposes a render-time supported flag and ALL THREE mic sites disable with a reason', () => {
    expect(COMPOSER_SRC).toMatch(/const \[voiceInputSupported, setVoiceInputSupported\] = useState\(true\)/);
    expect(COMPOSER_SRC).toContain('return { isRecording, isTranscribing, toggleRecording, discardRecording, voiceInputSupported, ghostBlocked };');
    const sites = [
      ['page', read('../page.tsx')],
      ['CodeSessionView', read('./CodeSessionView.tsx')],
      ['SupervisorChatTab', read('../management/SupervisorChatTab.tsx')],
    ] as const;
    for (const [name, src] of sites) {
      expect(src, `${name} disables the mic when unsupported`).toMatch(/disabled=\{[^}]*voiceInputSupported[^}]*\}/);
      expect(src, `${name} names the reason from the catalog`).toContain("tComposer('voiceInputUnsupported')");
      expect(withCatalogCopy(src, 'composer')).toContain('Voice input is not supported in this browser');
    }
  });
});

describe('the speech layer itself carries no user-visible English', () => {
  it('classifiers return catalog keys, never sentences', () => {
    expect(SPEECH_LAYER_SRC).toMatch(/export function playbackFailureKey\(err: unknown\): PlaybackFailureKey/);
    expect(SPEECH_LAYER_SRC).toMatch(/export function ttsStreamErrorKey\(message: string \| undefined\): TtsStreamErrorKey/);
    expect(SPEECH_LAYER_SRC).toMatch(/export function speechInputErrorKey\(engineError: string\): SpeechInputErrorKey/);
    // Status codes match as whole tokens, not substrings.
    expect(SPEECH_LAYER_SRC).toMatch(/\\b401\\b/);
    expect(SPEECH_LAYER_SRC).toMatch(/\\b402\\b/);
    expect(SPEECH_LAYER_SRC).not.toContain('Please try again');
    expect(SPEECH_LAYER_SRC).not.toMatch(/return '[A-Z][a-z]+ [a-z]+/);
  });

  it('the <audio> fallback assigns handlers plainly (a this-typed cast breaks the typecheck)', () => {
    expect(SPEECH_LAYER_SRC).toMatch(/set onended\(fn: \(\(\) => void\) \| null\) \{ el\.onended = fn; \}/);
    expect(SPEECH_LAYER_SRC).toMatch(/set onerror\(fn: \(\(\) => void\) \| null\) \{ el\.onerror = fn; \}/);
  });

  it('PRIVACY: the automatic device voice is on-device only — no engine-default utterance', () => {
    expect(SPEECH_LAYER_SRC).toContain('const local = voices.filter((v) => v.localService === true);');
    expect(SPEECH_LAYER_SRC).toMatch(/const voice = pickDeviceVoice\(await deviceVoiceList\(synth\), lang\);[\s\S]{0,300}?if \(!alive\(\)\) return false;[\s\S]{0,300}?if \(!voice\) return false;/);
    expect(SPEECH_LAYER_SRC).not.toMatch(/\} else if \(lang\) \{\s*\n\s*utterance\.lang = lang;/);
  });

  it('BOTH device-voice fallbacks leave a read alone when it was stopped or superseded during the voice-list wait', () => {
    // A Stop or a same-row Retry inside the (≤ 1 s) wait replaces the stop hook;
    // the old read must not then turn the new read's speaking state off.
    expect(TRANSCRIPT_SRC.match(/const armedStop = stopPlainReadAloud;/g)?.length).toBe(2);
    expect(TRANSCRIPT_SRC).toContain('else if (stopPlainReadAloud === armedStop) deviceVoiceDone();');
    expect(TRANSCRIPT_SRC).toContain('if (stopPlainReadAloud !== armedStop) return;');
    expect(TRANSCRIPT_SRC).not.toMatch(/\n\s*else deviceVoiceDone\(\);/);
  });

  it('a cancelled device-voice chain is fenced before the engine is cancelled', () => {
    expect(SPEECH_LAYER_SRC).toContain('let deviceVoiceGeneration = 0;');
    expect(SPEECH_LAYER_SRC).toMatch(/const alive = \(\) => generation === deviceVoiceGeneration;/);
    expect(SPEECH_LAYER_SRC).toMatch(/export function cancelBrowserTts\(\): void \{[\s\S]*?deviceVoiceGeneration\+\+;[\s\S]*?speechSynthesis\?\.cancel\(\)/);
  });
});
