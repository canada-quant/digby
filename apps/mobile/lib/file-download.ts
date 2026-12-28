/**
 * file-download — native Bearer-authenticated file download, server HEAD
 * Content-Type probing, base64 data-URI caching, iOS Quick Look preview
 * (`file.preview()`), native Share sheet, and durable chat-file multipart
 * upload using expo-file-system.
 */

import { Share } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import type { ChatFileMeta, DigbyApiClient } from '@digby/api';
import {
  classifyMediaMime,
  ensureFileExtension,
  extForMime,
  hasKnownFileExtension,
  mimeForFilename,
  normalizeMimeType,
  parseContentDispositionFilename,
  parseDataUri,
  resolveAbsoluteApiUrl,
  sanitizeDisplayFilename,
  urlSafeCacheFilename,
  type MediaKind,
} from './media-helpers';

export {
  classifyMediaMime,
  ensureFileExtension,
  extForMime,
  hasKnownFileExtension,
  mimeForFilename,
  parseContentDispositionFilename,
  parseDataUri,
  resolveAbsoluteApiUrl,
  sanitizeDisplayFilename,
  urlSafeCacheFilename,
};

export interface ProbedMediaMeta {
  contentType: string;
  kind: MediaKind;
  filename: string | null;
  status: number;
}

const MEDIA_META_CACHE = new Map<string, ProbedMediaMeta>();
const DOWNLOADED_CACHE = new Map<string, { uri: string; displayName: string; mimeType: string }>();

function cacheKeyForDownload(url: string, cacheKey?: string, fallbackExt?: string): string {
  return `${url}|${cacheKey ?? ''}|${fallbackExt ?? ''}`;
}

/**
 * Lightweight Bearer-authenticated `HEAD` probe to discover the real server
 * `Content-Type` and `Content-Disposition` filename for extensionless Digby
 * `/inline` or `/download` URLs (zero body downloaded). Cached in memory.
 */
export async function probeAuthedMediaMeta(opts: {
  api: DigbyApiClient;
  serverUrl: string;
  pathOrUrl: string;
}): Promise<ProbedMediaMeta> {
  const url = resolveAbsoluteApiUrl(opts.pathOrUrl, opts.serverUrl);
  const cached = MEDIA_META_CACHE.get(url);
  if (cached) return cached;

  const isSameOrigin = url.startsWith(opts.serverUrl.replace(/\/+$/, ''));
  let token = isSameOrigin ? await opts.api.freshAccessToken().catch(() => undefined) : undefined;

  const doHead = (tok: string | undefined) =>
    fetch(url, {
      method: 'HEAD',
      headers: tok ? { Authorization: `Bearer ${tok}` } : {},
    });

  let res = await doHead(token);
  if (res.status === 401 && isSameOrigin) {
    try {
      token = await opts.api.refresh();
      res = await doHead(token);
    } catch {
      // keep 401 response
    }
  }

  const contentType = normalizeMimeType(res.headers.get('content-type'));
  const filename = parseContentDispositionFilename(res.headers.get('content-disposition'));
  const meta: ProbedMediaMeta = {
    contentType,
    kind: res.ok ? classifyMediaMime(contentType) : 'file',
    filename,
    status: res.status,
  };
  if (res.ok || res.status === 415 || res.status === 404) {
    MEDIA_META_CACHE.set(url, meta);
  }
  return meta;
}

/**
 * Write a `data:...;base64,...` URI (or raw base64 + mimeType) to a URL-safe
 * cache file with a guaranteed extension so iOS Quick Look, Share ("Save Image"
 * / "Save Video"), `AVPlayer`, and `expo-audio` can open it natively.
 */
export async function writeBase64MediaToCache(opts: {
  dataOrUri: string;
  filename: string;
  mimeType?: string;
  fallbackExt?: string;
  cacheKey?: string;
}): Promise<File> {
  const parsed = parseDataUri(opts.dataOrUri);
  const mimeType = parsed?.mimeType || normalizeMimeType(opts.mimeType);
  const base64 = parsed ? parsed.base64 : opts.dataOrUri.replace(/\s+/g, '');
  const safeName = urlSafeCacheFilename(opts.filename, {
    mimeType,
    fallbackExt: opts.fallbackExt,
    cacheKey: opts.cacheKey || `b64-${Date.now().toString(36)}`,
  });
  const dir = new Directory(Paths.cache, 'digby-media');
  if (!dir.exists) {
    dir.create({ idempotent: true, intermediates: true });
  }
  const file = new File(dir, safeName);
  file.write(base64, { encoding: 'base64' });
  return file;
}

/**
 * Download an authenticated Digby file (or external URL) into a clean,
 * URL-safe cache file with a guaranteed real extension (resolved from
 * `mimeType`, server `HEAD` / `Content-Disposition`, `filename`, or
 * `fallbackExt`). Retries once after `api.refresh()` on HTTP 401.
 */
export async function downloadAuthedFileToCache(opts: {
  api: DigbyApiClient;
  serverUrl: string;
  pathOrUrl: string;
  filename: string;
  mimeType?: string;
  fallbackExt?: string;
  cacheKey?: string;
  onProgress?: (pct: number) => void;
}): Promise<File> {
  if (opts.pathOrUrl.startsWith('data:')) {
    return writeBase64MediaToCache({
      dataOrUri: opts.pathOrUrl,
      filename: opts.filename,
      mimeType: opts.mimeType,
      fallbackExt: opts.fallbackExt,
      cacheKey: opts.cacheKey,
    });
  }

  const url = resolveAbsoluteApiUrl(opts.pathOrUrl, opts.serverUrl);
  const memKey = cacheKeyForDownload(url, opts.cacheKey, opts.fallbackExt);
  const existing = DOWNLOADED_CACHE.get(memKey);
  if (existing) {
    try {
      const f = new File(existing.uri);
      if (f.exists && (f.size ?? 0) > 0) {
        opts.onProgress?.(100);
        return f;
      }
    } catch {
      // stale entry — re-download
    }
    DOWNLOADED_CACHE.delete(memKey);
  }

  const isSameOrigin = url.startsWith(opts.serverUrl.replace(/\/+$/, ''));

  // If the caller's filename has no recognized extension and no mimeType was
  // provided, run a fast HEAD probe so we stamp the real extension (.mp3,
  // .mp4, .pdf, .png, etc.) BEFORE saving — required by iOS AVPlayer,
  // Quick Look (QLPreviewController), and Share ("Save Image"/"Save Video").
  let resolvedMime = normalizeMimeType(opts.mimeType);
  let resolvedName = opts.filename;
  const tentativeExt = extForMime(resolvedMime);
  const alreadyHasExt = hasKnownFileExtension(resolvedName);

  if (!resolvedMime && !alreadyHasExt && !opts.fallbackExt) {
    const probed = await probeAuthedMediaMeta({ api: opts.api, serverUrl: opts.serverUrl, pathOrUrl: url }).catch(
      () => null
    );
    if (probed?.contentType) resolvedMime = probed.contentType;
    if (probed?.filename) resolvedName = probed.filename;
  }

  const safeName = urlSafeCacheFilename(resolvedName, {
    mimeType: resolvedMime || (tentativeExt ? opts.mimeType : undefined),
    fallbackExt: opts.fallbackExt,
    cacheKey: opts.cacheKey,
  });

  const dir = new Directory(Paths.cache, 'digby-media');
  if (!dir.exists) {
    dir.create({ idempotent: true, intermediates: true });
  }
  const dest = new File(dir, safeName);

  const runDownload = async (tok: string | undefined): Promise<File> =>
    File.downloadFileAsync(url, dest, {
      idempotent: true,
      ...(tok ? { headers: { Authorization: `Bearer ${tok}` } } : {}),
      ...(opts.onProgress
        ? {
            onProgress: ({ bytesWritten, totalBytes }) => {
              if (totalBytes > 0) {
                opts.onProgress!(Math.min(100, Math.round((bytesWritten / totalBytes) * 100)));
              }
            },
          }
        : {}),
    });

  let token = isSameOrigin ? await opts.api.freshAccessToken().catch(() => undefined) : undefined;
  let downloaded: File;
  try {
    downloaded = await runDownload(token);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isSameOrigin && /\b401\b/.test(msg)) {
      token = await opts.api.refresh();
      downloaded = await runDownload(token);
    } else {
      throw err;
    }
  }

  DOWNLOADED_CACHE.set(memKey, {
    uri: downloaded.uri,
    displayName: ensureFileExtension(resolvedName, { mimeType: resolvedMime, fallbackExt: opts.fallbackExt }),
    mimeType: resolvedMime || mimeForFilename(safeName),
  });
  return downloaded;
}

/**
 * Download a file with Bearer auth (or write a `data:` URI) and open it
 * natively via iOS Quick Look / Android ACTION_VIEW (`file.preview()`),
 * falling back to the native Share sheet.
 */
export async function downloadAndPreviewFile(opts: {
  api: DigbyApiClient;
  serverUrl: string;
  pathOrUrl: string;
  filename: string;
  mimeType?: string;
  fallbackExt?: string;
  cacheKey?: string;
  onProgress?: (pct: number) => void;
}): Promise<File> {
  const file = await downloadAuthedFileToCache(opts);
  const title = sanitizeDisplayFilename(opts.filename);
  const mime = normalizeMimeType(opts.mimeType) || mimeForFilename(file.name);
  try {
    if (await file.canPreview({ mimeType: mime !== 'application/octet-stream' ? mime : undefined })) {
      await file.preview({
        title,
        mimeType: mime !== 'application/octet-stream' ? mime : undefined,
      });
      return file;
    }
  } catch {
    // Fall through to native share sheet if Quick Look cannot open this type
  }
  await Share.share({ url: file.uri, title });
  return file;
}

/**
 * Download a file with Bearer auth (or write a `data:` URI) and open the
 * native Share / Save sheet (enables iOS "Save Image" & "Save Video").
 */
export async function downloadAndShareFile(opts: {
  api: DigbyApiClient;
  serverUrl: string;
  pathOrUrl: string;
  filename: string;
  mimeType?: string;
  fallbackExt?: string;
  cacheKey?: string;
  onProgress?: (pct: number) => void;
}): Promise<File> {
  const file = await downloadAuthedFileToCache(opts);
  await Share.share({ url: file.uri, title: sanitizeDisplayFilename(opts.filename) });
  return file;
}

/**
 * Durable multipart upload to POST /api/digby/chats/:chatId/files
 * (ticket b6952bd4: attaching an image/file directly to a real Gmail draft).
 */
export async function uploadDirectChatFile(opts: {
  api: DigbyApiClient;
  serverUrl: string;
  chatId: string;
  uri: string;
  filename: string;
  mimeType: string;
}): Promise<ChatFileMeta> {
  const token = await opts.api.freshAccessToken();
  const url = resolveAbsoluteApiUrl(
    `/api/digby/chats/${encodeURIComponent(opts.chatId)}/files`,
    opts.serverUrl
  );
  const form = new FormData();
  form.append('file', {
    uri: opts.uri,
    name: ensureFileExtension(opts.filename, { mimeType: opts.mimeType }),
    type: opts.mimeType || mimeForFilename(opts.filename),
  } as unknown as Blob);

  const res = await fetch(url, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error((err as { error?: string } | null)?.error || `Upload failed (${res.status})`);
  }
  const body = (await res.json()) as { success?: boolean; file?: ChatFileMeta; data?: { file?: ChatFileMeta } };
  const row = body.file ?? body.data?.file;
  if (!row) throw new Error('Upload response missing file metadata');
  return row;
}
