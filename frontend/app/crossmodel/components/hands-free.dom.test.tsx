// @vitest-environment jsdom
/**
 * CHAT-7 hands-free voice, RENDERED (jsdom, real React) with the browser's
 * audio stack mocked: getUserMedia, AudioContext + AudioWorklet, MediaRecorder,
 * HTMLAudioElement, and the voice API (transcribe + the read-aloud stream).
 * The hook runs its REAL adapters (openHandsFreeMic, createSegmentRecorder,
 * transcribeRecording) — frames are pushed through the mocked worklet port.
 *
 *  - the toggle: a real button, aria-pressed, a constant name, a tooltip; the
 *    mic is requested only when it is turned on, with echo cancellation;
 *  - an utterance becomes ONE transcription call and reaches the host's send
 *    callback; state is announced in the aria-live region;
 *  - off (toggle / Esc / chat switch / hidden tab) stops every mic track;
 *  - a reply that settles is read aloud through PlainMessageActions, and
 *    talking over it stops the audio (barge-in);
 *  - source pins: CodeSessionView sends the transcript through the SAME
 *    submit the composer's Enter uses.
 *  - HOME (owner 2026-11-19): the home composer's toggle, the first utterance
 *    reaching the page's normal first-send path, and the running session
 *    handed to the chat that send created (one getUserMedia, the track never
 *    stopped across the new chat's mount — StrictMode included); a later
 *    chat switch still turns it off.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act, StrictMode, type ReactElement } from 'react';
import { readFileSync } from 'fs';
import path from 'path';

const api = vi.hoisted(() => ({
  transcribe: vi.fn(async (..._args: unknown[]) => 'turn on the porch light'),
  ttsStream: vi.fn(),
}));
vi.mock('@/lib/api/crossmodel', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/api/crossmodel')>();
  return { ...orig, voiceApi: { ...orig.voiceApi, transcribe: api.transcribe, ttsStream: api.ttsStream } };
});
const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));
// Read aloud plays on the shared Web Audio layer (lib/speech-audio.ts) and can
// fall back to the device voice. Here every clip is a FakeAudio (resolved at
// call time — installAudioMocks sets it), the shared context needs no unlock,
// and the device voice is scripted per test.
const deviceVoice = vi.hoisted(() => ({
  available: false,
  done: null as null | (() => void),
  cancel: vi.fn(),
}));
vi.mock('@/lib/speech-audio', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/speech-audio')>();
  return {
    ...orig,
    unlockSpeechAudio: () => true,
    createAudioClip: (mimeType: string, b64: string) => new (globalThis as any).Audio(`data:${mimeType};base64,${b64}`),
    browserTtsAvailable: () => deviceVoice.available,
    speakWithBrowserTts: (_text: string, onDone: () => void) => { deviceVoice.done = onDone; return true; },
    cancelBrowserTts: deviceVoice.cancel,
  };
});

import {
  useHandsFree, HANDS_FREE_AUDIO_CONSTRAINTS, HANDS_FREE_HIDDEN_OFF_MS, HANDS_FREE_HANDOFF_TTL_MS,
  releaseParkedHandsFree, __parkedHandsFreeKeyForTests, type HandsFreeReply,
} from './use-hands-free';
import HandsFreeToggle, { HANDS_FREE_LABEL, HomeHandsFreeToggle, type HomeHandsFreeHandle } from './HandsFreeToggle';
import { PlainMessageActions } from './code-transcript';
import { __resetReadAloudBusForTests, getReadAloudPhase } from './read-aloud-bus';
import { dbToRms } from './hands-free-vad';

const VIEW = readFileSync(path.resolve(__dirname, 'CodeSessionView.tsx'), 'utf8');
const PAGE = readFileSync(path.resolve(__dirname, '..', 'page.tsx'), 'utf8');

/* ── Browser audio mocks ─────────────────────────────────────────────────── */

let tracks: Array<{ stop: ReturnType<typeof vi.fn>; onended: (() => void) | null }>;
let contexts: FakeAudioContext[];
let worklets: FakeWorkletNode[];
let recorders: FakeMediaRecorder[];
let audios: FakeAudio[];
let getUserMedia: ReturnType<typeof vi.fn>;

class FakeNode { connect = vi.fn(); disconnect = vi.fn(); }
class FakeAudioContext {
  state = 'running';
  destination = new FakeNode();
  audioWorklet = { addModule: vi.fn(async () => {}) };
  close = vi.fn(async () => { this.state = 'closed'; });
  resume = vi.fn(async () => {});
  constructor() { contexts.push(this); }
  createMediaStreamSource() { return new FakeNode(); }
  createGain() { return Object.assign(new FakeNode(), { gain: { value: 1 } }); }
  createAnalyser() { return Object.assign(new FakeNode(), { fftSize: 1024, getFloatTimeDomainData: vi.fn() }); }
}
class FakeWorkletNode extends FakeNode {
  port: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
  constructor(public ctx: unknown, public name: string) { super(); worklets.push(this); }
}
class FakeMediaRecorder {
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: unknown) { recorders.push(this); }
  start() { this.state = 'recording'; }
  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['voice-bytes'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}
class FakeAudio {
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(() => Promise.resolve());
  pause = vi.fn();
  constructor(public src: string) { audios.push(this); }
}

// jsdom's Blob has no arrayBuffer() (every target browser does) — read it the
// FileReader way so the real transcribeRecording path runs unchanged.
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as ArrayBuffer);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(this);
    });
  };
}

function installAudioMocks() {
  tracks = [];
  contexts = [];
  worklets = [];
  recorders = [];
  audios = [];
  getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn(), onended: null };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  const w = window as any;
  w.AudioContext = FakeAudioContext;
  w.MediaRecorder = FakeMediaRecorder;
  w.Audio = FakeAudio;
  (globalThis as any).AudioWorkletNode = FakeWorkletNode;
  (globalThis as any).Audio = FakeAudio;
  (globalThis as any).MediaRecorder = FakeMediaRecorder;
  URL.createObjectURL = vi.fn(() => 'blob:meter');
  URL.revokeObjectURL = vi.fn();
}

/* ── Harness: the hook + toggle, and the newest reply's action row ─────────── */

type HarnessProps = {
  replyRunning?: boolean;
  latestReply?: HandsFreeReply | null;
  resetKey?: string;
  available?: boolean;
  onTranscript: (text: string) => void;
};
function Harness(p: HarnessProps) {
  const hf = useHandsFree({
    available: p.available ?? true,
    resetKey: p.resetKey ?? 'chat-1',
    replyRunning: !!p.replyRunning,
    latestReply: p.latestReply ?? null,
    onTranscript: p.onTranscript,
    chatId: p.resetKey ?? 'chat-1',
  });
  return createElement('div', null,
    createElement(HandsFreeToggle, { handsFree: hf }),
    p.latestReply
      ? createElement(PlainMessageActions, {
          key: p.latestReply.id,
          content: p.latestReply.content,
          chatId: 'chat-1',
          autoReadToken: hf.autoRead?.id === p.latestReply.id ? hf.autoRead.token : undefined,
        })
      : null,
  );
}

let host: HTMLDivElement;
let root: Root;
let props: HarnessProps;
async function mount(p: HarnessProps) {
  props = p;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(Harness, p)); });
}
async function rerender(patch: Partial<HarnessProps>) {
  props = { ...props, ...patch };
  await act(async () => { root.render(createElement(Harness, props)); });
}
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const toggleBtn = () => q('[data-hands-free-toggle]') as HTMLButtonElement;
const live = () => q('[data-hands-free-live]')?.textContent ?? '';
const status = () => q('[data-hands-free-status]')?.textContent ?? null;
async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}
async function click(el: HTMLElement) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
}

/** Push `ms` of frames at `db` through the mocked AudioWorklet's port. */
let audioClock = 0;
async function frames(db: number, ms: number) {
  const node = worklets[worklets.length - 1];
  await act(async () => {
    for (let e = 0; e < ms; e += 20) {
      audioClock += 20;
      node.port.onmessage?.({ data: { rms: dbToRms(db), t: audioClock } });
    }
  });
  await settle();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installAudioMocks();
  __resetReadAloudBusForTests();
  api.transcribe.mockClear();
  api.ttsStream.mockReset();
  deviceVoice.available = false;
  deviceVoice.done = null;
  deviceVoice.cancel.mockClear();
  Object.values(toasts).forEach(f => f.mockClear());
  audioClock = 0;
  delete (window as any).__digbyDesktop;
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
  vi.useRealTimers();
  releaseParkedHandsFree();
});

describe('HandsFreeToggle — the switch', () => {
  it('is a real toggle button with a constant name and a tooltip; the mic is NOT requested until it is pressed', async () => {
    await mount({ onTranscript: vi.fn() });
    const btn = toggleBtn();
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.getAttribute('type')).toBe('button');
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.getAttribute('aria-label')).toBe(HANDS_FREE_LABEL);
    expect(btn.getAttribute('title')).toMatch(/Hands-free voice/);
    expect(q('[role="status"][aria-live="polite"]')).not.toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(0);
  });

  it('turning it on opens an echo-cancelled mic, shows "Listening" and announces it', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: HANDS_FREE_AUDIO_CONSTRAINTS });
    expect(HANDS_FREE_AUDIO_CONSTRAINTS).toMatchObject({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(contexts[0].audioWorklet.addModule).toHaveBeenCalledWith('blob:meter');
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');
    expect(toggleBtn().getAttribute('title')).toMatch(/Esc/);
    expect(status()).toBe('Listening');
    expect(live()).toBe('Hands-free on — listening');
  });

  it('pressing it again stops everything and releases the microphone', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    await click(toggleBtn());
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
    expect(status()).toBeNull();
    expect(live()).toBe('Hands-free off — microphone released');
  });

  it('Esc stops it too', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await settle();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
  });

  it('a chat switch (resetKey) turns it off and releases the mic', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    await rerender({ resetKey: 'chat-2' });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
  });

  it('a tab hidden for longer than the limit turns it off', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    vi.useFakeTimers();
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { vi.advanceTimersByTime(HANDS_FREE_HIDDEN_OFF_MS - 1000); });
    expect(tracks[0].stop).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledWith(expect.stringMatching(/background/));
    vis.mockRestore();
  });

  it('a denied permission toasts, announces, and leaves the switch off', async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/Microphone access denied/));
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
    expect(live()).toMatch(/Microphone access denied/);
    expect(contexts[0].close).toHaveBeenCalled();
  });

  it('losing availability mid-session (e.g. ghost mode turned on) stops it and releases the mic', async () => {
    await mount({ onTranscript: vi.fn() });
    await click(toggleBtn());
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');
    await rerender({ available: false });
    await settle();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toggleBtn()).toBeNull();
  });

  it('is not rendered where the host does not offer it, nor inside the desktop shell', async () => {
    await mount({ onTranscript: vi.fn(), available: false });
    expect(toggleBtn()).toBeNull();
    await act(async () => { root.unmount(); });
    host.remove();
    (window as any).__digbyDesktop = { platform: 'mac' };
    await mount({ onTranscript: vi.fn() });
    expect(toggleBtn()).toBeNull();
  });
});

describe('hands-free turn: utterance → transcription → the host’s send', () => {
  it('records only once speech starts, makes ONE transcription call when it ends, and hands the text to the host', async () => {
    const onTranscript = vi.fn();
    await mount({ onTranscript });
    await click(toggleBtn());
    await frames(-70, 1000);
    expect(recorders).toHaveLength(0); // silence: nothing recorded, nothing sent

    await frames(-22, 700);
    expect(recorders).toHaveLength(1);
    expect(recorders[0].state).toBe('recording');
    expect(status()).toBe('Hearing you');
    expect(live()).toBe('Hearing you');
    expect(api.transcribe).not.toHaveBeenCalled();

    await frames(-70, 1000);
    expect(api.transcribe).toHaveBeenCalledTimes(1);
    // The EXISTING transcription call: base64 clip, the recorder's type, a matching filename —
    // and (ghost mode, 2026-11-19) the chat it is for, so the server applies that chat's posture.
    expect(api.transcribe).toHaveBeenCalledWith(btoa('voice-bytes'), 'audio/webm', 'recording.webm', { chatId: 'chat-1' });
    expect(onTranscript).toHaveBeenCalledWith('turn on the porch light');
    expect(status()).toBe('Thinking');
    // The mic is still open for the next turn.
    expect(tracks[0].stop).not.toHaveBeenCalled();
  });

  it('a click never reaches the server', async () => {
    const onTranscript = vi.fn();
    await mount({ onTranscript });
    await click(toggleBtn());
    await frames(-70, 1000);
    await frames(-15, 60);
    await frames(-70, 1000);
    expect(api.transcribe).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
  });
});

describe('auto read-aloud and barge-in', () => {
  const OLD: HandsFreeReply = { id: 'm-1', content: 'An earlier answer.' };
  const NEW: HandsFreeReply = { id: 'm-2', content: 'Sunny tomorrow, with a light breeze.' };

  /** ttsStream mock: one chunk, then hold the stream open until aborted. */
  function ttsDeliversOneChunk() {
    api.ttsStream.mockImplementation(async (_text: string, _voice: unknown, onChunk: (c: any) => void, signal?: AbortSignal) => {
      onChunk({ index: 0, total: 1, mimeType: 'audio/wav', audio: 'UklGRg==' });
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
  }

  it('never re-reads the reply that was there when hands-free turned on; reads the next one once it settles', async () => {
    ttsDeliversOneChunk();
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    expect(api.ttsStream).not.toHaveBeenCalled();

    await rerender({ replyRunning: true });
    expect(status()).toBe('Thinking');
    await rerender({ replyRunning: false, latestReply: NEW });
    await settle();
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    expect(api.ttsStream.mock.calls[0][0]).toBe(NEW.content);
    expect(audios).toHaveLength(1);
    expect(audios[0].play).toHaveBeenCalled();
    expect(getReadAloudPhase()).toBe('speaking');
    expect(status()).toBe('Speaking');
    // The row shows its own speaking state (it is the row's Read aloud).
    expect(q('[aria-label="Stop reading"]')).not.toBeNull();

    // A re-render / remount of the same reply never reads it twice.
    await rerender({ latestReply: { ...NEW } });
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
  });

  it('talking over Digby stops the audio at once and captures the new utterance', async () => {
    ttsDeliversOneChunk();
    const onTranscript = vi.fn();
    await mount({ onTranscript, latestReply: OLD });
    await click(toggleBtn());
    await frames(-70, 1000);
    await rerender({ replyRunning: false, latestReply: NEW });
    await settle();
    expect(getReadAloudPhase()).toBe('speaking');

    // Digby's own (echo-cancelled) voice in the mic does not interrupt it.
    await frames(-42, 1500);
    expect(audios[0].pause).not.toHaveBeenCalled();

    // The user speaks: after the barge-in minimum, playback stops and the stream is aborted.
    await frames(-22, 500);
    expect(audios[0].pause).toHaveBeenCalled();
    expect(getReadAloudPhase()).toBe('idle');
    const signal = api.ttsStream.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(true);
    expect(status()).toBe('Hearing you');
    expect(toasts.error).not.toHaveBeenCalled(); // an intentional stop is not an error

    await frames(-70, 1000);
    expect(onTranscript).toHaveBeenCalledWith('turn on the porch light');
  });

  it('turning hands-free off also stops a reply that is being read', async () => {
    ttsDeliversOneChunk();
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    await rerender({ latestReply: NEW });
    await settle();
    expect(getReadAloudPhase()).toBe('speaking');
    await click(toggleBtn());
    expect(audios[0].pause).toHaveBeenCalled();
    expect(getReadAloudPhase()).toBe('idle');
  });

  it('a read that falls back to the device voice still counts as Digby speaking — barge-in stops it, no "isn’t available" notice', async () => {
    api.ttsStream.mockResolvedValue({ error: 'Text-to-speech is not configured' });
    deviceVoice.available = true;
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    await frames(-70, 1000);
    await rerender({ latestReply: NEW });
    await settle();
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    expect(deviceVoice.done).not.toBeNull(); // the device voice is reading
    expect(getReadAloudPhase()).toBe('speaking');
    expect(status()).toBe('Speaking');
    expect(live()).not.toMatch(/Read aloud isn’t available/);

    // Talking over it stops the device voice (its armed stop hook runs).
    deviceVoice.cancel.mockClear();
    await frames(-22, 500);
    expect(deviceVoice.cancel).toHaveBeenCalled();
    expect(getReadAloudPhase()).toBe('idle');
    expect(status()).toBe('Hearing you');
  });

  it('a device voice that finishes on its own ends the session (hands-free goes back to listening)', async () => {
    api.ttsStream.mockResolvedValue({ error: 'Text-to-speech is not configured' });
    deviceVoice.available = true;
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    await rerender({ latestReply: NEW });
    await settle();
    expect(getReadAloudPhase()).toBe('speaking');
    await act(async () => { deviceVoice.done?.(); });
    await settle();
    expect(getReadAloudPhase()).toBe('idle');
    expect(live()).not.toMatch(/Read aloud isn’t available/);
  });

  it('a reply with nothing speakable (code only) is skipped — not mistaken for a broken TTS', async () => {
    ttsDeliversOneChunk();
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    await rerender({ latestReply: { id: 'm-code', content: '```sh\nls -la\n```' } });
    await settle();
    expect(api.ttsStream).not.toHaveBeenCalled();
    await rerender({ latestReply: NEW });
    await settle();
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
  });

  it('when read aloud fails with no audio (no TTS seat), it says so once and stops asking', async () => {
    api.ttsStream.mockResolvedValue({ error: 'Text-to-speech is not configured' });
    await mount({ onTranscript: vi.fn(), latestReply: OLD });
    await click(toggleBtn());
    await rerender({ latestReply: NEW });
    await settle();
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    expect(live()).toMatch(/Read aloud isn’t available/);
    await rerender({ latestReply: { id: 'm-3', content: 'Another answer.' } });
    await settle();
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('true'); // still listening
  });
});

describe('CodeSessionView wiring (source pins)', () => {
  it('the transcript rides the composer’s own submit (the Enter path), never a side channel', () => {
    expect(VIEW).toContain('const submitComposer = (spoken?: string) => {');
    expect(VIEW).toContain('onSubmit={() => submitComposer()}');
    expect(VIEW).toContain('onTranscript: (text) => submitComposer(text),');
    // Inside submitComposer, the plain branch sends the spoken text via send().
    const fn = VIEW.slice(VIEW.indexOf('const submitComposer = (spoken?: string) => {'), VIEW.indexOf('const handsFreeLatestReply'));
    expect(fn).toContain('if (memberViewOnly) return; // 7acaa7ba: members watch; the owner runs');
    expect(fn).toContain('if (plain) void send(spoken);');
    expect(fn).toContain('void send(spoken);');
  });

  it('offered on signed-in plain chats only; off on a chat switch; the reply row reads itself', () => {
    expect(VIEW).toContain('available: !!plain && !plain.guest && !!chatId && !memberViewOnly && !plain.ghost,');
    expect(VIEW).toContain('resetKey: chatId,');
    expect(VIEW).toContain('replyRunning: live.running,');
    expect(VIEW).toContain('autoReadToken={handsFree.autoRead?.id === m.id ? handsFree.autoRead.token : undefined}');
    expect(VIEW).toContain('<HandsFreeToggle handsFree={handsFree} />');
    // Push-to-talk waits while hands-free owns the mic.
    // (the browser-support gate shares the same expression)
    expect(VIEW).toContain('disabled={voice.isTranscribing || !voice.voiceInputSupported || handsFree.active}');
  });
});

/* ── Home → the new chat (owner 2026-11-19: "hands free should work from home screen") ── */

/** The chat view's hook + toggle + newest reply row — CodeSessionView's wiring. */
function ChatView(p: { chatId: string; replyRunning?: boolean; latestReply?: HandsFreeReply | null; onTranscript: (text: string) => void }) {
  const hf = useHandsFree({
    available: true,
    resetKey: p.chatId,
    replyRunning: !!p.replyRunning,
    latestReply: p.latestReply ?? null,
    onTranscript: p.onTranscript,
  });
  return createElement('div', { 'data-view': p.chatId },
    createElement(HandsFreeToggle, { handsFree: hf }),
    p.latestReply
      ? createElement(PlainMessageActions, {
          key: p.latestReply.id,
          content: p.latestReply.content,
          chatId: p.chatId,
          autoReadToken: hf.autoRead?.id === p.latestReply.id ? hf.autoRead.token : undefined,
        })
      : null,
  );
}

type FlowProps = {
  /** null = HOME; otherwise that chat's view is mounted, keyed per chat (the page's CodeSessionView key). */
  openChat: string | null;
  /** false = the home ghost toggle is armed. */
  homeAvailable?: boolean;
  replyRunning?: boolean;
  latestReply?: HandsFreeReply | null;
  /** The page's normal first-send path (handleSendMessage). */
  onHomeSpoken: (text: string) => void;
  /** The chat view's submitComposer. */
  onChatTranscript: (text: string) => void;
};
const homeHandle: { current: HomeHandsFreeHandle | null } = { current: null };
function Flow(p: FlowProps) {
  if (p.openChat) {
    return createElement(ChatView, {
      key: p.openChat, chatId: p.openChat, replyRunning: p.replyRunning, latestReply: p.latestReply, onTranscript: p.onChatTranscript,
    });
  }
  return createElement('div', { 'data-home': '' },
    createElement(HomeHandsFreeToggle, { handoffRef: homeHandle, available: p.homeAvailable ?? true, onTranscript: p.onHomeSpoken }));
}

let flowProps: FlowProps;
let strict = false;
const flowTree = (): ReactElement => (strict
  ? createElement(StrictMode, null, createElement(Flow, flowProps))
  : createElement(Flow, flowProps));
async function mountFlow(p: Partial<FlowProps> = {}, opts: { strict?: boolean } = {}) {
  strict = !!opts.strict;
  flowProps = { openChat: null, onHomeSpoken: vi.fn(), onChatTranscript: vi.fn(), ...p };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(flowTree()); });
}
async function rerenderFlow(patch: Partial<FlowProps>) {
  flowProps = { ...flowProps, ...patch };
  await act(async () => { root.render(flowTree()); });
  await settle();
}
/** What page.tsx does once POST /chats resolves: hand the session off and open
 *  the new chat — one batch (handOff sits beside setCodeChatId). */
async function createChatFromHome(chatId: string, backlog: string[] = []) {
  let handedOff = false;
  await act(async () => {
    handedOff = homeHandle.current?.handOff(chatId, backlog) ?? false;
    flowProps = { ...flowProps, openChat: chatId };
    root.render(flowTree());
  });
  await settle();
  return handedOff;
}
async function speak() {
  await frames(-70, 1000);
  await frames(-22, 700);
  await frames(-70, 1000);
}

describe('hands-free on the HOME screen', () => {
  it('renders on home for an eligible user, and not while the home ghost toggle is armed', async () => {
    await mountFlow();
    expect(q('[data-home] [data-hands-free-toggle]')).not.toBeNull();
    expect(toggleBtn().getAttribute('aria-label')).toBe(HANDS_FREE_LABEL);
    expect(getUserMedia).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
    host.remove();
    await mountFlow({ homeAvailable: false });
    expect(toggleBtn()).toBeNull();
  });

  it('arming the ghost toggle mid-session stops it and releases the mic', async () => {
    await mountFlow();
    await click(toggleBtn());
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');
    await rerenderFlow({ homeAvailable: false });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toggleBtn()).toBeNull();
  });

  it('turning it off on home releases the mic; Esc does too; nothing is handed off then', async () => {
    await mountFlow();
    await click(toggleBtn());
    await click(toggleBtn());
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();
    expect(live()).toBe('Hands-free off — microphone released');

    await click(toggleBtn());
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await settle();
    expect(tracks[1].stop).toHaveBeenCalled();

    // Off: the create path's handOff is a no-op, and the new chat starts off.
    expect(await createChatFromHome('chat-new')).toBe(false);
    expect(__parkedHandsFreeKeyForTests()).toBeNull();
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('a tab hidden on home for longer than the limit turns it off', async () => {
    await mountFlow();
    await click(toggleBtn());
    vi.useFakeTimers();
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { vi.advanceTimersByTime(HANDS_FREE_HIDDEN_OFF_MS + 1000); });
    expect(tracks[0].stop).toHaveBeenCalled();
    vis.mockRestore();
  });

  it('leaving home for an existing chat (no first send) turns it off and releases the mic', async () => {
    await mountFlow();
    await click(toggleBtn());
    await rerenderFlow({ openChat: 'chat-old' });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
  });

  describe.each([
    ['', false],
    [' (StrictMode)', true],
  ])('the first utterance creates the chat and hands-free carries into it%s', (_label, strictMode) => {
    const NEW: HandsFreeReply = { id: 'm-1', content: 'Sunny tomorrow, with a light breeze.' };

    function ttsDeliversOneChunk() {
      api.ttsStream.mockImplementation(async (_text: string, _voice: unknown, onChunk: (c: any) => void, signal?: AbortSignal) => {
        onChunk({ index: 0, total: 1, mimeType: 'audio/wav', audio: 'UklGRg==' });
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      });
    }

    it('the transcript takes the normal first-send path; the SAME mic stays open into the new chat; replies are read and barge-in works', async () => {
      ttsDeliversOneChunk();
      await mountFlow({}, { strict: strictMode });
      await click(toggleBtn());
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      await speak();
      expect(api.transcribe).toHaveBeenCalledTimes(1);
      expect(flowProps.onHomeSpoken).toHaveBeenCalledTimes(1);
      expect(flowProps.onHomeSpoken).toHaveBeenCalledWith('turn on the porch light');
      expect(status()).toBe('Thinking');

      // POST /chats resolved: the page hands off and opens the chat.
      expect(await createChatFromHome('chat-new')).toBe(true);
      expect(q('[data-home]')).toBeNull();
      expect(q('[data-view="chat-new"] [data-hands-free-toggle]')).not.toBeNull();
      expect(__parkedHandsFreeKeyForTests()).toBeNull(); // adopted
      // One permission prompt, one mic — never stopped across the new chat's mount.
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].stop).not.toHaveBeenCalled();
      expect(contexts).toHaveLength(1);
      expect(contexts[0].close).not.toHaveBeenCalled();
      expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');
      expect(status()).toBe('Thinking'); // the first message is on its way

      // The first answer runs, settles, and is read aloud in the new chat.
      await rerenderFlow({ replyRunning: true });
      await rerenderFlow({ replyRunning: false, latestReply: NEW });
      expect(api.ttsStream).toHaveBeenCalledTimes(1);
      expect(api.ttsStream.mock.calls[0][0]).toBe(NEW.content);
      expect(getReadAloudPhase()).toBe('speaking');
      expect(status()).toBe('Speaking');

      // Barge-in: talking over it stops the audio; the next utterance goes to THIS chat.
      await frames(-22, 500);
      expect(audios[0].pause).toHaveBeenCalled();
      expect(getReadAloudPhase()).toBe('idle');
      await frames(-70, 1000);
      expect(flowProps.onChatTranscript).toHaveBeenCalledWith('turn on the porch light');
      expect(flowProps.onHomeSpoken).toHaveBeenCalledTimes(1);
      expect(tracks[0].stop).not.toHaveBeenCalled();
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    });

    it('a later switch to another existing chat turns it off and stops the track', async () => {
      await mountFlow({}, { strict: strictMode });
      await click(toggleBtn());
      await speak();
      await createChatFromHome('chat-new');
      expect(tracks[0].stop).not.toHaveBeenCalled();
      expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');

      await rerenderFlow({ openChat: 'chat-old' });
      expect(tracks[0].stop).toHaveBeenCalled();
      expect(contexts[0].close).toHaveBeenCalled();
      expect(q('[data-view="chat-old"]')).not.toBeNull();
      expect(toggleBtn().getAttribute('aria-pressed')).toBe('false');
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    });
  });

  it('what is said before the new chat’s first answer runs waits, then queues behind it in order', async () => {
    await mountFlow();
    await click(toggleBtn());
    await speak();
    // Said while POST /chats was in flight: the page's backlog rides the handoff.
    await createChatFromHome('chat-new', ['and the kitchen light']);
    // Said after the chat opened, before its first answer started.
    await speak();
    expect(api.transcribe).toHaveBeenCalledTimes(2);
    expect(flowProps.onChatTranscript).not.toHaveBeenCalled();

    await rerenderFlow({ replyRunning: true });
    expect(flowProps.onChatTranscript).toHaveBeenCalledTimes(2);
    expect(flowProps.onChatTranscript).toHaveBeenNthCalledWith(1, 'and the kitchen light');
    expect(flowProps.onChatTranscript).toHaveBeenNthCalledWith(2, 'turn on the porch light');
    expect(flowProps.onHomeSpoken).toHaveBeenCalledTimes(1);
  });

  it('a handed-off session that no chat adopts is released', async () => {
    await mountFlow();
    await click(toggleBtn());
    vi.useFakeTimers();
    await act(async () => {
      homeHandle.current?.handOff('chat-new');
      flowProps = { ...flowProps, openChat: 'chat-elsewhere' };
      root.render(flowTree());
    });
    expect(__parkedHandsFreeKeyForTests()).toBe('chat-new');
    expect(tracks[0].stop).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(HANDS_FREE_HANDOFF_TTL_MS + 1); });
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(__parkedHandsFreeKeyForTests()).toBeNull();
  });
});

describe('page.tsx home wiring (source pins)', () => {
  it('the toggle sits on the home composer for signed-in users, not while ghost is armed; push-to-talk waits while it is on', () => {
    expect(PAGE).toContain('{user && (\n                    <HomeHandsFreeToggle');
    expect(PAGE).toContain('handoffRef={homeHandsFreeRef}');
    expect(PAGE).toContain('available={!newChatGhost}');
    expect(PAGE).toContain('onTranscript={handleHomeSpoken}');
    // (the browser-support gate shares the same expression)
    expect(PAGE).toContain('disabled={isTranscribing || !voiceInputSupported || homeHandsFreeActive}');
  });

  it('an utterance takes the normal first-send path; the create hands the session to the new chat in the same batch', () => {
    expect(PAGE).toContain('void handleSendMessage(null, text, undefined, { spoken: true });');
    const inner = PAGE.slice(PAGE.indexOf('const handleSendMessageInner = useCallback('), PAGE.indexOf('const handleSendMessage = useCallback('));
    const opened = inner.indexOf('setCodeChatId(newChatId);');
    const handOff = inner.indexOf('homeHandsFreeRef.current?.handOff(newChatId, homeSpokenBacklogRef.current.splice(0));');
    const initial = inner.indexOf('setCodeInitialMessage(messageText);');
    expect(opened).toBeGreaterThan(-1);
    expect(handOff).toBeGreaterThan(opened);
    expect(initial).toBeGreaterThan(handOff);
    // No await between opening the chat and the handoff: one batch.
    expect(inner.slice(opened, handOff)).not.toContain('await ');
  });
});
