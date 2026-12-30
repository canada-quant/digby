/**
 * memory-embed-backfill — the repair cron for NULL-embedding memory rows
 * (ticket d7bf73c2, 2026-10-17).
 *
 * A DashScope 429 used to drop a whole memStore batch to keyword-only with no
 * retry and no repair (Box C, 2026-10-16: "0/7 row(s) stored keyword-only —
 * http_4xx … Too many requests … throttled"). The 429-aware backoff in
 * embed-failure.ts now recovers most throttled batches in-call; this cron is
 * the safety net for the rows that still land `embedding IS NULL` (throttle
 * window outlived the in-call budget, transient 5xx, a provider blip): every
 * 15 minutes it re-embeds the oldest NULL rows and writes their vectors in
 * place, guarded by `AND embedding IS NULL` so it can never overwrite a
 * fresher vector.
 *
 * Bounded by design: ≤ MEMORY_EMBED_BACKFILL_BATCH_SIZE rows per tick (default
 * 50), one embed call per row, rows older than MEMORY_EMBED_BACKFILL_MAX_AGE_DAYS
 * (default 7) are left keyword-only forever (a chunk older than that is past
 * the 14d age-decay floor anyway), rows younger than 10 minutes are skipped so
 * the cron never races a store still inside its in-call 429 backoff, and a row
 * the provider REJECTS (400/413/422 — a permanently poison input) goes on a
 * short in-process cooldown instead of burning a call every tick.
 *
 * DB-only (Postgres + the embed API) — claimable on every worker, NOT
 * volume-bound. Kill switch MEMORY_EMBED_BACKFILL_DISABLED=1. Never throws;
 * returns a ≤200-char pass summary for cron_jobs.lastStatus (the
 * session-history-sync pattern).
 */
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { embedTexts, embedTextsForSpec, authoritativeEmbedTargetSpec, embeddingsBackendConfigured } from '../rag.service';
import { describeEmbedFailure, embedFailureRetryable, embedFailureRateLimited, type EmbedAbort } from './embed-failure';

export const SOURCE = 'memory-embed-backfill';

export const BACKFILL_BATCH_SIZE_DEFAULT = 50;
/** Phase 3: embed up to 10 rows per HTTP request (10× fewer calls), with
 *  automatic per-row isolation on non-429 batch failures so a single poison
 *  row never stalls its siblings. */
export const BACKFILL_SUB_BATCH_SIZE = 10;
/** Max age of a NULL row the cron will repair (2026-11-01 transport incident).
 *
 *  This was 7 days, and the 7-day window is why the repair never converged: the
 *  incident left 12,456 keyword-only rows whose OLDEST is 2026-07-29 (~95 days),
 *  so every row older than a week was permanently out of reach — the cron
 *  reported a clean tick while ~10% of the corpus stayed unembedded.
 *
 *  MEASURED 2026-11-01 (prod, digby_memory): NULL 12,456 / total 702,688, by age
 *  <1d 6,465 · <7d 4,942 · older 966 (of which the oldest is 95 days).
 *  BACKFILL_MAX_AGE_DAYS env still overrides; 120 days covers the whole tail. */
export const BACKFILL_MAX_AGE_DAYS_DEFAULT = 120;
/** A row younger than this may still be inside its store's in-call 429 backoff. */
export const BACKFILL_MIN_AGE_MINUTES_DEFAULT = 10;
/** A provider-REJECTED row waits this long before its next backfill attempt. */
export const BACKFILL_REJECT_COOLDOWN_MS_DEFAULT = 60 * 60 * 1000;

export function backfillBatchSize(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.MEMORY_EMBED_BACKFILL_BATCH_SIZE || '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : BACKFILL_BATCH_SIZE_DEFAULT;
}

export function backfillMaxAgeDays(envSource: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(envSource.MEMORY_EMBED_BACKFILL_MAX_AGE_DAYS || '', 10);
  return Number.isFinite(n) && n > 0 ? n : BACKFILL_MAX_AGE_DAYS_DEFAULT;
}

/** Per-row embed timeout — now the SINGLE-ROW FLOOR of the batch-aware group
 *  budget below.
 *
 *  BOUNDED BATCH (2026-11-01): a single-row embed answers in ~0.3–1.5 s, so the
 *  old 15 s was ~10× the real cost and it made the batch unbounded in practice —
 *  when /embeddings HANGS (the incident: no response at 90 s), 50 rows × 15 s =
 *  12.5 min, longer than the 8-min tick deadline, so the tick died before
 *  finishing its batch and the repaired-rows-per-hour rate collapsed. At 8 s
 *  50 rows worst case = 400 s < the tick deadline, so a full batch always lands
 *  inside its own tick. Matches EMBED_ROW_RETRY_TIMEOUT_MS (unified-memory). */
export const BACKFILL_EMBED_TIMEOUT_MS = 8_000;
/** Per-row allowance in the batch-aware group budget (2026-12-30, G4). Measured
 *  sovereign-gate batch latency is ~1.7–1.8 s; 3 s leaves headroom for a gate
 *  WAIT_SLOT_S wait without ever making the call unbounded. */
export const BACKFILL_EMBED_BATCH_ALLOWANCE_MS = 3_000;
/** Hard ceiling for ONE backfill group call (10-row sub-batch). With
 *  BACKFILL_SUB_BATCH_SIZE = 10 a 50-row tick is at most 5 groups = 150 s worst
 *  case, safely inside BACKFILL_TICK_DEADLINE_MS (8 min). */
export const BACKFILL_EMBED_CALL_BUDGET_CAP_MS = 30_000;
/** Bounded batch-aware call budget for a backfill group of `rowCount` rows.
 *
 *  2026-12-30 (G4, separate from the default-budget fix): the flat 8 s
 *  BACKFILL_EMBED_TIMEOUT_MS was sized for a SINGLE-ROW call, but since Phase 3
 *  a sub-batch of up to BACKFILL_SUB_BATCH_SIZE (10) rows goes to
 *  embedTextsForSpec in ONE call, where splitEmbedBatches (≤ 3 rows AND ≤ 6 500
 *  chars) fans it into up to one outbound HTTP request per row — batchCount
 *  8–10 for a ~31–35 KB group. At ~1.8 s per batch that group needs ~16–18 s,
 *  so the flat 8 s budget aborted it at batch 3–4 (rag_embed_call 03:10:51–
 *  03:12:47Z and 03:30:03Z: op embedTextsForSpec, lane pinned, batchCount 8–10,
 *  caller_timeout at 6 886–8 003 ms) and the aborted call threw away every batch
 *  already computed and fell into per-row isolation (10 more calls).
 *
 *  The budget scales with the group size — an upper bound on the outbound batch
 *  count, because splitEmbedBatches never emits more batches than inputs — from
 *  the 8 s single-row floor to the 30 s hard cap. It is the TOTAL call budget
 *  only: the per-ATTEMPT ceiling (EMBED_ATTEMPT_TIMEOUT_MS = 12 s in
 *  rag.service.ts) is untouched, and per-row isolation on a non-429 group
 *  failure is unchanged. */
export function backfillEmbedGroupBudgetMs(rowCount: number): number {
  const rows = Number.isFinite(rowCount) ? Math.max(1, Math.floor(rowCount)) : 1;
  return Math.min(
    BACKFILL_EMBED_CALL_BUDGET_CAP_MS,
    Math.max(BACKFILL_EMBED_TIMEOUT_MS, rows * BACKFILL_EMBED_BATCH_ALLOWANCE_MS),
  );
}
/** The tick's own deadline (round-1 F2, adversarial review 2bae74f9): the cron
 *  lease is CRON_LEASE_MS = 10 min, and worst case (env cap 200 rows × 15 s
 *  embed timeout) is 50 min — a tick that outlives its lease hands the job to
 *  a second worker mid-pass. The rows stay correct either way (the UPDATE is
 *  guarded by AND embedding IS NULL), so this is duplicate provider load, not
 *  corruption — but the load lands exactly when the provider is down. The
 *  deadline stops the row loop at 8 min: unfinished rows simply ride the next
 *  tick (15 min later), which is the cron's own repair cadence. */
export const BACKFILL_TICK_DEADLINE_MS = 8 * 60 * 1000;

interface BackfillRow {
  id: string;
  title: string | null;
  content: string;
  createdAt: Date;
}

export interface BackfillResult {
  scanned: number;
  embedded: number;
  failed: number;
  cooldown: number;
  oldestHours: number | null;
  summary: string;
}

/** In-process cooldown for provider-REJECTED rows (id → retry-not-before).
 *  Process-local by design: it only keeps ONE tick from re-burning a call on a
 *  row the provider just rejected; a restart clears it, and the max-age window
 *  is the hard bound. */
const rejectCooldown = new Map<string, number>();

export function __resetBackfillCooldownForTests(): void {
  rejectCooldown.clear();
}

/** One bounded backfill pass. Never throws. `tickDeadlineMs` is injectable for
 *  tests (production default BACKFILL_TICK_DEADLINE_MS). */
export async function runMemoryEmbedBackfillOnce(opts?: { now?: Date; tickDeadlineMs?: number }): Promise<string> {
  const now = opts?.now ?? new Date();
  // Self-host gate (2026-10-26): with no embeddings backend on this instance
  // (no embeddings seat override, no DASHSCOPE_API_KEY) every row fails and
  // the tick burns its full budget producing only error-log noise every 15
  // minutes. Check the CONFIG (pure — same resolution embedTexts uses, no
  // network) and idle quietly when nothing is configured (the news
  // scheduler's webSearchMissingOnInstance posture). Rows stay keyword-only
  // and the cron self-heals the moment an admin assigns the seat.
  if (!(await embeddingsBackendConfigured())) {
    return 'idle (no embeddings backend configured on this instance)';
  }
  const limit = backfillBatchSize();
  const maxAgeDays = backfillMaxAgeDays();
  const minAgeCutoff = new Date(now.getTime() - BACKFILL_MIN_AGE_MINUTES_DEFAULT * 60 * 1000);
  const maxAgeCutoff = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000);
  const tickStartMs = Date.now();
  const tickDeadlineMs = opts?.tickDeadlineMs ?? BACKFILL_TICK_DEADLINE_MS;
  // Prune expired cooldown entries (round-2 follow-up 5): the map is set-only
  // with lazy expiry, so entries never leave; bounded in practice by incident
  // volume, but this keeps it airtight at zero cost.
  if (rejectCooldown.size) {
    for (const [id, at] of rejectCooldown) if (at <= now.getTime()) rejectCooldown.delete(id);
  }
  const cooledIds = rejectCooldown.size ? [...rejectCooldown.keys()] : [];
  let rows: BackfillRow[] = [];
  try {
    // Wave-9 F5: exclude cooled poison IDs in SQL so 50 permanently-rejected
    // rows can never starve the scan for 120 days. Prioritize durable human
    // scopes (user -> chat -> project) ahead of high-volume ephemeral session
    // rows so personal memories repair on the very next tick instead of waiting
    // behind thousands of coding-session web_pipe/orchestrator rows.
    rows = cooledIds.length
      ? await prisma.$queryRawUnsafe<BackfillRow[]>(
          `SELECT id, title, content, created_at AS "createdAt" FROM digby_memory
            WHERE embedding IS NULL AND created_at >= $1 AND created_at <= $2
              AND NOT (id = ANY($4::text[]))
            ORDER BY CASE scope_type WHEN 'user' THEN 0 WHEN 'chat' THEN 1 WHEN 'project' THEN 2 ELSE 3 END, created_at ASC LIMIT $3`,
          maxAgeCutoff, minAgeCutoff, limit, cooledIds,
        )
      : await prisma.$queryRawUnsafe<BackfillRow[]>(
          `SELECT id, title, content, created_at AS "createdAt" FROM digby_memory
            WHERE embedding IS NULL AND created_at >= $1 AND created_at <= $2
            ORDER BY CASE scope_type WHEN 'user' THEN 0 WHEN 'chat' THEN 1 WHEN 'project' THEN 2 ELSE 3 END, created_at ASC LIMIT $3`,
          maxAgeCutoff, minAgeCutoff, limit,
        );
  } catch (err: any) {
    // Table absent (a fresh DB before any memStore) or a transient DB fault —
    // quiet: the next tick retries.
    logger.debug(`${SOURCE}: NULL-row scan skipped (non-fatal): ${err?.message ?? err}`);
    return 'scan skipped (table absent or db fault)';
  }
  // Drop rows still on the reject cooldown (bounded memory: only ids seen).
  const eligible = rows.filter(r => !rejectCooldown.has(r.id) || rejectCooldown.get(r.id)! <= now.getTime());
  const cooled = rows.length - eligible.length;
  let embedded = 0;
  let failed = 0;
  let deadlineStopped = 0;
  // Attribution of the LAST failed row this tick (goal 4e432dff). The summary
  // row carries it so the cron's own failures are dateable to a leg/side
  // instead of only being a number in `failed`.
  let lastFailureAbort: EmbedAbort | null = null;
  let lastFailureLeg: string | null = null;
  // Wave-9 F5: hoist authoritative embed target resolution out of the row loop.
  // Phase 3: process rows in sub-batches of BACKFILL_SUB_BATCH_SIZE (10) per
  // HTTP request with automatic per-row poison-input isolation on non-429 batch
  // failures (10× fewer round-trips while keeping 429 fast-stop & per-row cooldowns).
  let targetSpec: string | null = null;
  let rateLimitedStop = false;

  const embedOneRow = async (r: BackfillRow): Promise<'ok' | 'rate_limited' | 'failed'> => {
    const text = r.title ? `${r.title}\n${r.content}` : r.content;
    try {
      if (targetSpec === null) targetSpec = await authoritativeEmbedTargetSpec();
      const [vec] = await embedTextsForSpec(targetSpec, [text], { timeoutMs: backfillEmbedGroupBudgetMs(1), bucket: 'backfill' });
      if (!Array.isArray(vec) || !vec.length) throw new Error('provider returned no vector');
      await prisma.$executeRawUnsafe(
        `UPDATE digby_memory SET embedding = $2::vector WHERE id = $1 AND embedding IS NULL`,
        r.id, `[${vec.join(',')}]`,
      );
      embedded++;
      return 'ok';
    } catch (err: any) {
      failed++;
      const cause = describeEmbedFailure(err);
      lastFailureAbort = cause.abort;
      lastFailureLeg = cause.leg;
      if (embedFailureRateLimited(cause)) {
        return 'rate_limited';
      }
      if (embedFailureRetryable(cause)) {
        rejectCooldown.set(r.id, now.getTime() + BACKFILL_REJECT_COOLDOWN_MS_DEFAULT);
      }
      logger.debug(`${SOURCE}: row ${r.id} re-embed failed (non-fatal): ${cause.kind}${cause.status !== null ? ` HTTP ${cause.status}` : ''} (${cause.message})`);
      return 'failed';
    }
  };

  for (let start = 0; start < eligible.length; start += BACKFILL_SUB_BATCH_SIZE) {
    if (Date.now() - tickStartMs > tickDeadlineMs) {
      deadlineStopped += eligible.length - start;
      break;
    }
    const group = eligible.slice(start, start + BACKFILL_SUB_BATCH_SIZE);
    if (group.length === 1) {
      const st = await embedOneRow(group[0]);
      if (st === 'rate_limited') {
        rateLimitedStop = true;
        deadlineStopped += Math.max(0, eligible.length - (embedded + failed + deadlineStopped));
        logger.debug(`${SOURCE}: provider throttling (429) — tick stopped after ${embedded} embedded / ${failed} failed; remaining rows ride the next tick`);
        break;
      }
      continue;
    }
    const texts = group.map((r) => (r.title ? `${r.title}\n${r.content}` : r.content));
    try {
      if (targetSpec === null) targetSpec = await authoritativeEmbedTargetSpec();
      const vecs = await embedTextsForSpec(targetSpec, texts, { timeoutMs: backfillEmbedGroupBudgetMs(texts.length), bucket: 'backfill' });
      if (!Array.isArray(vecs) || vecs.length !== group.length || vecs.some((v) => !Array.isArray(v) || !v.length)) {
        throw new Error(`provider returned ${Array.isArray(vecs) ? vecs.length : 0}/${group.length} vectors`);
      }
      for (let j = 0; j < group.length; j++) {
        await prisma.$executeRawUnsafe(
          `UPDATE digby_memory SET embedding = $2::vector WHERE id = $1 AND embedding IS NULL`,
          group[j].id, `[${vecs[j].join(',')}]`,
        );
        embedded++;
      }
    } catch (batchErr: any) {
      const batchCause = describeEmbedFailure(batchErr);
      if (embedFailureRateLimited(batchCause)) {
        failed++;
        lastFailureAbort = batchCause.abort;
        lastFailureLeg = batchCause.leg;
        rateLimitedStop = true;
        deadlineStopped += Math.max(0, eligible.length - (embedded + failed + deadlineStopped));
        logger.debug(`${SOURCE}: provider throttling (429) — tick stopped after ${embedded} embedded / ${failed} failed; remaining rows ride the next tick`);
        break;
      }
      // Non-429 batch error (e.g., 1 poison input in a 10-row group): isolate
      // per row so clean siblings still succeed and only poison rows cool down.
      for (let j = 0; j < group.length; j++) {
        if (Date.now() - tickStartMs > tickDeadlineMs) {
          deadlineStopped += (eligible.length - (start + j));
          rateLimitedStop = true;
          break;
        }
        const st = await embedOneRow(group[j]);
        if (st === 'rate_limited') {
          rateLimitedStop = true;
          deadlineStopped += Math.max(0, eligible.length - (embedded + failed + deadlineStopped));
          logger.debug(`${SOURCE}: provider throttling (429) — tick stopped after ${embedded} embedded / ${failed} failed; remaining rows ride the next tick`);
          break;
        }
      }
      if (rateLimitedStop) break;
    }
  }
  const oldestHours = rows.length
    ? Math.round(((now.getTime() - new Date(rows[0].createdAt).getTime()) / 3_600_000) * 10) / 10
    : null;
  // COUNT FROM THE DATABASE, never from the logs (2026-11-01): the emit is a
  // once-per-process warn, so app_error_logs understates the real loss. Only
  // pay for the full-table count when this tick returned a full batch (`rows.length >= limit`)
  // — when fewer than `limit` rows were eligible, skip the full-table seqscan.
  let remainingNull: number | null = null;
  let totalRows: number | null = null;
  if (rows.length >= limit) {
    try {
      const counts = await prisma.$queryRawUnsafe<Array<{ nulls: bigint | number; total: bigint | number }>>(
        `SELECT count(*) FILTER (WHERE embedding IS NULL) AS nulls, count(*) AS total FROM digby_memory`,
      );
      const c = counts?.[0];
      if (c) {
        remainingNull = Number(c.nulls);
        totalRows = Number(c.total);
      }
    } catch { /* count is diagnostic — never fail the tick for it */ }
  }
  const summary = `${SOURCE}: scanned ${rows.length} embedded ${embedded} failed ${failed} cooldown ${cooled}${deadlineStopped ? ` stopped ${deadlineStopped}` : ''}${oldestHours !== null ? ` oldest ${oldestHours}h` : ''}${remainingNull !== null ? ` remaining ${remainingNull}` : ''}`.slice(0, 200);
  logger.info(summary);
  void import('../platform/loop-metrics.service')
    .then(({ recordLoopMetric, LOOP_METRIC_KINDS }) => recordLoopMetric({
      kind: LOOP_METRIC_KINDS.MEMORY_EMBED_BACKFILL,
      value: embedded,
      unit: 'rows',
      // Numeric counters LEAD the meta: the fleet metrics view truncates at 240
      // chars (d2a1fa00) and the counters are what the operator charts.
      meta: {
        // BUCKET + LEG on the repair tick (goal 4e432dff). The backfill used to
        // emit counts ONLY, so a cron that failed N rows said so without ever
        // writing a row that could be attributed — the failure lived in the
        // `failed` counter, not in the failure population an operator reads.
        // This row is the cron's own ATTEMPT attribution, and it carries the
        // same two keys the 24 h unattributed probe reads, so the repair flow
        // is inside the KPI by construction rather than out of sight.
        bucket: 'backfill', abort: lastFailureAbort, leg: lastFailureLeg,
        scanned: rows.length, embedded, failed, cooldown: cooled, stopped: deadlineStopped, limit, maxAgeDays, oldestHours, remainingNull, totalRows,
      },
    }))
    .catch(() => undefined);
  return summary;
}

/**
 * Phase 3 companion repair pass for NULL-embedding rows in `project_chunks`
 * (e.g., docs ingested in zero-embedding FTS mode before an embeddings seat was
 * configured) and `user_memory_facts`. Bounded, batched (`BACKFILL_SUB_BATCH_SIZE`),
 * pinned to `authoritativeEmbedTargetSpec()`, and strictly fail-open.
 */
export async function runSecondaryEmbedBackfillOnce(opts?: {
  maxChunks?: number;
  maxFacts?: number;
}): Promise<{ chunksEmbedded: number; factsEmbedded: number }> {
  if (!(await embeddingsBackendConfigured())) {
    return { chunksEmbedded: 0, factsEmbedded: 0 };
  }
  const maxChunks = Math.max(1, Math.min(100, Math.floor(opts?.maxChunks ?? 30)));
  const maxFacts = Math.max(1, Math.min(100, Math.floor(opts?.maxFacts ?? 30)));
  let chunksEmbedded = 0;
  let factsEmbedded = 0;
  let targetSpec: string | null = null;

  try {
    const chunkRows = await prisma.$queryRawUnsafe<Array<{ id: string; content: string }>>(
      `SELECT pc.id, pc.content
       FROM project_chunks pc
       JOIN project_documents pd ON pd.id = pc."documentId" AND pd.status = 'ready'
       WHERE pc.embedding IS NULL AND pc.content IS NOT NULL AND length(pc.content) > 0
       ORDER BY pd."createdAt" ASC, pc."chunkIndex" ASC
       LIMIT $1`,
      maxChunks,
    );
    for (let i = 0; i < (Array.isArray(chunkRows) ? chunkRows.length : 0); i += BACKFILL_SUB_BATCH_SIZE) {
      const group = chunkRows.slice(i, i + BACKFILL_SUB_BATCH_SIZE);
      if (targetSpec === null) targetSpec = await authoritativeEmbedTargetSpec();
      const vecs = await embedTextsForSpec(targetSpec, group.map((r) => r.content), {
        timeoutMs: backfillEmbedGroupBudgetMs(group.length),
        bucket: 'backfill',
      });
      if (!Array.isArray(vecs) || vecs.length !== group.length) break;
      for (let j = 0; j < group.length; j++) {
        if (!Array.isArray(vecs[j]) || !vecs[j].length) continue;
        await prisma.$executeRawUnsafe(
          `UPDATE project_chunks SET embedding = $2::vector WHERE id = $1 AND embedding IS NULL`,
          group[j].id, `[${vecs[j].join(',')}]`,
        );
        chunksEmbedded++;
      }
    }
  } catch (err: any) {
    logger.debug(`${SOURCE}: project_chunks backfill skipped (non-fatal): ${err?.message ?? err}`);
  }

  try {
    const factRows = await prisma.$queryRawUnsafe<Array<{ id: string; content: string }>>(
      `SELECT id, content
       FROM user_memory_facts
       WHERE "embedding" IS NULL AND content IS NOT NULL AND length(content) > 0
       ORDER BY "createdAt" ASC
       LIMIT $1`,
      maxFacts,
    );
    for (let i = 0; i < (Array.isArray(factRows) ? factRows.length : 0); i += BACKFILL_SUB_BATCH_SIZE) {
      const group = factRows.slice(i, i + BACKFILL_SUB_BATCH_SIZE);
      if (targetSpec === null) targetSpec = await authoritativeEmbedTargetSpec();
      const vecs = await embedTextsForSpec(targetSpec, group.map((r) => r.content), {
        timeoutMs: backfillEmbedGroupBudgetMs(group.length),
        bucket: 'backfill',
      });
      if (!Array.isArray(vecs) || vecs.length !== group.length) break;
      for (let j = 0; j < group.length; j++) {
        if (!Array.isArray(vecs[j]) || !vecs[j].length) continue;
        await prisma.$executeRawUnsafe(
          `UPDATE user_memory_facts SET "embedding" = $2::vector WHERE id = $1 AND "embedding" IS NULL`,
          group[j].id, `[${vecs[j].join(',')}]`,
        );
        factsEmbedded++;
      }
    }
  } catch (err: any) {
    logger.debug(`${SOURCE}: user_memory_facts backfill skipped (non-fatal): ${err?.message ?? err}`);
  }

  if (chunksEmbedded > 0 || factsEmbedded > 0) {
    logger.info(`${SOURCE}: secondary backfill embedded ${chunksEmbedded} project_chunk(s) and ${factsEmbedded} user_memory_fact(s)`);
  }
  return { chunksEmbedded, factsEmbedded };
}
