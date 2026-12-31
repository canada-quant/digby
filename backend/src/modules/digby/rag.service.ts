/**
 * RAG Service — Chunking, Embedding, and Retrieval
 * 
 * Pipeline:
 *   Text → Chunk → Contextualize (Digby) → Embed → Store (pgvector)
 *
 * Embedding + rerank are open-source-only via Alibaba DashScope (both model sets):
 *   - Embeddings: Qwen text-embedding-v4 (1536 dims) — compatible with the pgvector column
 *   - Rerank:     gte-rerank (Qwen GTE cross-encoder), with graceful fallback to RRF order
 *
 * Retrieval:
 *   Query → Embed (DashScope) → Semantic search (pgvector cosine) + Keyword search (tsvector)
 *         → RRF merge → DashScope gte-rerank → top-5 chunks
 *
 * IMPORTANT: Documents must be queried with the same embedding model used at ingestion.
 * Everything now embeds with DashScope text-embedding-v4 — documents embedded under the
 * previous OpenAI/Fireworks models are in a different vector space and must be re-ingested.
 */

import axios from 'axios';
import { randomUUID } from 'crypto';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import prisma from '../../config/database';
import logger from '../../utils/logger';
import { excludeUserSpaceWhere } from './platform/user-space-policy';
import { logExternal } from '../../utils/log-level';
import { utilityChat } from '../../utils/utility-llm';
import { stripNulBytes, stripPgUnsafe, pgSafeDeep } from './memory/text-utils';

/** Guard against partial test mocks of ./memory/text-utils that only stub stripNulBytes. */
const safePgText = (s: string): string => (typeof stripPgUnsafe === 'function' ? stripPgUnsafe(s) : stripNulBytes(s));
const safePgJson = <T>(v: T): T => (typeof pgSafeDeep === 'function' ? pgSafeDeep(v) : v);
import { truncateMatryoshka } from './model-endpoints/matryoshka';
import { processTag } from './platform/process-tag';
import { type EmbedBucket, EMBED_GWLESS_DIRECT, legFromAttributionHeaders, markEmbedLane } from './memory/embed-failure';
import { acquireEmbedOutboundSlot, releaseEmbedOutboundSlot } from './embed-outbound-admission';
import { acquireRerankOutboundSlot, releaseRerankOutboundSlot } from './rerank-outbound-admission';
import {
  extractDocumentSections,
  resolveSectionForOffset,
  buildSectionAwareChunkContext,
} from './memory/doc-outline.service';
import { filterCrossProjectEnabledIds } from './memory/memory-access';
import { assertSovereignUrlAllowed, sovereignStrictMode, sovereignStrictRefusalMessage } from './platform/sovereign-strict';
import { providerAuthHeaders } from './coding/provider-key-pool';
import {
  clearEmbedCacheL1,
  embedWithSharedCache,
  type EmbedCacheHit,
} from './memory/embed-cache-store';

export type { EmbedCacheHit };

// SOTA calibrated cross-project RAG relevance gates (No-Answer Gate + Score-Cliff Autocut):
// Prevent unrelated plain/cross-project KB chunks from leaking into chats when
// neither the cross-encoder reranker nor vector cosine confirms genuine relevance.
export const GLOBAL_RAG_RERANK_MIN_SCORE = 0.35;
export const GLOBAL_RAG_COSINE_MIN_SCORE = 0.32;
export const GLOBAL_RAG_CLIFF_TOP_MIN = 0.65;
export const GLOBAL_RAG_CLIFF_RATIO = 0.50;
export const RAG_QUERY_MAX_CHARS = 2000;
export const RAG_CHUNK_RENDER_CAP = 2400;

const RAG_FTS_MAX_TOKENS = 12;
const RAG_FTS_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was',
  'one', 'our', 'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see',
  'two', 'way', 'who', 'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'any',
  'what', 'when', 'where', 'which', 'with', 'from', 'have', 'were', 'been', 'then',
  'than', 'would', 'should', 'could', 'into', 'only', 'over', 'about', 'their', 'there',
  'these', 'those', 'because', 'please', 'this', 'that', 'does', 'look', 'like', 'check',
  'tell', 'show', 'find', 'give', 'make', 'want', 'need', 'know', 'more', 'some', 'such',
  'very', 'just', 'also', 'will', 'your', 'they', 'them', 'here', 'from', 'with', 'what',
]);

/**
 * Extract distinctive lowercase query tokens for zero-row vectorless FTS OR fallback.
 * Sanitized strictly to plain word chars so the result stays a safe bound parameter.
 * Pure & exported for unit tests.
 */
export function ragFtsTokens(query: string): string[] {
  const seen = new Set<string>();
  const matches = safePgText(String(query ?? '')).toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
  for (const tok of matches) {
    if (RAG_FTS_STOPWORDS.has(tok)) continue;
    seen.add(tok);
    if (seen.size >= RAG_FTS_MAX_TOKENS) break;
  }
  return [...seen];
}

/**
 * Build an OR-joined `websearch_to_tsquery` string for multi-term natural-language
 * queries when both semantic retrieval and strict-AND `plainto_tsquery` returned 0 rows.
 * Returns `null` for 0–1 distinctive tokens (`plainto_tsquery` already searched it).
 * Pure & exported for unit tests.
 */
export function buildRagFtsOrQuery(query: string): string | null {
  const tokens = ragFtsTokens(query);
  return tokens.length >= 2 ? tokens.join(' OR ') : null;
}

function ragTokenStem(tok: string): string {
  if (tok.length >= 6 && tok.endsWith('ing')) return tok.slice(0, -3);
  if (tok.length >= 5 && (tok.endsWith('ed') || tok.endsWith('es'))) return tok.slice(0, -2);
  if (tok.length >= 5 && tok.endsWith('s')) return tok.slice(0, -1);
  return tok;
}

/**
 * Cross-project / global OR-fallback precision guard: requires a multi-term query
 * to match at least 2 distinct query tokens (with lightweight stem matching) in the
 * chunk body or document name so a stray single common word never pulls unrelated
 * project documents into an open chat. Pure & exported for unit tests.
 */
export function filterGlobalOrFallbackRows<T extends { content?: string; documentName?: string }>(
  rows: T[],
  tokens: readonly string[],
): T[] {
  if (!rows.length || tokens.length < 2) return rows;
  const stems = [...new Set(tokens.map(ragTokenStem).filter((s) => s.length >= 3))];
  if (stems.length < 2) return rows;
  return rows.filter((row) => {
    const hay = `${String(row.documentName ?? '')} ${String(row.content ?? '')}`.toLowerCase();
    let hits = 0;
    for (const s of stems) {
      if (hay.includes(s)) {
        hits += 1;
        if (hits >= 2) return true;
      }
    }
    return false;
  });
}

/**
 * Bound a RAG query string to `RAG_QUERY_MAX_CHARS` before embedding/tsquery
 * so huge pasted prompts never blow embedding limits or Postgres tsquery cost.
 * Pure & exported for tests.
 */
export function boundRagQuery(query: string): string {
  const clean = safePgText(String(query ?? '')).trim();
  if (clean.length <= RAG_QUERY_MAX_CHARS) return clean;
  // Preserve BOTH the opening context and the trailing question (users frequently
  // paste a long log/email before asking their actual question at the bottom).
  const sep = '\n...\n';
  const headBudget = Math.floor((RAG_QUERY_MAX_CHARS - sep.length) * 0.6);
  const tailBudget = RAG_QUERY_MAX_CHARS - sep.length - headBudget;
  let headCut = headBudget;
  if (clean.charCodeAt(headCut - 1) >= 0xd800 && clean.charCodeAt(headCut - 1) <= 0xdbff) headCut -= 1;
  let tailStart = clean.length - tailBudget;
  if (clean.charCodeAt(tailStart) >= 0xdc00 && clean.charCodeAt(tailStart) <= 0xdfff) tailStart += 1;
  return `${clean.slice(0, headCut).trimEnd()}${sep}${clean.slice(tailStart).trimStart()}`;
}

export interface ChunkSignalMeta {
  semanticScore: number | null;
  hasKeywordHit: boolean;
}

/**
 * Calibrated No-Answer Gate + Score-Cliff Autocut for cross-project / global RAG chunks.
 * Pure & exported for unit tests.
 */
export function filterRelevantCrossProjectChunks(
  chunks: RetrievedChunk[],
  opts: { reranked: boolean; metaById?: Map<string, ChunkSignalMeta> },
): RetrievedChunk[] {
  if (!chunks.length) return [];
  if (opts.reranked) {
    const aboveFloor = chunks.filter((c) => Number.isFinite(c.relevanceScore) && c.relevanceScore >= GLOBAL_RAG_RERANK_MIN_SCORE);
    if (!aboveFloor.length) return [];
    // Wave-9 F4: never assume index 0 is the maximum score (unsorted/custom rerankers).
    const top = aboveFloor.reduce((max, c) => Math.max(max, c.relevanceScore), -Infinity);
    if (top >= GLOBAL_RAG_CLIFF_TOP_MIN) {
      const cliffFloor = Math.max(GLOBAL_RAG_RERANK_MIN_SCORE, top * GLOBAL_RAG_CLIFF_RATIO);
      return aboveFloor.filter((c) => c.relevanceScore >= cliffFloor);
    }
    return aboveFloor;
  }
  return chunks.filter((c) => {
    const meta = opts.metaById?.get(c.id);
    if (meta?.hasKeywordHit) return true;
    const sim = meta?.semanticScore ?? c.relevanceScore;
    return Number.isFinite(sim) && sim >= GLOBAL_RAG_COSINE_MIN_SCORE;
  });
}

function honestFallbackScore(candidate: any): number {
  const sem = typeof candidate?._semanticScore === 'number' && Number.isFinite(candidate._semanticScore)
    ? candidate._semanticScore
    : (typeof candidate?.score === 'number' && Number.isFinite(candidate.score) && !candidate?._hasKeywordHit ? candidate.score : null);
  if (sem !== null) return Math.max(0, Math.min(1, sem));
  if (candidate?._hasKeywordHit) {
    const kw = Number(candidate?.score);
    return Number.isFinite(kw) && kw > 0 ? Math.max(0.35, Math.min(0.85, 0.45 + kw)) : 0.5;
  }
  return 0;
}

function toFallbackRetrievedChunk(candidate: any): RetrievedChunk {
  return {
    id: candidate.id,
    documentId: candidate.documentId,
    documentName: candidate.documentName,
    mimeType: candidate.mimeType,
    content: candidate.content,
    chunkIndex: candidate.chunkIndex,
    relevanceScore: honestFallbackScore(candidate),
    metadata: candidate.metadata,
  };
}

// Alibaba DashScope — RAG embeddings (text-embedding-v4) + rerank (gte-rerank), open-source only
const DASHSCOPE_API_KEY = process.env.DASHSCOPE_API_KEY;
const activeDashscopeKey = (): string | undefined => (sovereignStrictMode() ? undefined : DASHSCOPE_API_KEY);

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RAGChunk {
  content: string;
  chunkIndex: number;
  tokenCount: number;
  metadata: {
    page?: number;
    section?: string;
    sectionIndex?: number;
    sourceUrl?: string;
    fileName: string;
  };
}

export interface RetrievedChunk {
  id: string;
  documentId: string;
  documentName: string;
  mimeType: string;
  content: string;
  chunkIndex: number;
  relevanceScore: number;
  metadata: any;
  /** Set only for cross-project results — the project the chunk came FROM (for labeling). */
  sourceProjectName?: string;
}

// ── Chunking ──────────────────────────────────────────────────────────────────

/**
 * Split text into overlapping chunks using recursive character splitter.
 * Respects paragraph boundaries, handles markdown/code/prose.
 */
export async function chunkText(text: string, fileName: string): Promise<RAGChunk[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: 2000,      // ~500 tokens — good balance of context vs specificity
    chunkOverlap: 200,    // ~50 tokens overlap for continuity
    separators: ['\n\n', '\n', '. ', '! ', '? ', ' ', ''], // respect paragraph boundaries
  });

  const sections = extractDocumentSections(text, fileName);
  const docs = await splitter.createDocuments([text]);
  let searchCursor = 0;

  return docs.map((doc, i) => {
    const probe = doc.pageContent.slice(0, 80);
    let offset = probe ? text.indexOf(probe, Math.max(0, searchCursor - 300)) : -1;
    if (offset === -1 && probe) offset = text.indexOf(probe);
    if (offset >= 0) searchCursor = offset + Math.max(1, doc.pageContent.length - 250);
    const sec = offset >= 0 ? resolveSectionForOffset(sections, offset) : null;

    return {
      content: doc.pageContent,
      chunkIndex: i,
      tokenCount: Math.ceil(doc.pageContent.length / 4), // rough estimate: 4 chars/token
      metadata: {
        fileName,
        ...(sec ? { section: sec.path, sectionIndex: sec.index } : {}),
        // Extract page number if present in metadata
        page: doc.metadata?.loc?.lines?.from ? Math.floor(doc.metadata.loc.lines.from / 50) + 1 : undefined,
      },
    };
  });
}

// ── Contextual Retrieval (Anthropic method + Phase 3 hierarchical sections) ───

/**
 * Add a brief context sentence to each chunk using Digby.
 * Phase 3 upgrade: instead of contextualizing every chunk against only the
 * opening 3,000 chars of a long document, builds a hierarchical section tree
 * and feeds each chunk its opening overview + document TOC + exact parent
 * section breadcrumb & extractive summary.
 *
 * For large documents with many chunks, we process in batches of 5.
 */
export async function addContextToChunks(
  documentText: string,
  chunks: RAGChunk[],
  fileName: string
): Promise<RAGChunk[]> {
  const sections = extractDocumentSections(documentText, fileName);
  const sectionByIdx = new Map(sections.map((s) => [s.index, s]));

  const contextualizedChunks: RAGChunk[] = [];

  // Process in batches to avoid rate limiting
  const BATCH_SIZE = 5;
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const batch = chunks.slice(i, i + BATCH_SIZE);

    const batchResults = await Promise.all(
      batch.map(async (chunk) => {
        try {
          const chunkSec =
            typeof chunk.metadata?.sectionIndex === 'number'
              ? sectionByIdx.get(chunk.metadata.sectionIndex) ?? null
              : null;
          const docContext = buildSectionAwareChunkContext(documentText, sections, chunkSec);
          const contextSentence = await getContextSentence(docContext, chunk.content, fileName);
          return {
            ...chunk,
            content: `${contextSentence}\n\n${chunk.content}`,
          };
        } catch (err: any) {
          // Pass only the message string — axios errors have TLSSocket circular refs
          // that crash JSON.stringify inside the logger format
          logger.warn(`Failed to add context to chunk ${chunk.chunkIndex}, using as-is: ${err?.message || String(err)}`);
          return chunk;
        }
      })
    );

    contextualizedChunks.push(...batchResults);
  }

  return contextualizedChunks;
}

/**
 * Ask Digby to write a 1-2 sentence context description for a chunk.
 */
async function getContextSentence(docContext: string, chunkContent: string, fileName: string): Promise<string> {
  const prompt = `Document excerpt from "${fileName}":
<document>
${docContext}
</document>

Specific chunk to contextualize:
<chunk>
${chunkContent.substring(0, 500)}
</chunk>

In 1-2 sentences only, describe what this chunk is about in the context of the document. Be specific and factual. Output ONLY the context sentence, nothing else.`;

  return utilityChat(
    [{ role: 'user', content: prompt }],
    { maxTokens: 100, temperature: 0.3, timeout: 15000 }
  );
}

// ── Embedding ─────────────────────────────────────────────────────────────────

/**
 * Embedding provider type. RAG is open-source-only via DashScope, so the only
 * provider is 'dashscope' (Qwen text-embedding-v4, 1536 dims). The type and the
 * `provider` params are retained for signature stability across callers; every
 * value routes to DashScope.
 *
 * IMPORTANT: Query embeddings must use the same model as ingestion embeddings.
 * Everything embeds with text-embedding-v4 now — documents embedded under the
 * previous OpenAI/Fireworks models must be re-ingested to match the vector space.
 */
export type EmbeddingProvider = 'openai' | 'dashscope';

// Alibaba DashScope embedding endpoint (OpenAI-compatible)
const DASHSCOPE_EMBEDDING_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/embeddings';
// text-embedding-v4 — Qwen embeddings; supports a configurable `dimensions` param (1536 here).
const DASHSCOPE_EMBEDDING_MODEL = 'text-embedding-v4';
// pgvector columns are vector(1536) everywhere — every embedding path must match.
const EMBEDDING_DIMS = 1536;

/**
 * Digby Edge model-roles override for the NON-CHAT lanes: the admin can point
 * the embeddings/rerank roles at a registered custom endpoint
 * ('<label>:<modelId>' — model-roles.service). Returns null when the role is
 * unset or no longer resolves (built-in default applies). Dynamic import +
 * fail-open: a missing/broken config module must never take down RAG.
 */
async function roleEndpointTarget(
  role: 'embeddings' | 'rerank',
  pathSuffix: '/embeddings' | '/rerank',
): Promise<{ url: string; model: string; apiKey?: string | null; spec: string; matryoshka: boolean } | null> {
  let spec = '';
  try {
    const { getModelRoleOverrides } = await import('./model-endpoints/model-roles.service');
    spec = (await getModelRoleOverrides())[role] ?? '';
    if (!spec) return null;
    const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
    const reg = await resolveRegistryModel(spec);
    if (!reg) {
      if (role === 'embeddings') {
        // FAIL CLOSED: an embeddings override that is CONFIGURED but currently
        // unresolvable (endpoint disabled/deleted/renamed, key drift, DB blip
        // inside the registry lookup) must never silently swap to DashScope —
        // both are 1536-dim, nothing downstream would notice, and the wrong-
        // space vectors persist forever (adversarial review finding). Rerank
        // stays fail-open: its fallback only changes ordering, never data.
        throw new Error(`Embeddings model role "${spec}" is configured but does not currently resolve — refusing to embed with a different model (mixed vector spaces corrupt retrieval). Re-enable the endpoint or clear the role (Account → Admin → Endpoints).`);
      }
      logger.warn(`rag: ${role} role override "${spec}" no longer resolves — using the built-in default`);
      return null;
    }
    return { url: `${reg.baseUrl}${pathSuffix}`, model: reg.model, apiKey: reg.apiKey, spec, matryoshka: reg.matryoshka === true };
  } catch (err: any) {
    // A CONFIGURED embeddings override never degrades silently (see above);
    // config-read/import failures (spec unknown) stay fail-open — and
    // getModelRoleOverrides itself serves stale-on-error to shrink that window.
    if (role === 'embeddings' && spec) throw err;
    if (role === 'embeddings') logger.warn(`rag: embeddings role config unreadable (${err?.message}) — using the built-in default`);
    return null;
  }
}

/**
 * RESUME POINT for a retried embed call (2026-12-30 G4 gate-saturation fix).
 *
 * A multi-batch embed call is a serial loop of outbound requests; when batch b
 * fails with the sovereign gate's 429 (its 4.0 s slot-wait expiry) the
 * completed batches 0..b-1 are ALREADY embedded — the call-level throw used to
 * discard them and the retry re-sent every one of them into the same saturated
 * gate queue (2 retries = up to 3× duplicate slot tickets per store call).
 * The thrown error now carries this resume point (`err.embedResume`) and the
 * 429 retry passes it back in `opts.resume`: the loop starts again at batch b
 * with the completed vectors preserved, so a retry never re-embeds a batch
 * that already succeeded.
 */
export interface EmbedResume {
  /** Leading outbound batches already embedded (their vectors are `vectors`). */
  batchesDone: number;
  /** Vectors for batches 0..batchesDone-1, flattened in input order. */
  vectors: number[][];
}

/**
 * Embed an array of texts. Returns a 1536-dimensional vector for each input.
 * The instance's `embeddings` role override (custom OpenAI-compatible
 * /embeddings endpoint) wins when set; otherwise DashScope text-embedding-v4
 * (RAG is open-source-only). The `provider` arg is accepted for backward
 * compatibility but ignored.
 */
export async function embedTexts(
  texts: string[],
  _provider: EmbeddingProvider = 'dashscope',
  /** Per-request HTTP timeout (default 30 s). Query-time callers with a
   *  deadline pass their remaining budget so a slow provider fails fast and
   *  the keyword leg still answers (memory/unified-memory.service.ts). */
  opts?: {
    timeoutMs?: number;
    /** Optional per-attempt HTTP timeout cap (default EMBED_ATTEMPT_TIMEOUT_MS = 14s).
     *  Query-time callers leave this unset to keep fast failure; background document
     *  ingestion may pass a slightly higher per-attempt ceiling (clamped to 30s) for
     *  slower multi-chunk batches. */
    attemptTimeoutMs?: number;
    /** WHICH flow is embedding (goal 4e432dff). Stamped on every attempt row
     *  this call emits, so a failure row names the flow that attempted it.
     *  Defaults to `unknown` — deliberately a visible sentinel rather than an
     *  omission, because an unattributed row is exactly what the KPI counts. */
    bucket?: EmbedBucket;
    /** Resume point from a previous attempt that failed mid-call (429 retry) —
     *  see EmbedResume: completed batches are kept, never re-embedded. */
    resume?: EmbedResume;
  },
): Promise<number[][]> {
  // BOUNDED BATCH-AWARE DEFAULT (see defaultEmbedCallBudgetMs): a multi-batch
  // call with NO explicit budget gets one that scales with its batch count; an
  // explicit timeoutMs is the caller's own budget and is never rewritten.
  const callBatches = splitEmbedBatches(texts);
  const timeoutMs = typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
    ? Math.max(500, Math.floor(opts.timeoutMs))
    : defaultEmbedCallBudgetMs(callBatches.length);
  const attemptTimeoutMs = typeof opts?.attemptTimeoutMs === 'number' && Number.isFinite(opts.attemptTimeoutMs)
    ? Math.max(RAG_MIN_ATTEMPT_MS, Math.min(30_000, Math.floor(opts.attemptTimeoutMs)))
    : EMBED_ATTEMPT_TIMEOUT_MS;
  const bucket: EmbedBucket = opts?.bucket ?? 'unknown';
  const custom = await roleEndpointTarget('embeddings', '/embeddings');
  // PER-ATTEMPT COUNTING (2026-11-01). This used to emit ONE row per CALL, so a
  // multi-batch call that lost 9 of its 10 batches to timeouts still read as
  // "1 failure" — and a call that succeeded on the last batch read as pure
  // success. The attempt is the unit that pays the timeout, so the attempt is
  // the unit that is counted (unit:'attempt'); the call-level row keeps a
  // `batchAttempts`/`batchFailures` roll-up so both views are answerable.
  const rollFor = (spec: string, lane: string, op: string, sink: RagAttempt[]) =>
    (a: EmbedAttemptNote) => {
      sink.push({ spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort, bucket });
      recordRagTransport('rag_embed_call', { spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort },
        { op, lane, batch: a.batch, unit: 'attempt', bucket, ...(a.chars !== undefined ? { chars: a.chars } : {}), ...(a.retried ? { retried: true } : {}) });
    };
  // `batchChars` on the CALL row (ticket d59499f4): the payload the call sent,
  // so a chunk/batch-sizing change is attributable against the payload mix.
  const callChars = {
    batchChars: totalChars(texts),
    batchCount: callBatches.length,
  };
  const rollUp = (sink: RagAttempt[]) => ({ batchAttempts: sink.length, batchFailures: sink.filter(a => !a.ok).length, ...callChars });
  if (custom) {
    const customAttempts: RagAttempt[] = [];
    const t0 = Date.now();
    try {
      const vecs = await embedTextsCustom(custom, texts, timeoutMs, rollFor(custom.spec, 'custom', 'embedTexts', customAttempts), attemptTimeoutMs, opts?.resume);
      recordRagTransport('rag_embed_call', { spec: custom.spec, ok: true, ms: Date.now() - t0 }, { op: 'embedTexts', lane: 'custom', ...rollUp(customAttempts) });
      return vecs;
    } catch (err: any) {
      recordRagTransport('rag_embed_call', { spec: custom.spec, ok: false, ms: Date.now() - t0, ...classifyRagError(err) }, { op: 'embedTexts', lane: 'custom', ...rollUp(customAttempts) });
      throw err;
    }
  }
  // Self-host honesty (2026-10-26): a keyless instance (no embeddings seat
  // override, no DASHSCOPE_API_KEY) used to POST `Bearer undefined` to
  // DashScope and surface the provider's 401 as a PROVIDER failure — a
  // configuration error masked as an outage, on every document upload and
  // every memory store. Throw the config-shaped error instead: it names the
  // exact fix (assign the Embeddings seat or set DASHSCOPE_API_KEY) so
  // callers, logs and document.status rows say "not configured", never
  // "Request failed with status code 401".
  if (!activeDashscopeKey()) {
    throw new Error(sovereignStrictMode()
      ? sovereignStrictRefusalMessage('embeddings', `built-in DashScope ${DASHSCOPE_EMBEDDING_MODEL}`)
      : 'no embeddings backend configured on this instance — set DASHSCOPE_API_KEY or assign a custom endpoint to the Embeddings seat (Account → Admin → Endpoints → Model roles)');
  }
  const spec = `dashscope:${DASHSCOPE_EMBEDDING_MODEL}`;
  const t0 = Date.now();
  const dsAttempts: RagAttempt[] = [];
  const onAttempt = (a: EmbedAttemptNote) => {
    dsAttempts.push({ spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort, bucket });
    recordRagTransport('rag_embed_call', { spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort },
      { op: 'embedTexts', lane: 'dashscope', batch: a.batch, unit: 'attempt', ...(a.chars !== undefined ? { chars: a.chars } : {}), ...(a.retried ? { retried: true } : {}), bucket, ...(a.gwless !== undefined ? { gwless: a.gwless } : {}) });
  };
  const dsRoll = { batchChars: totalChars(texts), batchCount: callBatches.length };
  try {
    const vecs = await embedTextsDashscope(texts, timeoutMs, onAttempt, attemptTimeoutMs, opts?.resume);
    recordRagTransport('rag_embed_call', { spec, ok: true, ms: Date.now() - t0 }, { op: 'embedTexts', lane: 'dashscope', batchAttempts: dsAttempts.length, batchFailures: dsAttempts.filter(a => !a.ok).length, ...dsRoll });
    return vecs;
  } catch (err: any) {
    recordRagTransport('rag_embed_call', { spec, ok: false, ms: Date.now() - t0, ...classifyRagError(err) }, { op: 'embedTexts', lane: 'dashscope', batchAttempts: dsAttempts.length, batchFailures: dsAttempts.filter(a => !a.ok).length, ...dsRoll });
    throw err;
  }
}
/** One BATCH attempt of an embed call — the unit that pays the timeout, so the
 *  unit that is counted (2026-11-01: a per-CALL counter hid 9 of 10 failed
 *  batches behind one row). */
export interface EmbedAttemptNote extends RagAttemptLeg {
  ok: boolean;
  ms: number;
  /** 0-based batch index within the call. */
  batch: number;
  /** Characters in THIS batch's payload (ticket d59499f4). The remaining
   *  post-fix failures land milliseconds short of the caller's bound, so the
   *  next lever is chunk/batch sizing — and choosing it needs the payload
   *  distribution. Without this field that experiment is blind and its result
   *  unattributable against a payload mix that may itself have shifted. */
  chars?: number;
  errorKind?: RagAttempt['errorKind'];
  status?: number;
  /** Typed end reason (ticket b5f4d5e2) — who aborted, not just that it failed. */
  abort?: RagAbortReason;
  /** The transport's own assertion that NO gateway sat in front (goal 4e432dff,
   *  supervisor ruling 2026-11-04). Set ONLY by the function that owns the URL
   *  literal — a per-row fact, never inferred from a missing leg. */
  gwless?: typeof EMBED_GWLESS_DIRECT;
  /** True when a bounded retry produced this attempt. */
  retried?: boolean;
}

/** Total characters across a call's inputs — the call-level `batchChars`
 *  (ticket d59499f4). Cheap (a sum of lengths), never the payload itself. */
export function totalChars(texts: string[]): number {
  let n = 0;
  for (const t of texts) n += typeof t === 'string' ? t.length : 0;
  return n;
}

/** Rows per outbound embedding batch (ticket d59499f4; retuned 2026-12-29 twice).
 *  ONE definition: BOTH embed lanes split with `splitEmbedBatches`, and
 *  `batchCount` on the call row is that splitter's own batch count, so a retune
 *  of the batch shape cannot make the count lie about the very lever it sizes.
 *
 *  2026-12-29 (second retune; embed 429s stayed ~97% of calls in the 14Z
 *  sample): the sovereign embed gateway micro-splits any inbound request
 *  above MICRO_BATCH_SIZE = 3 rows or MICRO_BATCH_MAX_CHARS = 6,500 chars
 *  into chunks it forwards in parallel: each chunk takes its OWN slot ticket
 *  from the same 2-slot pool, and one chunk's 429 aborts the whole request
 *  (the sibling's completed vectors are discarded). A 5-row / 8,000-char
 *  caller batch (the earlier bound) therefore tripped the gateway's re-split
 *  on nearly every attempt (14Z attempt chars p50 6,894 / p95 7,000 — above
 *  6,500), turning one outbound caller request into two slot consumers.
 *  Aligning the caller caps to the gateway's pass-through thresholds makes
 *  ONE outbound request == ONE gateway chunk == ONE slot ticket (and a small
 *  body <= 4,096 bytes can use the gateway's fast lane at all). */
export const EMBED_BATCH_SIZE = 3;

/**
 * Maximum cumulative characters per outbound HTTP embedding request
 * (`splitEmbedBatches`). 2026-12-29 unified_memory_embed_failed runaway: the
 * sovereign embed gateway queues for a node slot before embedding upstream, so
 * one outbound batch of 20 × ~1.4 KB (28 KB) measured 16.22 s through the gate
 * vs 10.34 s direct — past the EMBED_ATTEMPT_TIMEOUT_MS ceiling (12 s at the
 * time; 14 s since ticket 6384c6a7) — and a 429 burst followed each timeout.
 * Bounding EVERY outbound request at <= 3 rows
 * AND <= 6,500 chars turns that 28 KB call into small requests that fit the
 * attempt ceiling AND stay inside the gateway's own MICRO_BATCH_MAX_CHARS =
 * 6,500 pass-through threshold, so the gateway never re-splits a caller
 * batch; a single oversized row (> 6,500 chars) still travels intact and
 * ALONE in its own request (never dropped or truncated).
 */
export const EMBED_BATCH_MAX_CHARS = 6_500;

export function splitEmbedBatches(
  texts: string[],
  maxItems: number = EMBED_BATCH_SIZE,
  maxChars: number = EMBED_BATCH_MAX_CHARS,
): string[][] {
  const batches: string[][] = [];
  let cur: string[] = [];
  let curChars = 0;
  for (const t of texts) {
    const len = typeof t === 'string' ? t.length : 0;
    if (cur.length > 0 && (cur.length >= maxItems || curChars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(t);
    curChars += len;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

const EMBED_HTTP_TIMEOUT_MS = 30000;

/**
 * PER-ATTEMPT cap (2026-11-01, goal 79284e7f). `EMBED_HTTP_TIMEOUT_MS` above is
 * the CALL budget a caller grants; it must never be spent on ONE hung request.
 * Measured over a 6 h prod `rag_embed_call` sample (15:49–15:56Z, 482 rows):
 * every SUCCESS landed in 178–5 859 ms, while every timeout pinned at 30 000–
 * 30 016 ms — i.e. a hung attempt burned the entire call budget and then
 * failed, and ~30 % of attempts did exactly that. Sizing the attempt at 8 s
 * (1.37× the slowest observed success) converts each of those 30 s stalls into
 * an 8 s one and still leaves the fast path untouched.
 *
 * 2026-12-29 (unified_memory_embed_failed runaway): the sovereign embed
 * gateway queues a request for up to WAIT_SLOT_S = 4.0 s for a node slot and
 * then allows its upstream call UPSTREAM_TIMEOUT_S = 7.5 s (REQUEST_DEADLINE_S
 * = 18 s), so a request the gateway can still answer legitimately takes up to
 * ~11.5 s. The 8 s cap aborted those attempts first (caller_timeout 79 rows
 * at ms=8002 vs provider_error 35) and the retry re-queued them. 12 s covered
 * the gateway budget with only a 0.5 s margin: a legitimate slow answer (the
 * gate's own 503 after its 7.5 s upstream timeout, or a slow 200) landing at
 * ~11.5–12.2 s was aborted by US as a caller_timeout and logged in the timeout
 * class instead of the gate's http_ arm — ticket 6384c6a7 reopened
 * 2026-12-30T23:18:47Z on two such tail-batch rows (03:28:32Z, 23:18:02Z).
 * 14 s keeps a 2.5 s margin over the gate's documented worst case and still
 * leaves a full-ceiling retry inside the 30 s call-budget floor
 * (2 × 14 s = 28 s < 30 s).
 *
 * This is a CEILING, not a reserve: a caller with a smaller remaining budget
 * keeps its own smaller number.
 */
export const EMBED_ATTEMPT_TIMEOUT_MS = 14_000;

/** An attempt whose budget fell at least this much short of
 *  EMBED_ATTEMPT_TIMEOUT_MS was cut by the CALL deadline (the multi-batch tail
 *  case under a saturated gate), not by the provider stalling past the
 *  ceiling. Ticket 6384c6a7: the timeout throw used to print the configured
 *  ceiling and `retriesMax + 1` regardless, so one 2.4 s attempt truncated by
 *  the caller's own budget still read "timeout after 12000ms (… 2 attempt(s))"
 *  (rag_embed_call ms=2421 abort=caller_timeout at 23:31:03.114Z vs the warn
 *  row 1 ms later). */
export const EMBED_ATTEMPT_BUDGET_SLACK_MS = 1_000;

/**
 * BATCH-AWARE DEFAULT CALL BUDGET (2026-12-30, G4 corrective steer).
 *
 * `EMBED_HTTP_TIMEOUT_MS` (30 s) is the default TOTAL budget of one embed
 * CALL, but a call is `ceil(rows / 3)` SERIAL outbound batches
 * (`splitEmbedBatches`). Measured gate batch latency is ~2.6 s p50 / ~5.5 s
 * p95, and the sovereign gate's own slot-wait is WAIT_SLOT_S = 4.0 s (HTTP
 * 429). A flat 30 s budget therefore CANNOT cover a 9–24 batch store call
 * (27–40 rows at <=3 per request): the deadline fires mid-loop and the throw
 * discards every batch that already succeeded (the throw is call-level).
 *
 * Measured after the 2026-12-30 deploy:
 *   rag_embed_call 02:13:34.134Z 30,002 ms batchCount 10 batchAttempts 10
 *     batchFailures 1 — batch 9 attempt aborted caller_timeout at 3,168 ms left
 *   rag_embed_call 02:14:09.056Z 30,000 ms batchCount 24 batchAttempts 9
 *     batchFailures 1 — batch 8 attempt aborted caller_timeout at 1,955 ms left
 *   unified_memory_embed_failed 02:14:09.057Z value=28 rows, 02:13:34.135Z
 *     value=11 rows (both caller_timeout, rows stored keyword-only).
 *
 * So the DEFAULT call budget now scales with the batch count: 6 s per
 * outbound batch (covers WAIT_SLOT_S 4.0 s with margin, stays under the 14 s
 * attempt ceiling), floor 30 s for the ordinary 1-batch path, hard cap 90 s
 * (the same ceiling ingestion.service.ts already puts on its own batch-aware
 * group budget) so a call can NEVER become unbounded. An EXPLICIT `timeoutMs`
 * is never rewritten — tight query budgets (500–1,500 ms), ingestion's own
 * group budget and the OpenAI-compatible route's 25 s stay exactly what the
 * caller asked for. The per-ATTEMPT ceiling (EMBED_ATTEMPT_TIMEOUT_MS) is
 * untouched: it still caps ONE hung request.
 */
export const EMBED_CALL_BATCH_ALLOWANCE_MS = 6_000;
export const EMBED_CALL_BUDGET_CAP_MS = 90_000;

/** Default TOTAL budget for an embed call carrying `batchCount` outbound
 *  batches — see EMBED_CALL_BATCH_ALLOWANCE_MS. Bounded in [30 s, 90 s]. */
export function defaultEmbedCallBudgetMs(batchCount: number): number {
  const n = Number.isFinite(batchCount) ? Math.max(1, Math.floor(batchCount)) : 1;
  return Math.min(EMBED_CALL_BUDGET_CAP_MS, Math.max(EMBED_HTTP_TIMEOUT_MS, n * EMBED_CALL_BATCH_ALLOWANCE_MS));
}

/**
 * Bounded retry for a timed-out attempt — attempts only, never an unbounded
 * ladder. One retry is worth it because the failures are bimodal (a request
 * either answers in <6 s or hangs to the cap), so a second draw on the same
 * input is a genuinely independent chance to land in the fast mode; beyond
 * that it is a provider outage and the row goes NULL for the backfill cron.
 */
export const EMBED_ATTEMPT_RETRY_MAX = 1;

/** Is the retry-able attempt budget exhausted? (Bounded — never a ladder.) */
export function embedAttemptRetries(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.RAG_EMBED_ATTEMPT_RETRY_MAX || '', 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 2) : EMBED_ATTEMPT_RETRY_MAX;
}

/**
 * WHICH VECTOR SPACE does the store hold today?
 *
 * Measured 2026-11-01 by re-embedding stored rows with DashScope
 * text-embedding-v4 and taking the cosine to the STORED vector:
 *   - 2026-07..2026-10 rows ........ cosine 0.63 – 0.99  (SAME space)
 *   - 2026-11-01 rows .............. cosine ≈ 0.01        (DIFFERENT space)
 * Every row is 1536-dim, so NOTHING downstream could notice the split: same
 * column, same width, incomparable vectors. Similarity across the two spaces
 * is noise, so part of the Nov corpus is unfindable by vector search while
 * still occupying storage — a silent retrieval loss, not a crash.
 *
 * CONFIRMED AGAIN 2026-11-01 (goal 79284e7f) with a direct two-provider probe
 * rather than a stored-row inference: the SAME sentence embedded through
 * DashScope text-embedding-v4 (1536 dims) and OpenAI text-embedding-3-small
 * (also 1536 dims) returned cosine −0.0168 — two vectors of identical WIDTH
 * and near-orthogonal DIRECTION. That is the whole constraint in one number:
 * matching dimensions buy you nothing, and a rotated provider writes pure
 * noise into a column the query leg still reads as meaningful.
 *
 * That is why embedTexts above keeps a SINGLE space per instance and fails
 * closed rather than rotating: rotating the embed provider on failure would
 * write a THIRD space into the same column. Embedding rotation is a
 * data-migration decision, never a retry policy. (The bounded per-attempt
 * retry added below is SAME-PROVIDER — it can never change the space.)
 */

/** The embedder the CORPUS and the LIVE QUERY LEGE agree on — used by the
 *  backfill to decide which vector space its output must be comparable to. */
export async function authoritativeEmbedTargetSpec(): Promise<string> {
  const pinned = process.env.RAG_EMBED_AUTHORITATIVE_SPEC;
  if (pinned) return pinned;
  // PARITY WITH THE QUERY LEG (adversarial review 2026-11-01, blocker 1).
  // Queries are embedded through the `embeddings` SEAT
  // (memory/unified-memory.service.ts → embedTexts). If the repair wrote a
  // different space, repaired rows would be physically unfindable by the live
  // query leg — the exact "silent retrieval loss" this work exists to remove.
  // So the repair resolves the SAME spec the query leg uses whenever that seat
  // resolves; only when it does not (unconfigured, or the route is the thing
  // that is broken) does it fall back to the built-in DashScope corpus space.
  try {
    const seat = await roleEndpointTarget('embeddings', '/embeddings');
    if (seat) return seat.spec;
  } catch {
    // Model space does NOT mean "stay frozen" — fall through to the corpus
    // space rather than editing in comment silence.
  }
  return `dashscope:${DASHSCOPE_EMBEDDING_MODEL}`;
}

/**
 * Embed into a SPECIFIC, PINNED vector space, bypassing whatever the
 * `embeddings` seat currently resolves to.
 *
 * Why this exists (2026-11-01): the repair cron used `embedTexts`, which
 * follows the seat. When the role is pointed at a route that HANGS (the
 * incident), every repair row burns its timeout and the cron can never
 * converge. This entry point takes the target EXPLICITLY so the repair can be
 * told which space to write into, independently of that failure mode.
 *
 * Supported pins:
 *   - `dashscope:<model>`      → the built-in DashScope route (needs the key)
 *   - `<label>:<modelId>`      → a registered endpoint (same resolver as the seat)
 * Anything else throws: an unknown pin must fail loudly, never guess a space.
 */
export async function embedTextsForSpec(
  spec: string,
  texts: string[],
  opts?: {
    timeoutMs?: number;
    /** WHICH flow is embedding (goal 4e432dff) — stamped on every attempt row. */
    bucket?: EmbedBucket;
    /** Resume point from an earlier failed attempt — see EmbedResume. */
    resume?: EmbedResume;
  },
): Promise<number[][]> {
  const bucket: EmbedBucket = opts?.bucket ?? 'unknown';
  if (!texts.length) return [];
  // Same bounded batch-aware default as embedTexts — an explicit timeoutMs
  // (the reembed/backfill paths pass their own) is never rewritten.
  const pinnedCallBatches = splitEmbedBatches(texts);
  const timeoutMs = typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
    ? Math.max(500, Math.floor(opts.timeoutMs))
    : defaultEmbedCallBudgetMs(pinnedCallBatches.length);
  if (spec === `dashscope:${DASHSCOPE_EMBEDDING_MODEL}`) {
    const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
    void resolveRegistryModel;
    if (activeDashscopeKey()) {
      const pinnedAttempts: RagAttempt[] = [];
      const rolled = (a: EmbedAttemptNote) => {
        pinnedAttempts.push({ spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort, bucket });
        recordRagTransport('rag_embed_call', { spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort },
          { op: 'embedTextsForSpec', lane: 'pinned', batch: a.batch, unit: 'attempt', ...(a.chars !== undefined ? { chars: a.chars } : {}), ...(a.retried ? { retried: true } : {}), bucket });
      };
      // Payload sizes (ticket d59499f4) — same contract as the seat lanes.
      const pinnedRoll = { batchChars: totalChars(texts), batchCount: pinnedCallBatches.length };
      const t0 = Date.now();
      try {
        const vecs = await embedTextsDashscope(texts, timeoutMs, rolled, undefined, opts?.resume);
        recordRagTransport('rag_embed_call', { spec, ok: true, ms: Date.now() - t0 }, { op: 'embedTextsForSpec', lane: 'pinned', batchAttempts: pinnedAttempts.length, batchFailures: pinnedAttempts.filter(a => !a.ok).length, ...pinnedRoll });
        return vecs;
      } catch (err: any) {
        recordRagTransport('rag_embed_call', { spec, ok: false, ms: Date.now() - t0, ...classifyRagError(err) }, { op: 'embedTextsForSpec', lane: 'pinned', batchAttempts: pinnedAttempts.length, batchFailures: pinnedAttempts.filter(a => !a.ok).length, ...pinnedRoll });
        throw err;
      }
    }
    // Keyless self-host / Edge instance (adversarial review 2026-11-01, blocker
    // 2): the documented shape is "no DASHSCOPE_API_KEY + a custom Embeddings
    // seat". Throwing here made the repair cron fail every row with only a
    // debug line — silent. Serve that instance through whatever the seat
    // resolves to instead; the space stays the one its own queries use, which
    // is what parity means on an instance without a DashScope key.
    const seat = await roleEndpointTarget('embeddings', '/embeddings');
    if (seat) return embedTextsCustom(seat, texts, timeoutMs, undefined, undefined, opts?.resume);
    throw new Error(`pinned embeddings spec "${spec}" needs DASHSCOPE_API_KEY (unset), and no embeddings seat resolves to serve this instance — configure one (Account → Admin → Endpoints → Model roles) or set RAG_EMBED_AUTHORITATIVE_SPEC to a spec that resolves`);
  }
  const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
  const reg = await resolveRegistryModel(spec);
  if (!reg) throw new Error(`pinned embeddings spec "${spec}" does not resolve — refusing to repair into an unknown vector space`);
  const target = { url: `${reg.baseUrl}/embeddings`, model: reg.model, apiKey: reg.apiKey, spec, matryoshka: reg.matryoshka === true };
  const pinnedCustom: RagAttempt[] = [];
  const rollCustom = (a: EmbedAttemptNote) => {
    pinnedCustom.push({ spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort, bucket });
    recordRagTransport('rag_embed_call', { spec, ok: a.ok, ms: a.ms, errorKind: a.errorKind, status: a.status, leg: a.leg, callId: a.callId, callIdEcho: a.callIdEcho, abort: a.abort },
      { op: 'embedTextsForSpec', lane: 'pinned', batch: a.batch, unit: 'attempt', ...(a.chars !== undefined ? { chars: a.chars } : {}), ...(a.retried ? { retried: true } : {}), bucket });
  };
  const customRoll = { batchChars: totalChars(texts), batchCount: pinnedCallBatches.length };
  const t0 = Date.now();
  try {
    const vecs = await embedTextsCustom(target, texts, timeoutMs, rollCustom, undefined, opts?.resume);
    recordRagTransport('rag_embed_call', { spec, ok: true, ms: Date.now() - t0 }, { op: 'embedTextsForSpec', lane: 'pinned', batchAttempts: pinnedCustom.length, batchFailures: pinnedCustom.filter(a => !a.ok).length, ...customRoll });
    return vecs;
  } catch (err: any) {
    recordRagTransport('rag_embed_call', { spec, ok: false, ms: Date.now() - t0, ...classifyRagError(err) }, { op: 'embedTextsForSpec', lane: 'pinned', batchAttempts: pinnedCustom.length, batchFailures: pinnedCustom.filter(a => !a.ok).length, ...customRoll });
    throw err;
  }
}

/**
 * Embed via a custom OpenAI-compatible /embeddings endpoint (embeddings role).
 * NO silent fallback to DashScope on failure: mixing embedding models mixes
 * vector spaces and silently corrupts retrieval — a broken override must
 * surface as an error, exactly like a broken DashScope call does.
 */
async function embedTextsCustom(
  target: { url: string; model: string; apiKey?: string | null; spec: string; matryoshka: boolean },
  texts: string[],
  timeoutMs: number = EMBED_HTTP_TIMEOUT_MS,
  /** Emitted once per BATCH attempt — the per-attempt denominator (2026-11-01). */
  onAttempt?: (a: EmbedAttemptNote) => void,
  attemptTimeoutMs: number = EMBED_ATTEMPT_TIMEOUT_MS,
  /** Resume point from an earlier failed attempt — see EmbedResume. */
  resume?: EmbedResume,
): Promise<number[][]> {
  const headers = providerAuthHeaders(target.apiKey, target.url, { 'Content-Type': 'application/json' });
  // Some servers reject the OpenAI `dimensions` param — retry once without it
  // and latch off for the remaining batches of this call. Remember that it
  // happened: the mismatch error below says REJECTED vs IGNORED, which point
  // at different fixes (owner 2026-09-08).
  let sendDims = true;
  let dimsRejected = false;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const chunked = splitEmbedBatches(texts);
  const batches = chunked.length;
  // RESUME (2026-12-30 G4 gate-saturation fix): a 429 retry continues from the
  // first batch that did not complete — the vectors already embedded by an
  // earlier attempt are kept and those batches are NOT re-sent to the gate.
  const allEmbeddings: number[][] = resume ? resume.vectors.slice() : [];
  const startBatch = resume ? Math.max(0, Math.min(batches, Math.floor(resume.batchesDone))) : 0;
  const withResume = (e: any, atBatch: number): any => {
    if (atBatch > 0) e.embedResume = { batchesDone: atBatch, vectors: allEmbeddings.slice() } as EmbedResume;
    return e;
  };
  for (let b = startBatch; b < batches; b++) {
    const batch = chunked[b];
    // Payload size of THIS attempt (ticket d59499f4) — the chunk/batch-sizing
    // lever is blind without it.
    const chars = totalChars(batch);
    // BOUNDED CALL, not just a bounded request. `timeoutMs` used to bound ONE
    // HTTP request while the loop could issue any number of them, so a call
    // was unbounded in practice — a prod row measured 41 263 ms against a
    // 30 000 ms "timeout". The deadline makes the WHOLE call a fixed cost.
    const remaining = deadline - Date.now();
    // Wave-11 P1: enforce RAG_MIN_ATTEMPT_MS only on subsequent batches (b > 0);
    // callers passing tight 500–1499ms budgets (e.g. unified-memory's 1200ms floor)
    // must still get their first attempt instead of failing instantly and tripping
    // the global embed circuit breaker.
    if (remaining <= 0 || (b > 0 && remaining < RAG_MIN_ATTEMPT_MS)) {
      const err: any = new Error(`embed call exceeded its ${timeoutMs}ms budget before batch ${b + 1}/${batches}`);
      err.code = 'ECONNABORTED';
      // No request was issued, so no leg exists and `ms` is honestly 0 — but it
      // is still an attempt that WE aborted, so it is typed as one rather than
      // left indistinguishable from a provider fault (ticket b5f4d5e2).
      onAttempt?.({ ok: false, ms: 0, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout' });
      throw withResume(err, b);
    }
    const post = (withDims: boolean, budgetMs: number, callId: string) => {
      assertSovereignUrlAllowed(target.url, 'rag.embedTextsCustom');
      return axios.post(target.url, {
        input: batch,
        model: target.model,
        ...(withDims ? { dimensions: EMBEDDING_DIMS } : {}),
      }, { headers: { ...headers, [LITELLM_CALL_ID_HEADER]: callId }, timeout: budgetMs });
    };
    // ATTEMPT-LEVEL BOUND: the call's remaining budget caps the attempt, but so
    // does EMBED_ATTEMPT_TIMEOUT_MS — a hung request must not be allowed to eat
    // a whole 30 s call budget. One bounded retry follows a timeout only (the
    // failures are bimodal, so a second draw is independent); it is never a
    // ladder, and it still has to fit the call's remaining budget.
    const retriesMax = embedAttemptRetries();
    let response: any;
    let attemptErr: any;
    let timedOut = false;
    // What ACTUALLY happened (ticket 6384c6a7) — the timeout throw reports
    // these, never the configured ceiling and retry count.
    let attemptsRun = 0;
    let lastAttemptBudgetMs = 0;
    let maxAttemptBudgetMs = 0;
    for (let attempt = 0; attempt <= retriesMax; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0 || ((b > 0 || attempt > 0) && left < RAG_MIN_ATTEMPT_MS)) break;
      const attemptBudget = Math.max(1, Math.min(attemptTimeoutMs, left));
      // Per-ATTEMPT call id (ticket b5f4d5e2) — see embedTextsDashscope.
      const callId = randomUUID();
      const a0 = Date.now();
      if (!(await acquireEmbedOutboundSlot(deadline))) {
        const waited = Date.now() - a0;
        const e: any = new Error(`embed outbound admission timeout after ${waited}ms before batch ${b + 1}/${batches}`);
        e.code = 'ECONNABORTED';
        onAttempt?.({ ok: false, ms: waited, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout' });
        throw withResume(e, b);
      }
      // RECOMPUTE AFTER THE LOCAL WAIT (review finding, 2026-12-31): the wait
      // consumed part of the call budget, so the HTTP timeout must be what is
      // LEFT of it — the pre-wait value would let the request outlive the
      // caller's deadline by the whole wait while holding a gate slot. Same
      // shape as the rerank lane, which recomputes after its admission wait.
      const postBudget = Math.max(1, Math.min(attemptBudget, deadline - Date.now()));
      // Below RAG_MIN_ATTEMPT_MS there is not enough left to be worth sending:
      // release the slot we just took and abort as a caller timeout. The
      // Wave-11 P1 rule still holds for a caller that ARRIVED with a tight
      // budget (e.g. the 1,200 ms query path): the first attempt of batch 0 is
      // still sent with whatever it has. Here we refuse only when a wait ate
      // an attempt's worth of budget, or on a retry / later batch.
      const waitAteTheAttempt = left >= RAG_MIN_ATTEMPT_MS && postBudget < RAG_MIN_ATTEMPT_MS;
      if (waitAteTheAttempt || ((b > 0 || attempt > 0) && postBudget < RAG_MIN_ATTEMPT_MS)) {
        releaseEmbedOutboundSlot();
        const waited = Date.now() - a0;
        const e: any = new Error(`embed outbound admission timeout after ${waited}ms before batch ${b + 1}/${batches} (only ${postBudget}ms of the call budget left)`);
        e.code = 'ECONNABORTED';
        onAttempt?.({ ok: false, ms: waited, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout' });
        throw withResume(e, b);
      }
      attemptsRun += 1;
      lastAttemptBudgetMs = postBudget;
      maxAttemptBudgetMs = Math.max(maxAttemptBudgetMs, postBudget);
      try {
        response = await post(sendDims, postBudget, callId);
        onAttempt?.({ ok: true, ms: Date.now() - a0, batch: b, chars, retried: attempt > 0, ...attemptLeg(response?.headers, callId) });
        attemptErr = null;
        break;
      } catch (err: any) {
        const kind = classifyRagError(err);
        onAttempt?.({ ok: false, ms: Date.now() - a0, batch: b, chars, ...kind, ...attemptLeg(err?.response?.headers, callId), abort: classifyAbortReason(err) });
        attemptErr = err;
        timedOut = kind.errorKind === 'timeout';
        // Some servers reject the OpenAI `dimensions` param — retry without it
        if (sendDims && err?.response?.status === 400) {
          sendDims = false;
          dimsRejected = true;
          attempt -= 1;
          continue;
        }
        // Only a TIMEOUT is worth the bounded retry; a provider rejection or a
        // 5xx fails the same way again and would only burn calls.
        if (!timedOut) break;
      } finally {
        releaseEmbedOutboundSlot();
      }
    }
    if (!response) {
      if (timedOut) {
        // Re-shape so the CALL-level row reads as a timeout, not "network" —
        // and keep the literal word "timeout" in the message, which is what
        // callers, classifyRagError and the log sweep match on.
        //
        // TRUTHFUL ATTRIBUTION (ticket 6384c6a7, reopened 2026-12-30T23:18:47Z):
        // report the attempts that really ran and the budget the LAST one
        // really got. A deadline-TRUNCATED attempt (budget materially below
        // the ceiling) is the call's own budget expiring mid-batch — the
        // multi-batch tail under a saturated gate — NOT the provider stalling
        // past the ceiling, so it takes the call-budget wording the loop-top
        // branch already uses ("…exceeded its …ms budget…") and is never
        // counted as an attempt timeout.
        const attempts = Math.max(1, attemptsRun);
        // Call-budget wording ONLY when NO attempt ever got the ceiling: an
        // earlier full-ceiling stall makes this a provider timeout even if
        // the retry was later cut short by the deadline.
        const cutByCallBudget = maxAttemptBudgetMs > 0 && maxAttemptBudgetMs < attemptTimeoutMs - EMBED_ATTEMPT_BUDGET_SLACK_MS;
        // NOTE: the literal word "timeout" stays in BOTH messages — callers
        // and classifyRagError match /timeout/i on the thrown error, and the
        // call-budget wording is deliberately NOT "embed attempt timeout"
        // (that fragment is the log-signal acceptance class for a full-ceiling
        // provider stall, not for our own budget expiring).
        const e: any = cutByCallBudget
          ? new Error(`embed call budget timeout after ${timeoutMs}ms (batch ${b + 1}/${batches}, attempt ${attempts} cut at ${lastAttemptBudgetMs}ms)`)
          : new Error(`embed attempt timeout after ${attemptTimeoutMs}ms (batch ${b + 1}/${batches}, ${attempts} attempt(s))`);
        e.code = 'ECONNABORTED';
        throw markEmbedLane(withResume(e, b), 'custom');
      }
      throw markEmbedLane(withResume(attemptErr ?? new Error(`embed attempt failed for batch ${b + 1}/${batches}`), b), 'custom');
    }
    const rawItems = response.data?.data;
    if (!Array.isArray(rawItems) || rawItems.length !== batch.length) {
      throw new Error(
        `Custom embeddings endpoint "${target.spec}" returned ${Array.isArray(rawItems) ? rawItems.length : 'non-array'} embeddings for ${batch.length} input(s)`,
      );
    }
    const embeddings = [...rawItems]
      .sort((a: any, b: any) => (Number(a?.index) || 0) - (Number(b?.index) || 0))
      .map((item: any) => item?.embedding as number[])
      .map((vec: number[]) => {
        if (!Array.isArray(vec) || vec.length === 0 || !vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
          throw new Error(`Custom embeddings endpoint "${target.spec}" returned a malformed or non-finite embedding vector`);
        }
        if (vec.length === EMBEDDING_DIMS) return vec;
        // Admin-flagged MRL model returning its native (longer) vector: the
        // client-side truncate+normalize IS the `dimensions` operation.
        if (target.matryoshka && vec.length > EMBEDDING_DIMS) return truncateMatryoshka(vec, EMBEDDING_DIMS);
        const n = vec.length;
        throw new Error(
          `Custom embeddings endpoint "${target.spec}" returned ${n || 'no'} dimensions (the server ${dimsRejected ? 'REJECTED' : 'ignored'} the dimensions=${EMBEDDING_DIMS} request) — the vector store is pinned to ${EMBEDDING_DIMS}. `
          + (n > EMBEDDING_DIMS
            ? `If this is an MRL-trained model (Qwen3-Embedding, text-embedding-3…) flag it "MRL" on its endpoint entry so Digby truncates client-side; otherwise make the server honor dimensions (vLLM: --hf-overrides '{"is_matryoshka": true}') or pick a ${EMBEDDING_DIMS}-dim model. `
            : `Pick a model that outputs ${EMBEDDING_DIMS} dims. `)
          + 'Fix or clear the embeddings model role (Account → Admin → Endpoints).',
        );
      });
    allEmbeddings.push(...embeddings);
  }
  return allEmbeddings;
}

/**
 * Embed texts using Qwen text-embedding-v4 via Alibaba DashScope.
 * Used by the open source pipeline. DashScope compatible-mode is OpenAI-compatible.
 * `dimensions: 1536` keeps the vectors compatible with the pgvector(1536) column.
 * NOTE: DashScope caps embedding inputs at 10 per request, but EVERY outbound
 * embed request on this lane ALSO uses the shared bounded batch shape
 * (`splitEmbedBatches`: <= 3 rows AND <= 6,500 chars) — one splitter, one
 * bound, same as the custom lane (2026-12-29).
 */
async function embedTextsDashscope(
  texts: string[],
  timeoutMs: number = EMBED_HTTP_TIMEOUT_MS,
  /** Emitted once per BATCH attempt — the per-attempt denominator (2026-11-01). */
  onAttempt?: (a: EmbedAttemptNote) => void,
  attemptTimeoutMs: number = EMBED_ATTEMPT_TIMEOUT_MS,
  /** Resume point from an earlier failed attempt — see EmbedResume. */
  resume?: EmbedResume,
): Promise<number[][]> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  // SAME bounded batch shape as the custom lane — one splitter, one bound
  // (<= EMBED_BATCH_SIZE rows AND <= EMBED_BATCH_MAX_CHARS chars per request).
  const chunked = splitEmbedBatches(texts);
  const batches = chunked.length;
  // RESUME (2026-12-30 G4 gate-saturation fix) — same contract as the custom lane.
  const allEmbeddings: number[][] = resume ? resume.vectors.slice() : [];
  const startBatch = resume ? Math.max(0, Math.min(batches, Math.floor(resume.batchesDone))) : 0;
  const withResume = (e: any, atBatch: number): any => {
    if (atBatch > 0) e.embedResume = { batchesDone: atBatch, vectors: allEmbeddings.slice() } as EmbedResume;
    return e;
  };

  for (let b = startBatch; b < batches; b++) {
    const batch = chunked[b];
    // Payload size of THIS attempt (ticket d59499f4) — the chunk/batch-sizing
    // lever is blind without it.
    const chars = totalChars(batch);
    // Same per-attempt bound as the custom lane: the call budget caps the whole
    // call (this loop included), the attempt cap caps ONE hung request.
    const remaining = deadline - Date.now();
    if (remaining <= 0 || (b > 0 && remaining < RAG_MIN_ATTEMPT_MS)) {
      const err: any = new Error(`dashscope embed call exceeded its ${timeoutMs}ms budget before batch ${b + 1}/${batches}`);
      err.code = 'ECONNABORTED';
      onAttempt?.({ ok: false, ms: 0, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout', gwless: EMBED_GWLESS_DIRECT });
      throw markEmbedLane(withResume(err, b), 'dashscope');
    }
    let response: any;
    let attemptErr: any;
    let timedOut = false;
    // What ACTUALLY happened (ticket 6384c6a7) — reported by the timeout throw.
    let attemptsRun = 0;
    let lastAttemptBudgetMs = 0;
    let maxAttemptBudgetMs = 0;
    const retriesMax = embedAttemptRetries();
    for (let attempt = 0; attempt <= retriesMax; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0 || ((b > 0 || attempt > 0) && left < RAG_MIN_ATTEMPT_MS)) break;
      const attemptBudget = Math.max(1, Math.min(attemptTimeoutMs, left));
      // Per-ATTEMPT call id (ticket b5f4d5e2): the gateway echoes this back, so
      // an attempt that WE abort still has a join key into the gateway's own
      // log — the one thing that makes a caller-side timeout attributable.
      const callId = randomUUID();
      const a0 = Date.now();
      // OUTBOUND ADMISSION (G4 2026-12-30 19:00Z): wait for a local slot before
      // spending the gate's 4.0 s slot-wait window (see embed-outbound-admission).
      if (!(await acquireEmbedOutboundSlot(deadline))) {
        const waited = Date.now() - a0;
        const e: any = new Error(`dashscope embed outbound admission timeout after ${waited}ms before batch ${b + 1}/${batches}`);
        e.code = 'ECONNABORTED';
        onAttempt?.({ ok: false, ms: waited, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout', gwless: EMBED_GWLESS_DIRECT });
        throw markEmbedLane(withResume(e, b), 'dashscope');
      }
      // RECOMPUTE AFTER THE LOCAL WAIT (review finding, 2026-12-31): the wait
      // consumed part of the call budget, so the HTTP timeout must be what is
      // LEFT of it — same shape as the custom lane above and the rerank lane.
      const postBudget = Math.max(1, Math.min(attemptBudget, deadline - Date.now()));
      const waitAteTheAttempt = left >= RAG_MIN_ATTEMPT_MS && postBudget < RAG_MIN_ATTEMPT_MS;
      if (waitAteTheAttempt || ((b > 0 || attempt > 0) && postBudget < RAG_MIN_ATTEMPT_MS)) {
        releaseEmbedOutboundSlot();
        const waited = Date.now() - a0;
        const e: any = new Error(`dashscope embed outbound admission timeout after ${waited}ms before batch ${b + 1}/${batches} (only ${postBudget}ms of the call budget left)`);
        e.code = 'ECONNABORTED';
        onAttempt?.({ ok: false, ms: waited, batch: b, chars, errorKind: 'timeout', abort: 'caller_timeout', gwless: EMBED_GWLESS_DIRECT });
        throw markEmbedLane(withResume(e, b), 'dashscope');
      }
      attemptsRun += 1;
      lastAttemptBudgetMs = postBudget;
      maxAttemptBudgetMs = Math.max(maxAttemptBudgetMs, postBudget);
      try {
        assertSovereignUrlAllowed(DASHSCOPE_EMBEDDING_URL, 'rag.embedTextsDashscope');
        const dsKey = activeDashscopeKey();
        response = await axios.post(
          DASHSCOPE_EMBEDDING_URL,
          {
            input: batch,
            model: DASHSCOPE_EMBEDDING_MODEL,
            dimensions: 1536,
          },
          {
            headers: providerAuthHeaders(dsKey, DASHSCOPE_EMBEDDING_URL, {
              'Content-Type': 'application/json',
              [LITELLM_CALL_ID_HEADER]: callId,
            }),
            timeout: postBudget,
          }
        );
        // THE GATEWAYLESS ASSERTION — this function posts to the literal
        // DASHSCOPE_EMBEDDING_URL, so no LiteLLM hop can exist in front and no
        // `x-litellm-*` header can ever arrive. Written on the SUCCESS row too,
        // so the key's absence on a failure is itself meaningful.
        onAttempt?.({ ok: true, ms: Date.now() - a0, batch: b, chars, retried: attempt > 0, ...attemptLeg(response?.headers, callId), gwless: EMBED_GWLESS_DIRECT });
        attemptErr = null;
        break;
      } catch (err: any) {
        const kind = classifyRagError(err);
        // A gateway-answered error still names its leg in `err.response.headers`;
        // a caller abort has no response, so the leg is absent and `callId` is
        // the only correlator. Both facts are recorded, never inferred later.
        onAttempt?.({ ok: false, ms: Date.now() - a0, batch: b, chars, ...kind, ...attemptLeg(err?.response?.headers, callId), abort: classifyAbortReason(err), gwless: EMBED_GWLESS_DIRECT });
        attemptErr = err;
        timedOut = kind.errorKind === 'timeout';
        if (!timedOut) break;
      } finally {
        releaseEmbedOutboundSlot();
      }
    }
    if (!response) {
      if (timedOut) {
        // Re-shape so the CALL-level row reads as a timeout, not "network" —
        // and keep the literal word "timeout", which classifyRagError, callers
        // and the log sweep all match on. Truthful numbers, same contract as
        // the custom lane (ticket 6384c6a7): the attempts that really ran and
        // the budget the LAST one really got; a deadline-truncated attempt is
        // the call's own budget expiring mid-batch, not a provider stall.
        const attempts = Math.max(1, attemptsRun);
        // Call-budget wording ONLY when NO attempt ever got the ceiling.
        const cutByCallBudget = maxAttemptBudgetMs > 0 && maxAttemptBudgetMs < attemptTimeoutMs - EMBED_ATTEMPT_BUDGET_SLACK_MS;
        const e: any = cutByCallBudget
          ? new Error(`dashscope embed call budget timeout after ${timeoutMs}ms (batch ${b + 1}/${batches}, attempt ${attempts} cut at ${lastAttemptBudgetMs}ms)`)
          : new Error(`dashscope embed attempt timeout after ${attemptTimeoutMs}ms (batch ${b + 1}/${batches}, ${attempts} attempt(s))`);
        e.code = 'ECONNABORTED';
        // THE GATEWAYLESS ASSERTION (supervisor ruling 2026-11-04): this
        // function posts to the LITERAL DASHSCOPE_EMBEDDING_URL constant, so no
        // LiteLLM hop exists and no `x-litellm-*` header can ever arrive on a
        // failure. Stamping the lane HERE — where the URL is chosen — is what
        // lets the attribution rule distinguish this from a gatewayed lane
        // whose gateway omitted its headers.
        throw markEmbedLane(withResume(e, b), 'dashscope');
      }
      throw markEmbedLane(withResume(attemptErr ?? new Error(`dashscope embed attempt failed for batch ${b + 1}/${batches}`), b), 'dashscope');
    }

    const rawItems = response.data?.data;
    if (!Array.isArray(rawItems) || rawItems.length !== batch.length) {
      throw markEmbedLane(
        new Error(`DashScope embeddings returned ${Array.isArray(rawItems) ? rawItems.length : 'non-array'} embeddings for ${batch.length} input(s)`),
        'dashscope',
      );
    }
    const embeddings = [...rawItems]
      .sort((a: any, b2: any) => (Number(a?.index) || 0) - (Number(b2?.index) || 0))
      .map((item: any) => {
        const vec = item?.embedding as number[];
        if (!Array.isArray(vec) || vec.length === 0 || !vec.every((n) => typeof n === 'number' && Number.isFinite(n))) {
          throw markEmbedLane(new Error('DashScope embeddings returned a malformed or non-finite embedding vector'), 'dashscope');
        }
        return vec;
      });

    allEmbeddings.push(...embeddings);
  }

  return allEmbeddings;
}

// ── Storage ───────────────────────────────────────────────────────────────────

/**
 * Self-host honesty (2026-10-26): is ANY embeddings backend configured — a
 * custom endpoint on the embeddings seat, or the built-in DashScope key?
 * Pure config read (no network): crons and callers use it to idle quietly on
 * a keyless instance instead of burning a doomed call per row (the
 * memory-embed-backfill gate).
 */
export async function embeddingsBackendConfigured(): Promise<boolean> {
  if (activeDashscopeKey()) return true;
  try {
    return !!(await roleEndpointTarget('embeddings', '/embeddings'));
  } catch {
    return true; // fail-open — never idle a configured instance on a read hiccup
  }
}

/**
 * Store chunks with their optional embeddings in the project_chunks table.
 * Accepts `null` / empty entries in `embeddings` so zero-embedding self-hosted
 * instances can ingest documents immediately in full-text search mode (with
 * vectors backfilled automatically later if an embeddings model is added).
 * Uses raw SQL because Prisma doesn't natively support pgvector columns.
 */
export async function storeChunks(
  documentId: string,
  projectId: string | null,
  userId: string,
  chunks: RAGChunk[],
  embeddings: Array<number[] | null | undefined>
): Promise<void> {
  if (chunks.length !== embeddings.length) {
    throw new Error(`Chunk/embedding count mismatch: ${chunks.length} vs ${embeddings.length}`);
  }

  // Insert chunks in batches of 50 using raw SQL.
  // Optimization: single multi-row VALUES INSERT per batch instead of N individual inserts.
  // For a 100-chunk document: 2 queries instead of 100 — ~50x faster, holds DB connection
  // for a fraction of the time.
  const BATCH_SIZE = 50;
  let embeddedCount = 0;
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const batchChunks = chunks.slice(i, i + BATCH_SIZE);
    const batchEmbeddings = embeddings.slice(i, i + BATCH_SIZE);

    // Build multi-row VALUES clause — one INSERT for the entire batch
    const valueClauses: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    for (let j = 0; j < batchChunks.length; j++) {
      const chunk = batchChunks[j];
      const embedding = batchEmbeddings[j];
      const hasVector = Array.isArray(embedding) && embedding.length > 0;

      if (hasVector) {
        embeddedCount += 1;
        const vectorStr = `[${embedding.join(',')}]`;
        valueClauses.push(
          `(gen_random_uuid()::text, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}::vector, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}::jsonb)`
        );
        params.push(
          documentId,
          projectId,
          userId,
          // Postgres TEXT/JSONB rejects 0x00 (22021) and unpaired UTF-16 surrogates
          // (22P05) — strip both across chunk content and JSONB metadata.
          safePgText(chunk.content),
          vectorStr,
          chunk.chunkIndex,
          chunk.tokenCount,
          JSON.stringify(safePgJson(chunk.metadata))
        );
      } else {
        valueClauses.push(
          `(gen_random_uuid()::text, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, NULL, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}::jsonb)`
        );
        params.push(
          documentId,
          projectId,
          userId,
          safePgText(chunk.content),
          chunk.chunkIndex,
          chunk.tokenCount,
          JSON.stringify(safePgJson(chunk.metadata))
        );
      }
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO project_chunks (id, "documentId", "projectId", "userId", content, embedding, "chunkIndex", "tokenCount", metadata)
       VALUES ${valueClauses.join(', ')}`,
      ...params
    );
  }

  logger.info(
    embeddedCount === chunks.length
      ? `Stored ${chunks.length} chunks for document ${documentId}`
      : `Stored ${chunks.length} chunks for document ${documentId} (${embeddedCount} embedded, ${chunks.length - embeddedCount} full-text only)`
  );
}

// ── Retrieval ─────────────────────────────────────────────────────────────────

// Blended account-wide RAG (owner decision 2026-08-13): every chat retrieves
// from ALL projects the user OWNS, with the current scope's chunks BOOSTED.
// The global arm caps its candidates (context-size guard), carries a lower RRF
// weight so in-scope hits outrank equal-rank outsiders, and — because the
// qwen3 reranker is content-only — out-of-scope chunks are ALSO capped to a
// minority of the final top-K whenever in-scope results can fill the rest.
const GLOBAL_ARM_LIMIT = 10;    // per-arm candidate cap for the cross-project (global) queries
const GLOBAL_RRF_WEIGHT = 0.75; // out-of-scope rank weight (in-scope arms = 1.0)
/** Max out-of-scope rows in the final top-K when in-scope rows exist (e.g. 2 of 5). */
const maxGlobalSlots = (topK: number): number => Math.max(1, Math.floor(topK * 0.4));

/**
 * Retrieve relevant chunks for a query using hybrid search + reranking.
 *
 * 1. Semantic search: pgvector cosine similarity → top 20
 * 2. Keyword search: PostgreSQL tsvector BM25-like → top 20
 * 3. (with userId) Global arm: the same two searches over the OTHER projects
 *    the user OWNS — double-gated (project owned by the user AND chunk.userId
 *    = the user, so docs someone else uploaded into a shared project NEVER
 *    follow the user out of that project) and capped at GLOBAL_ARM_LIMIT
 * 4. RRF merge: weighted Reciprocal Rank Fusion (global arm at 0.75)
 * 5. DashScope qwen3-rerank → final top-K with out-of-scope rows capped to a
 *    minority share; cross-project chunks carry sourceProjectName for labeling
 *
 * @param embeddingProvider Retained for signature compatibility; ignored. All
 *   embeddings now use DashScope text-embedding-v4 (RAG is open-source-only).
 * @param userId When set, blends in chunks from the user's OTHER owned
 *   projects (never another user's, never member-shared projects). Omitted =
 *   exact pre-blend scoped behavior (anonymous/legacy callers unchanged).
 */
/**
 * Wave-9 F4: Best-effort query embedding helper. When the embeddings provider
 * fails or returns an empty vector, log an external-class warning and return
 * `null` so retrieval gracefully degrades to Postgres keyword FTS instead of
 * aborting with 0 chunks.
 */
/**
 * Cross-subsystem single-query embedding coalescing and short-TTL LRU cache.
 * When a single turn fires RAG, unified memory, and semantic user-fact lookup
 * concurrently for the same query, all legs await one shared in-flight call.
 * Keyed on the resolved embed spec + normalized query so seat switches never
 * mix vector spaces. Failures are never cached.
 */
export function __clearQueryEmbedCoalesceCacheForTests(): void {
  clearEmbedCacheL1();
}

export async function embedQueryWithCacheInfo(
  query: string,
  provider: EmbeddingProvider = 'dashscope',
  opts?: {
    timeoutMs?: number;
    attemptTimeoutMs?: number;
    bucket?: EmbedBucket;
    ghostMode?: boolean;
    skipFetchOnMiss?: boolean;
  },
): Promise<{ vec: number[] | null; cached: EmbedCacheHit }> {
  const normalized = String(query ?? '').trim();
  if (!normalized) return { vec: null, cached: 'miss' };
  const spec = await authoritativeEmbedTargetSpec().catch(() => `dashscope:${DASHSCOPE_EMBEDDING_MODEL}`);
  const specKey = `${provider}\u0000${spec}`;
  return embedWithSharedCache(
    specKey,
    normalized,
    async (cleanedQuery) => {
      const [vec] = await embedTexts([cleanedQuery], provider, {
        bucket: 'query',
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: opts.attemptTimeoutMs } : {}),
        ...(opts?.bucket !== undefined ? { bucket: opts.bucket } : {}),
      });
      return Array.isArray(vec) && vec.length > 0 ? vec : null;
    },
    {
      ghostMode: opts?.ghostMode === true,
      skipFetchOnMiss: opts?.skipFetchOnMiss === true,
    },
  );
}

export async function embedQueryCoalesced(
  query: string,
  provider: EmbeddingProvider = 'dashscope',
  opts?: { timeoutMs?: number; attemptTimeoutMs?: number; bucket?: EmbedBucket; ghostMode?: boolean },
): Promise<number[] | null> {
  const res = await embedQueryWithCacheInfo(query, provider, opts);
  return res.vec;
}

async function embedQueryVectorOrNull(
  query: string,
  embeddingProvider: EmbeddingProvider,
  caller: string,
  opts?: { ghostMode?: boolean },
): Promise<string | null> {
  // Fast-path for embedding-free self-hosted installs: skip doomed embed calls
  // cleanly with zero warning noise and let Postgres GIN FTS serve retrieval.
  if (!(await embeddingsBackendConfigured())) {
    return null;
  }
  try {
    const queryEmbedding = await embedQueryCoalesced(query, embeddingProvider, {
      bucket: 'query',
      ghostMode: opts?.ghostMode === true,
    });
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
      logExternal(`${caller}: query embedding returned empty vector — degrading to keyword-only FTS retrieval`);
      return null;
    }
    return `[${queryEmbedding.join(',')}]`;
  } catch (err: any) {
    logExternal(`${caller}: query embedding failed (${err?.message ?? err}) — degrading to keyword-only FTS retrieval`);
    return null;
  }
}

export async function retrieveChunks(
  query: string,
  projectId: string,
  topK: number = 5,
  embeddingProvider: EmbeddingProvider = 'dashscope',
  ancestorProjectIds: string[] = [],
  userId?: string,
  opts?: { ghostMode?: boolean },
): Promise<RetrievedChunk[]> {
  try {
    query = boundRagQuery(query);
    if (!query) return [];
    // P2 folder tree: with ancestors in scope (inheritance flag on), chunk
    // filters widen from `= projectId` to `= ANY(scope)` so knowledge filed in
    // ancestor folders is retrievable from descendants. Single-folder scope
    // keeps the exact pre-P2 queries.
    const scopeIds = [projectId, ...ancestorProjectIds.filter((id) => id && id !== projectId)];
    const scoped = scopeIds.length > 1;

    // Step 1: Embed the query using the specified provider (graceful FTS-only fallback on outage)
    const vectorStr = await embedQueryVectorOrNull(query, embeddingProvider, 'retrieveChunks', opts);

    // Step 2: Semantic search (pgvector cosine) — skipped when query embedding unavailable
    const semanticResults: any[] = !vectorStr
      ? []
      : scoped
        ? await prisma.$queryRawUnsafe(`
          SELECT
            pc.id,
            pc."documentId",
            pd.name as "documentName",
            pd."mimeType",
            pc.content,
            pc."chunkIndex",
            pc.metadata,
            (1 - (pc.embedding <=> $1::vector)) as score
          FROM project_chunks pc
          JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
          WHERE pc."projectId" = ANY($2::text[])
            AND pc.embedding IS NOT NULL -- un-embedded (imported) chunks are never ranked
          ORDER BY pc.embedding <=> $1::vector
          LIMIT 20
        `, vectorStr, scopeIds)
        : await prisma.$queryRawUnsafe(`
        SELECT
          pc.id,
          pc."documentId",
          pd.name as "documentName",
          pd."mimeType",
          pc.content,
          pc."chunkIndex",
          pc.metadata,
          (1 - (pc.embedding <=> $1::vector)) as score
        FROM project_chunks pc
        JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
        WHERE pc."projectId" = $2
          AND pc.embedding IS NOT NULL -- un-embedded (imported) chunks are never ranked
        ORDER BY pc.embedding <=> $1::vector
        LIMIT 20
      `, vectorStr, projectId);

    // Step 3: Keyword search (tsvector BM25-like)
    let keywordResults: any[] = scoped
      ? await prisma.$queryRawUnsafe(`
        SELECT
          pc.id,
          pc."documentId",
          pd.name as "documentName",
          pd."mimeType",
          pc.content,
          pc."chunkIndex",
          pc.metadata,
          ts_rank(to_tsvector('english', pc.content), plainto_tsquery('english', $1)) as score
        FROM project_chunks pc
        JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
        WHERE pc."projectId" = ANY($2::text[])
          AND to_tsvector('english', pc.content) @@ plainto_tsquery('english', $1)
        ORDER BY score DESC
        LIMIT 20
      `, query, scopeIds)
      : await prisma.$queryRawUnsafe(`
      SELECT
        pc.id,
        pc."documentId",
        pd.name as "documentName",
        pd."mimeType",
        pc.content,
        pc."chunkIndex",
        pc.metadata,
        ts_rank(to_tsvector('english', pc.content), plainto_tsquery('english', $1)) as score
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE pc."projectId" = $2
        AND to_tsvector('english', pc.content) @@ plainto_tsquery('english', $1)
      ORDER BY score DESC
      LIMIT 20
    `, query, projectId);

    // Zero-row OR fallback for in-scope retrieval: `plainto_tsquery` ANDs every
    // word in a natural-language question, which returns 0 hits on vectorless
    // installs whenever one query word is absent from the chunk. Runs ONLY when
    // BOTH semantic and strict-AND keyword arms returned 0 rows (never dilutes
    // healthy vector or exact-AND matches).
    const ftsOrTokens = ragFtsTokens(query);
    const ftsOrQuery = ftsOrTokens.length >= 2 ? ftsOrTokens.join(' OR ') : null;
    if (semanticResults.length === 0 && keywordResults.length === 0 && ftsOrQuery) {
      keywordResults = scoped
        ? await prisma.$queryRawUnsafe(`
          SELECT
            pc.id,
            pc."documentId",
            pd.name as "documentName",
            pd."mimeType",
            pc.content,
            pc."chunkIndex",
            pc.metadata,
            ts_rank(to_tsvector('english', pc.content), websearch_to_tsquery('english', $1)) as score
          FROM project_chunks pc
          JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
          WHERE pc."projectId" = ANY($2::text[])
            AND to_tsvector('english', pc.content) @@ websearch_to_tsquery('english', $1)
          ORDER BY score DESC
          LIMIT 20
        `, ftsOrQuery, scopeIds)
        : await prisma.$queryRawUnsafe(`
          SELECT
            pc.id,
            pc."documentId",
            pd.name as "documentName",
            pd."mimeType",
            pc.content,
            pc."chunkIndex",
            pc.metadata,
            ts_rank(to_tsvector('english', pc.content), websearch_to_tsquery('english', $1)) as score
          FROM project_chunks pc
          JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
          WHERE pc."projectId" = $2
            AND to_tsvector('english', pc.content) @@ websearch_to_tsquery('english', $1)
          ORDER BY score DESC
          LIMIT 20
        `, ftsOrQuery, projectId);
    }

    // Step 3b: Global arm (blended account-wide RAG) — the user's OTHER owned
    // projects. Isolation is double-gated in SQL: the project must be OWNED by
    // the requesting user (owned-ids filter) AND the chunk's own userId must
    // match — so another user's documents, and documents in projects merely
    // SHARED with this user, can never surface here (shared-project docs stay
    // retrievable only via the in-scope arm when chatting inside that project).
    let globalSemantic: any[] = [];
    let globalKeyword: any[] = [];
    const globalProjectNameById = new Map<string, string>();
    if (userId) {
      const owned = await prisma.crossModelProject.findMany({
        // Archived folders and hidden User Space leave the blended cross-project arm
        // (search-defaults rule; their docs stay retrievable in-scope when chatting inside them).
        where: { userId, archivedAt: null, ...excludeUserSpaceWhere() },
        select: { id: true, name: true },
      });
      for (const p of owned) globalProjectNameById.set(p.id, p.name);
      const scopeSet = new Set(scopeIds);
      const candidateOutsideIds = owned.map((p) => p.id).filter((id) => !scopeSet.has(id));
      // Source-side crossProjectMemory: false opt-out — confidential/isolated folders never leak OUT.
      const outsideIds = candidateOutsideIds.length > 0
        ? await filterCrossProjectEnabledIds(candidateOutsideIds)
        : [];
      if (outsideIds.length > 0) {
        [globalSemantic, globalKeyword] = await Promise.all([
          vectorStr
            ? (prisma.$queryRawUnsafe(`
                SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
                       pc.content, pc."chunkIndex", pc.metadata,
                       (1 - (pc.embedding <=> $1::vector)) as score
                FROM project_chunks pc
                JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
                WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
                  AND pc.embedding IS NOT NULL -- un-embedded (imported) chunks are never ranked
                ORDER BY pc.embedding <=> $1::vector
                LIMIT ${GLOBAL_ARM_LIMIT}
              `, vectorStr, outsideIds, userId) as Promise<any[]>)
            : Promise.resolve([] as any[]),
          prisma.$queryRawUnsafe(`
            SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
                   pc.content, pc."chunkIndex", pc.metadata,
                   ts_rank(to_tsvector('english', pc.content), plainto_tsquery('english', $1)) as score
            FROM project_chunks pc
            JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
            WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
              AND to_tsvector('english', pc.content) @@ plainto_tsquery('english', $1)
            ORDER BY score DESC
            LIMIT ${GLOBAL_ARM_LIMIT}
          `, query, outsideIds, userId) as Promise<any[]>,
        ]);
        // Only widen the global arm to OR when BOTH in-scope and global arms
        // produced 0 rows, and enforce multi-token overlap to block single-word leaks.
        if (
          semanticResults.length === 0 &&
          keywordResults.length === 0 &&
          globalSemantic.length === 0 &&
          globalKeyword.length === 0 &&
          ftsOrQuery
        ) {
          const rawGlobalOr = (await prisma.$queryRawUnsafe(`
            SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
                   pc.content, pc."chunkIndex", pc.metadata,
                   ts_rank(to_tsvector('english', pc.content), websearch_to_tsquery('english', $1)) as score
            FROM project_chunks pc
            JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
            WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
              AND to_tsvector('english', pc.content) @@ websearch_to_tsquery('english', $1)
            ORDER BY score DESC
            LIMIT ${GLOBAL_ARM_LIMIT}
          `, ftsOrQuery, outsideIds, userId)) as any[];
          globalKeyword = filterGlobalOrFallbackRows(rawGlobalOr, ftsOrTokens);
        }
      }
    }
    // id → source projectId for the out-of-scope candidates (rerank drops extra fields).
    const globalProjectIdByChunk = new Map<string, string>(
      [...globalSemantic, ...globalKeyword].map((r: any) => [r.id, r.projectId])
    );

    // Step 4: weighted RRF merge — in-scope arms outrank the global arm at
    // equal ranks (the "current project boosted" half of the blend).
    const merged = weightedReciprocalRankFusion([
      { rows: semanticResults, weight: 1, kind: 'semantic' },
      { rows: keywordResults, weight: 1, kind: 'keyword' },
      { rows: globalSemantic, weight: GLOBAL_RRF_WEIGHT, kind: 'semantic' },
      { rows: globalKeyword, weight: GLOBAL_RRF_WEIGHT, kind: 'keyword' },
    ]);

    // No chunks found
    if (merged.length === 0) {
      return [];
    }

    const metaById = new Map<string, ChunkSignalMeta>(
      merged.map((c: any) => [c.id, { semanticScore: c._semanticScore ?? null, hasKeywordHit: !!c._hasKeywordHit }])
    );

    // Step 5: Rerank with DashScope qwen3-rerank (if key available and enough
    // candidates). With global candidates in the mix, ask for a little slack
    // beyond topK so the composition cap below still has in-scope rows to
    // promote when outsiders win the cross-encoder.
    const rerankN = Math.min(
      globalProjectIdByChunk.size > 0 ? topK + maxGlobalSlots(topK) + 2 : topK,
      merged.length
    );
    let ranked: RetrievedChunk[];
    let wasReranked = false;
    if (merged.length > 1 && (await rerankAvailable())) {
      const rr = await dashscopeRerankWithStatus(query, merged, rerankN);
      ranked = rr.chunks;
      wasReranked = rr.reranked;
    } else {
      ranked = merged.slice(0, rerankN).map(toFallbackRetrievedChunk);
    }

    // Calibrated relevance gate on OUT-OF-SCOPE cross-project chunks only (in-scope
    // project docs stay intact; unrelated foreign-project noise is dropped).
    if (globalProjectIdByChunk.size > 0) {
      const survivingGlobalIds = new Set(
        filterRelevantCrossProjectChunks(
          ranked.filter((c) => globalProjectIdByChunk.has(c.id)),
          { reranked: wasReranked, metaById },
        ).map((c) => c.id),
      );
      ranked = ranked.filter((c) => !globalProjectIdByChunk.has(c.id) || survivingGlobalIds.has(c.id));
      if (ranked.length === 0) return [];
    }

    // Step 5b: composition cap + labels — the reranker is content-only, so the
    // scope boost must bite here: out-of-scope rows take at most a minority of
    // the final top-K (they may still backfill when in-scope rows can't fill
    // it), and every cross-project row is labeled with its source project.
    ranked = composeWithGlobalCap(ranked, globalProjectIdByChunk, globalProjectNameById, topK);

    // Step 6: neighbor expansion — chunking splits headings/preconditions from
    // their bodies; pull each winner's adjacent chunks back so answers aren't
    // built from lonely mid-section paragraphs (Cerebras-style context re-add).
    return await expandWithNeighbors(ranked, projectId, topK);
  } catch (err: any) {
    // Ticket 9cd30d58 (log-signal family 5ae52ca3): DashScope/pgvector degradation
    // the caller is DESIGNED to survive (returns [] — callers answer from history).
    // Two fixes in one: the old `logger.error('retrieveChunks error:', err.message)`
    // passed the detail as a winston splat that never reached the persisted message
    // (the sweep fingerprint ended in a bare colon — the detail was untriageable),
    // and the untagged error level made designed degradation sweep-file as a defect.
    // logExternal: warn + logClass:'external' — rows stay queryable for the audit
    // detector's known-signature pins (f184 bb77c1b9a) but the sweep drops them.
    logExternal(`retrieveChunks error: ${err?.message ?? err} — caller degrades to no-retrieval (returns [])`);
    return [];
  }
}

/**
 * Final blend composition: walk the reranked list in order, admitting in-scope
 * chunks freely and out-of-scope (global) chunks only up to maxGlobalSlots —
 * then backfill with the skipped outsiders if in-scope rows couldn't fill topK
 * (a question genuinely about another project's content still gets answered).
 * Out-of-scope survivors get sourceProjectName attached for labeling.
 */
function composeWithGlobalCap(
  ranked: RetrievedChunk[],
  globalProjectIdByChunk: Map<string, string>,
  globalProjectNameById: Map<string, string>,
  topK: number
): RetrievedChunk[] {
  if (globalProjectIdByChunk.size === 0) return ranked.slice(0, topK);
  const cap = maxGlobalSlots(topK);
  const out: RetrievedChunk[] = [];
  let globals = 0;
  for (const c of ranked) {
    if (out.length >= topK) break;
    if (globalProjectIdByChunk.has(c.id)) {
      if (globals >= cap) continue;
      globals++;
    }
    out.push(c);
  }
  if (out.length < topK) {
    for (const c of ranked) {
      if (out.length >= topK) break;
      if (!out.includes(c)) out.push(c);
    }
  }
  return out.map((c) => {
    const srcProjectId = globalProjectIdByChunk.get(c.id);
    if (!srcProjectId) return c;
    return { ...c, sourceProjectName: globalProjectNameById.get(srcProjectId) || 'another project' };
  });
}

/**
 * For the top winners, fetch chunkIndex ±1 from the same document and splice
 * them in (deduped, capped at topK + 4 total). Neighbors inherit a slightly
 * lower score so downstream ordering keeps the true match first. Best-effort:
 * any failure returns the ranked list unchanged.
 */
async function expandWithNeighbors(
  ranked: RetrievedChunk[],
  projectId: string,
  topK: number
): Promise<RetrievedChunk[]> {
  try {
    const winners = ranked.slice(0, 3).filter(r => typeof r.chunkIndex === 'number');
    if (!winners.length) return ranked;
    const wanted: Array<{ documentId: string; idx: number; parentScore: number; sourceProjectName?: string }> = [];
    for (const w of winners) {
      for (const idx of [w.chunkIndex - 1, w.chunkIndex + 1]) {
        if (idx < 0) continue;
        if (ranked.some(r => r.documentId === w.documentId && r.chunkIndex === idx)) continue;
        wanted.push({ documentId: w.documentId, idx, parentScore: w.relevanceScore ?? 0, sourceProjectName: w.sourceProjectName });
      }
    }
    if (!wanted.length) return ranked;
    const conds = wanted.map((_, i) => `(pc."documentId" = $${i * 2 + 1} AND pc."chunkIndex" = $${i * 2 + 2})`).join(' OR ');
    const params = wanted.flatMap(w => [w.documentId, w.idx]);
    const rows: any[] = await prisma.$queryRawUnsafe(`
      SELECT pc.id, pc."documentId", pd.name as "documentName", pd."mimeType",
             pc.content, pc."chunkIndex", pc.metadata
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE ${conds}
    `, ...params);
    const out = [...ranked];
    for (const r of rows) {
      if (out.length >= topK + 4) break;
      if (out.some(c => c.id === r.id)) continue;
      const parent = wanted.find(w => w.documentId === r.documentId && w.idx === r.chunkIndex);
      out.push({
        id: r.id, documentId: r.documentId, documentName: r.documentName, mimeType: r.mimeType,
        content: r.content, chunkIndex: r.chunkIndex,
        relevanceScore: Math.max(0, (parent?.parentScore ?? 0) - 0.05), // just below its winner
        metadata: r.metadata,
        // Neighbors of a cross-project winner keep its source-project label.
        ...(parent?.sourceProjectName ? { sourceProjectName: parent.sourceProjectName } : {}),
      });
    }
    return out;
  } catch {
    return ranked;
  }
}

/**
 * Account-wide retrieval for a chat with NO project (plain sidebar chat) —
 * blended-RAG bonus (owner decision 2026-08-13): an authed user's knowledge
 * base follows them everywhere. Searches every project the user OWNS (never
 * another user's, never member-shared projects — those stay in-project), with
 * the same chunk-level userId double-gate as retrieveChunks' global arm.
 * Every returned chunk is labeled with its source project name.
 *
 * (This subsumes the old per-project opt-in retrieveCrossProjectChunks path —
 * cross-project knowledge is now blended into retrieveChunks itself.)
 */
export async function retrieveGlobalChunks(
  query: string,
  userId: string,
  topK: number = 5,
  embeddingProvider: EmbeddingProvider = 'dashscope',
  opts?: { ghostMode?: boolean },
): Promise<RetrievedChunk[]> {
  try {
    query = boundRagQuery(query);
    if (!query) return [];
    const owned = await prisma.crossModelProject.findMany({
      // Archived folders and hidden User Space leave global knowledge search.
      where: { userId, archivedAt: null, ...excludeUserSpaceWhere() },
      select: { id: true, name: true },
    });
    if (owned.length === 0) return [];
    // Source-side crossProjectMemory: false opt-out — confidential/isolated folders never leak OUT.
    const ownedIds = await filterCrossProjectEnabledIds(owned.map(p => p.id));
    if (ownedIds.length === 0) return [];
    const nameById = new Map(owned.map(p => [p.id, p.name]));

    const vectorStr = await embedQueryVectorOrNull(query, embeddingProvider, 'retrieveGlobalChunks', opts);

    const semanticResults: any[] = !vectorStr
      ? []
      : await prisma.$queryRawUnsafe(`
      SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
             pc.content, pc."chunkIndex", pc.metadata,
             (1 - (pc.embedding <=> $1::vector)) as score
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
        AND pc.embedding IS NOT NULL -- un-embedded (imported) chunks are never ranked
      ORDER BY pc.embedding <=> $1::vector
      LIMIT 20
    `, vectorStr, ownedIds, userId);

    let keywordResults: any[] = await prisma.$queryRawUnsafe(`
      SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
             pc.content, pc."chunkIndex", pc.metadata,
             ts_rank(to_tsvector('english', pc.content), plainto_tsquery('english', $1)) as score
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
        AND to_tsvector('english', pc.content) @@ plainto_tsquery('english', $1)
      ORDER BY score DESC
      LIMIT 20
    `, query, ownedIds, userId);

    if (semanticResults.length === 0 && keywordResults.length === 0) {
      const orTokens = ragFtsTokens(query);
      if (orTokens.length >= 2) {
        const rawOr: any[] = await prisma.$queryRawUnsafe(`
          SELECT pc.id, pc."documentId", pc."projectId", pd.name as "documentName", pd."mimeType",
                 pc.content, pc."chunkIndex", pc.metadata,
                 ts_rank(to_tsvector('english', pc.content), websearch_to_tsquery('english', $1)) as score
          FROM project_chunks pc
          JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
          WHERE pc."projectId" = ANY($2::text[]) AND pc."userId" = $3
            AND to_tsvector('english', pc.content) @@ websearch_to_tsquery('english', $1)
          ORDER BY score DESC
          LIMIT 20
        `, orTokens.join(' OR '), ownedIds, userId);
        keywordResults = filterGlobalOrFallbackRows(rawOr, orTokens);
      }
    }

    const merged = reciprocalRankFusion(semanticResults, keywordResults);
    if (merged.length === 0) return [];

    // Preserve each chunk's source projectId & real signal metadata across rerank.
    const projectIdByChunk = new Map<string, string>(merged.map((c: any) => [c.id, c.projectId]));
    const metaById = new Map<string, ChunkSignalMeta>(
      merged.map((c: any) => [c.id, { semanticScore: c._semanticScore ?? null, hasKeywordHit: !!c._hasKeywordHit }])
    );

    let ranked: RetrievedChunk[];
    let wasReranked = false;
    if (merged.length > 1 && (await rerankAvailable())) {
      const rr = await dashscopeRerankWithStatus(query, merged, Math.min(topK, merged.length));
      ranked = rr.chunks;
      wasReranked = rr.reranked;
    } else {
      ranked = merged.slice(0, topK).map(toFallbackRetrievedChunk);
    }

    // SOTA calibrated No-Answer Gate + Score-Cliff Autocut: plain chats must NOT
    // receive unrelated KB chunks when nothing clears relevance.
    ranked = filterRelevantCrossProjectChunks(ranked, { reranked: wasReranked, metaById });
    if (ranked.length === 0) return [];

    // Attach the source project label — in a project-less chat EVERY chunk is
    // cross-project, so every entry gets attributed.
    return ranked.slice(0, topK).map(c => ({
      ...c,
      sourceProjectName: nameById.get(projectIdByChunk.get(c.id) || '') || 'another project',
    }));
  } catch (err: any) {
    // Ticket 9cd30d58 sibling (same family/class): designed degradation — the
    // global arm returns [] and retrieval proceeds on the in-scope arm. Was a
    // splat-shaped untagged logger.error (detail lost, sweep-filed as a defect).
    logExternal(`retrieveGlobalChunks error: ${err?.message ?? err} — caller degrades to in-scope retrieval only (returns [])`);
    return [];
  }
}

/**
 * CHAT-11 (public 49c6a94 / PR #108) — retrieval scoped to an ASSISTANT's
 * knowledge: the listed documents only, and only while they still belong to the
 * assistant's owner (the SQL filters on BOTH the document id list and the
 * chunk's AND the document's userId, so an id the owner no longer owns — or
 * never did — can never surface). Same hybrid shape as the other legs
 * (pgvector + tsvector, RRF, rerank when available); the caller never sees the
 * document list, only the ranked passages. Never throws: a failure degrades to
 * [] and the turn runs without knowledge.
 */
export async function retrieveDocumentChunks(
  query: string,
  documentIds: readonly string[],
  ownerId: string,
  topK: number = 5,
  embeddingProvider: EmbeddingProvider = 'dashscope',
  opts?: { ghostMode?: boolean },
): Promise<RetrievedChunk[]> {
  const ids = [...new Set(documentIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length === 0 || !ownerId) return [];
  try {
    query = boundRagQuery(query);
    if (!query) return [];
    const vectorStr = await embedQueryVectorOrNull(query, embeddingProvider, 'retrieveDocumentChunks', opts);

    const semanticResults: any[] = !vectorStr
      ? []
      : await prisma.$queryRawUnsafe(`
      SELECT pc.id, pc."documentId", pd.name as "documentName", pd."mimeType",
             pc.content, pc."chunkIndex", pc.metadata,
             (1 - (pc.embedding <=> $1::vector)) as score
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE pc."documentId" = ANY($2::text[]) AND pc."userId" = $3 AND pd."userId" = $3
        AND pc.embedding IS NOT NULL -- un-embedded (imported) chunks are never ranked
      ORDER BY pc.embedding <=> $1::vector
      LIMIT 20
    `, vectorStr, ids, ownerId);

    let keywordResults: any[] = await prisma.$queryRawUnsafe(`
      SELECT pc.id, pc."documentId", pd.name as "documentName", pd."mimeType",
             pc.content, pc."chunkIndex", pc.metadata,
             ts_rank(to_tsvector('english', pc.content), plainto_tsquery('english', $1)) as score
      FROM project_chunks pc
      JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
      WHERE pc."documentId" = ANY($2::text[]) AND pc."userId" = $3 AND pd."userId" = $3
        AND to_tsvector('english', pc.content) @@ plainto_tsquery('english', $1)
      ORDER BY score DESC
      LIMIT 20
    `, query, ids, ownerId);

    if (semanticResults.length === 0 && keywordResults.length === 0) {
      const ftsOr = buildRagFtsOrQuery(query);
      if (ftsOr) {
        keywordResults = await prisma.$queryRawUnsafe(`
          SELECT pc.id, pc."documentId", pd.name as "documentName", pd."mimeType",
                 pc.content, pc."chunkIndex", pc.metadata,
                 ts_rank(to_tsvector('english', pc.content), websearch_to_tsquery('english', $1)) as score
          FROM project_chunks pc
          JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
          WHERE pc."documentId" = ANY($2::text[]) AND pc."userId" = $3 AND pd."userId" = $3
            AND to_tsvector('english', pc.content) @@ websearch_to_tsquery('english', $1)
          ORDER BY score DESC
          LIMIT 20
        `, ftsOr, ids, ownerId);
      }
    }

    const merged = reciprocalRankFusion(semanticResults, keywordResults);
    if (merged.length === 0) return [];
    if (merged.length > 1 && (await rerankAvailable())) {
      return (await dashscopeRerankWithStatus(query, merged, Math.min(topK, merged.length))).chunks.slice(0, topK);
    }
    return merged.slice(0, topK).map(toFallbackRetrievedChunk);
  } catch (err: any) {
    logExternal(`retrieveDocumentChunks error: ${err?.message ?? err} — the turn runs without the assistant's knowledge (returns [])`);
    return [];
  }
}

/**
 * Build a clearly-labeled context block for cross-project knowledge. The model is told it comes
 * from a DIFFERENT project and to attribute it — so cross-project blending never reads as the
 * current chat being about those topics. `header` defaults to the other-projects wording; a
 * project-less chat passes its own (e.g. 'RELEVANT CONTEXT FROM YOUR PROJECTS').
 */
export function buildCrossProjectBlock(
  chunks: RetrievedChunk[],
  header: string = 'RELEVANT CONTEXT FROM YOUR OTHER PROJECTS'
): string {
  if (chunks.length === 0) return '';
  const lines: string[] = [];
  lines.push(`═══ ${header} ═══`);
  lines.push(`(Surfaced because it is relevant to THIS question but lives in a DIFFERENT project. Use it only if genuinely helpful, and attribute it to the named project. Do NOT assume the current project is about these topics.)`);
  lines.push('');
  chunks.forEach((chunk, i) => {
    const icon = chunk.mimeType === 'url' ? '🌐' : '📄';
    const source = chunk.mimeType === 'url'
      ? (chunk.metadata?.sourceUrl || chunk.documentName)
      : chunk.documentName;
    const score = (chunk.relevanceScore * 100).toFixed(0);
    lines.push(`[${i + 1}] ${icon} ${source} — from project "${chunk.sourceProjectName}" (relevance ${score}%)`);
    lines.push(chunk.content.substring(0, RAG_CHUNK_RENDER_CAP) + (chunk.content.length > RAG_CHUNK_RENDER_CAP ? '...' : ''));
    if (i < chunks.length - 1) lines.push('');
  });
  lines.push('═══════════════════════');
  return lines.join('\n');
}

/**
 * Reciprocal Rank Fusion — merges semantic and keyword rankings.
 * score = 1/(60 + rank_semantic) + 1/(60 + rank_keyword)
 */
function reciprocalRankFusion(
  semanticResults: any[],
  keywordResults: any[]
): any[] {
  return weightedReciprocalRankFusion([
    { rows: semanticResults, weight: 1, kind: 'semantic' },
    { rows: keywordResults, weight: 1, kind: 'keyword' },
  ]);
}

/**
 * Weighted RRF over any number of ranked arms: score = Σ weight/(60 + rank + 1).
 * Preserves each candidate's real pgvector cosine similarity (`_semanticScore`)
 * and keyword-hit boolean (`_hasKeywordHit`) so downstream relevance gates never
 * rely on fabricated fallback scores.
 */
function weightedReciprocalRankFusion(
  arms: Array<{ rows: any[]; weight: number; kind?: 'semantic' | 'keyword' }>
): any[] {
  const K = 60;
  const scores = new Map<string, { chunk: any; score: number; semanticScore: number | null; hasKeywordHit: boolean }>();

  for (const { rows, weight, kind } of arms) {
    rows.forEach((chunk, rank) => {
      const rrfScore = weight / (K + rank + 1);
      const sem = kind === 'semantic' && typeof chunk.score === 'number' && Number.isFinite(chunk.score)
        ? chunk.score
        : null;
      const isKw = kind === 'keyword';
      const existing = scores.get(chunk.id);
      if (existing) {
        existing.score += rrfScore;
        if (sem !== null && (existing.semanticScore === null || sem > existing.semanticScore)) {
          existing.semanticScore = sem;
        }
        if (isKw) existing.hasKeywordHit = true;
      } else {
        scores.set(chunk.id, { chunk, score: rrfScore, semanticScore: sem, hasKeywordHit: isKw });
      }
    });
  }

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .map(({ chunk, semanticScore, hasKeywordHit }) => ({
      ...chunk,
      _semanticScore: semanticScore,
      _hasKeywordHit: hasKeywordHit,
    }));
}

// Alibaba DashScope rerank (Qwen3 reranker). Open-source-only reranker.
// IMPORTANT: the international (Singapore) region serves rerank at the
// /compatible-api/v1/reranks endpoint (flat Cohere-style body) with model
// `qwen3-rerank` — NOT the Beijing native /api/v1/services/rerank/... path,
// and NOT gte-rerank-v2 (which 404s on the intl endpoint for this key).
const DASHSCOPE_RERANK_URL = 'https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks';
const DASHSCOPE_RERANK_MODEL = 'qwen3-rerank';

// ── Transport rotation ladder (2026-11-01, RAG transport incident) ───────────
//
// THE INCIDENT. The `llm-cql` gateway served /v1/models in 131 ms and answered
// /chat/completions in 133 ms, while /v1/rerank and /v1/embeddings HUNG — no
// response at 40 s and 90 s, with a valid key (an unauthenticated call is
// rejected in 235 ms, so the hang is past auth, in the upstream worker). The
// seats still read "resolving, servable, recentFailures 0" because seat health
// is judged from the flight log, never from a transport probe.
//
// 689 rerank timeouts / 24 h (143 in the last 6 h) were the visible half. The
// rotating ladder below is the fix: ONE target was a single point of failure,
// so a dead route degraded silently to "caller keeps its own order" (rerank)
// or "stored keyword-only" (embed) and nothing measured the failure.
//
// A target that fails is SKIPPED, not fatal: the next rung serves. Only when
// every rung fails does the call surface the failure — so the rerank contract
// (null ⇒ caller keeps its order) is preserved, and the embed contract (throw)
// is preserved, but both now mean "ALL providers failed", not "the one we use
// was down".

/** One rung of the ladder — a concrete endpoint to POST against. */
export interface RagTarget {
  url: string;
  model: string;
  apiKey?: string | null;
  /** Stable identity for telemetry, e.g. `llm-cql:Qwen3-Reranker-4B`. */
  spec: string;
  matryoshka?: boolean;
}

/**
 * WHY ONE ATTEMPT ENDED — typed, in the caller's own terms (ticket b5f4d5e2).
 *
 * The untyped signal this replaces was ambiguous in exactly the way that cost a
 * P1 investigation: `errorKind:'timeout'` on a row cannot say whether the
 * PROVIDER timed out (the gateway answered 504, and it has a leg to name) or
 * whether OUR OWN per-attempt bound fired first (no response ever arrived, so
 * no leg exists at any layer the fleet can read). Those two are different bugs
 * with different fixes, and the 2026-11-02 lane proved the second one can run
 * at a 47 % rate while the gateway logs 100 % 200s — visible only if the row
 * says which side aborted.
 *
 *   - `caller_timeout`  — WE aborted: our per-attempt/call bound fired, no
 *                         response was received. The provider may well have
 *                         served it (the gateway logs a 200 that nobody read).
 *   - `provider_error`  — the provider/gateway ANSWERED with a non-2xx.
 *   - `parse_failure`   — a 2xx arrived but its body was unusable (wrong
 *                         dimensionality, empty results) — never a transport fault.
 *   - `network`         — transport died with no response and no timeout
 *                         (ECONNRESET/ENOTFOUND/TLS): distinct from our own abort.
 *   - `unknown`         — none of the above; kept explicit rather than guessed.
 */
export type RagAbortReason = 'caller_timeout' | 'provider_error' | 'parse_failure' | 'network' | 'unknown';

/**
 * PER-ATTEMPT ATTRIBUTION (ticket b5f4d5e2): which leg served this attempt, by
 * what duration, aborted by whom.
 *
 * `leg` is read from the gateway's OWN response headers — `x-litellm-model-api-base`
 * (the upstream that actually answered; this is what distinguishes AGX from
 * spark-a367) and `x-litellm-model-id` (the deployment uuid). Both are emitted
 * by default by the LiteLLM proxy on a 200, and it emits `x-litellm-model-id`
 * on an error response too. It emits NOTHING on a caller-side abort — no
 * response exists — which is why the caller also SENDS `x-litellm-call-id`: on
 * a `caller_timeout` row the leg is recoverable server-side by that id, and the
 * row says so instead of quietly implying the leg was never involved.
 *
 * Deliberately transport-shaped (a string + a short enum), not a bag: the fleet
 * telemetry view truncates `meta` at 240 chars, so every field here has to earn
 * its space next to `proc` and `target`.
 */
export interface RagAttemptLeg {
  /** Deployment identity that served the attempt, e.g. `agx-a:8001` or
   *  `id:1f2e3d4c`. Absent when nothing identified it (a caller abort, or a
   *  direct-to-provider lane with no gateway in front). */
  leg?: string;
  /** The gateway call id this attempt used/was answered under. On a caller
   *  abort this is the ONLY join key back to the gateway's own logs. */
  callId?: string;
  /** Present only when the gateway echoed a DIFFERENT id than the one we sent —
   *  a rewritten id is not a key we can prove we originated, so ours wins and
   *  the divergence is recorded rather than silently overwritten. */
  callIdEcho?: string;
}

/**
 * The attribution for ONE attempt: the response-derived leg, with the call id WE
 * SENT kept authoritative (adversarial review 2026-11-02, N6).
 *
 * The header-derived object carries its own `callId` from the gateway's echo, so
 * a plain `{ callId, ...leg }` spread would let the echo silently overwrite the
 * id we logged. The whole value of this field is that it is a join key we can
 * PROVE we sent — an id the proxy rewrote (or mangled to its own cap) is not
 * that, so ours wins and the divergence is recorded rather than lost.
 */
function attemptLeg(headers: any, sentCallId: string): RagAttemptLeg {
  const echoed = legFromResponseHeaders(headers);
  return {
    ...echoed,
    callId: sentCallId,
    ...(echoed.callId && echoed.callId !== sentCallId ? { callIdEcho: echoed.callId } : {}),
  };
}

/** How one attempt ended — the measurable signal that replaces the bare warn. */
export interface RagAttempt extends RagAttemptLeg {
  spec: string;
  ok: boolean;
  ms: number;
  errorKind?: 'timeout' | 'auth' | 'http_4xx' | 'http_5xx' | 'network' | 'empty' | 'dims' | 'latched' | 'backpressure' | 'caller_budget_skip';
  status?: number;
  /** Present on rerank attempts: the bounded outbound payload actually sent
   *  (2026-12-29 rerank gateway 429/503 incident) — `docCount` = the
   *  documents in the request, `docChars` = their cumulative length. */
  docCount?: number;
  docChars?: number;
  /** Typed end reason (ticket b5f4d5e2). Present on failures; success leaves it out. */
  abort?: RagAbortReason;
  /**
   * WHICH embed flow attempted the call (goal 4e432dff) — the write-time
   * `bucket` dimension. Every emit path stamps it, so a failure row is
   * attributable to a flow even when the leg is legitimately absent.
   */
  bucket?: EmbedBucket;
}

/** The gateway headers that name the leg, in ONE place — the spelling is the
 *  wire contract, so it must not be re-typed at each call site. */
const LEG_HEADER_API_BASE = 'x-litellm-model-api-base';
const LEG_HEADER_MODEL_ID = 'x-litellm-model-id';
const LEG_HEADER_MODEL_NAME = 'x-litellm-model-name';
/** Request header the proxy ECHOES back (`resolve_litellm_call_id`). Supplying
 *  it is what makes an attempt recoverable when we — not the provider — abort. */
export const LITELLM_CALL_ID_HEADER = 'x-litellm-call-id';

/** Case-insensitive header read that works for an axios response, a Headers
 *  object, and a plain object (tests, and gateways that do not send the
 *  header). A genuine key scan rather than a `toUpperCase()` probe: axios
 *  lowercases, but an error object or a hand-built response need not, and a
 *  silently-missed leg on exactly the failing rows is the bug being fixed. */
function readHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  let raw: unknown;
  if (typeof headers.get === 'function') {
    raw = headers.get(name); // Headers/axios AxiosHeaders
  } else if (typeof headers === 'object') {
    raw = headers[name];
    if (raw === undefined) {
      const lower = name.toLowerCase();
      const hit = Object.keys(headers).find((k) => k.toLowerCase() === lower);
      if (hit) raw = headers[hit];
    }
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * The leg a response says served it. Host-only for the api_base on purpose: the
 * path and query say nothing about WHICH deployment, and the full URL would
 * spend a third of the 240-char visible meta budget on a constant.
 *
 * The model-id fallback keeps MORE of the id than looks necessary (adversarial
 * review 2026-11-02, B5): `model_id` is an arbitrary operator-chosen string, not
 * a uuid — `Qwen3-Embedding-8B-agx` and `...-spark` share their first 12 chars,
 * so a 12-char prefix would report two different deployments as ONE leg on
 * precisely the provider_error path, where this header is the only one a failed
 * attempt gets. The truncation exists to bound the field, not to hide the answer.
 *
 * Returns `{}` when the response names nothing — a direct-to-provider call (no
 * gateway) is legitimately leg-less, and a caller abort has no response at all.
 */
export function legFromResponseHeaders(headers: any): RagAttemptLeg {
  const out: RagAttemptLeg = {};
  const callId = readHeader(headers, LITELLM_CALL_ID_HEADER);
  if (callId) out.callId = callId.slice(0, 64);
  const apiBase = readHeader(headers, LEG_HEADER_API_BASE);
  const modelId = readHeader(headers, LEG_HEADER_MODEL_ID);
  const modelName = readHeader(headers, LEG_HEADER_MODEL_NAME);
  if (apiBase) {
    try {
      out.leg = new URL(apiBase).host.slice(0, 64);
    } catch {
      out.leg = apiBase.slice(0, 64); // not a URL — report it rather than drop it
    }
  } else if (modelId) {
    // 48 chars: long enough that two real deployment ids cannot collide, short
    // enough to leave room for the outcome fields ahead of it in the meta.
    out.leg = `id:${modelId.slice(0, 48)}`;
  } else if (modelName) {
    out.leg = `n:${modelName.slice(0, 40)}`;
  }
  return out;
}

/**
 * Type WHY the attempt ended, so "which leg failed" and "who aborted" are two
 * different reads instead of one inference (ticket b5f4d5e2).
 *
 * Ordering is the whole judgement: a timeout WINS over a present response
 * because axios reports our own abort with no `response` at all, and a
 * provider's 504 has one — but a message containing "timeout" alongside a
 * response status is the provider saying so, which is `provider_error`.
 */
export function classifyAbortReason(err: any): RagAbortReason {
  const status = err?.response?.status;
  const message = String(err?.message ?? '');
  const timedOut = err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(message);
  if (timedOut && status === undefined) return 'caller_timeout';
  if (typeof status === 'number' && status >= 400) return 'provider_error';
  // A 2xx whose body/vector shape was rejected: never a transport fault.
  if (/dimensions|empty rerank results/i.test(message)) return 'parse_failure';
  if (timedOut) return 'provider_error'; // the provider answered AND said timeout
  if (err?.response) return 'provider_error';
  if (err?.code || /ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|TLS/i.test(message)) return 'network';
  return 'unknown';
}

/**
 * WHY TWO TIMEOUT FAMILIES (15 000 ms AND ~7 000–13 000 ms) — the split is
 * deliberate, not drift, and the ladder keeps it that way:
 *
 *  - **BUDGET-LESS callers get the seat budget.** `rerankTexts` with no
 *    `opts.timeoutMs` uses RERANK_HTTP_TIMEOUT_MS = 15 000: a caller with its
 *    own outer deadline (a background job, a coding-session lookup) can afford
 *    the full wait, so it gets the whole budget. These are the literal
 *    "timeout of 15000ms exceeded" rows — the majority (≈600 of 689/24 h).
 *  - **DEADLINE-BOUND callers pass their REMAINING budget.** The query-time
 *    search path must answer a user turn inside its own deadline, so
 *    unified-memory passes `remaining() - overhead`, floored at
 *    EMBED_MIN_TIMEOUT_MS (1 200 ms). That is where the non-round values come
 *    from (7 097 / 7 268 / 13 251 ms …): each is one caller's leftover
 *    milliseconds, so no two are alike. Nothing is "unified" here on purpose —
 *    a fixed number would either overrun the user's deadline or throw away
 *    budget the caller still has.
 *
 * What the incident DID expose is that both families could be spent entirely on
 * ONE dead rung. The ladder fixes that: `ladderRungBudgets` splits the caller's
 * single budget across the rungs (60/40 for two), so a hang on rung 1 still
 * leaves rung 2 a usable slice instead of the call dying on the first route.
 */

/** Classify a transport error so the metric says WHY, not just that it failed. */
export function classifyRagError(err: any): Pick<RagAttempt, 'errorKind' | 'status'> {
  const status = err?.response?.status;
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(err?.message ?? '')) {
    return { errorKind: 'timeout', status };
  }
  if (status === 401 || status === 403) return { errorKind: 'auth', status };
  if (typeof status === 'number' && status >= 400 && status < 500) return { errorKind: 'http_4xx', status };
  if (typeof status === 'number' && status >= 500) return { errorKind: 'http_5xx', status };
  if (/empty rerank results/i.test(err?.message ?? '')) return { errorKind: 'empty', status };
  if (/dimensions/i.test(err?.message ?? '')) return { errorKind: 'dims', status };
  return { errorKind: 'network', status };
}

/**
 * Emit one metric row per transport attempt. Fire-and-forget and never throws:
 * telemetry must not be able to fail a retrieval call.
 *
 * This is the counter the incident was missing. The old code logged a
 * once-per-process warn and nothing else, so "how many calls failed out of how
 * many made" was unanswerable — the 689 rows could not be turned into a rate.
 *
 * `proc` names the process that wrote the row (todo c0c0c52a). It goes FIRST
 * deliberately: loop_metrics has no host/process column, and the fleet
 * telemetry view truncates meta at 240 chars, so a key appended last would be
 * invisible on the very read that needs it. With it, "which build wrote this
 * row" is a one-query answer.
 *
 * The payload sizes (`chars` / `batchChars` / `batchCount`, ticket d59499f4)
 * follow the same rule and are HOISTED ahead of `errorKind`/`status`: a timeout
 * row with a long target label already lands at ~237 of the 240 visible chars,
 * so a size appended last would be missing from exactly the failing rows an
 * operator is sizing (adversarial review 2026-11-01, M3). The p50/p95 aggregate
 * reads the DB and is unaffected either way — this is about the visible sample.
 */
// ── rag_embed_call SUCCESS SAMPLING (goal 3f4df430, todo e4adf2ab, 2026-11-26) ──
// Measured 03:00Z (get_fleet_telemetry view 'metrics', kind rag_embed_call):
// 52,512 rows/24 h — 29,961 attempt rows + 22,551 call roll-ups — at 99.99 %
// ok (6 failures), all lane:dashscope bucket:store (the unified-memory
// store flow, ~26 calls/min). The successes are the churn; the failures are
// the signal: the 2026-11-01 per-attempt counting exists precisely so a call
// that lost 9 of 10 batches never hides behind one row, and sampling a
// FAILURE would betray that contract. So ok:true rows — attempts AND call
// roll-ups, both are success-churn — are 1-in-N sampled (the first success
// always lands so a cold process keeps one row; then every Nth); every
// ok:false row still lands untouched; a suppressed event still taps the OTLP
// counter (kind/value only — the tap never reads meta) so digby.loop_metric.*
// stays exact while the loop_metrics TABLE stops carrying the churn; the
// emitted row carries `sampledEvery` so a reader multiplies the
// sampled-success count, never guesses. rag_rerank_call is NOT sampled (its
// volume is the diagnostic tail, not the churn head). web_fetch_path and
// async_tool_calls_observe ARE now sampled too, per OBS-1 (2026-11-26,
// docs/FRAMEWORK_BACKLOG.md): the earlier deferral recorded here — "their
// rows feed live control-loop denominators" — was re-verified at source and
// found WRONG (the adaptive hedge's fleet-wide miss-rate window is REDIS-FED
// via mcp-search.ts refreshSharedDirectWindow, never a loop_metrics read;
// the observe kind has zero DB readers). web_fetch_path samples successes
// 1-in-10 with misses never sampled (web-fetch-path-metric.ts);
// async_tool_calls_observe samples uniformly 1-in-10, ratio-preserving
// (coding/async-tool-observe-metric.ts).
export const RAG_EMBED_METRIC_SAMPLE_EVERY = 20;
let ragEmbedMetricSampleEvery = RAG_EMBED_METRIC_SAMPLE_EVERY;
let ragEmbedMetricSuccessSeq = 0;
/** Test seam (the transport-ladder / payload suites pin full-fidelity row
 *  shapes): set 1 to record every success row exactly as before sampling. */
export function __setRagEmbedMetricSampleEveryForTest(n: number): void {
  ragEmbedMetricSampleEvery = Math.max(1, Math.floor(n) || 1);
  ragEmbedMetricSuccessSeq = 0;
}

function recordRagTransport(kind: 'rag_rerank_call' | 'rag_embed_call', attempt: RagAttempt, extra?: Record<string, unknown>): void {
  // SUCCESS SAMPLING (see the block above): only ok:true rag_embed_call rows.
  const sampledEmbedSuccess = kind === 'rag_embed_call' && attempt.ok === true && ragEmbedMetricSampleEvery > 1;
  if (sampledEmbedSuccess) {
    ragEmbedMetricSuccessSeq += 1;
    if (ragEmbedMetricSuccessSeq % ragEmbedMetricSampleEvery !== 1) {
      // The suppressed event still taps the OTLP counter so the
      // digby.loop_metric.* counts stay exact while the table does not carry
      // the churn row.
      void import('../../utils/telemetry/telemetry')
        .then((t) => t.tapLoopMetric({ kind, value: attempt.ms }))
        .catch(() => { /* telemetry is best-effort by contract */ });
      return;
    }
  }
  // Pull the size keys out of `extra` so they can be placed high in the object.
  const { chars, batchChars, batchCount, gwless, ...rest } = (extra ?? {}) as Record<string, unknown>;
  // Everything the ordered block below already emits. Whatever remains is a
  // caller-specific field (batchAttempts/batchFailures on the call roll-up, …)
  // and it MUST still reach the row — an explicit allow-list here silently
  // dropped `batchFailures` once, which is the per-call counter the row exists to
  // carry (re-verified by rag.transport-ladder's roll-up assertion).
  const KNOWN_IN_REST = ['unit', 'op', 'lane', 'batch', 'retried'] as const;
  const residual: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (!(KNOWN_IN_REST as readonly string[]).includes(k) && v !== undefined) residual[k] = v;
  }
  void import('./platform/loop-metrics.service')
    .then(({ recordLoopMetric }) => recordLoopMetric({
      kind,
      value: attempt.ms,
      meta: {
        // ORDER IS LOAD-BEARING (adversarial review 2026-11-02, B2). The fleet
        // telemetry view TRUNCATES this object's rendered form at 240 chars, so
        // every field that must survive for a consumer to read the row has to
        // sit ahead of the tail. `unit` is the worst offender: it exists ONLY
        // here (the rag path never sets the DB column), and a failing attempt
        // row is 36 chars longer than a success because of `callId` — put the
        // caller id high and the failing rows lose `unit`, which is exactly the
        // population the ticket is about. So: identity and outcome first, the
        // long correlator LAST.
        proc: processTag(),
        target: attempt.spec,
        // Write-time ATTRIBUTION (goal 4e432dff). `bucket` names the flow that
        // attempted the call; it sits beside `unit` because the probe's whole
        // question — "how many failure rows cannot say who they were?" — is
        // answered by reading these two keys on the failing population. Both
        // are short (a closed enum, a bool) and both must survive the 240-char
        // meta truncation on exactly the long failure rows, hence this high.
        ...(rest.bucket !== undefined ? { bucket: rest.bucket } : {}),
        // THE POSITIVE GATEWAY FACT (goal 4e432dff, supervisor ruling
        // 2026-11-04) — `direct` only from the transport that owns the
        // DashScope URL literal. Two chars of key, placed HIGH because the
        // attribution rule reads it on precisely the long failure rows that
        // lose their tail to the 240-char truncation.
        ...(gwless !== undefined ? { gwless } : {}),
        ...(rest.unit !== undefined ? { unit: rest.unit } : {}),
        ...(attempt.leg !== undefined ? { leg: attempt.leg } : {}),
        ...(attempt.abort !== undefined ? { abort: attempt.abort } : {}),
        ok: attempt.ok,
        ...(sampledEmbedSuccess ? { sampledEvery: ragEmbedMetricSampleEvery } : {}),
        ms: attempt.ms,
        ...(attempt.docCount !== undefined ? { docs: attempt.docCount } : {}),
        ...(attempt.docChars !== undefined ? { chars: attempt.docChars } : {}),
        ...(chars !== undefined ? { chars } : {}),
        ...(batchChars !== undefined ? { batchChars } : {}),
        ...(batchCount !== undefined ? { batchCount } : {}),
        errorKind: attempt.errorKind,
        status: attempt.status,
        ...(rest.op !== undefined ? { op: rest.op } : {}),
        ...(rest.lane !== undefined ? { lane: rest.lane } : {}),
        ...(rest.batch !== undefined ? { batch: rest.batch } : {}),
        ...(rest.retried !== undefined ? { retried: rest.retried } : {}),
        ...residual,
        // LAST on purpose: the join key a CALLER-side abort needs (with no
        // response there is no leg header, and this id is the only way back to
        // the gateway's row for the request we gave up on) — but it is 36 chars
        // that only the rows which HAVE no leg need, so it goes behind
        // everything a reader must see on every row.
        ...(attempt.callId !== undefined ? { callId: attempt.callId } : {}),
        ...(attempt.callIdEcho !== undefined ? { callIdEcho: attempt.callIdEcho } : {}),
      },
    }))
    .catch(() => { /* telemetry is best-effort by contract */ });
}

/** Minimum time worth spending on a single rung (below this, fail fast). */
const RAG_MIN_ATTEMPT_MS = 1_500;

/** A CALLER DEADLINE this tight cannot outwait the sovereign gate's 4.0 s
 *  slot-wait (WAIT_SLOT_S) — an abort at it says NOTHING about the rung's
 *  health. Cycle #4 gate evidence (2026-12-29): 1,200/2,000 ms interactive
 *  caller deadlines were being counted as rungHealth strikes and latched a
 *  healthy rung. At or below this budget a caller_timeout is a caller-budget
 *  SKIP (no noteRungOutcome strike, no latch). */
export const RERANK_CALLER_BUDGET_SKIP_MS = 2_500;

export function rerankAbortIsCallerBudgetSkip(budgetMs: number, err: any): boolean {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > RERANK_CALLER_BUDGET_SKIP_MS) return false;
  return classifyAbortReason(err) === 'caller_timeout';
}

/** The sovereign gate's slot-wait (WAIT_SLOT_S = 4.0 s). A caller whose
 *  ENTIRE budget is at or below it can
 *  never outwait a QUEUED gate — the gate either grants a slot or answers
 *  429 at WAIT_SLOT_S — so its caller_timeout says nothing about the rung's
 *  health either. Measured 2026-12-30 23:07Z: caller_timeout rows at
 *  3,501/3,502 ms = USER_FACTS_RERANK_TIMEOUT_MS (user-facts.service.ts:209)
 *  — Cycle #5 raised that budget from 2,000 to 3,500 ms, i.e. ABOVE the
 *  2,500 ms skip threshold, so those aborts were counted as rungHealth
 *  strikes (noteRungOutcome(false)) again — the latch-a-healthy-rung class
 *  the Cycle #4 skip rule exists to prevent.
 *
 *  This threshold is used ONLY for the strike decision; the pre-flight clean
 *  skip stays at RERANK_CALLER_BUDGET_SKIP_MS (2,500 ms), because a 3,500 ms
 *  budget CAN still get an answer from an idle gate (measured success p50
 *  ~2.0 s; 7 of 38 post-wave ok rows took 3.5–5.1 s). */
export const RERANK_CALLER_GATE_WAIT_SKIP_MS = 4_000;

/** True when a caller_timeout fired at a budget that cannot outwait the
 *  gate's WAIT_SLOT_S 4.0 s slot-wait — a skip for rungHealth accounting
 *  (no noteRungOutcome strike, no latch) without pre-flight skipping the call. */
export function rerankAbortCannotOutwaitGate(budgetMs: number, err: any): boolean {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > RERANK_CALLER_GATE_WAIT_SKIP_MS) return false;
  return classifyAbortReason(err) === 'caller_timeout';
}
/**
 * Split a caller's budget across the ladder so the rungs SHARE it rather than
 * each consuming the whole thing (two rungs × 15 s would triple a 15 s budget).
 * Rung 1 gets the larger share because it is normally the fast path.
 */
export function ladderRungBudgets(budgetMs: number, rungs: number): number[] {
  if (rungs <= 0) return [];
  const total = Math.max(1, Math.floor(budgetMs));
  if (rungs === 1) return [total];
  // Hand out proportional shares that SUM to the budget exactly, so a rung can
  // never get more than the caller granted (adversarial review 2026-11-01,
  // should-fix 3: the old floor raised a 1200ms caller to 1500ms and a 1000ms
  // caller to 3000ms). Rung 1 takes the larger share. Full milliseconds are
  // always granted — the minimum is 1ms, never a floor the caller cannot pay.
  const first = Math.min(total - (rungs - 1), Math.max(1, Math.round(total * (rungs === 2 ? 0.6 : 0.5))));
  const remaining = total - first;
  const base = Math.floor(remaining / (rungs - 1));
  const spare = remaining - base * (rungs - 1);
  return [first, ...Array.from({ length: rungs - 1 }, (_, i) => base + (i < spare ? 1 : 0))];
}

const dashscopeRerankTarget = (): RagTarget | null => {
  const dsKey = activeDashscopeKey();
  return dsKey
    ? { url: DASHSCOPE_RERANK_URL, model: DASHSCOPE_RERANK_MODEL, apiKey: dsKey, spec: `dashscope:${DASHSCOPE_RERANK_MODEL}`, matryoshka: false }
    : null;
};

/**
 * True when SOME reranker can run: the instance's `rerank` role override, or
 * the built-in DashScope reranker. Gates the retrieval rerank passes so an
 * Edge box with a custom reranker (and no DASHSCOPE_API_KEY) still reranks.
 */
async function rerankAvailable(): Promise<boolean> {
  if (activeDashscopeKey()) return true;
  return !!(await roleEndpointTarget('rerank', '/rerank'));
}

/** A rung that failed this many times IN A ROW is latched out. */
export const RERANK_RUNG_FAIL_THRESHOLD = 3;
/** LONG latch — HARD failures ONLY (401/403/404 or an unusable 2xx body). The
 *  seat cannot heal by retrying: an operator has to fix the seat/auth first.
 *  Kept well above one caller's budget so the probe is a small fraction of calls. */
export const RERANK_RUNG_COOLDOWN_MS = 10 * 60 * 1000;
/**
 * SHORT latch for TRANSIENT failures (429 / 5xx / timeout / network) — the
 * 2026-12-29 rerank gateway outage: a 10-minute blackout after three
 * gate slot-wait 429s kept the SOLE custom rerank rung dark for 600 s at a time
 * while the upstream recovered within seconds. After this window the rung is
 * HALF-OPEN: ONE caller probes it (single-flight), the rest keep short-
 * circuiting at 0 ms, and a probe success heals the rung immediately.
 */
export const RERANK_RUNG_TRANSIENT_COOLDOWN_MS = 20 * 1000;
/** A half-open probe claim whose outcome never landed (aborted request, killed
 *  process section) is stale after this and another caller may take it over. */
export const RERANK_RUNG_PROBE_STALE_MS = 30 * 1000;

interface RungHealth {
  /** consecutive failures since the last success */
  fails: number;
  /** latched-until timestamp (0 = not latched; failures still accumulating) */
  cooldownUntil: number;
  /** true when the current cooldown is the LONG latch (hard failure) */
  hard?: boolean;
  /** half-open probe claim: one caller is currently probing this rung */
  probing?: boolean;
  probeStartedAt?: number;
}

/** spec → rung health. Process-local on purpose: it is a cost guard, not
 *  shared state — a restart simply re-probes. */
const rungHealth = new Map<string, RungHealth>();

function rungProbeStale(h: RungHealth, now: number): boolean {
  return h.probeStartedAt !== undefined && now - h.probeStartedAt >= RERANK_RUNG_PROBE_STALE_MS;
}

/** Is this rung currently latched out of the ladder (cooling down or being probed)? */
export function rungLatched(spec: string, now: number = Date.now()): boolean {
  const h = rungHealth.get(spec);
  if (!h) return false;
  if (h.cooldownUntil > now) return true;
  return !!h.probing && !rungProbeStale(h, now);
}

/**
 * HARD failures never heal by retrying — the seat is unreachable by auth/config
 * (401/403/404, other non-429 4xx shape rejections) or answered a 2xx with an
 * unusable body (empty results / wrong dims). ONLY these keep the long latch;
 * everything transient (429, 5xx, timeout, network) gets the short half-open
 * cooldown instead.
 */
export function isHardRerankFailure(err: any): boolean {
  const kind = classifyRagError(err);
  if (kind.errorKind === 'timeout' || kind.errorKind === 'network') return false;
  if (kind.errorKind === 'auth') return true;
  if (kind.errorKind === 'http_4xx') return kind.status !== 429; // 429 = slot-wait, transient
  if (kind.errorKind === 'http_5xx') return false;
  return true; // 'empty' | 'dims' → contract / misconfig
}

/**
 * May THIS call use the rung? Claims the HALF-OPEN probe slot when a short
 * cooldown has just elapsed. Synchronous read-modify-write with NO await in
 * between, so two concurrent callers can never both claim the probe (single-
 * flight — recovery cannot stampede the gate).
 */
export function claimRungForCall(spec: string, now: number = Date.now()): boolean {
  const h = rungHealth.get(spec);
  if (!h) return true;                              // healthy: no failure state
  if (h.probing) {
    if (!rungProbeStale(h, now)) return false;      // another caller is probing
    h.probeStartedAt = now;                         // take over a stale claim
    rungHealth.set(spec, h);
    return true;
  }
  if (h.cooldownUntil === 0) return true;           // under threshold — still live
  if (h.cooldownUntil > now) return false;          // still cooling down
  // HALF-OPEN: the short cooldown just elapsed — THIS caller is the single probe.
  h.probing = true;
  h.probeStartedAt = now;
  rungHealth.set(spec, h);
  return true;
}

/** Record how a rung performed; consecutive failures latch it out. */
function noteRungOutcome(spec: string, ok: boolean, soleRung = false, err?: any): void {
  if (ok) {
    rungHealth.delete(spec);
    return;
  }
  const now = Date.now();
  const h: RungHealth = rungHealth.get(spec) ?? { fails: 0, cooldownUntil: 0 };
  const wasProbe = !!h.probing;
  h.probing = false;
  h.probeStartedAt = undefined;
  h.fails += 1;
  const hard = isHardRerankFailure(err);
  // A failed HALF-OPEN probe re-latches on THIS failure (no fresh 3-failure
  // run); otherwise the consecutive-failure threshold governs as before.
  if (wasProbe || h.fails >= RERANK_RUNG_FAIL_THRESHOLD) {
    const cooldownMs = hard ? RERANK_RUNG_COOLDOWN_MS : RERANK_RUNG_TRANSIENT_COOLDOWN_MS;
    h.cooldownUntil = now + cooldownMs;
    h.hard = hard;
    h.fails = 0;
    // INFO, not warn (verify 2026-11-01): the failure that caused the latch is
    // ALREADY emitted as a warn by the pinned logClass:'external' catch in
    // rerankTexts (the rag.family-5ae52ca3 contract asserts exactly one warn
    // per degraded call). A second warn here would double-count the same fault
    // in the log-signal sweep, and a latch is a cost guard — an expected,
    // self-healing action — not a new degradation to file.
    const tail = soleRung
      ? 'caller keeps its own order until cooldown expires'
      : 'rung 1 serves until then';
    const what = hard
      ? `latched out for ${Math.round(RERANK_RUNG_COOLDOWN_MS / 1000)}s (hard failure)`
      : `half-open after ${Math.round(RERANK_RUNG_TRANSIENT_COOLDOWN_MS / 1000)}s (transient failure)`;
    logger.info(`rag: rerank rung "${spec}" ${what} — ${tail}`);
  }
  rungHealth.set(spec, h);
}

/** Test seam: forget every latch. */
export function __resetRungHealthForTests(): void {
  rungHealth.clear();
}

/**
 * Rerank request-shape caps — the 2026-12-29 rerank gateway 429/503
 * incident.
 *
 * MEASURED (2026-12-29T16:12Z): rag_rerank_call 4 h = 780
 * rows / 19 ok (2.4 %); 114 provider_error — 429 rows cluster at 4,035–4,089 ms
 * (the sovereign gate's WAIT_SLOT_S = 4.0 s slot-wait expiry, Retry-After: 2)
 * and 503 rows at 5.5–14.7 s (its upstream timeout after failover) — 66
 * caller_timeout, and 600 zero-ms `latched` rows (the sole rung dark 10 min at
 * a time). 24 h outcomes: 100 % ok through 01:00Z, then 0–15 %/h from 02:00Z.
 *
 * WHY THE CALLER IS THE LEVER: postRerank sent the WHOLE candidate pool as one
 * `documents` array — rag's merged pool reaches ~60 chunks x up to 2,400 chars
 * (~144 KB) and unified-memory sends 12–24 full rows. A rerank is a
 * cross-encoder pass, so its cost grows with documents × tokens; a request that
 * big outlives the gate's upstream timeout (503) while holding one of its two
 * slots, and every concurrent caller behind it burns the 4 s slot wait (429).
 * Bounding what leaves the process to a fused-order HEAD slice — <= 12
 * documents, <= 6,000 cumulative chars, <= 1,200 chars/doc — makes each request
 * fit the gate budget, and because the slice is a prefix the provider's indexes
 * still map 1:1 onto the caller's array (no re-mapping, no dropped middle).
 *
 * CYCLE #5 (2026-12-30): the query was NEVER bounded. A long query (a pasted
 * document / workspace prompt, 1–4 KB) rode ON TOP of the document budget and
 * pushed an otherwise "bounded" POST back over 4 KB — the cross-encoder cost is
 * documents × tokens INCLUDING the query. Bound the query too, and size the
 * COMPLETE serialized JSON POST under 3.2 KB: query <= 600 bytes, documents <= 6
 * docs and <= 2,400 bytes (JSON-escaped UTF-8 — multibyte text counts its real
 * wire bytes, not JS chars).
 */
export const RERANK_DOC_MAX_CHARS = 1_200;
/** Cycle #4 gate evidence (2026-12-29 23:21–23:27Z): outbound /v1/rerank POSTs of
 *  7,715–8,177 bytes timed out on BOTH provider nodes. Cycle #5
 *  audit (2026-12-30): the query cost was missing from that budget — see above.
 *  <= 6 documents and <= 2,400 JSON-escaped bytes of documents, with the query
 *  bounded separately, so the complete POST stays under RERANK_POST_MAX_BYTES. */
export const RERANK_QUERY_MAX_CHARS = 600;
export const RERANK_BATCH_MAX_DOCS = 6;
export const RERANK_BATCH_MAX_CHARS = 2_400;
/** Hard ceiling for the COMPLETE serialized /v1/rerank POST body (model + query
 *  + documents + envelope), in UTF-8 bytes — measured 3-conc 2×3,200-doc
 *  reranks took 3.17–3.91 s and >= 7.7 KB bodies timed out on both gate nodes. */
export const RERANK_POST_MAX_BYTES = 3_200;

/** UTF-8 byte length of `s` as it appears INSIDE a JSON string literal (the
 *  surrounding quotes excluded; escapes and multibyte code points counted as the
 *  wire sees them). Byte-accurate payload accounting, not JS `.length`. */
export function rerankJsonStringBytes(s: string): number {
  return Buffer.byteLength(JSON.stringify(typeof s === 'string' ? s : String(s ?? '')), 'utf8') - 2;
}

/** Truncate `s` so its JSON-escaped UTF-8 bytes fit `maxBytes` (code-point safe:
 *  never splits a surrogate pair). */
export function sliceRerankStringToBytes(s: string, maxBytes: number): string {
  const raw = typeof s === 'string' ? s : String(s ?? '');
  if (rerankJsonStringBytes(raw) <= maxBytes) return raw;
  let out = '';
  let used = 0;
  for (const cp of raw) {
    const b = rerankJsonStringBytes(cp);
    if (used + b > maxBytes) break;
    out += cp;
    used += b;
  }
  return out;
}

/** Bound the rerank QUERY: <= RERANK_QUERY_MAX_CHARS code points AND <= the same
 *  budget in JSON-escaped UTF-8 bytes. A short query passes through untouched. */
export function prepareRerankQuery(query: string): string {
  const raw = typeof query === 'string' ? query : String(query ?? '');
  let capped = raw;
  if (Array.from(raw).length > RERANK_QUERY_MAX_CHARS) {
    capped = Array.from(raw).slice(0, RERANK_QUERY_MAX_CHARS).join('');
  }
  return sliceRerankStringToBytes(capped, RERANK_QUERY_MAX_CHARS);
}

/**
 * Shape the outbound rerank `documents` array. Keeps the FUSED-ORDER HEAD (the
 * callers pass candidates in RRF/cosine order, so the head is the best prefix),
 * truncates each document to RERANK_DOC_MAX_CHARS (chars AND JSON-escaped
 * bytes), and stops at the document / cumulative cap (chars AND JSON-escaped
 * bytes). The first document always travels (truncated), so a single oversized
 * document is never dropped to an empty payload.
 */
export function prepareRerankDocuments(
  texts: string[],
  maxDocs: number = RERANK_BATCH_MAX_DOCS,
  maxChars: number = RERANK_BATCH_MAX_CHARS,
  docMaxChars: number = RERANK_DOC_MAX_CHARS,
): string[] {
  const out: string[] = [];
  let chars = 0;
  let bytes = 0;
  for (const t of texts) {
    if (out.length >= maxDocs) break;
    const raw = typeof t === 'string' ? t : String(t ?? '');
    const capped = raw.length > docMaxChars ? raw.slice(0, docMaxChars) : raw;
    const doc = sliceRerankStringToBytes(capped, docMaxChars);
    const docBytes = rerankJsonStringBytes(doc);
    if (out.length > 0 && (chars + doc.length > maxChars || bytes + docBytes > maxChars)) break;
    out.push(doc);
    chars += doc.length;
    bytes += docBytes;
  }
  return out;
}

/** Byte length of the COMPLETE serialized /v1/rerank POST body for one target. */
export function rerankPostBodyBytes(model: string, query: string, documents: string[], topN: number): number {
  return Buffer.byteLength(
    JSON.stringify({ model, query, documents, top_n: topN, return_documents: false }),
    'utf8',
  );
}

/** Drop TRAILING documents until the complete POST body fits
 *  RERANK_POST_MAX_BYTES for THIS target's model name; the first document always
 *  stays, and the slice stays a prefix so provider indexes still map 1:1. */
export function boundRerankPayloadForTarget(model: string, query: string, documents: string[], topN: number): string[] {
  if (documents.length <= 1) return documents;
  let docs = documents;
  while (docs.length > 1 && rerankPostBodyBytes(model, query, docs, Math.min(topN, docs.length)) > RERANK_POST_MAX_BYTES) {
    docs = docs.slice(0, docs.length - 1);
  }
  return docs;
}

/** 429 retry policy for the rerank gate — ONE bounded retry, never a ladder. */
export const RERANK_429_RETRY_MAX = 1;
/** Cooldown after a 503 (the gate already spent its upstream-failover budget). */
export const RERANK_BACKPRESSURE_503_MS = 1_500;
/** Ceiling on an honoured Retry-After header. */
export const RERANK_BACKPRESSURE_RETRY_AFTER_MAX_MS = 10_000;
/** Full-range jitter added to a 429/503 wait (only ADDS time, never undercuts
 *  Retry-After) so concurrent callers stop re-entering the gate in lockstep —
 *  the embed lane's 2026-12-29 lesson (EMBED_429_BACKOFF_JITTER_MS). */
export const RERANK_BACKPRESSURE_JITTER_MS = 400;
const RERANK_BACKPRESSURE_DEFAULT_429_MS = 2_000;

/** Process-wide rerank backpressure (caller-side): after a 429/503 the gate's
 *  queue is saturated, so the next rerank call in this process short-circuits
 *  (0 ms, `errorKind:'backpressure'`) instead of piling into the same 4 s
 *  slot-wait queue. Seconds, not the 10-minute rung latch — a cost guard. */
let rerankBackpressureUntil = 0;
let rerankSleepHook: ((ms: number) => Promise<void>) | null = null;
let rerankRandomHook: (() => number) | null = null;

export function noteRerankBackpressure(waitMs: number, now: number = Date.now()): void {
  rerankBackpressureUntil = Math.max(rerankBackpressureUntil, now + Math.max(0, waitMs));
}
export function rerankBackpressureRemainingMs(now: number = Date.now()): number {
  return Math.max(0, rerankBackpressureUntil - now);
}
/** Test seams. */
export function __resetRerankBackpressureForTests(): void {
  rerankBackpressureUntil = 0;
}
export function __setRerankBackpressureTestHooks(hooks: { sleep?: (ms: number) => Promise<void>; random?: () => number } | null): void {
  rerankSleepHook = hooks?.sleep ?? null;
  rerankRandomHook = hooks?.random ?? null;
}
function rerankSleep(ms: number): Promise<void> {
  return (rerankSleepHook ?? ((w: number) => new Promise<void>(r => setTimeout(r, w))))(ms);
}
function rerankRetryAfterMs(headers: any): number {
  const raw = readHeader(headers, 'retry-after');
  if (!raw) return 0;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, RERANK_BACKPRESSURE_RETRY_AFTER_MAX_MS);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - Date.now()), RERANK_BACKPRESSURE_RETRY_AFTER_MAX_MS) : 0;
}
/** How long callers should stay off the rerank gate after THIS failure (0 = none). */
export function rerankBackpressureWaitMs(err: any): number {
  const status = err?.response?.status;
  if (status !== 429 && status !== 503) return 0;
  const base = status === 429
    ? (rerankRetryAfterMs(err?.response?.headers) || RERANK_BACKPRESSURE_DEFAULT_429_MS)
    : RERANK_BACKPRESSURE_503_MS;
  const rand = Math.max(0, Math.min(1, (rerankRandomHook ?? Math.random)()));
  return base + Math.floor(rand * RERANK_BACKPRESSURE_JITTER_MS);
}


/**
 * The rerank ladder, IN MEASURED COST ORDER — built-in DashScope FIRST, the
 * instance's `rerank` role override SECOND.
 *
 * WHY THE ORDER FLIPPED (goal 79284e7f, 2026-11-01). The old ladder put the
 * custom rung first, and the measured cost was a dead attempt on EVERY call:
 * over a 24 h prod sample of `rag_rerank_call` rows the llm-cql rung logged
 * 39 timeouts against 3 successes (4 064–9 004 ms — the 9 002 ms rows are
 * exactly the 60 % rung share of a 15 s budget), while DashScope answered
 * 867–1 854 ms in the same rows. So each rerank paid ~4–9 s of dead latency
 * before reaching the rung that actually serves it — a 5–10× cost for zero
 * ranking benefit on the normal path. A direct DashScope probe returned HTTP
 * 200 in 857 ms, and the workload is 83 calls/day, so there is no rate-ceiling
 * argument for keeping the custom rung in front.
 *
 * DROP vs DEMOTE: llm-cql was NOT dropped. In the two calls where DashScope
 * itself failed (15:33:29Z, 1 507/1 573 ms) llm-cql failed too, so it rescues
 * nothing today — but a rung 2 that costs ZERO on the normal path (rung 1
 * serves, rung 2 is never asked) and can only help during a DashScope outage
 * is worth keeping, and it keeps the admin's `rerank` seat meaningful. The
 * DECISION is therefore: demote, do not delete.
 *
 * Rerank is ORDER-ONLY — a different reranker changes ranking, never stored
 * data — so rotating it is always safe (unlike embeddings, see embedTexts).
 */
async function rerankLadderWithState(): Promise<{ targets: RagTarget[]; soleLatchedSpec?: string; totalConfigured: number; forcedFallback?: boolean }> {
  const ladder: RagTarget[] = [];
  const ds = dashscopeRerankTarget();
  if (ds) ladder.push(ds);
  try {
    const custom = await roleEndpointTarget('rerank', '/rerank');
    if (custom && !ladder.some(t => t.url === custom.url && t.model === custom.model)) {
      ladder.push({ url: custom.url, model: custom.model, apiKey: custom.apiKey, spec: custom.spec });
    }
  } catch (err: any) {
    // A broken rerank role must not disable a working DashScope rung — but it
    // must not vanish either (adversarial review 2026-11-01, should-fix 4):
    // this catch used to swallow the error, removing the only diagnostic for a
    // role whose config cannot be read.
    logger.warn(`rag: rerank role unusable (${err?.message ?? err}) — using the remaining rung(s)`);
  }
  const live = ladder.filter(t => !rungLatched(t.spec));
  if (live.length) return { targets: live, totalConfigured: ladder.length };
  // Single-rung cooldown (self-hosted / single-provider instances): when the
  // SOLE configured reranker is actively latched inside its cooldown window
  // after consecutive failures, short-circuit immediately (0ms) so every
  // memory search does not stall for the full 15s timeout. Once the cooldown
  // expires rungLatched() flips back to false and the next call becomes the
  // single HALF-OPEN probe. Multi-rung ladders keep probing rung 1.
  if (ladder.length === 1) return { targets: [], soleLatchedSpec: ladder[0].spec, totalConfigured: 1 };
  return { targets: ladder.slice(0, 1), totalConfigured: ladder.length, forcedFallback: true };
}

/**
 * ONE Cohere-style rerank POST against a resolved target. Throws on failure.
 */
async function postRerankTo(target: RagTarget, query: string, documents: string[], topN: number, timeoutMs: number, callId: string): Promise<{ results: any[]; headers: any }> {
  const response = await axios.post(
    target.url,
    { model: target.model, query, documents, top_n: topN, return_documents: false },
    { headers: providerAuthHeaders(target.apiKey, target.url, { 'Content-Type': 'application/json', [LITELLM_CALL_ID_HEADER]: callId }), timeout: timeoutMs }
  );
  // Flat (Cohere/OpenAI-style) shape: { results: [{ index, relevance_score }] }
  const results = response.data?.results ?? [];
  // A 2xx with an EMPTY result set is a PARSE failure, not a transport one
  // (ticket b5f4d5e2): the provider answered, so the leg is known and the bug is
  // in the body contract. Tag it so classifyAbortReason can type it as such.
  if (!Array.isArray(results) || results.length === 0) {
    const err: any = new Error('empty rerank results');
    err.response = response;
    throw err;
  }
  return { results, headers: response?.headers };
}

/**
 * Rotate the rerank ladder until a rung answers. Returns the results plus the
 * attempts made (for telemetry). Throws only when EVERY rung failed — so a
 * caller's "keep my own order" fallback now means the whole ladder is down,
 * not that one dead route was asked once.
 */
async function postRerank(
  query: string, documents: string[], topN: number, budgetMs: number = RERANK_HTTP_TIMEOUT_MS,
  attempts?: RagAttempt[],
): Promise<any[] | null> {
  const { targets: ladder, soleLatchedSpec, totalConfigured, forcedFallback } = await rerankLadderWithState();
  if (soleLatchedSpec) {
    attempts?.push({ spec: soleLatchedSpec, ok: false, ms: 0, errorKind: 'latched' });
    return null;
  }
  if (!ladder.length) throw new Error('no reranker configured (DASHSCOPE_API_KEY unset, no rerank role override)');
  // Caller-side backpressure (2026-12-29 rerankTexts 429/503 incident): a recent
  // 429/503 means the shared sovereign gate's queue is saturated — answer "no
  // rerank" at 0 ms (the caller keeps its own order) instead of piling another
  // request into the same 4 s slot-wait queue. Short-lived (seconds), unlike
  // the 10-minute rung latch above.
  if (rerankBackpressureRemainingMs() > 0) {
    attempts?.push({ spec: ladder[0].spec, ok: false, ms: 0, errorKind: 'backpressure' });
    return null;
  }
  // Shape the payload ONCE for the whole ladder (see prepareRerankDocuments /
  // prepareRerankQuery): BOTH the query and the documents are bounded, and the
  // slice stays a prefix so provider indexes still map 1:1 onto the caller's
  // array. The per-target byte bound below accounts for the model name too.
  const preparedQuery = prepareRerankQuery(query);
  const basePayload = prepareRerankDocuments(documents);
  const budgets = ladderRungBudgets(budgetMs, ladder.length);
  let lastErr: any;
  let attempted = 0;
  let admissionSkipped = false;
  for (let i = 0; i < ladder.length; i++) {
    const target = ladder[i];
    // HALF-OPEN single-flight (2026-12-29): a rung whose SHORT transient
    // cooldown just elapsed is usable by ONE caller — the probe. Concurrent
    // callers skip it (they still see it latched via rungLatched) instead of
    // stampeding the recovering gate; the legacy multi-rung last-resort rung 1
    // is exempt because it is only reached when every rung is latched.
    if (!(forcedFallback && i === 0) && !claimRungForCall(target.spec)) continue;
    attempted += 1;
    const rungStart = Date.now();
    const rungBudget = budgets[i];
    // Per-rung byte-accurate bound: the COMPLETE JSON POST (query + documents +
    // this target's model + envelope) stays under RERANK_POST_MAX_BYTES.
    const payload = boundRerankPayloadForTarget(target.model, preparedQuery, basePayload, Math.min(topN, basePayload.length));
    const docCount = payload.length;
    const docChars = payload.reduce((n, d) => n + d.length, 0);
    const effectiveTopN = Math.min(topN, payload.length);
    let rateLimitAttempts = 0;
    for (;;) {
      // Per-RUNG call id (ticket b5f4d5e2): same join key as the embed lane, so a
      // rung we aborted is still recoverable from the gateway's own log.
      const callId = randomUUID();
      const t0 = Date.now();
      const remainingMs = Math.max(1, rungBudget - (t0 - rungStart));
      // PROCESS-WIDE OUTBOUND RERANK ADMISSION (G4 capacity lever, 2026-12-31):
      // the gate has 2 rerank slots (one rerank-only node 1 slot + a shared node
      // rerank cap 1 after embed_reserved=1) and a burst of 4-6 concurrent calls
      // from this process is what expires its WAIT_SLOT_S 4.0 s slot wait (gate
      // 429 at p50 4,037 ms). Queue the burst LOCALLY - FIFO, bounded by this
      // rung's budget - and dispatch as slots free instead of piling tickets
      // into the gate's 4 s window (and re-entering 2 s later on the 429
      // retry). A wait that would leave less than RAG_MIN_ATTEMPT_MS for the
      // request itself never sends: clean 0 ms caller-budget skip, never a rung
      // strike.
      const admitDeadline = t0 + Math.max(0, remainingMs - RAG_MIN_ATTEMPT_MS);
      const admitted = await acquireRerankOutboundSlot(admitDeadline);
      if (!admitted) {
        attempts?.push({ spec: target.spec, ok: false, ms: 0, docCount, docChars, errorKind: 'caller_budget_skip' });
        admissionSkipped = true;
        break;
      }
      let rungCall: { results: any; headers: any } | undefined;
      let rungErr: any;
      try {
        // Recompute after the local wait so the HTTP timeout honours the rung
        // budget (the wait already consumed part of it).
        const postBudgetMs = Math.max(1, rungBudget - (Date.now() - rungStart));
        rungCall = await postRerankTo(target, preparedQuery, payload, effectiveTopN, postBudgetMs, callId);
      } catch (err: any) {
        rungErr = err;
      } finally {
        // Release BEFORE the 429 Retry-After sleep below: a retrying call must
        // not hold an admission slot while it waits.
        releaseRerankOutboundSlot();
      }
      if (!rungErr && rungCall) {
        const { results, headers } = rungCall;
        noteRungOutcome(target.spec, true, totalConfigured === 1);
        attempts?.push({ spec: target.spec, ok: true, ms: Date.now() - t0, docCount, docChars, ...attemptLeg(headers, callId) });
        return results;
      }
      {
        const err = rungErr;
        lastErr = err;
        // CALLER-BUDGET SKIP (Cycle #4, 2026-12-29): a caller whose deadline is
        // <= RERANK_CALLER_BUDGET_SKIP_MS aborts before the gate's 4.0 s
        // slot-wait can answer — record the attempt but do NOT strike the rung
        // (a tight interactive reader must never latch a healthy rung). Cycle #6
        // (2026-12-30): any budget that cannot outwait WAIT_SLOT_S (4.0 s) is
        // the same class — a caller_timeout there (e.g. the 3,500 ms
        // USER_FACTS budget) is a skip, never a strike.
        const callerBudgetSkip = rerankAbortIsCallerBudgetSkip(budgetMs, err)
          || rerankAbortCannotOutwaitGate(budgetMs, err);
        if (!callerBudgetSkip) noteRungOutcome(target.spec, false, totalConfigured === 1, err);
        const kind = classifyRagError(err);
        // `leg` comes from the error's OWN response headers when the rung answered
        // (a 5xx/empty body still names its deployment); absent on a caller abort.
        attempts?.push({ spec: target.spec, ok: false, ms: Date.now() - t0, docCount, docChars, ...kind, ...attemptLeg(err?.response?.headers, callId), abort: classifyAbortReason(err) });
        // 429/503 backpressure: remember how long the gate asked us to stay away
        // (Retry-After honoured within the ceiling, + jitter) so every other
        // rerank call in this process short-circuits instead of queueing.
        const waitMs = rerankBackpressureWaitMs(err);
        if (waitMs > 0) noteRerankBackpressure(waitMs);
        // A 429 is a transient slot-wait expiry: ONE bounded retry after the
        // announced wait, only when this rung's slice can still afford the wait
        // AND a real attempt. Timeouts / 503 are not retried (a 503 already burnt
        // the gate's own upstream failover budget; a timeout is the dead-rung
        // case the ladder and the latch are built around).
        if (kind.status === 429 && waitMs > 0 && rateLimitAttempts < RERANK_429_RETRY_MAX) {
          if ((Date.now() - rungStart) + waitMs + RAG_MIN_ATTEMPT_MS <= rungBudget) {
            rateLimitAttempts++;
            await rerankSleep(waitMs);
            continue;
          }
        }
        break;
      }
    }
    // A local admission wait that consumed this rung's budget is not a rung
    // failure — do not start the next rung with an exhausted budget.
    if (admissionSkipped) break;
  }
  // An admission-skipped LAST rung must not hide an EARLIER rung's real error:
  // rung 0 failed with a provider error and rung 1 was skipped => surface rung
  // 0's error, never a silent null (review finding, 2026-12-31). Null stays
  // only for a ladder where every attempted rung was admission-skipped.
  if (admissionSkipped) {
    if (lastErr) throw lastErr;
    return null;
  }
  if (attempted === 0) {
    // Every eligible rung was already claimed by a concurrent half-open probe —
    // answer at 0 ms (the caller keeps its own order) instead of stampeding.
    attempts?.push({ spec: ladder[0].spec, ok: false, ms: 0, errorKind: 'latched' });
    return null;
  }
  throw lastErr;
}

/**
 * Generic text reranker for OTHER retrieval surfaces (e.g. coding session
 * memory). Returns topN {index, score} into `texts` by cross-encoder relevance,
 * or null when EVERY rung of the ladder failed — so the caller keeps its own
 * (cosine/keyword) ordering. One metric row per attempt (rag_rerank_call)
 * replaces the old once-per-process warn: the failure is now COUNTED against
 * the calls made, so a ratio exists.
 */
const RERANK_HTTP_TIMEOUT_MS = 15000;
export async function rerankTexts(
  query: string,
  texts: string[],
  topN: number,
  /** Per-request budget for the WHOLE ladder (default 15 s) — see embedTexts. */
  opts?: { timeoutMs?: number },
): Promise<Array<{ index: number; score: number }> | null> {
  if (!texts.length || !(await rerankAvailable())) return null;
  // CALLER-BUDGET CLEAN SKIP (Cycle #5, 2026-12-30): the gate queues a request
  // for up to WAIT_SLOT_S = 4.0 s before it can call the cross-encoder, and
  // measured reranks take 3.17–3.91 s — a budget below
  // RERANK_CALLER_BUDGET_SKIP_MS (2.5 s) can NEVER get an answer; it only burns
  // the caller's own latency budget and (before the skip rule) risked a timeout
  // that was not the rung's fault. Return null cleanly so the caller keeps its
  // own order, and record the skip as a 0 ms attempt.
  const budgetOpt = opts?.timeoutMs;
  if (typeof budgetOpt === 'number' && Number.isFinite(budgetOpt) && budgetOpt < RERANK_CALLER_BUDGET_SKIP_MS) {
    recordRagTransport(
      'rag_rerank_call',
      { spec: 'caller-budget', ok: false, ms: 0, errorKind: 'caller_budget_skip' },
      { op: 'rerankTexts' },
    );
    return null;
  }
  const attempts: RagAttempt[] = [];
  try {
    const results = await postRerank(
      query, texts, Math.min(topN, texts.length),
      Math.max(500, Math.floor(opts?.timeoutMs ?? RERANK_HTTP_TIMEOUT_MS)),
      attempts,
    );
    for (const a of attempts) recordRagTransport('rag_rerank_call', a, { op: 'rerankTexts' });
    if (results === null) return null;
    const seenIdx = new Set<number>();
    const cleaned = results
      .filter((r: any) => {
        if (!Number.isInteger(r?.index) || r.index < 0 || r.index >= texts.length) return false;
        if (seenIdx.has(r.index)) return false;
        const score = Number(r.relevance_score);
        if (!Number.isFinite(score)) return false;
        seenIdx.add(r.index);
        return true;
      })
      .map((r: any) => ({ index: r.index as number, score: Number(r.relevance_score) }))
      .sort((a, b) => b.score - a.score);
    return cleaned.length ? cleaned : null;
  } catch (err: any) {
    // Ticket 007c1a3a (log-signal family 5ae52ca3): a rerank timeout is
    // external degradation the caller is DESIGNED to survive — it keeps its own
    // (RRF) order. logExternal keeps the row (warn, auditable, f184 pin) but
    // tags logClass:'external' so the sweep stops filing it as a framework
    // defect. Robust detail (review F1 nit): a non-Error rejection must never
    // throw inside the catch — that would break the "null on ANY failure"
    // contract.
    for (const a of attempts) recordRagTransport('rag_rerank_call', a, { op: 'rerankTexts' });
    const tried = attempts.map(a => `${a.spec} ${a.errorKind ?? 'error'} ${a.ms}ms`).join('; ') || 'no rung attempted';
    const detail = err?.response?.data?.message || err?.message || String(err ?? 'unknown error');
    // The pinned prefix "rerankTexts failed — caller keeps its own order: " and
    // the logClass:'external' tag are the f184/5ae52ca3 contract (SELF_AUDIT:
    // the sweep's isNonFaultLogRow depends on both) — the ladder detail is
    // APPENDED so the message stays greppable by its old prefix while now
    // naming every rung that failed.
    logExternal(`rerankTexts failed — caller keeps its own order: ${detail} (rungs ${attempts.length || 1}: ${tried})`);
    return null;
  }
}

/**
 * Rerank candidates using DashScope qwen3-rerank (Qwen3 cross-encoder reranker).
 * Returns `{ chunks, reranked }` so callers know whether scores came from the
 * cross-encoder vs honest cosine/keyword fallback (never fabricated 1.0 scores).
 */
async function dashscopeRerankWithStatus(
  query: string,
  candidates: any[],
  topN: number
): Promise<{ chunks: RetrievedChunk[]; reranked: boolean }> {
  const attempts: RagAttempt[] = [];
  try {
    const results = await postRerank(query, candidates.map(c => c.content), topN, RERANK_HTTP_TIMEOUT_MS, attempts);
    for (const a of attempts) recordRagTransport('rag_rerank_call', a, { op: 'dashscopeRerankWithStatus' });
    if (results === null) {
      return {
        chunks: candidates.slice(0, topN).map(toFallbackRetrievedChunk),
        reranked: false,
      };
    }
    const chunks: RetrievedChunk[] = [];
    const seenIdx = new Set<number>();
    if (Array.isArray(results)) {
      for (const result of results) {
        if (!Number.isInteger(result?.index) || result.index < 0 || result.index >= candidates.length) {
          continue;
        }
        if (seenIdx.has(result.index)) continue;
        const score = Number(result?.relevance_score);
        if (!Number.isFinite(score)) continue;
        seenIdx.add(result.index);
        const candidate = candidates[result.index];
        chunks.push({
          id: candidate.id,
          documentId: candidate.documentId,
          documentName: candidate.documentName,
          mimeType: candidate.mimeType,
          content: candidate.content,
          chunkIndex: candidate.chunkIndex,
          relevanceScore: score,
          metadata: candidate.metadata,
        });
      }
    }
    if (chunks.length === 0 && candidates.length > 0) {
      logExternal('Rerank returned no valid scored candidates — falling back to RRF order.');
      return {
        chunks: candidates.slice(0, topN).map(toFallbackRetrievedChunk),
        reranked: false,
      };
    }
    chunks.sort((a, b) => b.relevanceScore - a.relevanceScore);
    return { chunks: chunks.slice(0, topN), reranked: true };
  } catch (err: any) {
    for (const a of attempts) recordRagTransport('rag_rerank_call', a, { op: 'dashscopeRerankWithStatus' });
    // Same class as the rerankTexts catch above (family 5ae52ca3 review F6 —
    // this sibling was the untagged twin that would have re-filed the
    // adjudicated fingerprint): DashScope degradation, RRF fallback by design.
    const detail = err?.response?.data?.error?.message || err?.response?.data?.message || err?.message || String(err ?? 'unknown error');
    logExternal(`DashScope qwen3-rerank failed (${detail}) — falling back to RRF order.`);
    // Honest fallback scores (never fabricated 1.0/0.9/0.8).
    return {
      chunks: candidates.slice(0, topN).map(toFallbackRetrievedChunk),
      reranked: false,
    };
  }
}

/**
 * Build context block to inject into model prompts.
 * Format designed for maximum clarity across OpenAI, Grok, Gemini.
 * 
 * Includes:
 *   - Project system prompt (custom instructions)
 *   - Retrieved document chunks (from uploaded files/URLs)
 *   - Project chat history (conversations from sibling chats in same project)
 */
export function buildContextBlock(
  projectName: string,
  systemPrompt: string | null | undefined,
  chunks: RetrievedChunk[],
  chatHistory?: string  // Optional: formatted history from other chats in this project
): string {
  const lines: string[] = [];

  lines.push(`═══ PROJECT: ${projectName} ═══`);

  if (systemPrompt?.trim()) {
    lines.push('');
    lines.push('[Custom Instructions]');
    lines.push(systemPrompt.trim());
  }

  if (chunks.length > 0) {
    lines.push('');
    lines.push(`[Relevant Knowledge — ${chunks.length} source${chunks.length > 1 ? 's' : ''} retrieved]`);
    // Blended account-wide RAG: cross-project entries are labeled so the model
    // can attribute them and never mistakes them for THIS project's content.
    if (chunks.some((c) => c.sourceProjectName)) {
      lines.push(`(Entries marked 'from project "…"' come from your OTHER projects — attribute them to that project; do NOT assume the current project covers those topics.)`);
    }
    lines.push('');

    chunks.forEach((chunk, i) => {
      const icon = chunk.mimeType === 'url' ? '🌐' : '📄';
      const source = chunk.mimeType === 'url'
        ? (chunk.metadata?.sourceUrl || chunk.documentName)
        : chunk.documentName;
      const pageInfo = chunk.metadata?.page ? ` (page ${chunk.metadata.page})` : '';
      const fromProject = chunk.sourceProjectName ? ` — from project "${chunk.sourceProjectName}"` : '';
      const score = (chunk.relevanceScore * 100).toFixed(0);

      lines.push(`[${i + 1}] ${icon} ${source}${pageInfo}${fromProject} — relevance: ${score}%`);
      lines.push(chunk.content.substring(0, RAG_CHUNK_RENDER_CAP) + (chunk.content.length > RAG_CHUNK_RENDER_CAP ? '...' : ''));
      if (i < chunks.length - 1) lines.push('');
    });
  }

  // Include project chat history from sibling chats
  if (chatHistory?.trim()) {
    lines.push('');
    lines.push(chatHistory.trim());
  }

  lines.push('═══════════════════════');

  return lines.join('\n');
}
