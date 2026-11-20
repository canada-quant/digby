/**
 * ENG-17 — the EXPORT surfaces' shared engine: candidate runs → privacy gate →
 * builder → filters → JSONL, with stats.
 *
 * SOVEREIGN BY CONSTRUCTION: this module reads Postgres and writes ONLY the
 * local filesystem under TRAINING_DATA_DIR (default <cwd>/training-data) or
 * the caller's HTTP response — it imports no HTTP client and opens no socket.
 *   <dir>/exports/<id>.jsonl.gz                 an admin export (newest 20 kept)
 *   <dir>/rolling/trajectories-YYYY-MM-DD.jsonl.gz  continuous capture (one gzip
 *                                                member appended per pass; age
 *                                                and size bounded)
 * In Docker, mount one volume at that path on the backend AND the worker, so
 * the worker's rolling dataset and the web process's exports sit together.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { randomBytes } from 'crypto';
import { buildTrajectory, type BuildOptions } from './trajectory-builder';
import { ConsentCache, countGhostChatRuns, listCandidateRuns, loadRunSource, type LoaderClient } from './trajectory-loader';
import {
  LABEL_SOURCES, RUN_KINDS,
  type DurableRunKind, type LabelSource, type RunKind, type TrajectoryLine,
} from './trajectory-schema';
import {
  TRAINING_CAPTURE_KEY, TRAINING_EXPORTS_NS, TRAINING_STORE_NS,
  getTrainingConfig, type ExclusionReason, type TrainingDataConfig, type UserChoice,
} from './trajectory-settings';

// ── Filters ──────────────────────────────────────────────────────────────────

export interface ExportFilters {
  since: Date;
  until: Date;
  kinds: RunKind[];
  minReward?: number | null;
  hasChecks?: boolean;
  /** Case-insensitive substring of any model the run used. */
  model?: string | null;
  /** Exact role (coding, chat, fleet_supervisor, a worker role …). */
  role?: string | null;
  /** Stop after this many exported lines. */
  limit?: number;
}

export const MAX_EXPORT_LINES = 100_000;
export const MAX_STREAM_LINES = 10_000;

/** The durable kinds a filter needs read: browser / computer ride inside coding and chat runs. */
export function durableKindsFor(kinds: readonly RunKind[]): DurableRunKind[] {
  const out = new Set<DurableRunKind>();
  for (const k of kinds) {
    if (k === 'coding' || k === 'chat') out.add(k);
    else { out.add('coding'); out.add('chat'); }
  }
  return [...out];
}

/** Does an exported line pass the admin's filters? Pure. */
export function matchesFilters(line: TrajectoryLine, f: Omit<ExportFilters, 'since' | 'until' | 'limit'>): boolean {
  const kinds = f.kinds.length ? f.kinds : [...RUN_KINDS];
  const kindHit = kinds.includes(line.run.kind) || line.run.uses.some((u) => kinds.includes(u));
  if (!kindHit) return false;
  if (typeof f.minReward === 'number' && Number.isFinite(f.minReward)) {
    if (line.reward.value === null || line.reward.value < f.minReward) return false;
  }
  if (f.hasChecks && !line.labels.some((l) => l.source === 'check')) return false;
  if (f.model && !line.run.models.some((m) => m.toLowerCase().includes(String(f.model).toLowerCase()))) return false;
  if (f.role && !line.run.roles.includes(String(f.role))) return false;
  return true;
}

// ── Stats ────────────────────────────────────────────────────────────────────

export interface ExportStats {
  candidates: number;
  exported: number;
  byKind: Record<string, number>;
  excluded: Partial<Record<ExclusionReason | 'missing' | 'error', number>>;
  /** Exported lines carrying ≥ 1 label of each source (coverage = this / exported). */
  labelCoverage: Record<LabelSource, number>;
  labelCounts: Record<LabelSource, number>;
  rewardMean: number | null;
  /** Reward histogram: [-1,-0.5) [-0.5,0) [0,0.5) [0.5,1] and null. */
  rewardBuckets: { neg: number; lowNeg: number; lowPos: number; pos: number; none: number };
  steps: number;
  bytes: number;
  redaction: { secrets: number; pii: number; truncated: number };
}

export function newStats(): ExportStats {
  const zero = Object.fromEntries(LABEL_SOURCES.map((s) => [s, 0])) as Record<LabelSource, number>;
  return {
    candidates: 0, exported: 0, byKind: {}, excluded: {},
    labelCoverage: { ...zero }, labelCounts: { ...zero },
    rewardMean: null, rewardBuckets: { neg: 0, lowNeg: 0, lowPos: 0, pos: 0, none: 0 },
    steps: 0, bytes: 0, redaction: { secrets: 0, pii: 0, truncated: 0 },
  };
}

let rewardSum = new WeakMap<ExportStats, { sum: number; n: number }>();

export function addExcluded(stats: ExportStats, reason: ExclusionReason | 'missing' | 'error', n = 1): void {
  stats.excluded[reason] = (stats.excluded[reason] ?? 0) + n;
}

export function addLine(stats: ExportStats, line: TrajectoryLine, bytes: number): void {
  stats.exported += 1;
  stats.byKind[line.run.kind] = (stats.byKind[line.run.kind] ?? 0) + 1;
  for (const u of line.run.uses) stats.byKind[u] = (stats.byKind[u] ?? 0) + 1;
  const seen = new Set<LabelSource>();
  for (const l of line.labels) { stats.labelCounts[l.source] += 1; seen.add(l.source); }
  for (const s of seen) stats.labelCoverage[s] += 1;
  stats.steps += line.steps.length;
  stats.bytes += bytes;
  stats.redaction.secrets += line.redaction.secrets;
  stats.redaction.pii += line.redaction.pii;
  stats.redaction.truncated += line.redaction.truncated;
  const v = line.reward.value;
  if (v === null) stats.rewardBuckets.none += 1;
  else if (v < -0.5) stats.rewardBuckets.neg += 1;
  else if (v < 0) stats.rewardBuckets.lowNeg += 1;
  else if (v < 0.5) stats.rewardBuckets.lowPos += 1;
  else stats.rewardBuckets.pos += 1;
  if (v !== null) {
    const acc = rewardSum.get(stats) ?? { sum: 0, n: 0 };
    acc.sum += v; acc.n += 1;
    rewardSum.set(stats, acc);
    stats.rewardMean = Math.round((acc.sum / acc.n) * 10_000) / 10_000;
  }
}

/** Test seam: forget running reward sums. */
export function __resetStatsForTests(): void { rewardSum = new WeakMap(); }

// ── The generator ────────────────────────────────────────────────────────────

export function buildOptionsFrom(cfg: TrainingDataConfig, now?: Date): BuildOptions {
  return {
    piiRedaction: cfg.piiRedaction,
    includeSystemPrompt: cfg.includeSystemPrompt,
    toolResultMaxChars: cfg.toolResultMaxChars,
    textMaxChars: cfg.textMaxChars,
    argsMaxChars: cfg.argsMaxChars,
    ...(now ? { now } : {}),
  };
}

export interface GenerateDeps {
  /** Per-person choice reader (default: the context store). */
  choiceOf?: (userId: string) => Promise<UserChoice | null>;
  now?: Date;
  /** Called for every candidate run before it is loaded (the capture cursor follows it). */
  onCandidate?: (ref: { kind: DurableRunKind; id: string; at: Date }) => void;
}

/**
 * Every exportable line of the window, in run order, with the stats updated
 * as it goes (candidates, exclusions by reason, label coverage). Stops at
 * `filters.limit` (bounded by MAX_EXPORT_LINES).
 */
export async function* generateTrajectories(client: LoaderClient, filters: ExportFilters, cfg: TrainingDataConfig, stats: ExportStats, deps: GenerateDeps = {}): AsyncGenerator<TrajectoryLine> {
  if (!cfg.enabled) { addExcluded(stats, 'instance_off'); return; }
  const kinds = durableKindsFor(filters.kinds.length ? filters.kinds : [...RUN_KINDS]);
  const limit = Math.min(MAX_EXPORT_LINES, Math.max(1, Math.floor(filters.limit ?? MAX_EXPORT_LINES)));
  const query = { since: filters.since, until: filters.until, kinds };
  const ghosts = await countGhostChatRuns(client, query);
  if (ghosts) addExcluded(stats, 'ghost', ghosts);
  const consent = new ConsentCache(client, cfg, deps.choiceOf);
  const opts = buildOptionsFrom(cfg, deps.now);
  for await (const ref of listCandidateRuns(client, query)) {
    stats.candidates += 1;
    deps.onCandidate?.(ref);
    let loaded;
    try {
      loaded = await loadRunSource(client, ref, cfg, consent);
    } catch {
      addExcluded(stats, 'error');
      continue;
    }
    if ('missing' in loaded) { addExcluded(stats, 'missing'); continue; }
    if ('excluded' in loaded) { addExcluded(stats, loaded.excluded); continue; }
    let built;
    try {
      built = buildTrajectory(loaded.source, opts);
    } catch {
      addExcluded(stats, 'error');
      continue;
    }
    if (!built.line) { addExcluded(stats, built.skipped ?? 'no_steps'); continue; }
    if (!matchesFilters(built.line, filters)) { addExcluded(stats, 'filtered'); continue; }
    yield built.line;
    if (stats.exported >= limit) return;
  }
}

/** Write every line through `write` (one JSON object + '\n' each); returns the stats. */
export async function writeTrajectories(client: LoaderClient, filters: ExportFilters, cfg: TrainingDataConfig, write: (chunk: string) => void | Promise<void>, deps: GenerateDeps = {}): Promise<ExportStats> {
  const stats = newStats();
  for await (const line of generateTrajectories(client, filters, cfg, stats, deps)) {
    const text = `${JSON.stringify(line)}\n`;
    await write(text);
    addLine(stats, line, Buffer.byteLength(text));
  }
  return stats;
}

// ── Local storage ────────────────────────────────────────────────────────────

export function trainingDataDir(env: Record<string, string | undefined> = process.env): string {
  const raw = String(env.TRAINING_DATA_DIR ?? '').trim();
  return path.resolve(raw || path.join(process.cwd(), 'training-data'));
}

export const EXPORT_ID_RE = /^tx_[0-9a-f]{16}$/;
export const KEEP_EXPORT_FILES = 20;

/** The export file for an id — null for a malformed id (never a path outside the directory). */
export function exportFilePath(id: string, env: Record<string, string | undefined> = process.env): string | null {
  if (!EXPORT_ID_RE.test(id)) return null;
  const dir = path.join(trainingDataDir(env), 'exports');
  const p = path.join(dir, `${id}.jsonl.gz`);
  return path.dirname(p) === dir ? p : null;
}

/** Gzip `lines` into a NEW file (atomic: a temp name renamed on success). */
async function writeGzipFile(target: string, produce: (write: (chunk: string) => Promise<void>) => Promise<void>): Promise<number> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.partial`;
  const gzip = zlib.createGzip();
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  const done = new Promise<void>((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); gzip.on('error', reject); });
  gzip.pipe(out);
  const write = (chunk: string) => new Promise<void>((resolve) => { if (gzip.write(chunk)) resolve(); else gzip.once('drain', () => resolve()); });
  try {
    await produce(write);
  } finally {
    gzip.end();
  }
  await done;
  await fs.promises.rename(tmp, target);
  return (await fs.promises.stat(target)).size;
}

// ── Admin exports (one at a time, recorded in the context store) ─────────────

export interface ExportRecord {
  id: string;
  status: 'running' | 'done' | 'failed';
  filters: { since: string; until: string; kinds: RunKind[]; minReward: number | null; hasChecks: boolean; model: string | null; role: string | null; limit: number | null };
  stats: ExportStats | null;
  fileBytes: number | null;
  /** The box that holds the file (exports are local to the process that wrote them). */
  host: string;
  createdAt: string;
  finishedAt: string | null;
  createdBy: string | null;
  error: string | null;
}

function recordFilters(f: ExportFilters): ExportRecord['filters'] {
  return {
    since: f.since.toISOString(), until: f.until.toISOString(), kinds: [...f.kinds],
    minReward: typeof f.minReward === 'number' ? f.minReward : null, hasChecks: !!f.hasChecks,
    model: f.model || null, role: f.role || null, limit: f.limit ?? null,
  };
}

async function storeMod() { return import('../memory/context-store'); }

export async function listExports(): Promise<ExportRecord[]> {
  const { storeListNamespace } = await storeMod();
  const rows = await storeListNamespace<ExportRecord>([...TRAINING_EXPORTS_NS], 1000);
  return rows.map((r) => r.value).filter((r) => r && typeof r.id === 'string').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getExport(id: string): Promise<ExportRecord | null> {
  if (!EXPORT_ID_RE.test(id)) return null;
  const { storeGet } = await storeMod();
  return storeGet<ExportRecord>([...TRAINING_EXPORTS_NS], id);
}

async function putExport(rec: ExportRecord): Promise<void> {
  const { storePut } = await storeMod();
  await storePut([...TRAINING_EXPORTS_NS], rec.id, rec as unknown as Record<string, unknown>);
}

export async function deleteExport(id: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const rec = await getExport(id);
  if (!rec) return false;
  const p = exportFilePath(id, env);
  if (p) await fs.promises.rm(p, { force: true }).catch(() => {});
  const { storeDelete } = await storeMod();
  await storeDelete([...TRAINING_EXPORTS_NS], id);
  return true;
}

/** A running export older than this is considered dead (the process that ran it went away). */
const STALE_RUNNING_MS = 6 * 3600 * 1000;

export class ExportConflictError extends Error {}

/**
 * Start an admin export in THIS process (fire-and-forget; the record tracks
 * progress). Refuses while the instance switch is off or another export runs.
 */
export async function startExport(client: LoaderClient, filters: ExportFilters, byUserId: string | null, deps: GenerateDeps & { env?: Record<string, string | undefined>; onDone?: (rec: ExportRecord) => void } = {}): Promise<ExportRecord> {
  const cfg = await getTrainingConfig();
  if (!cfg.enabled) throw new ExportConflictError('Training data export is off for this instance. Turn it on first.');
  const existing = await listExports();
  const now = Date.now();
  if (existing.some((r) => r.status === 'running' && now - Date.parse(r.createdAt) < STALE_RUNNING_MS)) {
    throw new ExportConflictError('Another export is still running. Wait for it to finish.');
  }
  const env = deps.env ?? process.env;
  const rec: ExportRecord = {
    id: `tx_${randomBytes(8).toString('hex')}`, status: 'running', filters: recordFilters(filters), stats: null, fileBytes: null,
    host: os.hostname(), createdAt: new Date(now).toISOString(), finishedAt: null, createdBy: byUserId, error: null,
  };
  await putExport(rec);
  const job = (async () => {
    const target = exportFilePath(rec.id, env) as string;
    let stats: ExportStats | null = null;
    try {
      const size = await writeGzipFile(target, async (write) => {
        stats = await writeTrajectories(client, filters, cfg, write, deps);
      });
      Object.assign(rec, { status: 'done', stats, fileBytes: size, finishedAt: new Date().toISOString() });
    } catch (err: any) {
      Object.assign(rec, { status: 'failed', stats, finishedAt: new Date().toISOString(), error: String(err?.message ?? err).slice(0, 300) });
      await fs.promises.rm(`${target}.partial`, { force: true }).catch(() => {});
    }
    await putExport(rec).catch(() => {});
    await pruneExports(env).catch(() => {});
    deps.onDone?.(rec);
  })();
  const { trackBackground } = await import('../../../utils/background-tasks');
  void trackBackground(job, `training-export:${rec.id}`);
  return rec;
}

/** Keep the newest KEEP_EXPORT_FILES finished exports (file + record). */
export async function pruneExports(env: Record<string, string | undefined> = process.env): Promise<number> {
  const all = (await listExports()).filter((r) => r.status !== 'running');
  let removed = 0;
  for (const r of all.slice(KEEP_EXPORT_FILES)) {
    if (await deleteExport(r.id, env)) removed += 1;
  }
  return removed;
}

// ── Continuous capture (worker cron 'training-capture') ──────────────────────

export interface CaptureState {
  /** Per durable kind: everything before this instant has been captured. */
  cursors: Partial<Record<DurableRunKind, string>>;
  lastRunAt: string | null;
  lastLines: number;
  totalLines: number;
  files: number;
  bytes: number;
  host: string | null;
  lastError: string | null;
}

export const CAPTURE_MAX_LINES_PER_PASS = 2_000;
/** Runs younger than this are left for the next pass (late receipts / metrics land first). */
export const CAPTURE_SETTLE_MS = 5 * 60_000;
const ROLLING_FILE_RE = /^trajectories-(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;

export async function getCaptureState(): Promise<CaptureState> {
  const empty: CaptureState = { cursors: {}, lastRunAt: null, lastLines: 0, totalLines: 0, files: 0, bytes: 0, host: null, lastError: null };
  try {
    const { storeGet } = await storeMod();
    return { ...empty, ...((await storeGet<Partial<CaptureState>>([...TRAINING_STORE_NS], TRAINING_CAPTURE_KEY)) ?? {}) };
  } catch {
    return empty;
  }
}

/** Delete rolling files past the retention age, then the oldest until the set fits the size cap. Returns the survivors. */
export async function pruneRolling(dir: string, retentionDays: number, maxMb: number, now = new Date()): Promise<{ files: number; bytes: number; removed: number }> {
  let entries: Array<{ name: string; day: string; size: number }> = [];
  try {
    for (const name of await fs.promises.readdir(dir)) {
      const m = ROLLING_FILE_RE.exec(name);
      if (!m) continue;
      const st = await fs.promises.stat(path.join(dir, name));
      entries.push({ name, day: m[1], size: st.size });
    }
  } catch {
    return { files: 0, bytes: 0, removed: 0 };
  }
  entries.sort((a, b) => a.day.localeCompare(b.day));
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
  let removed = 0;
  const keep: typeof entries = [];
  for (const e of entries) {
    if (e.day < cutoff) { await fs.promises.rm(path.join(dir, e.name), { force: true }); removed += 1; } else keep.push(e);
  }
  entries = keep;
  const cap = maxMb * 1024 * 1024;
  let total = entries.reduce((a, e) => a + e.size, 0);
  while (total > cap && entries.length > 1) {
    const oldest = entries.shift()!;
    await fs.promises.rm(path.join(dir, oldest.name), { force: true });
    total -= oldest.size;
    removed += 1;
  }
  return { files: entries.length, bytes: total, removed };
}

/**
 * One capture pass, per durable kind: the finished runs since that kind's
 * cursor (settled for CAPTURE_SETTLE_MS, at most CAPTURE_MAX_LINES_PER_PASS
 * each) appended as ONE gzip member to today's rolling file; retention + size
 * cap enforced; the cursors advanced. Never throws — returns the ≤ 200-char
 * summary for cron_jobs.lastStatus.
 */
export async function runTrainingCaptureOnce(deps: { client?: LoaderClient; env?: Record<string, string | undefined>; now?: Date; choiceOf?: GenerateDeps['choiceOf'] } = {}): Promise<string> {
  try {
    const cfg = await getTrainingConfig();
    if (!cfg.enabled || !cfg.capture.enabled) return 'off';
    const client = deps.client ?? (await import('../../../config/database')).default;
    const env = deps.env ?? process.env;
    const now = deps.now ?? new Date();
    const state = await getCaptureState();
    const until = new Date(now.getTime() - CAPTURE_SETTLE_MS);
    const dir = path.join(trainingDataDir(env), 'rolling');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const stats = { exported: 0, candidates: 0 };
    const chunks: string[] = [];
    const cursors: Partial<Record<DurableRunKind, string>> = { ...(state.cursors ?? {}) };
    for (const kind of ['coding', 'chat'] as const) {
      const since = cursors[kind] ? new Date(cursors[kind] as string) : new Date(until.getTime() - 86_400_000);
      if (!(since < until)) continue;
      const last: { at: Date | null } = { at: null };
      const kindStats = newStats();
      for await (const line of generateTrajectories(client, { since, until, kinds: [kind], limit: CAPTURE_MAX_LINES_PER_PASS }, cfg, kindStats, { choiceOf: deps.choiceOf, now, onCandidate: (ref) => { last.at = ref.at; } })) {
        const text = `${JSON.stringify(line)}\n`;
        chunks.push(text);
        addLine(kindStats, line, Buffer.byteLength(text));
      }
      stats.exported += kindStats.exported;
      stats.candidates += kindStats.candidates;
      // A pass that hit the cap resumes right after the last run it read; otherwise the whole window is done.
      const capped = kindStats.exported >= CAPTURE_MAX_LINES_PER_PASS && last.at;
      cursors[kind] = (capped && last.at ? new Date(new Date(last.at).getTime() + 1) : until).toISOString();
    }
    if (chunks.length) {
      const file = path.join(dir, `trajectories-${now.toISOString().slice(0, 10)}.jsonl.gz`);
      await fs.promises.appendFile(file, zlib.gzipSync(Buffer.from(chunks.join(''))), { mode: 0o600 });
    }
    const kept = await pruneRolling(dir, cfg.capture.retentionDays, cfg.capture.maxMb, now);
    const next: CaptureState = {
      cursors, lastRunAt: now.toISOString(), lastLines: stats.exported, totalLines: state.totalLines + stats.exported,
      files: kept.files, bytes: kept.bytes, host: os.hostname(), lastError: null,
    };
    const { storePut } = await storeMod();
    await storePut([...TRAINING_STORE_NS], TRAINING_CAPTURE_KEY, next as unknown as Record<string, unknown>);
    return `captured ${stats.exported} of ${stats.candidates} run(s); ${kept.files} file(s), ${Math.round(kept.bytes / 1024)} KB; pruned ${kept.removed}`.slice(0, 200);
  } catch (err: any) {
    try {
      const state = await getCaptureState();
      const { storePut } = await storeMod();
      await storePut([...TRAINING_STORE_NS], TRAINING_CAPTURE_KEY, { ...state, lastError: String(err?.message ?? err).slice(0, 200) } as unknown as Record<string, unknown>);
    } catch { /* the summary still reports it */ }
    return `failed: ${String(err?.message ?? err)}`.slice(0, 200);
  }
}
