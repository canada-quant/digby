/**
 * Episodic Memory Service — retrieval over the user's PAST conversations.
 *
 * When the current message references shared history ("what did we discuss last
 * week?", "like I told you before", "in my other chat…"), search the user's
 * previous chats (crossmodel_messages, full-text GIN index) and inject the top
 * matching exchanges as a [RELATED PAST CONVERSATIONS] context block.
 *
 * Deliberately cue-gated + deterministic (same philosophy as memory-relevance):
 * this sits on the pre-query critical path, so it must cost nothing for the
 * ~95% of messages that don't reference the past — a regex gate decides, and
 * only then does the (indexed) FTS query run.
 *
 * Note on the split-ready boundary: this module READS chat-domain tables
 * (crossmodel_messages/chats). Episodic search is chat-data retrieval, not
 * memory-domain storage — if the memory domain moves to a dedicated Postgres,
 * this service stays with the chat data.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { memSearch } from './unified-memory.service';
import { filterCrossProjectEnabledIds } from './memory-access';
import { getArchiveHiddenProjectIds } from '../archive-scope';

const MAX_EPISODES = 3;
const SNIPPET_MAX_CHARS = 400;
// 4.5s: the hybrid leg (query embed + rerank) needs ~1.5-2.5s; the path is
// cue-gated so this only ever costs on messages that reference past chats.
const EPISODIC_TIMEOUT_MS = 4500;

/**
 * Does the message reference past shared conversations/history?
 * Conservative: explicit references only — mentioning a topic again is NOT a cue
 * (thread state + facts already cover topical continuity inside a chat).
 */
export function referencesPastConversation(message: string): boolean {
  const m = (message || '').toLowerCase().replace(/[‘’]/g, "'");
  return /\b(last (time|week|month|conversation|chat|session)|we (talked|spoke|discussed|chatted|went over|covered|landed on|settled on|agreed on|decided on)|you (told|said to|mentioned to|explained to|showed) me|i (told|asked|mentioned to) you (before|earlier|previously|already|once)|(in|from) (a|an|my|the|another|our) (previous|prior|other|earlier|different|old) (chat|conversation|session|thread)|(previous|prior|earlier|other) (chat|conversation|session|thread)s?\b|remember (when|what|that|our|the time)|as (we|you) discussed|like (i|we) (said|mentioned|discussed) (before|earlier|previously|last time)|we've (talked|spoken|discussed|been over)|what (did (we|you|i)|rate|price|pricing|budget|plan|decision|numbers?) (say|discuss|talk about|decide|conclude|tell (me|you)|ask|did we (land on|settle on|agree on|pick|choose|decide))|(bring|pull) up (what|our|the) (we|conversation|discussion|earlier)|where did we (leave|land|end up)|pick up where we left off|continue (from|where) (last time|we left)|earlier (discussion|decision|conversation|brief|audit))\b/.test(m);
}

export interface PastChatRecallHit {
  messageId?: string;
  chatId: string;
  chatTitle: string;
  date: string;
  timestamp?: string;
  source: 'summary' | 'transcript';
  role?: string;
  snippet: string;
}

export interface SearchPastChatsOptions {
  userId: string;
  /** Semantic / full-text topic query. Optional when structured filters (exactPhrase, dateFrom, dateTo, chatTitle, role) are provided. */
  query?: string | null;
  /** Case-insensitive verbatim substring match on message content (exact quotes, numbers, prices, URLs, SKUs, any language). */
  exactPhrase?: string | null;
  /** Inclusive lower timestamp/date bound (ISO-8601 or YYYY-MM-DD). */
  dateFrom?: string | Date | null;
  /** Inclusive upper timestamp/date bound (ISO-8601 or YYYY-MM-DD; date-only covers through 23:59:59.999Z). */
  dateTo?: string | Date | null;
  /** Filter messages by author role ('user' | 'assistant' | 'all'). */
  role?: 'user' | 'assistant' | 'all';
  /** Case-insensitive substring match on chat title. */
  chatTitle?: string | null;
  excludeChatId?: string | null;
  projectId?: string | null;
  /** Result ordering: 'relevance' (default with query) | 'newest' (default for browse/filter) | 'oldest'. */
  sortBy?: 'relevance' | 'newest' | 'oldest';
  /** Deduplicate to 1 hit per chat (default true). Set false for message-level results across/within chats. */
  dedupeByChat?: boolean;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parse a user/tool date bound (`YYYY-MM-DD` or ISO-8601). Date-only upper bounds
 * automatically extend to `23:59:59.999Z` so inclusive date ranges work intuitively.
 * Pure & exported for tests.
 */
export function parseDateBound(raw: string | Date | null | undefined, endOfDay: boolean): Date | null {
  if (raw == null) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  const iso = DATE_ONLY_RE.test(s)
    ? `${s}T${endOfDay ? '23:59:59.999Z' : '00:00:00.000Z'}`
    : s;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * Build a compact snippet capped to `maxChars`, centering around `exactPhrase`
 * when matched deep inside a long message so verbatim numbers/quotes aren't cut off.
 * Pure & exported for tests.
 */
export function extractFocusedSnippet(content: string, exactPhrase: string | null, maxChars = SNIPPET_MAX_CHARS): string {
  const clean = String(content || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (exactPhrase) {
    const idx = clean.toLowerCase().indexOf(exactPhrase.toLowerCase());
    if (idx > Math.floor(maxChars * 0.35)) {
      const start = Math.max(0, idx - Math.floor(maxChars * 0.3));
      const end = Math.min(clean.length, start + maxChars);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    }
  }
  return `${clean.slice(0, maxChars)}…`;
}

/**
 * Safe wrapper around `getArchiveHiddenProjectIds` for partial-mock unit tests
 * that do not stub `prisma.crossModelProject`. In production it resolves every
 * archived folder owned by `userId` plus all of its descendant subfolders.
 */
async function resolveArchiveHiddenProjectIds(userId: string): Promise<string[]> {
  const projectDelegate = (prisma as any)?.crossModelProject;
  if (!projectDelegate || typeof projectDelegate.findMany !== 'function') {
    return [];
  }
  return await getArchiveHiddenProjectIds(userId);
}

/**
 * Verify unified-memory `conversation` chat refs against live `crossmodel_chats` rows:
 * enforces owner isolation, excludes private `ghostMode` chats, supervisor chats,
 * named-agent chats, archived chats and chats inside archived folders/subtrees
 * (unless `includeArchived`), and (on global/ambient recall without an explicit
 * `projectId`) chats in `crossProjectMemory: false` projects.
 * Fail-closed on DB error; safe for partial-mock unit tests without `crossModelChat`.
 */
async function filterAuthorizedEpisodicChatIds(
  userId: string,
  candidateIds: string[],
  opts: {
    projectId?: string | null;
    includeArchived?: boolean;
    enforceCrossProjectOptOut?: boolean;
    hiddenProjectIds?: string[];
  },
): Promise<Set<string>> {
  const unique = [...new Set(candidateIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (!unique.length) return new Set();
  const chatDelegate = (prisma as any)?.crossModelChat;
  if (!chatDelegate || typeof chatDelegate.findMany !== 'function') {
    return new Set(unique);
  }
  try {
    const rows = (await chatDelegate.findMany({
      where: {
        id: { in: unique },
        userId,
        ghostMode: false,
        isSupervisor: false,
        isProjectSupervisor: false,
        namedAgentId: null,
        ...(opts.includeArchived ? {} : { archivedAt: null }),
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
      },
      select: { id: true, projectId: true },
    })) as Array<{ id: string; projectId: string | null }>;
    if (!rows.length) return new Set();

    let surviving = rows;
    if (!opts.includeArchived) {
      const hidden = opts.hiddenProjectIds ?? await resolveArchiveHiddenProjectIds(userId);
      if (hidden.length > 0) {
        const hiddenSet = new Set(hidden);
        surviving = surviving.filter((r) => !r.projectId || !hiddenSet.has(r.projectId));
        if (!surviving.length) return new Set();
      }
    }

    if (!opts.projectId && opts.enforceCrossProjectOptOut) {
      const pids = [...new Set(surviving.map((r) => r.projectId).filter((p): p is string => !!p))];
      if (pids.length > 0) {
        const enabledProjects = new Set(await filterCrossProjectEnabledIds(pids, { includeArchived: opts.includeArchived }));
        return new Set(surviving.filter((r) => !r.projectId || enabledProjects.has(r.projectId)).map((r) => r.id));
      }
    }
    return new Set(surviving.map((r) => r.id));
  } catch {
    return new Set();
  }
}

/**
 * Structured SQL-backed + hybrid semantic search across a user's entire message
 * history (`crossmodel_messages` + `crossmodel_chats` + distilled summaries).
 *
 * Strictly owner-scoped (`c."userId" = $1`, parameterized SQL only, SUP-2
 * `c."namedAgentId" IS NULL`, private `ghostMode = false`, and non-supervisor
 * boundaries preserved). Supports both conceptual semantic recall (`query`) and
 * SQL-exact verbatim/timeline queries (`exactPhrase`, `dateFrom`/`dateTo`,
 * `role`, `chatTitle`, `sortBy`, `dedupeByChat: false`, `offset`).
 */
export async function searchPastChats(opts: SearchPastChatsOptions): Promise<PastChatRecallHit[]> {
  const userId = opts.userId;
  const query = String(opts.query ?? '').trim();
  const exactPhrase = String(opts.exactPhrase ?? '').trim();
  const chatTitle = String(opts.chatTitle ?? '').trim();
  const role = opts.role === 'user' || opts.role === 'assistant' ? opts.role : 'all';
  const fromDate = parseDateBound(opts.dateFrom, false);
  const toDate = parseDateBound(opts.dateTo, true);
  const hasStructuredFilter = Boolean(exactPhrase || chatTitle || fromDate || toDate || role !== 'all' || opts.projectId);
  if (!userId || (!query && !hasStructuredFilter)) return [];

  const limit = Math.max(1, Math.min(25, Math.floor(opts.limit ?? MAX_EPISODES)));
  const offset = Math.max(0, Math.min(200, Math.floor(opts.offset ?? 0)));
  const excludeChatId = opts.excludeChatId ?? null;
  const projectId = opts.projectId ?? null;
  const dedupeByChat = opts.dedupeByChat !== false;
  const sortBy: 'relevance' | 'newest' | 'oldest' =
    opts.sortBy === 'newest' || opts.sortBy === 'oldest' || opts.sortBy === 'relevance'
      ? opts.sortBy
      : (query ? 'relevance' : 'newest');

  // Semantic distilled-summary leg runs when `query` is set and the caller isn't
  // asking for message-level verbatim / role / oldest / paginated transcript rows.
  const runSemanticSummaries =
    Boolean(query) &&
    !exactPhrase &&
    role === 'all' &&
    dedupeByChat &&
    offset === 0 &&
    sortBy !== 'oldest';

  try {
    // Wave-9 F1: resolve archived folders + descendant subtrees once so chats
    // inside archived folders stay hidden unless `includeArchived: true`.
    const hiddenProjectIds = opts.includeArchived
      ? []
      : await resolveArchiveHiddenProjectIds(userId);
    if (!opts.includeArchived && projectId && hiddenProjectIds.includes(projectId)) {
      return [];
    }

    const unifiedPromise = runSemanticSummaries
      ? memSearch(
          [{ type: 'user', id: userId }],
          query,
          limit * 2,
          { sources: ['conversation'], purpose: 'episodic' },
        ).catch(() => [] as Awaited<ReturnType<typeof memSearch>>)
      : Promise.resolve([] as Awaited<ReturnType<typeof memSearch>>);

    const words = query
      ? query
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 3)
          .slice(0, 8)
      : [];

    // Build strictly parameterized SQL query over crossmodel_messages + crossmodel_chats.
    // $1 is ALWAYS userId — multi-tenant isolation enforced unconditionally.
    const shouldRunSql = words.length > 0 || hasStructuredFilter;
    const sqlPromise: Promise<EpisodeHit[]> = !shouldRunSql
      ? Promise.resolve([])
      : (() => {
          const params: unknown[] = [userId];
          const addParam = (val: unknown): string => {
            params.push(val);
            return `$${params.length}`;
          };

          const where: string[] = [
            `c."userId" = $1`,
            `c."namedAgentId" IS NULL`,
            `c."ghostMode" = false`,
            `c."isSupervisor" = false`,
            `c."isProjectSupervisor" = false`,
          ];
          if (!opts.includeArchived) {
            where.push(`c."archivedAt" IS NULL`);
            if (hiddenProjectIds.length > 0) {
              where.push(`(c."projectId" IS NULL OR NOT (c."projectId" = ANY(${addParam(hiddenProjectIds)}::text[])))`);
            }
          }
          if (excludeChatId) {
            where.push(`m."chatId" <> ${addParam(excludeChatId)}`);
          }
          if (projectId) {
            where.push(`c."projectId" = ${addParam(projectId)}`);
          }
          if (role !== 'all') {
            where.push(`m.role = ${addParam(role)}`);
          }
          if (fromDate) {
            where.push(`m."createdAt" >= ${addParam(fromDate)}`);
          }
          if (toDate) {
            where.push(`m."createdAt" <= ${addParam(toDate)}`);
          }
          if (chatTitle) {
            where.push(`STRPOS(LOWER(COALESCE(c.title, '')), LOWER(${addParam(chatTitle)})) > 0`);
          }
          if (exactPhrase) {
            where.push(`STRPOS(LOWER(m.content), LOWER(${addParam(exactPhrase)})) > 0`);
          }

          let rankExpr = `0::float8 AS rank`;
          if (words.length > 0) {
            const tsRef = addParam(words.join(' | '));
            where.push(`to_tsvector('english', m.content) @@ to_tsquery('english', ${tsRef})`);
            rankExpr = `ts_rank(to_tsvector('english', m.content), to_tsquery('english', ${tsRef})) AS rank`;
          }

          const orderBy =
            sortBy === 'oldest'
              ? `m."createdAt" ASC`
              : sortBy === 'newest' || words.length === 0
                ? `m."createdAt" DESC`
                : `rank DESC, m."createdAt" DESC`;

          const fetchLimit = dedupeByChat ? Math.min(100, limit * 3) : limit;
          const limitRef = addParam(fetchLimit);
          const offsetClause = offset > 0 ? ` OFFSET ${addParam(offset)}` : '';

          const sql = `SELECT m.id as "messageId", m."chatId" as "chatId", c.title as "chatTitle", m.role, m.content,
                  m."createdAt" as "createdAt",
                  ${rankExpr}
           FROM crossmodel_messages m
           JOIN crossmodel_chats c ON c.id = m."chatId"
           WHERE ${where.join('\n             AND ')}
           ORDER BY ${orderBy}
           LIMIT ${limitRef}${offsetClause}`;
          return prisma.$queryRawUnsafe(sql, ...params) as Promise<EpisodeHit[]>;
        })();

    const [unifiedHits, hits] = await Promise.all([unifiedPromise, sqlPromise]);
    const out: PastChatRecallHit[] = [];
    const seenChats = new Set<string>();
    const titleFilterLower = chatTitle.toLowerCase();

    // Validate ALL unified-memory conversation refs against live chat flags
    // (ghostMode, supervisor, namedAgent, archivedAt, optional projectId).
    // Wave-10 P2-1: normalize `thread:<chatId>` summary refs to `<chatId>` so
    // they match `crossmodel_chats.id` and deduplicate cleanly against `chatId`.
    const normalizeRef = (ref: string) => (ref.startsWith('thread:') ? ref.slice(7) : ref);
    let allowedUnifiedChats: Set<string> | null = null;
    if (unifiedHits.length > 0) {
      const ids = [...new Set(unifiedHits.map((h) => (h.ref ? normalizeRef(h.ref) : '')).filter((r): r is string => !!r && r !== excludeChatId))];
      allowedUnifiedChats = await filterAuthorizedEpisodicChatIds(userId, ids, {
        projectId,
        includeArchived: opts.includeArchived,
        enforceCrossProjectOptOut: false,
        hiddenProjectIds,
      });
    }

    // Wave-10 P1-5: scrub recall_past_chats results against the user's persistent
    // `__rejections` (consistent with ambient `buildEpisodicBlock`).
    let rejKw = new Set<string>();
    let rejMatcher: ((text: string, kw: string) => boolean) | null = null;
    const userMemDelegate = (prisma as any)?.userMemory;
    if (userMemDelegate && typeof userMemDelegate.findUnique === 'function') {
      try {
        const memRow = await userMemDelegate.findUnique({ where: { userId }, select: { facts: true } });
        const rawRej = (memRow?.facts as any)?.__rejections;
        if (rawRej) {
          const memGraph = await import('../langgraph/memory.graph');
          rejKw = memGraph.buildRejectionKeywords(memGraph.normalizeRejections(rawRej));
          rejMatcher = memGraph.matchesRejectionKeyword;
        }
      } catch { /* best-effort */ }
    }
    const isRejectedText = (text: string): boolean => {
      if (rejKw.size === 0 || !rejMatcher) return false;
      for (const kw of rejKw) {
        if (rejMatcher(text, kw)) return true;
      }
      return false;
    };

    for (const u of unifiedHits) {
      if (out.length >= limit) break;
      const cid = u.ref ? normalizeRef(u.ref) : '';
      if (!cid || cid === excludeChatId || (dedupeByChat && seenChats.has(cid))) continue;
      if (allowedUnifiedChats && !allowedUnifiedChats.has(cid)) continue;
      const rawCreated = u.createdAt ? new Date(u.createdAt) : new Date(0);
      const created = Number.isNaN(rawCreated.getTime()) ? new Date(0) : rawCreated;
      if (fromDate && created < fromDate) continue;
      if (toDate && created > toDate) continue;
      if (titleFilterLower && !String(u.title || '').toLowerCase().includes(titleFilterLower)) continue;
      if (isRejectedText(`${u.title || ''} ${u.content || ''}`)) continue;
      seenChats.add(cid);
      const iso = created.toISOString();
      out.push({
        chatId: cid,
        chatTitle: u.title || 'Untitled chat',
        date: iso.split('T')[0],
        timestamp: iso,
        source: 'summary',
        snippet: extractFocusedSnippet(u.content, exactPhrase || null, SNIPPET_MAX_CHARS),
      });
    }

    const snippetCap = exactPhrase || !dedupeByChat ? 500 : SNIPPET_MAX_CHARS;
    for (const h of hits) {
      if (out.length >= limit) break;
      if (dedupeByChat && seenChats.has(h.chatId)) continue;
      if (isRejectedText(`${h.chatTitle || ''} ${h.content || ''}`)) continue;
      seenChats.add(h.chatId);
      const iso = new Date(h.createdAt).toISOString();
      out.push({
        ...(h.messageId ? { messageId: h.messageId } : {}),
        chatId: h.chatId,
        chatTitle: h.chatTitle || 'Untitled chat',
        date: iso.split('T')[0],
        timestamp: iso,
        source: 'transcript',
        role: h.role,
        snippet: extractFocusedSnippet(h.content, exactPhrase || null, snippetCap),
      });
    }
    return out;
  } catch (err: any) {
    logger.debug(`episodic: searchPastChats failed (non-fatal): ${err?.message ?? err}`);
    return [];
  }
}

interface EpisodeHit {
  messageId?: string;
  chatId: string;
  chatTitle: string;
  role: string;
  content: string;
  createdAt: Date;
  rank: number;
}

/**
 * Search the user's OTHER chats for messages related to the current one.
 * Returns a formatted context block, or '' when the gate doesn't fire /
 * nothing relevant is found / anything fails (never blocks the query).
 */
export async function buildEpisodicBlock(
  userId: string,
  currentMessage: string,
  excludeChatId: string | null,
  opts?: { neuralReferencesPast?: boolean },
): Promise<string> {
  const shouldRecall = typeof opts?.neuralReferencesPast === 'boolean'
    ? opts.neuralReferencesPast
    : referencesPastConversation(currentMessage);
  if (!userId || !shouldRecall) return '';

  try {
    const search = (async () => {
      // Wave-9 F1: resolve archived folders + descendant subtrees so chats inside
      // archived folders never surface in ambient episodic recall.
      const hiddenProjectIds = await resolveArchiveHiddenProjectIds(userId);

      // TWO legs run CONCURRENTLY so a slow DashScope call can never starve
      // the Postgres-only leg inside the race window:
      // - unified leg: distilled conversation records (hybrid inside memSearch)
      //   catch PARAPHRASE that raw-text FTS never could;
      // - FTS leg over live messages: exact tokens + pre-distillation chats.
      const unifiedPromise = memSearch(
        [{ type: 'user', id: userId }], currentMessage, MAX_EPISODES * 2, { sources: ['conversation'], purpose: 'episodic' }
      ).catch(() => [] as Awaited<ReturnType<typeof memSearch>>);

      // plainto_tsquery ANDs all terms, which over-restricts long questions —
      // strip to the meatiest words and OR them via to_tsquery.
      const words = currentMessage
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(w => w.length >= 4)
        .slice(0, 8);
      const hiddenClause = hiddenProjectIds.length > 0
        ? `\n               AND (c."projectId" IS NULL OR NOT (c."projectId" = ANY($4::text[])))`
        : '';
      const ftsParams: unknown[] = hiddenProjectIds.length > 0
        ? [words.join(' | '), userId, excludeChatId, hiddenProjectIds]
        : [words.join(' | '), userId, excludeChatId];
      const ftsPromise: Promise<EpisodeHit[]> = words.length === 0
        ? Promise.resolve([])
        : prisma.$queryRawUnsafe(
            `SELECT m."chatId" as "chatId", c.title as "chatTitle", c."projectId" as "projectId", m.role, m.content,
                    m."createdAt" as "createdAt",
                    ts_rank(to_tsvector('english', m.content), to_tsquery('english', $1)) AS rank
             FROM crossmodel_messages m
             JOIN crossmodel_chats c ON c.id = m."chatId"
             WHERE c."userId" = $2
               AND c."archivedAt" IS NULL -- archived chats leave episodic recall (search-defaults rule)
               AND c."namedAgentId" IS NULL -- SUP-2: a named agent's conversation is its own memory, never a plain chat's recall
               AND c."ghostMode" = false -- private ghost chats never leak into ambient episodic recall
               AND c."isSupervisor" = false
               AND c."isProjectSupervisor" = false${hiddenClause}
               AND ($3::text IS NULL OR m."chatId" <> $3)
               AND to_tsvector('english', m.content) @@ to_tsquery('english', $1)
             ORDER BY rank DESC, m."createdAt" DESC
             LIMIT ${MAX_EPISODES * 3}`,
            ...ftsParams,
          ) as Promise<EpisodeHit[]>;
      const [unifiedHits, rawHits] = await Promise.all([unifiedPromise, ftsPromise]);

      // Enforce live chat flags (ghostMode, supervisor, namedAgent, archivedAt,
      // archived folder subtrees, and crossProjectMemory: false) on unified-memory conversation refs.
      const allowedUnified = unifiedHits.length > 0
        ? await filterAuthorizedEpisodicChatIds(
            userId,
            unifiedHits.map((h) => h.ref).filter((r): r is string => !!r && r !== excludeChatId),
            { includeArchived: false, enforceCrossProjectOptOut: true, hiddenProjectIds },
          )
        : new Set<string>();

      // Also drop ambient FTS hits belonging to `crossProjectMemory: false` projects.
      const ftsProjectIds = [...new Set(rawHits.map((h: any) => h.projectId).filter((p: any): p is string => typeof p === 'string' && p.length > 0))];
      const allowedFtsProjects = ftsProjectIds.length > 0
        ? new Set(await filterCrossProjectEnabledIds(ftsProjectIds))
        : null;
      const hits = allowedFtsProjects
        ? rawHits.filter((h: any) => !h.projectId || allowedFtsProjects.has(h.projectId))
        : rawHits;

      // Dedupe the unified leg per chat (a chat distills one record per
      // exchange — don't let one conversation fill every slot), drop the
      // current chat, and cap at MAX_EPISODES.
      const seenRefs = new Set<string>();
      const unified = unifiedHits.filter(h => {
        if (!h.ref || h.ref === excludeChatId || seenRefs.has(h.ref) || !allowedUnified.has(h.ref)) return false;
        seenRefs.add(h.ref);
        return true;
      }).slice(0, MAX_EPISODES);
      if (hits.length === 0 && unified.length === 0) return '';

      // FTS fills the REMAINING slots (one snippet per chat, skipping chats
      // the unified leg already covers) — exactly MAX_EPISODES total.
      const coveredChats = new Set(unified.map(h => h.ref));
      const byChat = new Map<string, EpisodeHit>();
      for (const h of hits) {
        if (unified.length + byChat.size >= MAX_EPISODES) break;
        if (coveredChats.has(h.chatId)) continue;
        if (!byChat.has(h.chatId)) byChat.set(h.chatId, h);
      }

      const lines: string[] = [
        '[RELATED PAST CONVERSATIONS — background reference from the user\'s earlier chats]',
      ];
      for (const u of unified.slice(0, MAX_EPISODES)) {
        const when = new Date(u.createdAt).toISOString().split('T')[0];
        const snippet = u.content.replace(/\s+/g, ' ').trim().substring(0, SNIPPET_MAX_CHARS);
        lines.push(`• (${when}) "${u.title}" — ${snippet}${u.content.length > SNIPPET_MAX_CHARS ? '…' : ''}`);
      }
      for (const h of byChat.values()) {
        const when = new Date(h.createdAt).toISOString().split('T')[0];
        const who = h.role === 'user' ? 'User' : 'Digby';
        const snippet = h.content.replace(/\s+/g, ' ').trim().substring(0, SNIPPET_MAX_CHARS);
        lines.push(`• (${when}, chat "${h.chatTitle}") ${who}: "${snippet}${h.content.length > SNIPPET_MAX_CHARS ? '…' : ''}"`);
      }
      lines.push(
        'Use these ONLY because the user referenced a past conversation. Quote/summarize what is relevant; if none of it matches what the user means, say you could not find that discussion rather than inventing one.'
      );
      return lines.join('\n');
    })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        search,
        new Promise<string>(resolve => {
          timer = setTimeout(() => resolve(''), EPISODIC_TIMEOUT_MS);
        }),
      ]);
    } finally {
      // Clear even when search rejects — a rejected race would otherwise leave
      // the 2s timer pending on every failed lookup
      if (timer) clearTimeout(timer);
    }
  } catch (err: any) {
    logger.debug(`episodic: search failed (non-fatal): ${err.message}`);
    return '';
  }
}
