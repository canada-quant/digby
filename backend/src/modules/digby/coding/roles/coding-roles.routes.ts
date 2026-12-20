/**
 * Admin worker-role definitions (ENG-8). ADMIN-only (each handler checks), behind
 * the app-level /api/crossmodel authenticate guard (no router.use(authenticate)
 * here — see the ordering contract in app.ts) and rejectChild.
 *
 *   GET    /admin/coding-roles                   — effective roles + shipped built-ins + tool catalog + posture ceiling
 *   PUT    /admin/coding-roles/:name             — body: a FULL role definition (builtin-roles.json format); creates a custom role or overrides a built-in
 *   DELETE /admin/coding-roles/:name             — restore that built-in / delete that custom role
 *   POST   /admin/coding-roles/restore-builtins  — drop every built-in override in one action (custom roles stay)
 *
 * The body is validated in the service by the SAME schema + ceiling that loads
 * the built-ins (role-schema.ts); this router only shapes the request.
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../../middleware/auth';
import { validate } from '../../../../middleware/validate';
import { listCodingRoles, saveCodingRole, deleteCodingRole, restoreBuiltinCodingRoles } from './coding-roles.controller';
import { ROLE_NAME_RE } from './role-schema';

const nameParams = z.object({
  name: z.string().regex(ROLE_NAME_RE, 'Role name must be 2–40 chars: a lowercase letter, then lowercase letters, digits or _'),
});

// A NUL character cannot be stored in Postgres jsonb (it would surface as a 500).
export const saveCodingRoleSchema = z.object({
  params: nameParams,
  body: z.record(z.string(), z.unknown())
    .refine((b) => !JSON.stringify(b).includes('\\u0000'), 'The definition contains an invalid (NUL) character'),
});
export const deleteCodingRoleSchema = z.object({ params: nameParams });

const router = Router();

router.get('/admin/coding-roles', rejectChild, listCodingRoles);
router.post('/admin/coding-roles/restore-builtins', rejectChild, restoreBuiltinCodingRoles);
router.put('/admin/coding-roles/:name', rejectChild, validate(saveCodingRoleSchema), saveCodingRole);
router.delete('/admin/coding-roles/:name', rejectChild, validate(deleteCodingRoleSchema), deleteCodingRole);

export default router;
