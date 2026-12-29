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
  desktopSidebarResultHandler,
  desktopSidebarStatusHandler,
  desktopSidebarStreamHandler,
  getTakeoverHandler,
  handBackHandler,
  listSavedLoginsHandler,
  registerLiveActivityHandler,
  requestTakeoverHandler,
  sessionFrameHandler,
  sessionInputHandler,
  sessionNavigateHandler,
  sessionOpenHandler,
  sessionResetHandler,
  sessionStatusHandler,
  sessionStreamHandler,
  setRoutingPreferenceHandler,
  setUnattendedHandler,
  submitCredentialsHandler,
  takeoverFrameHandler,
  takeoverInputHandler,
  takeoverNavigateHandler,
  takeoverStreamHandler,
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

// POST /browser-agent/saved-logins/:id/unattended — Allow (or stop allowing) a saved login on unattended runs
router.post('/browser-agent/saved-logins/:id/unattended', rejectChild, validate(savedLoginId), setUnattendedHandler);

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

// POST /browser-agent/runs/:runId/takeover/navigate — Navigate (goto / back / forward / reload / switch_tab / close_tab) during active takeover
router.post('/browser-agent/runs/:runId/takeover/navigate', rejectChild, validate(runIdParams), takeoverNavigateHandler);

// GET /browser-agent/runs/:runId/takeover/frame — A fresh frame of the taken-over page (active takeover only)
router.get('/browser-agent/runs/:runId/takeover/frame', rejectChild, validate(runIdParams), takeoverFrameHandler);

// GET /browser-agent/runs/:runId/takeover/stream — Real-time SSE JPEG screencast during active takeover
router.get('/browser-agent/runs/:runId/takeover/stream', rejectChild, validate(runIdParams), takeoverStreamHandler);

// POST /browser-agent/runs/:runId/takeover/hand-back — Hand the browser back to the agent
router.post('/browser-agent/runs/:runId/takeover/hand-back', rejectChild, validate(runIdParams), handBackHandler);

// POST /browser-agent/runs/:runId/live-activity — Register an iOS ActivityKit push token for Dynamic Island updates
router.post('/browser-agent/runs/:runId/live-activity', rejectChild, validate(runIdParams), registerLiveActivityHandler);

// ── Standalone Interactive Cloud Browser (per-user persistent sidebar session) ─
// GET  /browser-agent/session/status   — Is the hosted cloud browser enabled & available (+ open tabs)?
router.get('/browser-agent/session/status', rejectChild, sessionStatusHandler);
// POST /browser-agent/session/open     — Launch or resume the user's persistent cloud browser
router.post('/browser-agent/session/open', rejectChild, sessionOpenHandler);
// POST /browser-agent/session/navigate — Navigate / back / forward / reload / switch_tab / close_tab
router.post('/browser-agent/session/navigate', rejectChild, sessionNavigateHandler);
// POST /browser-agent/session/input    — Forward one mouse, keyboard or scroll event (never logged)
router.post('/browser-agent/session/input', rejectChild, sessionInputHandler);
// GET  /browser-agent/session/frame    — Capture a fresh JPEG frame + tabs
router.get('/browser-agent/session/frame', rejectChild, sessionFrameHandler);
// GET  /browser-agent/session/stream   — Real-time SSE CDP screencast stream
router.get('/browser-agent/session/stream', rejectChild, sessionStreamHandler);
// POST /browser-agent/session/reset    — Wipe cookies & storageState for the user's cloud browser
router.post('/browser-agent/session/reset', rejectChild, sessionResetHandler);

// PUT  /browser-agent/routing-preference     — Set preferred browser surface (auto / cloud / specific connected device)
router.put('/browser-agent/routing-preference', rejectChild, setRoutingPreferenceHandler);

// ── Native macOS Desktop Sidebar Browser Relay (Digby.app ≥ 0.2.1) ──────────
// GET  /browser-agent/desktop-sidebar/status — Is a live Digby.app native sidebar connected for this user?
router.get('/browser-agent/desktop-sidebar/status', rejectChild, desktopSidebarStatusHandler);
// GET  /browser-agent/desktop-sidebar/stream — Authenticated SSE stream delivering agent commands to Digby.app
router.get('/browser-agent/desktop-sidebar/stream', rejectChild, desktopSidebarStreamHandler);
// POST /browser-agent/desktop-sidebar/result — Return one command result from Digby.app (never logged)
router.post('/browser-agent/desktop-sidebar/result', rejectChild, desktopSidebarResultHandler);

export default router;
