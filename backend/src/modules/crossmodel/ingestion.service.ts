/**
 * Ingestion Service — Background document processing pipeline
 *
 * Flow:
 *   1. Extract text (PDF / DOCX / TXT / URL-synthesis)
 *   2. Chunk text (RecursiveCharacterTextSplitter)
 *   3. Add context sentence to each chunk (Digby)
 *   4. Embed chunks — DashScope text-embedding-v4 (1536 dims), all model sets (RAG is open-source-only)
 *   5. Store in project_chunks (pgvector)
 *   6. Update document status → ready
 *
 * All processing is fire-and-forget (non-blocking for the HTTP response).
 */

import mammoth from 'mammoth';
import { extractPdfText } from './pdf-extract';
import { PPTX_MIME, extractPptxTextFromBuffer } from './pptx-extract';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import {
  chunkText,
  addContextToChunks,
  embedTexts,
  embeddingsBackendConfigured,
  storeChunks,
  type EmbeddingProvider,
} from './rag.service';
import { stripPgUnsafe } from './memory/text-utils';

// ── Concurrency limiter ────────────────────────────────────────────────────────
// When many files are uploaded at once, each triggers processDocument which
// makes concurrent HTTP requests to Together AI (context) + OpenAI (embeddings).
// Without limiting, 18 simultaneous uploads = 90+ concurrent API requests
// → socket pool exhaustion → TLSSocket errors.
// Limit to 3 concurrent ingestion jobs at a time.

const MAX_CONCURRENT_INGESTIONS = 3;
let activeIngestions = 0;
const ingestionQueue: Array<() => void> = [];

function acquireIngestionSlot(): Promise<void> {
  if (activeIngestions < MAX_CONCURRENT_INGESTIONS) {
    activeIngestions++;
    return Promise.resolve();
  }
  return new Promise<void>(resolve => ingestionQueue.push(resolve));
}

function releaseIngestionSlot(): void {
  activeIngestions--;
  const next = ingestionQueue.shift();
  if (next) {
    activeIngestions++;
    next();
  }
}

// URL synthesis — consolidated to Fireworks AI (same provider as main pipeline).
// Cohere Command-A for document synthesis (replaces Llama-3.3-70B on Fireworks).
import { utilityChat } from '../../utils/utility-llm';
import { scrapeUrlWithBrightData } from './mcp-search';
import { webSearchStatus, webSearchProblemSuffix } from '../digby/platform/instance-setup';

// ── Text Extraction ────────────────────────────────────────────────────────────

/** Maximum extracted text length ingested per document (Wave-6 P1A). Prevents
 *  multi-million-character uploads or binary fallthroughs from OOMing or holding
 *  an ingestion slot for hours (~300+ pages, ~350–400 RAG chunks). */
export const MAX_INGEST_DOCUMENT_CHARS = 500_000;

/** Chunks embedded per resilient batch group during background document ingestion (Wave-6 P1B). */
export const INGEST_EMBED_GROUP_SIZE = 20;
/** Max attempts per ingestion embed group (1 initial + 2 transient retries). */
export const INGEST_EMBED_MAX_ATTEMPTS = 3;
/** Per-attempt HTTP timeout cap (ms) for background ingestion embed calls. */
export const INGEST_EMBED_ATTEMPT_TIMEOUT_MS = 15_000;

const BINARY_MIME_PREFIXES = ['audio/', 'video/', 'image/', 'font/'] as const;
const BINARY_MIME_EXACT = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-bzip2',
  'application/x-xz',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/msword',
  'application/x-msdownload',
  'application/x-mach-binary',
  'application/x-elf',
  'application/wasm',
  'application/x-sqlite3',
  'application/vnd.sqlite3',
]);
const BINARY_EXTENSION_RE = /\.(?:m4a|mp3|wav|ogg|flac|aac|wma|opus|aiff|mp4|mov|avi|mkv|webm|m4v|wmv|flv|png|jpe?g|gif|webp|heic|heif|bmp|tiff?|ico|avif|psd|zip|gz|tgz|tar|7z|rar|bz2|xz|dmg|iso|exe|dll|so|dylib|bin|wasm|sqlite|db|xlsx?|ppt|doc|woff2?|ttf|otf|eot)$/i;

/**
 * Sniff whether a raw buffer is binary (audio/video/image/archive/executable)
 * rather than valid UTF-8 plain text (Wave-6 P1A). Valid UTF-8 text in any
 * language (ASCII, Latin, Arabic, CJK, Cyrillic, emoji, Markdown, CSV, JSON,
 * source code) contains zero NUL bytes and zero invalid UTF-8 replacement
 * bursts, so false positives are zero while binary blobs like `.m4a` or raw
 * ZIPs are caught even when mislabeled as `application/octet-stream`.
 */
export function isLikelyBinaryBuffer(buffer: Buffer): boolean {
  if (!buffer || buffer.length === 0) return false;
  const sample = buffer.subarray(0, 8192);
  // Check common binary container magic headers first.
  if (sample.length >= 4) {
    const b0 = sample[0], b1 = sample[1], b2 = sample[2], b3 = sample[3];
    // PNG, JPEG, GIF, ZIP/OOXML, GZIP, 7z, RAR, ID3/MP3, OGG, FLAC, RIFF, ELF, OLE2
    if (
      (b0 === 0x89 && b1 === 0x50 && b2 === 0x4E && b3 === 0x47) || // PNG
      (b0 === 0xFF && b1 === 0xD8 && b2 === 0xFF) ||                // JPEG
      (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) || // GIF8
      (b0 === 0x50 && b1 === 0x4B && b2 === 0x03 && b3 === 0x04) || // ZIP / OOXML
      (b0 === 0x1F && b1 === 0x8B) ||                               // GZIP
      (b0 === 0x37 && b1 === 0x7A && b2 === 0xBC && b3 === 0xAF) || // 7z
      (b0 === 0x52 && b1 === 0x61 && b2 === 0x72 && b3 === 0x21) || // RAR
      (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) ||                // MP3 ID3
      (b0 === 0x4F && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) || // OGG
      (b0 === 0x66 && b1 === 0x4C && b2 === 0x61 && b3 === 0x43) || // FLAC
      (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) || // RIFF (WAV/AVI/WEBP)
      (b0 === 0x7F && b1 === 0x45 && b2 === 0x4C && b3 === 0x46) || // ELF
      (b0 === 0xD0 && b1 === 0xCF && b2 === 0x11 && b3 === 0xE0)    // OLE2 (legacy .doc/.xls/.ppt)
    ) {
      return true;
    }
    // ISO BMFF (M4A / MP4 / MOV / HEIC): bytes 4..7 == 'ftyp'
    if (sample.length >= 8 && sample[4] === 0x66 && sample[5] === 0x74 && sample[6] === 0x79 && sample[7] === 0x70) {
      return true;
    }
    // SQLite 3 header: 'SQLite format 3\0'
    if (sample.length >= 16 && sample.subarray(0, 16).toString('ascii') === 'SQLite format 3\0') {
      return true;
    }
  }

  let nulCount = 0;
  let ctrlCount = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b === 0x00) {
      nulCount++;
      if (nulCount >= 2 || sample.length < 64) return true;
    } else if ((b < 0x09) || (b > 0x0D && b < 0x20 && b !== 0x1B) || b === 0x7F) {
      ctrlCount++;
    }
  }
  if (ctrlCount / sample.length > 0.10) return true;

  // High UTF-8 replacement character ratio signals non-UTF-8 binary payload.
  const decoded = sample.toString('utf-8');
  let replCount = 0;
  for (let i = 0; i < decoded.length; i++) {
    if (decoded.charCodeAt(i) === 0xFFFD) replCount++;
  }
  if (replCount >= 8 && replCount / decoded.length > 0.05) return true;

  return false;
}

/**
 * Classify whether an embeddings error during background document ingestion is
 * transient (safe to retry with backoff on the same provider/vector space).
 * Permanent errors (400/401/402/403/404, missing API key, dimension mismatch)
 * return false so ingestion fails fast without burning retries.
 */
export function isTransientEmbedError(err: unknown): boolean {
  const e = err as any;
  const status = Number(e?.response?.status ?? e?.status ?? 0);
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
  if (status >= 400 && status < 500) return false;
  const code = String(e?.code ?? '').toUpperCase();
  if (
    code === 'ECONNABORTED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND' ||
    code === 'ERR_SOCKET_CLOSED'
  ) {
    return true;
  }
  const msg = String(e?.message ?? err ?? '');
  if (/no embeddings backend configured|dimensions|401|402|403/i.test(msg)) return false;
  return /timeout|timed out|429|rate.?limit|econnreset|socket hang up|etimedout|50[0234]/i.test(msg);
}

/**
 * Embed document chunks in bounded groups with transient retry + backoff
 * (Wave-6 P1B). Isolates retries to one group at a time (20 chunks = 2
 * DashScope batches) so a transient 429 / ECONNRESET / timeout on batch 4/5
 * never throws away batches 1..3 or permanently errors the uploaded document.
 */
export async function embedChunksForIngestion(
  chunkTexts: string[],
  embeddingProvider: EmbeddingProvider = 'dashscope',
  opts?: {
    groupSize?: number;
    maxAttempts?: number;
    backoffMs?: readonly number[];
    attemptTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<number[][]> {
  if (chunkTexts.length === 0) return [];
  const groupSize = Math.max(1, Math.floor(opts?.groupSize ?? INGEST_EMBED_GROUP_SIZE));
  const maxAttempts = Math.max(1, Math.floor(opts?.maxAttempts ?? INGEST_EMBED_MAX_ATTEMPTS));
  const backoffMs = opts?.backoffMs ?? [1_000, 2_500];
  const attemptTimeoutMs = opts?.attemptTimeoutMs ?? INGEST_EMBED_ATTEMPT_TIMEOUT_MS;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const allEmbeddings: number[][] = [];
  const totalGroups = Math.ceil(chunkTexts.length / groupSize);
  for (let i = 0, g = 0; i < chunkTexts.length; i += groupSize, g++) {
    const group = chunkTexts.slice(i, i + groupSize);
    const groupTimeoutMs = Math.min(90_000, Math.max(30_000, Math.ceil(group.length / 10) * 20_000));
    let lastErr: unknown;
    let embedded: number[][] | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        embedded = await embedTexts(group, embeddingProvider, {
          bucket: 'ingest',
          timeoutMs: groupTimeoutMs,
          attemptTimeoutMs,
        });
        break;
      } catch (err) {
        lastErr = err;
        if (attempt >= maxAttempts || !isTransientEmbedError(err)) {
          throw err;
        }
        const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 1_500;
        logger.warn(
          `Ingestion embed transient error on group ${g + 1}/${totalGroups} (attempt ${attempt}/${maxAttempts}): ` +
          `${(err as any)?.message ?? err} — retrying in ${delay}ms`,
        );
        await sleep(delay);
      }
    }
    if (!embedded) throw lastErr ?? new Error(`Ingestion embed failed on group ${g + 1}/${totalGroups}`);
    allEmbeddings.push(...embedded);
  }
  return allEmbeddings;
}

/**
 * Extract plain text from a file buffer based on MIME type.
 */
export async function extractTextFromBuffer(
  buffer: Buffer,
  mimeType: string,
  filename: string
): Promise<string> {
  try {
    const normMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    const normName = String(filename || '').trim();

    if (normMime === 'application/pdf' || /\.pdf$/i.test(normName)) {
      // Text layer read (pdf-parse, deterministic) when the PDF has one;
      // vision OCR — labeled, only for scanned/image-only PDFs — otherwise
      // (ticket e4115815: a model transcription never replaces a real layer).
      // Shared extractor: see pdf-extract.ts.
      return await extractPdfText(buffer, filename);
    }

    if (
      normMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      /\.docx$/i.test(normName)
    ) {
      const result = await mammoth.extractRawText({ buffer });
      return result.value;
    }

    // PPTX (public #84, CHAT-8): slide text + speaker notes. Before this branch
    // a deck reaching the knowledge base (a Gmail attachment, add_knowledge_file
    // on a lane-generated deck) fell through to the utf-8 decode below and
    // ingested the raw ZIP bytes. Throws like the other branches — callers
    // record the error instead of storing garbage.
    if (normMime === PPTX_MIME || /\.pptx$/i.test(normName)) {
      return extractPptxTextFromBuffer(buffer);
    }

    // Wave-6 P1A: reject unsupported binary formats (e.g. .m4a audio, video,
    // archives, spreadsheets, raw executables) BEFORE decoding as UTF-8. Without
    // this guard a 25 MB `.m4a` uploaded via `add_knowledge_file` or Gmail fell
    // through to `buffer.toString('utf-8')`, creating a 25M-char garbage doc.
    if (
      BINARY_MIME_PREFIXES.some((p) => normMime.startsWith(p)) ||
      BINARY_MIME_EXACT.has(normMime) ||
      BINARY_EXTENSION_RE.test(normName) ||
      isLikelyBinaryBuffer(buffer)
    ) {
      throw new Error(
        `Unsupported binary file format (${normMime || normName || 'binary'}): plain text cannot be extracted for knowledge base ingestion.`,
      );
    }

    // TXT, MD, and other text formats — strip Postgres-illegal NUL bytes and
    // lone UTF-16 surrogates so downstream chunk/metadata inserts never fail 22P05.
    return stripPgUnsafe(buffer.toString('utf-8'));
  } catch (err: any) {
    logger.error(`Text extraction failed for ${filename}:`, err.message);
    throw new Error(`Failed to extract text from ${filename}: ${err.message}`);
  }
}

// ── URL Content Analysis (via CrossModel) ─────────────────────────────────────

/**
 * Fetch a URL's content for the knowledge base — the BrightData scrape (the same
 * `scrape_as_markdown` tool chat uses; PDFs route through the tiered PDF
 * extractor automatically) becomes the document body VERBATIM, topped with a
 * short utility-seat overview so retrieval has a summary chunk to land on.
 *
 * History: until 2026-09-22 this fanned out to THREE frontier models with web
 * search (GPT-5.6, Grok 4.5, Gemini 3.5 Flash) and stored their synthesized
 * summary — lossy for RAG (a summary drops the very facts a later question
 * needs), three paid searches per URL, and a hard failure on any instance
 * without frontier keys. The owner removed every frontier model; the scrape is
 * faithful, one call, and works on every instance with the web tools.
 */
export async function analyzeUrlWithCrossModel(url: string, documentName: string): Promise<string> {
  logger.info(`Fetching URL for the knowledge base: ${url}`);
  const scraped = (await scrapeUrlWithBrightData(url)).replace(/^\[Scraped Content from [^\]]*\]\s*/, '').trim();
  if (!scraped) {
    // Self-host setup hardening (2026-10-20): an empty scrape on an instance
    // with no search/fetch backend is a configuration fact, not the page's fault.
    throw new Error(webSearchStatus().configured
      ? 'Could not fetch the URL content — the page returned nothing readable (blocked, empty, or unreachable).'
      : `Could not fetch the URL: web page fetching is not configured on this Digby instance (no BrightData token or MCP gateway) — an admin enables web search under Account → Admin → Setup.${webSearchProblemSuffix()}`);
  }
  const body = scraped.length > URL_BODY_MAX_CHARS
    ? `${scraped.slice(0, URL_BODY_MAX_CHARS)}\n\n[… truncated at ${URL_BODY_MAX_CHARS.toLocaleString()} characters]`
    : scraped;
  const overview = await summarizeUrlBody(url, documentName, body);
  return `# ${documentName}\nSource: ${url}\n\n${overview ? `## Overview\n${overview}\n\n## Content\n` : ''}${body}`;
}

/** Stored body cap — a whole site dump would blow the chunker and the embed budget. */
const URL_BODY_MAX_CHARS = 200_000;
/** How much of the body the overview pass reads. */
const URL_OVERVIEW_INPUT_CHARS = 12_000;

/** A 3-6 line factual overview from the Utility seat — fail-open to '' (the body still stores). */
async function summarizeUrlBody(url: string, documentName: string, body: string): Promise<string> {
  const prompt = `You are preparing reference material for a knowledge base. Below is the content fetched from ${url} (document name: "${documentName}").

Write a 3-6 line OVERVIEW in Markdown bullet points: what the page is, its main topic, and the key facts, figures, dates and conclusions it states. Use only what the content says — never add outside knowledge. Output ONLY the bullets.

CONTENT (may be truncated):
${body.slice(0, URL_OVERVIEW_INPUT_CHARS)}`;
  try {
    const overview = await utilityChat(
      [{ role: 'user', content: prompt }],
      { maxTokens: 600, temperature: 0.2, timeout: 45000 },
    );
    return (overview || '').trim();
  } catch (err: any) {
    logger.warn(`URL overview skipped for ${url}: ${err?.message || err}`);
    return '';
  }
}

// ── Main Ingestion Pipeline ───────────────────────────────────────────────────

/**
 * Process a document: extract → chunk → contextualize → embed → store.
 * Updates document status throughout. Designed to be called fire-and-forget.
 *
 * @param documentId  - The document to process
 * @param rawText     - Pre-extracted text (for file uploads). If omitted,
 *                      URL documents fetch their content via CrossModel.
 */
export async function processDocument(documentId: string, rawText?: string): Promise<void> {
  // Wait for an ingestion slot — prevents API flooding when many files upload at once
  await acquireIngestionSlot();
  logger.info(`Starting ingestion for document: ${documentId} (active: ${activeIngestions}/${MAX_CONCURRENT_INGESTIONS})`);

  let doc: any;
  try {
    doc = await prisma.projectDocument.findUnique({
      where: { id: documentId },
    });

    if (!doc) {
      logger.error(`Document not found: ${documentId}`);
      return;
    }

    // Determine raw text source
    let text = rawText;

    if (!text) {
      if (doc.mimeType === 'url') {
        if (!doc.sourceUrl) throw new Error('URL document missing sourceUrl');
        text = await analyzeUrlWithCrossModel(doc.sourceUrl, doc.name);
      } else {
        throw new Error('rawText required for non-URL documents');
      }
    }

    const rawTextToProcess = text.length > MAX_INGEST_DOCUMENT_CHARS
      ? `${text.slice(0, MAX_INGEST_DOCUMENT_CHARS)}\n\n[… truncated at ${MAX_INGEST_DOCUMENT_CHARS.toLocaleString()} characters for knowledge base ingestion]`
      : text;
    if (text.length > MAX_INGEST_DOCUMENT_CHARS) {
      logger.warn(`Document ${documentId} (${doc.name}) exceeded ${MAX_INGEST_DOCUMENT_CHARS} chars (${text.length}) — truncated for safe ingestion`);
    }
    const charCount = rawTextToProcess.length;

    // Step 1: Chunk
    logger.info(`Chunking document ${documentId} (${charCount} chars)...`);
    const rawChunks = await chunkText(rawTextToProcess, doc.name);
    logger.info(`Created ${rawChunks.length} chunks`);

    // Memory/Context Phase 3: persist hierarchical section outline (TOC) in context-store
    // for on-demand navigation via `get_document_outline` (best-effort, zero schema migration).
    void import('./memory/doc-outline.service')
      .then((m) => m.saveDocumentOutline(documentId, doc!.name, rawTextToProcess))
      .catch(() => undefined);

    if (rawChunks.length === 0) {
      await prisma.projectDocument.update({
        where: { id: documentId },
        data: { status: 'error', errorMsg: 'Document appears to be empty or unreadable' },
      });
      return;
    }

    // Step 2: Contextual retrieval (add context sentences via Digby)
    logger.info(`Adding context to chunks for document ${documentId}...`);
    const contextualizedChunks = await addContextToChunks(rawTextToProcess, rawChunks, doc.name);

    // Step 3 & 4: Embed all chunks when an embeddings backend is configured.
    // Zero-embedding self-hosted fallback: when no embeddings model or DashScope
    // key is configured on this instance, skip vector embedding cleanly and store
    // chunks with `embedding = NULL` so Postgres GIN full-text search, section
    // outlines (`get_document_outline`), and `read_document` work out-of-the-box.
    // Configured overrides that fail to resolve or mismatch dimensions STILL fail
    // closed (preventing mixed vector spaces).
    const embeddingProvider: EmbeddingProvider = 'dashscope';
    const chunkTexts = contextualizedChunks.map(c => c.content);
    const hasEmbeddings = typeof embeddingsBackendConfigured === 'function'
      ? await embeddingsBackendConfigured()
      : true;
    let embeddings: Array<number[] | null>;
    if (!hasEmbeddings) {
      logger.info(
        `No embeddings backend configured — ingesting document ${documentId} (${contextualizedChunks.length} chunks) in full-text search mode`
      );
      embeddings = contextualizedChunks.map(() => null);
    } else {
      logger.info(`Embedding ${contextualizedChunks.length} chunks...`);
      try {
        embeddings = await embedChunksForIngestion(chunkTexts, embeddingProvider);
      } catch (embedErr: any) {
        if (/no embeddings backend configured/i.test(String(embedErr?.message ?? ''))) {
          logger.info(
            `Embeddings backend unconfigured during ingestion — falling back to full-text search mode for document ${documentId}`
          );
          embeddings = contextualizedChunks.map(() => null);
        } else {
          throw embedErr;
        }
      }
    }

    // Step 5: Store in project_chunks (pgvector + GIN FTS)
    logger.info(`Storing ${contextualizedChunks.length} chunks in project_chunks...`);
    await storeChunks(
      documentId,
      doc.projectId,
      doc.userId,
      contextualizedChunks,
      embeddings
    );

    // Step 6: Update document status
    await prisma.projectDocument.update({
      where: { id: documentId },
      data: {
        status: 'ready',
        charCount,
        chunkCount: contextualizedChunks.length,
        errorMsg: null, // Clear the temp rawText storage
      },
    });

    logger.info(`Document ${documentId} ingested: ${contextualizedChunks.length} chunks, ${charCount} chars`);

    // One-Digby (Phase 1B): if the project has a PROVISIONED workspace, also
    // commit the extracted text into the repo as knowledge/<name>.md. Fire-and-
    // forget + best-effort: RAG is already durable above; a repo commit failure
    // must never fail ingestion. No auto-provision here — syncKnowledgeToRepo
    // catches up when a workspace appears later.
    if (doc.projectId) {
      const projectId = doc.projectId;
      void (async () => {
        try {
          const { commitKnowledgeFile } = await import('../digby/coding/project-workspace.service');
          await commitKnowledgeFile(projectId, {
            name: doc.name, mimeType: doc.mimeType, sourceUrl: (doc as any).sourceUrl,
            text: rawTextToProcess,
          });
        } catch { /* best-effort */ }
      })();
    }
  } catch (err: any) {
    // Use err.message (string) to avoid circular-reference issues when logging axios errors
    const errMsg = err?.message || 'Processing failed';
    logger.error(`Ingestion failed for document ${documentId}: ${errMsg}`);

    // Mark document as error (Wave-10: strip NUL/lone surrogates AFTER slicing
    // so a poisoned error string never breaks the error-status write and strands
    // the row in 'processing' forever; ignore P2025 if deleted mid-flight).
    try {
      const safeErrorMsg = stripPgUnsafe(String(errMsg).slice(0, 500));
      await prisma.projectDocument.update({
        where: { id: documentId },
        data: {
          status: 'error',
          errorMsg: safeErrorMsg,
        },
      });
    } catch (updateErr: any) {
      if (updateErr?.code !== 'P2025') {
        logger.error(`Failed to update document error status: ${updateErr?.message}`);
      }
    }
  } finally {
    // Always release the slot so queued ingestions can proceed
    releaseIngestionSlot();
  }
}

/**
 * Wave-5 P3: stale-processing reaper for `project_documents`.
 *
 * `processDocument` runs asynchronously in-process; if the backend container
 * restarts or deploys mid-ingestion, the document row stays in `status =
 * 'processing'` forever (observed live: 2 docs stuck 7–26 days). This bounded
 * sweep marks any row still `'processing'` older than `maxAgeMs` (default 30m)
 * as `'error'` with a clear recovery message. Never throws.
 */
export const STALE_PROCESSING_DOC_MAX_AGE_MS = 30 * 60_000;
export const STALE_PROCESSING_DOC_ERROR_MSG =
  'Document processing was interrupted (server restart or timeout) — please re-upload or retry.';

export async function reapStaleProcessingDocuments(
  maxAgeMs: number = STALE_PROCESSING_DOC_MAX_AGE_MS,
  nowMs: number = Date.now(),
): Promise<number> {
  const safeAgeMs = Number.isFinite(maxAgeMs) && maxAgeMs >= 60_000 ? maxAgeMs : STALE_PROCESSING_DOC_MAX_AGE_MS;
  const cutoff = new Date(nowMs - safeAgeMs);
  try {
    const res = await prisma.projectDocument.updateMany({
      where: { status: 'processing', createdAt: { lt: cutoff } },
      data: {
        status: 'error',
        errorMsg: STALE_PROCESSING_DOC_ERROR_MSG,
      },
    });
    const count = typeof res?.count === 'number' ? res.count : 0;
    if (count > 0) {
      logger.warn(`ingestion: reaped ${count} stale processing project_document(s) older than ${Math.round(safeAgeMs / 60_000)}m`);
    }
    return count;
  } catch (err: any) {
    logger.warn(`ingestion: stale processing document sweep failed (non-fatal): ${err?.message ?? err}`);
    return 0;
  }
}
