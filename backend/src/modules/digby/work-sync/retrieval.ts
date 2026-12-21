/**
 * AGT-8 — RETRIEVAL with the source permissions applied INSIDE the query
 * (docs/WORK_SYNC.md "Retrieval").
 *
 * Both legs (pgvector cosine and tsvector keyword) select from ONE visibility
 * predicate, evaluated by Postgres before any ranking or LIMIT:
 *
 *   personal source → s.kind = 'personal' AND s."ownerUserId" = <requester>
 *   org source      → s.kind = 'org'
 *                     AND <requester holds ≥ 1 resolved principal>
 *                     AND <requester is an active member of the source's org, when it names one>
 *                     AND the item's ACL is current (aclStale = false)
 *                     AND EXISTS a work_sync_item_principals row for the item
 *                         whose principal is one of the requester's
 *
 * The semantic leg MATERIALIZES the visible chunk set first, then orders by
 * distance: there is no approximate index to rank before filtering, so rows
 * the requester may not see can never crowd visible rows out of the top-k,
 * and nothing about them — not a count, not a snippet, not a name — leaves
 * the database. The result carries only visible rows; there is no "N more
 * hidden" figure anywhere.
 *
 * The requester is ALWAYS the person the answer is for: the signed-in user on
 * their own turn, the PARTICIPANT on a shared-chat turn, the team member on a
 * team-agent run (work-files-tool.ts resolves it) — never a chat or agent
 * owner standing in for them.
 */

import prisma from '../../../config/database';
import { logExternal } from '../../../utils/log-level';
import { resolvePrincipals } from './principals.service';
import { isProvider, WORK_SYNC_LIMITS, type WorkSyncProvider } from './work-sync-config';

export interface WorkSearchHit {
  chunkId: string;
  itemId: string;
  sourceId: string;
  sourceKind: 'personal' | 'org';
  sourceName: string;
  provider: WorkSyncProvider;
  name: string;
  mimeType: string;
  webUrl: string | null;
  path: string | null;
  modifiedAt: Date | null;
  content: string;
  score: number;
}

export interface WorkSearchOptions {
  requesterUserId: string;
  query: string;
  topK?: number;
  /** 'org_only' leaves personal sources out (shared-chat participant turns). */
  scope?: 'all' | 'org_only';
  provider?: WorkSyncProvider;
  /** Skip the query embedding entirely (keyword leg only). */
  keywordOnly?: boolean;
}

export interface RetrievalDeps {
  query<T = any>(sql: string, ...params: unknown[]): Promise<T[]>;
  embed(query: string): Promise<number[] | null>;
  principals(userId: string): Promise<string[]>;
  now(): number;
}

const defaultDeps: RetrievalDeps = {
  query: (sql, ...params) => prisma.$queryRawUnsafe(sql, ...params) as any,
  async embed(query) {
    const { embedTexts } = await import('../rag.service');
    const [v] = await embedTexts([query], 'dashscope', { bucket: 'query', timeoutMs: 8_000 });
    return Array.isArray(v) ? v : null;
  },
  async principals(userId) {
    return (await resolvePrincipals(userId)).principals;
  },
  now: () => Date.now(),
};

let deps: RetrievalDeps = defaultDeps;
/** Tests only. */
export function __setRetrievalDepsForTests(d: Partial<RetrievalDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

/**
 * The visibility predicate, shared VERBATIM by both legs. `fresh` is the
 * staleness cutoff: an org source that has not synced successfully since then
 * (paused, broken token, provider down) stops serving — its revocations are
 * no longer propagating, so its snapshot is no longer trusted (fail closed).
 */
export function visibilityPredicate(p: { user: string; principals: string; personal: string; provider: string; fresh: string }): string {
  return `(
    (${p.provider} = '' OR s.provider = ${p.provider})
    AND i.status = 'indexed'
    AND (
      (${p.personal} AND s.kind = 'personal' AND s."ownerUserId" = ${p.user})
      OR (
        s.kind = 'org'
        AND s.status = 'active'
        AND s."lastSuccessAt" IS NOT NULL AND s."lastSuccessAt" > (${p.fresh}::timestamptz AT TIME ZONE 'UTC')
        AND cardinality(${p.principals}::text[]) > 0
        AND i."aclStale" = false
        AND (s."organizationId" IS NULL OR EXISTS (
          SELECT 1 FROM memberships m
          WHERE m."organizationId" = s."organizationId" AND m."userId" = ${p.user} AND m."deprovisionedAt" IS NULL
        ))
        AND EXISTS (
          SELECT 1 FROM work_sync_item_principals ap
          WHERE ap."itemId" = i.id AND ap.principal = ANY(${p.principals}::text[])
        )
      )
    )
  )`;
}

const SELECT_COLS = `c.id AS "chunkId", c."itemId", c."sourceId", s.kind AS "sourceKind", s.name AS "sourceName", s.provider,
  i.name, i."mimeType", i."webUrl", i.path, i."modifiedAt", c.content`;

export function semanticSql(): string {
  return `WITH visible AS MATERIALIZED (
    SELECT c.id
    FROM work_sync_chunks c
    JOIN work_sync_items i ON i.id = c."itemId"
    JOIN work_sync_sources s ON s.id = c."sourceId"
    WHERE c.embedding IS NOT NULL
      AND ${visibilityPredicate({ user: '$2', principals: '$3', personal: '$4', provider: '$5', fresh: '$7' })}
  )
  SELECT ${SELECT_COLS}, (1 - (c.embedding <=> $1::vector)) AS score
  FROM visible v
  JOIN work_sync_chunks c ON c.id = v.id
  JOIN work_sync_items i ON i.id = c."itemId"
  JOIN work_sync_sources s ON s.id = c."sourceId"
  ORDER BY c.embedding <=> $1::vector
  LIMIT $6`;
}

export function keywordSql(): string {
  return `SELECT ${SELECT_COLS}, ts_rank(to_tsvector('english', c.content), plainto_tsquery('english', $1)) AS score
  FROM work_sync_chunks c
  JOIN work_sync_items i ON i.id = c."itemId"
  JOIN work_sync_sources s ON s.id = c."sourceId"
  WHERE to_tsvector('english', c.content) @@ plainto_tsquery('english', $1)
    AND ${visibilityPredicate({ user: '$2', principals: '$3', personal: '$4', provider: '$5', fresh: '$7' })}
  ORDER BY score DESC
  LIMIT $6`;
}

function rrf(lists: any[][], k = 60): Map<string, { row: any; score: number }> {
  const out = new Map<string, { row: any; score: number }>();
  for (const list of lists) {
    list.forEach((row, rank) => {
      const prev = out.get(row.chunkId);
      const add = 1 / (k + rank + 1);
      out.set(row.chunkId, { row: prev?.row ?? row, score: (prev?.score ?? 0) + add });
    });
  }
  return out;
}

/**
 * Search the requester's visible synced files. Returns at most topK hits, at
 * most two chunks per file (so one long file cannot fill the list). Never
 * throws: a database / embedding failure degrades (keyword only, then []).
 */
export async function searchWorkFiles(opts: WorkSearchOptions): Promise<WorkSearchHit[]> {
  const q = String(opts.query ?? '').trim().slice(0, WORK_SYNC_LIMITS.queryMax);
  if (!q || !opts.requesterUserId) return [];
  const topK = Math.max(1, Math.min(Math.floor(opts.topK ?? WORK_SYNC_LIMITS.searchTopKDefault), WORK_SYNC_LIMITS.searchTopKMax));
  const candidates = topK * 4;
  const personal = opts.scope !== 'org_only';
  let principals: string[] = [];
  try {
    principals = await deps.principals(opts.requesterUserId);
  } catch {
    principals = []; // fail closed: no org results
  }
  const fresh = new Date(deps.now() - WORK_SYNC_LIMITS.orgFreshnessMs).toISOString(); // UTC, cast in SQL — Prisma stores DateTime as UTC in timestamp(3)
  const params = [opts.requesterUserId, principals, personal, opts.provider ?? '', candidates, fresh] as const;
  let semantic: any[] = [];
  let keyword: any[] = [];
  try {
    if (!opts.keywordOnly) {
      let vec: number[] | null = null;
      try { vec = await deps.embed(q); } catch { vec = null; }
      if (vec && vec.length) semantic = await deps.query(semanticSql(), `[${vec.join(',')}]`, ...params);
    }
    keyword = await deps.query(keywordSql(), q, ...params);
  } catch (err: any) {
    logExternal(`work-sync search failed: ${String(err?.message ?? err).slice(0, 120)} — no work-file results`);
    if (!semantic.length && !keyword.length) return [];
  }
  const merged = [...rrf([semantic, keyword]).values()].sort((a, b) => b.score - a.score);
  const perItem = new Map<string, number>();
  const out: WorkSearchHit[] = [];
  for (const { row, score } of merged) {
    const n = perItem.get(row.itemId) ?? 0;
    if (n >= 2) continue;
    perItem.set(row.itemId, n + 1);
    out.push({
      chunkId: String(row.chunkId), itemId: String(row.itemId), sourceId: String(row.sourceId),
      sourceKind: row.sourceKind === 'org' ? 'org' : 'personal', sourceName: String(row.sourceName ?? ''),
      provider: isProvider(row.provider) ? row.provider : 'microsoft',
      name: String(row.name ?? ''), mimeType: String(row.mimeType ?? ''),
      webUrl: typeof row.webUrl === 'string' ? row.webUrl : null, path: typeof row.path === 'string' ? row.path : null,
      modifiedAt: row.modifiedAt ? new Date(row.modifiedAt) : null,
      content: String(row.content ?? ''), score,
    });
    if (out.length >= topK) break;
  }
  return out;
}
