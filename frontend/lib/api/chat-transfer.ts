/**
 * Chat export / import client (CHAT-5).
 *
 *   GET  /crossmodel/chats/:id/export?format=md|json — owner-only download
 *   POST /crossmodel/chats/import (multipart "file")  — Digby JSON, ChatGPT or
 *        Claude conversations.json → new chats for the caller
 *
 * Both ride the raw fetch + Bearer pattern of the other byte routes
 * (filesApi.downloadGenerated / uploadToProject): a download needs the bytes
 * as a Blob, and a multipart body must bypass the Next.js proxy with the
 * browser-set boundary. Errors surface as `Error(message)` carrying the
 * server's own words, ready for a toast.
 */

export type ChatExportFormat = 'md' | 'json';

/** Mirrors the backend ceiling (chat-transfer.format CHAT_IMPORT_MAX_BYTES). */
export const CHAT_IMPORT_MAX_BYTES = 25 * 1024 * 1024;

export interface ImportedChatSummary {
  id: string;
  title: string;
  messageCount: number;
  /** Messages over the per-conversation cap that were not imported. */
  truncatedMessages: number;
}

export interface ChatImportResult {
  format: 'digby' | 'chatgpt' | 'claude';
  imported: number;
  skipped: number;
  messageCount: number;
  chats: ImportedChatSummary[];
}

type FetchImpl = typeof fetch;

function apiBase(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
}

function authHeaders(): Record<string, string> {
  let token: string | null = null;
  try {
    token = typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null;
  } catch {
    token = null;
  }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string' && body.error) return body.error;
    if (body && typeof body.message === 'string' && body.message) return body.message;
  } catch { /* non-JSON error body */ }
  if (res.status === 404) return 'Chat not found.';
  if (res.status === 403) return 'Only the chat owner can do that.';
  return fallback;
}

/** The download name from a Content-Disposition header (RFC 6266 filename* first), or null. */
export function filenameFromDisposition(header: string | null | undefined): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      const decoded = decodeURIComponent(star[1].trim());
      if (decoded) return decoded;
    } catch { /* malformed percent-encoding — fall through */ }
  }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(header) ?? /filename\s*=\s*([^;]+)/i.exec(header);
  const name = plain?.[1]?.trim();
  return name || null;
}

/** Fetch one chat's export as a Blob plus its download filename. */
export async function fetchChatExport(
  chatId: string,
  format: ChatExportFormat,
  fetchImpl: FetchImpl = fetch,
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetchImpl(
    `${apiBase()}/crossmodel/chats/${encodeURIComponent(chatId)}/export?format=${format}`,
    { headers: authHeaders() },
  );
  if (!res.ok) throw new Error(await errorMessage(res, 'Export failed.'));
  const blob = await res.blob();
  const filename = filenameFromDisposition(res.headers.get('content-disposition')) ?? `chat.${format}`;
  return { blob, filename };
}

/** Save a Blob through a temporary object-URL anchor (the repo's download idiom). */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke on the next tick: some browsers start the download asynchronously.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Export a chat and hand the file to the browser. */
export async function downloadChatExport(chatId: string, format: ChatExportFormat, fetchImpl: FetchImpl = fetch): Promise<void> {
  const { blob, filename } = await fetchChatExport(chatId, format, fetchImpl);
  saveBlob(blob, filename);
}

/** Upload an export file; resolves with the summary of the chats created. */
export async function importChatsFile(
  file: Blob & { name?: string },
  fetchImpl: FetchImpl = fetch,
): Promise<ChatImportResult> {
  if (file.size > CHAT_IMPORT_MAX_BYTES) {
    throw new Error(`That file is too large — the import limit is ${CHAT_IMPORT_MAX_BYTES / (1024 * 1024)} MB.`);
  }
  const form = new FormData();
  form.append('file', file, file.name || 'conversations.json');
  // DO NOT set Content-Type — the browser adds the multipart boundary multer needs.
  const res = await fetchImpl(`${apiBase()}/crossmodel/chats/import`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  });
  if (!res.ok) throw new Error(await errorMessage(res, 'Import failed.'));
  const body = await res.json();
  return body.data as ChatImportResult;
}

/** The import summary as one sentence: "Imported 3 chats (1 skipped)." */
export function describeImportResult(r: Pick<ChatImportResult, 'imported' | 'skipped'>): string {
  const chats = `${r.imported} chat${r.imported === 1 ? '' : 's'}`;
  const skipped = r.skipped ? ` (${r.skipped} skipped — empty or unreadable)` : '';
  return `Imported ${chats}${skipped}.`;
}
