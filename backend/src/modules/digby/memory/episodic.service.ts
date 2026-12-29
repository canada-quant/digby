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
import { redactInboundSecrets } from '../platform/secret-scan';
import { redactUrlCredentials } from '../../../utils/redact-credentials';

const MAX_EPISODES = 3;
const SNIPPET_MAX_CHARS = 400;
const SCROLL_DEFAULT_WINDOW = 5;
const SCROLL_MAX_WINDOW = 20;
const SCROLL_ANCHOR_MAX_CHARS = 12_000;
const SCROLL_NEIGHBOR_MAX_CHARS = 2_000;
// 4.5s: the hybrid leg (query embed + rerank) needs ~1.5-2.5s; the path is
// cue-gated so this only ever costs on messages that reference past chats.
const EPISODIC_TIMEOUT_MS = 4500;

/** Assistant tool calls that represent recall/search lookups rather than real work. */
export const RECALL_ECHO_TOOL_NAMES: ReadonlySet<string> = new Set([
  'recall_past_chats',
  'search_memory',
  'query_knowledge_graph',
]);

/** Origins / triggers that mark an automated / scheduled / cron chat (demoted below human recall). */
const AUTOMATED_ORIGIN_VALUES: ReadonlySet<string> = new Set([
  'schedule',
  'scheduled',
  'cron',
  'machine',
  'hook',
  'heartbeat',
  'automated',
]);

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
const AUTOMATED_CONTENT_PREFIX_RE = /^\s*\[(?:SCHEDULED RUN|MACHINE-TRIGGERED RUN|CRON(?:\s+RUN)?)\b/i;

/**
 * Redact secrets and strip ANSI escapes BEFORE any snippet windowing or
 * truncation so a crop boundary can never split a secret token prefix and
 * bypass redaction. Fail-open & pure.
 */
export function redactRecallText(raw: string | null | undefined): string {
  if (!raw) return '';
  const noAnsi = String(raw).replace(ANSI_ESCAPE_RE, '');
  try {
    return redactUrlCredentials(redactInboundSecrets(noAnsi));
  } catch {
    return noAnsi;
  }
}

function extractToolCallNamesFromRow(row: {
  parts?: unknown;
  tool_calls?: unknown;
  toolCalls?: unknown;
  metadata?: unknown;
}): string[] {
  const names: string[] = [];
  const pushName = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) names.push(v.trim());
  };

  if (Array.isArray(row.parts)) {
    for (const p of row.parts) {
      if (!p || typeof p !== 'object') continue;
      const rec = p as Record<string, unknown>;
      const type = String(rec.type ?? '').toLowerCase();
      if (type === 'tool_call' || type === 'tool' || type === 'tool_use') {
        pushName(rec.name ?? rec.tool ?? rec.toolName);
      }
    }
  }

  const rawCalls = Array.isArray(row.tool_calls)
    ? row.tool_calls
    : Array.isArray(row.toolCalls)
      ? row.toolCalls
      : [];
  for (const tc of rawCalls) {
    if (!tc || typeof tc !== 'object') continue;
    const rec = tc as Record<string, unknown>;
    const fn = rec.function as Record<string, unknown> | undefined;
    pushName(fn?.name ?? rec.name);
  }

  if (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) {
    const meta = row.metadata as Record<string, unknown>;
    const metaCalls = Array.isArray(meta.toolCalls)
      ? meta.toolCalls
      : Array.isArray(meta.toolsUsed)
        ? meta.toolsUsed
        : [];
    for (const item of metaCalls) {
      if (typeof item === 'string') pushName(item);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const fn = rec.function as Record<string, unknown> | undefined;
        pushName(fn?.name ?? rec.name ?? rec.tool);
      }
    }
  }
  return names;
}

/**
 * True for an assistant message whose ONLY recorded tool calls were recall/search
 * lookups (`recall_past_chats`, `search_memory`, `query_knowledge_graph`): it
 * contains the query terms only because a prior turn searched for them, not
 * because it produced primary history. Pure.
 */
export function isSearchEchoMessage(row: {
  role?: string | null;
  parts?: unknown;
  tool_calls?: unknown;
  toolCalls?: unknown;
  metadata?: unknown;
}): boolean {
  if (!row || row.role !== 'assistant') return false;
  const names = extractToolCallNamesFromRow(row);
  if (names.length === 0) return false;
  return names.every((name) => RECALL_ECHO_TOOL_NAMES.has(name));
}

/**
 * True when a recall row belongs to an automated/scheduled/cron/machine-triggered
 * conversation (demoted below human interactive chats in discovery ranking so
 * repetitive cron chatter never starves personal recall). Pure.
 */
export function isAutomatedRecallHit(row: {
  isScheduled?: boolean | null;
  origin?: string | null;
  chatOrigin?: string | null;
  metadata?: unknown;
  content?: string | null;
}): boolean {
  if (!row) return false;
  if (row.isScheduled === true) return true;
  const checkOrigin = (val: unknown): boolean =>
    typeof val === 'string' && AUTOMATED_ORIGIN_VALUES.has(val.trim().toLowerCase());
  if (checkOrigin(row.origin) || checkOrigin(row.chatOrigin)) return true;
  if (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) {
    const meta = row.metadata as Record<string, unknown>;
    if (meta.machineTriggered === true || meta.scheduled === true) return true;
    if (checkOrigin(meta.origin) || checkOrigin(meta.trigger) || checkOrigin(meta.source)) return true;
  }
  if (typeof row.content === 'string' && AUTOMATED_CONTENT_PREFIX_RE.test(row.content)) {
    return true;
  }
  return false;
}

/**
 * Stable-partition recall rows so human interactive chats always rank ahead of
 * automated/scheduled/cron rows while preserving relative order inside each
 * group (automated hits stay reachable when they are the only match). Pure.
 */
export function demoteAutomatedRecallHits<
  T extends { isScheduled?: boolean | null; origin?: string | null; chatOrigin?: string | null; metadata?: unknown; content?: string | null },
>(hits: ReadonlyArray<T>): T[] {
  const interactive: T[] = [];
  const automated: T[] = [];
  for (const h of hits) {
    if (isAutomatedRecallHit(h)) automated.push(h);
    else interactive.push(h);
  }
  return [...interactive, ...automated];
}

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
  automated?: boolean;
}

export interface SearchPastChatsOptions {
  userId: string;
  /** Semantic / full-text topic query. Optional when structured filters (exactPhrase, dateFrom, dateTo, chatTitle, role, chatId, browse) are provided. */
  query?: string | null;
  /** Restrict search/read to a single authorized chat id. */
  chatId?: string | null;
  /** Allow query-less browse of recent chats when true. */
  browse?: boolean;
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
  /** When true, bypasses shared L2 Redis embedding cache reads/writes for privacy. */
  ghostMode?: boolean;
}

export interface SearchPastChatsDetailedResult {
  hits: PastChatRecallHit[];
  queryRelaxed: boolean;
  suppressedEchoes: number;
}

export interface ScrollPastChatOptions {
  userId: string;
  chatId: string;
  aroundMessageId: string;
  /** Optional ISO timestamp hint used for nearest-anchor snapping if `aroundMessageId` was compacted/deleted. */
  anchorTimestamp?: string | Date | null;
  /** Messages before and after the anchor (default 5, range 1..20). */
  window?: number;
  includeArchived?: boolean;
}

export interface ScrolledChatMessage {
  messageId: string;
  role: string;
  content: string;
  date: string;
  timestamp: string;
  anchor?: boolean;
  truncated?: boolean;
  originalChars?: number;
}

export interface ScrollPastChatResult {
  ok: boolean;
  mode: 'scroll';
  chatId: string;
  chatTitle: string;
  anchorMessageId: string | null;
  requestedAnchorId: string;
  snapped: boolean;
  window: number;
  messagesBefore: number;
  messagesAfter: number;
  messages: ScrolledChatMessage[];
  warning?: string;
  error?: string;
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
 * Build a compact snippet capped to `maxChars`, running secret redaction BEFORE
 * snippet windowing so crop boundaries can never split a secret token prefix
 * and bypass redaction, and centering around `exactPhrase` when matched deep
 * inside a long message. Pure & exported for tests.
 */
export function extractFocusedSnippet(content: string, exactPhrase: string | null, maxChars = SNIPPET_MAX_CHARS): string {
  const redacted = redactRecallText(content);
  const clean = redacted.replace(/\s+/g, ' ').trim();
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
  const detailed = await searchPastChatsWithMeta(opts);
  return detailed.hits;
}

/**
 * Structured SQL-backed + hybrid semantic search across a user's entire message
 * history (`crossmodel_messages` + `crossmodel_chats` + distilled summaries),
 * returning query-relaxation and search-echo telemetry alongside the hits.
 */
export async function searchPastChatsWithMeta(opts: SearchPastChatsOptions): Promise<SearchPastChatsDetailedResult> {
  const empty: SearchPastChatsDetailedResult = { hits: [], queryRelaxed: false, suppressedEchoes: 0 };
  const userId = opts.userId;
  const query = String(opts.query ?? '').trim();
  const chatId = opts.chatId ? String(opts.chatId).trim() : null;
  const exactPhrase = String(opts.exactPhrase ?? '').trim();
  const chatTitle = String(opts.chatTitle ?? '').trim();
  const role = opts.role === 'user' || opts.role === 'assistant' ? opts.role : 'all';
  const fromDate = parseDateBound(opts.dateFrom, false);
  const toDate = parseDateBound(opts.dateTo, true);
  const hasStructuredFilter = Boolean(
    chatId || opts.browse || exactPhrase || chatTitle || fromDate || toDate || role !== 'all' || opts.projectId,
  );
  if (!userId || (!query && !hasStructuredFilter)) return empty;

  const limit = Math.max(1, Math.min(25, Math.floor(opts.limit ?? MAX_EPISODES)));
  const offset = Math.max(0, Math.min(200, Math.floor(opts.offset ?? 0)));
  const excludeChatId = chatId ? null : (opts.excludeChatId ?? null);
  const projectId = opts.projectId ?? null;
  const dedupeByChat = chatId ? false : opts.dedupeByChat !== false;
  const sortBy: 'relevance' | 'newest' | 'oldest' =
    opts.sortBy === 'newest' || opts.sortBy === 'oldest' || opts.sortBy === 'relevance'
      ? opts.sortBy
      : (query ? 'relevance' : 'newest');

  // Semantic distilled-summary leg runs when `query` is set and the caller isn't
  // asking for single-chat / verbatim / role / oldest / paginated transcript rows.
  const runSemanticSummaries =
    Boolean(query) &&
    !chatId &&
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
      return empty;
    }

    const unifiedPromise = runSemanticSummaries
      ? memSearch(
          [{ type: 'user', id: userId }],
          query,
          limit * 2,
          { sources: ['conversation'], purpose: 'episodic', ...(opts.ghostMode === true ? { ghostMode: true } : {}) },
        ).catch(() => [] as Awaited<ReturnType<typeof memSearch>>)
      : Promise.resolve([] as Awaited<ReturnType<typeof memSearch>>);

    const words = query
      ? query
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 3)
          .slice(0, 8)
      : [];

    const runSql = async (tsOperator: '&' | '|'): Promise<EpisodeHit[]> => {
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
      if (chatId) {
        where.push(`m."chatId" = ${addParam(chatId)}`);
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
        const tsRef = addParam(words.join(` ${tsOperator} `));
        where.push(`to_tsvector('english', m.content) @@ to_tsquery('english', ${tsRef})`);
        rankExpr = `ts_rank(to_tsvector('english', m.content), to_tsquery('english', ${tsRef})) AS rank`;
      }

      const orderBy =
        sortBy === 'oldest'
          ? `m."createdAt" ASC`
          : sortBy === 'newest' || words.length === 0
            ? `m."createdAt" DESC`
            : `rank DESC, m."createdAt" DESC`;

      const fetchLimit = dedupeByChat || sortBy === 'relevance' ? Math.min(150, Math.max(limit * 4, 24)) : limit;
      const limitRef = addParam(fetchLimit);
      const offsetClause = offset > 0 ? ` OFFSET ${addParam(offset)}` : '';

      const sql = `SELECT m.id as "messageId", m."chatId" as "chatId", c.title as "chatTitle", m.role, m.content,
              m.parts, m.metadata,
              m."createdAt" as "createdAt",
              EXISTS (SELECT 1 FROM coding_schedules cs WHERE cs."sessionId" = c.id) AS "isScheduled",
              ${rankExpr}
       FROM crossmodel_messages m
       JOIN crossmodel_chats c ON c.id = m."chatId"
       WHERE ${where.join('\n             AND ')}
       ORDER BY ${orderBy}
       LIMIT ${limitRef}${offsetClause}`;
      return (await prisma.$queryRawUnsafe(sql, ...params)) as EpisodeHit[];
    };

    const shouldRunSql = words.length > 0 || hasStructuredFilter;
    // Strict AND first for multi-word queries; single-step OR relaxation below if 0 surviving hits.
    const initialOperator: '&' | '|' = words.length >= 2 ? '&' : '|';
    const sqlPromise: Promise<EpisodeHit[]> = shouldRunSql ? runSql(initialOperator) : Promise.resolve([]);

    const [unifiedHits, initialHits] = await Promise.all([unifiedPromise, sqlPromise]);

    let suppressedEchoes = 0;
    const filterEchoes = (rows: EpisodeHit[]): EpisodeHit[] => {
      const kept: EpisodeHit[] = [];
      for (const r of rows) {
        if (isSearchEchoMessage(r)) {
          suppressedEchoes += 1;
          continue;
        }
        kept.push(r);
      }
      return kept;
    };

    let sqlHits = filterEchoes(Array.isArray(initialHits) ? initialHits : []);
    let queryRelaxed = false;

    // Single-step AND → OR relaxation when strict multi-term match yields 0 surviving SQL hits.
    if (shouldRunSql && words.length >= 2 && initialOperator === '&' && sqlHits.length === 0) {
      const relaxedRows = await runSql('|');
      sqlHits = filterEchoes(Array.isArray(relaxedRows) ? relaxedRows : []);
      queryRelaxed = true;
    }

    // Demote automated/scheduled chats below human interactive chats on relevance discovery
    // BEFORE deduplication and limit slicing so cron chatter never starves personal recall.
    if (sortBy === 'relevance') {
      sqlHits = demoteAutomatedRecallHits(sqlHits);
    }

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
        chatTitle: redactRecallText(u.title || 'Untitled chat') || 'Untitled chat',
        date: iso.split('T')[0],
        timestamp: iso,
        source: 'summary',
        snippet: extractFocusedSnippet(u.content, exactPhrase || null, SNIPPET_MAX_CHARS),
      });
    }

    const snippetCap = exactPhrase || !dedupeByChat ? 500 : SNIPPET_MAX_CHARS;
    for (const h of sqlHits) {
      if (out.length >= limit) break;
      if (dedupeByChat && seenChats.has(h.chatId)) continue;
      if (isRejectedText(`${h.chatTitle || ''} ${h.content || ''}`)) continue;
      seenChats.add(h.chatId);
      const iso = new Date(h.createdAt).toISOString();
      const automated = isAutomatedRecallHit(h);
      out.push({
        ...(h.messageId ? { messageId: h.messageId } : {}),
        chatId: h.chatId,
        chatTitle: redactRecallText(h.chatTitle || 'Untitled chat') || 'Untitled chat',
        date: iso.split('T')[0],
        timestamp: iso,
        source: 'transcript',
        role: h.role,
        snippet: extractFocusedSnippet(h.content, exactPhrase || null, snippetCap),
        ...(automated ? { automated: true } : {}),
      });
    }
    return { hits: out, queryRelaxed, suppressedEchoes };
  } catch (err: any) {
    logger.debug(`episodic: searchPastChats failed (non-fatal): ${err?.message ?? err}`);
    return empty;
  }
}

function parseNumericIdSuffix(id: string): number | null {
  const m = /(\d+)$/.exec(String(id || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Resolve an anchor index within an ordered chat message list, snapping to the
 * nearest surviving message by timestamp, numeric ID proximity, or lexicographic
 * position when the exact `aroundMessageId` was compacted or deleted. Pure.
 */
export function resolveAnchorIndexWithSnap(
  rows: ReadonlyArray<{ messageId: string; createdAt: Date | string }>,
  aroundMessageId: string,
  anchorTimestamp?: string | Date | null,
): { index: number; snapped: boolean } {
  if (!rows.length) return { index: -1, snapped: false };
  const exact = rows.findIndex((r) => r.messageId === aroundMessageId);
  if (exact >= 0) return { index: exact, snapped: false };

  // 1. Timestamp snapping (explicit hint or ISO-parseable anchor ID).
  const targetDate =
    parseDateBound(anchorTimestamp, false) ??
    (/^\d{4}-\d{2}-\d{2}/.test(aroundMessageId) ? parseDateBound(aroundMessageId, false) : null);
  if (targetDate) {
    const targetMs = targetDate.getTime();
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const ms = new Date(rows[i].createdAt).getTime();
      const dist = Number.isFinite(ms) ? Math.abs(ms - targetMs) : Infinity;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return { index: bestIdx, snapped: true };
  }

  // 2. Numeric ID proximity snapping (e.g. msg-12 between msg-10 and msg-15).
  const targetNum = parseNumericIdSuffix(aroundMessageId);
  if (targetNum !== null) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const n = parseNumericIdSuffix(rows[i].messageId);
      if (n === null) continue;
      const dist = Math.abs(n - targetNum);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) return { index: bestIdx, snapped: true };
  }

  // 3. Fallback: nearest lexicographical / latest surviving message.
  let bestIdx = rows.length - 1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].messageId >= aroundMessageId) {
      bestIdx = i;
      break;
    }
  }
  return { index: bestIdx, snapped: true };
}

/**
 * Anchored ±window scroll around a specific message ID inside an authorized
 * user chat, with nearest-anchor snapping when the exact message ID was
 * compacted or deleted, search-echo filtering of non-anchor echoes, and
 * redact-before-window secret scrubbing.
 */
export async function scrollPastChatMessages(opts: ScrollPastChatOptions): Promise<ScrollPastChatResult> {
  const windowSize = Math.max(
    1,
    Math.min(SCROLL_MAX_WINDOW, Math.floor(Number(opts.window) || SCROLL_DEFAULT_WINDOW)),
  );
  const baseFail = (error: string): ScrollPastChatResult => ({
    ok: false,
    mode: 'scroll',
    chatId: opts.chatId,
    chatTitle: '',
    anchorMessageId: null,
    requestedAnchorId: opts.aroundMessageId,
    snapped: false,
    window: windowSize,
    messagesBefore: 0,
    messagesAfter: 0,
    messages: [],
    error,
  });

  if (!opts.userId || !opts.chatId || !opts.aroundMessageId) {
    return baseFail('chatId and aroundMessageId are required for scroll mode.');
  }

  try {
    const hiddenProjectIds = opts.includeArchived ? [] : await resolveArchiveHiddenProjectIds(opts.userId);
    const params: unknown[] = [opts.userId, opts.chatId];
    const addParam = (val: unknown): string => {
      params.push(val);
      return `$${params.length}`;
    };

    const where: string[] = [
      `c."userId" = $1`,
      `c.id = $2`,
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

    const sql = `SELECT m.id as "messageId", m."chatId" as "chatId", c.title as "chatTitle", m.role, m.content,
            m.parts, m.metadata, m."createdAt" as "createdAt"
     FROM crossmodel_messages m
     JOIN crossmodel_chats c ON c.id = m."chatId"
     WHERE ${where.join('\n       AND ')}
     ORDER BY m."createdAt" ASC, m.id ASC
     LIMIT 1000`;

    const rows = (await prisma.$queryRawUnsafe(sql, ...params)) as EpisodeHit[];
    if (!Array.isArray(rows) || rows.length === 0) {
      return baseFail(`No authorized messages found in chat "${opts.chatId}".`);
    }

    const filtered = rows.filter((r) => r.messageId === opts.aroundMessageId || !isSearchEchoMessage(r));
    const ordered = filtered.length > 0 ? filtered : rows;
    const { index: anchorIdx, snapped } = resolveAnchorIndexWithSnap(
      ordered.map((r) => ({ messageId: r.messageId ?? '', createdAt: r.createdAt })),
      opts.aroundMessageId,
      opts.anchorTimestamp,
    );
    if (anchorIdx < 0) {
      return baseFail(`Could not locate anchor message "${opts.aroundMessageId}" in chat "${opts.chatId}".`);
    }

    const start = Math.max(0, anchorIdx - windowSize);
    const end = Math.min(ordered.length, anchorIdx + windowSize + 1);
    const slice = ordered.slice(start, end);
    const anchorRow = ordered[anchorIdx];
    const resolvedAnchorId = anchorRow.messageId ?? opts.aroundMessageId;
    const safeTitle = redactRecallText(anchorRow.chatTitle || 'Untitled chat') || 'Untitled chat';

    const messages: ScrolledChatMessage[] = slice.map((m) => {
      const isAnchor = m.messageId === resolvedAnchorId;
      // Redact BEFORE applying content cap so boundary crops never break secret patterns.
      const redacted = redactRecallText(m.content);
      const maxLen = isAnchor ? SCROLL_ANCHOR_MAX_CHARS : SCROLL_NEIGHBOR_MAX_CHARS;
      const truncated = redacted.length > maxLen;
      const content = truncated ? `${redacted.slice(0, maxLen)}…` : redacted;
      const iso = new Date(m.createdAt).toISOString();
      return {
        messageId: m.messageId ?? '',
        role: m.role,
        content,
        date: iso.split('T')[0],
        timestamp: iso,
        ...(isAnchor ? { anchor: true } : {}),
        ...(truncated ? { truncated: true, originalChars: redacted.length } : {}),
      };
    });

    return {
      ok: true,
      mode: 'scroll',
      chatId: opts.chatId,
      chatTitle: safeTitle,
      anchorMessageId: resolvedAnchorId,
      requestedAnchorId: opts.aroundMessageId,
      snapped,
      window: windowSize,
      messagesBefore: start,
      messagesAfter: Math.max(0, ordered.length - end),
      messages,
      ...(snapped
        ? {
            warning: `Message "${opts.aroundMessageId}" was not found (compacted or deleted); scrolled to nearest surviving anchor "${resolvedAnchorId}".`,
          }
        : {}),
    };
  } catch (err: any) {
    logger.debug(`episodic: scrollPastChatMessages failed (non-fatal): ${err?.message ?? err}`);
    return baseFail(`Failed to scroll chat messages: ${err?.message ?? 'unknown error'}`);
  }
}

interface EpisodeHit {
  messageId?: string;
  chatId: string;
  chatTitle: string;
  role: string;
  content: string;
  parts?: unknown;
  metadata?: unknown;
  isScheduled?: boolean | null;
  origin?: string | null;
  chatOrigin?: string | null;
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
  opts?: { neuralReferencesPast?: boolean; ghostMode?: boolean },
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
        [{ type: 'user', id: userId }], currentMessage, MAX_EPISODES * 2,
        { sources: ['conversation'], purpose: 'episodic', ...(opts?.ghostMode === true ? { ghostMode: true } : {}) },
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
        const safeTitle = redactRecallText(u.title || "Untitled");
        const safeContent = redactRecallText(u.content || "").replace(/\s+/g, " ").trim();
        const snippet = safeContent.substring(0, SNIPPET_MAX_CHARS);
        lines.push(`• (${when}) "${safeTitle}" — ${snippet}${safeContent.length > SNIPPET_MAX_CHARS ? "…" : ""}`);
      }
      for (const h of byChat.values()) {
        const when = new Date(h.createdAt).toISOString().split('T')[0];
        const who = h.role === 'user' ? 'User' : 'Digby';
        const safeTitle = redactRecallText(h.chatTitle || "Untitled");
        const safeContent = redactRecallText(h.content || "").replace(/\s+/g, " ").trim();
        const snippet = safeContent.substring(0, SNIPPET_MAX_CHARS);
        lines.push(`• (${when}, chat "${safeTitle}") ${who}: "${snippet}${safeContent.length > SNIPPET_MAX_CHARS ? "…" : ""}"`);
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
