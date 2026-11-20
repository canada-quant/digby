/**
 * ENG-17 — training data HTTP handlers. Thin transport over trajectory-*.ts.
 *
 * Admin handlers are gated with the ONE admin predicate every admin surface
 * uses (view/view-mode isAdminViewer); a child account never reaches them
 * (rejectChild on the route, refused again here). The per-person handlers
 * read / write only the caller's own choice.
 *
 * Everything stays on the instance: exports are written to TRAINING_DATA_DIR
 * on the box that ran them and streamed back from there; nothing here calls
 * out.
 */

import fs from 'fs';
import os from 'os';
import zlib from 'zlib';
import type { Response, NextFunction } from 'express';
import type { AuthRequest } from '../../../middleware/auth';
import { isAdminViewer } from '../view/view-mode';
import { RUN_KINDS, type RunKind } from './trajectory-schema';
import {
  ExportConflictError, MAX_STREAM_LINES, deleteExport, exportFilePath, getCaptureState, getExport, listExports,
  startExport, trainingDataDir, writeTrajectories, type ExportFilters,
} from './trajectory-export';
import {
  defaultIncluded, getTrainingConfig, getUserChoice, resolveConsent, saveTrainingConfig, setUserChoice,
  type UserChoice,
} from './trajectory-settings';

export const ADMIN_FORBIDDEN = { error: 'Forbidden: admin access required' };

function forbidUnlessAdmin(req: AuthRequest, res: Response): boolean {
  const user = req.user;
  if (!user || user.isChild === true || !isAdminViewer(user)) {
    res.status(403).json(ADMIN_FORBIDDEN);
    return true;
  }
  return false;
}

async function db(): Promise<Record<string, any>> {
  return (await import('../../../config/database')).default as unknown as Record<string, any>;
}

/** Validated body / query (routes run zod first) → the engine's filters. */
export function filtersFrom(input: Record<string, unknown>): ExportFilters {
  const kinds = (Array.isArray(input.kinds) ? input.kinds : typeof input.kinds === 'string' ? String(input.kinds).split(',') : [])
    .map((k) => String(k).trim()).filter((k): k is RunKind => (RUN_KINDS as readonly string[]).includes(k));
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
  const minReward = num(input.minReward);
  const limit = num(input.limit);
  return {
    since: new Date(String(input.since)),
    until: input.until ? new Date(String(input.until)) : new Date(),
    kinds: kinds.length ? kinds : [...RUN_KINDS],
    minReward,
    hasChecks: input.hasChecks === true || input.hasChecks === 'true' || input.hasChecks === '1',
    model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null,
    role: typeof input.role === 'string' && input.role.trim() ? input.role.trim() : null,
    ...(limit !== null ? { limit: Math.max(1, Math.floor(limit)) } : {}),
  };
}

async function optInCounts(): Promise<{ optedIn: number; optedOut: number }> {
  try {
    const client = await db();
    const rows: Array<{ value: unknown }> = await client.contextStoreEntry.findMany({
      where: { namespacePath: { startsWith: 'user:', endsWith: ':training-data' }, key: 'state' },
      select: { value: true },
      take: 100_000,
    });
    let optedIn = 0; let optedOut = 0;
    for (const r of rows) {
      const c = (r.value as { choice?: unknown } | null)?.choice;
      if (c === 'in') optedIn += 1; else if (c === 'out') optedOut += 1;
    }
    return { optedIn, optedOut };
  } catch {
    return { optedIn: 0, optedOut: 0 };
  }
}

/** GET /admin/training-data — settings, consent picture, capture state, recent exports. */
export async function getOverview(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const client = await db();
    const [config, adultUsers, counts, capture, exports] = await Promise.all([
      getTrainingConfig(),
      client.user.count({ where: { isChild: false, deletedAt: null, isActive: true } }) as Promise<number>,
      optInCounts(),
      getCaptureState(),
      listExports(),
    ]);
    res.json({
      success: true,
      data: {
        config,
        consent: { adultUsers, multiUser: adultUsers > 1, defaultIncluded: defaultIncluded(config, adultUsers), ...counts },
        capture,
        storage: { host: os.hostname(), dir: trainingDataDir() },
        exports: exports.slice(0, 20),
      },
    });
  } catch (err) {
    next(err);
  }
}

/** PUT /admin/training-data/config — patch the instance settings. */
export async function putConfig(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await saveTrainingConfig(req.body ?? {}, req.user?.id ?? null) });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/training-data/exports — start an export (202; poll its record). */
export async function postExport(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const rec = await startExport(await db(), filtersFrom(req.body ?? {}), req.user?.id ?? null);
    res.status(202).json({ success: true, data: rec });
  } catch (err) {
    if (err instanceof ExportConflictError) { res.status(409).json({ error: err.message }); return; }
    next(err);
  }
}

/** GET /admin/training-data/exports — every recorded export, newest first. */
export async function getExports(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await listExports() });
  } catch (err) {
    next(err);
  }
}

/** GET /admin/training-data/exports/:id — one export's record + stats. */
export async function getOneExport(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const rec = await getExport(String(req.params.id));
    if (!rec) { res.status(404).json({ error: 'Export not found' }); return; }
    res.json({ success: true, data: rec });
  } catch (err) {
    next(err);
  }
}

/** GET /admin/training-data/exports/:id/download — stream the finished .jsonl.gz from this box's disk. */
export async function downloadExport(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const id = String(req.params.id);
    const rec = await getExport(id);
    if (!rec) { res.status(404).json({ error: 'Export not found' }); return; }
    if (rec.status !== 'done') { res.status(409).json({ error: `Export is ${rec.status}` }); return; }
    const file = exportFilePath(id);
    const st = file ? await fs.promises.stat(file).catch(() => null) : null;
    if (!file || !st) {
      res.status(rec.host !== os.hostname() ? 409 : 404).json({
        error: rec.host !== os.hostname()
          ? `This export was written on ${rec.host}; download it from that server (or mount TRAINING_DATA_DIR on a shared volume).`
          : 'The export file is gone (pruned or deleted).',
      });
      return;
    }
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', String(st.size));
    res.setHeader('Content-Disposition', `attachment; filename="digby-trajectories-${id}.jsonl.gz"`);
    res.setHeader('Cache-Control', 'no-store');
    const stream = fs.createReadStream(file);
    stream.on('error', (err) => { if (!res.headersSent) next(err); else res.destroy(err); });
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/training-data/exports/:id — remove the file and its record. */
export async function removeExport(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    if (!(await deleteExport(String(req.params.id)))) { res.status(404).json({ error: 'Export not found' }); return; }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin/training-data/stream — build and stream JSONL lines as they are
 * produced (no file written); `gzip=1` compresses. Bounded by
 * MAX_STREAM_LINES (default 1000). The body is pure JSONL — the numbers come
 * from POST /admin/training-data/stats.
 */
export async function streamExport(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const cfg = await getTrainingConfig();
    if (!cfg.enabled) { res.status(409).json({ error: 'Training data export is off for this instance. Turn it on first.' }); return; }
    const q = req.query as Record<string, unknown>;
    const filters = filtersFrom(q);
    filters.limit = Math.min(MAX_STREAM_LINES, filters.limit ?? 1_000);
    const gzip = q.gzip === '1' || q.gzip === 'true';
    res.status(200);
    res.setHeader('Content-Type', gzip ? 'application/gzip' : 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="digby-trajectories.jsonl${gzip ? '.gz' : ''}"`);
    let closed = false;
    req.on('close', () => { closed = true; });
    const sink: NodeJS.WritableStream = gzip ? zlib.createGzip() : res;
    if (gzip) (sink as zlib.Gzip).pipe(res);
    const write = (chunk: string) => new Promise<void>((resolve, reject) => {
      if (closed) { reject(new Error('client closed')); return; }
      if (sink.write(chunk)) resolve(); else sink.once('drain', () => resolve());
    });
    try {
      await writeTrajectories(await db(), filters, cfg, write);
    } catch (err: any) {
      if (!closed && !res.headersSent) throw err;
    }
    sink.end();
  } catch (err) {
    if (!res.headersSent) next(err); else res.end();
  }
}

/** POST /admin/training-data/stats — a dry run: what an export with these filters would hold (no lines kept). */
export async function postStats(req: AuthRequest, res: Response, next: NextFunction) {
  if (forbidUnlessAdmin(req, res)) return;
  try {
    const cfg = await getTrainingConfig();
    if (!cfg.enabled) { res.status(409).json({ error: 'Training data export is off for this instance. Turn it on first.' }); return; }
    const filters = filtersFrom(req.body ?? {});
    filters.limit = Math.min(MAX_STREAM_LINES, filters.limit ?? 2_000);
    const stats = await writeTrajectories(await db(), filters, cfg, () => undefined);
    res.json({ success: true, data: { stats, limit: filters.limit } });
  } catch (err) {
    next(err);
  }
}

// ── The person's own choice ──────────────────────────────────────────────────

async function myState(userId: string) {
  const client = await db();
  const [cfg, choice, adults, user] = await Promise.all([
    getTrainingConfig(),
    getUserChoice(userId),
    client.user.count({ where: { isChild: false, deletedAt: null, isActive: true } }) as Promise<number>,
    client.user.findUnique({ where: { id: userId }, select: { isChild: true, deletedAt: true, isActive: true } }),
  ]);
  const verdict = resolveConsent(user ? { isChild: user.isChild === true, deleted: !!user.deletedAt, active: user.isActive !== false, choice } : null, cfg, adults);
  return {
    choice,
    included: verdict.included,
    ...(verdict.included ? {} : { reason: verdict.reason }),
    instanceEnabled: cfg.enabled,
    defaultIncluded: defaultIncluded(cfg, adults),
    piiRedaction: cfg.piiRedaction,
  };
}

/** GET /training-data/me — the caller's choice and whether their runs are included. */
export async function getMine(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }
    res.json({ success: true, data: await myState(req.user.id) });
  } catch (err) {
    next(err);
  }
}

/** PUT /training-data/me — body { choice: 'in' | 'out' | null } (null = back to the instance default). */
export async function putMine(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }
    const choice = (req.body?.choice ?? null) as UserChoice | null;
    await setUserChoice(req.user.id, choice);
    res.json({ success: true, data: await myState(req.user.id) });
  } catch (err) {
    next(err);
  }
}
