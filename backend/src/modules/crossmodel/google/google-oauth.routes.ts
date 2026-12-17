/**
 * Google OAuth Routes
 *
 * Mounted under /api/crossmodel/google by crossmodel.routes.ts
 */

import { Router } from 'express';
import { authenticate, optionalAuthenticate } from '../../../middleware/auth';
import controller from './google-oauth.controller';

const router = Router();

/**
 * GET /api/crossmodel/google/auth
 * [authenticated] Start Google OAuth flow — redirects to Google consent screen.
 *
 * Uses optionalAuthenticate (not authenticate) because the browser follows this as a
 * redirect — it cannot set Authorization headers. The token is passed as ?token=<jwt>
 * query param instead (same pattern as the SSE stream endpoint).
 * The controller verifies req.user is set before proceeding.
 */
router.get('/auth', optionalAuthenticate, (req, res, next) => controller.startAuth(req, res, next));

/**
 * GET /api/crossmodel/google/callback
 * [public — called by Google] Handle OAuth callback, exchange code for tokens.
 * Redirects to frontend after storing tokens.
 */
router.get('/callback', (req, res, next) => controller.handleCallback(req, res, next));

/**
 * GET /api/crossmodel/google/status
 * [authenticated] Return first connected account status (backward compat).
 */
router.get('/status', authenticate, (req, res, next) => controller.getStatus(req, res, next));

/**
 * GET /api/crossmodel/google/accounts
 * [authenticated] Return all connected Google accounts for the user.
 */
router.get('/accounts', authenticate, (req, res, next) => controller.listAccounts(req, res, next));

/**
 * PATCH /api/crossmodel/google/accounts/:id/label
 * [authenticated] Rename one of the user's connected Google accounts.
 * Body: { label } — 400 invalid · 404 not the user's account · 409 label taken.
 */
router.patch('/accounts/:id/label', authenticate, (req, res, next) => controller.updateAccountLabel(req, res, next));

/**
 * DELETE /api/crossmodel/google/disconnect
 * [authenticated] Revoke Google access token and delete from DB.
 * If ?label=<label> is provided, disconnects only that account.
 * Otherwise disconnects all accounts (backward compat).
 */
router.delete('/disconnect', authenticate, (req, res, next) => controller.disconnect(req, res, next));

/**
 * POST /api/crossmodel/google/send-email
 * [authenticated] Send email on behalf of user (called after UI confirmation).
 * Body: { to, subject, body, cc?, bcc?, label?, chatId?, messageId? }
 * chatId/messageId are optional provenance (ticket ba5cee97): the drafting row,
 * stamped with metadata.emailSent so the card's sent state survives a remount.
 */
router.post('/send-email', authenticate, (req, res, next) => controller.sendEmail(req, res, next));

/**
 * GET /api/crossmodel/google/draft
 * [authenticated] Read one REAL Gmail draft for the in-chat draft card
 * (ticket b6952bd4). Query: { draftId, label? } — label is the connected
 * account holding the draft ("Label (email)" composite, bare label, or email
 * all resolve). 404-shaped JSON when the draft no longer exists there.
 */
router.get('/draft', authenticate, (req, res, next) => controller.getDraft(req, res, next));

/**
 * POST /api/crossmodel/google/draft
 * [authenticated] Round-trip the card's edits onto the REAL Gmail draft
 * (ticket b6952bd4 — gmail_manage_draft action=update, update never a fork).
 * Body: { draftId, label?, to?, subject?, body?, cc?, bcc?, attachments?, dropAttachments? } —
 * omitted fields keep the existing draft's values; attachments (the
 * {fileId}|{chatFileId}|{messageId,filename} specs) REPLACE the draft's set;
 * dropAttachments names existing ones to remove; at least one change required.
 */
router.post('/draft', authenticate, (req, res, next) => controller.updateDraft(req, res, next));

/**
 * POST /api/crossmodel/google/send-draft
 * [authenticated] Send the REAL Gmail draft after the card's Send click —
 * the same UI-confirmed-send contract POST /google/send-email serves.
 * Body: { draftId, label?, chatId?, messageId? } — chatId/messageId are
 * optional provenance (ba5cee97 idiom) stamped as metadata.emailSent so the
 * card's sent state survives a remount.
 */
router.post('/send-draft', authenticate, (req, res, next) => controller.sendDraft(req, res, next));

export default router;
