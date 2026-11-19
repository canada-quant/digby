/**
 * AGT-4 — browser-agent router: saved logins, the private credential form,
 * the saved-login confirm card and in-app takeover.
 *
 * AUTH IS APP-LEVEL: no internal `authenticate` — app.ts's single guard covers
 * it (mounted at the bare API prefix like prompt-templates.routes.ts). Every
 * handler is scoped to the caller: a run, a saved login or a confirmation that
 * belongs to someone else is a 404.
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild): Digby Kids never
 * reaches the browser agent (the kid chat path runs no tools), so a child token
 * has nothing to sign in to, take over or save.
 *
 * Bodies of the credential and takeover-input routes are validated BY HAND in
 * the controller (never through zod's issue echo) and never logged.
 */
import { Router } from 'express';
import { z } from 'zod';
import { rejectChild } from '../../../middleware/auth';
import { validate } from '../../../middleware/validate';
import { uuidString, UUID_SHAPE } from '../../../utils/zod-uuid';
import {
  answerSavedLoginConfirmationHandler,
  askEveryTimeHandler,
  cancelCredentialsHandler,
  deleteSavedLoginHandler,
  getTakeoverHandler,
  handBackHandler,
  listSavedLoginsHandler,
  requestTakeoverHandler,
  submitCredentialsHandler,
  takeoverFrameHandler,
  takeoverInputHandler,
} from './browser-agent.controller';

const savedLoginId = z.object({ params: z.object({ id: uuidString('Invalid saved login ID') }) });
const confirmationId = z.object({
  params: z.object({ id: z.string().regex(new RegExp(`^cf_${UUID_SHAPE.source.slice(1, -1)}$`, 'i'), 'Invalid confirmation ID') }),
});
const runIdParams = z.object({
  params: z.object({ runId: z.string().regex(new RegExp(`^br_${UUID_SHAPE.source.slice(1, -1)}$`, 'i'), 'Invalid run ID') }),
});

const router = Router();

// GET /browser-agent/saved-logins — The caller's saved browser logins (site, username, last used; never a password)
router.get('/browser-agent/saved-logins', rejectChild, listSavedLoginsHandler);

// DELETE /browser-agent/saved-logins/:id — Delete one of the caller's saved logins
router.delete('/browser-agent/saved-logins/:id', rejectChild, validate(savedLoginId), deleteSavedLoginHandler);

// POST /browser-agent/saved-logins/:id/ask-every-time — Revoke "Always for this site" for a saved login
router.post('/browser-agent/saved-logins/:id/ask-every-time', rejectChild, validate(savedLoginId), askEveryTimeHandler);

// POST /browser-agent/saved-login-confirmations/:id — Answer a saved-login reuse card (once | always | deny)
router.post('/browser-agent/saved-login-confirmations/:id', rejectChild, validate(confirmationId), answerSavedLoginConfirmationHandler);

// POST /browser-agent/runs/:runId/credentials — Submit the private sign-in form (one-time token, owner only)
router.post('/browser-agent/runs/:runId/credentials', rejectChild, validate(runIdParams), submitCredentialsHandler);

// POST /browser-agent/runs/:runId/credentials/cancel — Decline the private sign-in form
router.post('/browser-agent/runs/:runId/credentials/cancel', rejectChild, validate(runIdParams), cancelCredentialsHandler);

// GET /browser-agent/runs/:runId/takeover — Takeover state of a live browser run (owner only)
router.get('/browser-agent/runs/:runId/takeover', rejectChild, validate(runIdParams), getTakeoverHandler);

// POST /browser-agent/runs/:runId/takeover — Take over a live browser run (the agent pauses)
router.post('/browser-agent/runs/:runId/takeover', rejectChild, validate(runIdParams), requestTakeoverHandler);

// POST /browser-agent/runs/:runId/takeover/input — Forward one mouse, keyboard or scroll event (active takeover only)
router.post('/browser-agent/runs/:runId/takeover/input', rejectChild, validate(runIdParams), takeoverInputHandler);

// GET /browser-agent/runs/:runId/takeover/frame — A fresh frame of the taken-over page (active takeover only)
router.get('/browser-agent/runs/:runId/takeover/frame', rejectChild, validate(runIdParams), takeoverFrameHandler);

// POST /browser-agent/runs/:runId/takeover/hand-back — Hand the browser back to the agent
router.post('/browser-agent/runs/:runId/takeover/hand-back', rejectChild, validate(runIdParams), handBackHandler);

export default router;
