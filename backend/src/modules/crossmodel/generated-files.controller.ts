/**
 * Generated Files — HTTP API for the agent-created binary documents
 * (GeneratedFile rows written by the create_document / fill_pdf_form tools).
 *
 * LIST + DELETE live behind the app-level auth guard (generated-files.routes.ts).
 * The DOWNLOAD handler is ALSO mounted on a query-token router before the guard
 * (generated-files-public.routes.ts) so a plain browser link in chat markdown —
 * which can't send an Authorization header — still downloads the file.
 *
 * `data` (the base64 payload) is NEVER returned by the list endpoint and never
 * logged — only decoded on the byte paths (download + the image-only inline
 * route generate_image parts render from, 2026-09-24) and on the preview-text
 * route (CHAT-12), which returns extracted TEXT, never bytes.
 */

import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { mimeEssence } from './chat-files.controller';
import { extractPptxTextFromBuffer } from './pptx-extract';

// ── List the caller's generated files (metadata only — never the payload) ────

export async function listGeneratedFiles(req: AuthRequest, res: Response) {
  try {
    // Optional ?chatId= filter (2026-08-31): per-chat surfaces (the Files
    // panel) filter SERVER-side now — the old client-side filter over a
    // 200-row user-wide list silently lost attribution for older rows.
    const chatId = typeof req.query.chatId === 'string' && req.query.chatId.trim()
      ? req.query.chatId.trim()
      : undefined;
    const files = await prisma.generatedFile.findMany({
      where: { userId: req.user!.id, ...(chatId ? { chatId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        filename: true,
        format: true,
        mimeType: true,
        size: true,
        createdAt: true,
        // Nullable bare column (no FK) — lets per-chat surfaces (chat Files
        // panel, ticket 57ef1b9f PR2) filter client-side without a second
        // route. Additive metadata only; the payload is still never selected.
        chatId: true,
      },
    });
    res.json(files);
  } catch (err: any) {
    logger.error('listGeneratedFiles error:', err);
    res.status(500).json({ error: 'Failed to list generated files' });
  }
}

// ── Serve one file's bytes (download | inline) ────────────────────────────────
// Mounted both behind the app guard (Bearer) and on the pre-guard query-token
// router — req.user is set by either path. 404 for not-found AND not-owned
// (never leak existence across users).
//
// INLINE is MEDIA-only (generate_image 2026-09-24; generate_video 2026-11-16):
// generated_files also holds
// HTML-adjacent formats (md, txt, json) and PDFs — none of those may render on
// the app origin from this route (no CSP sandbox here; the chat-files inline
// route owns that machinery). SVG is scripting-capable and is refused too.
// Everything non-media → 415, exactly like chat-files' serveChatFile.

/** True when the stored mime may be served inline by this route. */
export function isInlineImageMime(mimeType: string): boolean {
  const m = mimeEssence(mimeType || '');
  return m.startsWith('image/') && m !== 'image/svg+xml';
}

/** True for a generated VIDEO the inline route may serve (2026-11-16): the
 *  browser plays it from a <video> element. Only the containers Digby actually
 *  produces — a mislabelled non-video mime is never trusted here (the stored
 *  bytes were sniffed at create time). */
export function isInlineVideoMime(mimeType: string): boolean {
  const m = mimeEssence(mimeType || '');
  return m === 'video/mp4' || m === 'video/webm' || m === 'video/quicktime';
}

/** Every mime the inline byte route serves (images + generated videos). */
export function isInlineMediaMime(mimeType: string): boolean {
  return isInlineImageMime(mimeType) || isInlineVideoMime(mimeType);
}

/** Parse a single-range `Range: bytes=start-end` header against a known length.
 *  Returns null when absent/ignorable (serve the whole body), `'unsatisfiable'`
 *  for a syntactically valid range outside the body, else the inclusive span.
 *  Pure + exported for the video-seek tests: a <video> element issues these on
 *  scrub, and without 206 the browser can only play from the start. */
export function parseByteRange(header: string | undefined, length: number): { start: number; end: number } | 'unsatisfiable' | null {
  const raw = String(header ?? '').trim();
  if (!raw || length <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw);
  if (!m) return null; // multi-range or an unknown unit — serve the whole body
  const startRaw = m[1];
  const endRaw = m[2];
  if (startRaw === '' && endRaw === '') return null;
  let start: number;
  let end: number;
  if (startRaw === '') {
    // suffix range: the LAST n bytes
    const n = Number(endRaw);
    if (!Number.isFinite(n) || n <= 0) return 'unsatisfiable';
    start = Math.max(0, length - n);
    end = length - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? length - 1 : Number(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return 'unsatisfiable';
    if (start >= length) return 'unsatisfiable';
    end = Math.min(end, length - 1);
  }
  return { start, end };
}

/** The columns the byte sender reads — a full GeneratedFile row satisfies it. */
export interface GeneratedFileBytesRow {
  filename: string;
  mimeType: string;
  /** base64 payload */
  data: string;
}

/**
 * Write one GeneratedFile's bytes onto the response: the decoded payload,
 * Content-Type (normalized ESSENCE for inline — never a parameterized/odd
 * stored string; the stored mime byte-for-byte for download), an RFC 6266
 * Content-Disposition (ASCII-safe fallback filename + UTF-8 filename*), and —
 * inline only — nosniff plus the caller's Cache-Control (default: an hour of
 * PRIVATE caching; generated rows are never rewritten after create, so a
 * transcript reload never re-fetches every figure). Download sets no cache
 * header, as before.
 *
 * Does NO authorization: shared (2026-09-24, tranche B) by the owner routes
 * below and the public shared-chat image route (sharing.controller.ts
 * getSharedChatImage — token-scoped, `public` caching), each of which decides
 * who may see the row BEFORE calling this.
 */
export function sendGeneratedFileBytes(
  res: Response,
  file: GeneratedFileBytesRow,
  opts: { disposition: 'attachment' | 'inline'; cacheControl?: string; range?: string }
): void {
  const { disposition } = opts;
  const buffer = Buffer.from(file.data, 'base64');
  const safeName = file.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', disposition === 'inline' ? mimeEssence(file.mimeType) : file.mimeType);
  if (disposition === 'inline') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', opts.cacheControl ?? 'private, max-age=3600');
    // A generated VIDEO is scrubbed/seeking by the browser: advertise range
    // support and answer a single-range request with 206 + Content-Range. An
    // image never sends Range, so its bytes are byte-identical to before.
    if (isInlineVideoMime(file.mimeType)) {
      res.setHeader('Accept-Ranges', 'bytes');
      const span = parseByteRange(opts.range, buffer.length);
      if (span === 'unsatisfiable') {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${buffer.length}`);
        res.end();
        return;
      }
      if (span) {
        const chunk = buffer.subarray(span.start, span.end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${span.start}-${span.end}/${buffer.length}`);
        res.setHeader('Content-Length', chunk.length);
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
        res.end(chunk);
        return;
      }
    }
  }
  res.setHeader('Content-Length', buffer.length);
  res.setHeader(
    'Content-Disposition',
    `${disposition}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`
  );
  res.send(buffer);
}

async function serveGeneratedFile(req: AuthRequest, res: Response, disposition: 'attachment' | 'inline') {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const file = await prisma.generatedFile.findUnique({ where: { id: req.params.id } });
    if (!file || file.userId !== req.user.id) {
      return res.status(404).json({ error: 'File not found' });
    }
    if (disposition === 'inline' && !isInlineMediaMime(file.mimeType)) {
      return res.status(415).json({ error: 'Only images and videos can be shown inline — use the download URL.' });
    }

    logger.info(`GeneratedFile ${disposition}: ${file.filename} (${file.format}, ${file.size} bytes) user=${req.user.id}`);
    sendGeneratedFileBytes(res, file, {
      disposition,
      ...(disposition === 'inline' && typeof req.headers?.range === 'string' ? { range: req.headers.range } : {}),
    });
  } catch (err: any) {
    logger.error(`${disposition === 'inline' ? 'inlineGeneratedFile' : 'downloadGeneratedFile'} error:`, err);
    res.status(500).json({ error: disposition === 'inline' ? 'Failed to serve file' : 'Failed to download file' });
  }
}

/** GET /api/crossmodel/generated-files/:id/download — bytes as an attachment. */
export async function downloadGeneratedFile(req: AuthRequest, res: Response) {
  return serveGeneratedFile(req, res, 'attachment');
}

/** GET /api/crossmodel/generated-files/:id/inline — image bytes inline (image/* only; 415 otherwise). */
export async function inlineGeneratedFile(req: AuthRequest, res: Response) {
  return serveGeneratedFile(req, res, 'inline');
}

// ── Preview text (the Files panel's in-panel preview modal) ──────────────────

/** Char cap on the preview-text response — the same 50K the chat-files twin applies. */
export const GENERATED_PREVIEW_MAX_CHARS = 50_000;

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * GET /api/crossmodel/generated-files/:id/preview-text (CHAT-12)
 *
 * Extracted TEXT for the preview modal — the generated-file twin of
 * chat-files' previewTextChatFile, so a generated document previews in the
 * same overlay an upload does. Owner only; not-found and not-owned are the
 * same 404. Images and videos 415 (they preview from the inline byte route).
 *
 * The OOXML formats are read back from the STORED BYTES with the same local
 * extractors uploads use — a deck through the CHAT-8 pptx extractor (slide by
 * slide, speaker notes attached), docx through mammoth, xlsx through exceljs —
 * so the preview shows what the file holds. Everything else (txt, md, csv,
 * json, pdf) returns the row's stored text rendering: for a generated PDF that
 * is exactly the text it was drawn from, and it keeps this route free of the
 * vision-OCR path an uploaded PDF may take. All of it is local — no model, no
 * network. Response: { success, data: { text, truncated } }.
 *
 * This is a TEXT route, not a byte re-serve: the inline route's media-only
 * allowlist (no CSP sandbox here) is untouched.
 */
export async function previewTextGeneratedFile(req: AuthRequest, res: Response) {
  try {
    const file = await prisma.generatedFile.findUnique({ where: { id: String(req.params.id || '') } });
    if (!file || file.userId !== req.user!.id) {
      return res.status(404).json({ error: 'File not found' });
    }
    if (isInlineMediaMime(file.mimeType)) {
      return res.status(415).json({ error: 'Images and videos preview from the inline route, not as text.' });
    }
    const m = mimeEssence(file.mimeType || '');
    let text: string;
    if (m === PPTX_MIME) {
      try {
        text = extractPptxTextFromBuffer(Buffer.from(file.data, 'base64'));
      } catch (e: any) {
        logger.warn(`previewTextGeneratedFile: pptx read-back failed for ${file.id}: ${e?.message ?? e}`);
        text = file.textContent || '[PPTX text extraction failed]';
      }
    } else if (m === DOCX_MIME || m === XLSX_MIME) {
      // Dynamic import: text-extract's module graph (pdf-extract → the seat
      // call chain) loads only when an office preview is actually asked for.
      const tx = await import('./text-extract');
      const buf = Buffer.from(file.data, 'base64');
      text = m === DOCX_MIME ? await tx.extractDocxText(buf) : await tx.extractXlsxText(buf);
    } else {
      text = file.textContent || '';
    }
    const truncated = text.length > GENERATED_PREVIEW_MAX_CHARS;
    return res.json({ success: true, data: { text: truncated ? text.slice(0, GENERATED_PREVIEW_MAX_CHARS) : text, truncated } });
  } catch (err: any) {
    logger.error(`previewTextGeneratedFile error: ${err?.message ?? err}`);
    return res.status(500).json({ error: 'Failed to extract preview text' });
  }
}

// ── Delete one file ───────────────────────────────────────────────────────────

export async function deleteGeneratedFile(req: AuthRequest, res: Response) {
  try {
    const file = await prisma.generatedFile.findUnique({ where: { id: req.params.id } });
    if (!file || file.userId !== req.user!.id) {
      return res.status(404).json({ error: 'File not found' });
    }
    await prisma.generatedFile.delete({ where: { id: file.id } });
    res.json({ ok: true });
  } catch (err: any) {
    logger.error('deleteGeneratedFile error:', err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
}

export default {
  listGeneratedFiles,
  downloadGeneratedFile,
  inlineGeneratedFile,
  previewTextGeneratedFile,
  deleteGeneratedFile,
};
