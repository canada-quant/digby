/**
 * Live / replayed `image` SSE frame → transcript image part (2026-09-24 review).
 *
 * ONE mapping for both lanes: CodeSessionView's coding-lane frame handler and
 * plain-session's legacy normalizer used to rebuild the part with a field
 * whitelist (mediaType/data/name/source/pageUrl/app) that dropped the
 * generated-image fields — so the live figure rendered but had no Download /
 * Open row until a reload. The persisted part (agent.ts) and the crash-safe
 * partial (run-executor.ts) carry `url` + `fileId` + `prompt`; this helper
 * carries the same three, and accepts a frame with `url` but no `data`: the
 * durable log and the cross-instance mirror strip a generated image's base64
 * (durable-event-payload.ts), so a replayed frame renders from its lazy url
 * exactly like the persisted transcript part. Screenshots keep needing bytes.
 */

import type { MessagePart } from '@/lib/api/coding';

/** Returns the part for an `image` frame, or null when the frame carries neither bytes nor a lazy url. */
export function imagePartFromFrame(data: any): MessagePart | null {
  if (!data || typeof data !== 'object') return null;
  const bytes = typeof data.data === 'string' && data.data ? data.data : '';
  const url = typeof data.url === 'string' && data.url ? data.url : '';
  if (!bytes && !url) return null;
  const part: MessagePart = {
    type: 'image',
    mediaType: String(data.mediaType || 'image/png'),
    ...(bytes ? { data: bytes } : {}),
    name: data.name,
    source: data.source,
    pageUrl: data.pageUrl,
    app: data.app,
  };
  if (url) part.url = url;
  if (typeof data.fileId === 'string' && data.fileId) part.fileId = data.fileId;
  if (typeof data.prompt === 'string' && data.prompt) part.prompt = data.prompt;
  return part;
}

/**
 * Video twin of `imagePartFromFrame` (generate_video, 2026-11-16). Same rules:
 * the live `video` frame carries base64 `data` for an instant render PLUS the
 * lazy `url` / `fileId` the persisted part keeps; a REPLAYED frame (durable log
 * / cross-instance mirror) is url-only and renders from the lazy url. The
 * provider's duration/size ride along for the player's caption line.
 */
export function videoPartFromFrame(data: any): MessagePart | null {
  if (!data || typeof data !== 'object') return null;
  const bytes = typeof data.data === 'string' && data.data ? data.data : '';
  const url = typeof data.url === 'string' && data.url ? data.url : '';
  if (!bytes && !url) return null;
  const part: MessagePart = {
    type: 'video',
    mediaType: String(data.mediaType || 'video/mp4'),
    ...(bytes ? { data: bytes } : {}),
    name: data.name,
    source: data.source,
  };
  if (url) part.url = url;
  if (typeof data.fileId === 'string' && data.fileId) part.fileId = data.fileId;
  if (typeof data.prompt === 'string' && data.prompt) part.prompt = data.prompt;
  if (typeof data.durationSec === 'number' && Number.isFinite(data.durationSec) && data.durationSec > 0) part.durationSec = data.durationSec;
  if (typeof data.width === 'number' && Number.isFinite(data.width) && data.width > 0) part.width = data.width;
  if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) part.height = data.height;
  return part;
}
