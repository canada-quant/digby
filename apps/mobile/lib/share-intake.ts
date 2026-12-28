/**
 * iOS & Android Share Sheet intake parser & normalizer (C-Mobile-ShareSheet).
 *
 * Pure TypeScript (no React Native or Expo imports) so every security check
 * and parsing branch is exhaustively unit-tested under Node.
 *
 * Supported intake channels:
 *   1. Deep links: `digby://share?url=...&text=...&title=...&fileUri=...&mimeType=...&fileName=...`
 *      (works on both iOS — via Safari/Shortcuts Share Sheet handoff — and Android).
 *   2. Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` share intents (`text/plain`,
 *      `image/*`, `application/pdf`) via `DigbyNative.consumePendingShareIntent()`.
 *   3. iOS Share Extension App Group handoff (`group.ai.digby.mobile`, slot
 *      `digby.pendingShare.v1`, freshness-bounded to 2 minutes, matching
 *      `lib/pending-intent.ts`).
 *
 * Security invariants:
 *   - External URLs ONLY allow `http:` and `https:` without embedded credentials
 *     (rejects `javascript:`, `data:`, `file:`, `vbscript:`, `blob:`, `intent:`, etc.).
 *   - Local media attachments ONLY allow `file://` (without `..` path traversal)
 *     or Android `content://` URIs, restricted to allowlisted image MIME types
 *     and `application/pdf`, bounded to `MAX_SHARE_ATTACHMENT_BYTES` (20 MB) and
 *     at most `MAX_SHARE_ATTACHMENTS` (4) files per share.
 */

export const MAX_SHARE_URL_LENGTH = 2048;
export const MAX_SHARE_TITLE_LENGTH = 200;
export const MAX_SHARE_TEXT_LENGTH = 12_000;
export const MAX_SHARE_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_SHARE_ATTACHMENTS = 4;

/** App Group key for future iOS Share Extension handoff (group.ai.digby.mobile). */
export const PENDING_SHARE_SLOT = 'digby.pendingShare.v1';
export const PENDING_SHARE_MAX_AGE_MS = 2 * 60 * 1000;

export type ShareAttachmentKind = 'image' | 'pdf';

export interface ShareAttachment {
  uri: string;
  mimeType: string;
  filename: string;
  kind: ShareAttachmentKind;
  sizeBytes?: number;
}

export type ShareRejectReason =
  | 'unsafe_url'
  | 'unsafe_attachment_uri'
  | 'unsupported_attachment_type'
  | 'attachment_too_large'
  | 'invalid_attachment_size'
  | 'too_many_attachments';

export interface NormalizedSharePayload {
  url?: string;
  title?: string;
  text?: string;
  attachments: ShareAttachment[];
  rejectedReasons: ShareRejectReason[];
  source: 'deep-link' | 'android-intent' | 'ios-handoff' | 'manual';
}

export interface RawShareAttachmentInput {
  uri?: unknown;
  mimeType?: unknown;
  filename?: unknown;
  fileName?: unknown;
  sizeBytes?: unknown;
  size?: unknown;
}

export interface RawShareInput {
  url?: unknown;
  title?: unknown;
  subject?: unknown;
  text?: unknown;
  fileUri?: unknown;
  mimeType?: unknown;
  fileName?: unknown;
  fileSize?: unknown;
  streamUri?: unknown;
  streamUris?: unknown;
  attachments?: unknown;
  source?: NormalizedSharePayload['source'];
}

export interface AndroidShareIntentRaw {
  action?: string | null;
  type?: string | null;
  text?: string | null;
  subject?: string | null;
  title?: string | null;
  streamUri?: string | null;
  streamName?: string | null;
  streamSize?: number | null;
  streamUris?: Array<{ uri: string; mimeType?: string | null; fileName?: string | null; sizeBytes?: number | null }> | null;
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;

const ALLOWED_IMAGE_MIMES = new Map<string, string>([
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/png', 'image/png'],
  ['image/webp', 'image/webp'],
  ['image/gif', 'image/gif'],
  ['image/heic', 'image/heic'],
  ['image/heif', 'image/heif'],
]);

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
};

const MIME_TO_DEFAULT_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
};

const DANGEROUS_STANDALONE_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob|about|intent):/i;
const EMBEDDED_HTTP_URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/i;

function cleanText(raw: unknown, maxLen: number, singleLine = false): string {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(CONTROL_CHARS_RE, '');
  if (singleLine) {
    s = s.replace(/\s+/g, ' ');
  } else {
    s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }
  s = s.trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen).trimEnd() : s;
}

/**
 * Validate and normalize an external web URL for sharing into Digby.
 * Allows ONLY `http:` and `https:` without userinfo credentials. Pure.
 */
export function sanitizeSharedExternalUrl(raw: unknown): { ok: true; url: string } | { ok: false; empty: boolean } {
  if (typeof raw !== 'string') return { ok: false, empty: true };
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return { ok: false, empty: true };
  if (trimmed.length > MAX_SHARE_URL_LENGTH) return { ok: false, empty: false };
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      return { ok: false, empty: false };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, empty: false };
    }
    if (!parsed.hostname) return { ok: false, empty: false };
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, empty: false };
  }
}

function extensionFromNameOrUri(filename: string, uri: string): string {
  const cleanSource = (filename || uri).split(/[?#]/, 1)[0];
  const lastSegment = cleanSource.split('/').pop() ?? '';
  const dot = lastSegment.lastIndexOf('.');
  if (dot <= 0 || dot === lastSegment.length - 1) return '';
  return lastSegment.slice(dot + 1).toLowerCase();
}

function resolveAllowedAttachmentMime(declaredMime: string, filename: string, uri: string): string | null {
  const base = declaredMime.split(';', 1)[0].trim().toLowerCase();
  if (base === 'application/pdf') return 'application/pdf';
  const mappedImg = ALLOWED_IMAGE_MIMES.get(base);
  if (mappedImg) return mappedImg;

  // Allow generic / wildcard MIME only when a supported extension confirms the format.
  if (!base || base === 'application/octet-stream' || base === 'image/*' || base === '*/*') {
    const ext = extensionFromNameOrUri(filename, uri);
    const fromExt = EXT_TO_MIME[ext];
    if (fromExt) {
      if (base === 'image/*' && !fromExt.startsWith('image/')) return null;
      return fromExt;
    }
    if (base === 'image/*') return 'image/jpeg';
  }
  return null;
}

function sanitizeAttachmentFilename(rawName: string, uri: string, mimeType: string): string {
  const candidate = rawName.replace(CONTROL_CHARS_RE, '').trim();
  const fromUri = (() => {
    try {
      const base = uri.split(/[?#]/, 1)[0].split('/').pop() ?? '';
      return decodeURIComponent(base).replace(CONTROL_CHARS_RE, '').trim();
    } catch {
      return '';
    }
  })();

  const raw = (candidate || fromUri).replace(/[/\\]+/g, '_').replace(/^\.+/, '').slice(0, 140);
  const ext = MIME_TO_DEFAULT_EXT[mimeType] ?? 'bin';
  if (!raw || raw === '_' || raw.length < 2) {
    return mimeType === 'application/pdf' ? 'shared-document.pdf' : `shared-image.${ext}`;
  }
  if (!raw.includes('.')) return `${raw}.${ext}`;
  return raw;
}

function isSafeLocalAttachmentUri(uri: string): boolean {
  if (!uri || uri.length > MAX_SHARE_URL_LENGTH || /\0/.test(uri)) return false;
  const lower = uri.toLowerCase();
  if (lower.startsWith('content://')) {
    return uri.length > 'content://'.length && !/\s/.test(uri);
  }
  if (lower.startsWith('file://')) {
    const pathPart = uri.slice('file://'.length).split(/[?#]/, 1)[0];
    if (!pathPart || !pathPart.startsWith('/')) return false;
    let decoded = pathPart;
    try {
      decoded = decodeURIComponent(pathPart);
    } catch {
      return false;
    }
    const segments = decoded.split('/');
    if (segments.some((seg) => seg === '..')) return false;
    return true;
  }
  return false;
}

/** Validate and normalize a single local media attachment (photo or PDF). Pure. */
export function validateShareAttachment(
  raw: RawShareAttachmentInput
): { ok: true; attachment: ShareAttachment } | { ok: false; reason: ShareRejectReason } {
  const uri = typeof raw.uri === 'string' ? raw.uri.replace(CONTROL_CHARS_RE, '').trim() : '';
  if (!isSafeLocalAttachmentUri(uri)) {
    return { ok: false, reason: 'unsafe_attachment_uri' };
  }

  const rawSize = raw.sizeBytes ?? raw.size;
  let sizeBytes: number | undefined;
  if (rawSize !== undefined && rawSize !== null && rawSize !== '') {
    const parsedSize = typeof rawSize === 'number' ? rawSize : Number(rawSize);
    if (!Number.isFinite(parsedSize) || parsedSize < 0) {
      return { ok: false, reason: 'invalid_attachment_size' };
    }
    if (parsedSize > MAX_SHARE_ATTACHMENT_BYTES) {
      return { ok: false, reason: 'attachment_too_large' };
    }
    sizeBytes = Math.round(parsedSize);
  }

  const rawFilename =
    typeof raw.filename === 'string'
      ? raw.filename
      : typeof raw.fileName === 'string'
        ? raw.fileName
        : '';
  const declaredMime = typeof raw.mimeType === 'string' ? raw.mimeType : '';
  const mimeType = resolveAllowedAttachmentMime(declaredMime, rawFilename, uri);
  if (!mimeType) {
    return { ok: false, reason: 'unsupported_attachment_type' };
  }

  const filename = sanitizeAttachmentFilename(rawFilename, uri, mimeType);
  const kind: ShareAttachmentKind = mimeType === 'application/pdf' ? 'pdf' : 'image';
  return {
    ok: true,
    attachment: {
      uri,
      mimeType,
      filename,
      kind,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    },
  };
}

function addReason(reasons: ShareRejectReason[], reason: ShareRejectReason): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

/**
 * Core normalizer for any incoming share payload (deep link, Android intent,
 * iOS App Group handoff, or manual entry). Pure, total, never throws.
 */
export function normalizeSharePayload(input: RawShareInput): NormalizedSharePayload {
  const rejectedReasons: ShareRejectReason[] = [];
  const source = input.source ?? 'deep-link';

  const title = cleanText(input.title ?? input.subject, MAX_SHARE_TITLE_LENGTH, true) || undefined;
  let text = cleanText(input.text, MAX_SHARE_TEXT_LENGTH, false) || undefined;
  let url: string | undefined;

  if (input.url !== undefined && input.url !== null && String(input.url).trim() !== '') {
    const checked = sanitizeSharedExternalUrl(input.url);
    if (checked.ok) {
      url = checked.url;
    } else if (!checked.empty) {
      addReason(rejectedReasons, 'unsafe_url');
    }
  }

  // Android ACTION_SEND (Chrome/Safari/Mail) frequently places the shared URL in EXTRA_TEXT.
  if (!url && text) {
    const trimmed = text.trim();
    if (DANGEROUS_STANDALONE_SCHEME_RE.test(trimmed) && !/\s/.test(trimmed)) {
      addReason(rejectedReasons, 'unsafe_url');
      text = undefined;
    } else {
      const match = EMBEDDED_HTTP_URL_RE.exec(trimmed);
      if (match) {
        const candidate = match[0].replace(/[),.;!?]+$/, '');
        const checked = sanitizeSharedExternalUrl(candidate);
        if (checked.ok) {
          url = checked.url;
          // If text was solely that URL, clear text so the UI does not duplicate it.
          if (trimmed === match[0] || trimmed === candidate) {
            text = undefined;
          }
        }
      }
    }
  }

  // Collect candidate local media attachments.
  const rawAttachments: RawShareAttachmentInput[] = [];
  if (Array.isArray(input.attachments)) {
    for (const item of input.attachments) {
      if (item && typeof item === 'object') rawAttachments.push(item as RawShareAttachmentInput);
    }
  }
  const singleUri = input.fileUri ?? input.streamUri;
  if (typeof singleUri === 'string' && singleUri.trim()) {
    rawAttachments.push({
      uri: singleUri,
      mimeType: input.mimeType,
      filename: input.fileName,
      sizeBytes: input.fileSize,
    });
  }
  if (Array.isArray(input.streamUris)) {
    for (const item of input.streamUris) {
      if (typeof item === 'string' && item.trim()) {
        rawAttachments.push({ uri: item, mimeType: input.mimeType });
      } else if (item && typeof item === 'object') {
        rawAttachments.push(item as RawShareAttachmentInput);
      }
    }
  }

  const attachments: ShareAttachment[] = [];
  const seenUris = new Set<string>();
  for (const cand of rawAttachments) {
    if (attachments.length >= MAX_SHARE_ATTACHMENTS) {
      addReason(rejectedReasons, 'too_many_attachments');
      break;
    }
    const res = validateShareAttachment(cand);
    if (!res.ok) {
      addReason(rejectedReasons, res.reason);
      continue;
    }
    if (seenUris.has(res.attachment.uri)) continue;
    seenUris.add(res.attachment.uri);
    attachments.push(res.attachment);
  }

  return {
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    attachments,
    rejectedReasons,
    source,
  };
}

/** True when the normalized payload has at least one shareable item (URL, text, or attachment). */
export function hasShareContent(payload: NormalizedSharePayload | null | undefined): boolean {
  if (!payload) return false;
  return Boolean(payload.url || payload.text || payload.attachments.length > 0);
}

function firstParam(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}

/** Parse Expo Router search params from `/share?...` into a normalized share payload. Pure. */
export function parseShareSearchParams(
  params: Record<string, string | string[] | undefined>
): NormalizedSharePayload {
  return normalizeSharePayload({
    url: firstParam(params.url),
    title: firstParam(params.title),
    text: firstParam(params.text),
    fileUri: firstParam(params.fileUri),
    mimeType: firstParam(params.mimeType),
    fileName: firstParam(params.fileName),
    fileSize: firstParam(params.fileSize),
    source: 'deep-link',
  });
}

/** Parse a `digby://share?...` deep link directly into a normalized share payload. Pure. */
export function parseShareDeepLink(rawUrl: string): NormalizedSharePayload | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith('digby://share')) return null;
  const rest = trimmed.slice('digby://'.length);
  const [pathPart, queryPart = ''] = rest.split('?', 2);
  const segments = pathPart.split('#', 1)[0].split('/').filter(Boolean);
  if (segments.length !== 1 || segments[0] !== 'share') return null;

  const params: Record<string, string> = {};
  for (const pair of queryPart.split('#', 1)[0].split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const v = eq >= 0 ? pair.slice(eq + 1) : '';
    try {
      const key = decodeURIComponent(k);
      const val = decodeURIComponent(v.replace(/\+/g, '%20'));
      params[key] = val;
    } catch {
      return null;
    }
  }
  return parseShareSearchParams(params);
}

/** Normalize an Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` native bridge payload. Pure. */
export function normalizeAndroidShareIntent(raw: AndroidShareIntentRaw | null | undefined): NormalizedSharePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const hasAny = Boolean(
    raw.text || raw.subject || raw.title || raw.streamUri || (Array.isArray(raw.streamUris) && raw.streamUris.length > 0)
  );
  if (!hasAny) return null;

  return normalizeSharePayload({
    title: raw.title ?? raw.subject,
    text: raw.text,
    streamUri: raw.streamUri,
    mimeType: raw.type,
    fileName: raw.streamName,
    fileSize: raw.streamSize,
    streamUris: raw.streamUris,
    source: 'android-intent',
  });
}

/**
 * Verify and consume an iOS Share Extension App Group handoff payload
 * (`digby.pendingShare.v1`). Fail-closed on ID mismatch, expiry, or bad JSON. Pure.
 */
export function checkPendingShareHandoff(
  rawJson: string | null | undefined,
  expectedId: string,
  nowMs: number = Date.now()
): { ok: true; payload: NormalizedSharePayload } | { ok: false; reason: 'missing' | 'expired' | 'invalid' } {
  if (!rawJson || !expectedId) return { ok: false, reason: 'missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id !== expectedId) {
    return { ok: false, reason: 'missing' };
  }
  const rawTs = typeof obj.createdAt === 'number' ? obj.createdAt : typeof obj.time === 'number' ? obj.time : NaN;
  if (!Number.isFinite(rawTs)) return { ok: false, reason: 'invalid' };
  // Swift writes epoch seconds; JS writes epoch milliseconds.
  const tsMs = rawTs < 1e12 ? rawTs * 1000 : rawTs;
  const age = nowMs - tsMs;
  if (age < -30_000 || age > PENDING_SHARE_MAX_AGE_MS) {
    return { ok: false, reason: 'expired' };
  }

  const payload = normalizeSharePayload({
    url: obj.url,
    title: obj.title,
    text: obj.text,
    attachments: obj.attachments,
    fileUri: obj.fileUri,
    mimeType: obj.mimeType,
    fileName: obj.fileName,
    fileSize: obj.fileSize,
    source: 'ios-handoff',
  });
  return { ok: true, payload };
}

/** Extract a clean display hostname from a validated URL. Pure. */
export function shareUrlHostname(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/** Compose the final user message sent to Digby from a shared payload + optional instruction. Pure. */
export function buildSharedMessagePrompt(payload: NormalizedSharePayload, instruction?: string): string {
  const cleanInst = cleanText(instruction, 2000, false);
  const parts: string[] = [];

  if (cleanInst) {
    parts.push(cleanInst);
  }

  const contextLines: string[] = [];
  if (payload.title) contextLines.push(payload.title);
  if (payload.url) contextLines.push(payload.url);
  if (payload.text) contextLines.push(payload.text);

  if (contextLines.length > 0) {
    parts.push(contextLines.join('\n\n'));
  }

  if (parts.length === 0 && payload.attachments.length > 0) {
    const names = payload.attachments.map((a) => a.filename).join(', ');
    return `Please review the shared file${payload.attachments.length > 1 ? 's' : ''}: ${names}`;
  }

  return parts.join('\n\n');
}

/** Derive a concise human chat title for a new Side Chat created from a share payload. Pure. */
export function deriveSideChatTitle(payload: NormalizedSharePayload, instruction?: string): string {
  const candidate =
    payload.title ||
    (payload.url ? shareUrlHostname(payload.url) : '') ||
    payload.attachments[0]?.filename ||
    cleanText(instruction, 60, true) ||
    cleanText(payload.text, 60, true) ||
    'Shared item';
  const cleaned = candidate.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 60) return cleaned;
  return `${cleaned.slice(0, 59).trimEnd()}…`;
}

/** Format attachment file size cleanly for UI display. Pure. */
export function formatAttachmentBytes(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
