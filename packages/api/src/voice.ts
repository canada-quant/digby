/**
 * Voice API (/api/digby/transcribe, /api/digby/tts, /api/digby/tts/stream,
 * /api/digby/speech/ghost-status) — mirrors frontend/lib/api/digby.ts voiceApi for
 * React Native / shared clients.
 */

import { ApiError, type ApiEnvelope, type DigbyApiClient } from './client';

export interface SpeechScope {
  chatId?: string | null;
  ghost?: boolean;
}

export interface GhostSpeechStatus {
  asrSelfHosted: boolean;
  ttsSelfHosted: boolean;
}

export interface TtsResponse {
  audio: string;
  mimeType: string;
  model?: string;
  voice?: string;
}

export interface TtsStreamChunk {
  index: number;
  total: number;
  mimeType: string;
  audio: string;
}

export interface TtsStreamResult {
  delivered: number;
  model?: string;
  voice?: string;
  mimeType?: string;
  partial?: boolean;
}

export interface TranscribeOptions {
  /** Optional AbortSignal to cancel an in-flight transcription request. */
  signal?: unknown;
  /** Client-side request timeout in ms (defaults to 30s so dictation never spins forever). */
  timeoutMs?: number;
}

const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 30_000;

function extractVoiceErrorMessage(raw: string, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: string; details?: string; message?: string };
      const best = parsed.message || parsed.error || parsed.details;
      if (typeof best === 'string' && best.trim()) return best.trim();
    } catch {
      // keep raw text below
    }
  }
  return trimmed;
}

export interface TtsStreamOptions {
  voice?: string;
  scope?: SpeechScope;
  signal?: unknown;
  onChunk: (chunk: TtsStreamChunk) => void;
}

export interface TtsVoiceOption {
  id: string;
  label: string;
  tone: string;
}

/** Curated voices supported by Digby's built-in TTS seat (qwen3-tts-flash). */
export const TTS_VOICES: readonly TtsVoiceOption[] = [
  { id: 'Cherry', label: 'Cherry', tone: 'Warm' },
  { id: 'Serena', label: 'Serena', tone: 'Calm' },
  { id: 'Ethan', label: 'Ethan', tone: 'Clear' },
  { id: 'Jennifer', label: 'Jennifer', tone: 'Bright' },
  { id: 'Ryan', label: 'Ryan', tone: 'Deep' },
  { id: 'Katerina', label: 'Katerina', tone: 'Crisp' },
];

export const DEFAULT_TTS_VOICE_ID = 'Cherry';

function speechScopeBody(scope?: SpeechScope): { chatId?: string; ghost?: true } {
  const out: { chatId?: string; ghost?: true } = {};
  if (scope?.chatId) out.chatId = scope.chatId;
  if (scope?.ghost) out.ghost = true;
  return out;
}

function decodeUtf8Bytes(chunk: Uint8Array | string): string {
  if (typeof chunk === 'string') return chunk;
  const TD = (globalThis as unknown as { TextDecoder?: new () => { decode(b: Uint8Array, o?: { stream?: boolean }): string } }).TextDecoder;
  if (TD) return new TD().decode(chunk);
  let out = '';
  for (let i = 0; i < chunk.length; i += 1) out += String.fromCharCode(chunk[i]);
  return out;
}

interface NdjsonTtsEvent {
  type?: string;
  index?: number;
  total?: number;
  mimeType?: string;
  audio?: string;
  delivered?: number;
  model?: string;
  voice?: string;
  message?: string;
  partial?: boolean;
}

export function fetchVoice(client: DigbyApiClient) {
  const ttsSingle = async (text: string, voice?: string, scope?: SpeechScope): Promise<TtsResponse> => {
    const res = await client.request<{
      success?: boolean;
      audio?: string;
      mimeType?: string;
      model?: string;
      voice?: string;
      data?: TtsResponse;
    }>('/api/digby/tts', {
      method: 'POST',
      body: {
        text,
        ...(voice ? { voice } : {}),
        ...speechScopeBody(scope),
      },
    });
    return {
      audio: res.audio ?? res.data?.audio ?? '',
      mimeType: res.mimeType ?? res.data?.mimeType ?? 'audio/mpeg',
      model: res.model ?? res.data?.model,
      voice: res.voice ?? res.data?.voice,
    };
  };

  return {
    /** POST /api/digby/transcribe — base64 audio -> transcript text. */
    async transcribe(
      audio: string,
      mimeType: string,
      filename?: string,
      scope?: SpeechScope,
      opts?: TranscribeOptions
    ): Promise<string> {
      try {
        const res = await client.request<{ success?: boolean; text?: string; data?: { text?: string } }>(
          '/api/digby/transcribe',
          {
            method: 'POST',
            body: {
              audio,
              mimeType,
              filename,
              ...speechScopeBody(scope),
            },
            signal: opts?.signal,
            timeoutMs: opts?.timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS,
            proactiveRefresh: true,
          }
        );
        return (res.text ?? res.data?.text ?? '').trim();
      } catch (err) {
        if (err instanceof ApiError) {
          throw new ApiError(
            err.status,
            extractVoiceErrorMessage(err.message, `Transcription failed (${err.status})`),
            err.url,
            err.definitiveAuthFailure
          );
        }
        throw err;
      }
    },

    /** GET /api/digby/speech/ghost-status — whether ASR/TTS seats are self-hosted. */
    async ghostSpeechStatus(opts?: { timeoutMs?: number }): Promise<GhostSpeechStatus> {
      const res = await client.request<ApiEnvelope<GhostSpeechStatus>>('/api/digby/speech/ghost-status', {
        timeoutMs: opts?.timeoutMs ?? 6_000,
      });
      const d = res.data ?? (res as unknown as GhostSpeechStatus);
      return {
        asrSelfHosted: !!d?.asrSelfHosted,
        ttsSelfHosted: !!d?.ttsSelfHosted,
      };
    },

    /** POST /api/digby/tts — single-response TTS (legacy / fallback). */
    tts: ttsSingle,

    /**
     * POST /api/digby/tts/stream — progressive NDJSON TTS (ticket 2774d2b7).
     * Flushes audio sentence chunks as soon as each synthesizes (~1-3s first audio
     * instead of waiting 30-60s for the full response). Falls back cleanly to
     * POST /api/digby/tts on servers that predate /tts/stream (404/405).
     */
    async ttsStream(text: string, opts: TtsStreamOptions): Promise<TtsStreamResult> {
      const { baseUrl, doFetch } = client.transport;
      const url = `${baseUrl}/api/digby/tts/stream`;
      const bodyStr = JSON.stringify({
        text,
        ...(opts.voice ? { voice: opts.voice } : {}),
        ...speechScopeBody(opts.scope),
      });

      const open = async (token: string | undefined) => {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        return doFetch(url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: opts.signal,
        });
      };

      let token = await client.freshAccessToken();
      let res = await open(token);
      if (res.status === 401) {
        token = await client.refresh();
        res = await open(token);
      }

      // Older self-hosted servers without /tts/stream → fall back to single-shot /tts.
      if (res.status === 404 || res.status === 405) {
        const single = await ttsSingle(text, opts.voice, opts.scope);
        if (single.audio) {
          opts.onChunk({ index: 0, total: 1, mimeType: single.mimeType, audio: single.audio });
          return { delivered: 1, model: single.model, voice: single.voice, mimeType: single.mimeType };
        }
        return { delivered: 0, model: single.model, voice: single.voice, mimeType: single.mimeType };
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let msg = errText || `TTS failed (${res.status})`;
        try {
          const parsed = JSON.parse(errText) as { error?: string; message?: string };
          if (parsed.error || parsed.message) msg = parsed.error || parsed.message || msg;
        } catch {
          // non-JSON body
        }
        throw new ApiError(res.status, msg, url, res.status === 401);
      }

      let delivered = 0;
      let model: string | undefined;
      let voice: string | undefined;
      let mimeType: string | undefined;
      let partial = false;

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let ev: NdjsonTtsEvent;
        try {
          ev = JSON.parse(line) as NdjsonTtsEvent;
        } catch {
          return;
        }
        if (ev.type === 'ping') return;
        if (ev.type === 'chunk' && typeof ev.audio === 'string' && ev.audio.length > 0) {
          const idx = typeof ev.index === 'number' ? ev.index : delivered;
          const total = typeof ev.total === 'number' && ev.total > 0 ? ev.total : idx + 1;
          const mt = typeof ev.mimeType === 'string' && ev.mimeType ? ev.mimeType : 'audio/wav';
          delivered += 1;
          mimeType = mt;
          opts.onChunk({ index: idx, total, mimeType: mt, audio: ev.audio });
          return;
        }
        if (ev.type === 'done') {
          if (typeof ev.delivered === 'number') delivered = Math.max(delivered, ev.delivered);
          if (typeof ev.model === 'string') model = ev.model;
          if (typeof ev.voice === 'string') voice = ev.voice;
          if (typeof ev.mimeType === 'string') mimeType = ev.mimeType;
          return;
        }
        if (ev.type === 'error') {
          if (ev.partial || delivered > 0) {
            partial = true;
            return;
          }
          throw new ApiError(500, ev.message || 'Text-to-speech failed', url);
        }
      };

      const reader = res.body?.getReader?.();
      if (reader) {
        let buffer = '';
        const TD = (globalThis as unknown as { TextDecoder?: new () => { decode(b: Uint8Array, o?: { stream?: boolean }): string } }).TextDecoder;
        const decoder = TD ? new TD() : null;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) {
              const piece =
                typeof value === 'string'
                  ? value
                  : decoder
                    ? decoder.decode(value, { stream: true })
                    : decodeUtf8Bytes(value);
              buffer += piece;
              let nl = buffer.indexOf('\n');
              while (nl !== -1) {
                const line = buffer.slice(0, nl);
                buffer = buffer.slice(nl + 1);
                handleLine(line);
                nl = buffer.indexOf('\n');
              }
            }
          }
          if (buffer.trim()) handleLine(buffer);
        } finally {
          try {
            await reader.cancel?.();
          } catch {
            // ignore
          }
        }
      } else {
        // Fallback for non-streaming fetch implementations (e.g. unit tests / polyfills)
        const allText = await res.text();
        for (const line of allText.split('\n')) {
          handleLine(line);
        }
      }

      return { delivered, model, voice, mimeType, partial };
    },
  };
}
