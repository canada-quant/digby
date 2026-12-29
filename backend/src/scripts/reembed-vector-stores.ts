/**
 * rag:reembed — throttled, resumable batch re-embedder CLI across all 4
 * `vector(1536)` stores (`digby_memory`, `project_chunks`, `user_memory_facts`,
 * `work_sync_chunks`) for Sovereign Embeddings Cutover (Wave B95).
 *
 * Usage:
 *   npm run rag:reembed -- --status [--target=<spec>] [--mode=rotate|null-only]
 *   npm run rag:reembed -- --dry-run [--target=<spec>] [--tables=digby_memory,project_chunks]
 *   npm run rag:reembed -- --target=<label:modelId> [--mode=rotate|null-only] \
 *     [--tables=digby_memory,project_chunks,user_memory_facts,work_sync_chunks] \
 *     [--batch=32] [--throttle-ms=250] [--max-rows=5000] [--deadline-min=10] [--reset]
 *
 * Exit codes:
 *   0 — completed (or clean dry-run / status / bounded pause with checkpoint saved)
 *   1 — invalid CLI arguments, preflight failure, unconfigured embeddings, or runtime error
 *   2 — paused on rate-limiting (HTTP 429) with checkpoint saved cleanly for resume
 */

import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_DEADLINE_MS,
  DEFAULT_MAX_ROWS_PER_PASS,
  DEFAULT_THROTTLE_MS,
  VECTOR_STORE_NAMES,
  type VectorReembedMode,
  type VectorStoreName,
  isVectorStoreName,
} from '../modules/digby/migration/vector-store-reembed.service';

export interface ReembedCliConfig {
  statusOnly: boolean;
  dryRun: boolean;
  reset: boolean;
  noPreflight: boolean;
  json: boolean;
  targetSpec?: string;
  mode: VectorReembedMode;
  tables: VectorStoreName[];
  batchSize: number;
  throttleMs: number;
  maxRowsPerPass: number;
  deadlineMs: number;
}

export function parseReembedCliArgs(argv: readonly string[]): { ok: true; config: ReembedCliConfig } | { ok: false; error: string } {
  const cfg: ReembedCliConfig = {
    statusOnly: false,
    dryRun: false,
    reset: false,
    noPreflight: false,
    json: false,
    mode: 'rotate',
    tables: [...VECTOR_STORE_NAMES],
    batchSize: DEFAULT_BATCH_SIZE,
    throttleMs: DEFAULT_THROTTLE_MS,
    maxRowsPerPass: DEFAULT_MAX_ROWS_PER_PASS,
    deadlineMs: DEFAULT_DEADLINE_MS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] ?? '').trim();
    if (!raw || raw === '--') continue;

    if (raw === '--status') { cfg.statusOnly = true; continue; }
    if (raw === '--dry-run') { cfg.dryRun = true; continue; }
    if (raw === '--reset') { cfg.reset = true; continue; }
    if (raw === '--no-preflight') { cfg.noPreflight = true; continue; }
    if (raw === '--json') { cfg.json = true; continue; }

    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const val = eq >= 0 ? raw.slice(eq + 1) : (argv[i + 1] ?? '');
    if (eq < 0 && ['--target', '--mode', '--tables', '--batch', '--throttle-ms', '--max-rows', '--deadline-min'].includes(flag)) {
      i += 1;
    }

    if (flag === '--target') {
      const t = val.trim();
      if (!t) return { ok: false, error: '--target requires a non-empty spec (e.g. sovereign:bge-m3)' };
      cfg.targetSpec = t;
      continue;
    }
    if (flag === '--mode') {
      if (val !== 'rotate' && val !== 'null-only') {
        return { ok: false, error: `invalid --mode "${val}" — expected "rotate" or "null-only"` };
      }
      cfg.mode = val;
      continue;
    }
    if (flag === '--tables') {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      if (!parts.length) return { ok: false, error: '--tables requires at least one table name' };
      const parsed: VectorStoreName[] = [];
      for (const p of parts) {
        if (!isVectorStoreName(p)) {
          return { ok: false, error: `unknown table "${p}" — expected one of: ${VECTOR_STORE_NAMES.join(', ')}` };
        }
        if (!parsed.includes(p)) parsed.push(p);
      }
      cfg.tables = parsed;
      continue;
    }
    if (flag === '--batch') {
      const n = Number.parseInt(val, 10);
      if (!Number.isFinite(n) || n < 1 || n > 100) return { ok: false, error: '--batch must be an integer between 1 and 100' };
      cfg.batchSize = n;
      continue;
    }
    if (flag === '--throttle-ms') {
      const n = Number.parseInt(val, 10);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: '--throttle-ms must be an integer >= 0' };
      cfg.throttleMs = n;
      continue;
    }
    if (flag === '--max-rows') {
      const n = Number.parseInt(val, 10);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: '--max-rows must be an integer >= 0 (0 = unlimited)' };
      cfg.maxRowsPerPass = n;
      continue;
    }
    if (flag === '--deadline-min') {
      const n = Number.parseFloat(val);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: '--deadline-min must be a number >= 0 (0 = unlimited)' };
      cfg.deadlineMs = Math.round(n * 60_000);
      continue;
    }

    return { ok: false, error: `unknown flag "${raw}"` };
  }

  return { ok: true, config: cfg };
}

export async function runReembedCli(
  argv: readonly string[],
  log: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseReembedCliArgs(argv);
  if (!parsed.ok) {
    log(`rag:reembed — ${parsed.error}`);
    return 1;
  }
  const cfg = parsed.config;
  const svc = await import('../modules/digby/migration/vector-store-reembed.service');
  const { authoritativeEmbedTargetSpec } = await import('../modules/digby/rag.service');
  const targetSpec = cfg.targetSpec || await authoritativeEmbedTargetSpec();

  if (cfg.statusOnly) {
    const [counts, checkpoint] = await Promise.all([
      svc.countVectorStores(cfg.tables),
      svc.getVectorReembedCheckpoint(targetSpec, cfg.mode),
    ]);
    if (cfg.json) {
      log(JSON.stringify({ targetSpec, mode: cfg.mode, counts, checkpoint }, null, 2));
      return 0;
    }
    log(`rag:reembed status [${cfg.mode} -> ${targetSpec}]`);
    for (const c of counts) {
      const cp = checkpoint?.tables[c.table];
      const cpSummary = cp
        ? ` | checkpoint: done=${cp.done} scanned=${cp.scanned} updated=${cp.updated} failed=${cp.failed} lastId=${cp.lastId ?? 'none'}`
        : ' | checkpoint: none';
      log(`  - ${c.table}: total=${c.total} nonNull=${c.nonNullEmbeddings} null=${c.nullEmbeddings}${c.available ? '' : ' (unavailable)'}${cpSummary}`);
    }
    return 0;
  }

  let stopRequested = false;
  const onSignal = () => {
    if (!stopRequested) {
      stopRequested = true;
      log('rag:reembed — signal received, checkpointing cleanly after the current batch...');
    }
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const res = await svc.runVectorStoreReembedPass({
      targetSpec,
      tables: cfg.tables,
      mode: cfg.mode,
      batchSize: cfg.batchSize,
      throttleMs: cfg.throttleMs,
      maxRowsPerPass: cfg.maxRowsPerPass,
      deadlineMs: cfg.deadlineMs,
      dryRun: cfg.dryRun,
      reset: cfg.reset,
      preflight: !cfg.noPreflight,
      shouldStop: () => stopRequested,
      onProgress: (ev) => {
        if (!cfg.json) {
          log(`  [${ev.table}] +${ev.batchScanned} scanned (+${ev.batchUpdated} updated, +${ev.batchFailed} failed) -> total=${ev.tableUpdated}/${ev.tableScanned} lastId=${ev.lastId ?? 'none'}`);
        }
      },
    });

    if (cfg.json) {
      log(JSON.stringify(res, null, 2));
    } else {
      log(res.summary);
      for (const c of res.counts) {
        const cp = res.checkpoint.tables[c.table];
        log(`  - ${c.table}: db_total=${c.total} db_null=${c.nullEmbeddings} | cp_done=${cp.done} cp_updated=${cp.updated} cp_failed=${cp.failed}`);
      }
      if (res.preflightError) log(`  preflight error: ${res.preflightError}`);
    }

    if (
      res.pausedReason === 'preflight_failed' ||
      res.pausedReason === 'unconfigured' ||
      res.pausedReason === 'scan_failed' ||
      res.pausedReason === 'transient_error'
    ) return 1;
    if (res.pausedReason === 'rate_limited') return 2;
    return 0;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

/* istanbul ignore next — CLI entrypoint */
if (require.main === module) {
  runReembedCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`rag:reembed — unexpected failure: ${err?.message ?? err}`);
      process.exit(1);
    });
}
