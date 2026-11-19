/**
 * CHAT-7 hands-free voice — the pure voice-activity detector and turn-taking
 * controller, driven by synthetic frame levels (20 ms frames, dBFS). No DOM,
 * no Web Audio: the fakes below stand in for the mic, recorder, transcriber
 * and read-aloud controls.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  HANDS_FREE_VAD,
  HandsFreeController,
  VoiceActivityDetector,
  dbToRms,
  rmsToDb,
  type HandsFreeDeps,
  type HandsFreeMic,
  type HandsFreeNotice,
  type HandsFreeSnapshot,
  type PlaybackPhase,
  type RecordedSegment,
  type SegmentRecorder,
  type VadEvent,
} from './hands-free-vad';

const FRAME = HANDS_FREE_VAD.frameMs;
const QUIET = -70; // a quiet room after noise suppression
const VOICE = -22; // normal speech at the mic
const ECHO = -42; // Digby's voice leaking past the echo canceller

/** Feed `ms` of constant-level frames; returns the events with their time. */
function feed(
  det: VoiceActivityDetector,
  clock: { t: number },
  db: number,
  ms: number,
  playback = false,
): Array<VadEvent & { at: number }> {
  const out: Array<VadEvent & { at: number }> = [];
  for (let elapsed = 0; elapsed < ms; elapsed += FRAME) {
    clock.t += FRAME;
    const ev = det.process(dbToRms(db), clock.t, playback);
    if (ev) out.push({ ...ev, at: clock.t });
  }
  return out;
}

const types = (evs: Array<{ type: string }>) => evs.map(e => e.type);

/** A detector that has listened to a quiet room for a second. */
function settled(): { det: VoiceActivityDetector; clock: { t: number } } {
  const det = new VoiceActivityDetector();
  const clock = { t: 0 };
  feed(det, clock, QUIET, 1000);
  return { det, clock };
}

describe('VoiceActivityDetector', () => {
  it('rmsToDb / dbToRms round-trip; silence stays finite', () => {
    expect(rmsToDb(1)).toBeCloseTo(0);
    expect(rmsToDb(dbToRms(-37))).toBeCloseTo(-37);
    expect(Number.isFinite(rmsToDb(0))).toBe(true);
  });

  it('a quiet room produces no events and the noise floor learns it', () => {
    const det = new VoiceActivityDetector();
    const clock = { t: 0 };
    expect(feed(det, clock, QUIET, 5000)).toEqual([]);
    expect(det.state).toBe('silence');
    expect(det.noiseFloorDb).toBeLessThan(-66);
    expect(det.noiseFloorDb).toBeGreaterThan(-71);
  });

  it('calibration: a noisy room at mic-open is learned, never sent as a segment; speech above it still is', () => {
    const det = new VoiceActivityDetector();
    const clock = { t: 0 };
    expect(feed(det, clock, -45, 5000)).toEqual([]);
    expect(det.noiseFloorDb).toBeGreaterThan(-47);
    expect(types(feed(det, clock, VOICE, 400))).toEqual(['onset', 'start']);
  });

  it('speech starts only after the minimum speech duration', () => {
    const { det, clock } = settled();
    const t0 = clock.t;
    const evs = feed(det, clock, VOICE, 400);
    expect(types(evs)).toEqual(['onset', 'start']);
    expect(evs[0].at).toBe(t0 + FRAME); // recording begins on the first loud frame
    const started = evs[1].at - t0;
    expect(started).toBeGreaterThanOrEqual(HANDS_FREE_VAD.minSpeechMs);
    expect(started).toBeLessThan(HANDS_FREE_VAD.minSpeechMs + 2 * FRAME);
    expect(evs[1]).toMatchObject({ duringPlayback: false });
    expect(det.state).toBe('speech');
  });

  it('the turn ends after the trailing silence — a shorter pause does not end it', () => {
    const { det, clock } = settled();
    feed(det, clock, VOICE, 600);
    // A 500 ms pause between words keeps the segment open.
    expect(feed(det, clock, QUIET, 500)).toEqual([]);
    expect(det.state).toBe('speech');
    feed(det, clock, VOICE, 400);
    const silenceFrom = clock.t;
    const evs = feed(det, clock, QUIET, 1500);
    expect(types(evs)).toEqual(['end']);
    expect(evs[0]).toMatchObject({ reason: 'silence' });
    const quietFor = evs[0].at - silenceFrom;
    expect(quietFor).toBeGreaterThanOrEqual(HANDS_FREE_VAD.trailingSilenceMs);
    expect(quietFor).toBeLessThanOrEqual(HANDS_FREE_VAD.trailingSilenceMs + 2 * FRAME);
    expect(HANDS_FREE_VAD.trailingSilenceMs).toBeGreaterThanOrEqual(700);
    expect(HANDS_FREE_VAD.trailingSilenceMs).toBeLessThanOrEqual(900);
  });

  it('a short click never becomes speech: onset, then cancel', () => {
    const { det, clock } = settled();
    const evs = [...feed(det, clock, -15, 60), ...feed(det, clock, QUIET, 400)];
    expect(types(evs)).toEqual(['onset', 'cancel']);
    expect(det.state).toBe('silence');
  });

  it('hysteresis: a level between the continue and start thresholds keeps a segment open but cannot open one', () => {
    const { det, clock } = settled();
    const { start, cont } = det.thresholds();
    const between = (start + cont) / 2;
    expect(feed(det, clock, between, 1000)).toEqual([]); // cannot open
    feed(det, clock, QUIET, 1000);
    feed(det, clock, VOICE, 400); // open
    expect(feed(det, clock, between, 2000)).toEqual([]); // stays open
    expect(det.state).toBe('speech');
  });

  it('thresholds rise during playback: Digby’s echo does not trigger, the same level does when idle', () => {
    const { det, clock } = settled();
    expect(det.thresholds(true).start - det.thresholds(false).start).toBe(HANDS_FREE_VAD.playbackExtraDb);
    expect(feed(det, clock, ECHO, 2000, true)).toEqual([]);
    const idle = feed(det, clock, ECHO, 400, false);
    expect(types(idle)).toEqual(['onset', 'start']);
  });

  it('the noise floor is frozen during playback (the speaker must not teach it)', () => {
    const { det, clock } = settled();
    const before = det.noiseFloorDb;
    feed(det, clock, -50, 5000, true);
    expect(det.noiseFloorDb).toBe(before);
  });

  it('barge-in needs the longer minimum speech duration while Digby speaks', () => {
    const { det, clock } = settled();
    const t0 = clock.t;
    const evs = feed(det, clock, VOICE, 600, true);
    expect(types(evs)).toEqual(['onset', 'start']);
    expect(evs[1]).toMatchObject({ duringPlayback: true });
    expect(evs[1].at - t0).toBeGreaterThanOrEqual(HANDS_FREE_VAD.bargeInMinSpeechMs);
    expect(HANDS_FREE_VAD.bargeInMinSpeechMs).toBeGreaterThan(HANDS_FREE_VAD.minSpeechMs);
  });

  it('a segment is capped at the maximum length', () => {
    const { det, clock } = settled();
    const evs = feed(det, clock, VOICE, HANDS_FREE_VAD.maxSegmentMs + 1000);
    expect(types(evs)).toEqual(['onset', 'start', 'end']);
    expect(evs[2]).toMatchObject({ reason: 'max' });
    expect((evs[2] as any).durationMs).toBeGreaterThanOrEqual(HANDS_FREE_VAD.maxSegmentMs);
  });

  it('a sustained noise (a fan switching on) closes its own segment and does not re-trigger', () => {
    const { det, clock } = settled();
    const evs = feed(det, clock, -45, 40_000);
    expect(types(evs)).toEqual(['onset', 'start', 'end']);
    expect(evs[2]).toMatchObject({ reason: 'silence' });
  });

  it('long gaps between frames (a stalled tab) are bounded', () => {
    const { det, clock } = settled();
    det.process(dbToRms(VOICE), clock.t + 20, false); // onset
    // One frame 5 s later counts as at most maxFrameGapMs of voice.
    const ev = det.process(dbToRms(VOICE), clock.t + 5020, false);
    expect(ev).toBeNull();
    expect(det.state).toBe('pending');
  });
});

/* ── Controller ───────────────────────────────────────────────────────────── */

function makeRig(opts: { transcript?: string | Error; playback?: PlaybackPhase; openMicError?: Error } = {}) {
  let onFrame: (rms: number, t: number) => void = () => {};
  let onEnded: () => void = () => {};
  const trackStop = vi.fn();
  const stream = { getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream;
  const mic = { stream, close: vi.fn(() => trackStop()) };
  const recorders: Array<SegmentRecorder & { start: any; finish: any; cancel: any }> = [];
  let playback: PlaybackPhase = opts.playback ?? 'idle';
  let resolveOpen: (() => void) | null = null;
  const segment: RecordedSegment = { blob: new Blob(['voice-bytes'], { type: 'audio/webm' }), mimeType: 'audio/webm' };
  const transcribe = vi.fn(async () => {
    if (opts.transcript instanceof Error) throw opts.transcript;
    return opts.transcript ?? 'what is the weather tomorrow';
  });
  const deps: HandsFreeDeps = {
    openMic: vi.fn((h: Parameters<HandsFreeDeps['openMic']>[0]) => {
      onFrame = h.onFrame;
      onEnded = h.onEnded;
      if (opts.openMicError) return Promise.reject(opts.openMicError);
      return new Promise<HandsFreeMic>((resolve) => { resolveOpen = () => resolve(mic); });
    }),
    createRecorder: vi.fn(() => {
      const rec = { start: vi.fn(), finish: vi.fn(async () => segment), cancel: vi.fn() };
      recorders.push(rec);
      return rec;
    }),
    transcribe,
    onTranscript: vi.fn(),
    getPlaybackPhase: () => playback,
    stopPlayback: vi.fn(() => { playback = 'idle'; }),
  };
  const snaps: HandsFreeSnapshot[] = [];
  const notices: HandsFreeNotice[] = [];
  const ctl = new HandsFreeController(deps, (s, n) => { snaps.push(s); if (n) notices.push(n); });
  const clock = { t: 0 };
  const frames = (db: number, ms: number) => {
    for (let e = 0; e < ms; e += FRAME) { clock.t += FRAME; onFrame(dbToRms(db), clock.t); }
  };
  const start = async () => {
    const p = ctl.start();
    resolveOpen?.();
    const ok = await p;
    frames(QUIET, 1000);
    return ok;
  };
  return {
    ctl, deps, mic, trackStop, recorders, snaps, notices, frames, start, segment, transcribe,
    setPlayback: (p: PlaybackPhase) => { playback = p; },
    resolveOpenLater: () => resolveOpen?.(),
    endMic: () => onEnded(),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('HandsFreeController (turn-taking)', () => {
  it('listens, records an utterance, and sends its transcript when the user stops talking', async () => {
    const rig = makeRig();
    expect(await rig.start()).toBe(true);
    expect(rig.ctl.snapshot).toMatchObject({ on: true, starting: false, vad: 'silence' });

    rig.frames(VOICE, 600);
    expect(rig.recorders).toHaveLength(1);
    expect(rig.recorders[0].start).toHaveBeenCalledTimes(1);
    expect(rig.ctl.snapshot.vad).toBe('speech');
    expect(rig.transcribe).not.toHaveBeenCalled(); // nothing leaves while the user talks

    rig.frames(QUIET, 1000);
    expect(rig.recorders[0].finish).toHaveBeenCalledTimes(1);
    expect(rig.ctl.snapshot.transcribing).toBe(1);
    await flush();
    expect(rig.transcribe).toHaveBeenCalledWith(rig.segment);
    expect(rig.deps.onTranscript).toHaveBeenCalledWith('what is the weather tomorrow');
    expect(rig.ctl.snapshot.transcribing).toBe(0);
    expect(rig.ctl.snapshot.on).toBe(true); // still listening for the next turn
  });

  it('a click is recorded provisionally, then thrown away — nothing is transcribed', async () => {
    const rig = makeRig();
    await rig.start();
    rig.frames(-15, 60);
    rig.frames(QUIET, 600);
    expect(rig.recorders).toHaveLength(1);
    expect(rig.recorders[0].cancel).toHaveBeenCalledTimes(1);
    expect(rig.recorders[0].finish).not.toHaveBeenCalled();
    await flush();
    expect(rig.transcribe).not.toHaveBeenCalled();
    expect(rig.deps.onTranscript).not.toHaveBeenCalled();
  });

  it('barge-in: speech over Digby stops the read-aloud audio — after the longer minimum, not on a blip', async () => {
    const rig = makeRig();
    await rig.start();
    rig.setPlayback('speaking');
    rig.frames(VOICE, 300); // past minSpeech, short of bargeInMinSpeech
    expect(rig.deps.stopPlayback).not.toHaveBeenCalled();
    rig.frames(VOICE, 200);
    expect(rig.deps.stopPlayback).toHaveBeenCalledTimes(1);
    expect(rig.notices).toContainEqual({ kind: 'barge-in' });
    expect(rig.ctl.snapshot.vad).toBe('speech');
    // …and the new utterance is captured and sent like any other.
    rig.frames(QUIET, 1000);
    await flush();
    expect(rig.deps.onTranscript).toHaveBeenCalledWith('what is the weather tomorrow');
  });

  it('Digby’s own voice leaking into the mic does not barge in (raised threshold during playback)', async () => {
    const rig = makeRig();
    await rig.start();
    rig.setPlayback('speaking');
    rig.frames(ECHO, 3000);
    expect(rig.recorders).toHaveLength(0);
    expect(rig.deps.stopPlayback).not.toHaveBeenCalled();
  });

  it('speech while a reply is still being synthesized cancels that audio before it starts', async () => {
    const rig = makeRig();
    await rig.start();
    rig.setPlayback('loading');
    rig.frames(VOICE, 400);
    expect(rig.deps.stopPlayback).toHaveBeenCalledTimes(1);
  });

  it('stop() releases the microphone, drops the open recording and stops read-aloud', async () => {
    const rig = makeRig();
    await rig.start();
    rig.setPlayback('speaking');
    rig.frames(-15, 40); // a provisional recording is open
    rig.ctl.stop();
    expect(rig.mic.close).toHaveBeenCalledTimes(1);
    expect(rig.trackStop).toHaveBeenCalled();
    expect(rig.recorders[0].cancel).toHaveBeenCalled();
    expect(rig.deps.stopPlayback).toHaveBeenCalledTimes(1);
    expect(rig.ctl.snapshot).toMatchObject({ on: false, starting: false, transcribing: 0 });
    // Frames after stop are ignored.
    rig.frames(VOICE, 1000);
    expect(rig.recorders).toHaveLength(1);
  });

  it('a transcript that lands after stop() is dropped (Esc means stop)', async () => {
    const rig = makeRig();
    await rig.start();
    rig.frames(VOICE, 600);
    rig.frames(QUIET, 1000); // segment handed to the transcriber
    rig.ctl.stop();
    await flush();
    expect(rig.deps.onTranscript).not.toHaveBeenCalled();
    expect(rig.ctl.snapshot.transcribing).toBe(0);
  });

  it('stop() while the permission prompt is up closes the mic the moment it opens', async () => {
    const rig = makeRig();
    const p = rig.ctl.start();
    expect(rig.ctl.snapshot.starting).toBe(true);
    rig.ctl.stop();
    rig.resolveOpenLater();
    expect(await p).toBe(false);
    expect(rig.mic.close).toHaveBeenCalledTimes(1);
    expect(rig.ctl.snapshot.on).toBe(false);
  });

  it('a denied permission reports mic-denied and stays off', async () => {
    const err = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    const rig = makeRig({ openMicError: err });
    expect(await rig.ctl.start()).toBe(false);
    expect(rig.notices).toEqual([{ kind: 'mic-denied' }]);
    expect(rig.ctl.snapshot).toMatchObject({ on: false, starting: false });
  });

  it('an empty transcript is a notice, not a message; a failed one too', async () => {
    const empty = makeRig({ transcript: '   ' });
    await empty.start();
    empty.frames(VOICE, 600);
    empty.frames(QUIET, 1000);
    await flush();
    expect(empty.deps.onTranscript).not.toHaveBeenCalled();
    expect(empty.notices).toContainEqual({ kind: 'empty' });

    const failed = makeRig({ transcript: new Error('stt down') });
    await failed.start();
    failed.frames(VOICE, 600);
    failed.frames(QUIET, 1000);
    await flush();
    expect(failed.deps.onTranscript).not.toHaveBeenCalled();
    expect(failed.notices).toContainEqual({ kind: 'transcribe-failed' });
    expect(failed.ctl.snapshot).toMatchObject({ on: true, transcribing: 0 });
  });

  it('the microphone going away (unplugged / revoked) turns hands-free off', async () => {
    const rig = makeRig();
    await rig.start();
    rig.endMic();
    expect(rig.mic.close).toHaveBeenCalledTimes(1);
    expect(rig.notices).toContainEqual({ kind: 'mic-ended' });
    expect(rig.ctl.snapshot.on).toBe(false);
  });

  it('two quick utterances are sent in the order spoken, even when the first transcribes slower', async () => {
    const rig = makeRig();
    const releases: Array<() => void> = [];
    rig.transcribe
      .mockImplementationOnce(() => new Promise<string>((r) => { releases.push(() => r('first thing')); }))
      .mockImplementationOnce(async () => 'second thing');
    await rig.start();
    rig.frames(VOICE, 600);
    rig.frames(QUIET, 1000);
    rig.frames(VOICE, 600);
    rig.frames(QUIET, 1000);
    await flush();
    expect(rig.transcribe).toHaveBeenCalledTimes(2); // both in flight at once
    expect(rig.deps.onTranscript).not.toHaveBeenCalled(); // the second waits for the first
    expect(rig.ctl.snapshot.transcribing).toBe(2);
    releases[0]();
    await flush();
    expect((rig.deps.onTranscript as any).mock.calls.map((c: string[]) => c[0])).toEqual(['first thing', 'second thing']);
    expect(rig.ctl.snapshot.transcribing).toBe(0);
  });

  it('snapshots change on transitions only — not once per frame', async () => {
    const rig = makeRig();
    await rig.start();
    const before = rig.snaps.length;
    rig.frames(QUIET, 2000);
    expect(rig.snaps.length).toBe(before);
  });
});
