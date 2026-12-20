/**
 * Telegram inbound media & attachment extraction (Phase 1B / G06).
 *
 * Turns inbound Telegram `photo`, `document`, `voice`, and `audio` payloads
 * into Digby's native chat-agent inputs (`userImages`, `documentText`,
 * `attachmentMeta`, and durable `ChatFile` records), enforcing the 10 MB file
 * cap (5 MB per image for vision validation) and failing gracefully with clean
 * human-facing messages when a file is oversized, unsupported, or ASR is
 * unavailable.
 *
 * Pure/lazy-import leaf: runtime extractors (PDF/Office/ASR/HEIC) are loaded
 * dynamically only when that media type actually arrives so keyless Jest suites
 * stay isolated.
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import {
  MAX_IMAGE_BYTES,
  sniffAudioMime,
  sniffMime,
  validateImages,
  type ChatImage,
} from '../../digby/coding/chat-images';
import { PPTX_MIME } from '../pptx-extract';
import type { LoadedUpload } from '../chat-files.service';
import type { Attachment } from '../upload.controller';
import {
  TELEGRAM_MAX_FILE_BYTES,
  downloadTelegramFile,
  redactBotToken,
  type DownloadTelegramFileOptions,
  type TelegramFileDownloadResult,
} from './telegram.service';

export const DEFAULT_IMAGE_PROMPT = "What's in this image?";
export const DEFAULT_DOCUMENT_PROMPT = 'Please review this attached file.';

const MAX_FILE_BYTES = TELEGRAM_MAX_FILE_BYTES ?? 10 * 1024 * 1024;
const sanitizeError = (input: string): string =>
  typeof redactBotToken === 'function'
    ? redactBotToken(input)
    : String(input ?? '').replace(/\/bot[^/\s?]+/g, '/bot[REDACTED]');

const MAX_EXTRACTED_CHARS = 50_000;
const MAX_XLSX_CHARS = 20_000;
const MAX_AGENT_DOC_CHARS = 30_000;
const TEXT_SNIFF_WINDOW = 8 * 1024;

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVoice {
  file_id: string;
  file_unique_id?: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudio {
  file_id: string;
  file_unique_id?: string;
  duration?: number;
  performer?: string;
  title?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMediaMessage {
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
}

export interface TelegramMediaDeps {
  downloadFile?: (fileId: string, opts?: DownloadTelegramFileOptions) => Promise<TelegramFileDownloadResult>;
  transcribeAudio?: (buf: Buffer, filename: string, mimeType: string) => Promise<string>;
  extractPdf?: (buf: Buffer, filename: string) => Promise<string>;
  extractDocx?: (buf: Buffer) => Promise<string>;
  extractXlsx?: (buf: Buffer) => Promise<string>;
  extractPptx?: (buf: Buffer) => Promise<string>;
  convertHeic?: (buf: Buffer) => Promise<Buffer | null>;
}

export type TelegramMediaResult =
  | {
      ok: true;
      prompt: string;
      userImages?: ChatImage[];
      documentText?: string;
      attachmentMeta?: Array<{ filename: string; type: string; uploadId?: string }>;
      uploadsToPersist?: LoadedUpload[];
    }
  | {
      ok: false;
      userMessage: string;
    };

/** True when the Telegram message carries any supported inbound media payload. */
export function hasTelegramMedia(message: any): boolean {
  if (!message || typeof message !== 'object') return false;
  return (
    (Array.isArray(message.photo) && message.photo.some((p: any) => typeof p?.file_id === 'string' && p.file_id.length > 0)) ||
    !!message.document?.file_id ||
    !!message.voice?.file_id ||
    !!message.audio?.file_id
  );
}

/**
 * Pick the highest-resolution photo variant within `maxBytes` (default 5 MB,
 * matching `coding/chat-images.ts` MAX_IMAGE_BYTES). If every variant declares
 * a size above `maxBytes`, returns `{ photo: smallest, exceedsCap: true }` so
 * the caller can reply with a clear size-cap message.
 */
export function pickBestTelegramPhoto(
  photos: TelegramPhotoSize[],
  maxBytes: number = MAX_IMAGE_BYTES,
): { photo: TelegramPhotoSize; exceedsCap: boolean } | null {
  const valid = photos.filter((p) => p && typeof p.file_id === 'string' && p.file_id.length > 0);
  if (valid.length === 0) return null;

  const score = (p: TelegramPhotoSize): number => {
    const area = (p.width ?? 0) * (p.height ?? 0);
    if (area > 0) return area;
    return p.file_size ?? 0;
  };

  const withinCap = valid.filter((p) => typeof p.file_size !== 'number' || p.file_size <= maxBytes);
  if (withinCap.length > 0) {
    withinCap.sort((a, b) => score(b) - score(a) || (b.file_size ?? 0) - (a.file_size ?? 0));
    return { photo: withinCap[0], exceedsCap: false };
  }

  // Every variant exceeds maxBytes — pick the smallest so caller can report cleanly.
  const sortedAsc = [...valid].sort((a, b) => (a.file_size ?? Infinity) - (b.file_size ?? Infinity));
  return { photo: sortedAsc[0], exceedsCap: true };
}

/** True when the leading 8 KB contain no NUL or binary control bytes (tab/LF/CR allowed). */
export function sniffIsTextBuffer(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, TEXT_SNIFF_WINDOW);
  for (let i = 0; i < end; i++) {
    const c = buffer[i];
    if (c === 0x00) return false;
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return false;
  }
  return true;
}

const EXT_MIME_MAP: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: PPTX_MIME,
  txt: 'text/plain',
  log: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/plain',
  json: 'application/json',
  xml: 'text/xml',
  md: 'text/markdown',
  markdown: 'text/markdown',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  sql: 'text/plain',
  html: 'text/plain',
  css: 'text/plain',
  js: 'text/plain',
  mjs: 'text/plain',
  cjs: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  py: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  sh: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

const TEXT_MIMES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/xml',
  'application/xml',
  'application/json',
]);

/** Resolve a Telegram document's effective MIME type using declared MIME, extension, and byte sniffing. */
export function resolveTelegramDocumentMime(
  filename: string,
  declaredMime: string | undefined,
  buffer: Buffer,
): string {
  const base = String(declaredMime ?? '').split(';')[0].trim().toLowerCase();
  const ext = (filename.split('.').pop() || '').toLowerCase();

  // Magic-byte sniff for common images/PDF/audio first when declared MIME is generic or mismatched.
  const sniffedImage = sniffMime(buffer);
  if (sniffedImage && (!base || base === 'application/octet-stream' || base.startsWith('image/'))) {
    return sniffedImage;
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  const sniffedAudio = sniffAudioMime(buffer);
  if (sniffedAudio && (!base || base === 'application/octet-stream' || base.startsWith('audio/'))) {
    return sniffedAudio;
  }

  let mime = base;
  if (!mime || mime === 'application/octet-stream') {
    mime = EXT_MIME_MAP[ext] || mime;
  }

  if (mime === 'image/heic' || mime === 'image/heif') return mime;
  if (TEXT_MIMES.has(mime)) return mime;
  if (mime.startsWith('text/') && sniffIsTextBuffer(buffer)) return 'text/plain';
  if ((!mime || mime === 'application/octet-stream') && buffer.length > 0 && sniffIsTextBuffer(buffer)) {
    return 'text/plain';
  }
  return mime || 'application/octet-stream';
}

/** Wrap extracted document/PDF text in the same source-of-truth block as chat-gate.ts (works for short files too). */
export function formatDocumentTextForAgent(filename: string, extractedText: string): string {
  const body = `[${filename}]\n${extractedText}`;
  const capped = body.length > MAX_AGENT_DOC_CHARS
    ? `${body.substring(0, MAX_AGENT_DOC_CHARS)}\n\n[… document truncated — ${body.length} chars total]`
    : body;
  return `═══ UPLOADED DOCUMENT CONTENT (use as source of truth) ═══\n${capped}\n═══ END DOCUMENT ═══`;
}

function mbLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function cleanFilename(name: string | undefined, fallback: string): string {
  const cleaned = String(name ?? '').replace(/[\r\n\0/\\]+/g, '_').trim();
  return cleaned.slice(0, 180) || fallback;
}

function filenameFromFilePath(filePath: string, fallback: string): string {
  const seg = filePath.split('/').pop() || '';
  return cleanFilename(seg, fallback);
}

async function handleImageBuffer(args: {
  buffer: Buffer;
  filename: string;
  declaredMime?: string;
  captionText: string;
  deps: TelegramMediaDeps;
}): Promise<TelegramMediaResult> {
  let { buffer, filename } = args;
  let mime = String(args.declaredMime ?? '').split(';')[0].trim().toLowerCase();

  if (mime === 'image/heic' || mime === 'image/heif' || /\.(heic|heif)$/i.test(filename)) {
    const convertHeic = args.deps.convertHeic
      ?? (async (buf: Buffer) => (await import('../heic')).convertHeicToJpeg(buf));
    const converted = await convertHeic(buffer);
    if (converted) {
      buffer = converted;
      mime = 'image/jpeg';
      filename = filename.replace(/\.(heic|heif)$/i, '.jpg');
    }
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      userMessage: `That image is too large to analyze (max ${mbLabel(MAX_IMAGE_BYTES)}). Try sending it as a compressed photo or smaller image.`,
    };
  }

  const sniffed = sniffMime(buffer);
  const mediaType = sniffed || mime;
  const base64 = buffer.toString('base64');
  const validated = validateImages([{ mediaType, data: base64, name: filename }]);
  if (!validated.ok) {
    return {
      ok: false,
      userMessage: `I couldn't process that image (${validated.error}). Please try sending a PNG, JPEG, WebP, or GIF.`,
    };
  }

  const uploadId = randomUUID();
  const attachment: Attachment = {
    type: 'image',
    filename,
    mimeType: validated.images[0].mediaType,
    base64,
  };

  return {
    ok: true,
    prompt: args.captionText || DEFAULT_IMAGE_PROMPT,
    userImages: validated.images,
    attachmentMeta: [{ filename, type: 'image', uploadId }],
    uploadsToPersist: [{ id: uploadId, attachment }],
  };
}

async function handleAudioBuffer(args: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  captionText: string;
  deps: TelegramMediaDeps;
}): Promise<TelegramMediaResult> {
  const { buffer, filename, mimeType, captionText, deps } = args;
  let transcript = '';
  try {
    const transcribe = deps.transcribeAudio
      ?? (async (buf: Buffer, name: string, mime: string) => {
        const { transcribeAudio } = await import('../speech');
        return transcribeAudio(buf, name, mime);
      });
    transcript = String((await transcribe(buffer, filename, mimeType)) ?? '').trim();
  } catch (err: any) {
    logger.warn(`Telegram audio transcription failed: ${sanitizeError(err?.message ?? String(err))}`);
    return {
      ok: false,
      userMessage: "Sorry, I couldn't transcribe that voice message right now. Please type your message instead.",
    };
  }

  if (!transcript) {
    return {
      ok: false,
      userMessage: "I couldn't make out any speech in that audio message. Please try recording again or typing your message.",
    };
  }

  const uploadId = randomUUID();
  const attachment: Attachment = {
    type: 'audio',
    filename,
    mimeType,
    base64: buffer.toString('base64'),
  };

  const prompt = captionText
    ? `${captionText}\n\n[Voice message transcript]: ${transcript}`
    : transcript;

  return {
    ok: true,
    prompt,
    attachmentMeta: [{ filename, type: 'audio', uploadId }],
    uploadsToPersist: [{ id: uploadId, attachment }],
  };
}

/**
 * Download and convert any inbound Telegram media (`photo`, `document`, `voice`,
 * `audio`) into Digby chat-agent inputs. When the message has no media, passes
 * `captionText` through unchanged.
 */
export async function extractTelegramMedia(
  message: TelegramMediaMessage,
  captionText: string,
  deps: TelegramMediaDeps = {},
): Promise<TelegramMediaResult> {
  const download = deps.downloadFile ?? downloadTelegramFile;

  // 1. Photo (pick highest resolution within image size cap)
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const picked = pickBestTelegramPhoto(message.photo, MAX_IMAGE_BYTES);
    if (!picked) {
      return { ok: false, userMessage: "I couldn't read that photo from Telegram. Please try sending it again." };
    }
    if (picked.exceedsCap) {
      return {
        ok: false,
        userMessage: `That photo is too large to analyze (max ${mbLabel(MAX_IMAGE_BYTES)}). Please send a smaller image.`,
      };
    }
    const dl = await download(picked.photo.file_id, {
      maxBytes: MAX_IMAGE_BYTES,
      declaredSize: picked.photo.file_size,
    });
    if (!dl.ok) {
      if (dl.reason === 'too_large') {
        return {
          ok: false,
          userMessage: `That photo is too large to analyze (max ${mbLabel(MAX_IMAGE_BYTES)}). Please send a smaller image.`,
        };
      }
      return { ok: false, userMessage: "Sorry, I couldn't download that photo from Telegram. Please try sending it again." };
    }
    const filename = filenameFromFilePath(dl.filePath, 'telegram-photo.jpg');
    return handleImageBuffer({ buffer: dl.buffer, filename, captionText, deps });
  }

  // 2. Document (images, PDF, DOCX/XLSX/PPTX, plain text/code, or audio sent as a file)
  if (message.document?.file_id) {
    const doc = message.document;
    const dl = await download(doc.file_id, {
      maxBytes: MAX_FILE_BYTES,
      declaredSize: doc.file_size,
    });
    if (!dl.ok) {
      if (dl.reason === 'too_large') {
        return {
          ok: false,
          userMessage: `That file is too large (max ${mbLabel(MAX_FILE_BYTES)}). Please send a smaller file.`,
        };
      }
      return { ok: false, userMessage: "Sorry, I couldn't download that file from Telegram. Please try sending it again." };
    }

    const filename = cleanFilename(doc.file_name, filenameFromFilePath(dl.filePath, 'document'));
    const mime = resolveTelegramDocumentMime(filename, doc.mime_type, dl.buffer);

    if (mime.startsWith('image/')) {
      return handleImageBuffer({ buffer: dl.buffer, filename, declaredMime: mime, captionText, deps });
    }

    if (mime.startsWith('audio/')) {
      return handleAudioBuffer({ buffer: dl.buffer, filename, mimeType: mime, captionText, deps });
    }

    const uploadId = randomUUID();
    const base64 = dl.buffer.toString('base64');

    if (mime === 'application/pdf') {
      const extractPdf = deps.extractPdf
        ?? (async (buf: Buffer, name: string) => (await import('../text-extract')).extractPdfUploadText(buf, name));
      const rawExtracted = (await extractPdf(dl.buffer, filename)).slice(0, MAX_EXTRACTED_CHARS).trim();
      const extractedText = rawExtracted
        || `[This is a scanned/image-based PDF with no extractable text. Filename: ${filename}.]`;
      const attachment: Attachment = {
        type: 'pdf',
        filename,
        mimeType: 'application/pdf',
        base64,
        extractedText,
      };
      return {
        ok: true,
        prompt: captionText || DEFAULT_DOCUMENT_PROMPT,
        documentText: formatDocumentTextForAgent(filename, extractedText),
        attachmentMeta: [{ filename, type: 'pdf', uploadId }],
        uploadsToPersist: [{ id: uploadId, attachment }],
      };
    }

    if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      const extractDocx = deps.extractDocx
        ?? (async (buf: Buffer) => (await import('../text-extract')).extractDocxText(buf));
      const extractedText = (await extractDocx(dl.buffer)).slice(0, MAX_EXTRACTED_CHARS).trim();
      const attachment: Attachment = { type: 'document', filename, mimeType: mime, base64, extractedText };
      return {
        ok: true,
        prompt: captionText || DEFAULT_DOCUMENT_PROMPT,
        documentText: formatDocumentTextForAgent(filename, extractedText || '[Empty document]'),
        attachmentMeta: [{ filename, type: 'document', uploadId }],
        uploadsToPersist: [{ id: uploadId, attachment }],
      };
    }

    if (mime === PPTX_MIME) {
      const extractPptx = deps.extractPptx
        ?? (async (buf: Buffer) => (await import('../text-extract')).extractPptxText(buf));
      const extractedText = (await extractPptx(dl.buffer)).slice(0, MAX_EXTRACTED_CHARS).trim();
      const attachment: Attachment = { type: 'document', filename, mimeType: mime, base64, extractedText };
      return {
        ok: true,
        prompt: captionText || DEFAULT_DOCUMENT_PROMPT,
        documentText: formatDocumentTextForAgent(filename, extractedText || '[Empty presentation]'),
        attachmentMeta: [{ filename, type: 'document', uploadId }],
        uploadsToPersist: [{ id: uploadId, attachment }],
      };
    }

    if (
      mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      mime === 'application/vnd.ms-excel'
    ) {
      const extractXlsx = deps.extractXlsx
        ?? (async (buf: Buffer) => (await import('../text-extract')).extractXlsxText(buf));
      const extractedText = (await extractXlsx(dl.buffer)).slice(0, MAX_XLSX_CHARS).trim();
      const attachment: Attachment = { type: 'document', filename, mimeType: mime, base64, extractedText };
      return {
        ok: true,
        prompt: captionText || DEFAULT_DOCUMENT_PROMPT,
        documentText: formatDocumentTextForAgent(filename, extractedText || '[Empty spreadsheet]'),
        attachmentMeta: [{ filename, type: 'document', uploadId }],
        uploadsToPersist: [{ id: uploadId, attachment }],
      };
    }

    if (TEXT_MIMES.has(mime)) {
      const { extractPlainText } = await import('../text-extract');
      const extractedText = extractPlainText(dl.buffer).slice(0, MAX_EXTRACTED_CHARS).trim();
      const attachment: Attachment = { type: 'document', filename, mimeType: mime, base64, extractedText };
      return {
        ok: true,
        prompt: captionText || DEFAULT_DOCUMENT_PROMPT,
        documentText: formatDocumentTextForAgent(filename, extractedText || '[Empty file]'),
        attachmentMeta: [{ filename, type: 'document', uploadId }],
        uploadsToPersist: [{ id: uploadId, attachment }],
      };
    }

    return {
      ok: false,
      userMessage: `I can't read "${filename}" yet — I support images, PDFs, Office documents (DOCX/XLSX/PPTX), plain text files, and voice/audio messages.`,
    };
  }

  // 3. Voice / Audio
  const voiceOrAudio = message.voice?.file_id
    ? { kind: 'voice' as const, item: message.voice }
    : message.audio?.file_id
      ? { kind: 'audio' as const, item: message.audio }
      : null;

  if (voiceOrAudio) {
    const { kind, item } = voiceOrAudio;
    const dl = await download(item.file_id, {
      maxBytes: MAX_FILE_BYTES,
      declaredSize: item.file_size,
    });
    if (!dl.ok) {
      if (dl.reason === 'too_large') {
        return {
          ok: false,
          userMessage: `That audio message is too large (max ${mbLabel(MAX_FILE_BYTES)}). Please send a shorter clip.`,
        };
      }
      return { ok: false, userMessage: "Sorry, I couldn't download that audio message from Telegram. Please try sending it again." };
    }
    const fallbackName = kind === 'voice' ? 'voice-note.ogg' : 'audio.mp3';
    const rawName = kind === 'audio' ? (item as TelegramAudio).file_name : undefined;
    const filename = cleanFilename(rawName, filenameFromFilePath(dl.filePath, fallbackName));
    const sniffed = sniffAudioMime(dl.buffer);
    const mimeType = (item.mime_type || '').split(';')[0].trim().toLowerCase()
      || sniffed
      || (kind === 'voice' ? 'audio/ogg' : 'audio/mpeg');
    return handleAudioBuffer({ buffer: dl.buffer, filename, mimeType, captionText, deps });
  }

  return { ok: true, prompt: captionText };
}
