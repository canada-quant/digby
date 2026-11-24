/**
 * lib/speech-audio.ts — the shared speech layer behind Read aloud and
 * dictation (iOS Safari / mobile web).
 *
 * vitest runs in the node environment (no window, no AudioContext): the first
 * block checks the module degrades honestly there, exactly as an unsupported
 * browser would. The Web Audio blocks install a fake AudioContext to EXECUTE
 * the gesture unlock and the clip contract (start, ended-once, stop).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  unlockSpeechAudio,
  createAudioClip,
  playbackFailureKey,
  ttsStreamErrorKey,
  withoutDeviceVoiceOffer,
  speechInputErrorKey,
  speechInputAvailable,
  browserTtsAvailable,
  speakWithBrowserTts,
  cancelBrowserTts,
  chunkForDeviceVoice,
  pickDeviceVoice,
  deviceVoiceList,
  DEVICE_VOICES_WAIT_MS,
} from './speech-audio';
import { createTranslator } from './i18n/translate';
import { enCA } from './i18n/catalogs/en-CA';
import { frCA } from './i18n/catalogs/fr-CA';

const tChat = createTranslator('chat');
const tComposer = createTranslator('composer');

type G = Record<string, unknown>;
const g = globalThis as unknown as G;

afterEach(() => {
  delete g.window;
  delete g.SpeechSynthesisUtterance;
  delete g.navigator;
  delete g.MediaRecorder;
});

describe('node / unsupported environment degrades honestly', () => {
  it('unlockSpeechAudio answers false with NO AudioContext — never throws', () => {
    expect(unlockSpeechAudio()).toBe(false);
  });

  it('createAudioClip without a context or <audio> returns a handle whose play() rejects (reported, not silent)', async () => {
    const clip = createAudioClip('audio/wav', 'aGVsbG8=');
    await expect(clip.play()).rejects.toBeInstanceOf(Error);
    expect(clip.onended).toBeNull();
    expect(clip.onerror).toBeNull();
    expect(() => clip.pause()).not.toThrow();
  });

  it('no engine and no MediaRecorder: dictation and the device voice report unavailable', async () => {
    expect(speechInputAvailable()).toBe(false);
    expect(browserTtsAvailable()).toBe(false);
    expect(await speakWithBrowserTts('hi', () => {})).toBe(false);
    expect(() => cancelBrowserTts()).not.toThrow();
  });
});

describe('speechInputAvailable — the capability pre-flight', () => {
  it('true with the Web Speech engine (prefixed or not)', () => {
    g.window = { webkitSpeechRecognition: class {} };
    expect(speechInputAvailable()).toBe(true);
    g.window = { SpeechRecognition: class {} };
    expect(speechInputAvailable()).toBe(true);
  });

  it('true with MediaRecorder + getUserMedia (server transcription path)', () => {
    g.window = {};
    g.navigator = { mediaDevices: { getUserMedia: () => Promise.resolve() } };
    g.MediaRecorder = class {};
    expect(speechInputAvailable()).toBe(true);
  });

  it('false when only one half of the recorder path exists', () => {
    g.window = {};
    g.navigator = { mediaDevices: { getUserMedia: () => Promise.resolve() } };
    expect(speechInputAvailable()).toBe(false);
  });
});

describe('playbackFailureKey — Read aloud toasts name the real cause', () => {
  it('a blocked playback names the autoplay / gesture class with a retry step', () => {
    expect(playbackFailureKey({ name: 'NotAllowedError' })).toBe('ttsPlaybackBlocked');
    expect(tChat('ttsPlaybackBlocked')).toContain('Playback blocked');
  });
  it('a null error (the <audio> onerror path) names the failure WITHOUT asserting a decode cause', () => {
    expect(playbackFailureKey(null)).toBe('ttsPlaybackFailed');
    expect(playbackFailureKey(undefined)).toBe('ttsPlaybackFailed');
    const msg = tChat('ttsPlaybackFailed');
    expect(msg).toContain('Failed to play audio');
    expect(msg).toContain('retry');
    expect(msg).not.toContain('decoded');
  });
  it('a real error object names the decode class', () => {
    expect(playbackFailureKey(new Error('decode failed'))).toBe('ttsPlaybackUndecodable');
    expect(tChat('ttsPlaybackUndecodable')).toContain('could not be decoded');
  });
});

describe('ttsStreamErrorKey — a signed-out refusal is a sign-in fact, not "try again"', () => {
  it('the auth guard body {"error":"No token provided"} maps to sign-in', () => {
    expect(ttsStreamErrorKey('No token provided')).toBe('ttsSignInForVoices');
    const msg = tChat('ttsSignInForVoices');
    expect(msg.toLowerCase()).toContain('sign in');
    expect(msg).not.toContain('try again');
  });
  it('unauthorized / 401 variants map the same way', () => {
    expect(ttsStreamErrorKey('TTS stream failed (HTTP 401)')).toBe('ttsSignInForVoices');
    expect(ttsStreamErrorKey('Unauthorized')).toBe('ttsSignInForVoices');
  });
  it('quota / rate-limit / 402 outages point at the device voice', () => {
    expect(ttsStreamErrorKey('rate limit exceeded')).toBe('ttsServiceUnavailable');
    expect(ttsStreamErrorKey('monthly quota reached')).toBe('ttsServiceUnavailable');
    expect(ttsStreamErrorKey('TTS stream failed (HTTP 402)')).toBe('ttsServiceUnavailable');
    expect(tChat('ttsServiceUnavailable').toLowerCase()).toContain('built-in voice');
  });
  it('unknown failures keep the familiar generic message', () => {
    expect(ttsStreamErrorKey(undefined)).toBe('ttsFailed');
    expect(ttsStreamErrorKey('some vendor hiccup')).toBe('ttsFailed');
    expect(tChat('ttsFailed')).toBe('Text-to-speech failed. Please try again.');
  });
  it('status codes match as whole tokens — a byte count "4021" is NOT a 402', () => {
    expect(ttsStreamErrorKey('streamed 4021 bytes for chunk 2 of 5')).toBe('ttsFailed');
    expect(ttsStreamErrorKey('request 14012 rejected by vendor')).toBe('ttsFailed');
  });
});

describe('withoutDeviceVoiceOffer — no "use your device voice" offer when none will read', () => {
  it('sign-in and outage causes drop the device-voice offer in BOTH locales; the generic stays', () => {
    expect(withoutDeviceVoiceOffer(ttsStreamErrorKey('No token provided'))).toBe('ttsSignInNoDeviceVoice');
    expect(withoutDeviceVoiceOffer(ttsStreamErrorKey('quota'))).toBe('ttsServiceUnavailableNoDeviceVoice');
    expect(withoutDeviceVoiceOffer(ttsStreamErrorKey('x'))).toBe('ttsFailed');
    for (const key of ['ttsSignInNoDeviceVoice', 'ttsServiceUnavailableNoDeviceVoice'] as const) {
      expect(enCA.chat[key]).toBeTruthy();
      expect(frCA.chat[key]).toBeTruthy();
      expect(frCA.chat[key]).not.toBe(enCA.chat[key]);
      expect(enCA.chat[key].toLowerCase()).not.toContain('built-in voice');
      expect(frCA.chat[key].toLowerCase()).not.toContain('voix intégrée');
    }
    expect(tChat('ttsSignInNoDeviceVoice').toLowerCase()).toContain('sign in');
  });
});

describe('speechInputErrorKey — engine error codes become next steps', () => {
  it('service-not-allowed (iOS: Siri & Dictation off) names the OS setting to enable', () => {
    expect(speechInputErrorKey('service-not-allowed')).toBe('voiceServiceNotAllowed');
    const msg = tComposer('voiceServiceNotAllowed');
    expect(msg).toContain('Siri');
    expect(msg).toContain('Settings');
  });
  it('audio-capture names the missing microphone; network names connectivity', () => {
    expect(speechInputErrorKey('audio-capture')).toBe('voiceNoMicrophone');
    expect(tComposer('voiceNoMicrophone')).toContain('microphone');
    expect(speechInputErrorKey('network')).toBe('voiceConnectionLost');
    expect(tComposer('voiceConnectionLost').toLowerCase()).toContain('connection');
  });
  it('unknown codes keep the generic message', () => {
    expect(speechInputErrorKey('')).toBe('voiceRecognitionError');
    expect(speechInputErrorKey('aborted')).toBe('voiceRecognitionError');
    expect(speechInputErrorKey('some-unknown-code')).toBe('voiceRecognitionError');
    expect(tComposer('voiceRecognitionError')).toBe('Voice recognition error. Please try again.');
  });
});

describe('every classifier key is translated in BOTH locales (no raw key, no English in French)', () => {
  const chatKeys = [
    playbackFailureKey({ name: 'NotAllowedError' }), playbackFailureKey(null), playbackFailureKey(new Error('x')),
    ttsStreamErrorKey('No token provided'), ttsStreamErrorKey('quota'), ttsStreamErrorKey('x'),
  ];
  const composerKeys = ['service-not-allowed', 'audio-capture', 'network', 'x'].map(speechInputErrorKey);

  it.each(chatKeys)('chat.%s', (key) => {
    expect(enCA.chat[key]).toBeTruthy();
    expect(frCA.chat[key]).toBeTruthy();
    expect(frCA.chat[key]).not.toBe(enCA.chat[key]);
    expect(createTranslator('chat', 'fr-CA', { chat: frCA.chat })(key)).toBe(frCA.chat[key]);
  });

  it.each(composerKeys)('composer.%s', (key) => {
    expect(enCA.composer[key]).toBeTruthy();
    expect(frCA.composer[key]).toBeTruthy();
    expect(frCA.composer[key]).not.toBe(enCA.composer[key]);
  });

  it('the device-voice notice keeps its {reason} placeholder in both locales', () => {
    expect(enCA.chat.ttsUsingDeviceVoice).toContain('{reason}');
    expect(frCA.chat.ttsUsingDeviceVoice).toContain('{reason}');
    expect(tChat('ttsUsingDeviceVoice', { reason: tChat('ttsFailed') }))
      .toBe('Text-to-speech failed. Please try again. Using your device’s built-in voice instead.');
  });
});

/* ── Executed Web Audio coverage (fake AudioContext) ───────────────────────── */

type FakeSource = {
  buffer: unknown;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
};
type FakeCtx = {
  state: string;
  resume: ReturnType<typeof vi.fn>;
  decodeAudioData: ReturnType<typeof vi.fn>;
  sources: FakeSource[];
};

/** A fake AudioContext. `resumeIsSync: false` models WebKit, where resume()
 *  settles later — the context is still suspended inside the gesture. */
function installFakeAudioContext({ resumeIsSync = false, prefixed = false, initialState = 'suspended' } = {}) {
  const contexts: FakeCtx[] = [];
  class FakeContext {
    state = initialState;
    sampleRate = 44100;
    destination = { kind: 'destination' };
    sources: FakeSource[] = [];
    resume = vi.fn(() => { if (resumeIsSync) this.state = 'running'; return Promise.resolve(); });
    createBuffer = vi.fn((channels: number, length: number, rate: number) => ({ channels, length, rate }));
    decodeAudioData = vi.fn((buf: ArrayBuffer) => (buf.byteLength > 0
      ? Promise.resolve({ decodedBytes: buf.byteLength })
      : Promise.reject(new Error('EncodingError'))));
    createBufferSource = vi.fn(() => {
      const src: FakeSource = { buffer: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null };
      this.sources.push(src);
      return src;
    });
    constructor() { contexts.push(this as unknown as FakeCtx); }
  }
  g.window = prefixed ? { webkitAudioContext: FakeContext } : { AudioContext: FakeContext };
  return contexts;
}

/** The module holds ONE shared context; each test gets a fresh copy of it. */
async function freshSpeechModule() {
  vi.resetModules();
  return import('./speech-audio');
}

describe('unlockSpeechAudio — the in-gesture unlock (executed)', () => {
  it('WebKit (resume settles later): creates ONE shared context, resumes it, starts a one-sample silent buffer', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: false });
    const m = await freshSpeechModule();
    expect(m.unlockSpeechAudio()).toBe(true);
    expect(contexts).toHaveLength(1);
    const [ctx] = contexts;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0].buffer).toEqual({ channels: 1, length: 1, rate: 44100 });
    expect(ctx.sources[0].start).toHaveBeenCalledWith(0);
    // A second tap reuses the same context (one hardware session), never a new one.
    expect(m.unlockSpeechAudio()).toBe(true);
    expect(contexts).toHaveLength(1);
  });

  it('a context already running needs no silent sample', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    expect(m.unlockSpeechAudio()).toBe(true);
    expect(contexts[0].resume).toHaveBeenCalledTimes(1);
    expect(contexts[0].sources).toHaveLength(0);
  });

  it('the webkit-prefixed constructor (older iOS) is used when the standard one is missing', async () => {
    const contexts = installFakeAudioContext({ prefixed: true });
    const m = await freshSpeechModule();
    expect(m.unlockSpeechAudio()).toBe(true);
    expect(contexts).toHaveLength(1);
  });

  it('a closed shared context is replaced on the next tap', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    contexts[0].state = 'closed';
    m.unlockSpeechAudio();
    expect(contexts).toHaveLength(2);
  });

  it('primes speechSynthesis inside the gesture (zero-length utterance, then cancel)', async () => {
    installFakeAudioContext({ resumeIsSync: true });
    const speak = vi.fn();
    const cancel = vi.fn();
    (g.window as G).speechSynthesis = { speak, cancel, getVoices: () => [] };
    g.SpeechSynthesisUtterance = class { constructor(public text: string) {} };
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    expect(speak).toHaveBeenCalledTimes(1);
    expect((speak.mock.calls[0][0] as { text: string }).text).toBe('');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('a throwing speechSynthesis never breaks the tap handler', async () => {
    installFakeAudioContext({ resumeIsSync: true });
    (g.window as G).speechSynthesis = { speak: () => { throw new Error('boom'); }, cancel: vi.fn() };
    g.SpeechSynthesisUtterance = class { constructor(public text: string) {} };
    const m = await freshSpeechModule();
    expect(() => m.unlockSpeechAudio()).not.toThrow();
    expect(m.unlockSpeechAudio()).toBe(true);
  });
});

describe('createAudioClip (executed)', () => {
  it('before any unlock, with <audio> available: falls back to an element handle (the old behaviour)', async () => {
    g.window = {};
    const els: { src: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; onended: unknown; onerror: unknown }[] = [];
    g.Audio = class {
      src: string; play = vi.fn(() => Promise.resolve()); pause = vi.fn(); onended: unknown = null; onerror: unknown = null;
      constructor(src: string) { this.src = src; els.push(this as never); }
    };
    try {
      const m = await freshSpeechModule();
      const clip = m.createAudioClip('audio/wav', 'aGVsbG8=');
      expect(els[0].src).toBe('data:audio/wav;base64,aGVsbG8=');
      const onended = () => {};
      clip.onended = onended;
      expect(els[0].onended).toBe(onended);
      expect(clip.onended).toBe(onended);
      await clip.play();
      expect(els[0].play).toHaveBeenCalledTimes(1);
      clip.pause();
      expect(els[0].pause).toHaveBeenCalledTimes(1);
    } finally {
      delete g.Audio;
    }
  });

  it('after the unlock: decode starts EAGERLY at arrival, play() starts a buffer source on the SHARED context, onended fires once', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    const [ctx] = contexts;
    const clip = m.createAudioClip('audio/wav', 'aGVsbG8='); // "hello"
    await Promise.resolve();
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1); // before play()
    const onended = vi.fn();
    clip.onended = onended;
    await clip.play();
    expect(contexts).toHaveLength(1);
    const src = ctx.sources[ctx.sources.length - 1];
    expect(src.buffer).toEqual({ decodedBytes: 5 });
    expect(src.start).toHaveBeenCalledWith(0);
    src.onended?.();
    src.onended?.(); // engines may report twice — the player hears it once
    expect(onended).toHaveBeenCalledTimes(1);
  });

  it('pause() stops at once and NEVER fires onended (stop semantics)', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    const clip = m.createAudioClip('audio/wav', 'aGVsbG8=');
    const onended = vi.fn();
    clip.onended = onended;
    await clip.play();
    const src = contexts[0].sources[contexts[0].sources.length - 1];
    clip.pause();
    expect(src.stop).toHaveBeenCalled();
    expect(src.disconnect).toHaveBeenCalled();
    src.onended?.();
    expect(onended).not.toHaveBeenCalled();
  });

  it('a clip stopped before play() never starts a source', async () => {
    const contexts = installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    const clip = m.createAudioClip('audio/wav', 'aGVsbG8=');
    clip.pause();
    await clip.play();
    expect(contexts[0].sources).toHaveLength(0);
  });

  it('a decode failure rejects play() (the caller toasts); an un-played clip leaves no unhandled rejection', async () => {
    installFakeAudioContext({ resumeIsSync: true });
    const m = await freshSpeechModule();
    m.unlockSpeechAudio();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      m.createAudioClip('audio/wav', ''); // never played
      const bad = m.createAudioClip('audio/wav', '');
      await expect(bad.play()).rejects.toThrow('EncodingError');
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('chunkForDeviceVoice — mobile Safari truncates one long utterance', () => {
  it('short text stays a single chunk', () => {
    expect(chunkForDeviceVoice('Hello world')).toEqual(['Hello world']);
  });
  it('long text splits at word boundaries, every chunk ≤220 chars, nothing lost', () => {
    const text = 'word '.repeat(200).trim();
    const chunks = chunkForDeviceVoice(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(220);
      expect(c.startsWith(' ')).toBe(false);
      expect(c.endsWith(' ')).toBe(false);
    }
    expect(chunks.join(' ')).toBe(text);
  });
  it('a run with no space hard-cuts at 220 instead of looping forever', () => {
    expect(chunkForDeviceVoice('x'.repeat(500))).toEqual(['x'.repeat(220), 'x'.repeat(220), 'x'.repeat(60)]);
  });
  it('empty / whitespace-only text yields no chunks', () => {
    expect(chunkForDeviceVoice('')).toEqual([]);
    expect(chunkForDeviceVoice('   ')).toEqual([]);
  });
  it('an explicit smaller maxLen is honoured', () => {
    const chunks = chunkForDeviceVoice('alpha beta gamma delta epsilon zeta', 12);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(12);
    expect(chunks.join(' ')).toBe('alpha beta gamma delta epsilon zeta');
  });
});

describe('pickDeviceVoice — an ON-DEVICE voice in the UI language, or none', () => {
  const voices = [
    { lang: 'en-US', name: 'A', localService: true },
    { lang: 'fr-FR', name: 'B', localService: true },
    { lang: 'fr-CA', name: 'C', localService: true },
  ];
  it('no language: the first local English voice', () => {
    expect(pickDeviceVoice(voices)?.name).toBe('A');
  });
  it('an exact tag wins, then the same language family', () => {
    expect(pickDeviceVoice(voices, 'fr-CA')?.name).toBe('C');
    expect(pickDeviceVoice([voices[0], voices[1]], 'fr-CA')?.name).toBe('B');
  });
  it('no local voice in the language is undefined — never a voice in another language; none at all is undefined', () => {
    expect(pickDeviceVoice([voices[0]], 'fr-CA')).toBeUndefined();
    expect(pickDeviceVoice([], 'fr-CA')).toBeUndefined();
  });
  it('underscore tags from some engines still match', () => {
    expect(pickDeviceVoice([{ lang: 'fr_CA', name: 'D', localService: true }], 'fr-CA')?.name).toBe('D');
  });
  it('PRIVACY: a network voice (localService false or unknown) is never picked, even as the only match', () => {
    const cloud = [
      { lang: 'fr-CA', name: 'Cloud FR', localService: false },
      { lang: 'en-US', name: 'Cloud EN' }, // localService unknown — not provably on-device
    ];
    expect(pickDeviceVoice(cloud, 'fr-CA')).toBeUndefined();
    expect(pickDeviceVoice(cloud)).toBeUndefined();
    // A local voice beats an earlier exact-tag network voice.
    expect(pickDeviceVoice([cloud[0], { lang: 'fr-FR', name: 'Local FR', localService: true }], 'fr-CA')?.name).toBe('Local FR');
  });
});

describe('speakWithBrowserTts — chained chunks + the cancellation fence', () => {
  type FakeUtteranceT = { text: string; lang?: string; voice?: unknown; onend: (() => void) | null; onerror: (() => void) | null };

  /** Minimal engine: records utterances, never auto-ends — tests fire onend. */
  function installFakeSynth(voices: { lang: string; localService?: boolean }[] = [{ lang: 'en-US', localService: true }]) {
    const spoken: FakeUtteranceT[] = [];
    class FakeUtterance {
      text: string;
      rate = 1;
      lang = '';
      voice: unknown = undefined;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) { this.text = text; }
    }
    g.window = {
      speechSynthesis: {
        cancel: vi.fn(),
        getVoices: () => voices,
        speak: (u: FakeUtteranceT) => { spoken.push(u); },
      },
    };
    g.SpeechSynthesisUtterance = FakeUtterance;
    return { spoken };
  }
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' '); // >220 chars → 2+ chunks

  it('a cancelled chain does NOT advance when the engine fires onend for the stopped utterance', async () => {
    const fx = installFakeSynth();
    const onDone = vi.fn();
    expect(await speakWithBrowserTts(long, onDone)).toBe(true);
    expect(fx.spoken.length).toBe(1);
    cancelBrowserTts();
    fx.spoken[0].onend?.();
    expect(fx.spoken.length).toBe(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a live chain advances chunk by chunk and completes once (positive control)', async () => {
    const fx = installFakeSynth();
    const onDone = vi.fn();
    expect(await speakWithBrowserTts(long, onDone)).toBe(true);
    let i = 0;
    while (i < fx.spoken.length) { fx.spoken[i].onend?.(); i++; }
    expect(fx.spoken.length).toBeGreaterThan(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('a NEW attempt after cancel owns the fence: it speaks while the old chain stays dead', async () => {
    const fx = installFakeSynth();
    expect(await speakWithBrowserTts(long, vi.fn())).toBe(true);
    const firstChain = [...fx.spoken];
    cancelBrowserTts();
    fx.spoken.length = 0;
    expect(await speakWithBrowserTts(long, vi.fn())).toBe(true);
    firstChain[0].onend?.();
    expect(fx.spoken.length).toBe(1);
  });

  it('a French UI reads with a local French device voice when there is one', async () => {
    const fx = installFakeSynth([{ lang: 'en-US', localService: true }, { lang: 'fr-CA', localService: true }]);
    expect(await speakWithBrowserTts('Bonjour tout le monde', vi.fn(), 'fr-CA')).toBe(true);
    expect(fx.spoken[0].voice).toEqual({ lang: 'fr-CA', localService: true });
    expect(fx.spoken[0].lang).toBe('fr-CA');
  });

  it('PRIVACY: only network voices ⇒ nothing is spoken and it reports false (the caller toasts the failure)', async () => {
    const fx = installFakeSynth([{ lang: 'fr-CA', localService: false }, { lang: 'en-US', localService: false }]);
    const onDone = vi.fn();
    expect(await speakWithBrowserTts('Bonjour', onDone, 'fr-CA')).toBe(false);
    expect(await speakWithBrowserTts('Hello', onDone)).toBe(false);
    expect(fx.spoken).toHaveLength(0);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('no voice at all ⇒ nothing is spoken (never the engine default, which may be a network voice)', async () => {
    const fx = installFakeSynth([]);
    expect(await speakWithBrowserTts('Bonjour', vi.fn(), 'fr-CA')).toBe(false);
    expect(fx.spoken).toHaveLength(0);
  });

  it('empty text reports done at once', async () => {
    installFakeSynth();
    const onDone = vi.fn();
    expect(await speakWithBrowserTts('   ', onDone)).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

describe('speakWithBrowserTts — the voice list loads late (Chrome: [] until voiceschanged)', () => {
  type Utter = { text: string; voice?: unknown; onend: (() => void) | null; onerror: (() => void) | null };

  /** An engine whose getVoices() is EMPTY until `load()` populates it and fires voiceschanged. */
  function installLateVoicesSynth(eventual: { lang: string; localService?: boolean }[]) {
    const spoken: Utter[] = [];
    const listeners = new Set<() => void>();
    let voices: { lang: string; localService?: boolean }[] = [];
    class FakeUtterance {
      text: string; rate = 1; lang = ''; voice: unknown = undefined;
      onend: (() => void) | null = null; onerror: (() => void) | null = null;
      constructor(text: string) { this.text = text; }
    }
    const synth = {
      cancel: vi.fn(),
      getVoices: () => voices,
      speak: (u: Utter) => { spoken.push(u); },
      addEventListener: vi.fn((ev: string, fn: () => void) => { if (ev === 'voiceschanged') listeners.add(fn); }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => { if (ev === 'voiceschanged') listeners.delete(fn); }),
    };
    g.window = { speechSynthesis: synth };
    g.SpeechSynthesisUtterance = FakeUtterance;
    const load = () => { voices = eventual; for (const fn of [...listeners]) fn(); };
    return { spoken, synth, listeners, load };
  }

  it('waits for voiceschanged, then speaks with the on-device voice — and removes its listener', async () => {
    const fx = installLateVoicesSynth([{ lang: 'en-US', localService: true }]);
    const pending = speakWithBrowserTts('Hello there', vi.fn());
    await Promise.resolve();
    expect(fx.spoken).toHaveLength(0);          // nothing yet: the list is still empty
    expect(fx.listeners.size).toBe(1);
    fx.load();
    expect(await pending).toBe(true);
    expect(fx.spoken).toHaveLength(1);
    expect(fx.spoken[0].voice).toEqual({ lang: 'en-US', localService: true });
    expect(fx.listeners.size).toBe(0);
    expect(fx.synth.removeEventListener).toHaveBeenCalledWith('voiceschanged', expect.any(Function));
  });

  it('the wait is bounded: no voiceschanged within the timeout ⇒ false, nothing spoken, listener removed', async () => {
    vi.useFakeTimers();
    try {
      const fx = installLateVoicesSynth([{ lang: 'en-US', localService: true }]);
      const onDone = vi.fn();
      const pending = speakWithBrowserTts('Hello', onDone);
      await vi.advanceTimersByTimeAsync(DEVICE_VOICES_WAIT_MS);
      expect(await pending).toBe(false);
      expect(DEVICE_VOICES_WAIT_MS).toBeLessThanOrEqual(1_000);
      expect(fx.spoken).toHaveLength(0);
      expect(onDone).not.toHaveBeenCalled();
      expect(fx.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('PRIVACY holds after the wait: only network voices arrive ⇒ false, nothing spoken', async () => {
    const fx = installLateVoicesSynth([{ lang: 'en-US', localService: false }]);
    const pending = speakWithBrowserTts('Hello', vi.fn());
    await Promise.resolve();
    fx.load();
    expect(await pending).toBe(false);
    expect(fx.spoken).toHaveLength(0);
  });

  it('a chain cancelled DURING the wait never speaks and never completes, even when the voices then arrive', async () => {
    const fx = installLateVoicesSynth([{ lang: 'en-US', localService: true }]);
    const onDone = vi.fn();
    const pending = speakWithBrowserTts('Hello', onDone);
    await Promise.resolve();
    cancelBrowserTts();
    fx.load();
    expect(await pending).toBe(false);
    expect(fx.spoken).toHaveLength(0);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a NEWER attempt during the wait owns the fence: only the newer one speaks', async () => {
    const fx = installLateVoicesSynth([{ lang: 'en-US', localService: true }]);
    const first = speakWithBrowserTts('first answer', vi.fn());
    await Promise.resolve();
    const second = speakWithBrowserTts('second answer', vi.fn());
    await Promise.resolve();
    fx.load();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(fx.spoken.map((u) => u.text)).toEqual(['second answer']);
  });

  it('deviceVoiceList answers at once when the list is already there (no wait, no listener)', async () => {
    const fx = installLateVoicesSynth([{ lang: 'en-US', localService: true }]);
    fx.load();
    fx.synth.addEventListener.mockClear();
    expect(await deviceVoiceList(fx.synth as unknown as SpeechSynthesis)).toEqual([{ lang: 'en-US', localService: true }]);
    expect(fx.synth.addEventListener).not.toHaveBeenCalled();
  });
});
