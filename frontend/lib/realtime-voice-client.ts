/**
 * Full-Duplex Browser Realtime Voice Client (SOTA Phase 4C).
 *
 * Connects over WebSocket to `/api/digby/voice/realtime/ws` using the
 * `digby-voice.v1` subprotocol (relying on same-origin `cm_access` HttpOnly
 * cookie or optional `digby-auth.<jwt>` subprotocol — never URL query params).
 *
 * Captures 16 kHz mono PCM16 microphone audio via an inline AudioWorklet
 * (falling back gracefully to ScriptProcessorNode when AudioWorklet is
 * unavailable), streams binary PCM16 frames to the server VAD, and plays
 * incoming `audio_chunk` frames sequentially through Web Audio with instant
 * barge-in queue cancellation whenever the server emits `{ type: 'barge_in' }`.
 */

export type RealtimeVoiceState =
  | 'disconnected'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export interface RealtimeVoiceTranscript {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  turnId?: number;
  at: number;
}

export interface RealtimeVoiceClientOptions {
  /** Base WebSocket URL (defaults to current page origin `/api/digby/voice/realtime/ws`). */
  wsUrl?: string;
  /** Optional Bearer token passed via `Sec-WebSocket-Protocol` fallback (never query params). */
  accessToken?: string;
  voice?: string;
  ghost?: boolean;
  /** Optional chat ID so non-ghost voice turns persist to the conversation transcript. */
  chatId?: string | null;
  onStateChange?: (state: RealtimeVoiceState) => void;
  onTranscript?: (entry: RealtimeVoiceTranscript) => void;
  onMicLevel?: (rms: number) => void;
  onError?: (message: string) => void;
}

export const VOICE_SUBPROTOCOL = 'digby-voice.v1';

export function buildVoiceRealtimeWsUrl(originOrBase?: string): string {
  const base = originOrBase || (typeof window !== 'undefined' ? window.location.origin : 'https://digby.ai');
  const u = new URL(base);
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  u.pathname = '/api/digby/voice/realtime/ws';
  u.search = '';
  u.hash = '';
  return u.toString();
}

export function buildVoiceSubprotocols(accessToken?: string | null): string[] {
  const protos = [VOICE_SUBPROTOCOL];
  const tok = (accessToken ?? '').trim();
  if (tok && !/\s/.test(tok)) {
    protos.push(`digby-auth.${tok}`);
  }
  return protos;
}

/** Downsample Float32 audio buffer from `inputRate` to `targetRate` and encode as signed 16-bit LE PCM. */
export function float32ToPcm16(input: Float32Array, inputRate: number, targetRate = 16_000): Int16Array {
  if (inputRate <= 0 || input.length === 0) return new Int16Array(0);
  if (Math.abs(inputRate - targetRate) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  }
  const ratio = inputRate / targetRate;
  const newLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count++;
    }
    const sample = count > 0 ? sum / count : input[Math.min(start, input.length - 1)];
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

const WORKLET_PROCESSOR_SOURCE = `
class DigbyPcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      this.port.postMessage(new Float32Array(ch));
    }
    return true;
  }
}
registerProcessor('digby-pcm-capture', DigbyPcmCaptureProcessor);
`;

export class RealtimeVoiceClient {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private playbackQueue: Array<{ turnId: number; seq: number; bytes: ArrayBuffer }> = [];
  private activeTurnId = 0;
  private nextExpectedSeq = 0;
  private currentSource: AudioBufferSourceNode | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private playing = false;
  private state: RealtimeVoiceState = 'disconnected';
  private muted = false;
  private readonly opts: RealtimeVoiceClientOptions;

  constructor(opts: RealtimeVoiceClientOptions = {}) {
    this.opts = opts;
  }

  get currentState(): RealtimeVoiceState {
    return this.state;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  private setState(next: RealtimeVoiceState): void {
    if (this.state === next) return;
    this.state = next;
    this.opts.onStateChange?.(next);
  }

  async connect(): Promise<void> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.setState('connecting');

    const url = this.opts.wsUrl || buildVoiceRealtimeWsUrl();
    const protos = buildVoiceSubprotocols(this.opts.accessToken);

    await this.startMicCapture();

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, protos);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let settled = false;

      ws.onopen = () => {
        settled = true;
        ws.send(JSON.stringify({
          type: 'config',
          sampleRate: 16_000,
          ...(this.opts.voice ? { voice: this.opts.voice } : {}),
          ...(this.opts.chatId ? { chatId: this.opts.chatId } : {}),
          ghost: Boolean(this.opts.ghost),
        }));
        this.startPing();
        this.setState('listening');
        resolve();
      };
      ws.onerror = () => {
        this.stopPing();
        this.setState('error');
        if (settled) {
          this.opts.onError?.('Realtime voice connection interrupted.');
        } else {
          settled = true;
          reject(new Error('Realtime voice connection failed.'));
        }
      };
      ws.onclose = () => {
        this.stopPing();
        this.stopPlayback();
        this.stopMicCapture();
        this.ws = null;
        this.setState('disconnected');
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        this.handleServerMessage(ev.data);
      };
    });
  }

  private handleServerMessage(raw: string): void {
    let msg: Record<string, any>;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.type) {
      case 'state':
        if (typeof msg.turnId === 'number' && msg.turnId > this.activeTurnId) {
          this.activeTurnId = msg.turnId;
          this.nextExpectedSeq = 0;
        }
        if (msg.state === 'listening' || msg.state === 'thinking' || msg.state === 'speaking') {
          this.setState(msg.state);
        }
        break;
      case 'transcript':
        if (typeof msg.turnId === 'number' && msg.turnId > this.activeTurnId) {
          this.activeTurnId = msg.turnId;
          this.nextExpectedSeq = 0;
        }
        if ((msg.role === 'user' || msg.role === 'assistant') && typeof msg.text === 'string') {
          this.opts.onTranscript?.({
            id: `${msg.role}-${msg.turnId ?? Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role: msg.role,
            text: msg.text,
            turnId: typeof msg.turnId === 'number' ? msg.turnId : undefined,
            at: Date.now(),
          });
        }
        break;
      case 'barge_in':
        this.activeTurnId += 1;
        this.nextExpectedSeq = 0;
        this.stopPlayback();
        this.setState('listening');
        break;
      case 'audio_chunk':
        if (typeof msg.base64 === 'string' && msg.base64) {
          const chunkTurnId = typeof msg.turnId === 'number' ? msg.turnId : this.activeTurnId;
          if (chunkTurnId < this.activeTurnId) break; // Drop stale chunk from aborted turn after barge-in
          if (chunkTurnId > this.activeTurnId) {
            this.activeTurnId = chunkTurnId;
            this.nextExpectedSeq = 0;
            this.stopPlayback();
          }
          this.enqueueAudioBase64(msg.base64, typeof msg.seq === 'number' ? msg.seq : 0, chunkTurnId);
        }
        break;
      case 'error':
        this.opts.onError?.(String(msg.message || 'Voice error'));
        break;
      default:
        break;
    }
  }

  /** Send an explicit barge-in signal and drop any queued audio immediately. */
  bargeIn(): void {
    this.activeTurnId += 1;
    this.nextExpectedSeq = 0;
    this.stopPlayback();
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'barge_in' }));
    }
  }

  /** Manually commit the buffered speech utterance (push-to-talk). */
  commit(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'commit' }));
    }
  }

  /** Inject a typed utterance into the active realtime voice session. */
  sendText(text: string): void {
    const t = text.trim();
    if (t && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'text', text: t }));
    }
  }

  disconnect(): void {
    this.stopPing();
    this.stopPlayback();
    this.stopMicCapture();
    if (this.ws) {
      try { this.ws.close(1000, 'user hangup'); } catch { /* ignore */ }
      this.ws = null;
    }
    this.setState('disconnected');
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try { this.ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
      }
    }, 30_000);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private async startMicCapture(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone capture is not supported in this browser.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.mediaStream = stream;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    this.audioCtx = ctx;
    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;

    const sendFloatChunk = (samples: Float32Array) => {
      if (this.muted || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      let sumSq = 0;
      for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
      const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
      this.opts.onMicLevel?.(rms);
      const pcm = float32ToPcm16(samples, ctx.sampleRate, 16_000);
      if (pcm.byteLength > 0) {
        this.ws.send(pcm.buffer);
      }
    };

    if (ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' }));
        try {
          await ctx.audioWorklet.addModule(blobUrl);
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
        const node = new AudioWorkletNode(ctx, 'digby-pcm-capture');
        node.port.onmessage = (ev: MessageEvent) => {
          if (ev.data instanceof Float32Array) sendFloatChunk(ev.data);
        };
        source.connect(node);
        this.workletNode = node;
        return;
      } catch {
        // Fall through to ScriptProcessorNode fallback
      }
    }

    const proc = ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = (ev) => {
      sendFloatChunk(ev.inputBuffer.getChannelData(0));
    };
    source.connect(proc);
    proc.connect(ctx.destination);
    this.workletNode = proc;
  }

  private stopMicCapture(): void {
    try { this.sourceNode?.disconnect(); } catch { /* ignore */ }
    try { this.workletNode?.disconnect(); } catch { /* ignore */ }
    this.sourceNode = null;
    this.workletNode = null;
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
  }

  private enqueueAudioBase64(base64: string, seq: number, turnId = this.activeTurnId): void {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    this.playbackQueue.push({ turnId, seq, bytes: bytes.buffer });
    this.playbackQueue.sort((a, b) => a.turnId - b.turnId || a.seq - b.seq);
    if (!this.playing) void this.drainPlaybackQueue();
  }

  private async drainPlaybackQueue(): Promise<void> {
    if (this.playing) return;
    this.playing = true;
    try {
      while (this.playbackQueue.length > 0 && this.audioCtx) {
        // Wait briefly for an earlier seq if chunks arrived slightly out of order
        if (this.playbackQueue[0].turnId === this.activeTurnId && this.playbackQueue[0].seq > this.nextExpectedSeq) {
          await new Promise((r) => setTimeout(r, 40));
          if (!this.playbackQueue.length || !this.audioCtx) break;
        }
        const next = this.playbackQueue.shift()!;
        if (next.turnId < this.activeTurnId) continue;
        this.nextExpectedSeq = Math.max(this.nextExpectedSeq, next.seq + 1);
        if (this.audioCtx.state === 'suspended') {
          await this.audioCtx.resume().catch(() => undefined);
        }
        const decoded = await this.audioCtx.decodeAudioData(next.bytes.slice(0));
        if (next.turnId < this.activeTurnId) continue;
        await new Promise<void>((resolve) => {
          if (!this.audioCtx) { resolve(); return; }
          const src = this.audioCtx.createBufferSource();
          src.buffer = decoded;
          src.connect(this.audioCtx.destination);
          this.currentSource = src;
          src.onended = () => {
            if (this.currentSource === src) this.currentSource = null;
            resolve();
          };
          src.start();
        });
      }
    } catch {
      // Ignore decode interruption during barge-in/disconnect
    } finally {
      this.playing = false;
    }
  }

  private stopPlayback(): void {
    this.playbackQueue = [];
    if (this.currentSource) {
      try { this.currentSource.stop(); } catch { /* ignore */ }
      this.currentSource = null;
    }
    this.playing = false;
  }
}
