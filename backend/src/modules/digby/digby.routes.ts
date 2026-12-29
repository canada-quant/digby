/**
 * Authenticated CrossModel routes.
 *
 * AUTH IS APP-LEVEL: this router deliberately has NO `router.use(authenticate)`.
 * app.ts mounts ONE guard (`app.use('/api/digby', authenticate)`) ahead of
 * this router and every other authed crossmodel router, so a request that falls
 * through several routers is verified exactly once. The old per-router greedy
 * guards re-verified the JWT on every fall-through router (8x for /coding/*) —
 * the stacked-middleware footgun behind the 2026-07-23 duplicate-cm_access-cookie
 * nginx 502. Anonymous-capable and per-route-auth endpoints (SSE stream, upload,
 * feedback, OAuth callbacks, webhooks) live in digby-open.routes.ts,
 * mounted BEFORE the guard. Do not add unauthenticated routes here.
 */
import { Router, Request, Response, NextFunction } from 'express';
import controller from './digby.controller';
import {
  getDeployStatus,
  getUpstreamSync,
  postDeploy,
  postMergeSmartSync,
  postProvisionFrameworkProject,
  postSmartUpstreamSync,
} from './platform/deploy.controller';
import { getViewMode, putViewMode } from './view/view-mode.controller';
import { getInstanceSetup } from './platform/instance-setup.controller';
import confirmationsController from './confirmations.controller';
import credentialVaultController from './credential-vault.controller';
import { rejectChild } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import {
  createChatSchema,
  listChatsSchema,
  listChatChangesSchema,
  getChatSchema,
  updateChatSchema,
  markChatReadSchema,
  deleteChatSchema,
  archiveChatSchema,
  convertToCodingSchema,
  cancelChatScheduleSchema,
  updateChatScheduleSchema,
  previewJobSchema,
  createJobSchema,
  updateJobSchema,
  jobIdParamSchema,
  adminListSecurityDenylistSchema,
  adminCreateSecurityBanSchema,
  adminRevokeSecurityBanSchema,
} from './digby.validation';
import userMcpRoutes from './user-mcp/user-mcp.routes';
import customToolsRoutes from './custom-tools/custom-tools.routes';
import connectorsRoutes from './connectors/connectors.routes';
import { resolveEntityRefHandler } from './entity-refs';
import { getAdminDelegationTasks, getAdminDelegationTask } from './platform/delegation-tasks.controller'; // build 2026-10-08 D

const router = Router();

// ── User-added MCP servers (ticket e294f9a4) — the caller's own integrations:
// add / test / health / tools. Authed by the app-level guard; per-route
// rejectChild inside. USER_MCP_DISABLED=1 ⇒ 404.
router.use('/mcp-servers', userMcpRoutes);
// ── User-defined non-MCP custom tools (HTTP / Python / JS). Authed by the
// app-level guard; per-route rejectChild inside. USER_CUSTOM_TOOLS_DISABLED=1 ⇒ 404.
router.use('/custom-tools', customToolsRoutes);
// ── AGT-7 connector catalogue: search + status, local demand log (admin
// ranked list), the computer-control fallback setting. Authed by the app-level
// guard; per-route rejectChild inside.
router.use('/connectors', connectorsRoutes);

// ── Voice: Transcription & TTS ────────────────────────────────────────────

// Ghost mode (2026-11-19, docs/GHOST_MODE.md): every speech route takes an
// optional `chatId` — the chat the speech is for. Read access is checked like
// the chat routes (a stranger's id is the same 404 as a missing one). When that
// chat is in ghost mode (read from its row, never from the client), or the body
// says `ghost: true` (tighten-only: a ghost chat not created yet), the seat must
// be a self-hosted endpoint and runs with no fallback; otherwise
// 409 { error, code: 'GHOST_SPEECH_REFUSED' }. Without either, nothing changes.

/**
 * POST /api/digby/transcribe
 * Transcribe audio on the Speech-to-text seat (speech.ts — DashScope qwen3-asr-flash by default).
 * Body: { audio: base64String, mimeType?: string, filename?: string, chatId?: string, ghost?: boolean,
 *         diarize?: boolean, numSpeakers?: number, minSpeakers?: number, maxSpeakers?: number }
 * diarize: true (CHAT-13) answers { text, speakers, segments, turns, speakersReason }: speakers come only
 * from a self-hosted seat whose STT server supports diarization, else speakers: null + speakersReason.
 * 400 bad speaker hint · 404 chatId not readable · 409 { code: 'GHOST_SPEECH_REFUSED' } ghost chat on a hosted seat.
 */
router.post('/transcribe', controller.transcribeAudio);

/**
 * POST /api/digby/tts
 * Text-to-speech on the Text-to-speech seat (speech.ts — DashScope qwen3-tts-flash by default).
 * Body: { text: string, voice?: string, chatId?: string, ghost?: boolean }
 * 404 chatId not readable · 409 { code: 'GHOST_SPEECH_REFUSED' } ghost chat on a hosted seat.
 */
router.post('/tts', controller.textToSpeech);

/**
 * POST /api/digby/tts/stream  (ticket 2774d2b7)
 * Progressive twin of /tts for read-aloud: each ≤600-char sentence chunk is
 * flushed as its own NDJSON line the moment it synthesizes (bounded
 * concurrency), so playback starts after the FIRST chunk instead of after the
 * whole answer. Lines: {"type":"chunk"|"done"|"error"|"ping", …} — the client
 * concatenates/plays by `index`. Keepalive pings every 20 s ride nginx's idle
 * timer. Body: { text: string, voice?: string, chatId?: string, ghost?: boolean }
 * 404 chatId not readable · 409 { code: 'GHOST_SPEECH_REFUSED' } (ghost chat on a
 * hosted seat) — both answered as JSON before the stream starts.
 */
router.post('/tts/stream', controller.textToSpeechStream);

/**
 * GET /api/digby/speech/ghost-status
 * Whether voice input and Read aloud can work in a ghost chat here: { asrSelfHosted, ttsSelfHosted }.
 * True = that seat runs on a self-hosted endpoint, so POST /transcribe (asr) or /tts and /tts/stream (tts) accept a ghost chat's speech.
 */
router.get('/speech/ghost-status', controller.ghostSpeechStatus);

/**
 * GET /api/digby/speech/status (ticket d6660cd9)
 * Read-aloud state for this user's browser: { ttsAvailable, ttsSelfHosted, client, likelyProblem }.
 * Booleans + the user's own browser report only — never a seat, model or key.
 */
router.get('/speech/status', controller.voiceStatus);

/**
 * POST /api/digby/speech/client-status (ticket d6660cd9)
 * The chat UI reports its browser speech capability (speechSynthesis, voice counts, user gesture,
 * AudioContext state) so get_instance_setup / get_account_overview can explain a silent read-aloud.
 * Body: { speechSynthesis?, voiceCount?, localVoiceCount?, englishVoiceCount?, userActivation?, audioContextState? }
 */
router.post('/speech/client-status', controller.reportVoiceClientStatus);

/**
 * GET /api/digby/speech/capabilities
 * What POST /transcribe with diarize: true would do here (CHAT-13): { diarization, reason, maxSpeakers }.
 * diarization = the Speech-to-text seat is self-hosted and its STT server separates speakers.
 */
router.get('/speech/capabilities', controller.speechCapabilities);

// ── Images ────────────────────────────────────────────────────────────────

/**
 * POST /api/digby/images/generate
 * Generate an image on the Image generator seat (image-generate.ts) — the REST mirror of the generate_image tool; the result is saved as a generated file.
 * Body: { prompt, aspect?, style?, polish?, negativePrompt?, referenceUploadId?, referenceFileId?, chatId? }
 */
router.post('/images/generate', rejectChild, controller.generateImage);

// ── Videos (2026-11-16) ───────────────────────────────────────────────────

/**
 * POST /api/digby/videos/generate
 * Generate a short video clip on the Video generator seat (video-generate.ts) — the REST mirror of the generate_video tool; the result is saved as a generated file.
 * Body: { prompt, aspect?, duration?, referenceUploadId?, referenceFileId?, chatId? }
 */
router.post('/videos/generate', rejectChild, controller.generateVideo);

// ── Fleet notice (2026-10-12 credential incident) ─────────────────────────
// ONE owner-written block every agent of this user reads until it expires —
// coding lanes, supervisors and chats (platform/fleet-notice.ts). Own row
// only; child accounts refused; secrets are redacted on save.

/** GET /api/digby/fleet-notice — { notice: {text, expiresAt, updatedAt} | null, active, maxChars, maxDays } */
router.get('/fleet-notice', rejectChild, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getFleetNotice, fleetNoticeActive, fleetNoticeDisabled, FLEET_NOTICE_MAX_CHARS, FLEET_NOTICE_MAX_DAYS } = await import('./platform/fleet-notice');
    const notice = await getFleetNotice(req.user!.id, { fresh: true });
    res.json({ notice, active: fleetNoticeActive(notice), disabled: fleetNoticeDisabled(), maxChars: FLEET_NOTICE_MAX_CHARS, maxDays: FLEET_NOTICE_MAX_DAYS });
  } catch (err) { next(err); }
});

/** PUT /api/digby/fleet-notice — body { text, days? | expiresAt? } → { notice, redacted[] } (400 on validation) */
router.put('/fleet-notice', rejectChild, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { setFleetNotice } = await import('./platform/fleet-notice');
    const body = (req.body || {}) as { text?: unknown; days?: unknown; expiresAt?: unknown };
    const r = await setFleetNotice(req.user!.id, {
      text: typeof body.text === 'string' ? body.text : '',
      ...(body.days !== undefined ? { days: Number(body.days) } : {}),
      ...(typeof body.expiresAt === 'string' && body.expiresAt ? { expiresAt: body.expiresAt } : {}),
    });
    if (!r.ok) { res.status(400).json({ error: r.error }); return; }
    res.json({ notice: r.notice, redacted: r.redacted });
  } catch (err) { next(err); }
});

/** DELETE /api/digby/fleet-notice — clears the notice (idempotent) */
router.delete('/fleet-notice', rejectChild, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { clearFleetNotice } = await import('./platform/fleet-notice');
    await clearFleetNotice(req.user!.id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ── User preferences routes ───────────────────────────────────────────────

/**
 * @swagger
 * /api/digby/preferences:
 *   get:
 *     summary: Get user's preferences (model set, coding settings, UI locale)
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current preferences. `locale` is the saved UI language ('' when never chosen); `homeTaskBoardVisible` and `homeLivePanelsVisible` control whether the Home screen shows the Task board ("Waiting on you") feed and Live panels sections (both default true).
 */
router.get('/preferences', controller.getPreferences);

/**
 * @swagger
 * /api/digby/preferences:
 *   put:
 *     summary: Update user's preferences (any subset of the fields)
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               modelSet:
 *                 type: string
 *                 enum: [frontier, open_source]
 *               locale:
 *                 type: string
 *                 enum: [en-CA, fr-CA]
 *                 description: The UI language (SEC-8). Also sets the chat agent's reply language.
 *               homeTaskBoardVisible:
 *                 type: boolean
 *                 description: Show the Waiting on you (Task board) feed on the Home screen (default true). false hides it from Home while keeping the sidebar Tasks drawer available.
 *               homeLivePanelsVisible:
 *                 type: boolean
 *                 description: Show pinned Live panels and the Pin panel trigger on the Home screen (default true). false hides the section from Home.
 *     responses:
 *       200:
 *         description: Preference updated
 *       400:
 *         description: A field has an unsupported value (e.g. a locale other than en-CA / fr-CA)
 */
router.put('/preferences', controller.updatePreferences);

// Minimal view (2026-10-16): what this viewer sees, and an admin's Debug mode switch (view/view-mode.ts).
router.get('/view-mode', getViewMode);
router.put('/view-mode', putViewMode);
// Instance setup (2026-10-20): what THIS instance has configured — the Admin → Setup checklist and the
// Integrations / Feeds tabs' "not set up on this instance" states (platform/instance-setup.ts). Any
// signed-in user gets the booleans; admins also get the missing env NAMES + how-to (never values).
router.get('/instance/setup', getInstanceSetup);

// ── Memory management routes ──────────────────────────────────────────────

/**
 * @swagger
 * /api/digby/memory:
 *   get:
 *     summary: Get user's AI memory facts
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Memory facts object
 */
router.get('/memory', controller.getMemory);

/**
 * @swagger
 * /api/digby/memory:
 *   put:
 *     summary: Add or update a memory fact
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [key, value]
 *             properties:
 *               key:
 *                 type: string
 *               value:
 *                 type: string
 *     responses:
 *       200:
 *         description: Fact saved
 */
router.put('/memory', controller.updateMemoryFact);

/**
 * @swagger
 * /api/digby/memory:
 *   delete:
 *     summary: Delete a specific memory fact (?key=xxx) or clear all memory
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: key
 *         schema:
 *           type: string
 *         description: If provided, deletes only this fact key. Otherwise clears all.
 *     responses:
 *       200:
 *         description: Memory updated
 */
router.delete('/memory', controller.deleteMemory);

/**
 * @swagger
 * /api/digby/memory/consolidate:
 *   post:
 *     summary: Consolidate/improve user memory profile using AI
 *     description: >
 *       Digby reviews existing memory facts and recent conversation topics
 *       to produce an improved, consolidated profile. This is the "scheduled
 *       memory ingestion" triggered on demand from the profile page.
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Consolidated memory facts
 */
router.post('/memory/consolidate', controller.consolidateMemory);
/**
 * @swagger
 * /api/digby/memory/rebuild:
 *   post:
 *     summary: Rebuild my personal memory from my own past conversations
 *     description: >
 *       2026-09-15 memory-wipe recovery. Re-reads the caller's OWN real
 *       exchanges (non-supervisor, non-coding chats; newest 150, replayed
 *       oldest first) through the grounded fact extractor as a background
 *       job — one per user at a time. Returns immediately; poll GET.
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Job started ({ started, total }) or nothing to rebuild from
 *       409:
 *         description: A rebuild is already running for this user
 *   get:
 *     summary: My memory rebuild status
 *     description: The caller's latest rebuild bookkeeping (progress, before/after fact counts) and current fact count.
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: { status, running, facts }
 */
router.post('/memory/rebuild', controller.rebuildMemory);
router.get('/memory/rebuild', controller.rebuildMemoryStatus);

/**
 * @swagger
 * /api/digby/profile/stream:
 *   post:
 *     summary: Profile interview chat with Digby (POST SSE, no URL length limit)
 *     description: >
 *       Streams Digby's profile interview responses over SSE from a JSON body
 *       ({ message, mode?, history? }), avoiding GET URL length ceilings on
 *       multi-turn interviews and keeping auth tokens out of proxy access logs.
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [message]
 *             properties:
 *               message:
 *                 type: string
 *               mode:
 *                 type: string
 *                 enum: [setup, continuation]
 *               history:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant]
 *                     content:
 *                       type: string
 *     responses:
 *       200:
 *         description: SSE stream of Digby's profile interview responses
 *       400:
 *         description: Missing message
 *       401:
 *         description: Authentication required
 */
router.post('/profile/stream', rejectChild, controller.profileStream);

/**
 * @swagger
 * /api/digby/profile/history:
 *   get:
 *     summary: Get the caller's saved profile interview transcript
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Saved profile interview transcript and mode
 *   delete:
 *     summary: Clear the caller's saved profile interview transcript
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Transcript cleared
 */
router.get('/profile/history', rejectChild, controller.getProfileHistory);
router.delete('/profile/history', rejectChild, controller.clearProfileHistory);

/**
 * @swagger
 * /api/digby/chats:
 *   post:
 *     summary: Create a new Digby chat
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - title
 *             properties:
 *               title:
 *                 type: string
 *               mode:
 *                 type: string
 *                 enum: [fast, thinking]
 *     responses:
 *       201:
 *         description: Chat created successfully
 */
router.post('/chats', validate(createChatSchema), controller.createChat);
// One-Digby: explicit stop for a detached agent chat run.
router.post('/agent/stop', controller.stopAgentRun);
// One-Digby: live-run check (authenticated — normal fetch, Bearer header works).
router.get('/agent/active', controller.agentRunActive);

// ── Busy-chat QUEUE CONTROLS (ticket ea04454c) ──────────────────────────────
// Messages typed while a run is active have always been persisted + drained
// FIFO (message-queue.service, 2026-08-07), but the person who typed one could
// only WAIT or STOP everything — no position, no cancel, no "run this next".
// These four routes are the control plane for the caller's OWN user rows. The
// order they manipulate IS the drain order (createdAt re-stamp, no migration).
router.get('/chats/:id/queue', rejectChild, controller.listChatQueue);
router.post('/chats/:id/queue/:pendingId/cancel', rejectChild, controller.cancelChatQueueItem);
router.post('/chats/:id/queue/:pendingId/promote', rejectChild, controller.promoteChatQueueItem);
router.post('/chats/:id/queue/:pendingId/move', rejectChild, controller.moveChatQueueItem);

// ── P5-B: the CANONICAL coding run surface lives on the chat id ─────────────
// Coding is a per-message capability of a chat (workspace satellite), so its
// run controls mount here; the /coding/* paths remain as thin compat aliases.
// Lazy import: the coding module graph (agent loop) is heavy + cycle-prone —
// the same dynamic-import pattern digby.controller uses. rejectChild
// mirrors the /coding router (coding is an adult surface).
const codingRun = (fn: 'startRun' | 'steerRun' | 'stopRun' | 'postApproval' | 'worktreeTree' | 'worktreeFile' | 'worktreeRaw') =>
  (req: Request, res: Response, next: NextFunction) =>
    import('./coding/coding-stream.controller')
      .then(m => (m.default as any)[fn](req, res))
      .catch(next);
router.post('/chats/:id/run', rejectChild, codingRun('startRun'));
router.post('/chats/:id/steer', rejectChild, codingRun('steerRun'));
router.post('/chats/:id/stop', rejectChild, codingRun('stopRun'));
router.post('/chats/:id/approvals/:approvalId', rejectChild, codingRun('postApproval'));
// Phase-1 worktree Files tab (feedback 999e3dbe): lazy READ-ONLY tree + inline
// UTF-8 file viewer over the chat's coding worktree. Owner-only + path-escape
// guarded inside worktree-files.ts (see coding-stream.controller.worktreeTree).
// Ticket 1c767622: when this box's volume lacks the worktree (ALB scatter), the
// Redis-published snapshot serves instead — responses carry an optional
// additive `snapshot: { publishedAt, branch? }` marker in that case.
router.get('/chats/:chatId/worktree/tree', rejectChild, codingRun('worktreeTree'));
router.get('/chats/:chatId/worktree/file', rejectChild, codingRun('worktreeFile'));
// Ticket 19fbd876: the DOWNLOAD companion — a worktree file's REAL BYTES
// (binary included) as application/octet-stream + Content-Disposition, so the
// Files tab's download button never hands over a .txt of the 415 notice text.
// Same ownership + path-escape guards as /worktree/file; 16 MB cap instead of
// the viewer's 256 KB; serve order disk → shared snapshot → live cross-box.
router.get('/chats/:chatId/worktree/raw', rejectChild, codingRun('worktreeRaw'));
// POST /api/digby/chats/:id/coding — convert a plain chat to a coding session in place (attach workspace satellite; optional folder move).
router.post('/chats/:id/coding', rejectChild, validate(convertToCodingSchema), controller.convertChatToCoding);

// ── First-class confirmation UX ─────────────────────────────────────────────
// Answer an ask_user question a CHAT run is blocked on (chat runs execute
// in-process, so this resolves the process-local question-registry directly;
// coding-session questions keep their cross-process endpoint in
// coding-stream.controller).
router.post('/chats/:chatId/questions/:questionId', confirmationsController.postChatQuestion);
// Clickable references in answers (2026-10-08, ./entity-refs.ts): "session fbb5c9ca" / "goal …" / "todo …" /
// "receipt …" → where the chip opens. Owner-scoped; an ambiguous or foreign prefix is a 404.
router.get('/refs/:kind/:id', rejectChild, (req, res) => resolveEntityRefHandler(req as any, res));
// One-tap "vault this" (feedback ticket f95e1e30, part 2): the OWNER's own
// credential paste → the encrypted coding-credentials vault, one click, no agent
// in the loop. The client sends no value — the route lifts it server-side from
// the persisted row and proves the caller owns that row's chat (404 otherwise,
// same as the confirm door below). See ./credential-vault.controller.ts.
router.post('/chats/:chatId/messages/:messageId/vault', rejectChild, credentialVaultController.postVaultMessage);
// Sidebar indicator poll: every chat of the user's currently blocked on a human.
router.get('/confirmations/pending', confirmationsController.getPendingConfirmations);
// Sidebar pending-action card: the owner confirms (executes the stored args
// server-side) or cancels a DB-persisted consequential-tool staging.
router.post('/confirmations/:confirmationId/confirm', confirmationsController.postConfirmationConfirm);
router.post('/confirmations/:confirmationId/cancel', confirmationsController.postConfirmationCancel);
// "Needs owner" inbox (ticket 7705fec2): answer / dismiss a flagged
// owner_question (merged into GET /confirmations/pending).
router.post('/owner-questions/:id/answer', confirmationsController.postOwnerQuestionAnswer);
router.post('/owner-questions/:id/dismiss', confirmationsController.postOwnerQuestionDismiss);
router.post('/owner-questions/:id/secrets/:ordinal/reveal', confirmationsController.postOwnerQuestionSecretReveal);

/**
 * @swagger
 * /api/digby/chats:
 *   get:
 *     summary: List user's Digby chats
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: List of chats
 */
router.get('/chats', validate(listChatsSchema), controller.listChats);

/**
 * GET /api/digby/chats/changes?since=<ISO>&limit=<n>
 * Sidebar live delta (ticket d6b2eef5): chats visible to the caller updated
 * at/after `since`, newest first, same row shape as GET /chats. Registered
 * BEFORE `/chats/:id` so "changes" is a literal route, never a chat id.
 */
router.get('/chats/changes', validate(listChatChangesSchema), controller.listChatChanges);

/**
 * GET /api/digby/chats/search?q=...
 * Deep search across ALL the caller's own chats — by chat title AND by message
 * content (case-insensitive). Returns ranked, capped results for the sidebar
 * search box. MUST be registered BEFORE `/chats/:id` so "search" is matched as
 * this literal route, not captured as a chat id by the `:id` param.
 */
router.get('/chats/search', controller.searchChats);

/**
 * @swagger
 * /api/digby/chats/{id}:
 *   get:
 *     summary: Get chat by ID
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Chat details
 */
router.get('/chats/:id', validate(getChatSchema), controller.getChat);

/**
 * GET /api/digby/chats/:id/messages/:messageId/image/:partIndex
 * Lazy binary for an inline-base64 transcript image part stripped by getChat.
 */
router.get('/chats/:id/messages/:messageId/image/:partIndex', controller.getChatMessageImage);

/**
 * GET /api/digby/chats/:id/schedules
 * The chat's schedule rows (enabled + terminal) for the session panel's
 * Schedules section — works for any chat (coding or plain). Owner-or-member
 * read, same as the chat itself.
 */
router.get('/chats/:id/schedules', validate(getChatSchema), controller.listChatSchedules);

/**
 * GET /api/digby/chats/:id/lead-model
 * The composer's per-chat model picker (CHAT-3): { available, current, seat,
 * ghostMode, options } — the options are exactly what PUT /chats/:id
 * { leadModel } accepts for this user (sovereign / frontier policy applied).
 * Same access as that write (owner or project editor); minimal-view viewers,
 * supervisor chats and coding sessions get { available: false }.
 */
router.get('/chats/:id/lead-model', validate(getChatSchema), controller.getChatLeadModel);

/**
 * DELETE /api/digby/chats/:id/schedules/:scheduleId
 * Cancel (disable) one schedule on this chat — the Schedules tab's
 * no-confirmation cancel (the UI offers a short Undo instead). Owner-only;
 * exact cancel_schedule tool parity (lastStatus 'cancelled', schedule_disabled
 * hook event, 'schedule.cancel' audit); reversible via the PATCH below until
 * the terminal-row GC (~30 days).
 */
router.delete('/chats/:id/schedules/:scheduleId', validate(cancelChatScheduleSchema), controller.cancelChatSchedule);

/**
 * PATCH /api/digby/chats/:id/schedules/:scheduleId {enabled}
 * Pause (false) / resume (true) one schedule on this chat. Owner-only. Resume
 * recomputes a stale nextRunAt (never an immediate catch-up fire), re-checks
 * the active-schedule cap, and refuses completed schedules (409).
 */
router.patch('/chats/:id/schedules/:scheduleId', validate(updateChatScheduleSchema), controller.updateChatSchedule);

// ── User Jobs / Routines (Account → Routines & Task Board) ────────────────────
router.get('/jobs', rejectChild, controller.listJobs);
router.post('/jobs/preview', rejectChild, validate(previewJobSchema), controller.previewJob);
router.post('/jobs', rejectChild, validate(createJobSchema), controller.createJob);
router.patch('/jobs/:id', rejectChild, validate(updateJobSchema), controller.updateJob);
router.delete('/jobs/:id', rejectChild, validate(jobIdParamSchema), controller.deleteJob);
router.post('/jobs/:id/run', rejectChild, validate(jobIdParamSchema), controller.runJobNow);

/**
 * @swagger
 * /api/digby/chats/{id}:
 *   put:
 *     summary: Update chat
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               mode:
 *                 type: string
 *                 enum: [fast, thinking]
 *     responses:
 *       200:
 *         description: Chat updated successfully
 */
router.put('/chats/:id', validate(updateChatSchema), controller.updateChat);

/**
 * PUT /api/digby/chats/:id/read — record monotonic per-user last-read cursor
 * (lastReadMessageId / lastReadAt) so web, desktop, and mobile clients resume
 * at the last unread message.
 */
router.put('/chats/:id/read', validate(markChatReadSchema), controller.markChatRead);

/**
 * @swagger
 * /api/digby/chats/{id}:
 *   delete:
 *     summary: Delete chat
 *     tags: [Digby]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Chat deleted successfully
 */
router.delete('/chats/:id', validate(deleteChatSchema), controller.deleteChat);

/**
 * POST /api/digby/chats/:id/archive
 * Archive a chat — owner-only, the same access level as delete.
 * It leaves the default lists/search but still loads by direct id. 409 while a
 * coding run is active or while the chat has enabled schedules (archive is
 * lossless — it never force-stops the way delete does).
 */
router.post('/chats/:id/archive', validate(archiveChatSchema), controller.archiveChat);

/**
 * POST /api/digby/chats/:id/restore
 * Restore an archived chat — owner-only, the lossless inverse of archive.
 * Clears the archive stamp; the chat reappears in place.
 */
router.post('/chats/:id/restore', validate(archiveChatSchema), controller.restoreChat);

/**
 * GET /api/digby/feedback/summary
 * Get feedback summary for the autopilot dashboard (admin only in future).
 * Returns counts by type/reason and recent unresolved items.
 */
router.get('/feedback/summary', controller.getFeedbackSummary);

// ── Feature Requests / Bug Reports ───────────────────────────────────────────

/**
 * POST /api/digby/feature-request
 * Submit a feature request, bug report, or general feedback.
 * Body: { type, title, description }
 */
router.post('/feature-request', controller.submitFeatureRequest);

/**
 * GET /api/digby/feature-requests
 * Get the authenticated user's own feature requests/bug reports.
 */
router.get('/feature-requests', controller.getFeatureRequests);

/**
 * PATCH /api/digby/feature-requests/:id/resolve
 * Let the authenticated user mark their own submission as "done".
 */
router.patch('/feature-requests/:id/resolve', controller.resolveOwnFeatureRequest);

// ── Admin: Feature Request + Feedback management ──────────────────────────────

/**
 * GET /api/digby/admin/feature-requests
 * List ALL feature requests across all users (admin only).
 * Query: ?status=open|in_progress|done  ?type=bug_report|feature_request  ?limit=100
 */
router.get('/admin/feature-requests', controller.adminListFeatureRequests);

/**
 * GET /api/digby/admin/feature-requests/held
 * Tickets the owner-only ticket-lane rule holds (another account's, not yet approved) — admin only.
 */
router.get('/admin/feature-requests/held', controller.adminListHeldFeatureRequests);

/**
 * POST /api/digby/admin/feature-requests/:id/approve-dispatch
 * Approve (or { approved: false } revoke) a held ticket for an auto-merging ticket lane — admin only, audited.
 */
router.post('/admin/feature-requests/:id/approve-dispatch', controller.adminApproveFeatureRequestDispatch);

/**
 * PATCH /api/digby/admin/feature-requests/:id
 * Update status and/or adminNote on a single feature request (admin only).
 * Body: { status?, adminNote?, priority? }
 */
router.patch('/admin/feature-requests/:id', controller.adminUpdateFeatureRequest);

/**
 * PATCH /api/digby/admin/feedback/:id/resolve
 * Mark a MessageFeedback item as resolved/unresolved (admin only).
 * Body: { resolved: true|false }
 */
router.patch('/admin/feedback/:id/resolve', controller.adminResolveFeedback);

// ── Admin: System Settings & Deep Research Usage ──────────────────────────────

/**
 * GET /api/digby/admin/settings
 * Returns all SystemSettings (admin only — ADMIN role or example-user@example.com).
 */
router.get('/admin/settings', controller.getAdminSettings);

/**
 * GET /api/digby/admin/web-search-config
 * Web-search provider status (admin only — ticket 6f4d42f2): the source the
 * search backend resolves RIGHT NOW ('env' | 'store' | null), the stored
 * key's masked preview (never the key), zone, enabled, env-precedence.
 * CHAT-6: also the active provider (brightdata | searxng | brave | kagi),
 * the SearXNG base URL, masked Brave/Kagi key previews, and the last
 * provider failure observed.
 */
router.get('/admin/web-search-config', controller.getWebSearchConfig);

/**
 * PUT /api/digby/admin/web-search-config
 * Save the web-search configuration (admin only, ticket 6f4d42f2 + CHAT-6).
 * Body: { apiKey?, zone?, serpZone?, enabled?, clear? } for Bright Data;
 * { activeProvider?, searxng?: { baseUrl?, clear? }, brave?: { apiKey?, clear? },
 * kagi?: { apiKey?, clear? } } to select / configure SearXNG, Brave or Kagi.
 * The response is the status — a key is NEVER echoed back.
 */
router.put('/admin/web-search-config', controller.updateWebSearchConfig);

/**
 * POST /api/digby/admin/web-search-config/test
 * Run one fixed probe search on a provider (admin only, CHAT-6). Body:
 * { provider? } — omitted = the active provider. Returns ok, result count,
 * up to three sample results and the provider's honest error when it fails.
 */
router.post('/admin/web-search-config/test', controller.testWebSearchConfig);

/**
 * GET /api/digby/admin/settings/supervisors
 * The supervisor OFF switches (owner 2026-09-26): fleet + project, each with
 * enabled / since / updatedBy / skipped, plus the harness status line (admin only).
 */
router.get('/admin/settings/supervisors', controller.getAdminSupervisorSettings);

/**
 * GET /api/digby/admin/settings/patience-auto-only
 * The always-Auto switch (patience plan; prod =1 since 2026-09-26 20:35Z) with
 * enabled / since / updatedBy / source (admin only). Flip with
 * PUT /admin/settings/patience_auto_only { value: '0'|'1' }.
 */
router.get('/admin/settings/patience-auto-only', controller.getAdminPatienceAutoOnly);

/**
 * GET /api/digby/admin/settings/patience (alias of the GET above — both audit branches merged 2026-09-26)
 * The Always-Auto switch (`patience_auto_only`, audit 2026-09-26): enabled /
 * since / updatedBy / source / bootDefault + the harness status line (admin only).
 */
router.get('/admin/settings/patience', controller.getAdminPatienceSettings);

/**
 * PUT /api/digby/admin/settings/:key
 * Updates a single SystemSetting value (admin only).
 * Body: { value: string }
 * `fleet_supervisor_enabled` / `project_supervisors_enabled` / `patience_auto_only`
 * take '0'|'1' (also true|false|on|off) — validated, idempotent, audited, telemetered.
 */
router.put('/admin/settings/:key', controller.updateAdminSetting);

/**
 * POST /api/digby/admin/prompts/rescaffold
 * Layered prompts (2026-09-27): re-scaffold every stored supervisor prompt
 * (fleet + project, PAUSED projects included) and every stock sweep body onto
 * the layered composition built from each project's own brief. Admin only.
 * Body: { userId?: string, dryRun?: boolean, sweeps?: boolean, limit?: number }
 * — dryRun reports per-chat outcomes without writing.
 */
router.post('/admin/prompts/rescaffold', controller.rescaffoldPrompts);

/**
 * GET /api/digby/admin/deep-research-usage
 * Returns today's deep_research usage across all users (admin only).
 */
router.get('/admin/deep-research-usage', controller.getAdminDeepResearchUsage);

/**
 * GET /api/digby/admin/stats
 * Returns high-level admin stats: total users, chats, signups, open tickets (admin only).
 */
router.get('/admin/stats', controller.getAdminStats);

// ── Deployment (self-host) — admin-only; the host path unit runs deploy.sh ──
// The backend only reads status.json and writes an atomic request.json under
// /deploy-state. It never runs docker itself (the socket proxy is filtered).
/**
 * GET /api/digby/admin/deploy/status
 * Returns the self-host deploy status: enabled flag, pending request, and the
 * last deploy result (tag, revision, log tail) from status.json (admin only).
 */
router.get('/admin/deploy/status', getDeployStatus);
/**
 * POST /api/digby/admin/deploy
 * Requests a self-host deploy: writes an atomic request.json under
 * /deploy-state; the host systemd path unit then runs deploy.sh, which pulls
 * the published release and recreates the stack. The backend never runs
 * docker itself (admin only).
 */
router.post('/admin/deploy', postDeploy);
/**
 * GET /api/digby/admin/deploy/upstream
 * Compares upstream canada-quant/digby against this fork, reports incoming
 * commits and config/compose/migration risk areas, and reconciles the active
 * Smart Sync coding session / PR / deploy state (admin only).
 */
router.get('/admin/deploy/upstream', getUpstreamSync);
/**
 * POST /api/digby/admin/deploy/smart-sync
 * Launches a Framework coding session that merges upstream canada-quant/digby
 * onto a branch, audits self-host config/compose/migration compatibility,
 * resolves conflicts, runs verification, and opens a PR on the fork (admin only).
 */
router.post('/admin/deploy/smart-sync', postSmartUpstreamSync);
/**
 * POST /api/digby/admin/deploy/smart-sync/merge
 * Squash-merges the verified Smart Sync PR on the fork (exact-head guarded) and
 * immediately queues a fork deploy when deployment is enabled (admin only).
 */
router.post('/admin/deploy/smart-sync/merge', postMergeSmartSync);
/**
 * POST /api/digby/admin/deploy/provision-framework-project
 * Idempotently creates or repairs the instance's Framework project row from
 * SELF_REPO / GITHUB_REPO_SLUG so Smart Sync and the Framework surface work
 * in one click on fresh or wiped self-hosted instances (admin only).
 */
router.post('/admin/deploy/provision-framework-project', postProvisionFrameworkProject);

/**
 * GET /api/digby/admin/users
 * Returns all users with role, status, chat count, message count, last active (admin only).
 */
router.get('/admin/users', controller.getAdminUsers);

/**
 * DELETE /api/digby/admin/users/:id
 * Hard-delete a user and all their related data (cascade). Admin only.
 * Cannot delete yourself.
 */
router.delete('/admin/users/:id', controller.adminDeleteUser);

/**
 * PATCH /api/digby/admin/users/:id/role  { role: 'ADMIN' | 'USER' }
 * Promote a user to admin or back to user (admin only; never yourself, never the owner, never a Digby Kids account).
 */
router.patch('/admin/users/:id/role', controller.adminSetUserRole);

/**
 * PATCH /api/digby/admin/users/:id/status  { isActive: boolean, reason?: string }
 * Deactivate (revoke every session + stop live work) or reactivate an account.
 * Admin only; self-deactivation allowed only while another admin remains.
 */
router.patch('/admin/users/:id/status', controller.adminSetUserStatus);

/**
 * POST /api/digby/admin/users/:id/password  { password: string }
 * Admin password reset: sets a new hash, signs the account out of every device.
 */
router.post('/admin/users/:id/password', controller.adminResetUserPassword);

/**
 * GET /api/digby/admin/security/denylist?includeRevoked=true&limit=100
 * List the instance's durable bans (live ones by default; lifted ones on request). Admin only.
 */
router.get('/admin/security/denylist', validate(adminListSecurityDenylistSchema), controller.adminListSecurityDenylist);

/**
 * POST /api/digby/admin/security/denylist
 * { subjectType: 'account'|'guest'|'email'|'ip'|'cidr', subjectValue, reason, permanent, expiresAt?, source? }
 * Record a durable ban. `permanent` is REQUIRED (never inferred); a temporary ban without
 * `expiresAt` is refused by the service. Admin only.
 */
router.post('/admin/security/denylist', validate(adminCreateSecurityBanSchema), controller.adminCreateSecurityBan);

/**
 * DELETE /api/digby/admin/security/denylist/:id  { reason? }
 * LIFT a ban — a soft revoke that keeps the row (with actor + reason) as history.
 * A second lift is 409 already_revoked, never a silent success. Admin only.
 */
router.delete('/admin/security/denylist/:id', validate(adminRevokeSecurityBanSchema), controller.adminRevokeSecurityBan);

/**
 * GET /api/digby/admin/api-costs
 * Returns API cost metrics: per-model counts, daily trends, estimated costs (admin only).
 * Query: ?days=30 (default 30, max 90)
 */
router.get('/admin/api-costs', controller.getAdminApiCosts);

// ── Admin: Error Logs ─────────────────────────────────────────────────────────

/**
 * GET /api/digby/admin/error-logs
 * Returns paginated app error/warning logs from the database (admin only).
 * Query: ?level=error|warn  &page=1  &limit=50  &since=ISO  &until=ISO  &search=text
 */
router.get('/admin/error-logs', controller.getAdminErrorLogs);

/**
 * DELETE /api/digby/admin/error-logs
 * Purge old error logs (admin only).
 * Query: ?olderThanDays=30 (default 30)
 */
router.delete('/admin/error-logs', controller.purgeAdminErrorLogs);

// ── Admin: Job Health ─────────────────────────────────────────────────────────

/**
 * GET /api/digby/admin/job-health
 * Returns the health dashboard: error summary, ticket pipeline, deploy health,
 * error-spike detection (admin only).
 */
router.get('/admin/job-health', controller.getAdminJobHealth);

// ── Admin: Loop Metrics (audit #12) ───────────────────────────────────────────

/**
 * GET /api/digby/admin/loop-metrics
 * Unified loop telemetry (admin only). ?kind=&hours=&bucket=hour|day →
 * bucketed count/sum/avg for that kind; without ?kind → compact summary of
 * all kinds (count + sum) over the window (default 24h).
 */
router.get('/admin/loop-metrics', controller.getAdminLoopMetrics);

// ── Admin: Delegation tasks (build 2026-10-08 D — the SHADOW ledger) ──────────

/**
 * GET /api/digby/admin/delegation-tasks
 * The delegation ledger + tool-intent journal readout (admin only, read-only):
 * ?kind=&state=(…|open)&stale=1&chatId=&hours=&limit= → summary, tasks,
 * toolIntents, lastReconcile.
 */
router.get('/admin/delegation-tasks', getAdminDelegationTasks);

/**
 * GET /api/digby/admin/delegation-tasks/:id
 * One delegation task with its lifecycle events + artifact refs (admin only).
 */
router.get('/admin/delegation-tasks/:id', getAdminDelegationTask);

// ── Deep Research Quota (authenticated users) ─────────────────────────────────

/**
 * GET /api/digby/deep-research/quota
 * Returns the user's remaining deep_research quota for today.
 * Authenticated only (the app-level guard 401s anonymous callers; the
 * controller returns the quota for the resolved req.user).
 */
router.get('/deep-research/quota', controller.getDeepResearchQuota);

/**
 * GET /api/digby/depth/policy
 * { autoOnly } — is every human send routed as Auto right now (the
 * patience_auto_only switch)? Read by REST / API clients (the web app stopped
 * reading it when the Advanced tab was removed — roster 2026-10-06 B-3
 * retired the radios it displayed, ticket c99b404a 2026-10-27 removed the
 * tab); kept for API clients. Authenticated (app-level guard); fails open to
 * autoOnly:false.
 */
router.get('/depth/policy', controller.getDepthPolicy);

// ── Feeds (RETIRED, ticket 43c24152, 2026-10-20) ─────────────────────────────
// Topic feeds are gone: create_feed/list_feeds/set_feed/refresh_feed/delete_feed
// were removed from the platform tool surface and the Feeds tab from Settings.
// A topic digest is a schedule on a real chat (schedule_message) — existing
// feeds were migrated to schedules by 20261020190000_retire_topic_feeds.
// The routes below stay as 410 tombstones so a stale client (cached Feeds tab)
// gets a clear answer instead of a 404 that looks like a routing bug.
const feedRetired = (_req: Request, res: Response) => {
  res.status(410).json({
    success: false,
    error: {
      code: 'feeds_retired',
      message: 'Topic feeds were retired (2026-10-20). Your feed was converted to a schedule on its chat — manage it there ("pause/resume my schedule") or ask Digby in that chat. New topic digests: ask Digby to schedule a daily digest on any chat.',
    },
  });
};
router.post('/feeds', feedRetired);
router.get('/feeds', feedRetired);
router.get('/feeds/:id', feedRetired);
router.put('/feeds/:id', feedRetired);
router.delete('/feeds/:id', feedRetired);
router.post('/feeds/enhance', feedRetired);
router.post('/feeds/:id/refresh', feedRetired);

// ── Home Page News Headlines (retired 2026-12-11 — zero-work compat stub) ────

/**
 * GET /api/digby/news
 * Retired (2026-12-11): returns `{ success: true, data: [], retired: true }`
 * so older native mobile clients stay error-free without background fetches.
 * Uses user memory (location, interests) + web search to generate tailored headlines.
 * Cached per user for 30 minutes.
 */
router.get('/news', controller.getNewsHeadlines);

// ── Home Page Personalized Starter Questions ──────────────────────────────────

/**
 * GET /api/digby/suggested-questions
 * Returns 6 personalized conversation-starter questions for the home screen,
 * generated from user memory (interests, occupation, location) + recent chat
 * topics. Cached per user for 24h; falls back to generic defaults while
 * generation is pending (pending: true).
 */
router.get('/suggested-questions', controller.getSuggestedQuestions);

// ── Home Page Weather ─────────────────────────────────────────────────────────

/**
 * GET /api/digby/weather
 * Returns the user's location + current weather (Open-Meteo) for the home
 * screen header. Location comes from user memory (location/timezone facts);
 * returns { available: false } when no location is known.
 */
router.get('/weather', controller.getWeatherForHome);

// ── Live location (live-location.ts) ────────────────────────────────────────
router.get('/location', rejectChild, controller.getLiveLocationState);
router.post('/location', rejectChild, controller.reportLiveLocation);
router.delete('/location', rejectChild, controller.clearLiveLocationState);

// ── Home Page Calendar Events ─────────────────────────────────────────────────

/**
 * GET /api/digby/calendar-events
 * Returns today's calendar events for the home screen.
 * Requires Google Calendar to be connected.
 */
router.get('/calendar-events', controller.getCalendarEventsForHome);

export default router;
