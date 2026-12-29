/**
 * Ticket 3676aa63 — the `download` browser action's file store.
 *
 * A browser driver answers a `download` action with a file's RAW bytes
 * (base64) fetched with the browser session's own cookies — never through
 * page JavaScript (on Chase's Statements & Documents page the Download button
 * throws and blanks the page; the docKey URL itself answers an authenticated
 * GET). Those bytes become a GeneratedFile row — the same fileId currency as
 * create_document / capture_page_pdf — so the user can download the file from
 * the Files page and the chat can attach it. The base64 itself never reaches
 * the model, a transcript or a log.
 */
import { CANONICAL_API_PREFIX } from '../../../api-prefixes';

export interface BrowserDownloadInput {
  userId: string;
  chatId?: string | null;
  filename: string;
  mime?: string;
  /** base64 of the fetched bytes (from the driver's download observation). */
  base64: string;
}

export type BrowserDownloadSaveResult =
  | { ok: true; fileId: string; filename: string; bytes: number; downloadPath: string }
  | { ok: false; error: string };

/** Mirrors browser-service's BROWSER_DOWNLOAD_MAX_BYTES (25MB). */
export const BROWSER_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** The GeneratedFile `format` for a downloaded file: from the MIME type, the
 *  filename extension, or 'bin' when neither names a known kind. */
export function browserDownloadFormat(filename: string, mime?: string): string {
  const m = (mime || '').toLowerCase();
  const parts = (filename || '').toLowerCase().split('.');
  const ext = parts.length > 1 ? (parts.pop() || '') : '';
  if (m.includes('pdf') || ext === 'pdf') return 'pdf';
  if (m === 'text/html' || ext === 'html' || ext === 'htm') return 'html';
  if (m.startsWith('image/')) return ext || 'png';
  if (ext === 'csv' || m === 'text/csv') return 'csv';
  if (ext === 'json' || m === 'application/json') return 'json';
  if (ext === 'xlsx' || m.includes('spreadsheetml')) return 'xlsx';
  if (ext === 'docx' || m.includes('wordprocessingml')) return 'docx';
  if (ext === 'pptx' || m.includes('presentationml')) return 'pptx';
  if (ext === 'md' || m === 'text/markdown') return 'md';
  if (m.startsWith('text/') || ext === 'txt') return 'txt';
  if (ext) return ext.replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  return 'bin';
}

/** The user-facing download path for a saved file (chat markdown renders it
 *  as a same-origin link) — the same path create_document returns. */
export function browserDownloadPath(fileId: string): string {
  return `${CANONICAL_API_PREFIX}/generated-files/${fileId}/download`;
}

/**
 * Persist the bytes a `download` observation carries as a GeneratedFile row.
 * Quota-checked exactly like create_document/capture_page_pdf (a refusal is
 * returned, never thrown), and owner-resolved through the same seam
 * (createGeneratedFileRow). Dynamic imports keep the tool-executor module
 * graph out of the browser-agent module's static cycle.
 */
export async function saveBrowserDownload(input: BrowserDownloadInput): Promise<BrowserDownloadSaveResult> {
  const b64 = String(input.base64 || '');
  if (!b64) return { ok: false, error: 'the browser returned no file bytes' };
  let bytes: Buffer;
  try {
    bytes = Buffer.from(b64, 'base64');
  } catch {
    return { ok: false, error: 'the browser returned unreadable file bytes' };
  }
  if (!bytes.length) return { ok: false, error: 'the browser returned an empty file' };
  if (bytes.length > BROWSER_DOWNLOAD_MAX_BYTES) {
    return { ok: false, error: `file too large (${bytes.length} bytes exceeds the ${Math.round(BROWSER_DOWNLOAD_MAX_BYTES / (1024 * 1024))}MB cap)` };
  }
  const filename = String(input.filename || '').trim() || 'download';
  const format = browserDownloadFormat(filename, input.mime);
  const mimeType = (input.mime || '').trim() || (format === 'pdf' ? 'application/pdf' : 'application/octet-stream');
  const { generatedFileQuotaError, createGeneratedFileRow } = await import('../tool-executor');
  try {
    const quotaErr = await generatedFileQuotaError(input.userId, bytes.length, { newRow: true });
    if (quotaErr) return { ok: false, error: quotaErr };
    const record = await createGeneratedFileRow({
      userId: input.userId,
      chatId: input.chatId || null,
      filename,
      format,
      mimeType,
      size: bytes.length,
      data: bytes.toString('base64'),
    });
    return {
      ok: true,
      fileId: record.id,
      filename,
      bytes: bytes.length,
      downloadPath: browserDownloadPath(record.id),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.slice(0, 300) };
  }
}
