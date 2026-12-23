/**
 * Universal inbound voice memo media downloader, SHA-256 deduplicator,
 * ASR transcription pipeline, and optional Auto-TTS reply synthesizer.
 *
 * Supports:
 *   - WhatsApp Cloud API Graph media resolution + authenticated binary download
 *   - Slack `url_private_download` with Bearer token auth
 *   - Discord CDN attachments
 *
 * Security & operational invariants:
 *   - Every external URL passes `safe-fetch` SSRF protection (public http(s)
 *     only, DNS-checked public target, guarded HTTP(S) agents, redirect re-check,
 *     sensitive Authorization header stripped on cross-origin redirect).
 *   - Strict hard byte cap (default 10 MB) and timeout on every download.
 *   - SHA-256 content dedupe (`dedupeAudioBuffers`) avoids double-transcribing
 *     identical forwarded or retried audio attachments.
 *   - Fail-open: missing tokens, network hiccups, or unavailable ASR/TTS never
 *     crash message ingestion or block text reply delivery.
 */

import axios from 'axios';
import { createHash } from 'crypto';
import logger from '../../../utils/logger';
import {
  guardedHttpAgent,
  guardedHttpsAgent,
  SAFE_FETCH_MAX_REDIRECTS,
  safeFetchBlockedReason,
  safeFetchResolveVerdict,
  SafeFetchRefusedError,
} from '../safe-fetch';
import type { InboundAttachment } from './inbound.types';

export const INBOUND_MEDIA_MAX_BYTES = 10 * 1024 * 1024; // 10 MB hard cap
export const INBOUND_MEDIA_TIMEOUT_MS = 20_000;
export const INBOUND_MEDIA_MAX_AUDIO_PER_MSG = 3;
export const INBOUND_TTS_MAX_CHARS = 1_500;
export const WHATSAPP_GRAPH_API = 'https://graph.facebook.com/v21.0';

const AUDIO_EXT_RE = /\.(?:ogg|oga|opus|mp3|m4a|mp4a|wav|webm|aac|flac|amr|3gp|wma)$/i;

/** True when an attachment looks like a voice memo or audio clip. */
export function isAudioAttachment(att: Pick<InboundAttachment, 'contentType' | 'filename'> | null | undefined): boolean {
  if (!att) return false;
  const ct = String(att.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('audio/')) return true;
  if (ct === 'video/ogg' || ct === 'application/ogg') return true;
  return AUDIO_EXT_RE.test(String(att.filename ?? '').trim());
}

/** Compute hex SHA-256 digest of a Buffer. */
export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Deduplicate downloaded audio buffers by SHA-256 content hash while preserving
 * first-seen order.
 */
export function dedupeAudioBuffers<T extends { buffer: Buffer }>(
  items: readonly T[],
): Array<T & { sha256: string }> {
  const seen = new Set<string>();
  const out: Array<T & { sha256: string }> = [];
  for (const item of items) {
    if (!item?.buffer || item.buffer.length === 0) continue;
    const sha256 = sha256Buffer(item.buffer);
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    out.push({ ...item, sha256 });
  }
  return out;
}

export type MediaDownloadResult =
  | { ok: true; buffer: Buffer; contentType: string; sizeBytes: number; finalUrl: string }
  | { ok: false; reason: 'blocked_ssrf' | 'too_large' | 'empty' | 'not_configured' | 'http_error' | 'download_failed'; error?: string; status?: number };

export interface AuthenticatedMediaFetchOptions {
  url: string;
  authHeader?: string;
  maxBytes?: number;
  timeoutMs?: number;
  accept?: string;
  declaredSize?: number;
  /** Test/caller seam replacing the guarded HTTP GET after SSRF checks pass. */
  httpGet?: (url: string, config: Record<string, unknown>) => Promise<{ data: any; headers?: Record<string, any>; status?: number; request?: any }>;
  /** Test seam replacing DNS resolution check (defaults to `safeFetchResolveVerdict`). */
  resolveVerdict?: typeof safeFetchResolveVerdict;
}

/**
 * Bounded, SSRF-guarded media download with optional Authorization header.
 * Strips Authorization automatically if a redirect crosses origins.
 */
export async function downloadAuthenticatedMedia(
  opts: AuthenticatedMediaFetchOptions,
): Promise<MediaDownloadResult> {
  const url = String(opts.url ?? '').trim();
  const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? INBOUND_MEDIA_MAX_BYTES), INBOUND_MEDIA_MAX_BYTES);
  const timeoutMs = Math.max(500, opts.timeoutMs ?? INBOUND_MEDIA_TIMEOUT_MS);

  if (typeof opts.declaredSize === 'number' && opts.declaredSize > maxBytes) {
    return { ok: false, reason: 'too_large', error: `declared size ${opts.declaredSize} exceeds ${maxBytes}` };
  }

  const staticBlocked = safeFetchBlockedReason(url);
  if (staticBlocked) {
    return { ok: false, reason: 'blocked_ssrf', error: staticBlocked };
  }

  const resolve = opts.resolveVerdict ?? safeFetchResolveVerdict;
  const verdict = await resolve(url);
  if (verdict) {
    return { ok: false, reason: 'blocked_ssrf', error: verdict.reason };
  }

  let baseOrigin = '';
  try { baseOrigin = new URL(url).origin; } catch { return { ok: false, reason: 'blocked_ssrf', error: 'invalid URL' }; }

  const headers: Record<string, string> = {
    Accept: opts.accept ?? 'audio/*, application/octet-stream, */*;q=0.5',
    ...(opts.authHeader ? { Authorization: opts.authHeader } : {}),
  };

  const beforeRedirect = (options: any) => {
    const proto = String(options?.protocol ?? 'https:');
    const host = String(options?.hostname ?? options?.host ?? '').replace(/:\d+$/, '');
    const port = options?.port ? `:${options.port}` : '';
    const path = String(options?.path ?? '/');
    const targetUrl = `${proto}//${host}${port}${path}`;
    const hopBlocked = safeFetchBlockedReason(targetUrl);
    if (hopBlocked) {
      throw new SafeFetchRefusedError(`redirect hop refused (${hopBlocked})`, 'non-public');
    }
    try {
      const hopOrigin = new URL(targetUrl).origin;
      if (hopOrigin !== baseOrigin && options?.headers) {
        for (const k of Object.keys(options.headers)) {
          if (k.toLowerCase() === 'authorization' || k.toLowerCase() === 'cookie') {
            delete options.headers[k];
          }
        }
      }
    } catch { /* ignore */ }
  };

  try {
    const getter = opts.httpGet ?? ((u, cfg) => axios.get(u, cfg as any));
    const res = await getter(url, {
      responseType: 'arraybuffer',
      timeout: timeoutMs,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      maxRedirects: SAFE_FETCH_MAX_REDIRECTS,
      httpAgent: guardedHttpAgent,
      httpsAgent: guardedHttpsAgent,
      beforeRedirect,
      headers,
      validateStatus: () => true,
    });

    const status = typeof res.status === 'number' ? res.status : 200;
    if (status < 200 || status >= 300) {
      return { ok: false, reason: 'http_error', status, error: `HTTP ${status}` };
    }

    const contentLength = Number(res.headers?.['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, reason: 'too_large', error: `content-length ${contentLength} exceeds ${maxBytes}` };
    }

    const buffer = Buffer.isBuffer(res.data)
      ? res.data
      : res.data instanceof Uint8Array
        ? Buffer.from(res.data)
        : res.data instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(res.data))
          : Buffer.from(res.data ?? '');

    if (buffer.length === 0) {
      return { ok: false, reason: 'empty', error: 'empty media response' };
    }
    if (buffer.length > maxBytes) {
      return { ok: false, reason: 'too_large', error: `body ${buffer.length} exceeds ${maxBytes}` };
    }

    const contentType = String(res.headers?.['content-type'] ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const finalUrl = String(res.request?.res?.responseUrl || res.request?.responseURL || url);
    return { ok: true, buffer, contentType, sizeBytes: buffer.length, finalUrl };
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    if (err instanceof SafeFetchRefusedError || /refused non-public target/i.test(msg)) {
      return { ok: false, reason: 'blocked_ssrf', error: msg };
    }
    if (err?.code === 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED' || /maxContentLength/i.test(msg)) {
      return { ok: false, reason: 'too_large', error: msg };
    }
    return { ok: false, reason: 'download_failed', error: msg };
  }
}

export interface InboundMediaDeps {
  downloadMedia?: (opts: AuthenticatedMediaFetchOptions) => Promise<MediaDownloadResult>;
  fetchWhatsAppMeta?: (mediaId: string, token: string) => Promise<{ url?: string; mime_type?: string; file_size?: number } | null>;
  transcribeAudio?: (buf: Buffer, filename: string, mimeType: string) => Promise<string>;
}

/** Resolve WhatsApp Cloud Graph media id → download URL, then download with Bearer auth. */
export async function downloadWhatsAppMedia(
  mediaId: string,
  token: string,
  opts: { maxBytes?: number; timeoutMs?: number; deps?: InboundMediaDeps } = {},
): Promise<MediaDownloadResult> {
  if (!token || !mediaId) return { ok: false, reason: 'not_configured', error: 'missing WhatsApp token or media id' };
  const maxBytes = opts.maxBytes ?? INBOUND_MEDIA_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? INBOUND_MEDIA_TIMEOUT_MS;
  try {
    let meta: { url?: string; mime_type?: string; file_size?: number } | null = null;
    if (opts.deps?.fetchWhatsAppMeta) {
      meta = await opts.deps.fetchWhatsAppMeta(mediaId, token);
    } else {
      const res = await axios.get(`${WHATSAPP_GRAPH_API}/${encodeURIComponent(mediaId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: Math.min(timeoutMs, 10_000),
      });
      meta = res.data ?? null;
    }
    const mediaUrl = typeof meta?.url === 'string' ? meta.url.trim() : '';
    if (!mediaUrl) return { ok: false, reason: 'download_failed', error: 'WhatsApp Graph returned no media url' };
    const dl = opts.deps?.downloadMedia ?? downloadAuthenticatedMedia;
    const result = await dl({
      url: mediaUrl,
      authHeader: `Bearer ${token}`,
      maxBytes,
      timeoutMs,
      declaredSize: typeof meta?.file_size === 'number' ? meta.file_size : undefined,
    });
    if (result.ok && meta?.mime_type && result.contentType === 'application/octet-stream') {
      return { ...result, contentType: String(meta.mime_type).split(';')[0].trim().toLowerCase() };
    }
    return result;
  } catch (err: any) {
    return { ok: false, reason: 'download_failed', error: String(err?.message ?? err) };
  }
}

/**
 * Why a Slack private-file URL may NOT carry the bot Bearer token, or null.
 * Strict: https only, no embedded credentials, no non-443 port, and the host
 * must be `slack.com` or a subdomain (`*.slack.com`, e.g. `files.slack.com`).
 * Prevents an attachment-supplied URL from sending SLACK_BOT_TOKEN off-host.
 */
function slackDownloadBlockedReason(raw: string): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { return 'not a valid absolute URL'; }
  if (u.protocol !== 'https:') return `unsupported scheme ${u.protocol}`;
  if (u.username || u.password) return 'URL carries credentials';
  const host = u.hostname.toLowerCase();
  if (host !== 'slack.com' && !host.endsWith('.slack.com')) return `host ${host || '(empty)'} is not a Slack host`;
  if (u.port && u.port !== '443') return `non-standard port ${u.port}`;
  return null;
}

/** Download a Slack `url_private_download` file using Bot Bearer auth (Slack hosts only). */
export async function downloadSlackPrivateFile(
  urlPrivateDownload: string,
  botToken: string,
  opts: { maxBytes?: number; timeoutMs?: number; declaredSize?: number; deps?: InboundMediaDeps } = {},
): Promise<MediaDownloadResult> {
  if (!botToken || !urlPrivateDownload) {
    return { ok: false, reason: 'not_configured', error: 'missing Slack bot token or file download URL' };
  }
  const blocked = slackDownloadBlockedReason(urlPrivateDownload);
  if (blocked) {
    return { ok: false, reason: 'blocked_ssrf', error: blocked };
  }
  const dl = opts.deps?.downloadMedia ?? downloadAuthenticatedMedia;
  return dl({
    url: urlPrivateDownload,
    authHeader: `Bearer ${botToken}`,
    maxBytes: opts.maxBytes ?? INBOUND_MEDIA_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? INBOUND_MEDIA_TIMEOUT_MS,
    declaredSize: opts.declaredSize,
  });
}

/** Download a Discord CDN attachment URL with SSRF + byte cap protection. */
export async function downloadDiscordAttachment(
  attachmentUrl: string,
  opts: { maxBytes?: number; timeoutMs?: number; declaredSize?: number; deps?: InboundMediaDeps } = {},
): Promise<MediaDownloadResult> {
  if (!attachmentUrl) {
    return { ok: false, reason: 'not_configured', error: 'missing Discord attachment URL' };
  }
  const dl = opts.deps?.downloadMedia ?? downloadAuthenticatedMedia;
  return dl({
    url: attachmentUrl,
    maxBytes: opts.maxBytes ?? INBOUND_MEDIA_MAX_BYTES,
    timeoutMs: opts.timeoutMs ?? INBOUND_MEDIA_TIMEOUT_MS,
    declaredSize: opts.declaredSize,
  });
}

export interface InboundAudioTranscript {
  filename: string;
  sha256: string;
  transcript: string;
}

export interface InboundAudioPipelineResult {
  transcripts: InboundAudioTranscript[];
  /** Formatted transcript lines ready to merge into the inbound message text. */
  combinedText: string;
  errors: string[];
}

/**
 * Shared inbound voice-memo download → SHA-256 dedupe → ASR transcription pipeline
 * for WhatsApp, Slack, and Discord. Fail-open on any missing token or ASR outage.
 */
export async function transcribeInboundAudioAttachments(args: {
  channel: 'whatsapp' | 'slack' | 'discord';
  attachments: readonly InboundAttachment[];
  authToken?: string;
  maxBytes?: number;
  deps?: InboundMediaDeps;
}): Promise<InboundAudioPipelineResult> {
  const audioAtts = (args.attachments ?? []).filter(isAudioAttachment).slice(0, INBOUND_MEDIA_MAX_AUDIO_PER_MSG);
  if (audioAtts.length === 0) {
    return { transcripts: [], combinedText: '', errors: [] };
  }

  const downloaded: Array<{ filename: string; contentType: string; buffer: Buffer }> = [];
  const errors: string[] = [];

  for (const att of audioAtts) {
    let dl: MediaDownloadResult;
    if (args.channel === 'whatsapp') {
      if (!att.providerId || !args.authToken) {
        errors.push(`whatsapp:${att.filename}: skipped (missing media id or token)`);
        continue;
      }
      dl = await downloadWhatsAppMedia(att.providerId, args.authToken, { maxBytes: args.maxBytes, deps: args.deps });
    } else if (args.channel === 'slack') {
      if (!att.downloadUrl || !args.authToken) {
        errors.push(`slack:${att.filename}: skipped (missing downloadUrl or bot token)`);
        continue;
      }
      dl = await downloadSlackPrivateFile(att.downloadUrl, args.authToken, {
        maxBytes: args.maxBytes,
        declaredSize: att.size,
        deps: args.deps,
      });
    } else {
      if (!att.downloadUrl) {
        errors.push(`discord:${att.filename}: skipped (missing attachment URL)`);
        continue;
      }
      dl = await downloadDiscordAttachment(att.downloadUrl, {
        maxBytes: args.maxBytes,
        declaredSize: att.size,
        deps: args.deps,
      });
    }

    if (!dl.ok) {
      errors.push(`${args.channel}:${att.filename}: ${dl.reason}${dl.error ? ` (${dl.error})` : ''}`);
      continue;
    }

    const mime = att.contentType && att.contentType !== 'application/octet-stream'
      ? att.contentType
      : dl.contentType;
    downloaded.push({ filename: att.filename || 'voice.ogg', contentType: mime, buffer: dl.buffer });
  }

  const unique = dedupeAudioBuffers(downloaded);
  if (unique.length === 0) {
    return { transcripts: [], combinedText: '', errors };
  }

  const transcribe = args.deps?.transcribeAudio ?? (async (buf: Buffer, name: string, mime: string) => {
    const { transcribeAudio } = await import('../speech');
    return transcribeAudio(buf, name, mime);
  });

  const transcripts: InboundAudioTranscript[] = [];
  for (const item of unique) {
    try {
      const text = String((await transcribe(item.buffer, item.filename, item.contentType)) ?? '').trim();
      if (text) {
        transcripts.push({ filename: item.filename, sha256: item.sha256, transcript: text });
      }
    } catch (err: any) {
      const detail = String(err?.message ?? err).slice(0, 160);
      logger.warn(`inbound-media: ASR failed for ${args.channel} ${item.filename}: ${detail}`);
      errors.push(`${args.channel}:${item.filename}: asr_failed (${detail})`);
    }
  }

  const combinedText = transcripts
    .map((t) => `[Voice message transcript (${t.filename})]: ${t.transcript}`)
    .join('\n');

  return { transcripts, combinedText, errors };
}

/** Merge transcribed voice memo text into an existing inbound caption/body. */
export function mergeVoiceTranscriptIntoText(existingText: string, combinedTranscript: string): string {
  const base = String(existingText ?? '').trim();
  const tx = String(combinedTranscript ?? '').trim();
  if (!tx) return base;
  return base ? `${base}\n\n${tx}` : tx;
}

// ── Optional Auto-TTS reply synthesizer ──────────────────────────────────────

export type ChannelVoiceReplyResult =
  | { ok: true; audio: Buffer; mimeType: string; filename: string; spokenText: string }
  | { ok: false; skipped?: boolean; error?: string };

/** Clean markdown noise so Auto-TTS sounds natural rather than reading code fences or URLs aloud. */
export function prepareTextForChannelTts(text: string, maxChars = INBOUND_TTS_MAX_CHARS): string {
  let out = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' (code snippet omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[#*_~>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > maxChars) {
    const cut = out.lastIndexOf('.', maxChars);
    out = cut >= maxChars * 0.5 ? out.slice(0, cut + 1) : `${out.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return out;
}

/**
 * Optional Auto-TTS helper for messaging replies.
 * NEVER throws and NEVER blocks text delivery: returns `{ ok: false }` on any
 * TTS error or when Auto-TTS is not enabled.
 */
export async function synthesizeChannelVoiceReply(args: {
  text: string;
  enabled?: boolean;
  ghost?: boolean;
  voice?: string;
  format?: 'mp3' | 'wav';
  maxChars?: number;
  deps?: {
    textToSpeech?: (
      text: string,
      voice?: string,
      opts?: { ghost?: boolean; format?: 'mp3' | 'wav' },
    ) => Promise<{ audio?: Buffer; buffer?: Buffer; mimeType?: string; contentType?: string }>;
  };
}): Promise<ChannelVoiceReplyResult> {
  if (!args.enabled) {
    return { ok: false, skipped: true };
  }
  const spokenText = prepareTextForChannelTts(args.text, args.maxChars ?? INBOUND_TTS_MAX_CHARS);
  if (!spokenText) {
    return { ok: false, skipped: true };
  }
  try {
    const synth = args.deps?.textToSpeech ?? (async (t: string, v?: string, o?: { ghost?: boolean; format?: 'mp3' | 'wav' }) => {
      const { textToSpeech } = await import('../speech');
      return textToSpeech(t, v, o);
    });
    const res: { audio?: Buffer; buffer?: Buffer; mimeType?: string; contentType?: string } =
      await synth(spokenText, args.voice, { ghost: args.ghost, format: args.format ?? 'mp3' });
    const audio = res?.audio ?? res?.buffer;
    if (!audio || audio.length === 0) {
      return { ok: false, error: 'TTS returned empty audio' };
    }
    const mimeType = String(res.mimeType || res.contentType || (args.format === 'wav' ? 'audio/wav' : 'audio/mpeg'));
    const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : 'mp3';
    return {
      ok: true,
      audio,
      mimeType,
      filename: `digby-reply.${ext}`,
      spokenText,
    };
  } catch (err: any) {
    const detail = String(err?.message ?? err).slice(0, 160);
    logger.warn(`inbound-media: Auto-TTS synthesis failed (non-blocking): ${detail}`);
    return { ok: false, error: detail };
  }
}
