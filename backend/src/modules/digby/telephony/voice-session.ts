/**
 * SUP-7 telephony — ONE LIVE CALL: the voice pipeline, transport-agnostic.
 *
 *   caller audio (8 kHz μ-law frames)
 *     → VAD + turn detection (vad.ts)
 *     → speech-to-text on the ASR seat (self-hosted first, the seat chain)
 *     → a short agent turn (voice-agent.ts — tool-less by default; opt-in bounded calendar/notes lookup for owner lines)
 *     → text-to-speech on the TTS seat, transcoded to 8 kHz μ-law (mulaw.ts)
 *     → streamed back, paced a little ahead of real time.
 *
 * DISCLOSURE FIRST, EVERY CALL: before anything else the caller hears that
 * this is an AI assistant and that the call is transcribed (a fixed line, never
 * model-written, and not interruptible). If the speech stack cannot even say
 * that, the call moves to voicemail, whose provider-spoken prompt says it.
 *
 * BARGE-IN: caller speech over VAD.bargeInMs while the agent talks stops the
 * playback at once (the provider's `clear`) and the session listens.
 *
 * LIMITS: TELEPHONY_LIMITS.maxTurns exchanges (outbound: maxOutboundTurns)
 * and maxCallSeconds (or less, when the monthly minutes are nearly spent) —
 * then a goodbye and a hang-up.
 *
 * FALLBACK: speech-to-text, the model or text-to-speech failing (or timing
 * out) moves the call to VOICEMAIL — the provider speaks the prompt and
 * records; the recording is transcribed later into the owner's inbox.
 *
 * LATENCY: each turn's endpointing → STT → model → first audio is measured
 * against LATENCY_BUDGET_MS and logged (call id prefix and numbers only —
 * never words).
 *
 * Everything outside (sockets, providers, seats, the database, timers) comes
 * in through VoiceSessionDeps, so the whole machine runs on synthetic frames
 * in tests.
 */

import { mulawToWav16k } from './mulaw';
import { FRAME_BYTES, HARD_TIMEOUT_MS, LATENCY_BUDGET_MS, PLAYBACK_CHUNK_MS, PLAYBACK_LEAD_MS, TELEPHONY_LIMITS, VAD } from './telephony-limits';
import { TurnDetector, type VadOptions } from './vad';
import type { TranscriptEntry, VoiceTurnResult } from './voice-agent';

export type VoiceEndReason = 'caller_hangup' | 'agent_goodbye' | 'max_turns' | 'max_length' | 'voicemail_fallback' | 'error';

export interface VoiceSessionDeps {
  sendAudio(mulaw: Buffer): void;
  clearAudio(): void;
  sendMark(name: string): void;
  hangup(): Promise<void>;
  fallbackToVoicemail(): Promise<void>;
  stt(wav: Buffer): Promise<string>;
  /** Text → 8 kHz μ-law (null when the seat's audio cannot be transcoded). */
  tts(text: string): Promise<Buffer | null>;
  turn(transcript: TranscriptEntry[]): Promise<VoiceTurnResult>;
  onTranscript(entry: TranscriptEntry): void | Promise<void>;
  onOwnerRequest(summary: string): void | Promise<void>;
  onEnd(result: { reason: VoiceEndReason; turns: number; durationMs: number }): void | Promise<void>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Content-free metrics line. */
  log(event: string, fields: Record<string, number | string | boolean>): void;
}

export interface VoiceSessionOptions {
  disclosure: string;
  greeting: string;
  /** Outbound: the approved message, spoken right after the disclosure. */
  openingText?: string | null;
  goodbye: string;
  maxLengthLine: string;
  maxTurns: number;
  maxCallMs: number;
  vad?: VadOptions;
  bargeInMs?: number;
  /** Most owner requests one call may raise. */
  maxOwnerRequests?: number;
  /** Hard outer timeout for one deps.turn() call (default HARD_TIMEOUT_MS.model; longer for opt-in tool turns). */
  turnTimeoutMs?: number;
  /** Target model latency budget for turn_latency overBudget warnings (default LATENCY_BUDGET_MS.model). */
  modelBudgetMs?: number;
  /** Target total latency budget for turn_latency overBudget warnings (default LATENCY_BUDGET_MS.total). */
  totalBudgetMs?: number;
}

type State = 'idle' | 'speaking' | 'listening' | 'thinking' | 'ending' | 'ended';

class TimeoutError extends Error {}

export class VoiceSession {
  private state: State = 'idle';
  private readonly vad: TurnDetector;
  private readonly transcript: TranscriptEntry[] = [];
  private turns = 0;
  private ownerRequests = 0;
  private startedAt = 0;
  private playback: { id: number; chunks: Buffer[]; next: number; startedAt: number; sentMs: number; timer: unknown; interruptible: boolean; endAfter: boolean; doneTimer: unknown } | null = null;
  private playbackSeq = 0;
  private timers: unknown[] = [];
  private endAfterPlayback: VoiceEndReason | null = null;
  private bargeSpeechMs = 0;

  constructor(private readonly deps: VoiceSessionDeps, private readonly opts: VoiceSessionOptions) {
    this.vad = new TurnDetector(opts.vad);
  }

  get currentState(): State {
    return this.state;
  }

  get turnCount(): number {
    return this.turns;
  }

  get lines(): readonly TranscriptEntry[] {
    return this.transcript;
  }

  /** The call is connected: disclose, greet (outbound: deliver the message), then listen. */
  async start(): Promise<void> {
    if (this.state !== 'idle') return;
    this.startedAt = this.deps.now();
    // Wrap-up a little before the cap, then a hard cap that ends the call whatever is happening.
    const wrapAt = Math.max(5_000, this.opts.maxCallMs - 8_000);
    this.timers.push(this.deps.setTimer(() => void this.wrapUp(), wrapAt));
    this.timers.push(this.deps.setTimer(() => void this.end('max_length', true), this.opts.maxCallMs + 4_000));
    const opening = [this.opts.disclosure, this.opts.openingText?.trim() || this.opts.greeting].filter(Boolean).join(' ');
    await this.record({ speaker: 'system', text: this.opts.disclosure });
    if (this.opts.openingText?.trim()) await this.record({ speaker: 'agent', text: this.opts.openingText.trim() });
    else if (this.opts.greeting) await this.record({ speaker: 'agent', text: this.opts.greeting });
    const audio = await this.synthesize(opening);
    if (!audio) return void this.fallback('tts_unavailable');
    this.play(audio, { interruptible: false });
  }

  /** One μ-law frame of caller audio. */
  onMedia(frame: Buffer): void {
    if (this.state === 'ended' || this.state === 'ending' || this.state === 'idle') return;
    for (let off = 0; off < frame.length; off += FRAME_BYTES) {
      const ev = this.vad.push(frame.subarray(off, Math.min(frame.length, off + FRAME_BYTES)));
      if (!ev) continue;
      if (this.state === 'speaking' && this.playback?.interruptible) {
        if (ev.type === 'speech_start') this.bargeSpeechMs = this.vad.currentSpeechMs;
        if (ev.type === 'speaking') this.bargeSpeechMs = ev.speechMs;
        if (this.bargeSpeechMs >= (this.opts.bargeInMs ?? VAD.bargeInMs)) this.bargeIn();
        continue;
      }
      if (this.state === 'listening' && ev.type === 'turn_end') {
        void this.handleUtterance(ev.audio, this.deps.now());
      }
    }
  }

  /** The provider echoed a mark: the audio before it finished playing. */
  onMark(name: string): void {
    if (!this.playback || name !== `pb-${this.playback.id}`) return;
    this.finishPlayback();
  }

  /** The caller (or the network) hung up. */
  async onHangup(): Promise<void> {
    await this.end('caller_hangup', false);
  }

  private async record(entry: TranscriptEntry): Promise<void> {
    this.transcript.push(entry);
    try { await this.deps.onTranscript(entry); } catch { /* the call goes on */ }
  }

  private async withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let handle: unknown;
    const t = new Promise<never>((_, reject) => { handle = this.deps.setTimer(() => reject(new TimeoutError('timeout')), ms); });
    try {
      return await Promise.race([p, t]);
    } finally {
      this.deps.clearTimer(handle);
    }
  }

  private async synthesize(text: string): Promise<Buffer | null> {
    try {
      const audio = await this.withTimeout(this.deps.tts(text), HARD_TIMEOUT_MS.tts);
      return audio && audio.length ? audio : null;
    } catch {
      return null;
    }
  }

  private play(audio: Buffer, o: { interruptible: boolean; endAfter?: VoiceEndReason }): void {
    this.stopPlayback(false);
    const chunkBytes = Math.max(FRAME_BYTES, Math.round((PLAYBACK_CHUNK_MS / 1000) * 8_000 / FRAME_BYTES) * FRAME_BYTES);
    const chunks: Buffer[] = [];
    for (let i = 0; i < audio.length; i += chunkBytes) chunks.push(audio.subarray(i, Math.min(audio.length, i + chunkBytes)));
    const id = ++this.playbackSeq;
    this.playback = { id, chunks, next: 0, startedAt: this.deps.now(), sentMs: 0, timer: null, interruptible: o.interruptible, endAfter: !!o.endAfter, doneTimer: null };
    this.endAfterPlayback = o.endAfter ?? null;
    this.state = 'speaking';
    this.bargeSpeechMs = 0;
    this.vad.reset();
    this.pump();
  }

  /** Send audio until it is PLAYBACK_LEAD_MS ahead of real time; then wait and send more; then the end mark. */
  private pump(): void {
    const pb = this.playback;
    if (!pb || this.state !== 'speaking') return;
    const elapsed = this.deps.now() - pb.startedAt;
    while (pb.next < pb.chunks.length && pb.sentMs - elapsed < PLAYBACK_LEAD_MS) {
      const chunk = pb.chunks[pb.next++];
      this.deps.sendAudio(chunk);
      pb.sentMs += (chunk.length / 8_000) * 1000;
    }
    if (pb.next < pb.chunks.length) {
      pb.timer = this.deps.setTimer(() => this.pump(), PLAYBACK_CHUNK_MS);
      return;
    }
    this.deps.sendMark(`pb-${pb.id}`);
    // If the provider never echoes the mark, end the playback when the audio must have finished.
    pb.doneTimer = this.deps.setTimer(() => { if (this.playback?.id === pb.id) this.finishPlayback(); }, Math.max(0, pb.sentMs - elapsed) + 2_500);
  }

  private stopPlayback(clear: boolean): void {
    if (!this.playback) return;
    this.deps.clearTimer(this.playback.timer);
    this.deps.clearTimer(this.playback.doneTimer);
    this.playback = null;
    if (clear) this.deps.clearAudio();
  }

  private finishPlayback(): void {
    this.stopPlayback(false);
    const after = this.endAfterPlayback;
    this.endAfterPlayback = null;
    if (after) return void this.end(after, true);
    this.state = 'listening';
    this.vad.reset();
  }

  private bargeIn(): void {
    if (!this.playback?.interruptible) return;
    this.deps.log('barge_in', { afterMs: Math.round(this.deps.now() - this.playback.startedAt) });
    this.stopPlayback(true);
    this.endAfterPlayback = null;
    this.state = 'listening';
    // Keep the detector's utterance in progress: the caller is mid-sentence.
  }

  private async handleUtterance(audio: Buffer, speechEndedAt: number): Promise<void> {
    this.state = 'thinking';
    const t0 = speechEndedAt;
    let text: string;
    try {
      text = String(await this.withTimeout(this.deps.stt(mulawToWav16k(audio)), HARD_TIMEOUT_MS.stt) ?? '').trim();
    } catch {
      return void this.fallback('stt_failed');
    }
    const tStt = this.deps.now();
    if (!text) {
      if (this.state === 'thinking') { this.state = 'listening'; this.vad.reset(); }
      return;
    }
    if (this.state !== 'thinking') return;
    await this.record({ speaker: 'caller', text });
    this.turns += 1;
    let result: VoiceTurnResult;
    try {
      result = await this.withTimeout(
        this.deps.turn([...this.transcript]),
        this.opts.turnTimeoutMs ?? HARD_TIMEOUT_MS.model,
      );
    } catch {
      return void this.fallback('model_failed');
    }
    const tModel = this.deps.now();
    if (this.state !== 'thinking') return;
    if (result.passToOwner && this.ownerRequests < (this.opts.maxOwnerRequests ?? 3)) {
      this.ownerRequests += 1;
      try { await this.deps.onOwnerRequest(result.passToOwner); } catch { /* the call goes on */ }
    }
    let say = result.say;
    let endAfter: VoiceEndReason | undefined;
    if (result.endCall) endAfter = 'agent_goodbye';
    if (this.turns >= this.opts.maxTurns) {
      say = `${say} ${this.opts.goodbye}`.trim();
      endAfter = 'max_turns';
    }
    await this.record({ speaker: 'agent', text: say });
    const audioOut = await this.synthesize(say);
    if (!audioOut) return void this.fallback('tts_failed');
    if (this.state !== 'thinking') return;
    const tFirst = this.deps.now();
    const lat = { endpointing: VAD.endSilenceMs, stt: tStt - t0, model: tModel - tStt, tts: tFirst - tModel, total: tFirst - t0 + VAD.endSilenceMs };
    const modelBudget = this.opts.modelBudgetMs ?? LATENCY_BUDGET_MS.model;
    const totalBudget = this.opts.totalBudgetMs ?? LATENCY_BUDGET_MS.total;
    const over = lat.stt > LATENCY_BUDGET_MS.stt || lat.model > modelBudget || lat.tts > LATENCY_BUDGET_MS.ttsFirstAudio || lat.total > totalBudget;
    this.deps.log('turn_latency', { turn: this.turns, ...lat, overBudget: over });
    this.play(audioOut, { interruptible: true, ...(endAfter ? { endAfter } : {}) });
  }

  private async wrapUp(): Promise<void> {
    if (this.state === 'ended' || this.state === 'ending') return;
    await this.record({ speaker: 'agent', text: this.opts.maxLengthLine });
    const audio = await this.synthesize(this.opts.maxLengthLine);
    if (!audio || (this.state as State) === 'ended') return void this.end('max_length', true);
    this.play(audio, { interruptible: false, endAfter: 'max_length' });
  }

  private async fallback(why: string): Promise<void> {
    if (this.state === 'ended' || this.state === 'ending') return;
    this.deps.log('voicemail_fallback', { why });
    this.stopPlayback(true);
    this.state = 'ending';
    try { await this.deps.fallbackToVoicemail(); } catch { /* the provider hangs up on its own */ }
    await this.end('voicemail_fallback', false);
  }

  /** End the session once. `hangUp` asks the provider to end the call too. */
  async end(reason: VoiceEndReason, hangUp: boolean): Promise<void> {
    if (this.state === 'ended') return;
    this.state = 'ended';
    this.stopPlayback(false);
    for (const t of this.timers) this.deps.clearTimer(t);
    this.timers = [];
    if (hangUp) { try { await this.deps.hangup(); } catch { /* already gone */ } }
    const durationMs = this.startedAt ? this.deps.now() - this.startedAt : 0;
    this.deps.log('call_end', { reason, turns: this.turns, durationMs });
    try { await this.deps.onEnd({ reason, turns: this.turns, durationMs }); } catch { /* best effort */ }
  }
}

/** The call limits for one session: the cap, shortened when the month's minutes are nearly spent. */
export function sessionLimits(direction: 'inbound' | 'outbound', remainingMinutes: number): { maxTurns: number; maxCallMs: number } {
  const capSec = Math.min(TELEPHONY_LIMITS.maxCallSeconds, Math.max(30, remainingMinutes * 60));
  return { maxTurns: direction === 'outbound' ? TELEPHONY_LIMITS.maxOutboundTurns : TELEPHONY_LIMITS.maxTurns, maxCallMs: capSec * 1000 };
}
