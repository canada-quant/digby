/**
 * ENG-17 — training data routes. Behind the app-level /api/crossmodel
 * authenticate guard (no router.use(authenticate) here — the ordering
 * contract in app.ts), rejectChild on every route (a Digby Kids account is
 * never exported and has no switch to flip), admin-gated per handler.
 *
 *   GET    /admin/training-data                      — settings, consent picture, capture state, recent exports
 *   PUT    /admin/training-data/config               — the instance switch, user default, PII redaction, caps, capture
 *   POST   /admin/training-data/exports              — start an export (date range, kinds, min reward, has-checks, model, role)
 *   GET    /admin/training-data/exports              — every recorded export
 *   GET    /admin/training-data/exports/:id          — one export's record + stats
 *   GET    /admin/training-data/exports/:id/download — the .jsonl.gz, streamed from local disk
 *   DELETE /admin/training-data/exports/:id          — remove an export
 *   GET    /admin/training-data/stream               — JSONL streamed as it is built (no file)
 *   POST   /admin/training-data/stats                — dry run: counts, exclusions, label coverage
 *   GET    /training-data/me                         — the caller's own choice
 *   PUT    /training-data/me                         — opt in / out / back to the default
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { RUN_KINDS } from './trajectory-schema';
import { CONFIG_BOUNDS } from './trajectory-settings';
import { EXPORT_ID_RE, MAX_EXPORT_LINES } from './trajectory-export';
import {
  downloadExport, getExports, getMine, getOneExport, getOverview, postExport, postStats, putConfig, putMine,
  removeExport, streamExport,
} from './training-data.controller';

const isoDate = z.string().trim().refine((s) => Number.isFinite(Date.parse(s)), 'must be a date (YYYY-MM-DD or ISO)');
const intIn = ([lo, hi]: readonly [number, number]) => z.number().int().min(lo).max(hi);

export const configSchema = z.object({
  body: z.object({
    enabled: z.boolean().optional(),
    userDefault: z.enum(['auto', 'include', 'exclude']).optional(),
    piiRedaction: z.boolean().optional(),
    includeSystemPrompt: z.boolean().optional(),
    toolResultMaxChars: intIn(CONFIG_BOUNDS.toolResultMaxChars).optional(),
    textMaxChars: intIn(CONFIG_BOUNDS.textMaxChars).optional(),
    argsMaxChars: intIn(CONFIG_BOUNDS.argsMaxChars).optional(),
    historyTurns: intIn(CONFIG_BOUNDS.historyTurns).optional(),
    capture: z.object({
      enabled: z.boolean().optional(),
      retentionDays: intIn(CONFIG_BOUNDS.retentionDays).optional(),
      maxMb: intIn(CONFIG_BOUNDS.maxMb).optional(),
    }).strict().optional(),
  }).strict(),
});

const filterFields = {
  since: isoDate,
  until: isoDate.optional(),
  minReward: z.number().min(-1).max(1).nullable().optional(),
  hasChecks: z.boolean().optional(),
  model: z.string().trim().max(200).nullable().optional(),
  role: z.string().trim().max(100).nullable().optional(),
};

export const exportSchema = z.object({
  body: z.object({
    ...filterFields,
    kinds: z.array(z.enum(RUN_KINDS)).max(RUN_KINDS.length).optional(),
    limit: z.number().int().min(1).max(MAX_EXPORT_LINES).optional(),
  }).strict(),
});

export const streamSchema = z.object({
  query: z.object({
    since: isoDate,
    until: isoDate.optional(),
    kinds: z.string().regex(/^[a-z,]*$/).max(100).optional(),
    minReward: z.string().regex(/^-?\d+(\.\d+)?$/).optional(),
    hasChecks: z.enum(['0', '1', 'true', 'false']).optional(),
    model: z.string().max(200).optional(),
    role: z.string().max(100).optional(),
    limit: z.string().regex(/^\d{1,6}$/).optional(),
    gzip: z.enum(['0', '1', 'true', 'false']).optional(),
  }).passthrough(),
});

export const exportIdSchema = z.object({
  params: z.object({ id: z.string().regex(EXPORT_ID_RE, 'Export id must look like tx_<16 hex>') }),
});

export const mineSchema = z.object({
  body: z.object({ choice: z.enum(['in', 'out']).nullable() }).strict(),
});

const router = Router();

// GET /admin/training-data — Training data settings, consent picture, capture state and recent exports (admin only)
router.get('/admin/training-data', rejectChild, getOverview);
// PUT /admin/training-data/config — Update the training data instance settings (admin only)
router.put('/admin/training-data/config', rejectChild, validate(configSchema), putConfig);
// POST /admin/training-data/exports — Start a training trajectory export to local storage (admin only)
router.post('/admin/training-data/exports', rejectChild, validate(exportSchema), postExport);
// GET /admin/training-data/exports — List training trajectory exports (admin only)
router.get('/admin/training-data/exports', rejectChild, getExports);
// GET /admin/training-data/exports/:id — One training trajectory export with its stats (admin only)
router.get('/admin/training-data/exports/:id', rejectChild, validate(exportIdSchema), getOneExport);
// GET /admin/training-data/exports/:id/download — Download a finished export as gzipped JSONL (admin only)
router.get('/admin/training-data/exports/:id/download', rejectChild, validate(exportIdSchema), downloadExport);
// DELETE /admin/training-data/exports/:id — Delete a training trajectory export (admin only)
router.delete('/admin/training-data/exports/:id', rejectChild, validate(exportIdSchema), removeExport);
// GET /admin/training-data/stream — Stream training trajectories as JSONL while they are built (admin only)
router.get('/admin/training-data/stream', rejectChild, validate(streamSchema), streamExport);
// POST /admin/training-data/stats — Dry-run export statistics: counts, exclusions, label coverage (admin only)
router.post('/admin/training-data/stats', rejectChild, validate(exportSchema), postStats);
// GET /training-data/me — The caller's training data choice and whether their runs are included
router.get('/training-data/me', rejectChild, getMine);
// PUT /training-data/me — Opt the caller's runs in or out of training data (null = instance default)
router.put('/training-data/me', rejectChild, validate(mineSchema), putMine);

export default router;
