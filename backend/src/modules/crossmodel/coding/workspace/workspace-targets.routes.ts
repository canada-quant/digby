/**
 * ENG-11 / SEC-9 — workspace targets. Behind the app-level /api/crossmodel
 * authenticate guard (no router.use(authenticate) here — see the ordering
 * contract in app.ts) and rejectChild on every route.
 *
 * Admin (ADMIN-only, checked in each handler):
 *   GET    /admin/workspace-targets                       — targets (secret flags only) + defaults + docker runtimes
 *   POST   /admin/workspace-targets                       — create
 *   PUT    /admin/workspace-targets/:id                   — update (secrets write-only: omitted = kept, null = cleared)
 *   DELETE /admin/workspace-targets/:id                   — delete (sessions / folders on it fall back)
 *   POST   /admin/workspace-targets/:id/test              — test the connection (no session checkout created)
 *   POST   /admin/workspace-targets/:id/host-key/scan     — scan (or parse a pasted) ssh host key → PENDING fingerprints
 *   POST   /admin/workspace-targets/:id/host-key/confirm  — pin the pending key with the fingerprint the admin verified
 *   PUT    /admin/workspace-settings                      — default target, network-off for imported repos, docker runtime
 *
 * Session / folder pick (owner; a project admin for the folder):
 *   GET    /coding/workspace-targets                      — the pickable targets (built-in docker first)
 *   GET    /coding/sessions/:id/workspace                 — picks + effective target / network posture
 *   PUT    /coding/sessions/:id/workspace                 — { targetId?, networkMode? }
 *   GET    /coding/projects/:id/workspace
 *   PUT    /coding/projects/:id/workspace
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../../middleware/auth';
import { validate } from '../../../../middleware/validate';
import {
  adminConfirmHostKey, adminCreateTarget, adminDeleteTarget, adminListTargets, adminScanHostKey, adminTestTarget,
  adminUpdateTarget, adminUpdateWorkspaceSettings, getProjectWorkspace, getSessionWorkspace, listPickableTargets,
  putProjectWorkspace, putSessionWorkspace,
} from './workspace-targets.controller';

const idParams = z.object({ id: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/, 'invalid id') });
const noNul = (v: unknown) => !JSON.stringify(v ?? null).includes('\\u0000');
const networkMode = z.union([z.literal('on'), z.literal('off'), z.null()]);

const targetBody = z.object({
  name: z.string().min(1).max(60).optional(),
  type: z.enum(['docker', 'local', 'ssh', 'kubernetes', 'remote']).optional(),
  description: z.string().max(280).nullable().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.union([z.string().max(65_536), z.null()])).optional(),
  networkMode: networkMode.optional(),
  sandboxRuntime: z.string().max(63).nullable().optional(),
}).strict().refine(noNul, 'The body contains an invalid (NUL) character');

export const createTargetSchema = z.object({ body: targetBody });
export const updateTargetSchema = z.object({ params: idParams, body: targetBody });
export const scanHostKeySchema = z.object({ params: idParams, body: z.object({ paste: z.string().max(16_384).optional() }).strict().optional() });
export const confirmHostKeySchema = z.object({ params: idParams, body: z.object({ fingerprint: z.string().min(8).max(120) }).strict() });
export const workspaceSettingsSchema = z.object({
  body: z.object({
    defaultTargetId: z.string().max(64).nullable().optional(),
    untrustedNetworkOff: z.boolean().optional(),
    dockerRuntime: z.string().max(63).nullable().optional(),
  }).strict(),
});
export const pickSchema = z.object({
  params: idParams,
  body: z.object({ targetId: z.string().max(64).nullable().optional(), networkMode: networkMode.optional() }).strict(),
});

const router = Router();

router.get('/admin/workspace-targets', rejectChild, adminListTargets);
router.post('/admin/workspace-targets', rejectChild, validate(createTargetSchema), adminCreateTarget);
router.put('/admin/workspace-targets/:id', rejectChild, validate(updateTargetSchema), adminUpdateTarget);
router.delete('/admin/workspace-targets/:id', rejectChild, validate(z.object({ params: idParams })), adminDeleteTarget);
router.post('/admin/workspace-targets/:id/test', rejectChild, validate(z.object({ params: idParams })), adminTestTarget);
router.post('/admin/workspace-targets/:id/host-key/scan', rejectChild, validate(scanHostKeySchema), adminScanHostKey);
router.post('/admin/workspace-targets/:id/host-key/confirm', rejectChild, validate(confirmHostKeySchema), adminConfirmHostKey);
router.put('/admin/workspace-settings', rejectChild, validate(workspaceSettingsSchema), adminUpdateWorkspaceSettings);

router.get('/coding/workspace-targets', rejectChild, listPickableTargets);
router.get('/coding/sessions/:id/workspace', rejectChild, validate(z.object({ params: idParams })), getSessionWorkspace);
router.put('/coding/sessions/:id/workspace', rejectChild, validate(pickSchema), putSessionWorkspace);
router.get('/coding/projects/:id/workspace', rejectChild, validate(z.object({ params: idParams })), getProjectWorkspace);
router.put('/coding/projects/:id/workspace', rejectChild, validate(pickSchema), putProjectWorkspace);

export default router;
