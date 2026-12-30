/**
 * Throttled, checkpointed batch re-embedder across ALL 4 `vector(1536)` stores
 * (Wave B95 — Sovereign Embeddings Cutover readiness).
 *
 * WHY THIS EXISTS
 * ---------------
 * Digby stores `vector(1536)` pgvector embeddings in FOUR tables:
 *   1. `digby_memory`       (raw SQL unified memory table — ~700K+ rows in prod)
 *   2. `project_chunks`     (Prisma `ProjectChunk` — project KB RAG chunks)
 *   3. `user_memory_facts`  (Prisma `UserMemoryFact` — semantic user-fact index)
 *   4. `work_sync_chunks`   (Prisma `WorkSyncChunk` — ACL-filtered synced work docs)
 *
 * Existing repair jobs (`memory/embed-backfill.service.ts` and
 * `migration/project-chunk-reembed.service.ts`) only fill `WHERE embedding IS NULL`
 * one row at a time. When rotating the instance's Embeddings seat to a new
 * model (e.g., sovereign self-hosted embeddings on a private gateway), every
 * existing non-NULL vector is from the OLD vector space (1536 dims, near-zero
 * cosine to the new model) and must be rotated in place cleanly without
 * starving live user queries or holding long Postgres locks.
 *
 * DESIGN INVARIANTS
 * -----------------
 *  - **Closed table allowlist:** every SQL table/column identifier comes from
 *    the static `VECTOR_STORE_SPECS` map (zero dynamic identifier interpolation).
 *  - **O(batchSize) keyset pagination:** scans `WHERE id > $1 ORDER BY id ASC LIMIT $2`
 *    on each table's `PRIMARY KEY (id)` — zero `OFFSET` scan degradation at 700K+ rows.
 *  - **True batched embeds + batched writes:** embeds `batchSize` rows in one
 *    `embedTextsForSpec` call and writes them in one `UPDATE ... FROM (VALUES ...)`
 *    statement, updating ONLY the `embedding` column (never bumps `@updatedAt`).
 *  - **Exact 1536-dim finite-float guard:** validates every vector before writing
 *    so a malformed or wrong-dimension response never corrupts the store.
 *  - **Poison-row isolation:** when a multi-row batch hits a deterministic input
 *    rejection (HTTP 400/413/422), falls back to per-row embedding for that batch
 *    so one bad row never blocks healthy neighbors.
 *  - **Rate-limit / throttle pacing:** sleeps `throttleMs` between batches and
 *    backs off on HTTP 429 before cleanly checkpointing and pausing.
 *  - **Resumable checkpoints without schema migrations:** stores per-table
 *    cursors in `context-store` (`['instance', 'vector-reembed']`, keyed by
 *    normalized `targetSpec` + `mode`), so interrupted runs resume at the exact
 *    `lastId` and never mix two different target specs' progress.
 */

import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { storeGet, storePut } from '../memory/context-store';
import {
  describeEmbedFailure,
  embed429CooldownRemainingMs,
  embedFailureRateLimited,
  type EmbedResumePoint,
} from '../memory/embed-failure';
import {
  authoritativeEmbedTargetSpec,
  embedTextsForSpec,
  embeddingsBackendConfigured,
} from '../rag.service';

export const VECTOR_REEMBED_SOURCE = 'vector-store-reembed';
export const VECTOR_REEMBED_DIMS = 1536;
export const VECTOR_REEMBED_CHECKPOINT_NS = ['instance', 'vector-reembed'] as const;

export const VECTOR_STORE_NAMES = [
  'digby_memory',
  'project_chunks',
  'user_memory_facts',
  'work_sync_chunks',
] as const;

export type VectorStoreName = (typeof VECTOR_STORE_NAMES)[number];
export type VectorReembedMode = 'rotate' | 'null-only';

interface RawVectorRow {
  id: string;
  content: string;
  title?: string | null;
}

interface VectorStoreSpec {
  readonly name: VectorStoreName;
  readonly table: VectorStoreName;
  readonly hasTitle: boolean;
  readonly selectColumns: string;
}

/** Closed allowlist of all 4 vector(1536) tables in Digby's Postgres schema. */
export const VECTOR_STORE_SPECS: Readonly<Record<VectorStoreName, VectorStoreSpec>> = {
  digby_memory: {
    name: 'digby_memory',
    table: 'digby_memory',
    hasTitle: true,
    selectColumns: 'id, title, content',
  },
  project_chunks: {
    name: 'project_chunks',
    table: 'project_chunks',
    hasTitle: false,
    selectColumns: 'id, content',
  },
  user_memory_facts: {
    name: 'user_memory_facts',
    table: 'user_memory_facts',
    hasTitle: false,
    selectColumns: 'id, content',
  },
  work_sync_chunks: {
    name: 'work_sync_chunks',
    table: 'work_sync_chunks',
    hasTitle: false,
    selectColumns: 'id, content',
  },
};

export function isVectorStoreName(v: string): v is VectorStoreName {
  return (VECTOR_STORE_NAMES as readonly string[]).includes(v);
}

/** Exact embedded text for a row, mirroring each store's live ingestion path. */
export function rowEmbedText(store: VectorStoreName, row: RawVectorRow): string {
  const content = String(row.content ?? '');
  if (store === 'digby_memory') {
    const title = typeof row.title === 'string' ? row.title : '';
    return title ? `${title}\n${content}` : content;
  }
  return content;
}

export interface TableCheckpoint {
  lastId: string | null;
  done: boolean;
  scanned: number;
  updated: number;
  failed: number;
  skipped: number;
  updatedAt: string;
}

export interface VectorReembedCheckpoint {
  version: 1;
  targetSpec: string;
  mode: VectorReembedMode;
  startedAt: string;
  updatedAt: string;
  status: 'in_progress' | 'completed';
  tables: Record<VectorStoreName, TableCheckpoint>;
}

export interface VectorStoreCount {
  table: VectorStoreName;
  total: number;
  nullEmbeddings: number;
  nonNullEmbeddings: number;
  available: boolean;
}

export interface VectorReembedDb {
  $queryRawUnsafe: <T = any>(query: string, ...values: any[]) => Promise<T>;
  $executeRawUnsafe: (query: string, ...values: any[]) => Promise<number>;
}

export interface VectorReembedCheckpointStore {
  get: <T = any>(namespace: string[], key: string) => Promise<T | null>;
  put: (namespace: string[], key: string, value: any) => Promise<void>;
}

export type VectorBatchEmbedder = (
  targetSpec: string,
  texts: string[],
  timeoutMs: number,
  /** Resume point from an earlier failed attempt (429 retry) — see EmbedResumePoint. */
  resume?: EmbedResumePoint,
) => Promise<number[][]>;

export interface VectorReembedOptions {
  /** Target embeddings spec (e.g. `sovereign:bge-m3` or `dashscope:text-embedding-v4`). Defaults to `authoritativeEmbedTargetSpec()`. */
  targetSpec?: string;
  /** Subset of tables to process (default: all 4 in canonical order). */
  tables?: readonly VectorStoreName[];
  /** `'rotate'` re-embeds every row into the new vector space; `'null-only'` fills only NULL vectors. Default `'rotate'`. */
  mode?: VectorReembedMode;
  /** Rows per embed + SQL UPDATE batch (clamped 1..100, default 32). */
  batchSize?: number;
  /** Milliseconds to sleep between batches so live traffic keeps headroom (default 250). */
  throttleMs?: number;
  /** Per-batch embed timeout in ms (default 30_000). */
  embedTimeoutMs?: number;
  /** Max rows to scan in this pass across all selected tables (`0` = unlimited until done/deadline; default 5_000). */
  maxRowsPerPass?: number;
  /** Max wall-clock duration for this pass in ms (`0` = unlimited; default 10 min). */
  deadlineMs?: number;
  /** Max retries on HTTP 429 rate limits before pausing the pass cleanly (default 3). */
  maxRateLimitRetries?: number;
  /** Base backoff in ms for 429 retries (doubled per attempt; default 2_000). */
  rateLimitBackoffMs?: number;
  /** Inspect counts & plan without calling the embedder or mutating Postgres. */
  dryRun?: boolean;
  /** Ignore any existing checkpoint for `(targetSpec, mode)` and restart from the beginning. */
  reset?: boolean;
  /** Run a 1-text 1536-dim preflight embed check before modifying any rows (default true when not dryRun). */
  preflight?: boolean;
  /** Expected vector width (default 1536). */
  expectedDims?: number;
  /** Optional cooperative stop predicate (e.g., SIGINT/SIGTERM handler). */
  shouldStop?: () => boolean;
  /** Optional progress callback invoked after each batch. */
  onProgress?: (event: VectorReembedProgressEvent) => void;
  /** Injectable test seams. */
  db?: VectorReembedDb;
  checkpointStore?: VectorReembedCheckpointStore;
  embedder?: VectorBatchEmbedder;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface VectorReembedProgressEvent {
  table: VectorStoreName;
  batchScanned: number;
  batchUpdated: number;
  batchFailed: number;
  tableScanned: number;
  tableUpdated: number;
  lastId: string | null;
}

export interface VectorReembedPassResult {
  targetSpec: string;
  mode: VectorReembedMode;
  dryRun: boolean;
  completed: boolean;
  pausedReason:
    | 'none'
    | 'max_rows'
    | 'deadline'
    | 'rate_limited'
    | 'transient_error'
    | 'scan_failed'
    | 'stopped'
    | 'preflight_failed'
    | 'unconfigured';
  preflightOk: boolean;
  preflightError?: string;
  counts: VectorStoreCount[];
  passScanned: number;
  passUpdated: number;
  passFailed: number;
  passSkipped: number;
  checkpoint: VectorReembedCheckpoint;
  elapsedMs: number;
  summary: string;
}

export const DEFAULT_BATCH_SIZE = 32;
export const MAX_BATCH_SIZE = 100;
export const DEFAULT_THROTTLE_MS = 250;
export const DEFAULT_EMBED_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ROWS_PER_PASS = 5_000;
export const DEFAULT_DEADLINE_MS = 10 * 60_000;
export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2_000;

const defaultSleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

const defaultCheckpointStore: VectorReembedCheckpointStore = {
  get: <T = any>(ns: string[], key: string) => storeGet<T>(ns, key),
  put: (ns: string[], key: string, value: any) => storePut(ns, key, value),
};

const defaultEmbedder: VectorBatchEmbedder = (spec, texts, timeoutMs, resume) =>
  embedTextsForSpec(spec, texts, { timeoutMs, bucket: 'backfill', ...(resume ? { resume } : {}) });

/** Deterministic checkpoint key bound to `(targetSpec, mode)`. */
export function checkpointKeyFor(targetSpec: string, mode: VectorReembedMode): string {
  const cleanSpec = String(targetSpec || '').trim().replace(/[^a-zA-Z0-9._:@/-]+/g, '_').slice(0, 120);
  return `checkpoint:${mode}:${cleanSpec}`;
}

function emptyTableCheckpoint(isoNow: string): TableCheckpoint {
  return { lastId: null, done: false, scanned: 0, updated: 0, failed: 0, skipped: 0, updatedAt: isoNow };
}

function freshCheckpoint(targetSpec: string, mode: VectorReembedMode, isoNow: string): VectorReembedCheckpoint {
  return {
    version: 1,
    targetSpec,
    mode,
    startedAt: isoNow,
    updatedAt: isoNow,
    status: 'in_progress',
    tables: {
      digby_memory: emptyTableCheckpoint(isoNow),
      project_chunks: emptyTableCheckpoint(isoNow),
      user_memory_facts: emptyTableCheckpoint(isoNow),
      work_sync_chunks: emptyTableCheckpoint(isoNow),
    },
  };
}

function coerceCheckpoint(
  raw: unknown,
  targetSpec: string,
  mode: VectorReembedMode,
  isoNow: string,
): VectorReembedCheckpoint {
  if (!raw || typeof raw !== 'object') return freshCheckpoint(targetSpec, mode, isoNow);
  const r = raw as Partial<VectorReembedCheckpoint>;
  if (r.version !== 1 || r.targetSpec !== targetSpec || r.mode !== mode || !r.tables) {
    return freshCheckpoint(targetSpec, mode, isoNow);
  }
  const base = freshCheckpoint(targetSpec, mode, isoNow);
  base.startedAt = typeof r.startedAt === 'string' ? r.startedAt : isoNow;
  base.updatedAt = typeof r.updatedAt === 'string' ? r.updatedAt : isoNow;
  base.status = r.status === 'completed' ? 'completed' : 'in_progress';
  for (const name of VECTOR_STORE_NAMES) {
    const t = r.tables[name];
    if (t && typeof t === 'object') {
      base.tables[name] = {
        lastId: typeof t.lastId === 'string' && t.lastId.length > 0 ? t.lastId : null,
        done: t.done === true,
        scanned: Number.isFinite(t.scanned) ? Number(t.scanned) : 0,
        updated: Number.isFinite(t.updated) ? Number(t.updated) : 0,
        failed: Number.isFinite(t.failed) ? Number(t.failed) : 0,
        skipped: Number.isFinite(t.skipped) ? Number(t.skipped) : 0,
        updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : isoNow,
      };
    }
  }
  return base;
}

/** Validate that a vector is an exact-dimension array of finite numbers. */
export function validateVector(vec: unknown, expectedDims = VECTOR_REEMBED_DIMS): vec is number[] {
  if (!Array.isArray(vec) || vec.length !== expectedDims) return false;
  for (let i = 0; i < vec.length; i += 1) {
    const n = vec[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) return false;
  }
  return true;
}

/** Deterministic input-rejection errors where per-row bisection rescues healthy neighbors. */
function isDeterministicBatchInputError(err: any): boolean {
  const status = err?.response?.status ?? err?.status;
  return status === 400 || status === 413 || status === 422;
}

/** Transient upstream / transport failures where retrying later is safe and rows must NOT be skipped. */
function isTransientEmbedError(err: any): boolean {
  if (isDeterministicBatchInputError(err)) return false;
  const status = err?.response?.status ?? err?.status;
  if (typeof status === 'number') {
    return status === 408 || status === 429 || status >= 500;
  }
  const code = String(err?.code ?? '').toUpperCase();
  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND' ||
    code === 'EPIPE' ||
    code === 'ECONNABORTED' ||
    code.startsWith('UND_ERR_')
  ) {
    return true;
  }
  const msg = String(err?.message ?? err ?? '');
  return /\b(timeout|timed out|network|socket hang up|fetch failed|econnreset|econnrefused|5\d\d|bad gateway|service unavailable|gateway timeout)\b/i.test(
    msg,
  );
}

/** Query live total & NULL embedding counts across the selected vector stores. */
export async function countVectorStores(
  tables: readonly VectorStoreName[] = VECTOR_STORE_NAMES,
  db: VectorReembedDb = prisma as unknown as VectorReembedDb,
): Promise<VectorStoreCount[]> {
  const out: VectorStoreCount[] = [];
  for (const name of tables) {
    const spec = VECTOR_STORE_SPECS[name];
    try {
      const rows = await db.$queryRawUnsafe<Array<{ total: bigint | number; nulls: bigint | number }>>(
        `SELECT count(*) AS total, count(*) FILTER (WHERE embedding IS NULL) AS nulls FROM ${spec.table}`,
      );
      const total = Number(rows?.[0]?.total ?? 0);
      const nullEmbeddings = Number(rows?.[0]?.nulls ?? 0);
      out.push({
        table: name,
        total,
        nullEmbeddings,
        nonNullEmbeddings: Math.max(0, total - nullEmbeddings),
        available: true,
      });
    } catch {
      out.push({ table: name, total: 0, nullEmbeddings: 0, nonNullEmbeddings: 0, available: false });
    }
  }
  return out;
}

/** Load the saved checkpoint (or null when none exists) for `(targetSpec, mode)`. */
export async function getVectorReembedCheckpoint(
  targetSpec: string,
  mode: VectorReembedMode = 'rotate',
  checkpointStore: VectorReembedCheckpointStore = defaultCheckpointStore,
): Promise<VectorReembedCheckpoint | null> {
  const raw = await checkpointStore.get([...VECTOR_REEMBED_CHECKPOINT_NS], checkpointKeyFor(targetSpec, mode));
  if (!raw || typeof raw !== 'object') return null;
  return coerceCheckpoint(raw, targetSpec, mode, new Date().toISOString());
}

/** Priority table order for automated background rotation: small, high-value
 *  user facts, synced work docs, and KB chunks finish before the large unified
 *  memory store so users recover full semantic recall immediately after a seat
 *  rotation. */
export const VECTOR_REEMBED_PRIORITY_TABLES: readonly VectorStoreName[] = [
  'user_memory_facts',
  'work_sync_chunks',
  'project_chunks',
  'digby_memory',
];

/**
 * Seed an `in_progress` rotation checkpoint for `targetSpec` when switching the
 * instance's Embeddings seat so the background worker automatically drains all
 * 4 vector stores without manual SSH intervention. Idempotent by default (leaves
 * an existing checkpoint for the same spec untouched unless `opts.force` is true).
 */
export async function seedVectorReembedCheckpoint(
  targetSpec: string,
  opts?: {
    mode?: VectorReembedMode;
    force?: boolean;
    checkpointStore?: VectorReembedCheckpointStore;
    now?: () => number;
  },
): Promise<{ seeded: boolean; checkpoint: VectorReembedCheckpoint }> {
  const spec = targetSpec.trim();
  const mode: VectorReembedMode = opts?.mode === 'null-only' ? 'null-only' : 'rotate';
  const cpStore = opts?.checkpointStore ?? defaultCheckpointStore;
  const isoNow = new Date((opts?.now ?? Date.now)()).toISOString();
  const cpKey = checkpointKeyFor(spec, mode);
  if (!opts?.force) {
    const existing = await getVectorReembedCheckpoint(spec, mode, cpStore).catch(() => null);
    if (existing) return { seeded: false, checkpoint: existing };
  }
  const fresh = coerceCheckpoint(null, spec, mode, isoNow);
  fresh.status = 'in_progress';
  await cpStore.put([...VECTOR_REEMBED_CHECKPOINT_NS], cpKey, fresh);
  logger.info(`${VECTOR_REEMBED_SOURCE}: seeded in_progress ${mode} checkpoint for "${spec}"`);
  return { seeded: true, checkpoint: fresh };
}

export interface VectorReembedContinuationResult {
  active: boolean;
  updated: number;
  failed: number;
  completed: boolean;
  pausedReason: VectorReembedPassResult['pausedReason'] | 'cooldown';
}

/**
 * Bounded background worker continuation: when an `in_progress` rotation
 * checkpoint exists for the authoritative Embeddings seat, advance one gentle
 * slice (default <= 150 rows / 90 s, yielding immediately when an embed 429
 * cooldown is active). When no rotation is in progress, performs a single
 * context-store lookup and zero embed calls. Never throws.
 */
export async function runVectorStoreReembedContinuationOnce(opts?: {
  targetSpec?: string;
  batchSize?: number;
  throttleMs?: number;
  maxRowsPerPass?: number;
  deadlineMs?: number;
  expectedDims?: number;
  db?: VectorReembedDb;
  checkpointStore?: VectorReembedCheckpointStore;
  embedder?: VectorBatchEmbedder;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<VectorReembedContinuationResult> {
  try {
    if (!opts?.embedder && !(await embeddingsBackendConfigured())) {
      return { active: false, updated: 0, failed: 0, completed: false, pausedReason: 'unconfigured' };
    }
    const targetSpec = (opts?.targetSpec && opts.targetSpec.trim())
      ? opts.targetSpec.trim()
      : await authoritativeEmbedTargetSpec();
    const cpStore = opts?.checkpointStore ?? defaultCheckpointStore;
    const cp = await getVectorReembedCheckpoint(targetSpec, 'rotate', cpStore);
    if (!cp || cp.status === 'completed') {
      return { active: false, updated: 0, failed: 0, completed: cp?.status === 'completed', pausedReason: 'none' };
    }
    if (!opts?.embedder && embed429CooldownRemainingMs() > 0) {
      return { active: true, updated: 0, failed: 0, completed: false, pausedReason: 'cooldown' };
    }
    const res = await runVectorStoreReembedPass({
      targetSpec,
      mode: 'rotate',
      tables: [...VECTOR_REEMBED_PRIORITY_TABLES],
      preflight: false,
      batchSize: opts?.batchSize ?? 10,
      throttleMs: opts?.throttleMs ?? 250,
      maxRowsPerPass: opts?.maxRowsPerPass ?? 150,
      deadlineMs: opts?.deadlineMs ?? 90_000,
      expectedDims: opts?.expectedDims,
      maxRateLimitRetries: 1,
      db: opts?.db,
      checkpointStore: cpStore,
      embedder: opts?.embedder,
      sleep: opts?.sleep,
      now: opts?.now,
    });
    return {
      active: true,
      updated: res.passUpdated,
      failed: res.passFailed,
      completed: res.completed,
      pausedReason: res.pausedReason,
    };
  } catch (err: any) {
    logger.warn(`${VECTOR_REEMBED_SOURCE}: background continuation tick failed (non-fatal): ${String(err?.message ?? err).slice(0, 200)}`);
    return { active: false, updated: 0, failed: 0, completed: false, pausedReason: 'none' };
  }
}

/** Fetch the next keyset-paginated batch for a single vector table. */
async function fetchNextBatch(
  db: VectorReembedDb,
  spec: VectorStoreSpec,
  mode: VectorReembedMode,
  lastId: string | null,
  limit: number,
): Promise<RawVectorRow[]> {
  const nullClause = mode === 'null-only' ? 'embedding IS NULL' : 'TRUE';
  if (lastId) {
    return db.$queryRawUnsafe<RawVectorRow[]>(
      `SELECT ${spec.selectColumns} FROM ${spec.table}
        WHERE ${nullClause} AND id > $1
        ORDER BY id ASC
        LIMIT $2`,
      lastId,
      limit,
    );
  }
  return db.$queryRawUnsafe<RawVectorRow[]>(
    `SELECT ${spec.selectColumns} FROM ${spec.table}
      WHERE ${nullClause}
      ORDER BY id ASC
      LIMIT $1`,
    limit,
  );
}

/** Write a batch of validated `(id, vector)` pairs in ONE parameterized SQL statement. */
async function writeVectorBatch(
  db: VectorReembedDb,
  spec: VectorStoreSpec,
  mode: VectorReembedMode,
  pairs: ReadonlyArray<{ id: string; vec: number[] }>,
): Promise<number> {
  if (!pairs.length) return 0;
  const values: string[] = [];
  const params: unknown[] = [];
  let n = 1;
  for (const p of pairs) {
    values.push(`($${n++}::text, $${n++}::text)`);
    params.push(p.id, `[${p.vec.join(',')}]`);
  }
  const nullGuard = mode === 'null-only' ? ' AND t.embedding IS NULL' : '';
  return db.$executeRawUnsafe(
    `UPDATE ${spec.table} AS t
        SET embedding = v.vec::vector
       FROM (VALUES ${values.join(', ')}) AS v(id, vec)
      WHERE t.id = v.id${nullGuard}`,
    ...params,
  );
}

/**
 * Run one bounded, throttled, resumable re-embedding pass across the selected
 * `vector(1536)` stores. Persists checkpoint progress after every batch so a
 * partial pass, rate-limit pause, or SIGTERM resumes without duplicating work.
 */
export async function runVectorStoreReembedPass(
  opts: VectorReembedOptions = {},
): Promise<VectorReembedPassResult> {
  const nowFn = opts.now ?? (() => Date.now());
  const startedMs = nowFn();
  const isoNow = () => new Date(nowFn()).toISOString();
  const db: VectorReembedDb = opts.db ?? (prisma as unknown as VectorReembedDb);
  const cpStore: VectorReembedCheckpointStore = opts.checkpointStore ?? defaultCheckpointStore;
  const embedder: VectorBatchEmbedder = opts.embedder ?? defaultEmbedder;
  const sleepFn = opts.sleep ?? defaultSleep;

  const mode: VectorReembedMode = opts.mode === 'null-only' ? 'null-only' : 'rotate';
  const dryRun = opts.dryRun === true;
  const expectedDims = typeof opts.expectedDims === 'number' && opts.expectedDims > 0
    ? Math.floor(opts.expectedDims)
    : VECTOR_REEMBED_DIMS;
  const batchSize = Math.max(
    1,
    Math.min(MAX_BATCH_SIZE, Math.floor(opts.batchSize ?? DEFAULT_BATCH_SIZE)),
  );
  const throttleMs = Math.max(0, Math.floor(opts.throttleMs ?? DEFAULT_THROTTLE_MS));
  const embedTimeoutMs = Math.max(1_000, Math.floor(opts.embedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS));
  const maxRowsPerPass = opts.maxRowsPerPass === undefined
    ? DEFAULT_MAX_ROWS_PER_PASS
    : Math.max(0, Math.floor(opts.maxRowsPerPass));
  const deadlineMs = opts.deadlineMs === undefined
    ? DEFAULT_DEADLINE_MS
    : Math.max(0, Math.floor(opts.deadlineMs));
  const maxRateLimitRetries = Math.max(0, Math.floor(opts.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES));
  const rateLimitBackoffMs = Math.max(100, Math.floor(opts.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS));
  const selectedTables: VectorStoreName[] = opts.tables && opts.tables.length > 0
    ? [...new Set(opts.tables)]
    : [...VECTOR_STORE_NAMES];

  const targetSpec = (opts.targetSpec && opts.targetSpec.trim())
    ? opts.targetSpec.trim()
    : await authoritativeEmbedTargetSpec();
  const cpKey = checkpointKeyFor(targetSpec, mode);

  const existingRaw = opts.reset ? null : await cpStore.get([...VECTOR_REEMBED_CHECKPOINT_NS], cpKey).catch(() => null);
  const checkpoint = coerceCheckpoint(existingRaw, targetSpec, mode, isoNow());

  const counts = await countVectorStores(selectedTables, db);

  const finish = (
    pausedReason: VectorReembedPassResult['pausedReason'],
    passScanned: number,
    passUpdated: number,
    passFailed: number,
    passSkipped: number,
    preflightOk: boolean,
    preflightError?: string,
  ): VectorReembedPassResult => {
    const completed = selectedTables.every((t) => checkpoint.tables[t].done);
    checkpoint.status = completed ? 'completed' : 'in_progress';
    checkpoint.updatedAt = isoNow();
    const elapsedMs = Math.max(0, nowFn() - startedMs);
    const totalRows = counts.reduce((acc, c) => acc + c.total, 0);
    const totalNulls = counts.reduce((acc, c) => acc + c.nullEmbeddings, 0);
    const summary = (
      `${VECTOR_REEMBED_SOURCE} [${mode} -> ${targetSpec}]: ` +
      (dryRun
        ? `dry-run tables=${selectedTables.length} total=${totalRows} nulls=${totalNulls}`
        : `scanned=${passScanned} updated=${passUpdated} failed=${passFailed} skipped=${passSkipped} completed=${completed} paused=${pausedReason}`)
    ).slice(0, 240);
    return {
      targetSpec,
      mode,
      dryRun,
      completed,
      pausedReason,
      preflightOk,
      ...(preflightError ? { preflightError } : {}),
      counts,
      passScanned,
      passUpdated,
      passFailed,
      passSkipped,
      checkpoint,
      elapsedMs,
      summary,
    };
  };

  if (dryRun) {
    return finish('none', 0, 0, 0, 0, true);
  }

  if (!opts.embedder && !(await embeddingsBackendConfigured())) {
    return finish('unconfigured', 0, 0, 0, 0, false, 'no embeddings backend configured on this instance');
  }

  // Preflight: confirm the target spec returns a valid 1536-dim finite vector before touching Postgres
  if (opts.preflight !== false) {
    try {
      const preVecs = await embedder(targetSpec, ['digby vector store re-embed preflight'], embedTimeoutMs);
      if (!Array.isArray(preVecs) || preVecs.length !== 1 || !validateVector(preVecs[0], expectedDims)) {
        const gotDims = Array.isArray(preVecs?.[0]) ? preVecs[0].length : 0;
        const msg = `preflight vector validation failed for "${targetSpec}": expected ${expectedDims} finite dims, got ${gotDims}`;
        logger.warn(`${VECTOR_REEMBED_SOURCE}: ${msg}`);
        return finish('preflight_failed', 0, 0, 0, 0, false, msg);
      }
    } catch (err: any) {
      const msg = `preflight embed failed for "${targetSpec}": ${String(err?.message ?? err).slice(0, 240)}`;
      logger.warn(`${VECTOR_REEMBED_SOURCE}: ${msg}`);
      return finish('preflight_failed', 0, 0, 0, 0, false, msg);
    }
  }

  const persistCheckpoint = async () => {
    checkpoint.updatedAt = isoNow();
    checkpoint.status = selectedTables.every((t) => checkpoint.tables[t].done) ? 'completed' : 'in_progress';
    await cpStore.put([...VECTOR_REEMBED_CHECKPOINT_NS], cpKey, checkpoint);
  };

  const embedWithRateLimitRetry = async (
    texts: string[],
  ): Promise<{ ok: true; vectors: number[][] } | { ok: false; rateLimited: boolean; error: any }> => {
    let resume: EmbedResumePoint | undefined;
    for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
      try {
        const vectors = await embedder(targetSpec, texts, embedTimeoutMs, resume);
        return { ok: true, vectors };
      } catch (err: any) {
        const cause = describeEmbedFailure(err);
        // RESUME (2026-12-30 G4 gate-saturation fix): a transient retry
        // continues from the failed batch when the error carries a resume
        // point — completed batches are never re-sent to the gate.
        const partial = err?.embedResume as EmbedResumePoint | undefined;
        if (partial && Number.isFinite(partial.batchesDone) && partial.batchesDone > 0 && Array.isArray(partial.vectors)) resume = partial;
        const is429 = embedFailureRateLimited(cause);
        const isTransient = !is429 && isTransientEmbedError(err);
        if (is429 || isTransient) {
          const reason = is429
            ? 'rate limited (429)'
            : cause.status
              ? `transient HTTP ${cause.status}`
              : `transient ${cause.kind} (${String(err?.message ?? cause.message).slice(0, 120)})`;
          if (attempt < maxRateLimitRetries) {
            const backoff = rateLimitBackoffMs * Math.pow(2, attempt);
            logger.warn(`${VECTOR_REEMBED_SOURCE}: ${reason} on "${targetSpec}" — backing off ${backoff}ms (attempt ${attempt + 1}/${maxRateLimitRetries})`);
            await sleepFn(backoff);
            continue;
          }
          logger.warn(`${VECTOR_REEMBED_SOURCE}: ${reason} on "${targetSpec}" — retries exhausted, pausing pass cleanly without advancing lastId`);
          return { ok: false, rateLimited: is429, error: err };
        }
        return { ok: false, rateLimited: false, error: err };
      }
    }
    return { ok: false, rateLimited: true, error: new Error('transient embed retries exhausted') };
  };

  let passScanned = 0;
  let passUpdated = 0;
  let passFailed = 0;
  let passSkipped = 0;
  let pausedReason: VectorReembedPassResult['pausedReason'] = 'none';
  let batchesIssued = 0;

  for (const tableName of selectedTables) {
    const spec = VECTOR_STORE_SPECS[tableName];
    const tableCp = checkpoint.tables[tableName];
    if (tableCp.done) continue;

    while (!tableCp.done) {
      if (opts.shouldStop?.()) {
        pausedReason = 'stopped';
        break;
      }
      if (deadlineMs > 0 && nowFn() - startedMs >= deadlineMs) {
        pausedReason = 'deadline';
        break;
      }
      if (maxRowsPerPass > 0 && passScanned >= maxRowsPerPass) {
        pausedReason = 'max_rows';
        break;
      }

      const remainingBudget = maxRowsPerPass > 0 ? Math.max(1, maxRowsPerPass - passScanned) : batchSize;
      const limit = Math.min(batchSize, remainingBudget);

      let rows: RawVectorRow[];
      try {
        rows = await fetchNextBatch(db, spec, mode, tableCp.lastId, limit);
      } catch (err: any) {
        logger.warn(`${VECTOR_REEMBED_SOURCE}: table "${tableName}" scan failed: ${String(err?.message ?? err).slice(0, 200)}`);
        pausedReason = 'scan_failed';
        tableCp.updatedAt = isoNow();
        await persistCheckpoint();
        break;
      }

      if (rows.length === 0) {
        tableCp.done = true;
        tableCp.updatedAt = isoNow();
        await persistCheckpoint();
        break;
      }

      if (batchesIssued > 0 && throttleMs > 0) {
        await sleepFn(throttleMs);
      }
      batchesIssued += 1;

      const validRows: Array<{ id: string; text: string }> = [];
      let batchSkipped = 0;
      for (const r of rows) {
        const text = rowEmbedText(tableName, r).trim();
        if (!text) {
          batchSkipped += 1;
        } else {
          validRows.push({ id: r.id, text });
        }
      }

      let batchUpdated = 0;
      let batchFailed = 0;
      let rateLimited = false;
      let transientError = false;

      if (validRows.length > 0) {
        const embRes = await embedWithRateLimitRetry(validRows.map((r) => r.text));
        if (embRes.ok) {
          const pairs: Array<{ id: string; vec: number[] }> = [];
          for (let i = 0; i < validRows.length; i += 1) {
            const vec = embRes.vectors[i];
            if (validateVector(vec, expectedDims)) {
              pairs.push({ id: validRows[i].id, vec });
            } else {
              batchFailed += 1;
            }
          }
          if (pairs.length > 0) {
            await writeVectorBatch(db, spec, mode, pairs);
            batchUpdated += pairs.length;
          }
        } else if (embRes.rateLimited) {
          rateLimited = true;
        } else if (validRows.length > 1 && isDeterministicBatchInputError(embRes.error)) {
          // Poison-row isolation: embed row by row so one malformed input never stalls its batch
          const rescued: Array<{ id: string; vec: number[] }> = [];
          for (const vr of validRows) {
            const single = await embedWithRateLimitRetry([vr.text]);
            if (single.ok && validateVector(single.vectors[0], expectedDims)) {
              rescued.push({ id: vr.id, vec: single.vectors[0] });
            } else if (!single.ok && single.rateLimited) {
              rateLimited = true;
              break;
            } else if (!single.ok && isTransientEmbedError(single.error)) {
              transientError = true;
              break;
            } else {
              batchFailed += 1;
            }
          }
          if (rescued.length > 0) {
            await writeVectorBatch(db, spec, mode, rescued);
            batchUpdated += rescued.length;
          }
        } else if (isTransientEmbedError(embRes.error)) {
          transientError = true;
          logger.warn(
            `${VECTOR_REEMBED_SOURCE}: transient embed failure on ${tableName} (${validRows.length} row(s)) — pausing without advancing cursor: ${String(embRes.error?.message ?? embRes.error).slice(0, 200)}`,
          );
        } else {
          batchFailed += validRows.length;
          logger.warn(
            `${VECTOR_REEMBED_SOURCE}: batch failed on ${tableName} (${validRows.length} row(s)): ${String(embRes.error?.message ?? embRes.error).slice(0, 200)}`,
          );
        }
      }

      if (rateLimited) {
        // Do NOT advance lastId past an unembedded rate-limited batch so the next pass retries it
        pausedReason = 'rate_limited';
        await persistCheckpoint();
        break;
      }

      if (transientError) {
        // Do NOT advance lastId past an unembedded transient failure (5xx/timeout/network) so the next pass retries it
        pausedReason = 'transient_error';
        await persistCheckpoint();
        break;
      }

      const lastId = rows[rows.length - 1].id;
      tableCp.lastId = lastId;
      tableCp.scanned += rows.length;
      tableCp.updated += batchUpdated;
      tableCp.failed += batchFailed;
      tableCp.skipped += batchSkipped;
      tableCp.updatedAt = isoNow();
      if (rows.length < limit) {
        tableCp.done = true;
      }

      passScanned += rows.length;
      passUpdated += batchUpdated;
      passFailed += batchFailed;
      passSkipped += batchSkipped;

      await persistCheckpoint();

      opts.onProgress?.({
        table: tableName,
        batchScanned: rows.length,
        batchUpdated,
        batchFailed,
        tableScanned: tableCp.scanned,
        tableUpdated: tableCp.updated,
        lastId,
      });
    }

    if (pausedReason !== 'none') break;
  }

  const result = finish(pausedReason, passScanned, passUpdated, passFailed, passSkipped, true);
  logger.info(result.summary);
  return result;
}
