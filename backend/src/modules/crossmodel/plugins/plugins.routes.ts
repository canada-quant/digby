/**
 * Admin instance plugins (ENG-9). ADMIN-only (each handler checks), behind the
 * app-level /api/crossmodel authenticate guard (no router.use(authenticate)
 * here — see the ordering contract in app.ts) and rejectChild.
 *
 *   GET /admin/plugins        — the plugins in DIGBY_PLUGINS_DIR: status, version, hooks, tools
 *   PUT /admin/plugins/:name  — body { enabled: boolean }: enable (pins the plugin's current files) / disable
 *
 * There is deliberately NO route that uploads or writes plugin files: a plugin
 * is installed by the instance admin on the server filesystem (docs/PLUGINS.md).
 */

import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { listPlugins, updatePlugin } from './plugins.controller';
import { PLUGIN_NAME_RE } from './plugin-manifest';

export const updatePluginSchema = z.object({
  params: z.object({ name: z.string().regex(PLUGIN_NAME_RE, 'Plugin name must be 2–32 chars: a lowercase letter, then lowercase letters, digits or -') }),
  body: z.object({ enabled: z.boolean() }).strict(),
});

const router = Router();

router.get('/admin/plugins', rejectChild, listPlugins);
router.put('/admin/plugins/:name', rejectChild, validate(updatePluginSchema), updatePlugin);

export default router;
