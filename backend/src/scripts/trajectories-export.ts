/**
 * ENG-17 — `npm run trajectories:export` — write `digby-trajectory/1` JSONL to a
 * LOCAL file (or stdout). Reads Postgres, writes the local filesystem, calls
 * nothing else. Same privacy gate as the admin API: the instance switch must
 * be on, and kids / deleted / opted-out people / ghost chats are never read.
 *
 * Usage (needs DATABASE_URL — the backend .env or the container env):
 *   cd backend && npm run trajectories:export -- --since 2026-11-01 --kind coding --out trajectories.jsonl.gz
 *   options: --until <date>  --kind coding|chat|browser|computer (repeat or comma-separate)
 *            --min-reward <-1..1>  --has-checks  --model <substring>  --role <role>  --limit <n>
 *            --dry-run (count + stats only, nothing written)  --out - (stdout)
 *   offline check against fixture runs (no DB): --fixtures runs.json [--dry-run]
 *   inside the prod image: node dist/scripts/trajectories-export.js --since …
 * Stats go to stderr as JSON; lines go to --out (gzip when it ends in .gz).
 */

import fs from 'fs';
import zlib from 'zlib';
import { RUN_KINDS, validateTrajectoryLine, type RunKind, type TrajectoryLine } from '../modules/crossmodel/training/trajectory-schema';
import { buildTrajectory, type RunSource } from '../modules/crossmodel/training/trajectory-builder';
import {
  addExcluded, addLine, buildOptionsFrom, matchesFilters, newStats, writeTrajectories,
  type ExportFilters, type ExportStats,
} from '../modules/crossmodel/training/trajectory-export';
import { normalizeTrainingConfig, TRAINING_CONFIG_KEY, TRAINING_STORE_NS, USER_TRAINING_KEY, userTrainingNs, type TrainingDataConfig } from '../modules/crossmodel/training/trajectory-settings';

export interface CliArgs {
  since: Date | null;
  until: Date | null;
  kinds: RunKind[];
  minReward: number | null;
  hasChecks: boolean;
  model: string | null;
  role: string | null;
  limit: number | null;
  out: string | null;
  dryRun: boolean;
  fixtures: string | null;
  errors: string[];
}

const VALUE_FLAGS = new Set(['since', 'until', 'kind', 'kinds', 'min-reward', 'model', 'role', 'limit', 'out', 'fixtures']);

/** Parse argv (`--flag value` or `--flag=value`). Pure; problems land in `errors`. */
export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { since: null, until: null, kinds: [], minReward: null, hasChecks: false, model: null, role: null, limit: null, out: null, dryRun: false, fixtures: null, errors: [] };
  const date = (flag: string, v: string): Date | null => {
    const d = new Date(v);
    if (!v || !Number.isFinite(d.getTime())) { a.errors.push(`--${flag} needs a date (got "${v}")`); return null; }
    return d;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) { a.errors.push(`unexpected argument "${argv[i]}"`); continue; }
    const flag = m[1];
    let v = m[2];
    if (v === undefined && VALUE_FLAGS.has(flag)) {
      v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) { a.errors.push(`--${flag} needs a value`); continue; }
      i += 1;
    }
    switch (flag) {
      case 'since': a.since = date(flag, v ?? ''); break;
      case 'until': a.until = date(flag, v ?? ''); break;
      case 'kind':
      case 'kinds':
        for (const k of String(v).split(',').map((s) => s.trim()).filter(Boolean)) {
          if ((RUN_KINDS as readonly string[]).includes(k)) { if (!a.kinds.includes(k as RunKind)) a.kinds.push(k as RunKind); } else a.errors.push(`--kind must be one of ${RUN_KINDS.join(', ')} (got "${k}")`);
        }
        break;
      case 'min-reward': {
        const n = Number(v);
        if (!Number.isFinite(n) || n < -1 || n > 1) a.errors.push('--min-reward must be a number in [-1, 1]'); else a.minReward = n;
        break;
      }
      case 'has-checks': a.hasChecks = true; break;
      case 'model': a.model = String(v).trim() || null; break;
      case 'role': a.role = String(v).trim() || null; break;
      case 'limit': {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) a.errors.push('--limit must be a positive integer'); else a.limit = n;
        break;
      }
      case 'out': a.out = String(v); break;
      case 'dry-run': a.dryRun = true; break;
      case 'fixtures': a.fixtures = String(v); break;
      default: a.errors.push(`unknown flag --${flag}`);
    }
  }
  if (!a.fixtures && !a.since && !a.errors.some((e) => e.startsWith('--since'))) a.errors.push('--since is required');
  if (!a.dryRun && !a.out) a.errors.push('--out is required (a file path, or - for stdout) unless --dry-run');
  return a;
}

export function filtersOf(a: CliArgs, now = new Date()): ExportFilters {
  return {
    since: a.since ?? new Date(0),
    until: a.until ?? now,
    kinds: a.kinds.length ? a.kinds : [...RUN_KINDS],
    minReward: a.minReward,
    hasChecks: a.hasChecks,
    model: a.model,
    role: a.role,
    ...(a.limit ? { limit: a.limit } : {}),
  };
}

/**
 * Offline mode: build every fixture RunSource, apply the window + filters,
 * validate each line against the schema. Fixture runs are taken as already
 * privacy-gated (they never touch the DB). Pure apart from the clock.
 */
export function exportFromFixtures(sources: RunSource[], filters: ExportFilters, cfg: TrainingDataConfig, now = new Date()): { lines: TrajectoryLine[]; stats: ExportStats; invalid: string[] } {
  const stats = newStats();
  const lines: TrajectoryLine[] = [];
  const invalid: string[] = [];
  const opts = buildOptionsFrom(cfg, now);
  for (const src of sources) {
    const at = new Date((src.finishedAt ?? src.createdAt) as string | Date).getTime();
    if (!(at >= filters.since.getTime() && at < filters.until.getTime())) continue;
    stats.candidates += 1;
    const built = buildTrajectory(src, opts);
    if (!built.line) { addExcluded(stats, built.skipped ?? 'no_steps'); continue; }
    if (!matchesFilters(built.line, filters)) { addExcluded(stats, 'filtered'); continue; }
    const issues = validateTrajectoryLine(JSON.parse(JSON.stringify(built.line)));
    if (issues.length) invalid.push(`${built.line.id}: ${issues.join('; ')}`);
    lines.push(built.line);
    addLine(stats, built.line, Buffer.byteLength(`${JSON.stringify(built.line)}\n`));
    if (filters.limit && lines.length >= filters.limit) break;
  }
  return { lines, stats, invalid };
}

/** A writer for --out: a gzip file, a plain file, stdout, or nothing (dry run). */
function openSink(out: string | null, dryRun: boolean): { write: (chunk: string) => Promise<void>; close: () => Promise<void> } {
  if (dryRun || !out) return { write: async () => undefined, close: async () => undefined };
  const target: NodeJS.WritableStream = out === '-' ? process.stdout : fs.createWriteStream(out, { mode: 0o600 });
  const gz = out !== '-' && out.endsWith('.gz') ? zlib.createGzip() : null;
  if (gz) gz.pipe(target);
  const sink: NodeJS.WritableStream = gz ?? target;
  return {
    write: (chunk) => new Promise<void>((resolve) => { if (sink.write(chunk)) resolve(); else sink.once('drain', () => resolve()); }),
    close: () => new Promise<void>((resolve, reject) => {
      if (out === '-') { resolve(); return; }
      target.on('finish', () => resolve());
      target.on('error', reject);
      sink.end();
    }),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.errors.length) {
    console.error(`trajectories:export — ${args.errors.join('; ')}`);
    process.exit(2);
  }
  const filters = filtersOf(args);
  const sink = openSink(args.out, args.dryRun);

  if (args.fixtures) {
    const sources = JSON.parse(fs.readFileSync(args.fixtures, 'utf8')) as RunSource[];
    const { lines, stats, invalid } = exportFromFixtures(Array.isArray(sources) ? sources : [], filters, normalizeTrainingConfig({ enabled: true }));
    for (const l of lines) await sink.write(`${JSON.stringify(l)}\n`);
    await sink.close();
    console.error(JSON.stringify({ mode: 'fixtures', dryRun: args.dryRun, stats, invalid }, null, 2));
    process.exit(invalid.length ? 1 : 0);
  }

  await import('../config/model-profile-boot'); // FIRST among the app imports: MODEL_PROFILE must strip vendor keys
  await import('dotenv/config');
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set (run from backend/ with its .env, or export it).');
    process.exit(2);
  }
  const { PrismaClient } = await import('@prisma/client');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, ssl: /sslmode=disable/.test(url) ? false : { rejectUnauthorized: false } }) });
  try {
    const client = prisma as unknown as Record<string, any>;
    const row = await client.contextStoreEntry.findUnique({ where: { namespacePath_key: { namespacePath: TRAINING_STORE_NS.join(':'), key: TRAINING_CONFIG_KEY } }, select: { value: true } });
    const cfg = normalizeTrainingConfig(row?.value ?? null);
    if (!cfg.enabled) {
      console.error('Training data export is off for this instance (Account → Admin → Settings → Training data).');
      process.exit(3);
    }
    const choiceOf = async (userId: string) => {
      const r = await client.contextStoreEntry.findUnique({ where: { namespacePath_key: { namespacePath: userTrainingNs(userId).join(':'), key: USER_TRAINING_KEY } }, select: { value: true } });
      const c = (r?.value as { choice?: unknown } | null)?.choice;
      return c === 'in' || c === 'out' ? c : null;
    };
    const stats = await writeTrajectories(client, filters, cfg, (chunk) => sink.write(chunk), { choiceOf });
    await sink.close();
    console.error(JSON.stringify({ mode: 'db', dryRun: args.dryRun, out: args.out, stats }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
