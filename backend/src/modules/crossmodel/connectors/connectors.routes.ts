/**
 * AGT-7 — the connector catalogue routes, mounted under
 * /api/crossmodel/connectors by crossmodel.routes.ts (behind THE app-level
 * auth guard; per-route rejectChild: Digby Kids get no integrations).
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import controller from './connectors.controller';
import { listDemandSchema, recordDemandSchema, updateConnectorPrefsSchema } from './connectors.validation';

const router = Router();

/**
 * @swagger
 * /api/crossmodel/connectors/catalog:
 *   get:
 *     summary: The caller's connector catalogue (built-ins, one-click MCP templates, automation bridges, apps without a connector) with a status per entry
 *     tags: [Connectors]
 */
router.get('/catalog', rejectChild, controller.catalog.bind(controller));

/**
 * @swagger
 * /api/crossmodel/connectors/demand:
 *   post:
 *     summary: Record a catalogue search with no result or a "Request a connector" click (only the app name is kept, aggregated, on this instance)
 *     tags: [Connectors]
 */
router.post('/demand', rejectChild, validate(recordDemandSchema), controller.recordDemand.bind(controller));

/**
 * @swagger
 * /api/crossmodel/connectors/demand:
 *   get:
 *     summary: Admin only — the ranked list of the most requested connectors
 *     tags: [Connectors]
 */
router.get('/demand', rejectChild, validate(listDemandSchema), controller.listDemand.bind(controller));

/**
 * @swagger
 * /api/crossmodel/connectors/preferences:
 *   get:
 *     summary: The caller's computer-control fallback for apps without a connector (off / ask / allow)
 *     tags: [Connectors]
 */
router.get('/preferences', rejectChild, controller.getPreferences.bind(controller));

/**
 * @swagger
 * /api/crossmodel/connectors/preferences:
 *   put:
 *     summary: Change the computer-control fallback setting
 *     tags: [Connectors]
 */
router.put('/preferences', rejectChild, validate(updateConnectorPrefsSchema), controller.updatePreferences.bind(controller));

export default router;
