// @vitest-environment jsdom
/**
 * Speech in a ghost chat (2026-11-19, docs/GHOST_MODE.md), RENDERED (jsdom,
 * real React). GHOST_MODE.md promises that no part of a ghost conversation
 * routes through a model the admin did not designate — yet the mic and Read
 * aloud called the instance's normal speech seats (DashScope by default), and
 * in Chrome/Edge the mic streamed audio to the BROWSER VENDOR (Web Speech).
 *
 *  - Read aloud (PlainMessageActions): in a ghost chat it is aria-disabled
 *    (never `disabled` — the tooltip is the reason) with the ghost tooltip,
 *    and a click makes NO speech call; with the server's self-hosted flag it
 *    works and names its chat; a non-ghost row is unchanged.
 *  - The mic (useVoiceComposer + the hosts' button wiring): the same gate;
 *    with the flag it records through the server's seat only — Web Speech is
 *    NEVER constructed in a ghost chat; a non-ghost chat still uses it.
 *  - useGhostSpeech: fail-closed, guests never ask, non-ghost never fetches.
 *  - Source pins: both composer hosts wire aria-disabled + the tooltip, and
 *    the plain transcript hands every Read aloud row the ghost posture.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act, useRef } from 'react';
import { readFileSync } from 'fs';
import path from 'path';

const api = vi.hoisted(() => ({
  transcribe: vi.fn(async (..._args: unknown[]) => 'private words'),
  ttsStream: vi.fn(),
  ghostSpeechStatus: vi.fn(),
}));
vi.mock('@/lib/api/crossmodel', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/api/crossmodel')>();
  return {
    ...orig,
    voiceApi: { ...orig.voiceApi, transcribe: api.transcribe, ttsStream: api.ttsStream, ghostSpeechStatus: api.ghostSpeechStatus },
  };
});
const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

import { PlainMessageActions } from './code-transcript';
import { useVoiceComposer, voiceGhostBlocked, type VoiceComposerSpeech } from './use-voice-composer';
import { useGhostSpeech, __resetGhostSpeechStatusForTests } from './use-ghost-speech';
import { __resetReadAloudBusForTests } from './read-aloud-bus';
import { GHOST_MIC_TOOLTIP, GHOST_READ_ALOUD_TOOLTIP } from '@/lib/ghost-mode';
import { speechScopeBody, type GhostSpeechStatus } from '@/lib/api/crossmodel';

const VIEW = readFileSync(path.resolve(__dirname, 'CodeSessionView.tsx'), 'utf8');
const PAGE = readFileSync(path.resolve(__dirname, '../page.tsx'), 'utf8');

/* ── Browser speech mocks ────────────────────────────────────────────────── */

let recognitions: FakeRecognition[];
let recorders: FakeMediaRecorder[];
let getUserMedia: ReturnType<typeof vi.fn>;

class FakeRecognition {
  continuous = false; interimResults = false; lang = '';
  onresult: unknown = null; onend: (() => void) | null = null; onerror: unknown = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn(() => { this.onend?.(); });
  constructor() { recognitions.push(this); }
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
    void this.onstop?.();
  }
}
// jsdom's Blob has no arrayBuffer() (every target browser does).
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

function installSpeechMocks({ webSpeech = true }: { webSpeech?: boolean } = {}) {
  recognitions = [];
  recorders = [];
  getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn() };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  const w = window as any;
  w.MediaRecorder = FakeMediaRecorder;
  (globalThis as any).MediaRecorder = FakeMediaRecorder;
  if (webSpeech) w.SpeechRecognition = FakeRecognition;
  else delete w.SpeechRecognition;
  delete w.webkitSpeechRecognition;
}

/* ── Mount helpers ───────────────────────────────────────────────────────── */

let host: HTMLDivElement;
let root: Root;
async function mount(el: ReturnType<typeof createElement>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(el); });
}
async function rerender(el: ReturnType<typeof createElement>) {
  await act(async () => { root.render(el); });
}
async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
}
const readAloudBtn = () => host.querySelector('button[aria-label="Read aloud"], button[aria-label="Stop reading"]') as HTMLButtonElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installSpeechMocks();
  __resetReadAloudBusForTests();
  __resetGhostSpeechStatusForTests();
  api.transcribe.mockClear();
  api.ttsStream.mockReset();
  api.ghostSpeechStatus.mockReset();
  Object.values(toasts).forEach((f) => f.mockClear());
  delete (window as any).__digbyDesktop;
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  host?.remove();
});

/* ── Read aloud ──────────────────────────────────────────────────────────── */

const row = (over: Record<string, unknown> = {}) =>
  createElement(PlainMessageActions, { content: 'The answer is 42.', chatId: 'chat-1', ...over });

describe('Read aloud in a ghost chat', () => {
  it('is aria-disabled with the ghost tooltip (never `disabled`), and a click makes no speech call', async () => {
    await mount(row({ ghost: true }));
    const btn = readAloudBtn();
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.hasAttribute('disabled')).toBe(false); // the tooltip must still show
    expect(btn.getAttribute('title')).toBe(GHOST_READ_ALOUD_TOOLTIP);
    expect(GHOST_READ_ALOUD_TOOLTIP).toContain('speech in a ghost chat would leave the private endpoint');
    await click(btn);
    expect(api.ttsStream).not.toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledWith(GHOST_READ_ALOUD_TOOLTIP);
  });

  it('an explicit ghostReadAloudAllowed=false is the same block', async () => {
    await mount(row({ ghost: true, ghostReadAloudAllowed: false }));
    expect(readAloudBtn().getAttribute('aria-disabled')).toBe('true');
  });

  it('with the server\'s self-hosted flag it works — and names its ghost chat so the server re-checks', async () => {
    api.ttsStream.mockImplementation(() => new Promise(() => {}));
    await mount(row({ ghost: true, ghostReadAloudAllowed: true }));
    const btn = readAloudBtn();
    expect(btn.hasAttribute('aria-disabled')).toBe(false);
    expect(btn.getAttribute('title')).toBe('Read aloud');
    await click(btn);
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    const args = api.ttsStream.mock.calls[0];
    expect(args[0]).toBe('The answer is 42.');
    expect(args[4]).toEqual({ chatId: 'chat-1', ghost: true });
    expect((args[3] as AbortSignal).aborted).toBe(false); // a ghost-scoped reading keeps playing
  });

  it('a non-ghost row is unchanged (enabled, plain tooltip) and names its chat', async () => {
    api.ttsStream.mockImplementation(() => new Promise(() => {}));
    await mount(row());
    const btn = readAloudBtn();
    expect(btn.hasAttribute('aria-disabled')).toBe(false);
    expect(btn.getAttribute('title')).toBe('Read aloud');
    await click(btn);
    expect(api.ttsStream).toHaveBeenCalledTimes(1);
    expect(api.ttsStream.mock.calls[0][4]).toEqual({ chatId: 'chat-1', ghost: false });
  });

  it('turning ghost on while it reads stops it at once (the stream is aborted)', async () => {
    api.ttsStream.mockImplementation(() => new Promise(() => {}));
    await mount(row());
    await click(readAloudBtn());
    const signal = api.ttsStream.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await rerender(row({ ghost: true }));
    expect(signal.aborted).toBe(true);
    expect(readAloudBtn().getAttribute('aria-disabled')).toBe('true');
  });

  it('…even on a self-hosted seat: that request was made for a normal chat (it may fall back to a hosted voice)', async () => {
    api.ttsStream.mockImplementation(() => new Promise(() => {}));
    await mount(row({ ghostReadAloudAllowed: true }));
    await click(readAloudBtn());
    const signal = api.ttsStream.mock.calls[0][3] as AbortSignal;
    await rerender(row({ ghost: true, ghostReadAloudAllowed: true }));
    expect(signal.aborted).toBe(true);
    expect(readAloudBtn().hasAttribute('aria-disabled')).toBe(false); // and it may be pressed again, ghost-scoped
  });

  it('a server refusal (409 GHOST_SPEECH_REFUSED) explains itself instead of the generic failure', async () => {
    api.ttsStream.mockResolvedValue({ error: 'refused', code: 'GHOST_SPEECH_REFUSED' });
    await mount(row({ ghost: true, ghostReadAloudAllowed: true }));
    await click(readAloudBtn());
    expect(toasts.error).toHaveBeenCalledWith(GHOST_READ_ALOUD_TOOLTIP);
  });

  describe('the device-voice fallback is never used for a ghost read', () => {
    let speak: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      speak = vi.fn();
      // An ON-DEVICE voice exists: the ghost refusals below hold even when
      // the fallback could speak privately.
      (window as any).speechSynthesis = { speak, cancel: vi.fn(), getVoices: () => [{ lang: 'en-US', localService: true }] };
      (globalThis as any).SpeechSynthesisUtterance = class { constructor(public text: string) {} };
    });
    afterEach(() => {
      delete (window as any).speechSynthesis;
      delete (globalThis as any).SpeechSynthesisUtterance;
    });

    it('a ghost read whose seat fails says so — it never hands the answer to the browser’s speech engine', async () => {
      api.ttsStream.mockResolvedValue({ error: 'Text-to-speech failed' });
      await mount(row({ ghost: true, ghostReadAloudAllowed: true }));
      await click(readAloudBtn());
      expect(api.ttsStream).toHaveBeenCalledTimes(1);
      // The in-gesture prime may speak an EMPTY utterance; no answer text is ever spoken.
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '')).toHaveLength(0);
      expect(toasts.info).not.toHaveBeenCalledWith(expect.stringMatching(/built-in voice/), expect.anything());
      expect(toasts.error).toHaveBeenCalled();
    });

    it('a ghost refusal on a non-ghost-looking row (the server read the chat row) never falls back either', async () => {
      api.ttsStream.mockResolvedValue({ error: 'refused', code: 'GHOST_SPEECH_REFUSED' });
      await mount(row());
      await click(readAloudBtn());
      expect(toasts.error).toHaveBeenCalledWith(GHOST_READ_ALOUD_TOOLTIP);
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '')).toHaveLength(0);
    });

    it('a non-ghost read still falls back to the device voice', async () => {
      api.ttsStream.mockResolvedValue({ error: 'Text-to-speech failed' });
      await mount(row());
      await click(readAloudBtn());
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '').length).toBeGreaterThan(0);
      expect(toasts.info).toHaveBeenCalledWith(
        'Text-to-speech failed. Please try again. Using your device’s built-in voice instead.',
        expect.objectContaining({ action: expect.objectContaining({ label: 'Retry' }) }),
      );
    });

    it('a signed-out read on an engine whose voice list loads LATE (Chrome) still falls back — it waits for voiceschanged', async () => {
      // getVoices() is [] until the engine fires voiceschanged — the first
      // automatic fallback of a page session used to find no voice and stay silent.
      const synth = (window as any).speechSynthesis;
      let voices: unknown[] = [];
      const listeners = new Set<() => void>();
      synth.getVoices = () => voices;
      synth.addEventListener = (ev: string, fn: () => void) => { if (ev === 'voiceschanged') listeners.add(fn); };
      synth.removeEventListener = (ev: string, fn: () => void) => { if (ev === 'voiceschanged') listeners.delete(fn); };
      api.ttsStream.mockResolvedValue({ error: 'No token provided' });
      await mount(row());
      await click(readAloudBtn());
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '')).toHaveLength(0); // still waiting
      expect(listeners.size).toBe(1);
      await act(async () => {
        voices = [{ lang: 'en-US', localService: true }];
        for (const fn of [...listeners]) fn();
      });
      await settle();
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '').length).toBeGreaterThan(0);
      expect(listeners.size).toBe(0);
      expect(toasts.info).toHaveBeenCalledWith(
        expect.stringMatching(/^Sign in to use Digby voices for read aloud[\s\S]*Using your device’s built-in voice instead\.$/),
        expect.objectContaining({ action: expect.objectContaining({ label: 'Retry' }) }),
      );
      expect(toasts.error).not.toHaveBeenCalled();
    });

    it('PRIVACY: with only network voices, a signed-out read never hands the answer to the speech engine — it says why', async () => {
      // Cloud voices (localService false) synthesize on the browser vendor's servers.
      (window as any).speechSynthesis.getVoices = () => [{ lang: 'en-US', localService: false }];
      api.ttsStream.mockResolvedValue({ error: 'No token provided' });
      await mount(row());
      await click(readAloudBtn());
      expect(speak.mock.calls.filter(([u]) => String(u?.text ?? '').trim() !== '')).toHaveLength(0);
      expect(toasts.info).not.toHaveBeenCalledWith(expect.stringMatching(/built-in voice/), expect.anything());
      // The cause, without the device-voice offer a second tap could not honour.
      expect(toasts.error).toHaveBeenCalledWith(
        'Sign in to use Digby voices for read aloud.',
        expect.objectContaining({ action: expect.objectContaining({ label: 'Retry' }) }),
      );
    });
  });

  it('a hands-free auto-read token never reads a blocked ghost row', async () => {
    await mount(row({ ghost: true, autoReadToken: 7 }));
    await settle();
    expect(api.ttsStream).not.toHaveBeenCalled();
  });
});

/* ── The mic ─────────────────────────────────────────────────────────────── */

let composerValue = '';
/** The hook + a mic button wired EXACTLY like the two composer hosts (source-pinned below). */
function MicHarness({ speech }: { speech?: VoiceComposerSpeech }) {
  const composerRef = useRef<any>({
    getValue: () => composerValue,
    setValue: (v: string) => { composerValue = v; },
    clear: () => { composerValue = ''; },
    focus: () => {},
  });
  const voice = useVoiceComposer({ composerRef, speech });
  return createElement('button', {
    type: 'button',
    'data-mic': '',
    onClick: voice.toggleRecording,
    'aria-disabled': voice.ghostBlocked || undefined,
    title: voice.ghostBlocked ? GHOST_MIC_TOOLTIP : voice.isTranscribing ? 'Transcribing…' : voice.isRecording ? 'Stop recording' : 'Voice input',
    'aria-label': voice.isTranscribing ? 'Transcribing' : voice.isRecording ? 'Stop recording' : 'Voice input',
  });
}
const mic = () => host.querySelector('[data-mic]') as HTMLButtonElement;

describe('the mic in a ghost chat', () => {
  beforeEach(() => { composerValue = ''; });

  it('is aria-disabled with the ghost tooltip and records nothing — no Web Speech, no mic, no transcription', async () => {
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: true } }));
    expect(mic().getAttribute('aria-disabled')).toBe('true');
    expect(mic().hasAttribute('disabled')).toBe(false);
    expect(mic().getAttribute('title')).toBe(GHOST_MIC_TOOLTIP);
    expect(GHOST_MIC_TOOLTIP).toContain('speech in a ghost chat would leave the private endpoint');
    await click(mic());
    expect(recognitions).toHaveLength(0);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(api.transcribe).not.toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledWith(GHOST_MIC_TOOLTIP);
  });

  it('with the self-hosted flag it records through the SERVER seat only — Web Speech is never started', async () => {
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: true, ghostAllowed: true } }));
    expect(mic().hasAttribute('aria-disabled')).toBe(false);
    expect(mic().getAttribute('title')).toBe('Voice input');
    await click(mic()); // start
    expect(recognitions).toHaveLength(0); // Chrome/Edge's recognizer exists, and is NOT used
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(recorders).toHaveLength(1);
    await click(mic()); // stop → transcribe
    expect(api.transcribe).toHaveBeenCalledTimes(1);
    expect(api.transcribe).toHaveBeenCalledWith(btoa('voice-bytes'), 'audio/webm', 'recording.webm', { chatId: 'chat-1', ghost: true });
    expect(composerValue).toBe('private words');
  });

  it('a non-ghost chat is unchanged: Chrome/Edge dictate with Web Speech, no recording upload', async () => {
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: false } }));
    expect(mic().hasAttribute('aria-disabled')).toBe(false);
    await click(mic());
    expect(recognitions).toHaveLength(1);
    expect(recognitions[0].start).toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('a non-ghost chat in a browser without Web Speech uploads with its chat id (the server applies the posture)', async () => {
    installSpeechMocks({ webSpeech: false });
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1' } }));
    await click(mic());
    await click(mic());
    expect(api.transcribe).toHaveBeenCalledWith(btoa('voice-bytes'), 'audio/webm', 'recording.webm', { chatId: 'chat-1', ghost: false });
  });

  it('turning ghost on mid-dictation aborts the browser recognizer at once', async () => {
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: false } }));
    await click(mic());
    expect(recognitions).toHaveLength(1);
    await rerender(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: true, ghostAllowed: true } }));
    expect(recognitions[0].abort).toHaveBeenCalled();
    expect(mic().getAttribute('aria-label')).toBe('Voice input'); // no longer recording
  });

  it('the home composer armed for a ghost chat (no chat yet) asks for the ghost posture itself', async () => {
    await mount(createElement(MicHarness, { speech: { ghost: true, ghostAllowed: true } }));
    await click(mic());
    await click(mic());
    expect(api.transcribe).toHaveBeenCalledWith(btoa('voice-bytes'), 'audio/webm', 'recording.webm', { chatId: null, ghost: true });
  });

  it('a server refusal (409 GHOST_SPEECH_REFUSED) explains itself instead of the generic failure', async () => {
    api.transcribe.mockRejectedValueOnce({ response: { status: 409, data: { code: 'GHOST_SPEECH_REFUSED' } } });
    await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: true, ghostAllowed: true } }));
    await click(mic());
    await click(mic());
    expect(toasts.error).toHaveBeenCalledWith(GHOST_MIC_TOOLTIP);
  });

  it('the desktop shell never dictates a ghost chat (its native recognizer is not the private endpoint)', async () => {
    const posted: unknown[] = [];
    (window as any).__digbyDesktop = { canDictate: true };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: (m: unknown) => posted.push(m) } } };
    try {
      expect(voiceGhostBlocked({ ghost: true, ghostAllowed: true }, true)).toBe(true);
      await mount(createElement(MicHarness, { speech: { chatId: 'chat-1', ghost: true, ghostAllowed: true } }));
      expect(mic().getAttribute('aria-disabled')).toBe('true');
      await click(mic());
      expect(posted).toEqual([]);
    } finally {
      delete (window as any).webkit;
    }
  });

  it('voiceGhostBlocked: only a ghost conversation is ever blocked', () => {
    expect(voiceGhostBlocked(undefined, false)).toBe(false);
    expect(voiceGhostBlocked({ ghost: false }, true)).toBe(false);
    expect(voiceGhostBlocked({ ghost: true }, false)).toBe(true);
    expect(voiceGhostBlocked({ ghost: true, ghostAllowed: true }, false)).toBe(false);
  });
});

/* ── The status read ─────────────────────────────────────────────────────── */

let seen: GhostSpeechStatus | null = null;
function StatusProbe({ ghost, signedIn }: { ghost: boolean; signedIn: boolean }) {
  seen = useGhostSpeech(ghost, signedIn);
  return null;
}

describe('useGhostSpeech — fail-closed, asked only in a signed-in ghost chat', () => {
  it('outside ghost mode nothing is fetched and speech is open', async () => {
    await mount(createElement(StatusProbe, { ghost: false, signedIn: true }));
    await settle();
    expect(api.ghostSpeechStatus).not.toHaveBeenCalled();
    expect(seen).toEqual({ asrSelfHosted: true, ttsSelfHosted: true });
  });

  it('a guest ghost conversation never asks (the speech routes are signed-in only) and stays closed', async () => {
    await mount(createElement(StatusProbe, { ghost: true, signedIn: false }));
    await settle();
    expect(api.ghostSpeechStatus).not.toHaveBeenCalled();
    expect(seen).toEqual({ asrSelfHosted: false, ttsSelfHosted: false });
  });

  it('a signed-in ghost chat is closed until the server answers, then follows it', async () => {
    let answer!: (s: GhostSpeechStatus) => void;
    api.ghostSpeechStatus.mockReturnValue(new Promise((r) => { answer = r; }));
    await mount(createElement(StatusProbe, { ghost: true, signedIn: true }));
    expect(seen).toEqual({ asrSelfHosted: false, ttsSelfHosted: false });
    await act(async () => { answer({ asrSelfHosted: true, ttsSelfHosted: false }); });
    await settle();
    expect(seen).toEqual({ asrSelfHosted: true, ttsSelfHosted: false });
    expect(api.ghostSpeechStatus).toHaveBeenCalledTimes(1);
  });

  it('an unreadable status is closed (and not cached — the next mount asks again)', async () => {
    api.ghostSpeechStatus.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ asrSelfHosted: true, ttsSelfHosted: true });
    await mount(createElement(StatusProbe, { ghost: true, signedIn: true }));
    await settle();
    expect(seen).toEqual({ asrSelfHosted: false, ttsSelfHosted: false });
    await act(async () => { root.unmount(); });
    await mount(createElement(StatusProbe, { ghost: true, signedIn: true }));
    await settle();
    expect(seen).toEqual({ asrSelfHosted: true, ttsSelfHosted: true });
  });
});

/* ── Wire shape + host wiring (source pins) ──────────────────────────────── */

describe('speech requests name their chat; both composer hosts render the gate', () => {
  it('speechScopeBody adds only what it knows (no chat id, no ghost key otherwise)', () => {
    expect(speechScopeBody()).toEqual({});
    expect(speechScopeBody({ chatId: null, ghost: false })).toEqual({});
    expect(speechScopeBody({ chatId: 'chat-1', ghost: false })).toEqual({ chatId: 'chat-1' });
    expect(speechScopeBody({ ghost: true })).toEqual({ ghost: true });
  });

  it('the chat view: mic aria-disabled + ghost tooltip, Read aloud rows get the posture, every call names the chat', () => {
    expect(VIEW).toContain('const ghostSpeech = useGhostSpeech(!!plain?.ghost, !!plain && !plain.guest);');
    expect(VIEW).toContain('useVoiceComposer({ composerRef, speech: { chatId, ghost: !!plain?.ghost, ghostAllowed: ghostSpeech.asrSelfHosted } })');
    expect(VIEW).toContain('aria-disabled={voice.ghostBlocked || undefined}');
    // The browser-support reason (a composer-catalog key) comes first.
    expect(VIEW).toContain("title={!voice.voiceInputSupported ? tComposer('voiceInputUnsupported') : voice.ghostBlocked ? GHOST_MIC_TOOLTIP :");
    expect(VIEW).not.toMatch(/(?<![-\w])disabled=\{[^}]*ghostBlocked/); // never `disabled` for the ghost gate
    expect(VIEW).toContain('ghost={!!plain.ghost}');
    expect(VIEW).toContain('ghostReadAloudAllowed={ghostSpeech.ttsSelfHosted}');
    // hands-free (already off in ghost chats) names its chat too
    expect(VIEW).toMatch(/latestReply: handsFreeLatestReply,\s*chatId,/);
  });

  it('the home composer: armed ghost gates the mic the same way', () => {
    expect(PAGE).toContain('const homeGhostSpeech = useGhostSpeech(newChatGhost, !!user);');
    expect(PAGE).toContain('speech: { ghost: newChatGhost, ghostAllowed: homeGhostSpeech.asrSelfHosted }');
    expect(PAGE).toContain('aria-disabled={micGhostBlocked || undefined}');
    // The browser-support reason (a composer-catalog key) comes first.
    expect(PAGE).toContain("title={!voiceInputSupported ? tComposer('voiceInputUnsupported') : micGhostBlocked ? GHOST_MIC_TOOLTIP :");
    expect(PAGE).not.toMatch(/(?<![-\w])disabled=\{[^}]*micGhostBlocked/);
  });
});
