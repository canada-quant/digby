/**
 * AGT-8 — extract → chunk → embed → store, for ONE synced file.
 *
 * REUSES the knowledge-base pieces (no second pipeline):
 *   - extraction: text-extract.ts (PDF via pdf-extract's layout-faithful path,
 *     DOCX via mammoth, PPTX via pptx-extract, XLSX via exceljs, plain text);
 *     Google Docs / Slides arrive exported as text/plain, Sheets as xlsx;
 *   - chunking: rag.service chunkText (the same 2,000 / 200 splitter);
 *   - embedding: rag.service embedTexts — whatever the instance's Embeddings
 *     SEAT resolves to (a custom / self-hosted endpoint wins; the built-in
 *     DashScope default otherwise). Never a hard-coded cloud.
 *
 * Two deliberate differences from KB ingestion:
 *   - no per-chunk "contextualise" model call: a synced drive can hold
 *     thousands of files, and that call would send every chunk to the utility
 *     model a second time. Each chunk instead carries a deterministic header
 *     (the file name and folder path) so retrieval still has its context;
 *   - an instance with NO embeddings backend still indexes: chunks are stored
 *     without a vector and the keyword leg finds them (a transient embed
 *     failure, by contrast, is retried — the item stays pending).
 *
 * Chunks go to work_sync_chunks — never project_chunks — so no knowledge-base
 * retrieval path (which knows nothing about source ACLs) can surface them.
 * Logs carry ids and counts only.
 */

import prisma from '../../../config/database';
import { stripNulBytes } from '../memory/text-utils';
import { WORK_SYNC_LIMITS, type ExtractFamily } from './work-sync-config';

export interface RawDb {
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<unknown>;
}

export interface IndexerDeps {
  db: RawDb;
  chunk(text: string, name: string): Promise<Array<{ content: string; chunkIndex: number; tokenCount: number }>>;
  embed(texts: string[]): Promise<number[][]>;
  extract(family: ExtractFamily, bytes: Buffer, name: string): Promise<string>;
}

/** Extractor answers that mean "failed" (text-extract.ts never throws; it returns a bracketed note). */
const FAILURE_NOTE = /^\[(?:DOCX|PPTX|XLSX)[^\]]*(?:failed|no worksheets)[^\]]*\]$/i;

async function defaultExtract(family: ExtractFamily, bytes: Buffer, name: string): Promise<string> {
  const te = await import('../text-extract');
  switch (family) {
    case 'pdf': return te.extractPdfUploadText(bytes, name);
    case 'docx': return te.extractDocxText(bytes);
    case 'pptx': return te.extractPptxText(bytes);
    case 'xlsx': case 'gsheet': return te.extractXlsxText(bytes); // Sheets arrive exported as xlsx (every sheet)
    case 'text': case 'gdoc': case 'gslides': return te.extractPlainText(bytes); // Docs / Slides arrive exported as text/plain
    default: return '';
  }
}

const defaultDeps: IndexerDeps = {
  get db() { return prisma as unknown as RawDb; },
  async chunk(text, name) {
    const { chunkText } = await import('../rag.service');
    return chunkText(text, name);
  },
  async embed(texts) {
    const { embedTexts } = await import('../rag.service');
    return embedTexts(texts, 'dashscope', { bucket: 'ingest' });
  },
  extract: defaultExtract,
};

let deps: IndexerDeps = defaultDeps;
/** Tests only. */
export function __setIndexerDepsForTests(d: Partial<IndexerDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

export class ExtractionFailedError extends Error {
  constructor() { super('extraction failed'); this.name = 'ExtractionFailedError'; }
}

/** Bytes → plain text (capped). Throws ExtractionFailedError on an extractor failure note. '' = nothing readable. */
export async function extractWorkText(family: ExtractFamily, bytes: Buffer, name: string): Promise<string> {
  const raw = String((await deps.extract(family, bytes, name)) ?? '');
  const t = raw.trim();
  if (FAILURE_NOTE.test(t)) throw new ExtractionFailedError();
  return stripNulBytes(t).slice(0, WORK_SYNC_LIMITS.textCharsMax);
}

/** True when the embed error is "this instance has no embeddings backend" (index keyword-only) rather than a transient failure. */
export function isEmbeddingsUnconfigured(err: unknown): boolean {
  return /no embeddings backend configured/i.test(String((err as any)?.message ?? err));
}

/**
 * Replace an item's chunks with `text`'s. Returns the chunk count and whether
 * vectors were stored. Throws on a transient embed failure (the caller keeps
 * the item pending and retries).
 */
export async function indexItemText(
  item: { id: string; sourceId: string; name: string; path: string | null; webUrl: string | null },
  text: string,
): Promise<{ chunkCount: number; embedded: boolean }> {
  const header = `File: ${item.name}${item.path ? `\nFolder: ${item.path.replace(/\/[^/]*$/, '') || '/'}` : ''}`;
  const raw = (await deps.chunk(text, item.name)).slice(0, WORK_SYNC_LIMITS.chunksPerItemMax);
  const chunks = raw.map((c, i) => ({ content: stripNulBytes(`${header}\n\n${c.content}`), chunkIndex: i, tokenCount: c.tokenCount }));
  let vectors: (number[] | null)[] = chunks.map(() => null);
  let embedded = false;
  if (chunks.length) {
    try {
      const v = await deps.embed(chunks.map((c) => c.content));
      if (v.length !== chunks.length) throw new Error(`embedding count mismatch: ${v.length} vs ${chunks.length}`);
      vectors = v;
      embedded = true;
    } catch (err) {
      if (!isEmbeddingsUnconfigured(err)) throw err;
    }
  }
  await deps.db.$executeRawUnsafe('DELETE FROM work_sync_chunks WHERE "itemId" = $1', item.id);
  const BATCH = 50;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const slice = chunks.slice(i, i + BATCH);
    const values: string[] = [];
    const params: unknown[] = [];
    let n = 1;
    slice.forEach((c, j) => {
      const vec = vectors[i + j];
      values.push(`(gen_random_uuid()::text, $${n++}, $${n++}, $${n++}, ${vec ? `$${n++}::vector` : 'NULL'}, $${n++}, $${n++}, $${n++}::jsonb)`);
      params.push(item.id, item.sourceId, c.content);
      if (vec) params.push(`[${vec.join(',')}]`);
      params.push(c.chunkIndex, c.tokenCount, JSON.stringify({ name: stripNulBytes(item.name), ...(item.webUrl ? { webUrl: item.webUrl } : {}) }));
    });
    await deps.db.$executeRawUnsafe(
      `INSERT INTO work_sync_chunks (id, "itemId", "sourceId", content, embedding, "chunkIndex", "tokenCount", metadata) VALUES ${values.join(', ')}`,
      ...params,
    );
  }
  return { chunkCount: chunks.length, embedded };
}
