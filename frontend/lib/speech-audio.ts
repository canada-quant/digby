'use client';

/**
 * Shared browser speech layer — one place for the audio machinery behind BOTH
 * directions of voice: Read aloud (text → speech) and dictation (speech →
 * text).
 *
 * Why it exists (iOS Safari / mobile web):
 *  - Read aloud used to create one DOM <audio> element per streamed chunk and
 *    call play() from the stream callback — after the network await, outside
 *    the tap's user-gesture context. iOS Safari only starts audio from a real
 *    user gesture, so every attempt rejected into a generic "Failed to play
 *    audio" toast, signed in or out.
 *  - DOM <audio> playback also takes the iOS hardware audio session
 *    exclusively; while it is held, webkitSpeechRecognition stops delivering
 *    events, so dictation goes silent ("stopped receiving speech events").
 *    The Web Audio API (AudioContext) shares the session safely.
 *
 * What it does:
 *  1. unlockSpeechAudio() — called SYNCHRONOUSLY in the tap handler, before
 *     any await: creates the one shared AudioContext, resumes it inside the
 *     gesture and plays a one-sample silent buffer (the documented WebKit
 *     unlock), so plays that happen after the network await succeed. It also
 *     primes speechSynthesis in the same gesture so the device-voice fallback
 *     can speak from post-await callbacks.
 *  2. createAudioClip(mimeType, base64) — an HTMLAudioElement-shaped handle
 *     (play / pause / onended / onerror) over the shared AudioContext; decode
 *     starts eagerly when a chunk arrives. Environments without AudioContext
 *     get a plain <audio> element (the old behaviour); environments without a
 *     DOM get a handle whose play() rejects honestly.
 *  3. Failure classification for both directions. The classifiers return
 *     i18n CATALOG KEYS (lib/i18n — `chat` for Read aloud, `composer` for
 *     dictation), never English, so the caller's translator renders the toast
 *     in the active locale.
 *  4. A device-voice fallback (speechSynthesis) for Read aloud when the
 *     server speech path failed before any audio played — it also covers a
 *     signed-out visitor, whose /tts/stream request is refused by the auth
 *     guard. It speaks ONLY with an on-device voice (localService): a
 *     network voice would send the answer text to the browser vendor.
 */
import type { MessageKey } from '@/lib/i18n/translate';
import enCaChat from '@/lib/i18n/catalogs/en-CA/chat';

/** The HTMLAudioElement surface the progressive Read aloud player uses —
 *  implemented by BOTH the Web Audio path and the <audio> fallback, so the
 *  player's queue logic does not change. */
export interface SpeechClipHandle {
  play(): Promise<void>;
  pause(): void;
  onended: (() => void) | null;
  onerror: (() => void) | null;
}

type AudioContextCtor = new () => AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = (w.AudioContext || w.webkitAudioContext) as AudioContextCtor | undefined;
  return ctor ?? null;
}

/**
 * THE shared AudioContext for all playback — one hardware session, unlocked
 * at the first tap. iOS lets an AudioContext start once from a user gesture;
 * sharing it across every clip (and every reading) keeps later programmatic
 * plays working. `null` until the first unlockSpeechAudio() inside a gesture.
 */
let sharedContext: AudioContext | null = null;

/**
 * Generation fence for the device-voice chain: every speakWithBrowserTts()
 * takes the next number and only advances while it still owns the CURRENT
 * one; cancelBrowserTts() (and any new chain) invalidates every earlier one.
 * Some engines (Chrome) fire onend for the utterance a cancel() stopped —
 * without the fence a stopped chain would read its next chunk after Stop.
 */
let deviceVoiceGeneration = 0;

/**
 * Prime speechSynthesis INSIDE the user gesture: WebKit gesture-gates
 * speechSynthesis.speak() too, and the device-voice fallback speaks from
 * post-await callbacks. Speaking a zero-length utterance inside the gesture
 * unlocks programmatic speak() for the page; cancelling right after keeps it
 * inaudible. Best-effort — a throw here must never break the tap handler.
 */
function primeBrowserSpeechInGesture(): void {
  if (typeof window === 'undefined') return;
  try {
    if ('speechSynthesis' in window) {
      const synth = window.speechSynthesis;
      synth.speak(new SpeechSynthesisUtterance(''));
      synth.cancel();
    }
  } catch { /* best-effort priming — the playback paths still fail honestly */ }
}

/**
 * Unlock audio playback INSIDE a user gesture.
 *
 * Call this synchronously in the tap / click handler — before ANY await. iOS
 * Safari refuses to start audio whose initiating call stack left the gesture,
 * and the first speech chunk only arrives after the network await. Resuming
 * the context plus playing a one-sample silent buffer is the documented
 * WebKit unlock; speechSynthesis is primed in the same gesture.
 *
 * @returns true when a runnable shared AudioContext exists after the call.
 */
export function unlockSpeechAudio(): boolean {
  primeBrowserSpeechInGesture();
  const Ctor = getAudioContextCtor();
  if (!Ctor) return false;
  try {
    if (!sharedContext || sharedContext.state === 'closed') sharedContext = new Ctor();
    const ctx = sharedContext;
    if (ctx.state === 'suspended') void ctx.resume();
    if (ctx.state !== 'running') {
      // One silent sample started inside the gesture marks the context
      // runnable for programmatic playback later.
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    }
    return true;
  } catch {
    return false;
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = typeof atob === 'function' ? atob(base64) : '';
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Wrap a plain <audio> element in the SpeechClipHandle surface (the
 *  no-AudioContext fallback — the same behaviour as the old player). The
 *  handlers are assigned plainly: `(() => void) | null` is assignable to the
 *  DOM handler types, and a cast to a `this`-typed handler does not compile. */
function audioElementHandle(el: HTMLAudioElement): SpeechClipHandle {
  return {
    play: () => el.play().then(() => undefined),
    pause: () => { el.pause(); },
    get onended() { return el.onended as (() => void) | null; },
    set onended(fn: (() => void) | null) { el.onended = fn; },
    get onerror() { return el.onerror as (() => void) | null; },
    set onerror(fn: (() => void) | null) { el.onerror = fn; },
  };
}

/** No DOM, no Web Audio (SSR / tests): a handle that fails honestly instead
 *  of throwing at construction — the caller's play().catch() reports it. */
function deadHandle(): SpeechClipHandle {
  return {
    onended: null,
    onerror: null,
    play: () => Promise.reject(new Error('No audio support in this environment')),
    pause: () => { /* nothing to stop */ },
  };
}

/**
 * One speech chunk as a playable handle on the SHARED AudioContext. Buffer
 * source playback does not take the iOS hardware audio session exclusively,
 * so dictation keeps receiving speech events while Read aloud plays. Decoding
 * starts EAGERLY at chunk arrival, so by the time the queue reaches the clip
 * the PCM is usually ready and the gap between chunks stays imperceptible.
 *
 * play() resolves when playback STARTS and rejects on a decode / playback
 * failure; onended fires once when the clip finishes naturally; pause() stops
 * at once and never fires onended (stop semantics).
 */
export function createAudioClip(mimeType: string, base64Audio: string): SpeechClipHandle {
  const ctx = sharedContext;
  if (!ctx) {
    if (typeof Audio !== 'undefined') {
      return audioElementHandle(new Audio(`data:${mimeType};base64,${base64Audio}`));
    }
    return deadHandle();
  }

  // Eager decode: starts the moment the chunk arrives over the stream.
  const decoded = (async () => {
    const bytes = base64ToBytes(base64Audio);
    return ctx.decodeAudioData(bytes.buffer as ArrayBuffer);
  })();
  // The rejection still reaches play(); an un-played clip must not become an
  // unhandled rejection.
  decoded.catch(() => { /* surfaced via play() */ });

  let source: AudioBufferSourceNode | null = null;
  let stopped = false;
  let endedFired = false;
  const handle: SpeechClipHandle = {
    onended: null,
    onerror: null,
    play: async () => {
      const buffer = await decoded; // rejects → the caller's catch reports it
      if (stopped) return;
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      node.onended = () => {
        if (endedFired || stopped) return;
        endedFired = true;
        handle.onended?.();
      };
      source = node;
      node.start(0);
    },
    pause: () => {
      stopped = true;
      try { source?.stop(); } catch { /* already ended */ }
      try { source?.disconnect(); } catch { /* already disconnected */ }
    },
  };
  return handle;
}

/* ── Failure classification: toasts that name the real cause ─────────────── */

/** Read aloud messages (the `chat` catalog). */
export type PlaybackFailureKey = Extract<MessageKey<'chat'>, 'ttsPlaybackBlocked' | 'ttsPlaybackFailed' | 'ttsPlaybackUndecodable'>;
export type TtsStreamErrorKey = Extract<MessageKey<'chat'>, 'ttsSignInForVoices' | 'ttsServiceUnavailable' | 'ttsFailed'>;
/** The same causes WITHOUT the device-voice offer (see withoutDeviceVoiceOffer). */
export type TtsStreamNoDeviceVoiceKey = Extract<MessageKey<'chat'>, 'ttsSignInNoDeviceVoice' | 'ttsServiceUnavailableNoDeviceVoice' | 'ttsFailed'>;
/** Dictation messages (the `composer` catalog). */
export type SpeechInputErrorKey = Extract<MessageKey<'composer'>, 'voiceServiceNotAllowed' | 'voiceNoMicrophone' | 'voiceConnectionLost' | 'voiceRecognitionError'>;

/** Why a play() failed, as a `chat` catalog key. A null error (the <audio>
 *  fallback's onerror path carries none) names the failure WITHOUT asserting
 *  a cause that was not observed. */
export function playbackFailureKey(err: unknown): PlaybackFailureKey {
  const name = (err as { name?: string } | null | undefined)?.name ?? '';
  if (name === 'NotAllowedError') return 'ttsPlaybackBlocked';
  if (!err) return 'ttsPlaybackFailed';
  return 'ttsPlaybackUndecodable';
}

/** Map a /tts/stream terminal error line to a `chat` catalog key. A
 *  signed-out caller is refused by the auth guard ({"error":"No token
 *  provided"}, HTTP 401): that is a sign-in fact, not a transient "try
 *  again". Status codes match as whole tokens, so a vendor line that merely
 *  contains the digits (a byte count such as "4021 bytes") stays generic. */
export function ttsStreamErrorKey(message: string | undefined): TtsStreamErrorKey {
  const m = (message ?? '').toLowerCase();
  if (m.includes('no token') || m.includes('unauthorized') || /\b401\b/.test(m)) return 'ttsSignInForVoices';
  if (/\b402\b/.test(m) || m.includes('quota') || m.includes('rate limit') || m.includes('limit exceeded')) return 'ttsServiceUnavailable';
  return 'ttsFailed';
}

/** The stream-error message for when the device voice will NOT read the
 *  answer (no on-device voice, a ghost read, synthesis refused to start):
 *  the same cause, minus the "tap again to use your device's built-in voice"
 *  offer — tapping again would fail the same way. */
export function withoutDeviceVoiceOffer(key: TtsStreamErrorKey): TtsStreamNoDeviceVoiceKey {
  switch (key) {
    case 'ttsSignInForVoices':
      return 'ttsSignInNoDeviceVoice';
    case 'ttsServiceUnavailable':
      return 'ttsServiceUnavailableNoDeviceVoice';
    default:
      return key;
  }
}

/** Map a SpeechRecognition engine error code to a `composer` catalog key.
 *  iOS fires "service-not-allowed" when Siri & Dictation is turned off (the
 *  engine starts but never delivers events); "network" means the
 *  recognizer's server is unreachable. Unknown codes keep the generic message. */
export function speechInputErrorKey(engineError: string): SpeechInputErrorKey {
  switch (engineError) {
    case 'service-not-allowed':
      return 'voiceServiceNotAllowed';
    case 'audio-capture':
      return 'voiceNoMicrophone';
    case 'network':
      return 'voiceConnectionLost';
    default:
      return 'voiceRecognitionError';
  }
}

/* ── Capability pre-flight ────────────────────────────────────────────────── */

function speechRecognitionClass(): unknown | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/** True when THIS browser can take dictation at all (the Web Speech engine OR
 *  MediaRecorder + getUserMedia for server transcription). The composer checks
 *  it at render and at the tap, so it can say so with a next step instead of
 *  failing after the tap. */
export function speechInputAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  if (speechRecognitionClass()) return true;
  return Boolean(typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined';
}

/* ── Device-voice fallback for Read aloud ─────────────────────────────────── */

export function browserTtsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/**
 * Split text for the device voice at word boundaries into utterance-sized
 * chunks: mobile Safari truncates one long speechSynthesis utterance, so a
 * single-utterance answer would go silent mid-sentence. 220 characters sits
 * under that ceiling with margin.
 */
export function chunkForDeviceVoice(text: string, maxLen = 220): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  if (!rest) return chunks;
  while (rest.length > maxLen) {
    // Cut at the last word boundary within the window; a run with no space
    // hard-cuts at maxLen rather than looping forever.
    let cut = rest.lastIndexOf(' ', maxLen);
    if (cut <= 0) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Speak with the browser's built-in voice when the server speech path failed
 * BEFORE any audio played (auth, quota, an outage — and the signed-out case).
 * Speaks in ≤220-character chunks chained on utterance end; onDone fires
 * once, when the LAST chunk ends. `lang` (a BCP 47 tag such as 'fr-CA') picks
 * the voice language — English when absent.
 *
 * PRIVACY: this fallback is automatic (nobody chose it), so it only speaks
 * with an ON-DEVICE voice (`SpeechSynthesisVoice.localService === true`, see
 * pickDeviceVoice). A browser's network voices synthesize on the vendor's
 * servers — the answer text would leave the device. With no local voice in
 * the language it does not speak at all (never the engine's default voice,
 * which may itself be a network voice). Returns false when synthesis did not
 * start, so the caller keeps its error toast instead of going silent.
 *
 * ASYNC because the voice list may still be loading: Chrome returns [] from
 * getVoices() until `voiceschanged` fires, so the first automatic fallback in
 * a page session would otherwise find no on-device voice and never speak
 * (deviceVoiceList waits ≤ DEVICE_VOICES_WAIT_MS). A chain cancelled or
 * superseded during that wait speaks nothing and never calls onDone (the
 * generation fence below) and resolves false.
 */
export async function speakWithBrowserTts(text: string, onDone: () => void, lang?: string): Promise<boolean> {
  if (!browserTtsAvailable()) return false;
  try {
    const synth = window.speechSynthesis;
    // Invalidate any earlier chain BEFORE cancelling it (see the fence above).
    const generation = ++deviceVoiceGeneration;
    synth.cancel(); // one voice at a time
    const chunks = chunkForDeviceVoice(text.slice(0, 4000));
    if (chunks.length === 0) { onDone(); return true; }
    const alive = () => generation === deviceVoiceGeneration;
    const voice = pickDeviceVoice(await deviceVoiceList(synth), lang);
    // Stopped or superseded while the voice list loaded: speak nothing.
    if (!alive()) return false;
    // No on-device voice: do not speak (the caller surfaces its failure
    // toast) — the engine's default could send the text off the device.
    if (!voice) return false;
    let done = false;
    const finish = () => {
      if (done || !alive()) return; // once-guard; a cancelled chain never completes
      done = true;
      onDone();
    };
    const speakChunk = (i: number) => {
      if (!alive()) return; // cancelled or superseded — the rest is cleared
      if (i >= chunks.length) { finish(); return; }
      const utterance = new SpeechSynthesisUtterance(chunks[i]);
      utterance.rate = 1;
      utterance.voice = voice;
      if (voice.lang) utterance.lang = voice.lang;
      utterance.onend = () => speakChunk(i + 1);
      utterance.onerror = () => finish();
      synth.speak(utterance);
    };
    speakChunk(0);
    return true;
  } catch {
    return false;
  }
}

/** How long the automatic device voice waits for an empty voice list to load. */
export const DEVICE_VOICES_WAIT_MS = 1_000;

/**
 * The engine's voice list, waiting briefly when it is still EMPTY: Chrome
 * (and others) populate getVoices() asynchronously and announce it with
 * `voiceschanged`. Waits for that event or `waitMs`, whichever comes first,
 * then reads the list again; the listener and the timer are always removed.
 * An engine without addEventListener (or a non-empty list) answers at once.
 */
export function deviceVoiceList(synth: SpeechSynthesis, waitMs = DEVICE_VOICES_WAIT_MS): Promise<SpeechSynthesisVoice[]> {
  const read = (): SpeechSynthesisVoice[] => {
    try { return synth.getVoices() ?? []; } catch { return []; }
  };
  const now = read();
  if (now.length > 0 || typeof synth.addEventListener !== 'function') return Promise.resolve(now);
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { synth.removeEventListener('voiceschanged', finish); } catch { /* engine gone */ }
      resolve(read());
    };
    const timer = setTimeout(finish, waitMs);
    synth.addEventListener('voiceschanged', finish);
  });
}

/** The ON-DEVICE voice for a locale (English when `lang` is absent): an exact
 *  tag match, then any voice in the same language family — ONLY among voices
 *  with `localService === true`. A network voice (localService false or
 *  unknown) is never picked, and neither is a local voice in another
 *  language; none ⇒ undefined, and the automatic fallback does not speak. */
export function pickDeviceVoice<V extends { lang?: string; localService?: boolean }>(voices: readonly V[], lang?: string): V | undefined {
  const norm = (s: string | undefined) => (s ?? '').toLowerCase().replace('_', '-');
  const local = voices.filter((v) => v.localService === true);
  const want = norm(lang) || 'en';
  const exact = local.find((v) => norm(v.lang) === want);
  if (exact) return exact;
  const base = want.split('-')[0];
  return local.find((v) => norm(v.lang).split('-')[0] === base);
}

export function cancelBrowserTts(): void {
  // Fence FIRST, then cancel: a cancelled chain must never advance when the
  // engine fires onend for the utterance it just stopped.
  deviceVoiceGeneration++;
  try {
    if (typeof window !== 'undefined') window.speechSynthesis?.cancel();
  } catch { /* already gone */ }
}

/* ── Voice client capability report + silence reasons (ticket d6660cd9) ── */

/** Mirrors backend/src/modules/digby/voice-client-capability.ts (the server normalizes anyway). */
export type VoiceAudioContextState = 'running' | 'suspended' | 'interrupted' | 'closed' | 'unavailable' | 'unknown';

export interface VoiceClientCapabilityReport {
  speechSynthesis: boolean;
  voiceCount: number;
  localVoiceCount: number;
  englishVoiceCount: number;
  /** navigator.userActivation.hasBeenActive — null when the browser does not expose it. */
  userActivation: boolean | null;
  audioContextState: VoiceAudioContextState;
}

/**
 * Snapshot of what THIS browser can do for speech (ticket d6660cd9) — sent to
 * POST /digby/speech/client-status so get_instance_setup and
 * get_account_overview can answer "why can't you read out loud" factually
 * instead of generically.
 */
export function collectVoiceClientCapability(): VoiceClientCapabilityReport {
  if (typeof window === 'undefined') {
    return { speechSynthesis: false, voiceCount: 0, localVoiceCount: 0, englishVoiceCount: 0, userActivation: null, audioContextState: 'unavailable' };
  }
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  let voices: SpeechSynthesisVoice[] = [];
  try { voices = synth ? (synth.getVoices() || []) : []; } catch { voices = []; }
  const localVoiceCount = voices.filter((v) => (v as unknown as { localService?: boolean }).localService === true).length;
  const englishVoiceCount = voices.filter((v) => String(v.lang || '').toLowerCase().startsWith('en')).length;
  let userActivation: boolean | null = null;
  try {
    const ua = (navigator as unknown as { userActivation?: { hasBeenActive?: boolean } }).userActivation;
    if (ua && typeof ua.hasBeenActive === 'boolean') userActivation = ua.hasBeenActive;
  } catch { userActivation = null; }
  let audioContextState: VoiceAudioContextState;
  if (sharedContext) audioContextState = sharedContext.state as VoiceAudioContextState;
  else if (getAudioContextCtor()) audioContextState = 'unknown';
  else audioContextState = 'unavailable';
  return { speechSynthesis: !!synth, voiceCount: voices.length, localVoiceCount, englishVoiceCount, userActivation, audioContextState };
}

/** True when the browser's built-in voice can actually speak: speechSynthesis exists AND at least one voice is installed. */
export function browserTtsSpeakable(): boolean {
  if (!browserTtsAvailable()) return false;
  try { return (window.speechSynthesis.getVoices() || []).length > 0; } catch { return false; }
}

export interface ReadAloudSilenceOptions {
  /** The server TTS path failed / was refused — the fallback would be the browser voice. */
  serverTtsFailed?: boolean;
  /** The error name from play() (e.g. NotAllowedError = autoplay blocked). */
  playbackErrorName?: string;
}

export type ReadAloudSilenceReasonKey = Extract<
  MessageKey<'chat'>,
  | 'ttsSilenceBlocked'
  | 'ttsSilenceNeedTap'
  | 'ttsSilenceServerNoVoice'
  | 'ttsSilenceServerNoVoicesInstalled'
  | 'ttsSilenceNoVoices'
  | 'ttsSilenceMuted'
>;

/**
 * Catalog key for the short inline reason the chat UI shows under an answer
 * when read-aloud produced no sound (ticket d6660cd9). Returns an i18n key
 * from the `chat` namespace so callers render it in the user's active locale.
 */
export function readAloudSilenceReasonKey(
  cap: VoiceClientCapabilityReport,
  opts: ReadAloudSilenceOptions = {},
): ReadAloudSilenceReasonKey {
  if (opts.playbackErrorName === 'NotAllowedError' || cap.audioContextState === 'suspended' || cap.audioContextState === 'interrupted') {
    return 'ttsSilenceBlocked';
  }
  if (cap.userActivation === false) {
    return 'ttsSilenceNeedTap';
  }
  if (opts.serverTtsFailed) {
    if (!cap.speechSynthesis) return 'ttsSilenceServerNoVoice';
    if (cap.voiceCount === 0) return 'ttsSilenceServerNoVoicesInstalled';
  }
  if (cap.speechSynthesis && cap.voiceCount === 0) {
    return 'ttsSilenceNoVoices';
  }
  return 'ttsSilenceMuted';
}

/**
 * Default-locale (en-CA) helper resolving the inline read-aloud silence reason
 * from the `chat` catalog. Callers with a translator should prefer
 * `t(readAloudSilenceReasonKey(cap, opts))`.
 */
export function readAloudSilenceReason(cap: VoiceClientCapabilityReport, opts: ReadAloudSilenceOptions = {}): string {
  return enCaChat[readAloudSilenceReasonKey(cap, opts)];
}
