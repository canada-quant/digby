/**
 * Microsoft 365 OAuth routes (AGT-3) — mounted under /api/crossmodel/microsoft
 * by crossmodel-open.routes.ts, BEFORE the app-level guard, because the
 * identity platform's callback carries no Digby token. Every other route
 * authenticates PER ROUTE (the Google pattern) and refuses Digby Kids child
 * accounts (rejectChild → 403): integrations are adult-only.
 */

import { Router } from 'express';
import { authenticate, optionalAuthenticate, rejectChild } from '../../../middleware/auth';
import controller from './microsoft-oauth.controller';

const router = Router();

/**
 * GET /api/crossmodel/microsoft/auth
 * [authenticated via ?token=] Start the Microsoft identity platform consent
 * (authorization code + PKCE). optionalAuthenticate because the browser follows
 * this as a redirect; the handler 401s when no user resolved.
 */
router.get('/auth', optionalAuthenticate, rejectChild, (req, res, next) => controller.startAuth(req, res, next));

/**
 * GET /api/crossmodel/microsoft/callback
 * [public — called by the Microsoft identity platform] Exchange the code, store encrypted tokens.
 */
router.get('/callback', (req, res, next) => controller.handleCallback(req, res, next));

/**
 * GET /api/crossmodel/microsoft/status
 * [authenticated] Connection state, granted scopes and per-feature toggles.
 */
router.get('/status', authenticate, rejectChild, (req, res, next) => controller.getStatus(req, res, next));

/**
 * PATCH /api/crossmodel/microsoft/features
 * [authenticated] Turn one feature group (mail | calendar | teams | files) on or off.
 */
router.patch('/features', authenticate, rejectChild, (req, res, next) => controller.updateFeature(req, res, next));

/**
 * DELETE /api/crossmodel/microsoft/disconnect
 * [authenticated] Delete the stored Microsoft 365 connection.
 */
router.delete('/disconnect', authenticate, rejectChild, (req, res, next) => controller.disconnect(req, res, next));

export default router;
