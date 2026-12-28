/**
 * Pure message formatting, link resolution, attachment & source extraction
 * helpers for Digby Frontier native iOS chat rendering.
 */

import { resolveSourceUrl } from './rich-message';

export interface MessageAttachmentChip {
  filename: string;
  mimeType?: string;
  type?: string;
  fileId?: string;
  uploadId?: string;
}

export interface MessageSourceItem {
  title: string;
  url: string;
  host: string;
}

const NEWS_CONTEXT_SPLIT_RE = /\n\nContext from (?:the news|today's news)[^:\n]*:\n([\s\S]+)$/i;
const NEWS_HEADLINE_RE = /^"([^"\n]+)"/;

/**
 * Strips the hidden news-context block from a user bubble so reopening a
 * news-ask chat shows the clean question + optional story headline badge
 * instead of a 12-line metadata dump (mirrors web displayContent semantics).
 */
export function formatUserBubbleText(raw: string): { displayText: string; newsHeadline?: string } {
  const m = NEWS_CONTEXT_SPLIT_RE.exec(raw);
  if (!m) return { displayText: raw };
  const displayText = raw.slice(0, m.index).trim();
  const h = NEWS_HEADLINE_RE.exec(m[1].trim());
  return {
    displayText: displayText || (h ? h[1] : raw),
    newsHeadline: h ? h[1] : undefined,
  };
}

/**
 * Cleans minor HTML artifacts (`<br>`, `<br/>`) that LLMs frequently emit
 * inside markdown tables/lists so native `EnrichedMarkdownText` renders line
 * breaks instead of literal `<br>` tags.
 */
export function cleanAssistantMarkdown(raw: string): string {
  if (!raw) return '';
  return raw.replace(/<br\s*\/?>/gi, '\n');
}

/**
 * Resolves a link URL tapped inside assistant markdown. Relative `/...` links
 * are resolved against `serverUrl` so Digby links open cleanly in Safari instead
 * of being dropped by the external-link protocol allowlist.
 */
export function resolveLinkUrl(url: string, serverUrl: string): string {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    const base = serverUrl.replace(/\/+$/, '');
    return `${base}${trimmed}`;
  }
  return trimmed;
}

export function parseMessageAttachments(metadata: Record<string, unknown> | undefined): MessageAttachmentChip[] {
  const raw = metadata?.attachments;
  if (!Array.isArray(raw)) return [];
  const out: MessageAttachmentChip[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const filename =
      typeof obj.filename === 'string' && obj.filename.trim()
        ? obj.filename.trim()
        : typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim()
          : '';
    if (!filename) continue;
    out.push({
      filename,
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : undefined,
      type: typeof obj.type === 'string' ? obj.type : undefined,
      fileId: typeof obj.fileId === 'string' ? obj.fileId : undefined,
      uploadId: typeof obj.uploadId === 'string' ? obj.uploadId : undefined,
    });
  }
  return out;
}

export function parseMessageSources(raw: unknown): MessageSourceItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MessageSourceItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const meta = (obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : undefined) as
      | Record<string, unknown>
      | undefined;
    const urlCandidate =
      typeof obj.url === 'string'
        ? obj.url
        : typeof obj.sourceUrl === 'string'
          ? obj.sourceUrl
          : typeof meta?.sourceUrl === 'string'
            ? meta.sourceUrl
            : '';
    const url = resolveSourceUrl(urlCandidate.trim());
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    let host = url;
    try {
      host = new URL(url).hostname.replace(/^www\./i, '');
    } catch {
      // keep raw
    }
    const titleRaw =
      typeof obj.title === 'string' && obj.title.trim()
        ? obj.title.trim()
        : typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim()
          : host;
    out.push({ title: titleRaw, url, host });
  }
  return out;
}

export function formatDurationMs(ms: number | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 500) return null;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Ticket 89677989 (blank bubble): a Frontier transcript item is BLANK when an
 * assistant row has no text AND nothing metadata-derived that would render
 * (sources, follow-ups, the escalate chip, the depth pill, the duration line).
 * The row component renders markdown only for text — a blank item paints a
 * stranded row shell with no content, no progress affordance and no failure
 * state. The server never persists an empty assistant row (finalize falls
 * back to the run's fallback note), so a blank item is a legacy/partial row —
 * suppress it. USER rows are never blank.
 *
 * Frontier reads only `content` (never `parts`), so a parts-only row is blank
 * HERE even when the web transcript shows its cards — the metadata checks keep
 * any row with a visible affordance.
 */
export function isBlankFrontierAssistantRow(it: {
  role: 'user' | 'assistant';
  text: string;
  parts?: ReadonlyArray<Record<string, unknown>> | undefined;
  sources?: unknown[] | undefined;
  followUps?: string[] | undefined;
  escalateChip?: unknown;
  pill?: unknown;
  totalTimeMs?: number | undefined;
  canvases?: unknown[] | undefined;
}): boolean {
  if (it.role !== 'assistant') return false;
  if (it.text && it.text.trim()) return false;
  if (it.parts?.length) {
    const hasRenderablePart = it.parts.some((p) => {
      if (!p || typeof p !== 'object') return false;
      const t = typeof p.type === 'string' ? p.type : '';
      return (
        t === 'image' ||
        t === 'video' ||
        t === 'audio' ||
        t === 'task' ||
        t === 'subagent' ||
        (t === 'tool_call' && (p.name === 'run_python' || p.name === 'update_plan')) ||
        (t === 'tool_result' &&
          (p.name === 'edit_note' || p.name === 'gmail_create_draft' || p.name === 'gmail_manage_draft'))
      );
    });
    if (hasRenderablePart) return false;
  }
  if (it.canvases?.length) return false;
  if (it.sources?.length) return false;
  if (it.followUps?.length) return false;
  if (it.escalateChip) return false;
  if (it.pill) return false;
  if (typeof it.totalTimeMs === 'number') return false;
  return true;
}
