/**
 * User-added MCP servers (ticket e294f9a4) — routes, mounted under
 * /api/digby/mcp-servers by digby.routes.ts (behind THE app-level
 * auth guard — no router.use(authenticate) here; per-route rejectChild:
 * Digby Kids never get user integrations).
 *
 *   GET    /mcp-servers            — the caller's servers (health + tools)
 *   GET    /mcp-servers/templates  — quick-start catalog
 *   POST   /mcp-servers            — add (+ immediate probe)
 *   POST   /mcp-servers/test       — probe a draft (nothing stored)
 *   PATCH  /mcp-servers/:id        — update (authValue '' clears; enable / tools / machine writes)
 *   POST   /mcp-servers/:id/test   — live probe of a saved server
 *   DELETE /mcp-servers/:id
 *
 * Kill switch USER_MCP_DISABLED=1 ⇒ every route answers 404.
 */

import { Router } from 'express';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import controller from './user-mcp.controller';
import {
  createUserMcpServerSchema,
  updateUserMcpServerSchema,
  testDraftUserMcpServerSchema,
  testSavedUserMcpServerSchema,
  userMcpServerIdSchema,
  startMcpOAuthSchema,
  readMcpResourceSchema,
  getMcpPromptSchema,
} from './user-mcp.validation';

const router = Router();

router.get('/', rejectChild, controller.list.bind(controller));
router.get('/templates', rejectChild, controller.templates.bind(controller));
router.post('/', rejectChild, validate(createUserMcpServerSchema), controller.create.bind(controller));
router.post('/test', rejectChild, validate(testDraftUserMcpServerSchema), controller.testDraft.bind(controller));
router.patch('/:id', rejectChild, validate(updateUserMcpServerSchema), controller.update.bind(controller));
router.post('/:id/test', rejectChild, validate(testSavedUserMcpServerSchema), controller.test.bind(controller));
router.delete('/:id', rejectChild, validate(userMcpServerIdSchema), controller.remove.bind(controller));
router.get('/:id/resources', rejectChild, validate(userMcpServerIdSchema), controller.listResources.bind(controller));
router.post('/:id/resources/read', rejectChild, validate(readMcpResourceSchema), controller.readResource.bind(controller));
router.get('/:id/prompts', rejectChild, validate(userMcpServerIdSchema), controller.listPrompts.bind(controller));
router.post('/:id/prompts/get', rejectChild, validate(getMcpPromptSchema), controller.getPrompt.bind(controller));

/**
 * OPEN MCP OAuth 2.1 callback router — mounted BEFORE the app-level authenticate
 * guard in app.ts (called by the remote MCP authorization server; strictly
 * self-authenticated via HMAC-SHA256 signed single-use state + PKCE S256).
 *
 *   GET /user-mcp/oauth/callback — complete OAuth 2.1 + PKCE callback
 */
export const userMcpOAuthOpenRoutes = Router();
userMcpOAuthOpenRoutes.get('/user-mcp/oauth/callback', controller.oauthCallback.bind(controller));

/**
 * AUTHED MCP OAuth 2.1 start router — mounted AFTER the app-level authenticate
 * guard in app.ts, with per-route rejectChild (Digby Kids never link external
 * OAuth MCP integrations).
 *
 *   POST /user-mcp/:id/oauth/start — discover metadata, run DCR if needed, return authorizeUrl + state
 */
export const userMcpOAuthAuthedRoutes = Router();
userMcpOAuthAuthedRoutes.post(
  '/user-mcp/:id/oauth/start',
  rejectChild,
  validate(startMcpOAuthSchema),
  controller.startOAuth.bind(controller),
);

export default router;
