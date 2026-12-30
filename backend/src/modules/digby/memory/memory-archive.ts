/**
 * UNIFIED MEMORY — COLD TIER (digby_memory_archive, owner 2026-10-20: "archive
 * instead of delete when a store is full").
 *
 * Before: when a scope was full, unified-memory enforceScopeCap ran ONE
 * anti-join `DELETE … WHERE id NOT IN (newest-N keep set)` and the evicted rows
 * were gone for good (prod 2026-09-24: ~18k session rows evicted per day — a
 * lane's compaction summaries, worker digests and offloaded tool output that
 * search_memory had promised were "retrievable").
 *
 * Now the same eviction is ONE atomic statement that MOVES the rows:
 *   WITH moved AS (DELETE FROM digby_memory WHERE <today's predicate> RETURNING …)
 *   INSERT INTO digby_memory_archive (…) SELECT …, <reason> FROM moved
 * The hot store's cap, keep order and search cost are unchanged — only where an
 * evicted row lands changes. The archive is TEXT ONLY (no embedding, no HNSW):
 * a cold row is reachable through full-text search only (memSearchArchive), and
 * only the explicit search_memory tool tops up from it — never the per-turn
 * injected blocks. Retention bounds it: session rows 30 d, every other scope
 * 365 d (runMemoryArchiveRetention, a daily worker cron).
 *
 * Deletions that are a user's or an owner's intent (a chat / session / project
 * deleted, a ref explicitly removed) stay REAL deletions and clear the archived
 * copies too (unified-memory memClear / memDeleteRefs / an empty memReplaceRef).
 * A cap that evicts WHOLE refs (the code index's tiered cap, 2026-10-23) is an
 * eviction, so it archives too (memArchiveRefs → archiveRefsEvictionSql: one
 * archived generation per ref) — except refs with no live file behind them,
 * which it deletes and purges (memDeleteRefs); a file later deleted from the
 * checkout loses its archived copy (the code index tracks what its cap
 * archived, plus a daily complete-listing backstop, memPurgeArchivedRefsExcept).
 *
 * Pure SQL builders + the retention job live here; the write/read integration
 * lives in unified-memory.service.ts (which imports this leaf — never the
 * reverse, so there is no import cycle).
 *
 * Kill switch MEMORY_ARCHIVE_DISABLED=1: the cap sweep is today's plain DELETE
 * byte-for-byte. The table, the purges and the retention job keep running over
 * whatever was archived before the switch flipped (a user's deletion must still
 * clear old archived copies).
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { guardCreateIndexSql, guardCreateTableSql } from './ddl-guard';

export const MEMORY_ARCHIVE_TABLE = 'digby_memory_archive';
/** Archived SESSION rows are kept this long (by archived_at). */
export const ARCHIVE_SESSION_RETENTION_DAYS = 30;
/** Archived rows of every other scope (user / project / chat) are kept this long. */
export const ARCHIVE_RETENTION_DAYS = 365;
export const ARCHIVE_RETENTION_BATCH_DEFAULT = 5000;
export const ARCHIVE_RETENTION_MAX_BATCHES_DEFAULT = 10;
/** Wall-clock bound for the search_memory cold leg (gate + FTS) — past it the hot result stands. */
export const ARCHIVE_SEARCH_TIMEOUT_MS = 1500;
/** The label a cold hit carries in the search_memory output. */
export const ARCHIVED_LABEL = '[archived]';

/** The columns an eviction moves hot → cold: digby_memory minus the embedding. */
export const ARCHIVE_MOVED_COLUMNS: readonly string[] = [
  'id', 'scope_type', 'scope_id', 'user_id', 'source', 'ref', 'title', 'content', 'created_at', 'last_hit_at',
];

/**
 * Idempotent DDL, run from unified-memory ensureTable() after the hot table's
 * own DDL. Same column types as digby_memory (minus the embedding) plus
 * archived_at / archive_reason. Indexes: scope lookup (search + purges),
 * archived_at (retention), and the SAME FTS expression as digby_mem_fts_idx so
 * the cold leg's @@ predicate can use it.
 */
export const ARCHIVE_DDL: readonly string[] = [
  guardCreateTableSql(
    'digby_memory_archive',
    `CREATE TABLE IF NOT EXISTS digby_memory_archive (
          id text PRIMARY KEY,
          scope_type text NOT NULL,
          scope_id text NOT NULL,
          user_id text,
          source text NOT NULL,
          ref text,
          title text,
          content text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          last_hit_at timestamptz,
          archived_at timestamptz NOT NULL DEFAULT now(),
          archive_reason text
        )`,
  ),
  guardCreateIndexSql(
    'digby_memory_archive',
    'digby_mem_archive_scope_idx',
    `CREATE INDEX IF NOT EXISTS digby_mem_archive_scope_idx ON digby_memory_archive (scope_type, scope_id)`,
  ),
  guardCreateIndexSql(
    'digby_memory_archive',
    'digby_mem_archive_archived_at_idx',
    `CREATE INDEX IF NOT EXISTS digby_mem_archive_archived_at_idx ON digby_memory_archive (archived_at)`,
  ),
  guardCreateIndexSql(
    'digby_memory_archive',
    'digby_mem_archive_fts_idx',
    `CREATE INDEX IF NOT EXISTS digby_mem_archive_fts_idx ON digby_memory_archive USING gin (to_tsvector('english', coalesce(title,'') || ' ' || content))`,
  ),
];

/** Existence probe — the concurrent-boot fallback (two processes racing the
 *  same CREATE … IF NOT EXISTS can fail one of them on a catalog unique key). */
export const ARCHIVE_EXISTS_SQL = `SELECT to_regclass('digby_memory_archive') IS NOT NULL AS ok`;

/**
 * Wrap an eviction DELETE (built by enforceScopeCap, unchanged) so its rows
 * move into the archive in the same statement. `reasonParam` is the 1-based
 * index of the archive_reason bind parameter (after the DELETE's own params).
 * The statement's row count is the INSERT's — every moved row is inserted (ids
 * are random UUIDs; ON CONFLICT only guards a re-archived id), so it is the
 * eviction count the existing metric reports.
 */
export function archiveEvictionSql(deleteSql: string, reasonParam: number): string {
  const cols = ARCHIVE_MOVED_COLUMNS.join(', ');
  return `WITH moved AS (${deleteSql} RETURNING ${cols}) INSERT INTO digby_memory_archive (${cols}, archive_reason) SELECT ${cols}, $${reasonParam}::text FROM moved ON CONFLICT (id) DO NOTHING`;
}

/**
 * A cap eviction of WHOLE refs (the code index's tiered row cap, 2026-10-23):
 * ONE statement that drops those refs' previous archived generation and moves
 * their hot rows into the archive, so a ref the cap evicts, re-embeds and
 * evicts again holds ONE archived copy (the latest), never a growing pile.
 * The `prior` CTE runs to completion even though nothing reads it; it cannot
 * see the rows this statement inserts (one snapshot), so it never deletes the
 * new generation. Params: $1 scope_type, $2 scope_id, $3 source, $4 refs
 * text[], $5 archive_reason. Row count = the rows moved.
 */
export function archiveRefsEvictionSql(): string {
  const cols = ARCHIVE_MOVED_COLUMNS.join(', ');
  const pred = 'scope_type = $1 AND scope_id = $2 AND source = $3 AND ref = ANY($4::text[])';
  return `WITH prior AS (DELETE FROM digby_memory_archive WHERE ${pred}), moved AS (DELETE FROM digby_memory WHERE ${pred} RETURNING ${cols}) INSERT INTO digby_memory_archive (${cols}, archive_reason) SELECT ${cols}, $5::text FROM moved ON CONFLICT (id) DO NOTHING`;
}

/** Purge every archived row of one scope (the scope itself was deleted). Params: $1 scope_type, $2 scope_id. */
export const ARCHIVE_PURGE_SCOPE_SQL = `DELETE FROM digby_memory_archive WHERE scope_type = $1 AND scope_id = $2`;
/** Purge every archived row of many scopes of the SAME type (account deletion). Params: $1 scope_type, $2 scope_ids text[]. */
export const ARCHIVE_PURGE_SCOPES_SQL = `DELETE FROM digby_memory_archive WHERE scope_type = $1 AND scope_id = ANY($2::text[])`;
/** Purge the archived copies of explicitly-deleted refs. Params: $1 scope_type, $2 scope_id, $3 source, $4 refs text[]. */
export const ARCHIVE_PURGE_REFS_SQL = `DELETE FROM digby_memory_archive WHERE scope_type = $1 AND scope_id = $2 AND source = $3 AND ref = ANY($4::text[])`;
/**
 * Purge every archived row of (scope, source) whose ref is NOT in a keep list —
 * the code index's backstop on a COMPLETE checkout listing (2026-10-23 round 4):
 * a file not listed is gone from the repo, so an archived copy of it is
 * content that should have been deleted (an untracked copy: a legacy-era
 * eviction, a purge that failed). A NULL ref has no file behind it either.
 * Params: $1 scope_type, $2 scope_id, $3 source, $4 keep refs text[].
 */
export const ARCHIVE_PURGE_REFS_EXCEPT_SQL = `DELETE FROM digby_memory_archive WHERE scope_type = $1 AND scope_id = $2 AND source = $3 AND (ref IS NULL OR NOT (ref = ANY($4::text[])))`;

/** Hot-table existence probe for the stale/orphan session-scope sweep. */
export const HOT_EXISTS_SQL = `SELECT to_regclass('digby_memory') IS NOT NULL AS ok`;
/** Grace age for orphan hot session rows so in-flight anonymous turns are never touched. */
export const HOT_ORPHAN_SESSION_GRACE_HOURS = 24;
/** Hot session rows whose chat was archived longer than this are evicted to cold archive. */
export const HOT_ARCHIVED_SESSION_ARCHIVE_DAYS = 14;
/** Hot session rows on any archived chat whose row is older than this are evicted to cold archive. */
export const HOT_ARCHIVED_SESSION_CREATED_DAYS = 30;
/**
 * Phase 3: Ephemeral `session/*` scratch rows (web scrapes, worker digests,
 * reviewer/orchestrator dumps) untouched for >7 days are tiered from the hot
 * vector table (`digby_memory`) into text-only `digby_memory_archive` so
 * `search_memory` still finds them via FTS while reclaiming >60% of hot heap
 * & vector bloat. Active `compaction` recaps and durable `user`/`project`/`chat`
 * scopes are NEVER touched here.
 */
export const HOT_EPHEMERAL_SESSION_RETENTION_DAYS = 7;
export const HOT_EPHEMERAL_SESSION_SOURCES: readonly string[] = [
  'web_pipe',
  'youtube_pipe',
  'orchestrator',
  'reviewer',
  'cross_checker',
  'explorer',
  'web_researcher',
  'coder',
  'architect',
  'verifier',
  'editor',
  'intermediate',
];
/** Bounded batch size for each hot-tier session sweep step (never table-locks digby_memory). */
export const HOT_SESSION_SWEEP_BATCH_DEFAULT = 2000;
/** Maximum batches per hot-tier session sweep phase per retention run (≤ 5 × 2000 = 10k rows/phase). */
export const HOT_SESSION_SWEEP_MAX_BATCHES_DEFAULT = 5;

/** One bounded retention batch. Param: $1 the cutoff (timestamptz, ISO string). */
export function archiveRetentionBatchSql(session: boolean, batch: number): string {
  const scopeCond = session ? `scope_type = 'session'` : `scope_type <> 'session'`;
  return `DELETE FROM digby_memory_archive WHERE id IN (SELECT id FROM digby_memory_archive WHERE ${scopeCond} AND archived_at < $1::timestamptz ORDER BY archived_at LIMIT ${Math.max(1, Math.floor(batch))})`;
}

/**
 * One bounded batch deleting hot `session`-scope rows whose chat no longer
 * exists in `crossmodel_chats` (deleted chats — real deletion, never archived).
 * Only `scope_type = 'session'` is ever touched; a 24 h creation grace protects
 * in-flight anonymous sessions. Param: $1 grace cutoff (timestamptz ISO).
 */
export function hotOrphanSessionBatchSql(batch: number): string {
  return `DELETE FROM digby_memory WHERE id IN (SELECT m.id FROM digby_memory m WHERE m.scope_type = 'session' AND m.created_at < $1::timestamptz AND NOT EXISTS (SELECT 1 FROM "crossmodel_chats" c WHERE c."id" = m.scope_id) LIMIT ${Math.max(1, Math.floor(batch))})`;
}

/**
 * One bounded batch selecting hot `session`-scope rows belonging to an
 * ARCHIVED chat (`crossmodel_chats."archivedAt"` older than 14 d, or the row's
 * `created_at` older than 30 d). Wrapped in `archiveEvictionSql(..., 3)` to
 * move hot → cold archive atomically when archiving is enabled; run bare as a
 * plain DELETE when `MEMORY_ARCHIVE_DISABLED=1` or the archive table is absent.
 * Never touches `project`, `user`, or `chat` (supervisor state) scopes.
 * Params: $1 archivedAt cutoff (14 d ISO), $2 created_at cutoff (30 d ISO).
 */
export function hotArchivedSessionBatchSql(batch: number): string {
  return `DELETE FROM digby_memory WHERE id IN (SELECT m.id FROM digby_memory m JOIN "crossmodel_chats" c ON c."id" = m.scope_id WHERE m.scope_type = 'session' AND c."archivedAt" IS NOT NULL AND (c."archivedAt" < $1::timestamptz OR m.created_at < $2::timestamptz) LIMIT ${Math.max(1, Math.floor(batch))})`;
}

/**
 * Phase 3: One bounded batch selecting hot ephemeral `session`-scope scratch
 * rows whose last access (`COALESCE(last_hit_at, created_at)`) is older than
 * `HOT_EPHEMERAL_SESSION_RETENTION_DAYS` (7 d). Wrapped in `archiveEvictionSql(..., 3)`
 * so text remains searchable in `digby_memory_archive` while freeing float32
 * vector storage on `digby_memory`. Params: $1 cutoff ISO, $2 sources text[].
 */
export function hotEphemeralSessionBatchSql(batch: number): string {
  return `DELETE FROM digby_memory WHERE id IN (SELECT m.id FROM digby_memory m WHERE m.scope_type = 'session' AND m.source = ANY($2::text[]) AND COALESCE(m.last_hit_at, m.created_at) < $1::timestamptz LIMIT ${Math.max(1, Math.floor(batch))})`;
}

/**
 * Phase 3 zero-lock index retirement: once BOTH partial `halfvec(1536)` HNSW
 * replacement indexes (`digby_mem_durable_halfvec_idx` and `digby_mem_code_halfvec_idx`)
 * are confirmed `indisvalid AND indisready` in Postgres catalogs, drop the
 * obsolete ~7.9 GB global float32 `digby_mem_vec_idx` via `DROP INDEX CONCURRENTLY`
 * (zero table locks, zero downtime). Fail-open — never throws.
 */
export async function dropObsoleteGlobalVecIndexIfReplaced(): Promise<boolean> {
  if (typeof (prisma as any)?.$queryRawUnsafe !== 'function' || typeof (prisma as any)?.$executeRawUnsafe !== 'function') {
    return false;
  }
  try {
    const status = await prisma.$queryRawUnsafe<Array<{ relname: string; valid: boolean }>>(
      `SELECT c.relname, (i.indisvalid AND i.indisready) AS valid
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema()
         AND c.relname IN ('digby_mem_vec_idx', 'digby_mem_durable_halfvec_idx', 'digby_mem_code_halfvec_idx')`,
    );
    if (!Array.isArray(status)) return false;
    const byName = new Map(status.map((r) => [r.relname, r.valid === true]));
    if (!byName.has('digby_mem_vec_idx')) return false;
    if (byName.get('digby_mem_durable_halfvec_idx') !== true || byName.get('digby_mem_code_halfvec_idx') !== true) {
      return false;
    }
    await prisma.$executeRawUnsafe(`DROP INDEX CONCURRENTLY IF EXISTS digby_mem_vec_idx`);
    logger.info('memory-archive: retired obsolete global float32 digby_mem_vec_idx (replaced by partial halfvec HNSW indexes)');
    return true;
  } catch (err: any) {
    logger.debug(`memory-archive: obsolete global vec index drop skipped (non-fatal): ${err?.message ?? err}`);
    return false;
  }
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo ? Math.min(hi, Math.floor(n)) : dflt;
}

/**
 * Retention for the cold tier + bounded hot-tier stale/orphan session sweep:
 *  1. Cold tier (`digby_memory_archive`): delete archived rows older (by
 *     archived_at) than ARCHIVE_SESSION_RETENTION_DAYS for scope_type 'session'
 *     and ARCHIVE_RETENTION_DAYS for every other scope, in bounded batches — at
 *     most `maxBatches` × `batch` rows per window per call (defaults 10 × 5000),
 *     oldest first.
 *  2. Hot tier (`digby_memory`, `scope_type = 'session'` ONLY):
 *     (a) delete orphan session rows (>24 h old) whose chat no longer exists in
 *         `crossmodel_chats` (deleted chats), in bounded batches (default 5 × 2000);
 *     (b) evict archived-chat session rows (chat archived >14 d ago or row
 *         created >30 d ago) — moved atomically into `digby_memory_archive`
 *         when archiving is enabled, else deleted, in bounded batches (5 × 2000).
 *     Never touches `project`, `user`, or `chat` scopes.
 *
 * A missing table is a quiet no-op. Never throws. Records ONE loop_metrics row
 * per call (kind memory_scope_evicted, meta.reason 'archive_retention',
 * meta.scopeType 'archive').
 */
/**
 * Daily dead-entity memory hygiene pass (bounded, grace-guarded, fail-open):
 * purges orphan memory/fact rows left behind by deleted users, deleted projects,
 * or deleted chats (>24h old), and reconciles any drifted denormalized
 * `project_chunks."projectId"` rows with their parent `project_documents."projectId"`.
 * Never throws; returns exact counts for telemetry.
 */
export async function runDeadEntityMemoryHygieneOnce(opts?: {
  now?: Date | number;
  batch?: number;
}): Promise<{ deadEntityPurged: number; chunkProjectIdsSynced: number }> {
  if (typeof (prisma as any)?.$executeRawUnsafe !== 'function') {
    return { deadEntityPurged: 0, chunkProjectIdsSynced: 0 };
  }
  const nowMs = opts?.now instanceof Date ? opts.now.getTime() : typeof opts?.now === 'number' ? opts.now : Date.now();
  const limit = clampInt(opts?.batch, 1, 10_000, HOT_SESSION_SWEEP_BATCH_DEFAULT);
  const graceCutoff = new Date(nowMs - HOT_ORPHAN_SESSION_GRACE_HOURS * 3_600_000).toISOString();
  let deadEntityPurged = 0;
  let chunkProjectIdsSynced = 0;

  const execSafe = async (sql: string, ...params: unknown[]): Promise<number> => {
    try {
      const n = await prisma.$executeRawUnsafe(sql, ...params);
      return typeof n === 'number' && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  };

  // 1. Deleted-user rows in digby_memory, digby_memory_archive, and user_memory_facts.
  //    Sentinel identities ('anonymous', 'anon-<session>') never have a users row —
  //    anonymous/guest runs stamp them into user_id — so they are NOT dead users
  //    and must never be targets of this hard delete.
  deadEntityPurged += await execSafe(
    `DELETE FROM digby_memory m WHERE m.id IN (
       SELECT id FROM digby_memory
       WHERE user_id IS NOT NULL AND user_id <> ''
         AND user_id NOT IN ('anonymous') AND user_id NOT LIKE 'anon-%'
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = digby_memory.user_id)
       LIMIT ${limit}
     )`,
  );
  deadEntityPurged += await execSafe(
    `DELETE FROM digby_memory_archive m WHERE m.id IN (
       SELECT id FROM digby_memory_archive
       WHERE user_id IS NOT NULL AND user_id <> ''
         AND user_id NOT IN ('anonymous') AND user_id NOT LIKE 'anon-%'
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = digby_memory_archive.user_id)
       LIMIT ${limit}
     )`,
  );
  deadEntityPurged += await execSafe(
    `DELETE FROM user_memory_facts f WHERE f.id IN (
       SELECT id FROM user_memory_facts
       WHERE user_memory_facts."userId" NOT IN ('anonymous') AND user_memory_facts."userId" NOT LIKE 'anon-%'
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = user_memory_facts."userId")
       LIMIT ${limit}
     )`,
  );

  // 2. Deleted-project rows in digby_memory & digby_memory_archive (24h creation grace)
  deadEntityPurged += await execSafe(
    `DELETE FROM digby_memory m WHERE m.id IN (
       SELECT id FROM digby_memory
       WHERE scope_type = 'project' AND created_at < $1::timestamptz
         AND NOT EXISTS (SELECT 1 FROM crossmodel_projects p WHERE p.id = digby_memory.scope_id)
       LIMIT ${limit}
     )`,
    graceCutoff,
  );
  deadEntityPurged += await execSafe(
    `DELETE FROM digby_memory_archive m WHERE m.id IN (
       SELECT id FROM digby_memory_archive
       WHERE scope_type = 'project' AND created_at < $1::timestamptz
         AND NOT EXISTS (SELECT 1 FROM crossmodel_projects p WHERE p.id = digby_memory_archive.scope_id)
       LIMIT ${limit}
     )`,
    graceCutoff,
  );

  // 3. Deleted-chat rows in digby_memory (scope_type = 'chat', 24h creation grace)
  deadEntityPurged += await execSafe(
    `DELETE FROM digby_memory m WHERE m.id IN (
       SELECT id FROM digby_memory
       WHERE scope_type = 'chat' AND created_at < $1::timestamptz
         AND NOT EXISTS (SELECT 1 FROM crossmodel_chats c WHERE c.id = digby_memory.scope_id)
       LIMIT ${limit}
     )`,
    graceCutoff,
  );

  // 4. Reconcile any drifted denormalized project_chunks."projectId" rows to match parent project_documents
  chunkProjectIdsSynced = await execSafe(
    `UPDATE project_chunks c
        SET "projectId" = d."projectId"
       FROM project_documents d
      WHERE c."documentId" = d.id
        AND c."projectId" IS DISTINCT FROM d."projectId"`,
  );

  if (deadEntityPurged > 0 || chunkProjectIdsSynced > 0) {
    logger.info(
      `memory-archive: dead-entity hygiene purged ${deadEntityPurged} orphan row(s)` +
      `${chunkProjectIdsSynced > 0 ? ` and reconciled ${chunkProjectIdsSynced} project_chunk projectId(s)` : ''}`,
    );
  }
  return { deadEntityPurged, chunkProjectIdsSynced };
}

export async function runMemoryArchiveRetention(opts?: {
  now?: Date | number;
  batch?: number;
  maxBatches?: number;
  hotBatch?: number;
  hotMaxBatches?: number;
  /** Optional wall-clock budget (ms) for the hot-tier session sweep so higher batch caps drain backlogs safely without overrunning a cron tick. */
  hotMaxMs?: number;
  /** When true (hourly incremental drain), skip the daily cold-tier retention delete loop and run only the bounded hot-tier session sweep. */
  hotOnly?: boolean;
}): Promise<{
  deleted: number;
  hotOrphanDeleted?: number;
  hotArchivedMoved?: number;
  hotEphemeralMoved?: number;
  deadEntityPurged?: number;
  chunkProjectIdsSynced?: number;
  retiredGlobalVecIdx?: boolean;
}> {
  if (typeof (prisma as any)?.$queryRawUnsafe !== 'function' || typeof (prisma as any)?.$executeRawUnsafe !== 'function') {
    return { deleted: 0 };
  }
  const t0 = Date.now();
  const nowMs = opts?.now instanceof Date ? opts.now.getTime() : typeof opts?.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const batch = clampInt(opts?.batch, 1, 50_000, ARCHIVE_RETENTION_BATCH_DEFAULT);
  const maxBatches = clampInt(opts?.maxBatches, 1, 100, ARCHIVE_RETENTION_MAX_BATCHES_DEFAULT);
  const hotBatch = clampInt(opts?.hotBatch, 1, 10_000, HOT_SESSION_SWEEP_BATCH_DEFAULT);
  const hotMaxBatches = clampInt(opts?.hotMaxBatches, 1, 100, HOT_SESSION_SWEEP_MAX_BATCHES_DEFAULT);
  const hotMaxMs = typeof opts?.hotMaxMs === 'number' && Number.isFinite(opts.hotMaxMs) && opts.hotMaxMs > 0 ? opts.hotMaxMs : null;
  const hotOnly = opts?.hotOnly === true;
  const windows = [
    { key: 'session' as const, session: true, days: ARCHIVE_SESSION_RETENTION_DAYS },
    { key: 'other' as const, session: false, days: ARCHIVE_RETENTION_DAYS },
  ];
  const deletedBy = { session: 0, other: 0 };
  let batches = 0;
  let capped = false;
  let skipped: string | undefined;
  let error: string | undefined;
  let archiveExists = false;
  try {
    const probe = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(ARCHIVE_EXISTS_SQL);
    if (!(Array.isArray(probe) && probe[0]?.ok)) {
      skipped = 'no_table';
    } else {
      archiveExists = true;
      if (!hotOnly) {
        for (const w of windows) {
          const cutoff = new Date(nowMs - w.days * 86_400_000).toISOString();
          for (let i = 0; i < maxBatches; i++) {
            const n = await prisma.$executeRawUnsafe(archiveRetentionBatchSql(w.session, batch), cutoff);
            batches += 1;
            const got = typeof n === 'number' && n > 0 ? n : 0;
            deletedBy[w.key] += got;
            if (got < batch) break;
            if (i === maxBatches - 1) capped = true; // more remains — the next run continues
          }
        }
      }
    }
  } catch (e: any) {
    error = String(e?.message ?? e).slice(0, 300);
    logger.warn(`memory-archive: retention pass failed after ${deletedBy.session + deletedBy.other} row(s) (non-fatal, next run retries): ${error}`);
  }

  // Hot-tier session-scope sweep (deleted-chat orphans + stale archived-chat sessions).
  // Runs in its own non-fatal guard so a hot-table hiccup never masks the cold-tier count
  // and vice versa; never touches project / user / chat scopes.
  let hotOrphanDeleted = 0;
  let hotArchivedMoved = 0;
  let hotEphemeralMoved = 0;
  let hotBatches = 0;
  let hotCapped = false;
  let hotError: string | undefined;
  const archiveHotArchived = archiveExists;
  try {
    const hotProbe = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(HOT_EXISTS_SQL);
    if (Array.isArray(hotProbe) && hotProbe[0]?.ok) {
      const hotStart = Date.now();
      const hotBudgetExhausted = () => hotMaxMs !== null && (Date.now() - hotStart) >= hotMaxMs;
      const orphanGraceCutoff = new Date(nowMs - HOT_ORPHAN_SESSION_GRACE_HOURS * 3_600_000).toISOString();
      const orphanSql = hotOrphanSessionBatchSql(hotBatch);
      for (let i = 0; i < hotMaxBatches; i++) {
        if (i > 0 && hotBudgetExhausted()) { hotCapped = true; break; }
        const n = await prisma.$executeRawUnsafe(orphanSql, orphanGraceCutoff);
        hotBatches += 1;
        const got = typeof n === 'number' && n > 0 ? n : 0;
        hotOrphanDeleted += got;
        if (got < hotBatch) break;
        if (i === hotMaxBatches - 1) hotCapped = true;
      }

      const archivedCutoff = new Date(nowMs - HOT_ARCHIVED_SESSION_ARCHIVE_DAYS * 86_400_000).toISOString();
      const createdCutoff = new Date(nowMs - HOT_ARCHIVED_SESSION_CREATED_DAYS * 86_400_000).toISOString();
      const baseArchivedSql = hotArchivedSessionBatchSql(hotBatch);
      const archivedSql = archiveHotArchived ? archiveEvictionSql(baseArchivedSql, 3) : baseArchivedSql;
      for (let i = 0; i < hotMaxBatches; i++) {
        if (i > 0 && hotBudgetExhausted()) { hotCapped = true; break; }
        const n = archiveHotArchived
          ? await prisma.$executeRawUnsafe(archivedSql, archivedCutoff, createdCutoff, 'archived_chat_retention')
          : await prisma.$executeRawUnsafe(archivedSql, archivedCutoff, createdCutoff);
        hotBatches += 1;
        const got = typeof n === 'number' && n > 0 ? n : 0;
        hotArchivedMoved += got;
        if (got < hotBatch) break;
        if (i === hotMaxBatches - 1) hotCapped = true;
      }

      // Phase 3: tier untouched (>7 d) ephemeral session/* scratch rows to cold text-only archive.
      const ephemeralCutoff = new Date(nowMs - HOT_EPHEMERAL_SESSION_RETENTION_DAYS * 86_400_000).toISOString();
      const baseEphemeralSql = hotEphemeralSessionBatchSql(hotBatch);
      const ephemeralSql = archiveHotArchived ? archiveEvictionSql(baseEphemeralSql, 3) : baseEphemeralSql;
      for (let i = 0; i < hotMaxBatches; i++) {
        if (i > 0 && hotBudgetExhausted()) { hotCapped = true; break; }
        const n = archiveHotArchived
          ? await prisma.$executeRawUnsafe(ephemeralSql, ephemeralCutoff, [...HOT_EPHEMERAL_SESSION_SOURCES], 'ephemeral_session_7d_tier')
          : await prisma.$executeRawUnsafe(ephemeralSql, ephemeralCutoff, [...HOT_EPHEMERAL_SESSION_SOURCES]);
        hotBatches += 1;
        const got = typeof n === 'number' && n > 0 ? n : 0;
        hotEphemeralMoved += got;
        if (got < hotBatch) break;
        if (i === hotMaxBatches - 1) hotCapped = true;
      }
    }
  } catch (e: any) {
    hotError = String(e?.message ?? e).slice(0, 300);
    logger.warn(`memory-archive: hot session-scope sweep failed after ${hotOrphanDeleted} orphan / ${hotArchivedMoved} archived-chat / ${hotEphemeralMoved} ephemeral row(s) (non-fatal, next run retries): ${hotError}`);
  }

  let retiredGlobalVecIdx = false;
  let deadEntityPurged = 0;
  let chunkProjectIdsSynced = 0;
  if (!hotOnly) {
    const hygiene = await runDeadEntityMemoryHygieneOnce({ now: nowMs, batch: hotBatch });
    deadEntityPurged = hygiene.deadEntityPurged;
    chunkProjectIdsSynced = hygiene.chunkProjectIdsSynced;
    retiredGlobalVecIdx = await dropObsoleteGlobalVecIndexIfReplaced();
  }

  const deleted = deletedBy.session + deletedBy.other;
  if (!hotOnly || hotOrphanDeleted > 0 || hotArchivedMoved > 0 || hotEphemeralMoved > 0 || deadEntityPurged > 0 || chunkProjectIdsSynced > 0 || hotError || error) {
    try {
      const { recordLoopMetric, LOOP_METRIC_KINDS } = await import('../platform/loop-metrics.service');
      recordLoopMetric({
        kind: LOOP_METRIC_KINDS.MEMORY_SCOPE_EVICTED,
        value: deleted,
        unit: 'rows',
        meta: {
          reason: hotOnly ? 'hot_session_drain' : 'archive_retention', scopeType: 'archive', table: MEMORY_ARCHIVE_TABLE,
          sessionDeleted: deletedBy.session, otherDeleted: deletedBy.other,
          sessionRetentionDays: ARCHIVE_SESSION_RETENTION_DAYS, retentionDays: ARCHIVE_RETENTION_DAYS,
          batch, maxBatches, batches, ms: Date.now() - t0,
          ...(hotOnly ? { hotOnly: true } : {}),
          ...(hotOrphanDeleted ? { hotOrphanDeleted } : {}),
          ...(hotArchivedMoved ? { hotArchivedMoved, hotArchivedToCold: archiveHotArchived } : {}),
          ...(hotEphemeralMoved ? { hotEphemeralMoved, hotEphemeralToCold: archiveHotArchived } : {}),
          ...(deadEntityPurged ? { deadEntityPurged } : {}),
          ...(chunkProjectIdsSynced ? { chunkProjectIdsSynced } : {}),
          ...(retiredGlobalVecIdx ? { retiredGlobalVecIdx: true } : {}),
          ...(hotBatches ? { hotBatches } : {}),
          ...(hotCapped ? { hotCapped: true } : {}),
          ...(hotError ? { hotError } : {}),
          ...(capped ? { capped: true } : {}), ...(skipped ? { skipped } : {}), ...(error ? { error } : {}),
        },
      });
    } catch { /* telemetry is best-effort */ }
  }
  if (deleted > 0) logger.info(`memory-archive: retention deleted ${deleted} archived row(s) (session ${deletedBy.session} > ${ARCHIVE_SESSION_RETENTION_DAYS} d, other ${deletedBy.other} > ${ARCHIVE_RETENTION_DAYS} d${capped ? '; batch budget reached — the next run continues' : ''})`);
  if (hotOrphanDeleted > 0 || hotArchivedMoved > 0 || hotEphemeralMoved > 0) {
    logger.info(
      `memory-archive: hot session sweep purged ${hotOrphanDeleted} deleted-chat orphan row(s), ` +
      `${archiveHotArchived ? 'archived' : 'deleted'} ${hotArchivedMoved} archived-chat and ${hotEphemeralMoved} >${HOT_EPHEMERAL_SESSION_RETENTION_DAYS}d ephemeral session row(s)` +
      `${hotCapped ? '; batch budget reached — the next run continues' : ''}`,
    );
  }
  return {
    deleted,
    ...(hotOrphanDeleted > 0 ? { hotOrphanDeleted } : {}),
    ...(hotArchivedMoved > 0 ? { hotArchivedMoved } : {}),
    ...(hotEphemeralMoved > 0 ? { hotEphemeralMoved } : {}),
    ...(deadEntityPurged > 0 ? { deadEntityPurged } : {}),
    ...(chunkProjectIdsSynced > 0 ? { chunkProjectIdsSynced } : {}),
    ...(retiredGlobalVecIdx ? { retiredGlobalVecIdx: true } : {}),
  };
}
