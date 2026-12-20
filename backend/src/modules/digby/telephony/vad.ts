/**
 * SUP-7 telephony — voice-activity and turn detection on 8 kHz μ-law frames.
 *
 * An energy detector with an adaptive noise floor, enough for a phone line:
 *
 *   a frame is SPEECH when its RMS is above both VAD.minRms and
 *   floorFactor × the running noise floor (the floor tracks quiet frames
 *   slowly, so line hiss and a quiet room do not count);
 *   SPEECH STARTS after speechStartMs of speech (short blips are ignored);
 *   the TURN ENDS after endSilenceMs of silence following speech, or when an
 *   utterance reaches the maximum length;
 *   an utterance with less than minUtteranceMs of actual speech is noise.
 *
 * Each frame returns an event: 'speech_start' (the caller began talking — the
 * voice session uses it for barge-in), 'turn_end' (with the utterance's audio,
 * including a little lead-in before the start), or null.
 *
 * Pure (no timers): time is the frame count × 20 ms.
 */

import { decodeMulaw, rms } from './mulaw';
import { FRAME_MS, TELEPHONY_LIMITS, VAD } from './telephony-limits';

export type VadEvent =
  | { type: 'speech_start'; atMs: number }
  | { type: 'speaking'; speechMs: number }
  | { type: 'turn_end'; audio: Buffer; speechMs: number; endedAtMs: number; reason: 'silence' | 'max_length' }
  | null;

export interface VadOptions {
  minRms?: number;
  floorFactor?: number;
  speechStartMs?: number;
  endSilenceMs?: number;
  minUtteranceMs?: number;
  maxUtteranceMs?: number;
}

const LEAD_IN_FRAMES = 10; // 200 ms kept before the detected start

export class TurnDetector {
  private floor = 0;
  private framesSeen = 0;
  private inSpeech = false;
  private speechRun = 0;
  private silenceRun = 0;
  private speechMs = 0;
  private frames: Buffer[] = [];
  private lead: Buffer[] = [];
  private readonly o: Required<VadOptions>;

  constructor(opts: VadOptions = {}) {
    this.o = {
      minRms: opts.minRms ?? VAD.minRms,
      floorFactor: opts.floorFactor ?? VAD.floorFactor,
      speechStartMs: opts.speechStartMs ?? VAD.speechStartMs,
      endSilenceMs: opts.endSilenceMs ?? VAD.endSilenceMs,
      minUtteranceMs: opts.minUtteranceMs ?? VAD.minUtteranceMs,
      maxUtteranceMs: opts.maxUtteranceMs ?? TELEPHONY_LIMITS.maxUtteranceSeconds * 1000,
    };
  }

  /** Is the caller mid-utterance? */
  get speaking(): boolean {
    return this.inSpeech;
  }

  /** Milliseconds of speech in the utterance under way (0 when none). */
  get currentSpeechMs(): number {
    return this.inSpeech ? this.speechMs : this.speechRun * FRAME_MS;
  }

  /** Forget any utterance in progress (after the agent's turn begins, or a reset). */
  reset(): void {
    this.inSpeech = false;
    this.speechRun = 0;
    this.silenceRun = 0;
    this.speechMs = 0;
    this.frames = [];
    this.lead = [];
  }

  private isSpeech(level: number): boolean {
    return level >= this.o.minRms && level >= this.floor * this.o.floorFactor;
  }

  /** Feed one μ-law frame (any length; 160 bytes = 20 ms). */
  push(frame: Buffer): VadEvent {
    const frameMs = Math.max(1, Math.round((frame.length / 8_000) * 1000)) || FRAME_MS;
    const level = rms(decodeMulaw(frame));
    this.framesSeen += 1;
    const speech = this.isSpeech(level);
    // The floor follows quiet frames (fast at first, then slowly), never speech.
    if (!speech) this.floor = this.framesSeen < 25 ? Math.max(this.floor * 0.8, level) : this.floor * 0.95 + level * 0.05;
    const nowMs = this.framesSeen * FRAME_MS;

    if (!this.inSpeech) {
      this.lead.push(frame);
      if (this.lead.length > LEAD_IN_FRAMES) this.lead.shift();
      if (speech) {
        this.speechRun += 1;
        if (this.speechRun * frameMs >= this.o.speechStartMs) {
          this.inSpeech = true;
          this.speechMs = this.speechRun * frameMs;
          this.silenceRun = 0;
          this.frames = [...this.lead];
          this.lead = [];
          return { type: 'speech_start', atMs: nowMs };
        }
      } else {
        this.speechRun = 0;
      }
      return null;
    }

    this.frames.push(frame);
    if (speech) {
      this.speechMs += frameMs;
      this.silenceRun = 0;
    } else {
      this.silenceRun += frameMs;
    }
    const total = this.frames.length * frameMs;
    const ended = this.silenceRun >= this.o.endSilenceMs;
    const tooLong = total >= this.o.maxUtteranceMs;
    if (ended || tooLong) {
      const speechMs = this.speechMs;
      const audio = Buffer.concat(this.frames);
      this.reset();
      if (speechMs < this.o.minUtteranceMs) return null;
      return { type: 'turn_end', audio, speechMs, endedAtMs: nowMs, reason: tooLong && !ended ? 'max_length' : 'silence' };
    }
    return speech ? { type: 'speaking', speechMs: this.speechMs } : null;
  }
}
