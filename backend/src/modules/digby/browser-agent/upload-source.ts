/**
 * `upload` action source resolver (ticket b887f84b).
 *
 * The browser sub-agent can NAME a file but must never carry its bytes: the
 * model passes one of {fileId (GeneratedFile), chatFileId (ChatFile), url
 * (public https)}, and this resolver turns it into the bytes a driver sets on
 * the page's <input type="file">. Ownership is enforced for id sources — a
 * file that belongs to another user is "not found", never served.
 */

import { SafeFetchRefusedError, SAFE_FETCH_TOO_LARGE_CODE, safeFetchBlockedReason, safeFetchBuffer } from '../safe-fetch';
import { BrowserUploadFile } from './types';

/** Hard cap on one uploaded file (the bytes cross an HTTP hop to the hosted
 *  browser service as base64). Matches the chat-file cap's order of magnitude. */
export const BROWSER_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Fetch timeout for a url source — a wall-clock bound on the WHOLE request,
 *  body streaming included (enforced by safeFetchBuffer). */
export const BROWSER_UPLOAD_FETCH_TIMEOUT_MS = 30_000;

export type UploadResolveResult =
  | ({ ok: true } & BrowserUploadFile)
  | { ok: false; error: string; code: 'invalid_request' | 'not_found' | 'too_large' | 'fetch_failed' };

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function mimeFromFileName(name: string): string | undefined {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext];
}

export function safeUploadName(raw: string | undefined | null): string {
  const base = (raw || 'upload.bin').split(/[\\/]/).pop() || 'upload.bin';
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  return cleaned.slice(0, 180) || 'upload.bin';
}

export type UploadRow = { filename: string; mimeType: string; data: Buffer | string };

function fromRow(row: UploadRow): UploadResolveResult {
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(String(row.data), 'base64');
  if (buf.length === 0) return { ok: false, error: 'upload source is empty', code: 'not_found' };
  if (buf.length > BROWSER_UPLOAD_MAX_BYTES) {
    return { ok: false, error: `file is ${Math.round(buf.length / 1024 / 1024)}MB — the browser upload cap is 25MB`, code: 'too_large' };
  }
  return {
    ok: true,
    name: safeUploadName(row.filename),
    mimeType: row.mimeType || mimeFromFileName(row.filename) || 'application/octet-stream',
    dataBase64: buf.toString('base64'),
  };
}

function validateUrlSource(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  // Cheap pure name-shape refusal (IP literals, localhost / .local / .internal,
  // dotless names, non-443 ports) — the SAME rule the shared guard applies, so a
  // private-looking url is refused here without a lookup. What the shape cannot
  // see (a public NAME that RESOLVES to a private address, DNS rebinding at
  // connect time, each redirect hop, the deadline, the streaming byte cap) is
  // enforced by `safeFetchBuffer`. An earlier version judged the hostname TEXT
  // with a regex of its own and let `https://172.16.0.1/` through (review).
  if (safeFetchBlockedReason(u.toString())) return null;
  // Everything else (private / loopback / CGNAT /
  // metadata addresses, IP literals, non-443 ports, a public NAME that RESOLVES
  // to a private address, DNS rebinding at connect time, each redirect hop, the
  // wall-clock deadline and the streaming byte cap) is enforced by the shared
  // `safeFetchBuffer` guard. An earlier version judged the hostname TEXT only and
  // let `https://172.16.0.1/` and a name pointing at 127.0.0.1 through (review).
  return u.toString();
}

export interface UploadResolverDeps {
  /** Owner-scoped id lookups — injected so the leaf stays testable without a DB.
   *  Each receives the id AND the owning userId; a row of another user ⇒ null. */
  findGeneratedFile?: (id: string, userId: string) => Promise<UploadRow | null>;
  findChatFile?: (id: string, userId: string) => Promise<UploadRow | null>;
  /** Guarded fetch for a url source; defaults to the shared `safeFetchBuffer`.
   *  Injected only so tests can stub the network. */
  fetchBuffer?: typeof safeFetchBuffer;
}

export async function resolveUploadSource(
  action: { fileId?: string; chatFileId?: string; url?: string; fileName?: string },
  userId: string | null | undefined,
  deps: UploadResolverDeps = {},
): Promise<UploadResolveResult> {
  const sources = [action.fileId, action.chatFileId, action.url].filter((s) => typeof s === 'string' && s.trim() !== '');
  if (sources.length !== 1) {
    return { ok: false, error: 'upload requires exactly one of fileId, chatFileId, or url', code: 'invalid_request' };
  }

  if (action.fileId || action.chatFileId) {
    // Id sources are owner-scoped: no userId ⇒ nothing can be proven owned.
    if (!userId) return { ok: false, error: 'upload by file id requires a signed-in user', code: 'not_found' };
    const id = (action.fileId || action.chatFileId || '').trim();
    const row = action.fileId
      ? await (deps.findGeneratedFile?.(id, userId) ?? null)
      : await (deps.findChatFile?.(id, userId) ?? null);
    if (!row) return { ok: false, error: `file ${id.slice(0, 8)}… not found`, code: 'not_found' };
    return fromRow(row);
  }

  const safeUrl = validateUrlSource(action.url);
  if (!safeUrl) return { ok: false, error: 'upload url must be a public https URL', code: 'invalid_request' };
  const fetchBuffer = deps.fetchBuffer || safeFetchBuffer;
  try {
    // One byte of headroom so an over-cap body reaches fromRow's `too_large`
    // verdict instead of an opaque transport error.
    const res = await fetchBuffer(safeUrl, { timeoutMs: BROWSER_UPLOAD_FETCH_TIMEOUT_MS, maxBytes: BROWSER_UPLOAD_MAX_BYTES + 1 });
    if (res.status < 200 || res.status >= 300) return { ok: false, error: `fetching the file returned HTTP ${res.status}`, code: 'fetch_failed' };
    const nameFromUrl = safeUploadName(new URL(res.finalUrl || safeUrl).pathname.split('/').pop() || '');
    return fromRow({
      filename: action.fileName ? safeUploadName(action.fileName) : nameFromUrl,
      mimeType: (res.contentType || '').split(';')[0].trim() || mimeFromFileName(nameFromUrl) || 'application/octet-stream',
      data: res.buffer,
    });
  } catch (e: unknown) {
    if (e instanceof SafeFetchRefusedError) return { ok: false, error: `upload url must be a public https URL (${e.message})`, code: 'invalid_request' };
    if ((e as { code?: string } | null)?.code === SAFE_FETCH_TOO_LARGE_CODE) return { ok: false, error: 'file exceeds the 25MB browser upload cap', code: 'too_large' };
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `could not fetch the file: ${msg.slice(0, 160)}`, code: 'fetch_failed' };
  }
}

/** Production resolver: prisma-backed id lookups, owner-scoped. */
export async function makePrismaUploadResolver(): Promise<UploadResolverDeps> {
  const { default: prisma } = await import('../../../config/database');
  return {
    findGeneratedFile: async (id, userId) => {
      const row = await prisma.generatedFile.findUnique({ where: { id } });
      return row && row.userId === userId ? (row as unknown as UploadRow) : null;
    },
    findChatFile: async (id, userId) => {
      const row = await prisma.chatFile.findUnique({ where: { id } });
      return row && row.userId === userId ? (row as unknown as UploadRow) : null;
    },
  };
}
