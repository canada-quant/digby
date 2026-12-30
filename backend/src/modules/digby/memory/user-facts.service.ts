/**
 * User Facts Service — semantic retrieval over stored user-memory facts.
 *
 * The user_memory.facts JSON blob stays CANONICAL (every guardrail — rejections,
 * the strict name rule, dream consolidation — operates on the blob, unchanged).
 * This service maintains a derived retrieval index: one row per fact in
 * user_memory_facts, embedded with DashScope text-embedding-v4 (1536d, the same
 * model/space as RAG), searched with pgvector HNSW cosine + a recency boost.
 *
 * Retrieval replaces the pure keyword-overlap relevance gate for topical facts:
 * semantically related facts are injected even when no token matches ("what
 * should I cook tonight" ↔ "diet: pescatarian"). The hard-won guardrails are
 * preserved on top:
 *   - identity/style keys (ALWAYS_INJECT_FACT_KEYS) always pass
 *   - location keys pass on local intent (hasLocalIntent)
 *   - memory-recall questions inject everything (isMemoryRecallQuery)
 *   - on ANY failure/timeout → fall back to the keyword gate (never block a query)
 *
 * Sync model: syncUserFactRows(userId) reconciles rows to the CURRENT blob —
 * fire-and-forget after every blob write site. Only new/changed facts are
 * re-embedded; removed facts are deleted; lastSeenAt bumps only on add/change
 * (it approximates fact freshness, which feeds the recency boost).
 *
 * SPLIT-READY BOUNDARY: user_memory_facts is memory-domain — no joins into
 * app-core tables; all access goes through this module.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { embedQueryCoalesced, embedTexts, embeddingsBackendConfigured, rerankTexts } from '../rag.service';

/** Guard against partial test mocks of ../rag.service that only stub embedTexts/rerankTexts. */
async function hasEmbeddingsBackend(): Promise<boolean> {
  return typeof embeddingsBackendConfigured === 'function'
    ? await embeddingsBackendConfigured()
    : true;
}
import { invalidateQuestionsCache } from '../suggested-questions.service';
import { sanitizeUserFacts, sanitizeUserFactKey, sanitizeUserFactLine } from './user-facts-sanitize';
import { stripPgUnsafe } from './text-utils';
export { sanitizeUserFacts, sanitizeUserFactKey };
import {
  ALWAYS_INJECT_FACT_KEYS,
  LOCATION_FACT_KEYS,
  filterFactsByRelevance,
  hasLocalIntent,
  isMemoryRecallQuery,
  topicalTokens,
  FactRelevanceResult,
} from '../memory-relevance';

function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export interface TurnMemorySignals {
  /** True when the turn cleanly switches away from the prior conversation topic. */
  topicShifted?: boolean;
  /** True when answering depends on the user's city/region/physical location. */
  needsLocation?: boolean;
  /** True when the user explicitly asks about their stored memory/profile or asks to personalize. */
  recallProfile?: boolean;
  /** True when the user explicitly refers back to a separate/earlier conversation. */
  referencesPastChat?: boolean;
  /** Which neural leg produced these signals. */
  source: 'rerank';
  /** Calibrated scores (useful for diagnostics & tests). */
  scores?: {
    rerankTopicContinuity?: number;
  };
}

export interface NeuralContextGateCandidate {
  id: string;
  text: string;
}

// Live production calibration (DashScope qwen3-rerank topic-shift detector):
//   - Topic shifts: 0.134–0.212
//   - Anaphoric pronoun follow-ups: 0.370–0.448; same-topic: 0.585
export const RERANK_TOPIC_SHIFT_FALLBACK_MAX = 0.28;

/**
 * Extract a compact snippet of the immediately preceding exchange (up to the
 * last 2 user turns + head of last assistant message) for cross-encoder
 * topic-shift judgment so earlier user-stated constraints stay visible. Pure.
 */
export function buildPriorExchangeSnippet(
  history: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }> | null | undefined,
): string {
  if (!Array.isArray(history) || history.length === 0) return '';
  const recentUsers: string[] = [];
  let lastAssistant = '';
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || typeof m.content !== 'string') continue;
    const trimmed = m.content.trim();
    if (!trimmed) continue;
    if (!lastAssistant && m.role === 'assistant') {
      lastAssistant = stripPgUnsafe(trimmed.slice(0, 500));
    } else if (m.role === 'user' && recentUsers.length < 2) {
      recentUsers.unshift(stripPgUnsafe(trimmed.slice(0, 350)));
    }
    if (recentUsers.length >= 2 && lastAssistant) break;
  }
  const parts: string[] = recentUsers.map((u) => `User: ${u}`);
  if (lastAssistant) parts.push(`Assistant: ${lastAssistant}`);
  return parts.join('\n');
}

/**
 * Split a free-text `contextState.preferences` string into discrete clauses
 * purely on structural punctuation (semicolons, newlines, sentence breaks, or
 * long comma-packed lists). Zero keyword lists.
 */
export function splitPreferenceClauses(preferences: string | null | undefined): string[] {
  const raw = String(preferences ?? '').trim();
  if (!raw) return [];
  const rawClauses = raw
    .split(/[;\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim().replace(/^[-•*]\s*/, ''))
    .filter(Boolean);

  const clauses: string[] = [];
  for (const c of rawClauses) {
    if (c.length > 140 && !/[()]/.test(c)) {
      const sub = c.split(/,\s+/).map((s) => s.trim()).filter(Boolean);
      if (sub.length >= 3) {
        clauses.push(...sub);
        continue;
      }
    }
    clauses.push(c);
  }
  return clauses;
}

/**
 * Cross-encoder topic-shift check (`rerankTexts`), fail-open and hermetically
 * skipped under `NODE_ENV === 'test'` unless `deps.rerank` is injected.
 */
export async function classifyTopicShiftViaRerank(
  input: { currentMessage: string; priorExchange?: string; timeoutMs?: number },
  deps?: { rerank?: typeof rerankTexts },
): Promise<TurnMemorySignals | null> {
  const cur = String(input.currentMessage ?? '').trim();
  const prior = String(input.priorExchange ?? '').trim();
  if (!cur || !prior) return null;
  if (process.env.NODE_ENV === 'test' && !deps?.rerank) return null;
  const rawTimeout = toFiniteNumber(input.timeoutMs);
  const timeoutMs = rawTimeout !== undefined && rawTimeout > 0
    ? Math.min(10_000, Math.floor(rawTimeout))
    : 1200;
  const safeCur = stripPgUnsafe(cur.slice(0, 900));
  const safePrior = stripPgUnsafe(prior.slice(0, 900));
  try {
    const rerankFn = deps?.rerank ?? rerankTexts;
    if (typeof rerankFn !== 'function') return null;
    const ranked = await rerankFn(safeCur, [safePrior], 1, { timeoutMs: Math.min(1500, timeoutMs) });
    const top = Array.isArray(ranked) && ranked.length > 0 ? ranked[0] : undefined;
    const score = top && (top.index === 0 || top.index === undefined) ? toFiniteNumber(top.score) : undefined;
    if (score !== undefined) {
      return {
        topicShifted: score < RERANK_TOPIC_SHIFT_FALLBACK_MAX,
        source: 'rerank',
        scores: { rerankTopicContinuity: score },
      };
    }
  } catch (err: any) {
    logger.debug(`user-facts: rerank topic-shift check failed (non-fatal): ${err?.message || err}`);
  }
  return null;
}

// Top-K topical facts injected per query (identity keys are added on top of these).
// Phase 4 SOTA: tightened 8 → 5 to prevent prompt bloat and dilution.
const MAX_SEMANTIC_FACTS = 5;
// Calibrated cosine-similarity floor on DashScope text-embedding-v4 (Phase 4 SOTA):
// Live calibration showed unrelated short strings regularly score 0.30–0.43 while
// true topical hits score 0.55–0.80. Base floor raised 0.30 → 0.46, with Ebbinghaus
// age decay tightening older untouched facts (>90d → 0.50, >180d → 0.53).
export const USER_FACTS_MIN_SIMILARITY = 0.46;
const STALE_90D_MIN_SIMILARITY = 0.50;
const STALE_180D_MIN_SIMILARITY = 0.53;
// Small freshness tie-breaker (+0.04 today, +0.02 at 30d, → 0) without ever
// letting recency rescue a below-floor off-topic fact.
const RECENCY_BOOST_MAX = 0.04;
const RECENCY_HALF_LIFE_DAYS = 30;
// Fast fail-open cross-encoder verification (SYNAPSE dual-stage gating + lateral
// inhibition) over top semantic fact candidates + batched contextState items.
export const USER_FACTS_RERANK_MIN_SCORE = 0.42;
const USER_FACTS_RERANK_LATERAL_FLOOR = 0.65;
const USER_FACTS_RERANK_LATERAL_RATIO = 0.45;
// Live prod calibration (2026-12-03, 2,369 calls): DashScope qwen3-rerank p50=776ms,
// p95=1,461ms — 2000ms was sized before the sovereign gate's slot-wait budget.
// Cycle #5 audit (2026-12-30): the gate queues up to WAIT_SLOT_S = 4.0 s and
// measured cross-encoder reranks take 3.17–3.91 s, so a 2,000ms interactive
// budget could never outwait the slot queue (rerankTexts clean-skips below
// RERANK_CALLER_BUDGET_SKIP_MS = 2,500ms). Raised to the measured 3,500ms
// interactive floor — within SEMANTIC_TIMEOUT_MS (3500ms) and
// USER_TURN_CONTEXT_TIMEOUT_MS (5000ms).
export const USER_FACTS_RERANK_TIMEOUT_MS = 3500;
// The semantic path must never blow the 5s context-load budget; beyond this we
// fall back to the deterministic keyword gate for the current query.
const SEMANTIC_TIMEOUT_MS = 3500;

/**
 * Ebbinghaus age-adjusted similarity floor: stale untouched facts must clear a
 * progressively higher topical bar before entering a live prompt. Pure.
 */
export function ebbinghausFactFloor(ageDays: number): number {
  if (ageDays > 180) return STALE_180D_MIN_SIMILARITY;
  if (ageDays > 90) return STALE_90D_MIN_SIMILARITY;
  return USER_FACTS_MIN_SIMILARITY;
}

export interface ScoredFactCandidate {
  key: string;
  content: string;
  adjusted: number;
  similarity: number;
  ageDays: number;
}

/**
 * Semantic/concept deduplication over ranked fact candidates: collapses redundant
 * variants of the same concept (e.g. `child_age`, `son_age`, `son_rome_age`,
 * `kids_ages`) so only the single highest-scoring (freshest tie-break) winner
 * consumes a prompt slot. Pure & exported for tests.
 */
export function deduplicateFactCandidates(
  candidates: ReadonlyArray<ScoredFactCandidate>,
): ScoredFactCandidate[] {
  const kept: Array<ScoredFactCandidate & { keyTokens: Set<string>; contentTokens: Set<string> }> = [];
  for (const cand of candidates) {
    const keyTokens = new Set(topicalTokens(cand.key.replace(/_/g, ' ')));
    const contentTokens = new Set(topicalTokens(cand.content));
    let isDup = false;
    for (const prev of kept) {
      // 1. Key-stem overlap (e.g. son_age vs son_rome_age vs rome_age)
      let keyInter = 0;
      for (const t of keyTokens) if (prev.keyTokens.has(t)) keyInter++;
      const minKeySize = Math.min(keyTokens.size, prev.keyTokens.size);
      if (minKeySize > 0 && (keyInter >= 2 || (minKeySize >= 2 && keyInter / minKeySize >= 0.67))) {
        isDup = true;
        break;
      }
      // 2. High content-token Jaccard overlap (>= 0.55)
      if (contentTokens.size >= 2 && prev.contentTokens.size >= 2) {
        let inter = 0;
        for (const t of contentTokens) if (prev.contentTokens.has(t)) inter++;
        const union = contentTokens.size + prev.contentTokens.size - inter;
        if (union > 0 && inter / union >= 0.55) {
          isDup = true;
          break;
        }
      }
    }
    if (!isDup) {
      kept.push({ ...cand, keyTokens, contentTokens });
    }
  }
  return kept.map(({ key, content, adjusted, similarity, ageDays }) => ({
    key, content, adjusted, similarity, ageDays,
  }));
}

// Location keys duplicated from memory-relevance's private set is avoided by
// re-testing with the keyword gate for the local-intent case (see below).

function factContent(key: string, value: string): string {
  // Sanitized single-line output keeps blob↔row comparisons consistent with
  // Postgres (no NULs/surrogates) and blocks persistent prompt-injection smuggling.
  return sanitizeUserFactLine(`${key.replace(/_/g, ' ')}: ${value}`);
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => {
    // Clear the timer so every query doesn't leave a pending timeout behind
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

// ── Sync (blob → rows) ─────────────────────────────────────────────────────────

// Per-user in-flight guard: concurrent syncs for the same user waste embedding
// calls and can interleave deletes/upserts. Last caller wins by re-running after
// via `rerunNeeded` so writes that land while a sync is mid-flight always converge.
const inFlightSyncs = new Map<string, Promise<void>>();
const rerunNeeded = new Set<string>();
// Wave-11 P1: monotonic per-user wipe epoch incremented by deleteAllFactRows so
// an in-flight syncUserFactRows awaiting embedTexts() can never resurrect cleared
// plaintext facts + vectors back into user_memory_facts after a wipe.
const wipeEpochs = new Map<string, number>();

/**
 * Reconcile user_memory_facts rows to the CURRENT user_memory.facts blob.
 * Fire-and-forget (never throws): call after any blob write.
 * Reads the blob itself so callers can't pass a stale copy.
 */
export function syncUserFactRows(userId: string): Promise<void> {
  const existing = inFlightSyncs.get(userId);
  if (existing) {
    rerunNeeded.add(userId);
    return existing;
  }

  const myEpoch = wipeEpochs.get(userId) ?? 0;
  const run = (async () => {
    try {
      const memory = await prisma.userMemory.findUnique({
        where: { userId },
        select: { facts: true },
      });
      if ((wipeEpochs.get(userId) ?? 0) !== myEpoch) return;
      const rawFacts = (memory?.facts as Record<string, unknown>) || {};
      const blobEntries = Object.entries(sanitizeUserFacts(rawFacts))
        .filter(([, v]) => v.trim() !== '');
      const blobMap = new Map(blobEntries);

      const rows = await prisma.userMemoryFact.findMany({
        where: { userId },
        select: { key: true, content: true },
      });
      const rowMap = new Map(rows.map(r => [r.key, r.content]));

      // Deletions: rows whose key no longer exists in the blob
      const staleKeys = rows.map(r => r.key).filter(k => !blobMap.has(k));
      if (staleKeys.length > 0) {
        await prisma.userMemoryFact.deleteMany({ where: { userId, key: { in: staleKeys } } });
        // Wave-11 P1: invalidate starter chips immediately on deletion so a later
        // embedTexts failure never leaves chips referencing removed facts.
        void invalidateQuestionsCache(userId, { hard: true });
      }

      // Additions/changes: keys missing from rows or whose content changed
      const dirty = blobEntries.filter(([k, v]) => rowMap.get(k) !== factContent(k, v));
      if (dirty.length === 0) {
        return;
      }

      // Embedding-free self-hosted install: keep canonical user_memory.facts blob
      // authoritative without burning doomed embed calls (keyword gate serves recall).
      if (!(await hasEmbeddingsBackend())) {
        return;
      }

      const contents = dirty.map(([k, v]) => factContent(k, v));
      const embeddings = await embedTexts(contents);
      if ((wipeEpochs.get(userId) ?? 0) !== myEpoch) return;

      for (let i = 0; i < dirty.length; i++) {
        if ((wipeEpochs.get(userId) ?? 0) !== myEpoch) return;
        const [key] = dirty[i];
        const content = contents[i];
        const vectorStr = `[${embeddings[i].join(',')}]`;
        // Raw SQL upsert — Prisma can't bind pgvector params.
        await prisma.$executeRawUnsafe(
          `INSERT INTO user_memory_facts ("id", "userId", "key", "content", "embedding", "lastSeenAt", "createdAt")
           VALUES (gen_random_uuid()::text, $1, $2, $3, $4::vector, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT ("userId", "key")
           DO UPDATE SET "content" = $3, "embedding" = $4::vector, "lastSeenAt" = CURRENT_TIMESTAMP`,
          userId, key, content, vectorStr
        );
      }
      logger.debug(`user-facts: synced ${dirty.length} fact row(s) for ${userId} (${staleKeys.length} removed)`);
      // Facts changed → the cached home-screen questions are now stale
      // (feedback 93fa84af — the 24h cache never invalidated, so new memory
      // took up to a day to show up). Fire-and-forget. Soft (stale-while-
      // revalidate) for additions/changes; HARD when facts were also removed.
      void invalidateQuestionsCache(userId, { hard: staleKeys.length > 0 });
    } catch (err: any) {
      logger.debug(`user-facts: syncUserFactRows failed for ${userId} (non-fatal): ${err.message}`);
    } finally {
      inFlightSyncs.delete(userId);
      if (rerunNeeded.delete(userId)) {
        void syncUserFactRows(userId);
      }
    }
  })();

  inFlightSyncs.set(userId, run);
  return run;
}

/** Wipe all fact rows for a user (clear-memory path). */
export async function deleteAllFactRows(userId: string): Promise<void> {
  wipeEpochs.set(userId, (wipeEpochs.get(userId) ?? 0) + 1);
  rerunNeeded.delete(userId);
  try {
    const active = inFlightSyncs.get(userId);
    if (active) await active.catch(() => undefined);
    await prisma.userMemoryFact.deleteMany({ where: { userId } });
    void invalidateQuestionsCache(userId, { hard: true });
  } catch (err: any) {
    logger.debug(`user-facts: deleteAllFactRows failed for ${userId} (non-fatal): ${err.message}`);
  }
}

// ── Retrieval (semantic top-K + recency, guarded fallback) ────────────────────

export interface FactSelection extends FactRelevanceResult {
  /** True when the semantic (embedding) path produced the selection. */
  semantic: boolean;
  /** IDs of extra `contextState` candidates that cleared the batched cross-encoder gate. */
  neuralKeptContextIds?: Set<string>;
  /** True when the neural cross-encoder actually evaluated `extraContextItems` this turn. */
  neuralContextEvaluated?: boolean;
}

interface FactRowHit {
  key: string;
  score: number;
  lastSeenAt: Date;
}

/**
 * Select which stored facts (and optional batched `contextState` items) to
 * inject for the current query.
 *
 * Neural path (2026 regex-free):
 *   - Uses `opts.neuralSignals` (Decision Gate single-prefill) for `recallProfile`
 *     and `needsLocation` when available (zero English keyword regexes on live turns).
 *   - Embeds the current message (+ recent user messages when not topic-shifted),
 *     pulls top-K rows by cosine similarity + Ebbinghaus age floor + recency tie-break.
 *   - Runs ONE single batched `rerankTexts` call (`timeoutMs: 2000`) verifying
 *     BOTH Stage-1 semantic facts AND `opts.extraContextItems` (`summary`,
 *     `preferences` clauses, `currentFocus`, `recentTopics`) together — zero extra
 *     round-trips, 100% multilingual, zero stem/keyword false positives.
 *   - Fails open cleanly to deterministic fallbacks when embeddings/rerank are
 *     unavailable (keyless tests or provider outage).
 */
/**
 * Build the canonical query text used by `selectRelevantFacts` for DashScope
 * query embedding. Exported so `memory.graph.ts` can speculatively prefetch the
 * exact matching embedding concurrently with `classifyTopicShiftViaRerank` and
 * coalesce / reuse the promise when `!topicShifted` (ticket 86e91b5e). Pure.
 */
export function buildUserFactsEmbedQueryText(
  currentMessage: string,
  recentUserMessages: readonly string[] = [],
): string {
  const trimmedCurrent = String(currentMessage ?? '').trim();
  const cleanRecent = recentUserMessages.slice(-2).map((m) => String(m ?? '').trim()).filter(Boolean);
  const queryText = [trimmedCurrent, ...cleanRecent].filter(Boolean).join('\n').substring(0, 4000);
  const needsRecentForEmbed = cleanRecent.length > 0
    && (trimmedCurrent.length < 48 || trimmedCurrent.split(/\s+/).filter(Boolean).length < 6);
  return needsRecentForEmbed ? queryText : trimmedCurrent.substring(0, 4000);
}

export async function selectRelevantFacts(
  userId: string,
  facts: Record<string, string>,
  currentMessage: string,
  recentUserMessages: string[] = [],
  opts?: {
    neuralSignals?: TurnMemorySignals | null;
    extraContextItems?: NeuralContextGateCandidate[];
    ghostMode?: boolean;
    /** Optional speculative embedding started concurrently with turn classification. */
    precomputedEmbedding?: { text: string; promise: Promise<number[] | null> } | null;
  },
): Promise<FactSelection> {
  const extraItems = Array.isArray(opts?.extraContextItems)
    ? opts!.extraContextItems.filter((item) => item && item.id && item.text.trim())
    : [];

  const safeFacts = sanitizeUserFacts(facts);
  const keywordResult = (): FactSelection => ({
    ...filterFactsByRelevance(safeFacts, currentMessage, recentUserMessages),
    semantic: false,
  });

  const entries = Object.entries(safeFacts);
  const recallBypass = typeof opts?.neuralSignals?.recallProfile === 'boolean'
    ? opts.neuralSignals.recallProfile
    : isMemoryRecallQuery(currentMessage);

  // Recall/personalization questions bypass every gate — inject everything.
  if (recallBypass) {
    return {
      relevant: Object.fromEntries(entries),
      withheldCount: 0,
      recallBypass: true,
      semantic: false,
    };
  }

  // Helper to evaluate extraContextItems via cross-encoder even when a user has
  // zero stored flat facts (so Summary/Preferences still get regex-free gating).
  const trimmedCurrent = String(currentMessage ?? '').trim();
  const cleanRecent = recentUserMessages.slice(-2).map((m) => String(m ?? '').trim()).filter(Boolean);
  const queryText = [trimmedCurrent, ...cleanRecent].filter(Boolean).join('\n').substring(0, 4000);
  // Align embedding text with RAG + unified-memory canonical queries so all
  // legs coalesce onto ONE embedding per turn on self-contained messages; keep
  // recent-turn context for short/anaphoric follow-ups (<48 chars or <6 words).
  const embedQueryText = buildUserFactsEmbedQueryText(currentMessage, recentUserMessages);
  const rerankExtraOnly = async (): Promise<{ neuralKeptContextIds?: Set<string>; neuralContextEvaluated?: boolean }> => {
    if (!extraItems.length || typeof rerankTexts !== 'function') return {};
    try {
      const ranked = await rerankTexts(
        queryText,
        extraItems.map((c) => c.text),
        extraItems.length,
        { timeoutMs: USER_FACTS_RERANK_TIMEOUT_MS },
      );
      if (Array.isArray(ranked) && ranked.length > 0) {
        const kept = new Set<string>();
        for (const r of ranked) {
          if (Number(r.score ?? 0) >= USER_FACTS_RERANK_MIN_SCORE && extraItems[r.index]) {
            kept.add(extraItems[r.index].id);
          }
        }
        return { neuralKeptContextIds: kept, neuralContextEvaluated: true };
      }
    } catch {
      // Fail-open to deterministic contextState filtering
    }
    return {};
  };

  if (entries.length === 0) {
    const extraRes = await rerankExtraOnly();
    return { relevant: {}, withheldCount: 0, recallBypass: false, semantic: false, ...extraRes };
  }

  // Embedding-free self-hosted install: skip vector DB lookup and embed calls
  // cleanly, serving the deterministic keyword relevance gate (+ optional rerank).
  if (!(await hasEmbeddingsBackend())) {
    const extraRes = await rerankExtraOnly();
    return { ...keywordResult(), ...extraRes };
  }

  try {
    return await withTimeout(
      (async (): Promise<FactSelection> => {
        const rowCount = await prisma.userMemoryFact.count({ where: { userId } });
        if (rowCount === 0) {
          // Pre-existing user with facts but no index yet — backfill in the
          // background, answer this query via the keyword gate (+ neural context rerank).
          void syncUserFactRows(userId);
          const extraRes = await rerankExtraOnly();
          return { ...keywordResult(), ...extraRes };
        }

        const precomputed = opts?.precomputedEmbedding && opts.precomputedEmbedding.text === embedQueryText
          ? await opts.precomputedEmbedding.promise.catch(() => null)
          : null;
        const queryEmbedding = Array.isArray(precomputed) && precomputed.length > 0
          ? precomputed
          : typeof embedQueryCoalesced === 'function'
            ? await embedQueryCoalesced(embedQueryText, 'dashscope', { bucket: 'query', ghostMode: opts?.ghostMode === true })
            : (await embedTexts([embedQueryText]))[0];
        if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) {
          const extraRes = await rerankExtraOnly();
          return { ...keywordResult(), ...extraRes };
        }
        const vectorStr = `[${queryEmbedding.join(',')}]`;

        const hits: FactRowHit[] = await prisma.$queryRawUnsafe(
          `SELECT "key", (1 - ("embedding" <=> $1::vector)) AS score, "lastSeenAt"
           FROM user_memory_facts
           WHERE "userId" = $2 AND "embedding" IS NOT NULL
           ORDER BY "embedding" <=> $1::vector
           LIMIT ${MAX_SEMANTIC_FACTS * 3}`,
          vectorStr, userId
        );

        const now = Date.now();
        const stage1 = hits
          .filter((h) => Object.prototype.hasOwnProperty.call(safeFacts, h.key) && !h.key.startsWith('__'))
          .map((h): ScoredFactCandidate => {
            const ageDays = Math.max(0, (now - new Date(h.lastSeenAt).getTime()) / 86_400_000);
            const recencyBoost = RECENCY_BOOST_MAX * Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
            const similarity = Number(h.score);
            return {
              key: h.key,
              content: factContent(h.key, safeFacts[h.key]),
              adjusted: similarity + recencyBoost,
              similarity,
              ageDays,
            };
          })
          .filter((h) => h.similarity >= ebbinghausFactFloor(h.ageDays))
          .sort((a, b) => b.adjusted - a.adjusted);

        // Concept deduplication collapses redundant variants (e.g. 6 child-age keys → 1 winner).
        let selected = deduplicateFactCandidates(stage1).slice(0, MAX_SEMANTIC_FACTS * 2);

        // Stage 2 (ONE batched fail-open cross-encoder verification + lateral inhibition):
        // verifies Stage-1 semantic fact candidates AND any contextState items together
        // in a single rerankTexts call (zero extra round-trips, multilingual, zero stem bugs).
        let neuralKeptContextIds: Set<string> | undefined;
        let neuralContextEvaluated = false;
        const factCount = selected.length;
        const combinedDocs = [
          ...selected.map((c) => c.content),
          ...extraItems.map((c) => c.text),
        ];
        if (combinedDocs.length > 0 && typeof rerankTexts === 'function') {
          try {
            const ranked = await rerankTexts(
              queryText,
              combinedDocs,
              combinedDocs.length,
              { timeoutMs: USER_FACTS_RERANK_TIMEOUT_MS },
            );
            if (Array.isArray(ranked) && ranked.length > 0) {
              if (factCount > 0) {
                const factRanks = ranked.filter((r) => r.index >= 0 && r.index < factCount);
                const topFactScore = factRanks.length
                  ? Math.max(...factRanks.map((r) => Number(r.score ?? 0)))
                  : 0;
                const lateralCut = topFactScore >= USER_FACTS_RERANK_LATERAL_FLOOR
                  ? topFactScore * USER_FACTS_RERANK_LATERAL_RATIO
                  : 0;
                const effectiveFactFloor = Math.max(USER_FACTS_RERANK_MIN_SCORE, lateralCut);
                selected = factRanks
                  .filter((r) => Number(r.score ?? 0) >= effectiveFactFloor && Boolean(selected[r.index]))
                  .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
                  .map((r) => selected[r.index]);
              }
              if (extraItems.length > 0) {
                const keptCtx = new Set<string>();
                for (const r of ranked) {
                  const extraIdx = r.index - factCount;
                  if (extraIdx >= 0 && extraIdx < extraItems.length && Number(r.score ?? 0) >= USER_FACTS_RERANK_MIN_SCORE) {
                    keptCtx.add(extraItems[extraIdx].id);
                  }
                }
                neuralKeptContextIds = keptCtx;
                neuralContextEvaluated = true;
              }
            }
          } catch {
            // Fail-open to Stage-1 calibrated cosine+decay+deduped candidates & deterministic contextState gate.
          }
        }

        const semanticKeys = new Set(selected.slice(0, MAX_SEMANTIC_FACTS).map((s) => s.key));

        // Identity/style keys always pass; ONLY location keys pass via localIntent
        // (neural Decision Gate when available, deterministic fallback only when offline/keyless).
        const localIntent = typeof opts?.neuralSignals?.needsLocation === 'boolean'
          ? opts.neuralSignals.needsLocation
          : hasLocalIntent([currentMessage, ...recentUserMessages.slice(-1)].join(' '));

        const relevant: Record<string, string> = {};
        let withheldCount = 0;
        for (const [key, value] of entries) {
          const keyNorm = key.toLowerCase().replace(/[^a-z]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
          const isIdentity = ALWAYS_INJECT_FACT_KEYS.has(keyNorm) || ALWAYS_INJECT_FACT_KEYS.has(key.toLowerCase());
          const isLocation = LOCATION_FACT_KEYS.has(keyNorm) || LOCATION_FACT_KEYS.has(key.toLowerCase());
          const passesLocal = localIntent && isLocation;
          if (isIdentity || passesLocal || semanticKeys.has(key)) {
            relevant[key] = value;
          } else {
            withheldCount++;
          }
        }
        return {
          relevant,
          withheldCount,
          recallBypass: false,
          semantic: true,
          ...(neuralContextEvaluated ? { neuralKeptContextIds, neuralContextEvaluated: true } : {}),
        };
      })(),
      SEMANTIC_TIMEOUT_MS,
      'user-facts semantic retrieval'
    );
  } catch (err: any) {
    logger.debug(`user-facts: semantic retrieval fell back to keyword gate (non-fatal): ${err.message}`);
    return keywordResult();
  }
}
