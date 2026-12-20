/**
 * project-chunk-reembed — regenerate `project_chunks.embedding` after an import
 * (goal 7ee40dc6 / todo 16c321e5).
 *
 * WHY THIS EXISTS
 * ---------------
 * A project bundle deliberately carries chunk TEXT and never the vector: a
 * 1536-dim embedding is model-bound, so a vector produced by the source's
 * Embeddings seat and restored onto an instance whose seat differs is
 * structurally valid and semantically WRONG. The importer therefore leaves
 * `embedding` NULL and reports `requiresReembedding: true`.
 *
 * Nothing then put the vectors back. The existing repair cron
 * (`memory/embed-backfill.service.ts`) is scoped to `digby_memory` ONLY and has
 * no `project_chunks` path, so pointing it at a restored knowledge base does
 * nothing. Without this module a migrated project keeps every document and
 * chunk, and its semantic retrieval leg silently returns nothing — the
 * "restore looked fine, answers got worse" failure mode. The keyword leg keeps
 * working, so the damage is a thinner answer set rather than an outage, which
 * is exactly why it can go unnoticed.
 *
 * DESIGN, DELIBERATELY MIRRORING THE MEMORY BACKFILL
 * --------------------------------------------------
 *  - Embeds through a PINNED spec (`authoritativeEmbedTargetSpec`), not blindly
 *    through the seat, so a hanging/broken seat cannot stall the repair and the
 *    vectors land in the same space the LIVE query leg searches.
 *  - Every UPDATE is guarded by `AND embedding IS NULL`, so it can never
 *    overwrite a fresher vector (a re-ingest racing the repair wins).
 *  - Bounded: `batchSize` rows per pass and a wall-clock tick deadline, so one
 *    pass never outlives its caller's patience.
 *  - COUNTED FROM THE DATABASE (`remainingNull`/`total`), never from the loop
 *    counters — the honest backlog number says whether a repair converged.
 *  - Never throws: an operator running this mid-migration must get a summary,
 *    not a stack trace that hides how far it got.
 */
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import {
  authoritativeEmbedTargetSpec,
  embeddingsBackendConfigured,
} from '../rag.service';

export const SOURCE = 'project-chunk-reembed';
export const PROJECT_CHUNK_REEMBED_DISABLED_ENV = 'PROJECT_CHUNK_REEMBED_DISABLED';
/** Rows-per-pass override. */
export const PROJECT_CHUNK_REEMBED_BATCH_SIZE_ENV = 'PROJECT_CHUNK_REEMBED_BATCH_SIZE';

/** Rows per pass. Chunks are larger than memory rows; 50 matches the memory cron
 *  and keeps a worst-case pass inside the default tick deadline at 8 s/row. */
export const REEMBED_BATCH_SIZE_DEFAULT = 50;
/** Per-row embed budget — same reasoning as the memory backfill: a hung attempt
 *  burns the whole call budget, and 8 s bounds a 50-row pass at 400 s. */
export const REEMBED_EMBED_TIMEOUT_MS = 8_000;
/** The pass's own wall-clock deadline. Unfinished rows simply stay NULL and are
 *  picked up by the next pass — the repair is idempotent by construction. */
export const REEMBED_TICK_DEADLINE_MS = 8 * 60 * 1000;

export function reembedDisabled(envSource: NodeJS.ProcessEnv = process.env): boolean {
  return envSource[PROJECT_CHUNK_REEMBED_DISABLED_ENV] === '1';
}

export function reembedBatchSize(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource[PROJECT_CHUNK_REEMBED_BATCH_SIZE_ENV] || envSource['REEMBED_BATCH_SIZE'] || '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : REEMBED_BATCH_SIZE_DEFAULT;
}

/** The embedding call, injectable so a test or the restore drill can prove the
 *  WRITE path without a live provider. Production uses the real pinned path. */
export type ChunkEmbedder = (texts: string[]) => Promise<number[][]>;

export interface ReembedOptions {
  /** Scope the repair to ONE project (the import case). Omit for every project. */
  projectId?: string;
  batchSize?: number;
  now?: Date;
  tickDeadlineMs?: number;
  /** Test/drill seam. Defaults to the real pinned embedder. */
  embedder?: ChunkEmbedder;
}

export interface ReembedResult {
  scanned: number;
  embedded: number;
  failed: number;
  stopped: number;
  /** NULL embeddings still in scope AFTER the pass, counted from the database. */
  remainingNull: number | null;
  total: number | null;
  summary: string;
}

interface NullChunkRow {
  id: string;
  content: string;
}

const DEFAULT_EMBEDDER: ChunkEmbedder = async (texts) => {
  const { embedTextsForSpec } = await import('../rag.service');
  return embedTextsForSpec(await authoritativeEmbedTargetSpec(), texts, {
    timeoutMs: REEMBED_EMBED_TIMEOUT_MS,
    bucket: 'backfill',
  });
};

/**
 * Regenerate embeddings for NULL-embedding chunks. Never throws.
 *
 * `projectId` scopes the pass; without it the repair walks every project's NULL
 * chunks (the post-migration sweep shape).
 */
export async function reembedProjectChunks(opts: ReembedOptions = {}): Promise<ReembedResult> {
  const now = opts.now ?? new Date();
  const result = (over: Partial<ReembedResult>): ReembedResult => ({
    scanned: 0, embedded: 0, failed: 0, stopped: 0,
    remainingNull: null, total: null, summary: '',
    ...over,
  });

  if (reembedDisabled()) {
    return result({ summary: `${SOURCE}: disabled (${PROJECT_CHUNK_REEMBED_DISABLED_ENV}=1)` });
  }

  const embedder = opts.embedder ?? DEFAULT_EMBEDDER;
  // A real run must not burn a provider budget when nothing is configured. The
  // injected-embedder case (tests, the restore drill) skips this check: it is
  // explicitly not talking to a provider.
  if (!opts.embedder && !(await embeddingsBackendConfigured())) {
    return result({ summary: `${SOURCE}: idle (no embeddings backend configured on this instance)` });
  }

  const limit = opts.batchSize ?? reembedBatchSize();
  const deadlineMs = opts.tickDeadlineMs ?? REEMBED_TICK_DEADLINE_MS;
  const startedMs = Date.now();

  const scopeSql = opts.projectId ? 'AND "projectId" = $2' : '';
  const scopeParams = opts.projectId ? [opts.projectId] : [];

  let rows: NullChunkRow[] = [];
  try {
    rows = await prisma.$queryRawUnsafe<NullChunkRow[]>(
      `SELECT id, content FROM project_chunks
        WHERE embedding IS NULL ${scopeSql}
        ORDER BY "documentId", "chunkIndex"
        LIMIT $1`,
      limit,
      ...scopeParams,
    );
  } catch (err: any) {
    // Table absent (fresh DB) or transient fault — quiet; a later pass retries.
    logger.debug(`${SOURCE}: NULL-chunk scan skipped (non-fatal): ${err?.message ?? err}`);
    return result({ summary: `${SOURCE}: scan skipped (table absent or db fault)` });
  }

  let embedded = 0;
  let failed = 0;
  let stopped = 0;

  for (const row of rows) {
    if (Date.now() - startedMs > deadlineMs) {
      // Remaining rows stay NULL and ride the next pass; the guard makes the
      // repair idempotent, so stopping early is always safe.
      stopped += 1;
      continue;
    }
    try {
      const [vec] = await embedder([row.content]);
      if (!Array.isArray(vec) || vec.length === 0) throw new Error('provider returned no vector');
      const updated = await prisma.$executeRawUnsafe(
        `UPDATE project_chunks SET embedding = $2::vector WHERE id = $1 AND embedding IS NULL`,
        row.id,
        `[${vec.join(',')}]`,
      );
      // Zero rows updated means another writer filled it first — still a success.
      void updated;
      embedded += 1;
    } catch (err: any) {
      failed += 1;
      logger.debug(`${SOURCE}: chunk ${row.id} re-embed failed (non-fatal): ${err?.message ?? err}`);
    }
  }

  // Count from the DATABASE: the backlog after this pass is the number that says
  // whether a migration's retrieval leg is healthy yet.
  let remainingNull: number | null = null;
  let total: number | null = null;
  try {
    const counts = await prisma.$queryRawUnsafe<Array<{ nulls: bigint | number; total: bigint | number }>>(
      `SELECT count(*) FILTER (WHERE embedding IS NULL) AS nulls, count(*) AS total
         FROM project_chunks ${opts.projectId ? 'WHERE "projectId" = $1' : ''}`,
      ...scopeParams,
    );
    const c = counts?.[0];
    if (c) {
      remainingNull = Number(c.nulls);
      total = Number(c.total);
    }
  } catch {
    /* the count is diagnostic — never fail a pass for it */
  }

  const summary = (
    `${SOURCE}: scanned ${rows.length} embedded ${embedded} failed ${failed}` +
    `${stopped ? ` stopped ${stopped}` : ''}` +
    `${remainingNull !== null ? ` remaining ${remainingNull}` : ''}` +
    `${total !== null ? `/${total}` : ''}`
  ).slice(0, 200);
  if (rows.length > 0 || (remainingNull ?? 0) > 0) logger.info(summary);

  void import('../../digby/platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) => recordLoopMetric({
      kind: LOOP_METRIC_KINDS.PROJECT_CHUNK_REEMBED,
      value: embedded,
      unit: 'rows',
      meta: {
        scanned: rows.length, embedded, failed, stopped, limit,
        projectId: opts.projectId ?? null, remainingNull, total,
      },
    }))
    .catch(() => undefined);

  return { scanned: rows.length, embedded, failed, stopped, remainingNull, total, summary };
}