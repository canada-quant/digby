/**
 * media-helpers — pure, React-Native-free MIME, filename, cache-path, and
 * media URL utilities shared by file-download.ts, ChatMediaViews.tsx,
 * StructuredPartsView.tsx, FrontierWorkspace.tsx, and Node unit tests.
 */

export type MediaKind = 'image' | 'video' | 'audio' | 'file';

const MIME_TO_EXT: Record<string, string> = {
  // Images
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  // Video
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/m4v': 'm4v',
  'video/webm': 'webm',
  'video/mpeg': 'mpg',
  // Audio
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/aacp': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/vorbis': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/webm': 'webm',
  // Documents & data
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-powerpoint': 'ppt',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/xml': 'xml',
  'application/xml': 'xml',
  'application/json': 'json',
  'application/zip': 'zip',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  csv: 'text/csv',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  zip: 'application/zip',
  py: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  js: 'text/plain',
  jsx: 'text/plain',
};

const KNOWN_EXT_RE =
  /\.(png|jpe?g|webp|gif|avif|heic|heif|bmp|svg|mp4|mov|m4v|webm|mpg|mpeg|mp3|wav|m4a|aac|ogg|oga|opus|flac|pdf|docx?|xlsx?|pptx?|csv|txt|md|markdown|json|xml|html?|zip|py|tsx?|jsx?)$/i;

export function normalizeMimeType(mimeType?: string | null): string {
  if (!mimeType) return '';
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function extForMime(mimeType?: string | null): string {
  const norm = normalizeMimeType(mimeType);
  if (!norm) return '';
  return MIME_TO_EXT[norm] ?? '';
}

export function mimeForFilename(filename?: string | null): string {
  const raw = (filename || '').trim().split('?')[0] ?? '';
  const m = /\.([a-z0-9]{2,8})$/i.exec(raw);
  if (!m) return 'application/octet-stream';
  return EXT_TO_MIME[m[1].toLowerCase()] ?? 'application/octet-stream';
}

export function classifyMediaMime(mimeType?: string | null): MediaKind {
  const norm = normalizeMimeType(mimeType);
  if (!norm) return 'file';
  if (norm === 'image/svg+xml') return 'file';
  if (norm.startsWith('image/')) return 'image';
  if (norm.startsWith('video/')) return 'video';
  if (norm.startsWith('audio/')) return 'audio';
  return 'file';
}

export function isIosUnsupportedVideo(opts: {
  mimeType?: string | null;
  filename?: string | null;
  url?: string | null;
}): boolean {
  const norm = normalizeMimeType(opts.mimeType);
  if (norm === 'video/webm') return true;
  if (opts.filename && /\.webm$/i.test(opts.filename.trim())) return true;
  if (opts.url && /\.webm(?:$|\?|#)/i.test(opts.url.trim())) return true;
  return false;
}

export function isIosUnsupportedAudio(opts: {
  mimeType?: string | null;
  filename?: string | null;
  url?: string | null;
}): boolean {
  const norm = normalizeMimeType(opts.mimeType);
  if (norm === 'audio/ogg' || norm === 'audio/opus' || norm === 'audio/vorbis' || norm === 'audio/webm') {
    return true;
  }
  if (opts.filename && /\.(?:ogg|oga|opus|webm)$/i.test(opts.filename.trim())) return true;
  if (opts.url && /\.(?:ogg|oga|opus|webm)(?:$|\?|#)/i.test(opts.url.trim())) return true;
  return false;
}

export function sanitizeDisplayFilename(name: string): string {
  const base = (name || 'file')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return base.slice(0, 100) || 'file';
}

export function hasKnownFileExtension(name: string): boolean {
  const clean = sanitizeDisplayFilename(name).replace(/\.+$/, '');
  return KNOWN_EXT_RE.test(clean);
}

/**
 * Guarantee a real, recognizable extension on a filename so iOS Quick Look
 * (`QLPreviewController`), iOS Share ("Save Image" / "Save Video"), and
 * `AVURLAsset` recognize the file's UTType.
 */
export function ensureFileExtension(
  name: string,
  opts?: { mimeType?: string | null; fallbackExt?: string }
): string {
  const clean = sanitizeDisplayFilename(name).replace(/\.+$/, '');
  const base = clean || 'file';
  if (KNOWN_EXT_RE.test(base)) return base;
  const ext = extForMime(opts?.mimeType) || (opts?.fallbackExt || '').replace(/^\./, '').toLowerCase();
  if (!ext) return base;
  return `${base}.${ext}`;
}

/**
 * Build an ASCII URL-safe filename (`[a-zA-Z0-9._-]`) with a guaranteed
 * extension. Required for iOS `[NSURL URLWithString:]` in `AVPlayer` and
 * `expo-audio`, which returns `nil` if a `file://` path has unencoded spaces
 * or non-ASCII characters (e.g. `Generated · "prompt"`).
 */
export function urlSafeCacheFilename(
  name: string,
  opts?: { mimeType?: string | null; fallbackExt?: string; cacheKey?: string }
): string {
  const withExt = ensureFileExtension(name, opts);
  const extMatch = KNOWN_EXT_RE.exec(withExt);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '';
  const stemRaw = ext ? withExt.slice(0, -ext.length) : withExt;
  const safeStem =
    stemRaw
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'file';
  const prefix = opts?.cacheKey
    ? `${opts.cacheKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)}-`
    : '';
  return `${prefix}${safeStem}${ext}`;
}

/**
 * Parse `filename` / RFC 5987 `filename*` out of an HTTP Content-Disposition header.
 */
export function parseContentDispositionFilename(header?: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
      if (decoded.trim()) return sanitizeDisplayFilename(decoded);
    } catch {
      // fall through
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i.exec(header);
  const raw = plain?.[1] ?? plain?.[2];
  if (raw && raw.trim()) return sanitizeDisplayFilename(raw.trim());
  return null;
}

export function resolveAbsoluteApiUrl(pathOrUrl: string, serverUrl: string): string {
  const trimmed = (pathOrUrl || '').trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = serverUrl.replace(/\/+$/, '');
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${base}${path}`;
}

export function appendQueryToken(absoluteUrl: string, token: string): string {
  const enc = encodeURIComponent(token);
  if (/[?&]token=/.test(absoluteUrl)) {
    return absoluteUrl.replace(/([?&])token=[^&#]*/, `$1token=${enc}`);
  }
  const hashIdx = absoluteUrl.indexOf('#');
  const base = hashIdx >= 0 ? absoluteUrl.slice(0, hashIdx) : absoluteUrl;
  const hash = hashIdx >= 0 ? absoluteUrl.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${enc}${hash}`;
}

const GENERATED_INLINE_RE =
  /^(?:https?:\/\/[^/]+)?\/api\/(?:digby|crossmodel)\/generated-files\/[0-9a-f-]{36}\/inline(?:\?.*)?$/i;

export function isGeneratedFilesInlineUrl(pathOrUrl: string): boolean {
  return GENERATED_INLINE_RE.test((pathOrUrl || '').trim());
}

export function parseDataUri(dataUri: string): { mimeType: string; base64: string } | null {
  const trimmed = (dataUri || '').trim();
  const m = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(trimmed);
  if (!m) return null;
  return {
    mimeType: normalizeMimeType(m[1]) || 'application/octet-stream',
    base64: m[2].replace(/\s+/g, ''),
  };
}
