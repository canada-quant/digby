/**
 * Admin worker-role definitions (ENG-8) — thin HTTP transport over
 * coding-roles.service.ts. Every handler is ADMIN-gated the same way the model
 * registry's handlers are (403 { error } before touching the service); the
 * router sits behind the app-level authenticate guard + rejectChild.
 */

import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../../../middleware/auth';
import * as service from './coding-roles.service';

function requireAdmin(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return false;
  }
  return true;
}

/** GET /admin/coding-roles — effective roles (source: builtin / override / custom), the shipped built-ins, the catalog + ceiling. */
export async function listCodingRoles(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await service.getCodingRolesAdminView() });
  } catch (err) {
    next(err);
  }
}

/** PUT /admin/coding-roles/:name — a full role definition; creates a custom role or overrides a built-in (400 lists every reason a definition is refused). */
export async function saveCodingRole(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await service.saveCodingRole(String(req.params.name), req.body, req.user?.id ?? null) });
  } catch (err) {
    next(err);
  }
}

/** DELETE /admin/coding-roles/:name — restore a built-in / remove a custom role. */
export async function deleteCodingRole(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await service.deleteCodingRole(String(req.params.name), req.user?.id ?? null) });
  } catch (err) {
    next(err);
  }
}

/** POST /admin/coding-roles/restore-builtins — drop every built-in override (custom roles stay). */
export async function restoreBuiltinCodingRoles(req: AuthRequest, res: Response, next: NextFunction) {
  if (!requireAdmin(req, res)) return;
  try {
    res.json({ success: true, data: await service.restoreBuiltinCodingRoles(req.user?.id ?? null) });
  } catch (err) {
    next(err);
  }
}
