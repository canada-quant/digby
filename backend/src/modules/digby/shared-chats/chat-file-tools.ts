/**
 * CHAT-14 — the document and file tools of a SHARED-SAFE run: the files
 * attached IN THIS CHAT, and nothing else.
 *
 * The regular document tools (list_files / read_document / update_document)
 * read the run user's whole Files page and knowledge base. On a participant's
 * turn the run user is the chat OWNER, so those tools would hand the owner's
 * files to whoever typed the message — they are outside the shared-safe
 * policy (shared-tools.ts). These two tools replace them, scoped by chatId in
 * every query: a file id from another chat reads as unknown.
 *
 * They ride the run as per-run EXTRA tools (coding/agent.ts executes extras
 * before the built-in dispatch, and they carry their own authority — the
 * chat scope below).
 *
 * Images are never returned as bytes (the model already saw an image attached
 * to the message that carried it); PDFs, Word, Excel and PowerPoint files are
 * extracted to text with the upload extractors.
 */

import type { ChatFileToolDeps } from './chat-file-tools.types';

export type { ChatFileToolDeps } from './chat-file-tools.types';

/** Characters one read_chat_file call returns at most. */
export const CHAT_FILE_READ_MAX = 40_000;
/** Files list_chat_files lists (newest first). */
export const CHAT_FILE_LIST_MAX = 50;

type ExtraTool = { schema: any; execute: (args: any) => Promise<string> };

async function defaultDeps(): Promise<ChatFileToolDeps> {
  const prisma = (await import('../../../config/database')).default;
  return {
    listFiles: (chatId) => prisma.chatFile.findMany({
      where: { chatId },
      orderBy: { createdAt: 'desc' },
      take: CHAT_FILE_LIST_MAX,
      select: { id: true, filename: true, mimeType: true, sizeBytes: true, createdAt: true },
    }),
    readFile: (chatId, fileId) => prisma.chatFile.findFirst({
      where: { id: fileId, chatId },
      select: { id: true, filename: true, mimeType: true, sizeBytes: true, data: true },
    }),
    extractText: async (buffer, filename, mimeType) => {
      const m = mimeType.toLowerCase();
      const ext = filename.toLowerCase().split('.').pop() ?? '';
      const tx = await import('../text-extract');
      if (m === 'application/pdf' || ext === 'pdf') return tx.extractPdfUploadText(buffer, filename);
      if (ext === 'docx') return tx.extractDocxText(buffer);
      if (ext === 'xlsx' || ext === 'xls') return tx.extractXlsxText(buffer);
      if (ext === 'pptx') return tx.extractPptxText(buffer);
      return null;
    },
  };
}

function isTextLike(mimeType: string): boolean {
  const m = mimeType.toLowerCase();
  return m.startsWith('text/') || m === 'application/json' || m.endsWith('+json') || m.endsWith('+xml') || m === 'application/xml';
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The two chat-scoped tools for one run. `chatId` is bound here, at run start,
 * from the run itself — never from a tool argument.
 */
export function chatFileToolsFor(chatId: string, deps?: ChatFileToolDeps): ExtraTool[] {
  const resolve = async () => deps ?? defaultDeps();
  return [
    {
      schema: {
        type: 'function' as const,
        function: {
          name: 'list_chat_files',
          description: 'List the files people attached in THIS shared conversation (newest first): name, type, size and the file id read_chat_file takes. Only this chat\'s attachments — never anyone\'s other files.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => {
        const d = await resolve();
        const rows = await d.listFiles(chatId);
        if (!rows.length) return 'No files have been attached in this conversation yet.';
        return [
          `Files attached in this conversation (${rows.length}):`,
          ...rows.map((r) => `- ${r.filename} (${r.mimeType}, ${fmtSize(r.sizeBytes)}) — file id: ${r.id}`),
        ].join('\n');
      },
    },
    {
      schema: {
        type: 'function' as const,
        function: {
          name: 'read_chat_file',
          description: `Read the text of a file attached in THIS conversation (from list_chat_files). Long files are paged: pass offset to continue. Returns at most ${CHAT_FILE_READ_MAX.toLocaleString('en-US')} characters per call.`,
          parameters: {
            type: 'object',
            properties: {
              fileId: { type: 'string', description: 'The file id from list_chat_files.' },
              offset: { type: 'number', description: '0-based character offset (default 0).' },
            },
            required: ['fileId'],
          },
        },
      },
      execute: async (args: any) => {
        const fileId = String(args?.fileId ?? '').trim();
        if (!fileId) return 'read_chat_file needs a fileId — call list_chat_files first.';
        const rawOffset = args?.offset;
        if (rawOffset !== undefined && rawOffset !== null && (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0)) {
          return 'read_chat_file: offset must be an integer of 0 or more.';
        }
        const offset = typeof rawOffset === 'number' ? rawOffset : 0;
        const d = await resolve();
        const row = await d.readFile(chatId, fileId);
        if (!row) return `No file with id ${fileId} is attached in this conversation. Call list_chat_files to see the files.`;
        const mime = row.mimeType || 'application/octet-stream';
        if (mime.toLowerCase().startsWith('image/') || mime.toLowerCase().startsWith('audio/') || mime.toLowerCase().startsWith('video/')) {
          return `${row.filename} is ${mime.split('/')[0] === 'image' ? 'an image' : 'a media file'} (${mime}); it cannot be read as text. Images were shown to the assistant with the message that attached them.`;
        }
        const buffer = Buffer.from(row.data as Uint8Array);
        let text: string | null = null;
        if (isTextLike(mime)) text = buffer.toString('utf8');
        else text = await d.extractText(buffer, row.filename, mime).catch(() => null);
        if (text === null) return `${row.filename} (${mime}) is not a text document, so it cannot be read here.`;
        const total = text.length;
        if (offset >= total && total > 0) return `${row.filename}: offset ${offset} is past the end (${total} characters).`;
        const slice = text.slice(offset, offset + CHAT_FILE_READ_MAX);
        const end = offset + slice.length;
        const more = end < total ? `\n\n[… ${total - end} more characters — call read_chat_file with offset ${end} to continue]` : '';
        return `${row.filename} (${mime}, characters ${offset}–${end} of ${total}):\n\n${slice}${more}`;
      },
    },
  ];
}
