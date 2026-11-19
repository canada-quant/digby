/**
 * Chat export / import — HTTP handlers (CHAT-5).
 *
 *   GET  /api/crossmodel/chats/:id/export?format=md|json  — owner-only download
 *   POST /api/crossmodel/chats/import  (multipart, field "file")  — new chats for the caller
 *
 * Errors ride next(error) (the global errorHandler maps AppError / ZodError),
 * except the import's own refusals, which answer here with a clear message:
 * ChatImportError → its status (400), a multer limit → 413 / 400.
 */

import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { AuthRequest } from '../../../middleware/auth';
import { ChatImportError, CHAT_IMPORT_MAX_BYTES, exportFilename, toChatMarkdown, toDigbyChatDocument } from './chat-transfer.format';
import { auditChatExport, importChatsForUser, loadChatForExport } from './chat-transfer.service';

/**
 * RFC 6266 Content-Disposition: ASCII-safe fallback + UTF-8 filename* (the
 * chat-files / generated-files idiom). exportFilename is already ASCII, but the
 * guard stays so a future filename change cannot inject a header.
 */
function contentDisposition(filename: string): string {
  const safeName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * GET /chats/:id/export?format=md|markdown|json — the chat as a file download.
 * Owner-only (404 stranger / missing, 403 non-owner member). `format` is
 * validated by the route schema; 'md' is the default.
 */
export async function exportChat(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const chatId = String(req.params.id);
    const asJson = String((req.query as any).format ?? 'md') === 'json';
    const chat = await loadChatForExport(userId, chatId);
    const now = new Date();
    const body = asJson ? `${JSON.stringify(toDigbyChatDocument(chat, now), null, 2)}\n` : toChatMarkdown(chat, now);
    res.setHeader('Content-Type', asJson ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(exportFilename(chat.title, asJson ? 'json' : 'md', now)));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(body);
    await auditChatExport(userId, chatId, asJson ? 'json' : 'markdown');
  } catch (error) {
    next(error);
  }
}

/**
 * Multer for the import: memory storage (nothing hits disk), ONE file, the
 * 25 MB ceiling enforced while streaming — an oversized body is cut off before
 * it is buffered in full.
 */
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CHAT_IMPORT_MAX_BYTES, files: 1, fields: 10, parts: 12 },
}).single('file');

/** Runs the multer step and maps its limit errors to clear 413 / 400 answers. */
export function chatImportUpload(req: Request, res: Response, next: NextFunction) {
  importUpload(req, res, (err?: any) => {
    if (!err) return next();
    if (err?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `That file is too large — the import limit is ${CHAT_IMPORT_MAX_BYTES / (1024 * 1024)} MB.` });
    }
    if (typeof err?.code === 'string' && err.code.startsWith('LIMIT_')) {
      return res.status(400).json({ error: 'Upload one export file in the "file" field.' });
    }
    return next(err);
  });
}

/**
 * POST /chats/import — multipart `file`: a Digby chat .json, or the
 * conversations.json from a ChatGPT or Claude export. 201 with a summary of
 * the chats created for the caller.
 */
export async function importChats(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const file = (req as any).file as { buffer?: Buffer } | undefined;
    if (!file?.buffer || file.buffer.length === 0) {
      return res.status(400).json({ error: 'Attach a chat export file (.json) in the "file" field.' });
    }
    const summary = await importChatsForUser(userId, file.buffer.toString('utf8'));
    return res.status(201).json({
      success: true,
      data: summary,
      message: `Imported ${summary.imported} chat${summary.imported === 1 ? '' : 's'}`,
    });
  } catch (error) {
    if (error instanceof ChatImportError) return res.status(error.statusCode).json({ error: error.message });
    return next(error);
  }
}
