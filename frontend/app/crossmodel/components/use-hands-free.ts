'use client';

/**
 * useHandsFree — hands-free voice for the plain chat composer (CHAT-7).
 *
 * Push-to-talk (use-voice-composer.ts) needs a tap per utterance. Hands-free
 * keeps the microphone open after ONE tap: a client-side voice-activity
 * detector (hands-free-vad.ts) finds where each utterance starts and ends,
 * the utterance's clip goes through the SAME transcription call push-to-talk's
 * recorder uses (transcribeRecording → POST /crossmodel/transcribe → the
 * Speech-to-text seat), and the text is sent through the host's normal send
 * path. Replies are read aloud by the existing Read aloud player
 * (PlainMessageActions), and talking over Digby stops that audio (barge-in).
 *
 * Privacy: the microphone is requested only when the user turns hands-free
 * on; audio is analysed locally for loudness only, a clip is recorded only
 * once speech starts, and only a finished speech segment is ever uploaded —
 * nothing streams to the server. Esc, the toggle, a chat switch, the tab
 * staying hidden for HANDS_FREE_HIDDEN_OFF_MS, or unmount turn it off and
 * stop every microphone track.
 *
 * Home screen (owner 2026-11-19: "hands free should work from home screen"):
 * the home composer runs the same hook. Its first message creates a chat and
 * the chat view mounts fresh, so the page hands the RUNNING session to that
 * chat (handOff) — it is parked here, addressed to the new chat id, and the
 * chat view's hook (resetKey = that id) adopts it on mount: same open mic,
 * no second permission prompt. Any other unmount still stops it.
 *
 * Not offered inside the Digby desktop shell (the WKWebView has no usable
 * getUserMedia — ticket 00504a77; the Mac app has its own native voice mode).
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import {
  HANDS_FREE_OFF, HANDS_FREE_VAD, HandsFreeController,
  type HandsFreeMic, type HandsFreeNotice, type HandsFreeSnapshot, type PlaybackPhase, type SegmentRecorder,
} from './hands-free-vad';
import {
  getReadAloudOutcome, getReadAloudPhase, nextAutoReadToken, readAloudText, stopReadAloud, subscribeReadAloud,
} from './read-aloud-bus';
import { isDigbyDesktopShell, transcribeRecording } from './use-voice-composer';

/* ── Constants ────────────────────────────────────────────────────────────── */

/** getUserMedia constraints: the browser's echo canceller is what keeps
 *  Digby's own voice (read aloud through the speakers) out of the mic. */
export const HANDS_FREE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: 1,
};

/** Hidden tab this long → hands-free turns itself off (mic released). */
export const HANDS_FREE_HIDDEN_OFF_MS = 3 * 60_000;
/** After a transcript is sent, show "Thinking" until the reply starts (or this long). */
export const HANDS_FREE_AWAIT_REPLY_MS = 4_000;
/** After a reply finishes, keep "Thinking" while it reloads and read aloud spins up. */
export const HANDS_FREE_SETTLE_MS = 3_000;

export type HandsFreePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking';

export const HANDS_FREE_PHASE_LABELS: Record<HandsFreePhase, string> = {
  off: 'Hands-free off',
  starting: 'Starting…',
  listening: 'Listening',
  hearing: 'Hearing you',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

/** What the UI shows, from the controller + read-aloud + run state. */
export function deriveHandsFreePhase(i: {
  snap: HandsFreeSnapshot;
  playback: PlaybackPhase;
  replyRunning: boolean;
  holdThinking: boolean;
}): HandsFreePhase {
  if (i.snap.starting) return 'starting';
  if (!i.snap.on) return 'off';
  if (i.snap.vad === 'speech') return 'hearing';
  if (i.playback === 'speaking') return 'speaking';
  if (i.snap.transcribing > 0 || i.replyRunning || i.playback === 'loading' || i.holdThinking) return 'thinking';
  return 'listening';
}

/* ── Browser adapters ─────────────────────────────────────────────────────── */

/** Can this browser do hands-free at all (and is this not the desktop shell)? */
export function handsFreeSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (isDigbyDesktopShell()) return false;
  const w = window as any;
  const md = (navigator as any).mediaDevices;
  return Boolean(
    typeof md?.getUserMedia === 'function'
    && typeof w.MediaRecorder === 'function'
    && (w.AudioContext || w.webkitAudioContext),
  );
}

export const HANDS_FREE_METER_PROCESSOR = 'digby-hands-free-meter';

/** AudioWorklet that reports one RMS level per ~frameMs block, stamped with
 *  the audio clock — it keeps running when the tab is in the background,
 *  where main-thread timers are throttled. Loaded from a Blob URL. */
export const HANDS_FREE_METER_WORKLET = `
class DigbyHandsFreeMeter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const frameMs = (options && options.processorOptions && options.processorOptions.frameMs) || 20;
    this.size = Math.max(128, Math.round(sampleRate * frameMs / 1000));
    this.sum = 0;
    this.count = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) this.sum += ch[i] * ch[i];
      this.count += ch.length;
      if (this.count >= this.size) {
        this.port.postMessage({ rms: Math.sqrt(this.sum / this.count), t: currentTime * 1000 });
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}
registerProcessor('${HANDS_FREE_METER_PROCESSOR}', DigbyHandsFreeMeter);
`;

/**
 * Open the microphone for hands-free: echo-cancelled mono capture, a level
 * meter (AudioWorklet, or an AnalyserNode polled every frame where worklets
 * are unavailable), and a close() that stops every track and the graph. The
 * AudioContext is created synchronously, inside the toggle's click, so Safari
 * lets it run.
 */
export async function openHandsFreeMic({ onFrame, onEnded }: {
  onFrame: (rms: number, t: number) => void;
  onEnded: () => void;
}): Promise<HandsFreeMic> {
  const w = window as any;
  const Ctx = w.AudioContext || w.webkitAudioContext;
  const ctx: AudioContext = new Ctx();
  let stream: MediaStream | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let worklet: AudioWorkletNode | null = null;
  let closed = false;
  const nodes: AudioNode[] = [];
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    if (worklet) worklet.port.onmessage = null;
    for (const n of nodes) { try { n.disconnect(); } catch { /* already gone */ } }
    stream?.getTracks().forEach((tr) => { tr.onended = null; tr.stop(); });
    try { void Promise.resolve(ctx.close()).catch(() => {}); } catch { /* already closed */ }
  };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: HANDS_FREE_AUDIO_CONSTRAINTS });
    if (ctx.state === 'suspended') await Promise.resolve(ctx.resume()).catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    nodes.push(source);
    // The meter must sit on a path to the destination to be pulled; a zero
    // gain makes that path silent (nothing from the mic is ever played).
    const mute = ctx.createGain();
    mute.gain.value = 0;
    mute.connect(ctx.destination);
    nodes.push(mute);
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      let url = '';
      try {
        url = URL.createObjectURL(new Blob([HANDS_FREE_METER_WORKLET], { type: 'text/javascript' }));
        await ctx.audioWorklet.addModule(url);
        worklet = new AudioWorkletNode(ctx, HANDS_FREE_METER_PROCESSOR, { processorOptions: { frameMs: HANDS_FREE_VAD.frameMs } });
      } catch {
        worklet = null; // fall back to the analyser below
      } finally {
        if (url) URL.revokeObjectURL(url);
      }
    }
    if (worklet) {
      worklet.port.onmessage = (e: MessageEvent) => {
        if (!closed && e.data && typeof e.data.rms === 'number') onFrame(e.data.rms, e.data.t);
      };
      source.connect(worklet);
      worklet.connect(mute);
      nodes.push(worklet);
    } else {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      analyser.connect(mute);
      nodes.push(analyser);
      const buf = new Float32Array(analyser.fftSize);
      timer = setInterval(() => {
        if (closed) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        onFrame(Math.sqrt(sum / buf.length), performance.now());
      }, HANDS_FREE_VAD.frameMs);
    }
    for (const tr of stream.getAudioTracks()) tr.onended = () => { if (!closed) onEnded(); };
  } catch (err) {
    close();
    throw err;
  }
  return { stream, close };
}

/** One MediaRecorder per utterance, on the shared (still-open) mic stream —
 *  the same recorder + container push-to-talk's fallback uploads. */
export function createSegmentRecorder(stream: MediaStream): SegmentRecorder {
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  let settled = false;
  rec.ondataavailable = (e: BlobEvent) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
  return {
    start: () => rec.start(),
    finish: () => new Promise((resolve) => {
      const done = () => {
        if (settled) return;
        settled = true;
        const mimeType = rec.mimeType || chunks[0]?.type || 'audio/webm';
        resolve(chunks.length ? { blob: new Blob(chunks, { type: mimeType }), mimeType } : null);
      };
      rec.onstop = done;
      try {
        if (rec.state === 'inactive') done();
        else rec.stop();
      } catch {
        done();
      }
    }),
    cancel: () => {
      settled = true;
      rec.ondataavailable = null;
      rec.onstop = null;
      try { if (rec.state !== 'inactive') rec.stop(); } catch { /* already stopped */ }
      chunks.length = 0;
    },
  };
}

/** A filename whose extension matches the recorder's container (the STT
 *  servers sniff it); push-to-talk's historic default otherwise. */
export function recordingFilename(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('mp4') || m.includes('aac')) return 'recording.mp4';
  if (m.includes('ogg')) return 'recording.ogg';
  if (m.includes('wav')) return 'recording.wav';
  return 'recording.webm';
}

/* ── Sessions, and the home → new chat handoff ────────────────────────────── */

/** Where a running session reports: the hook instance that owns it now. */
interface HandsFreeSink {
  snap(next: HandsFreeSnapshot, notice?: HandsFreeNotice): void;
  transcript(text: string): void;
  /** The owning composer's chat id (null on the home screen before the chat exists). */
  chatId(): string | null;
}

/**
 * One hands-free session: the controller (open mic, VAD, recorder) and the
 * sink it reports to. The controller only ever calls `session.sink`, so the
 * session can change owners — the home composer's hook → the chat view its
 * first message opened — without the microphone closing.
 */
interface HandsFreeSession {
  readonly controller: HandsFreeController;
  sink: HandsFreeSink;
  /** Its owning hook is mounted (read by the deferred unmount stop). */
  mounted: boolean;
}

function newHandsFreeSession(sink: HandsFreeSink): HandsFreeSession {
  const holder: { session?: HandsFreeSession } = {};
  const controller = new HandsFreeController(
    {
      openMic: openHandsFreeMic,
      createRecorder: createSegmentRecorder,
      transcribe: (seg) => transcribeRecording(seg.blob, seg.mimeType, recordingFilename(seg.mimeType), { chatId: holder.session?.sink.chatId() ?? null }),
      onTranscript: (text) => holder.session?.sink.transcript(text),
      getPlaybackPhase: getReadAloudPhase,
      stopPlayback: () => { stopReadAloud(); },
    },
    (next, notice) => holder.session?.sink.snap(next, notice),
  );
  holder.session = { controller, sink, mounted: false };
  return holder.session;
}

/** A session between owners, addressed to the chat that will adopt it. */
interface ParkedHandsFree {
  key: string;
  session: HandsFreeSession;
  /** Utterances finished while it had no owner — the adopter sends them, in order. */
  transcripts: string[];
  notices: HandsFreeNotice[];
  timer: ReturnType<typeof setTimeout>;
}

/** A parked session nobody adopts within this long is stopped (mic released).
 *  The chat view is lazy-loaded, so this also covers a slow chunk download. */
export const HANDS_FREE_HANDOFF_TTL_MS = 15_000;

let parked: ParkedHandsFree | null = null;

function parkHandsFree(key: string, session: HandsFreeSession, transcripts: readonly string[]): void {
  releaseParkedHandsFree(); // one at a time
  const p: ParkedHandsFree = {
    key,
    session,
    transcripts: [...transcripts],
    notices: [],
    timer: setTimeout(() => { if (parked === p) releaseParkedHandsFree(); }, HANDS_FREE_HANDOFF_TTL_MS),
  };
  session.sink = {
    snap: (_next, notice) => { if (notice) p.notices.push(notice); },
    transcript: (text) => { p.transcripts.push(text); },
    // Parked for the chat it was handed to: a transcription that finishes in
    // between is scoped to THAT chat (its ghost posture applies server-side).
    chatId: () => key,
  };
  parked = p;
}

/** The session parked for this chat, if any. Read during render — the claim
 *  itself happens in an effect. */
function peekParkedHandsFree(key: string | null | undefined): ParkedHandsFree | null {
  return key && parked?.key === key ? parked : null;
}

/** Stop and forget the parked session, if any (also the tests' reset). */
export function releaseParkedHandsFree(): void {
  const p = parked;
  if (!p) return;
  parked = null;
  clearTimeout(p.timer);
  p.session.controller.stop();
}

/** Test-only: the key a session is parked under, or null. */
export function __parkedHandsFreeKeyForTests(): string | null {
  return parked?.key ?? null;
}

/* ── Hook ─────────────────────────────────────────────────────────────────── */

export interface HandsFreeReply { id: string; content: string }

export interface UseHandsFreeOptions {
  /** The host offers hands-free here (signed-in plain chat, can send). */
  available: boolean;
  /** Turns hands-free off when it changes (the open chat). A session handed
   *  to this key (handOff, from the home composer) is adopted on mount. */
  resetKey?: string | null;
  /** A reply is streaming / running. */
  replyRunning: boolean;
  /** The newest assistant reply (what Read aloud would read). */
  latestReply: HandsFreeReply | null;
  /** Send a finished utterance through the host's NORMAL send path. */
  onTranscript: (text: string) => void;
  /** Called as hands-free turns on (e.g. end a push-to-talk recording). */
  onActivate?: () => void;
  /** The chat the speech is for — sent with every transcription so the server
   *  can apply that chat's ghost posture itself (2026-11-19). */
  chatId?: string | null;
}

export interface HandsFreeApi {
  /** Render the toggle (host allows it and the browser can do it). */
  supported: boolean;
  /** On, or waiting for the microphone. */
  active: boolean;
  phase: HandsFreePhase;
  label: string;
  /** Text for the aria-live region. */
  announcement: string;
  toggle: () => void;
  stop: () => void;
  /** The reply whose row should read itself now, with a one-shot token. */
  autoRead: { id: string; token: number } | null;
  /**
   * Hand the RUNNING session to the chat `key` — the home composer's first
   * message just created it. The mic stays open; the chat view's hook
   * (resetKey === key) adopts it on mount and sends `transcripts` (said while
   * the chat was being created) after the chat's first message. This hook
   * starts over, off. False (nothing changes) when hands-free is off.
   */
  handOff: (key: string, transcripts?: readonly string[]) => boolean;
}

type StopReason = 'toggle' | 'esc' | 'hidden';

const NOTICE_TEXT: Record<HandsFreeNotice['kind'], string | null> = {
  'barge-in': null, // the phase change ("Hearing you") says it
  empty: 'Didn’t catch that — still listening',
  'transcribe-failed': 'Couldn’t transcribe that — still listening',
  'mic-denied': 'Microphone access denied — hands-free is off',
  'mic-failed': 'Couldn’t start the microphone — hands-free is off',
  'mic-ended': 'The microphone stopped — hands-free is off',
};

export function useHandsFree(opts: UseHandsFreeOptions): HandsFreeApi {
  const { available, resetKey, replyRunning, latestReply } = opts;
  const optsRef = useRef(opts);
  useEffect(() => { optsRef.current = opts; });

  // A session the home composer handed to this chat (handOff) — adopted in an
  // effect below. Only peeked here: render must stay side-effect free.
  const [adopt] = useState(() => peekParkedHandsFree(resetKey));

  // Browser capability is client-only (SSR renders no toggle); null = not
  // checked yet. An adopting mount is always client-side (and the session it
  // takes over is proof), so it knows at once — no flicker, no stop.
  const [capable, setCapable] = useState<boolean | null>(() => (adopt ? handsFreeSupported() : null));
  useEffect(() => { setCapable(handsFreeSupported()); }, []);
  const supported = available && capable === true;

  const [snap, setSnap] = useState<HandsFreeSnapshot>(() => adopt?.session.controller.snapshot ?? HANDS_FREE_OFF);
  const [holdThinking, setHoldThinking] = useState(false);
  const [autoRead, setAutoRead] = useState<{ id: string; token: number } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  /** A notice's text, consumed by the announcement effect (it outranks the
   *  plain phase label for that one change). */
  const noticeTextRef = useRef<string | null>(null);
  const [noticeSeq, setNoticeSeq] = useState(0);
  const playback = useSyncExternalStore(subscribeReadAloud, getReadAloudPhase, () => 'idle' as const);

  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHold = useCallback(() => {
    if (holdTimerRef.current) { clearTimeout(holdTimerRef.current); holdTimerRef.current = null; }
    setHoldThinking(false);
  }, []);
  const hold = useCallback((ms: number) => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    setHoldThinking(true);
    holdTimerRef.current = setTimeout(() => { holdTimerRef.current = null; setHoldThinking(false); }, ms);
  }, []);
  /** Adopted from home: utterances wait here until the chat's first answer is
   *  running, so they queue behind the message that opened the chat instead
   *  of racing it. null = not holding. */
  const heldRef = useRef<string[] | null>(null);
  const heldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    if (heldTimerRef.current) clearTimeout(heldTimerRef.current);
  }, []);

  const pushNotice = useCallback((text: string | null) => {
    if (!text) return;
    noticeTextRef.current = text;
    setNoticeSeq((n) => n + 1);
  }, []);

  const handleNotice = useCallback((n: HandsFreeNotice) => {
    if (n.kind === 'mic-denied') toast.error('Microphone access denied. Please allow microphone access and try again.');
    else if (n.kind === 'mic-failed') toast.error('Could not start the microphone. Please check your microphone.');
    else if (n.kind === 'mic-ended') toast.info('Hands-free stopped — the microphone was disconnected.');
    else if (n.kind === 'transcribe-failed') toast.error('Transcription failed. Please try again.');
    pushNotice(NOTICE_TEXT[n.kind]);
  }, [pushNotice]);

  // This hook instance's sink: everything it calls back into is stable (state
  // setters, the stable callbacks above, refs).
  const [sink] = useState<HandsFreeSink>(() => ({
    snap: (next, notice) => {
      setSnap(next);
      if (notice) handleNotice(notice);
    },
    transcript: (text) => {
      hold(HANDS_FREE_AWAIT_REPLY_MS);
      if (heldRef.current) heldRef.current.push(text);
      else optsRef.current.onTranscript(text);
    },
    // The CURRENT owner's chat — sent with every transcription so the server
    // applies that chat's ghost posture itself (an adopted session reports the
    // chat it was handed to, never the home composer's null).
    chatId: () => optsRef.current.chatId ?? null,
  }));
  // The session this hook owns: the adopted one, or its own. handOff swaps in
  // a fresh one (the old one belongs to the chat it was handed to).
  const [session, setSession] = useState<HandsFreeSession>(() => adopt?.session ?? newHandsFreeSession(sink));
  const controller = session.controller;

  /** Replies already spoken (or present when hands-free turned on). Both the
   *  id and the text are kept: a reload can swap an answer's id. */
  const spokenRef = useRef<HandsFreeReply | null>(null);
  /** Read aloud failed with no audio this session (e.g. no TTS seat) — stop
   *  asking every turn; the toggle re-arms it. */
  const ttsOffRef = useRef(false);
  const autoReadPendingRef = useRef(false);

  /** Send what was held since adoption (in order) — dropped if hands-free
   *  went off meanwhile, like any in-flight transcript. */
  const flushHeld = useCallback(() => {
    if (heldTimerRef.current) { clearTimeout(heldTimerRef.current); heldTimerRef.current = null; }
    const held = heldRef.current;
    heldRef.current = null;
    if (!held || !controller.snapshot.on) return;
    for (const text of held) {
      try { optsRef.current.onTranscript(text); } catch { /* the host's send reports its own failures */ }
    }
  }, [controller]);

  const stopWith = useCallback((reason: StopReason) => {
    if (!controller.snapshot.on && !controller.snapshot.starting) return;
    if (reason === 'hidden') {
      toast.info('Hands-free turned off — the tab was in the background.');
      pushNotice('Hands-free turned off — the tab was in the background');
    }
    controller.stop();
    clearHold();
    setAutoRead(null);
    autoReadPendingRef.current = false;
  }, [controller, clearHold, pushNotice]);

  const toggle = useCallback(() => {
    if (controller.snapshot.on || controller.snapshot.starting) { stopWith('toggle'); return; }
    if (!optsRef.current.available || !handsFreeSupported()) return;
    optsRef.current.onActivate?.();
    const lr = optsRef.current.latestReply;
    spokenRef.current = lr ? { id: lr.id, content: lr.content } : null;
    ttsOffRef.current = false;
    autoReadPendingRef.current = false;
    setAutoRead(null);
    void controller.start();
  }, [controller, stopWith]);

  const stop = useCallback(() => stopWith('toggle'), [stopWith]);

  const handOff = useCallback((key: string, transcripts: readonly string[] = []) => {
    const s = controller.snapshot;
    if (!key || !(s.on || s.starting)) return false;
    parkHandsFree(key, session, [...(heldRef.current ?? []), ...transcripts]);
    heldRef.current = null;
    // Start over, off: should this hook stay mounted, its effects (host no
    // longer offering it, unmount) must never reach the session it gave away.
    setSession(newHandsFreeSession(sink));
    setSnap(HANDS_FREE_OFF);
    clearHold();
    setAutoRead(null);
    autoReadPendingRef.current = false;
    return true;
  }, [controller, session, sink, clearHold]);

  // Adopt the session parked for this chat: take it over (it reports here
  // from now on), replay what happened while it had no owner, and hold what is
  // said until this chat's first answer is running. A second effect pass
  // (StrictMode) finds it already ours.
  useEffect(() => {
    if (!adopt || session !== adopt.session || session.sink === sink) return;
    const claimed = parked === adopt;
    if (claimed) { clearTimeout(adopt.timer); parked = null; }
    session.sink = sink;
    setSnap(controller.snapshot);
    for (const n of adopt.notices) handleNotice(n);
    if (!claimed || !(controller.snapshot.on || controller.snapshot.starting)) return;
    const lr = optsRef.current.latestReply;
    spokenRef.current = lr ? { id: lr.id, content: lr.content } : null;
    ttsOffRef.current = false;
    hold(HANDS_FREE_AWAIT_REPLY_MS); // the first message is on its way
    heldRef.current = [...adopt.transcripts];
    // Should the first answer never start (its send failed), send them anyway.
    heldTimerRef.current = setTimeout(flushHeld, HANDS_FREE_HANDOFF_TTL_MS);
  }, [adopt, session, sink, controller, handleNotice, hold, flushHeld]);

  // The chat's first answer is running: what was held queues behind it.
  useEffect(() => { if (replyRunning && heldRef.current) flushHeld(); }, [replyRunning, flushHeld]);

  // Off when the chat changes, when the host stops offering it, and on unmount.
  const keyRef = useRef(resetKey);
  useEffect(() => {
    if (keyRef.current === resetKey) return;
    keyRef.current = resetKey;
    controller.stop();
  }, [resetKey, controller]);
  useEffect(() => { if (!available || capable === false) controller.stop(); }, [available, capable, controller]);
  // Unmount stops the session it still owns — not one it handed off. The stop
  // waits a microtask: StrictMode's simulated unmount re-mounts inside the
  // same commit, and an adopted session must survive that.
  useEffect(() => {
    session.mounted = true;
    return () => {
      session.mounted = false;
      queueMicrotask(() => { if (!session.mounted && session.sink === sink) session.controller.stop(); });
    };
  }, [session, sink]);

  const active = snap.on || snap.starting;

  // Esc stops everything — unless something else owns Esc right now (the
  // slash picker preventDefaults it; a dialog / menu closes itself).
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as Element | null;
      if (t?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]')) return;
      stopWith('esc');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, stopWith]);

  // A tab left in the background turns hands-free off after a while.
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (!timer) timer = setTimeout(() => stopWith('hidden'), HANDS_FREE_HIDDEN_OFF_MS);
      } else if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, stopWith]);

  // A reply that just finished keeps "Thinking" while it reloads / read
  // aloud spins up; a running reply needs no hold (it IS thinking).
  const prevRunningRef = useRef(replyRunning);
  useEffect(() => {
    const was = prevRunningRef.current;
    prevRunningRef.current = replyRunning;
    if (!snap.on) return;
    if (replyRunning) clearHold();
    else if (was) hold(HANDS_FREE_SETTLE_MS);
  }, [replyRunning, snap.on, hold, clearHold]);

  // Auto read-aloud: every reply that settles while hands-free is on, once.
  useEffect(() => {
    if (!snap.on || replyRunning || !latestReply) return;
    const last = spokenRef.current;
    if (last && (last.id === latestReply.id || (!!last.content && last.content === latestReply.content))) return;
    spokenRef.current = { id: latestReply.id, content: latestReply.content };
    // Talking over a reply that lands mid-utterance: the user has moved on.
    // Nothing speakable (e.g. a code-only answer) is skipped, not a failure.
    if (ttsOffRef.current || !readAloudText(latestReply.content) || controller.snapshot.vad === 'speech') return;
    autoReadPendingRef.current = true;
    setAutoRead({ id: latestReply.id, token: nextAutoReadToken() });
  }, [snap.on, replyRunning, latestReply, controller]);

  // Read aloud took over: its own state shows from here.
  useEffect(() => { if (playback !== 'idle') clearHold(); }, [playback, clearHold]);

  // An auto-read that ended with no audio at all (no Text-to-speech seat, a
  // blocked autoplay) — say so once and stop asking. Watched on the bus's own
  // events (not render snapshots), so a fast failure is never missed; only a
  // session that STARTED after our request counts (a manual read it replaced
  // ends first, and is ignored).
  useEffect(() => {
    if (!snap.on) return;
    let sawStart = false;
    return subscribeReadAloud(() => {
      if (!autoReadPendingRef.current) { sawStart = false; return; }
      if (getReadAloudPhase() !== 'idle') { sawStart = true; return; }
      if (!sawStart) return;
      sawStart = false;
      autoReadPendingRef.current = false;
      if (getReadAloudOutcome() === 'failed') {
        ttsOffRef.current = true;
        pushNotice('Read aloud isn’t available — replies won’t be spoken. Still listening');
      }
    });
  }, [snap.on, pushNotice]);

  const phase = deriveHandsFreePhase({ snap, playback, replyRunning, holdThinking });

  // Announce state changes (aria-live). A notice outranks the plain label.
  const prevPhaseRef = useRef<HandsFreePhase>('off');
  useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    const notice = noticeTextRef.current;
    noticeTextRef.current = null;
    if (notice) { setAnnouncement(notice); return; }
    if (prev === phase) return;
    if (phase === 'off') { setAnnouncement('Hands-free off — microphone released'); return; }
    if (phase === 'listening' && (prev === 'off' || prev === 'starting')) { setAnnouncement('Hands-free on — listening'); return; }
    setAnnouncement(HANDS_FREE_PHASE_LABELS[phase]);
  }, [phase, noticeSeq]);

  return {
    supported,
    active,
    phase,
    label: HANDS_FREE_PHASE_LABELS[phase],
    announcement,
    toggle,
    stop,
    autoRead: snap.on ? autoRead : null,
    handOff,
  };
}
