/**
 * ENG-12 — Digby CLI routes, mounted by platform.routes.ts at
 * /api/digby/platform/code (the OPEN section of app.ts: the platform router
 * self-authenticates — user JWT or a scoped `dgt_` agent token — BEFORE this
 * sub-router runs, so the single app-level guard never sees an agent token).
 *
 * Posture (pinned by code-cli.routes.eng12.test.ts + route-posture.test.ts):
 *  - authenticatePlatform (parent router) → 401 without a valid token;
 *  - requireScope('code:run') → an agent token without it gets 403 insufficient_scope;
 *  - rejectChild → 403 for a child account;
 *  - every session-scoped handler is OWNER-ONLY (404 otherwise — no existence leak).
 *
 * Mounted BEFORE the platform's 300 req/min limiter with its own, higher limit:
 * a local-checkout run answers one op per tool call (each a POST here).
 */

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { rejectChild } from '../../../middleware/auth';
import { requireScope, type PlatformRequest } from '../../../middleware/agent-auth';
import { RedisRateLimitStore } from '../../../middleware/redis-rate-limit-store';
import controller from './code-cli.controller';
import streamController from './coding-stream.controller';

const router = Router();

const codeCliRateLimit = rateLimit({
  windowMs: 60_000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as PlatformRequest).user?.id ?? req.ip ?? 'unknown',
  message: { error: 'Too many requests — the Digby CLI API allows 1200 requests per minute.' },
  store: new RedisRateLimitStore('rl:code-cli:'),
});

router.use(requireScope('code:run'));
router.use(rejectChild);
router.use(codeCliRateLimit);

// GET /status — who am I + the CLI protocol version this server speaks
router.get('/status', controller.status.bind(controller));
// GET /folders — repo-backed folders a server session can start in
router.get('/folders', controller.listFolders.bind(controller));
// GET /sessions?limit=&local= — the caller's coding sessions (client-workspace flag included)
router.get('/sessions', controller.listSessions.bind(controller));
// POST /sessions {local?|folderId?, permissionMode, title?, model?} — start a session
router.post('/sessions', controller.createSession.bind(controller));
// GET /sessions/:id — detail + recent transcript (resume)
router.get('/sessions/:id', controller.getSession.bind(controller));
// POST /sessions/:id/run {message, client?} — queue a run
router.post('/sessions/:id/run', controller.startRun.bind(controller));
// GET /sessions/:id/stream?clientId=&local= — SSE run stream (workspace ops ride it)
router.get('/sessions/:id/stream', controller.stream.bind(controller));
// POST /sessions/:id/stop — stop the running run
router.post('/sessions/:id/stop', streamController.stopRun.bind(streamController));
// POST /sessions/:id/ops/:opId {clientId, ok, result?, error?, code?} — a workspace op's reply
router.post('/sessions/:id/ops/:opId', controller.opReply.bind(controller));
// DELETE /sessions/:id/client?clientId= — the CLI is exiting (drop its presence)
router.delete('/sessions/:id/client', controller.releaseClient.bind(controller));
// POST /approvals/:approvalId {decision} — answer a permission request inline
router.post('/approvals/:approvalId', streamController.postApproval.bind(streamController));
// POST /questions/:questionId {answer} — answer an ask_user question inline
router.post('/questions/:questionId', streamController.postQuestion.bind(streamController));
// Skills CLI surface (`digby import --apply` + `digby skills list|install|import|review`)
router.get('/skills', controller.listSkills.bind(controller));
router.post('/skills', controller.createSkill.bind(controller));
router.patch('/skills/:id', controller.updateSkill.bind(controller));
router.post('/skills/import', controller.importSkill.bind(controller));
router.post('/skills/import-url', controller.importSkillFromUrl.bind(controller));
router.get('/skills/suggestions', controller.listSkillSuggestions.bind(controller));
router.post('/skills/suggestions/:id/accept', controller.acceptSkillSuggestion.bind(controller));
router.post('/skills/suggestions/:id/reject', controller.rejectSkillSuggestion.bind(controller));

export default router;
