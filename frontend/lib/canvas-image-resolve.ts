/**
 * canvas-image-resolve — make app-origin file images render inside the HTML
 * canvas preview (ticket 404ca7e8).
 *
 * WHY THIS EXISTS. The html canvas preview runs canvas HTML inside a
 * `sandbox="allow-scripts"` srcDoc frame (HtmlCanvasPreview). A sandboxed
 * srcDoc frame has an OPAQUE origin, so a same-app `<img
 * src="/api/digby/files/<id>/inline">` inside it is a cross-site request that
 * carries no `cm_access` cookie (SameSite=lax) — the byte route answers 401
 * and the reader sees a broken "?" placeholder. No URL shape can fix that
 * from inside the frame; the bytes must be handed in.
 *
 * WHAT THIS DOES (parent-side, auth posture unchanged). Before the HTML is
 * posted into the frame, every app-file INLINE image URL (generated images'
 * /generated-files/<id>/inline and chat uploads' /files/<id>/inline, either
 * API prefix — history is never rewritten) is fetched WITH the Bearer token —
 * the same auth path the chat transcript's AuthedFileImage uses — and
 * rewritten to a `data:` URI. The sandboxed frame renders data URIs with no
 * network and no credential. Foreign/absolute non-app URLs are untouched
 * (they load normally in the frame), and so is every URL that fails to
 * resolve: the rewrite is a heal, never a new failure mode.
 *
 * Deliberately LEAF-LIKE (imported by HtmlCanvasPreview at render time and by
 * node-environment vitest): no component imports — the Bearer fetch and the
 * URL builders are local, mirroring fetchFileBlob / filesApi.inlineGeneratedUrl
 * / chatFilesApi.inlineUrl in their respective modules.
 *
 * Scope guards:
 *   - image MIME only (the fetched blob's type must be a renderable image,
 *     svg excluded — mirrors isBlobRenderableImage);
 *   - a per-image byte cap — a data URI lives in the DOM string, so an
 *     unbounded one would balloon memory;
 *   - a small LRU cache keyed by URL (generated files are immutable; uploads
 *     practically so) so canvas repaints and reopens do not refetch.
 */

import { API_PREFIX_PATH, API_PREFIX_PATH_SOURCE } from '@/lib/api-prefix';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
// ACCEPTANCE mirrors file-link-card.tsx: both API prefixes match because
// stored canvas content is never rewritten — a canvas saved before the
// `crossmodel`→`digby` rename carries the old prefix and must still render.
const GENERATED_INLINE_RE = new RegExp(`^${API_PREFIX_PATH_SOURCE}/generated-files/(${UUID})/inline/?$`);
const CHAT_INLINE_RE = new RegExp(`^${API_PREFIX_PATH_SOURCE}/files/(${UUID})/inline/?$`);
// Occurrences ANYWHERE in the document: <img src>, srcset entries, poster,
// CSS url(...) in style attributes and <style> blocks. The negative
// lookahead keeps `/inline/<more-path>` from matching.
const ANY_INLINE_URL_RE = new RegExp(`${API_PREFIX_PATH_SOURCE}/(?:generated-files|files)/${UUID}/inline(?![\\w/])`, 'g');

/** Byte cap for one image's data-URI rewrite — over it the URL is left as-is. */
export const CANVAS_IMAGE_DATA_URI_CAP_BYTES = 8 * 1024 * 1024;

/** Cache entries kept (each holds one image's data URI — bounded footprint). */
const CACHE_MAX_ENTRIES = 24;
const dataUriCache = new Map<string, string>();

export type CanvasFileTarget =
  | { kind: 'generated'; id: string }
  | { kind: 'chat-file'; id: string };

/** The app-file target a canvas image URL names, or null when it is not ours. */
export function canvasFileTargetFromUrl(rawUrl: string): CanvasFileTarget | null {
  if (!rawUrl) return null;
  let resolved: URL;
  try {
    // Resolve relative (root-relative) shapes against the app origin; the
    // matcher reads only the PATHNAME, so query strings are ignored.
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://canvas.invalid';
    resolved = new URL(rawUrl, base);
  } catch {
    return null;
  }
  // Review F2: an ABSOLUTE http(s) url must name OUR origin — a foreign host
  // whose path merely looks like an API route (https://evil.example/api/digby/
  // files/<uuid>/inline) must not make the parent Bearer-fetch anything.
  if (/^https?:/i.test(resolved.protocol) && typeof window !== 'undefined'
      && resolved.origin !== window.location.origin) {
    return null;
  }
  const pathname = resolved.pathname;
  const generated = GENERATED_INLINE_RE.exec(pathname);
  if (generated) return { kind: 'generated', id: generated[1] };
  const chatFile = CHAT_INLINE_RE.exec(pathname);
  if (chatFile) return { kind: 'chat-file', id: chatFile[1] };
  return null;
}

/** Absolute byte URL for a target — mirrors filesApi.inlineGeneratedUrl /
 *  chatFilesApi.inlineUrl (same apiBase fallback rule). */
function inlineByteUrl(target: CanvasFileTarget): string {
  const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
  const prefix = apiBase.replace(/\/api\/?$/, '');
  return target.kind === 'generated'
    ? `${prefix}${API_PREFIX_PATH}/generated-files/${target.id}/inline`
    : `${prefix}${API_PREFIX_PATH}/files/${target.id}/inline`;
}

/** Mime essence — parameters/case stripped, mirroring the backend's rule. */
const mimeEssence = (m: string) => (m || '').split(';', 1)[0].trim().toLowerCase();

/** May these bytes be rendered as an <img> from a data: URI? image/* except
 *  svg (scripting-capable) — mirrors isBlobRenderableImage. */
export function isDataUriRenderableImage(mimeType: string): boolean {
  const m = mimeEssence(mimeType);
  return m.startsWith('image/') && m !== 'image/svg+xml';
}

/** Bytes → data: URI (chunked base64; works in node, jsdom, and browsers). */
function bytesToDataUri(bytes: Uint8Array, mimeType: string): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${mimeEssence(mimeType) || 'application/octet-stream'};base64,${btoa(binary)}`;
}

/** Fetch a byte URL with the Bearer token (mirrors fetchFileBlob). */
async function fetchImageBytes(
  url: string,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  let token: string | null = null;
  try {
    token = typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
      ? window.localStorage.getItem('accessToken')
      : null;
  } catch {
    token = null;
  }
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    const headerMime = res.headers?.get?.('content-type') || '';
    if (typeof res.arrayBuffer === 'function') {
      return { bytes: new Uint8Array(await res.arrayBuffer()), mimeType: headerMime };
    }
    const blob = await res.blob();
    const ab = typeof blob.arrayBuffer === 'function'
      ? await blob.arrayBuffer()
      : await new Response(blob).arrayBuffer();
    return { bytes: new Uint8Array(ab), mimeType: headerMime || blob.type };
  } catch {
    return null;
  }
}

/** Fetch one app-file image URL as a data URI (cache + gates), or null. */
async function resolveOne(url: string, target: CanvasFileTarget, fetchImpl: typeof fetch): Promise<string | null> {
  const cached = dataUriCache.get(url);
  if (cached) {
    dataUriCache.delete(url); // LRU touch
    dataUriCache.set(url, cached);
    return cached;
  }
  const fetched = await fetchImageBytes(inlineByteUrl(target), fetchImpl);
  if (!fetched) return null;
  if (!isDataUriRenderableImage(fetched.mimeType)) return null;
  if (fetched.bytes.byteLength > CANVAS_IMAGE_DATA_URI_CAP_BYTES) return null;
  const dataUri = bytesToDataUri(fetched.bytes, fetched.mimeType);
  dataUriCache.set(url, dataUri);
  while (dataUriCache.size > CACHE_MAX_ENTRIES) {
    const oldest = dataUriCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    dataUriCache.delete(oldest);
  }
  return dataUri;
}

/** Test seam: drop the cache between tests. */
export function __clearCanvasImageCacheForTests(): void {
  dataUriCache.clear();
}

export interface CanvasImageResolution {
  html: string;
  /** How many app-file image URLs became data URIs. */
  resolved: number;
  /** How many were recognized but could not be fetched/gated (left as-is). */
  failed: number;
}

/**
 * Rewrite every app-file inline image URL in a canvas HTML document to an
 * authed data URI. Never throws: on any failure the original URL stays and
 * the caller renders what it always rendered.
 */
export async function resolveCanvasImages(
  html: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CanvasImageResolution> {
  if (!html) return { html, resolved: 0, failed: 0 };
  let targets: { url: string; target: CanvasFileTarget }[];
  try {
    const seen = new Set<string>();
    targets = [];
    for (const match of html.matchAll(ANY_INLINE_URL_RE)) {
      const url = match[0];
      if (seen.has(url)) continue;
      const target = canvasFileTargetFromUrl(url);
      if (target) {
        seen.add(url);
        targets.push({ url, target });
      }
    }
  } catch {
    return { html, resolved: 0, failed: 0 };
  }
  if (targets.length === 0) return { html, resolved: 0, failed: 0 };

  const dataUris = new Map<string, string>();
  let failed = 0;
  await Promise.all(
    targets.map(async ({ url, target }) => {
      try {
        const dataUri = await resolveOne(url, target, fetchImpl);
        if (dataUri) dataUris.set(url, dataUri);
        else failed += 1;
      } catch {
        failed += 1;
      }
    })
  );

  const rewritten = html.replace(ANY_INLINE_URL_RE, (url) => dataUris.get(url) ?? url);
  return { html: rewritten, resolved: dataUris.size, failed };
}
