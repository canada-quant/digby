/**
 * Hands-free voice (CHAT-7) — the pure part: an energy voice-activity
 * detector and the turn-taking controller built on it. No React, no DOM, no
 * Web Audio: the browser adapters (use-hands-free.ts) feed it per-frame RMS
 * levels and hand it a recorder, a transcriber and the read-aloud controls,
 * so every rule here is unit-tested with synthetic frames.
 *
 * What the VAD decides is only WHERE a turn starts and ends. Recognition
 * stays on the server's Speech-to-text seat (which runs its own VAD over the
 * clip); the client never streams audio — a segment is recorded only once
 * speech starts and sent only once it ends.
 *
 * Detector, per frame:
 *   silence ──(level ≥ start threshold)──▶ pending      emits `onset`  (start recording)
 *   pending ──(voiced ≥ min speech)──────▶ speech       emits `start`  (barge-in point)
 *   pending ──(quiet > pending gap)──────▶ silence      emits `cancel` (a click — drop it)
 *   speech  ──(quiet ≥ trailing silence)─▶ silence      emits `end`    (send the segment)
 *   speech  ──(segment ≥ max length)─────▶ silence      emits `end`    (reason `max`)
 *
 * The first `calibrationMs` after the mic opens only learn the room. Then
 * thresholds float on an adaptive noise floor (fast to fall, slow to rise) with
 * hysteresis: a frame must clear `startMarginDb` over the floor to open a
 * segment but only `continueMarginDb` to keep it open. While Digby is speaking
 * every threshold rises by `playbackExtraDb`, the floor is frozen (the
 * speaker's residual echo must not teach it), and barge-in needs the longer
 * `bargeInMinSpeechMs` — so the reply leaking from the speaker past the
 * browser's echo canceller does not interrupt itself.
 */

/* ── Tuning constants ─────────────────────────────────────────────────────── */

export interface VadConfig {
  /** Nominal frame length the adapters deliver (also the first frame's dt). */
  frameMs: number;
  /** A gap between frames longer than this counts as this long (tab stalls). */
  maxFrameGapMs: number;
  /** Starting noise-floor estimate, dBFS. */
  noiseFloorInitDb: number;
  /** After the mic opens: learn the room this long (fast, both directions)
   *  before any segment can open — a noisy room is not mistaken for speech. */
  calibrationMs: number;
  calibrationTauMs: number;
  /** The floor never sinks below / rises above these, dBFS. */
  noiseFloorMinDb: number;
  noiseFloorMaxDb: number;
  /** Floor time constants: falls fast when it gets quieter, rises slowly. */
  noiseFallTauMs: number;
  noiseRiseTauMs: number;
  /** Rise time constant WHILE speech is open — a sustained noise (a fan
   *  switching on) eventually closes its own segment instead of running to
   *  the max length forever. */
  noiseRiseInSpeechTauMs: number;
  /** Open a segment: floor + this many dB (and never below the absolute). */
  startMarginDb: number;
  absMinStartDb: number;
  /** Keep a segment open: floor + this many dB (hysteresis), absolute floor. */
  continueMarginDb: number;
  absMinContinueDb: number;
  /** Extra dB on every threshold while read-aloud audio is playing. */
  playbackExtraDb: number;
  /** Voiced time needed to confirm speech (and during playback: barge-in). */
  minSpeechMs: number;
  bargeInMinSpeechMs: number;
  /** A pending onset that goes quiet this long is a click, not speech. */
  pendingGapMs: number;
  /** Quiet after speech that ends the turn. */
  trailingSilenceMs: number;
  /** Hard cap on one segment (upload size, runaway noise). */
  maxSegmentMs: number;
}

export const HANDS_FREE_VAD: Readonly<VadConfig> = Object.freeze({
  frameMs: 20,
  maxFrameGapMs: 100,
  noiseFloorInitDb: -60,
  calibrationMs: 500,
  calibrationTauMs: 150,
  noiseFloorMinDb: -90,
  noiseFloorMaxDb: -25,
  noiseFallTauMs: 300,
  noiseRiseTauMs: 3_000,
  noiseRiseInSpeechTauMs: 20_000,
  startMarginDb: 12,
  absMinStartDb: -48,
  continueMarginDb: 7,
  absMinContinueDb: -54,
  playbackExtraDb: 10,
  minSpeechMs: 250,
  bargeInMinSpeechMs: 400,
  pendingGapMs: 150,
  trailingSilenceMs: 800,
  maxSegmentMs: 30_000,
});

/** Linear RMS (0..1 full scale) → dBFS, floored so silence is finite. */
export function rmsToDb(rms: number): number {
  return 20 * Math.log10(Math.max(rms, 1e-6));
}

/** dBFS → linear RMS (handy for tests and fixtures). */
export function dbToRms(db: number): number {
  return Math.pow(10, db / 20);
}

/* ── Detector ─────────────────────────────────────────────────────────────── */

export type VadState = 'silence' | 'pending' | 'speech';

export type VadEvent =
  | { type: 'onset' }
  | { type: 'cancel' }
  | { type: 'start'; duringPlayback: boolean }
  | { type: 'end'; reason: 'silence' | 'max'; durationMs: number };

export class VoiceActivityDetector {
  state: VadState = 'silence';
  noiseFloorDb: number;
  private lastT: number | null = null;
  private calibratedMs = 0;
  private voicedMs = 0;
  private lastVoicedT = 0;
  private segmentStartT = 0;

  constructor(private readonly cfg: Readonly<VadConfig> = HANDS_FREE_VAD) {
    this.noiseFloorDb = cfg.noiseFloorInitDb;
  }

  /** The current start / continue thresholds, dBFS. */
  thresholds(playback = false): { start: number; cont: number } {
    const extra = playback ? this.cfg.playbackExtraDb : 0;
    return {
      start: Math.max(this.cfg.absMinStartDb, this.noiseFloorDb + this.cfg.startMarginDb) + extra,
      cont: Math.max(this.cfg.absMinContinueDb, this.noiseFloorDb + this.cfg.continueMarginDb) + extra,
    };
  }

  /**
   * Feed one frame: its RMS level and timestamp (ms, monotonic). `playback`
   * is true while read-aloud audio is audible. Returns the transition event,
   * if any.
   */
  process(rms: number, t: number, playback = false): VadEvent | null {
    const cfg = this.cfg;
    const db = rmsToDb(rms);
    const dt = this.lastT === null ? cfg.frameMs : Math.min(Math.max(t - this.lastT, 0), cfg.maxFrameGapMs);
    this.lastT = t;
    if (this.calibratedMs < cfg.calibrationMs) {
      this.calibratedMs += dt;
      if (!playback) this.adaptFloor(db, dt, cfg.calibrationTauMs, cfg.calibrationTauMs);
      return null;
    }
    const { start, cont } = this.thresholds(playback);

    switch (this.state) {
      case 'silence': {
        if (db >= start) {
          this.state = 'pending';
          this.voicedMs = dt;
          this.lastVoicedT = t;
          this.segmentStartT = t - dt;
          return { type: 'onset' };
        }
        if (!playback) this.adaptFloor(db, dt, cfg.noiseRiseTauMs);
        return null;
      }
      case 'pending': {
        if (db >= cont) {
          this.voicedMs += dt;
          this.lastVoicedT = t;
          if (this.voicedMs >= (playback ? cfg.bargeInMinSpeechMs : cfg.minSpeechMs)) {
            this.state = 'speech';
            return { type: 'start', duringPlayback: playback };
          }
          return null;
        }
        if (t - this.lastVoicedT > cfg.pendingGapMs) {
          this.state = 'silence';
          this.voicedMs = 0;
          return { type: 'cancel' };
        }
        return null;
      }
      case 'speech': {
        if (db >= cont) this.lastVoicedT = t;
        if (!playback) this.adaptFloor(db, dt, cfg.noiseRiseInSpeechTauMs);
        const durationMs = t - this.segmentStartT;
        if (durationMs >= cfg.maxSegmentMs) {
          this.state = 'silence';
          return { type: 'end', reason: 'max', durationMs };
        }
        if (t - this.lastVoicedT >= cfg.trailingSilenceMs) {
          this.state = 'silence';
          return { type: 'end', reason: 'silence', durationMs };
        }
        return null;
      }
    }
  }

  /** Back to silence; the next frames re-learn the room (calibration). */
  reset(): void {
    this.state = 'silence';
    this.lastT = null;
    this.calibratedMs = 0;
    this.voicedMs = 0;
  }

  private adaptFloor(db: number, dt: number, riseTauMs: number, fallTauMs = this.cfg.noiseFallTauMs): void {
    const f = this.noiseFloorDb;
    const tau = db < f ? fallTauMs : riseTauMs;
    const a = 1 - Math.exp(-dt / tau);
    const next = f + (db - f) * a;
    this.noiseFloorDb = Math.min(this.cfg.noiseFloorMaxDb, Math.max(this.cfg.noiseFloorMinDb, next));
  }
}

/* ── Turn-taking controller ───────────────────────────────────────────────── */

export type PlaybackPhase = 'idle' | 'loading' | 'speaking';

/** An open microphone: the stream to record from and how to release it. */
export interface HandsFreeMic {
  stream: MediaStream;
  /** Stop every track and tear the audio graph down. Idempotent. */
  close(): void;
}

/** One recorded utterance. */
export interface RecordedSegment { blob: Blob; mimeType: string }

export interface SegmentRecorder {
  start(): void;
  /** Stop and hand back the recording (null when nothing was captured). */
  finish(): Promise<RecordedSegment | null>;
  /** Stop and throw the recording away. */
  cancel(): void;
}

export interface HandsFreeDeps {
  /** Open the microphone; the mic calls `onFrame` per analysis frame and
   *  `onEnded` if the device goes away (unplugged, permission revoked). */
  openMic(handlers: { onFrame: (rms: number, t: number) => void; onEnded: () => void }): Promise<HandsFreeMic>;
  createRecorder(stream: MediaStream): SegmentRecorder;
  /** The EXISTING transcription call (Speech-to-text seat). */
  transcribe(segment: RecordedSegment): Promise<string>;
  /** A finished utterance's text — the host sends it as a normal message. */
  onTranscript(text: string): void;
  getPlaybackPhase(): PlaybackPhase;
  stopPlayback(): void;
}

export type HandsFreeNotice =
  | { kind: 'barge-in' }
  | { kind: 'empty' }
  | { kind: 'transcribe-failed' }
  | { kind: 'mic-denied' }
  | { kind: 'mic-failed' }
  | { kind: 'mic-ended' };

export interface HandsFreeSnapshot {
  /** The mic is open and listening. */
  on: boolean;
  /** Waiting for the microphone permission / device. */
  starting: boolean;
  vad: VadState;
  /** Segments currently with the transcriber. */
  transcribing: number;
}

export const HANDS_FREE_OFF: HandsFreeSnapshot = Object.freeze({ on: false, starting: false, vad: 'silence', transcribing: 0 });

export class HandsFreeController {
  private snap: HandsFreeSnapshot = HANDS_FREE_OFF;
  private mic: HandsFreeMic | null = null;
  private recorder: SegmentRecorder | null = null;
  private vad: VoiceActivityDetector;
  /** Bumped by every start/stop: async work from an older generation (a
   *  getUserMedia that resolves after stop, a transcript that lands after
   *  Esc) is dropped instead of acting on a session that is gone. */
  private generation = 0;

  constructor(
    private readonly deps: HandsFreeDeps,
    private readonly listener: (snap: HandsFreeSnapshot, notice?: HandsFreeNotice) => void = () => {},
    cfg: Readonly<VadConfig> = HANDS_FREE_VAD,
  ) {
    this.vad = new VoiceActivityDetector(cfg);
  }

  get snapshot(): HandsFreeSnapshot { return this.snap; }

  private set(patch: Partial<HandsFreeSnapshot>, notice?: HandsFreeNotice): void {
    this.snap = { ...this.snap, ...patch };
    this.listener(this.snap, notice);
  }

  /** Open the mic and start listening. Resolves true once listening. */
  async start(): Promise<boolean> {
    if (this.snap.on || this.snap.starting) return this.snap.on;
    const gen = ++this.generation;
    this.set({ starting: true });
    let mic: HandsFreeMic;
    try {
      mic = await this.deps.openMic({
        onFrame: (rms, t) => { if (gen === this.generation) this.handleFrame(rms, t); },
        onEnded: () => { if (gen === this.generation) this.stop({ kind: 'mic-ended' }); },
      });
    } catch (err: any) {
      if (gen !== this.generation) return false;
      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      this.set({ starting: false }, { kind: denied ? 'mic-denied' : 'mic-failed' });
      return false;
    }
    if (gen !== this.generation) {
      // Stopped while the permission prompt was up: release at once.
      mic.close();
      return false;
    }
    this.mic = mic;
    this.vad.reset();
    this.set({ on: true, starting: false, vad: 'silence', transcribing: 0 });
    return true;
  }

  /** Stop everything: read-aloud, any recording, the microphone (every track
   *  stopped). In-flight transcriptions are dropped. */
  stop(notice?: HandsFreeNotice): void {
    const wasActive = this.snap.on || this.snap.starting;
    this.generation++;
    if (this.recorder) { this.recorder.cancel(); this.recorder = null; }
    if (this.mic) { this.mic.close(); this.mic = null; }
    this.vad.reset();
    if (wasActive && this.deps.getPlaybackPhase() !== 'idle') this.deps.stopPlayback();
    if (wasActive || notice) this.set({ ...HANDS_FREE_OFF }, notice);
  }

  /** One analysis frame from the mic (public for tests). */
  handleFrame(rms: number, t: number): void {
    if (!this.snap.on || !this.mic) return;
    const playback = this.deps.getPlaybackPhase();
    const ev = this.vad.process(rms, t, playback === 'speaking');
    if (!ev) return;
    switch (ev.type) {
      case 'onset': {
        // Record from the first loud frame so the utterance's first syllable
        // is in the clip; a click is cancelled before anything is sent.
        try {
          const rec = this.deps.createRecorder(this.mic.stream);
          rec.start();
          this.recorder = rec;
        } catch {
          this.recorder = null;
        }
        this.set({ vad: 'pending' });
        return;
      }
      case 'cancel': {
        if (this.recorder) { this.recorder.cancel(); this.recorder = null; }
        this.set({ vad: 'silence' });
        return;
      }
      case 'start': {
        // Barge-in: the user talks over Digby (or over a reply still being
        // synthesized) — stop the audio now; the stream itself is untouched.
        const bargeIn = playback !== 'idle';
        if (bargeIn) this.deps.stopPlayback();
        this.set({ vad: 'speech' }, bargeIn ? { kind: 'barge-in' } : undefined);
        return;
      }
      case 'end': {
        const rec = this.recorder;
        this.recorder = null;
        if (!rec) { this.set({ vad: 'silence' }); return; }
        this.set({ vad: 'silence', transcribing: this.snap.transcribing + 1 });
        void this.finishSegment(rec, this.generation);
        return;
      }
    }
  }

  /** Transcripts are delivered in the order they were spoken: each segment
   *  transcribes at once (in parallel), but waits for the previous one's
   *  delivery — two quick utterances can never be sent swapped. */
  private delivery: Promise<void> = Promise.resolve();

  private finishSegment(rec: SegmentRecorder, gen: number): Promise<void> {
    const job = (async () => {
      const segment = await rec.finish();
      if (gen !== this.generation || !segment) return '';
      return (await this.deps.transcribe(segment)).trim();
    })();
    const previous = this.delivery;
    this.delivery = (async () => {
      let text = '';
      let failed = false;
      try { text = await job; } catch { failed = true; }
      await previous;
      if (gen !== this.generation) return;
      let notice: HandsFreeNotice | undefined;
      if (failed) notice = { kind: 'transcribe-failed' };
      else if (!text) notice = { kind: 'empty' };
      else {
        try { this.deps.onTranscript(text); } catch { /* the host's send reports its own failures */ }
      }
      this.set({ transcribing: Math.max(0, this.snap.transcribing - 1) }, notice);
    })();
    return this.delivery;
  }
}
