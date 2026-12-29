/**
 * DigbyController — the chat send path: registerStreamQuery (the stream-token handshake) and streamQuery
 * (the SSE send pipeline). Split out of digby.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * DigbyController there.
 */

import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import digbyService from './digby.service';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { resolveViewModeForRequest } from './view/view-mode';
import { wrapSseResponse } from './view/minimal-sse';
import { AUTO_MODE, normalizePatienceMode } from './types';
// Self-host setup hardening (2026-10-20): instance-level configuration truth (pure leaf).
import { webSearchStatus } from './platform/instance-setup';
import { recordLoopMetric, LOOP_METRIC_KINDS } from './platform/loop-metrics.service';
import contextService from './context.service';
import { isGuestSessionRunActive } from './chat-agent/guest-session-run';
import { sseEarlyHeartbeatDisabled, recordSseViewerDrop, streamSessionKey } from './chat-agent/stream-drops';
import { reportAuthzDenial } from '../../middleware/authz-denial-signal';
import logger from '../../utils/logger';
import { bindTracePrivacy } from '../../utils/run-telemetry-context';
import {
  StreamQueryRegistration, registrationIdentity, reserveRegistrationSlot, releaseRegistrationSlot,
  storeRegistration, consumeRegistration,
} from './stream-registration';
import { StreamQueryParams } from './digby.validation';
import { loadAttachment, combineAttachments, Attachment } from './upload.controller';
import { resolveStagedUploads, attachmentDropAnnotation } from './attachment-resolution';
import { persistChatUploads } from './chat-files.service';
import prisma from '../../config/database';
import { streamKidResponse, generateKidStatus } from './integrations/qwen-kid.integration';
import { isKidUnsafeSerpHost } from './integrations/kid-safety';
import { searchWithBrightData } from './mcp-search';
import { boundSerpForContext } from './chat-agent/serp-bound';
import { runBrowserAgentSession } from './browser-agent';
import {
  decideChatGate, mapAttachmentForAgent, chatWriteAccessGranted, streamAccessDeniedError,
} from './chat-agent/chat-gate';
// CHAT-14: live shared conversations — participant sends, the member stream cut-off, the room hints.
import { memberChatAccess, participantSendAccess } from './shared-chats/chat-members.service';
import { notifyChatRoomActivity } from './shared-chats/chat-room';
import { SHARED_CHAT_VIEWER_CODE, SHARED_CHAT_VIEWER_SEND_MESSAGE } from './shared-chats/shared-chat-limits';
import {
  parseChatRerun, loadRerunImageAttachments, RERUN_REFUSED_MESSAGES, type ChatRerun,
} from './chat-agent/chat-rerun';
import { buildIntegrationContext, buildIntegrationContextBounded } from './integration-context';
import { buildGuestLocationBlock } from './guest-location';
import {
  reserveDeepResearchQuota, reserveAnonDeepResearchQuota, refundDeepResearchQuota, queuedCouncilQuotaDisabled,
  deepResearchAllowance,
} from './rate-limit.service';
// Patience plan 1a (2026-09-25): the explicit-level LABEL WINDOW + modeSource.
import { shadowAutoRouteAgainst, normalizeModeSource } from './platform/auto-router-gate';
// 2026-09-26 audit (unify-routing): THE per-send level resolver every entry point
// shares (web stream here, REST / tool seam in platform.service, Telegram).
import { resolveSendMode, demoteForQuota, type SendRouting } from './platform/send-mode';
// Compute policy (2026-09-26, branch cp/harness): DIG DEEPER (escalationOf →
// the next rung on a persisted assistant message), the DepthBudget refusal of
// the next rung, the early SSE header flush switch and the UX beacon endpoint.
import {
  nextRungForMessage, digDeeperDisabled, escalationPlan, type NextRung,
} from './chat-agent/compute-policy-wiring';
import {
  labelComputePolicyEscalated, labelRevisionMaterialFromMetadata, labelDraftsAgreeFromMetadata,
  factsFromDepthMetadata,
} from './chat-agent/compute-policy-labels';
// 2026-06-15: IP normalization to fix IPv4-mapped IPv6 mismatches in stream token verification
import { sameIpSession, maskIp } from './langgraph/pipeline-utils';
import {
  getClientIp, GUEST_SESSION_ID_RE, SESSION_COOKIE, SESSION_COOKIE_MAX_AGE, quotaClientIp,
} from './digby-controller.shared';

/**
 * Bound staged-upload id lists at the SSE boundary (review M1, ac65d51e) —
 * queued sends now PERSIST ids and re-resolve them at drain, so mirror the
 * fleet zod schema exactly (fleet.validation.ts): strings, ≤64 chars, ≤8 ids.
 */
function sanitizeUploadIds(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : raw ? [raw] : [])
    .filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64)
    .slice(0, 8);
}

export class CrossModelStreamQueryHandlers {
  /**
   * POST /api/digby/stream/register
   *
   * Pre-registration endpoint for large messages that would exceed GET URL limits.
   * Stores query params in-memory for 10 minutes and returns a streamToken UUID.
   * The frontend then connects via GET /stream?streamToken=xxx (tiny URL).
   */
  async registerStreamQuery(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      const { message, chatId, mode, webSearch, uploadId, modeSource, escalationOf, sessionId: bodySessionId, ghost: bodyGhost } = req.body as {
        message: string;
        chatId?: string;
        mode?: string;
        webSearch?: string;
        uploadId?: string | string[];
        modeSource?: string;
        escalationOf?: string;
        sessionId?: string;
        ghost?: boolean | string;
      };

      const uploadIds: string[] = sanitizeUploadIds(uploadId);

      // 2026-06-25: Normalize the literal strings "undefined"/"null" to empty. A failed
      // frontend template literal (e.g. `${someVar}` where someVar is undefined) sends the
      // STRING "undefined" as the message — which is truthy and slips past the !message?.trim()
      // guard, surfacing as an "undefined" chat title / user bubble in production. The GET
      // /stream path already guards this (line ~703); mirror it here at the register boundary
      // so a malformed body is rejected (or, with an upload, treated as an empty prompt).
      // 2026-06-30: Added "[object Object]" — a caller that String()-ifies an object
      // before sending (failed `${obj}` interpolation) lands a literal "[object Object]"
      // here, the object-shaped sibling of the "undefined"/"null" stringification bug.
      const sanitizedMessage =
        typeof message === 'string' && /^(undefined|null|\[object Object\])$/i.test(message.trim()) ? '' : message;
      if (!sanitizedMessage?.trim() && uploadIds.length === 0) {
        return res.status(400).json({ error: 'message or attachment is required' });
      }

      // Per-identity pending cap (userId for authed, IP for anon) — Redis
      // counter shared across both web instances, released on consume.
      // 2026-06-17: Use getClientIp() helper (DRY — previously duplicated inline)
      const clientIp = getClientIp(req);
      const identity = registrationIdentity(userId, clientIp);
      if (!(await reserveRegistrationSlot(identity))) {
        logger.warn(`Stream registration per-identity limit hit: ${userId ? `userId=${userId}` : `ip=${maskIp(clientIp)}`}`);
        return res.status(429).json({ error: 'Too many pending requests. Please wait before sending more.' });
      }

      const streamToken = randomUUID();

      const registration: StreamQueryRegistration = {
        message: sanitizedMessage,
        chatId: chatId || undefined,
        // P4 normalizePatienceMode: retired FAST tiers (`single`/`fast`) →
        // `single_thinking`; retired L4 `deep_research_all` → `deep_research`.
        // 'auto' passes through (resolved per-message by the router in streamQuery)
        // and is the DEFAULT for an omitted mode (owner 2026-09-26).
        mode: normalizePatienceMode(mode || AUTO_MODE),
        webSearch: String(webSearch ?? 'true') !== 'false', // store as boolean
        uploadIds,
        userId,
        clientIp: userId ? undefined : clientIp, // only store IP for anonymous users
        // Ghost mode (owner 2026-10-22): the per-send ghost opt-in rides the
        // token exactly like the guest session key (the >1500-char long-message
        // path must not silently drop the toggle).
        ...(bodyGhost === true || bodyGhost === 'true' ? { ghost: true } : {}),
        ...(normalizeModeSource(modeSource) ? { modeSource: normalizeModeSource(modeSource) } : {}),
        // Dig deeper (compute policy): a well-formed message id rides the token;
        // the stream consumer validates ownership + the rung.
        ...(typeof escalationOf === 'string' && GUEST_SESSION_ID_RE.test(escalationOf) ? { escalationOf } : {}),
        // Guest sessions (audit 2026-09-26 guest-persistence-1): a >1500-char
        // guest message used to lose its NAMED session key here and run on the
        // cookie's (= the LAST session streamed in that browser) — a silent
        // same-browser context bleed + a reload that could not find the turn.
        ...(!userId && typeof bodySessionId === 'string' && GUEST_SESSION_ID_RE.test(bodySessionId) ? { sessionId: bodySessionId } : {}),
      };
      try {
        await storeRegistration(streamToken, registration);
      } catch (redisErr) {
        // Fail CLOSED: a token we could not store must not be handed out. Short
        // messages (direct GET /stream) keep working through a Redis outage.
        await releaseRegistrationSlot(identity);
        logger.error('registerStreamQuery: Redis store failed', redisErr);
        return res.status(503).json({ error: 'Server is busy. Please try again in a moment.' });
      }

      logger.info(`registerStreamQuery: token=${streamToken}, msgLen=${message?.length ?? 0}, uploads=${uploadIds.length}, userId=${userId || 'anon'}`);
      res.json({ streamToken });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Stream query with Server-Sent Events
   *
   * Thin HTTP layer that delegates to the LangGraph Query Pipeline.
   * Handles: param resolution, SSE setup/teardown, fire-and-forget persistence.
   * The pipeline graph handles: context → models → synthesis → post-processing.
   */
  async streamQuery(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.id;
      // Minimal view (2026-10-16, view/minimal-sse.ts): every frame this send writes is filtered for its viewer.
      res = wrapSseResponse(res, await resolveViewModeForRequest(req as any));

      // ── Resolve params — from query string OR pre-registered cache ────────
      let message: string;
      let chatId: string | undefined;
      let mode: 'single' | 'single_thinking' | 'fast' | 'thinking' | 'deep_research' | 'deep_research_all' | 'browser_agent' | 'auto';
      let uploadIds: string[];
      // Patience plan 1a label window: the client's account of how the level
      // was chosen ('picked' | 'default' | 'restored'); undefined = no signal.
      let modeSource: ReturnType<typeof normalizeModeSource>;
      // Compute policy Dig deeper (2026-09-26): the assistant message this send
      // escalates (validated uuid; ownership + rung resolved below).
      let escalationOf: string | undefined;
      // Guest sessions: the named session key a registration carried (token path).
      let registeredSessionId: string | undefined;
      // Ghost mode (owner 2026-10-22): the per-send ghost opt-in (GUESTS have no
      // chat row — this is their toggle). For an AUTHED chat the row's stored
      // flag wins; a per-send `ghost=true` from a signed-in user is honoured for
      // an ephemeral/legacy (chatId-less) send, ignored when a chat row exists
      // and is not ghost (the stored posture governs).
      let ghostSend = false;
      // CHAT-2 regenerate / edit-and-resend (chat-agent/chat-rerun.ts): ONLY a
      // token minted by the message-actions routes carries one. The re-run rides
      // THIS pipeline end to end; the transcript change itself happens inside
      // startDetachedChatRun, under the run claim.
      let rerun: ChatRerun | null = null;

      const streamToken = req.query.streamToken as string | undefined;
      if (streamToken) {
        // Atomic single-use consume from Redis — works regardless of which web
        // instance served the register POST (TTL expiry is Redis-enforced).
        const cached = await consumeRegistration(streamToken);
        if (!cached) {
          res.status(410).json({ error: 'Stream query expired or not found. Please resend your message.' });
          return;
        }
        // Free the registrant's pending-cap slot now that the token is consumed.
        await releaseRegistrationSlot(registrationIdentity(cached.userId, cached.clientIp || ''));
        // Ownership check: if the token was registered by a specific user, only that
        // user can consume it. This prevents cross-user token theft even if the UUID
        // were guessable. Previously this check was `if (userId && cached.userId && ...)`
        // which allowed an unauthenticated requester to consume an authenticated user's token.
        if (cached.userId && cached.userId !== userId) {
          logger.warn(`Stream token userId mismatch: token owner=${cached.userId}, requester=${userId || 'anon'}`);
          res.status(403).json({ error: 'Stream token does not belong to this user.' });
          return;
        }
        // 2026-06-11: For anonymous tokens, verify the requester's IP matches the IP that
        // registered the token. This prevents an authenticated user (or different anonymous
        // user) from consuming another anonymous user's stream token if they know the UUID.
        // While UUIDs are cryptographically random and unguessable, defense-in-depth.
        if (!cached.userId && cached.clientIp) {
          // 2026-06-17: Use getClientIp() helper (DRY — previously duplicated inline)
          // 2026-06-26: Compare network PREFIX (sameIpSession), not an exact match.
          // Mobile/CGNAT clients often rotate their last octet between /register and
          // /stream within the 3-min TTL, which caused false 403s. The token is a
          // single-use random UUID, so prefix-level defense-in-depth is sufficient.
          const requesterIp = getClientIp(req);
          if (!sameIpSession(requesterIp, cached.clientIp)) {
            // 2026-06-28: Mask both IPs to their network prefix — full user IPs in the
            // app log (→ AppErrorLog) carry no diagnostic value beyond the /24-/64 the
            // check already compares, and logging them raw has privacy implications.
            logger.warn(`Stream token IP mismatch: token ip=${maskIp(cached.clientIp)}, requester ip=${maskIp(requesterIp)}`);
            res.status(403).json({ error: 'Stream token does not belong to this session.' });
            return;
          }
        }
        message = cached.message;
        chatId = cached.chatId;
        // Legacy single-model FAST tier (`single`) and the deprecated 3-models-fast
        // pipeline (`fast`) were both retired (2026-06) → `single_thinking`; the L4
        // all-models tier (`deep_research_all`) was retired in P4 → `deep_research`.
        // Both aliases live in normalizePatienceMode (registration time already
        // applied it; this belt-and-suspenders covers pre-P4 cached entries).
        // `browser_agent` and `auto` pass through untouched. Any unrecognized
        // value collapses to `single_thinking`.
        const cachedMode = normalizePatienceMode(cached.mode);
        mode = (
          cachedMode === 'auto'          ? 'auto' :
          cachedMode === 'deep_research' ? 'deep_research' :
          cachedMode === 'thinking'      ? 'thinking' :
          cachedMode === 'browser_agent' ? 'browser_agent' : // open-source web-automation mode (preserve)
          'single_thinking'   // covers 'single_thinking', legacy 'single'/'fast', unknown values
        ) as 'single' | 'single_thinking' | 'fast' | 'thinking' | 'deep_research' | 'deep_research_all' | 'browser_agent' | 'auto';
        // cached.webSearch is stored for wire compatibility only — inert since
        // the 2026-09-03 search-force removal (web tools are always available).
        uploadIds = cached.uploadIds;
        modeSource = normalizeModeSource(cached.modeSource);
        escalationOf = typeof cached.escalationOf === 'string' && GUEST_SESSION_ID_RE.test(cached.escalationOf) ? cached.escalationOf : undefined;
        registeredSessionId = !cached.userId && typeof cached.sessionId === 'string' && GUEST_SESSION_ID_RE.test(cached.sessionId) ? cached.sessionId : undefined;
        ghostSend = cached.ghost === true;
        if (cached.rerun !== undefined) {
          // A rerun token is owner-bound (cached.userId === userId, checked above)
          // and chat-bound. A descriptor that does not parse is REFUSED — running
          // it as an ordinary send would append a duplicate user turn.
          rerun = parseChatRerun(cached.rerun);
          if (!rerun || !cached.userId || !cached.chatId) {
            res.status(400).json({ error: RERUN_REFUSED_MESSAGES.invalid, code: 'RERUN_INVALID' });
            return;
          }
          // A rerun never escalates and never carries staged uploads (the kept
          // row's own images are re-read from the chat's files below).
          escalationOf = undefined;
          uploadIds = [];
        }
        logger.info(`streamQuery via token: msgLen=${message.length}, userId=${userId || 'anon'}${rerun ? `, rerun=${rerun.kind}` : ''}`);
      } else {
        const params = req.query as unknown as StreamQueryParams;
        message = params.message;
        chatId = params.chatId;
        // P4 normalizePatienceMode: retired FAST tiers (`single`/`fast`) →
        // `single_thinking`; retired L4 `deep_research_all` → `deep_research`.
        // `browser_agent` and `auto` pass through untouched; an omitted mode
        // is Auto (owner 2026-09-26 — the zod default says the same).
        mode = normalizePatienceMode(params.mode || AUTO_MODE);
        // params.webSearch is accepted for wire compatibility only — inert since
        // the 2026-09-03 search-force removal (web tools are always available).
        const rawIds = req.query.uploadId;
        uploadIds = sanitizeUploadIds(rawIds);
        modeSource = normalizeModeSource((req.query as Record<string, unknown>).modeSource);
        escalationOf = typeof params.escalationOf === 'string' && GUEST_SESSION_ID_RE.test(params.escalationOf) ? params.escalationOf : undefined;
        // Ghost mode per-send opt-in (zod already coerced 'true'/'false').
        ghostSend = params.ghost === true;
      }

      // ── Digby Kids lookup HOISTED above routing (patience plan 1a §3.5) ──
      // The child branch below detects the child from the DB (not only the
      // token). Read it ONCE up here so the Auto router, the always-Auto
      // switch and the label window can all skip kids (zero decision_gate
      // rows for a kid session) and the coding satellite gate sees the DB
      // truth too. A read failure propagates (fail closed: no adult pipeline).
      const childRow = userId
        ? await prisma.user.findUnique({ where: { id: userId }, select: { isChild: true, childAge: true, childGuardrails: true } })
        : null;
      const isChild = !!childRow?.isChild;
      // CHAT-2: Digby Kids never rerun (the message-actions routes are
      // rejectChild; this is the DB-truth backstop for a token minted before
      // the account became a child account). The kid path persists its own rows.
      if (rerun && (isChild || (req.user as any)?.isChild)) {
        res.status(403).json({ error: RERUN_REFUSED_MESSAGES.child, code: 'RERUN_FORBIDDEN' });
        return;
      }

      // ── Session ID for anonymous users (hoisted 2026-09-26 — the cookie must
      // be set BEFORE the early header flush below) ────────────────────────
      let sessionId: string | undefined;
      if (!userId) {
        // Guest sessions (ticket 63bb607f): an anonymous client may NAME its
        // own context key with an explicit ?sessionId=<uuid>. An unguessable
        // UUID keys an ephemeral 24h Redis context — naming it is equivalent
        // to the random-UUID context any anonymous client already gets; no
        // auth surface change (authed users IGNORE the param entirely — the
        // branch below never runs for them).
        const requested = typeof req.query.sessionId === 'string' && GUEST_SESSION_ID_RE.test(req.query.sessionId)
          ? req.query.sessionId
          : undefined;
        sessionId = requested || registeredSessionId || req.cookies?.[SESSION_COOKIE] || randomUUID();
      }

      // ── Security denylist: the GUEST + ACCOUNT half ──────────────────────
      // (goal 6c5459d9, todo 055b00d4). The app-level middlwares cannot cover
      // this endpoint: /stream is mounted in the OPEN router (it must be — an
      // anonymous guest has no token to authenticate with), so the single
      // `authenticate` guard and the identity guard that follows it never see
      // it. Here BOTH subjects are finally known in one place: `userId` when a
      // token resolved, `sessionId` after the guest branch above (an explicit
      // ?sessionId, the registered pre-query, the cookie, or a fresh UUID).
      //
      // This runs BEFORE the SSE header flush below, which is the only correct
      // position: once `res.flushHeaders()` has fired the response is committed
      // as a 200 event-stream and a refusal is no longer expressible as a
      // status code — it would arrive as a silent empty stream, which reads to
      // the client as "Digby is broken" rather than "you are blocked".
      //
      // The IP half is NOT repeated here: `denylistIpGuard` already ran for
      // this request ahead of the open routers.
      if (userId || sessionId) {
        const { isDenied: isDenylisted, DENIED_403: DENY_BODY } = await import('../auth/security-denylist.service');
        const match = await isDenylisted({
          userId: userId ?? null,
          email: (req as any).user?.email ?? null,
          guestSessionId: sessionId ?? null,
        });
        if (match.denied) {
          // Server-side detail (ban id + subject kind) so an operator can
          // correlate; the client body stays flat and detail-free.
          logger.warn(
            `security-denylist: refused chat request ${req.method} ${String(req.originalUrl || '').slice(0, 160)} ` +
              `(matched ${match.matchedOn ?? 'unknown'}, ban ${String(match.entry?.id ?? '').slice(0, 8)})`,
          );
          return res.status(403).json(DENY_BODY);
        }
      }

      // ── SSE setup — IDEMPOTENT (compute policy step 0, 2026-09-26) ────────
      // Headers flush BEFORE the router / plan await (design §5 step 0: the
      // old order — `res.flushHeaders()` after `routeMessageAuto` — put the
      // gate's round-trip in front of the first byte). The Dig-deeper refusal
      // (which answers before the early flush) goes through this same helper,
      // so nothing double-sets headers.
      let headersFlushed = false;
      let clientDisconnected = false;
      const streamOpenedAt = Date.now();
      req.on('close', () => { clientDisconnected = true; });
      // SSE keepalive — prevents nginx proxy_read_timeout / the ALB's 60 s idle
      // timeout during long operations. Stream drops (2026-10-20): it starts AT
      // the header flush (flushSse below), so the routing / plan / research-
      // routing awaits are covered too; SSE_EARLY_HEARTBEAT_DISABLED=1 starts it
      // after those awaits again (the pre-fix spot). startKeepalive is
      // idempotent — one timer per request whichever site starts it.
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
      const startKeepalive = () => {
        if (keepaliveTimer) return;
        keepaliveTimer = setInterval(() => {
          if (clientDisconnected || res.writableEnded) {
            clearInterval(keepaliveTimer);
            return;
          }
          try { res.write('event: heartbeat\ndata: {}\n\n'); } catch { /* client gone */ }
        }, 20000);
        // A keepalive must never HOLD the event loop: under mocked-res test
        // harnesses res.writableEnded never flips and req 'close' never fires,
        // so a ref'd interval hangs jest's exit (auto-verify test:related).
        // In prod the open socket itself keeps the process alive. Same idiom
        // as loop-metrics.service.ts's flush timer.
        keepaliveTimer.unref();
      };
      const flushSse = () => {
        if (headersFlushed) return;
        headersFlushed = true;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // disable nginx/proxy buffering
        if (sessionId) {
          res.cookie(SESSION_COOKIE, sessionId, {
            maxAge: SESSION_COOKIE_MAX_AGE,
            httpOnly: true,
            sameSite: 'lax',
          });
        }
        res.flushHeaders();
        if (!sseEarlyHeartbeatDisabled()) startKeepalive();
      };
      const sendEvent = (type: string, data: any) => {
        if (!res.writableEnded && !clientDisconnected) {
          try {
            res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
          } catch { /* client gone — ignore write errors */ }
        }
      };

      // ── Compute policy DIG DEEPER (2026-09-26, design §4/§5 step 2) ──────
      // escalationOf names a persisted ASSISTANT row of this chat; the server
      // runs the NEXT rung not yet spent on it (verify → research) with the
      // ORIGINAL question, never a new user turn. Guests get the sign-in
      // affordance, kids/supervisor chats never escalate, DIG_DEEPER_DISABLED=1
      // and an exhausted / over-budget message refuse with a plain SSE error.
      let escalation: { ofMessageId: string; rung: NextRung } | null = null;
      if (escalationOf) {
        const refuseEscalation = (msg: string, code: string) => {
          flushSse();
          sendEvent('error', { message: msg, code });
          if (!res.writableEnded) res.end();
        };
        if (digDeeperDisabled()) { refuseEscalation('Dig deeper is switched off on this instance right now.', 'DIG_DEEPER_DISABLED'); return; }
        if (!userId || isChild) { refuseEscalation('Sign in for a deeper look — Dig deeper needs a free account.', 'SIGNIN_DEEPER'); return; }
        if (!chatId) { refuseEscalation('Dig deeper needs the chat the answer lives in.', 'ESCALATION_NO_CHAT'); return; }
        // Access FIRST (audit 2026-10-03): the tap used to read the answer row,
        // the original question and WRITE compute_policy / revision_material /
        // drafts_agree labels before the H1 write check further down — any
        // signed-in user holding a chatId + messageId could label another
        // user's decision. Same posture as H1 (non-leaking "not found").
        {
          const { access, exists } = await digbyService.getChatAccess(chatId, userId).catch(() => ({ access: 'none' as const, exists: false }));
          if (!chatWriteAccessGranted({ userId, access, exists })) {
            // Breadth feed (goal 6c5459d9, todo 44de011d): a REAL chat this
            // verified caller has no relationship to. Same narrow shape the
            // service marks — member overreach (access !== 'none') is excluded.
            if (exists && access === 'none') reportAuthzDenial(req, { kind: 'chat', id: chatId });
            refuseEscalation('That answer was not found in this chat.', 'ESCALATION_NOT_FOUND'); return;
          }
          // Supervisor chats never carry the chip (depthChipFor is disabled there) and
          // the run-level supervisor clamp does not apply to an escalation's preset —
          // a hand-built tap would have run the council lead on a supervisor chat.
          const escChat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { isSupervisor: true, isProjectSupervisor: true } }).catch(() => null);
          if (escChat?.isSupervisor || escChat?.isProjectSupervisor) { refuseEscalation('Dig deeper is not available in supervisor chats.', 'ESCALATION_SUPERVISOR'); return; }
        }
        const row = await prisma.crossModelMessage
          .findUnique({ where: { id: escalationOf }, select: { id: true, chatId: true, role: true, metadata: true, createdAt: true } })
          .catch(() => null);
        if (!row || row.chatId !== chatId || row.role !== 'assistant') { refuseEscalation('That answer was not found in this chat.', 'ESCALATION_NOT_FOUND'); return; }
        const rung = nextRungForMessage(row.metadata);
        if (!rung) { refuseEscalation('This answer has already had the deepest look available.', 'ESCALATION_EXHAUSTED'); return; }
        const escMeta = (row.metadata && typeof row.metadata === 'object') ? row.metadata as Record<string, any> : {};
        // Owner directive 2026-09-27 ("no cost caps anywhere in the framework
        // unless set by a user at the project settings level"): the per-message
        // USD refusal (`DEPTH_BUDGET_EXCEEDED` against `budget.maxUsd`, default
        // $0.25) is GONE — a Dig-deeper tap is never refused on cost. The
        // message's cumulative spend (`messageSpentUsd`) stays a RECORD on the
        // row for readouts; nothing gates on it.
        // A research rung is a council: refuse on an exhausted daily allowance
        // BEFORE the label is written / the mode is rewritten (audit 2026-09-26
        // routing-unify-2 — the tap used to die at the reserve with the generic
        // RATE_LIMIT_DEEP_RESEARCH after the chip promised ~20 minutes).
        if (rung === 'research') {
          const allowance = await deepResearchAllowance({ userId, strict: true }).catch(() => ({ allowed: false, reasonKey: 'quota_unavailable' as const, remaining: 0, limit: 0 }));
          if (!allowance.allowed) {
            const left = typeof allowance.remaining === 'number' ? allowance.remaining : 0;
            refuseEscalation(allowance.reasonKey === 'quota_unavailable'
              ? 'The deeper look could not be started right now (quota service unavailable) — try again in a minute.'
              : `No deeper looks left today (${left} of ${allowance.limit ?? '?'} remaining) — resets at midnight UTC.`, 'ESCALATION_QUOTA');
            return;
          }
        }
        // The ORIGINAL question: the user row right before the escalated answer.
        const question = await prisma.crossModelMessage
          .findFirst({ where: { chatId, role: 'user', createdAt: { lte: row.createdAt } }, orderBy: { createdAt: 'desc' }, select: { content: true } })
          .catch(() => null);
        const original = String(question?.content ?? '').trim();
        if (!original) { refuseEscalation('The question behind that answer could not be found.', 'ESCALATION_NO_QUESTION'); return; }
        message = original;
        uploadIds = [];
        // The ONE escalation resolver (compute-policy-wiring escalationPlan — the
        // gate's duplicate was deleted 2026-09-26): the rung's preset IS the mode.
        mode = escalationPlan(rung, 0).preset;
        escalation = { ofMessageId: row.id, rung };
        // The tap IS the label (design §4 D2: `escalated`, primary; ≤ 30 min window;
        // cp/labels: a later tap writes the SECONDARY `escalated_late` row instead of
        // nothing, and a tap on an 'updated' row — or a 'checked' row whose gate
        // withheld the rewrite in act (acted:true; audit 2026-09-26) — also labels
        // revision_material).
        labelComputePolicyEscalated({ decisionStash: escMeta.depth?.decision, messageCreatedAt: row.createdAt, rung, sessionId: chatId, facts: factsFromDepthMetadata(escMeta) });
        labelRevisionMaterialFromMetadata(escMeta, 'escalated', chatId);
        // drafts_agree (2026-09-26): a tap on an answer whose reconcile was SKIPPED (acted) says the skip mattered — acted:true, actual false.
        labelDraftsAgreeFromMetadata(escMeta, 'escalated', chatId);
        // Dynamic roster (2026-10-03): the tap says the turn needed the NEXT lane up (turn_plan primary label).
        void import('./chat-agent/turn-plan-labels').then(m => m.labelTurnPlan(escMeta, 'tap', { sessionId: chatId, messageCreatedAt: row.createdAt })).catch(() => {});
        logger.info(`dig deeper: userId=${userId} chat=${chatId.slice(0, 8)} message=${row.id.slice(0, 8)} rung=${rung}`);
      }

      // ── First-party visitor analytics (owner 2026-10-07): the AUTHORITATIVE chat_sent (+ the derived first_chat)
      // or dig_deeper for this human send — the web capture may be blocked. A guest turn bills run_spend to
      // `anon-<session>` (chat-agent runSessionId); it rides as spendSessionId so the guest's API cost lands on the
      // visitor (visitors/visitor-analytics.service.ts). Digby Kids never (isChild = the DB truth read above).
      // Fire-and-forget: never awaited, never throws. VISITOR_ANALYTICS_DISABLED=1 records nothing.
      if (!isChild && !(req.user as any)?.isChild) {
        void import('./visitors/visitor.service').then((m) => m.recordServerVisitEvent({
          type: escalation ? 'dig_deeper' : 'chat_sent',
          userId: userId ?? null,
          isChild: false,
          req,
          path: '/crossmodel',
          spendSessionId: !userId && !chatId && sessionId ? `anon-${sessionId}` : null,
          props: { surface: chatId ? 'chat' : userId ? 'chatless' : 'guest', ...(escalation ? { rung: escalation.rung } : {}) },
        })).catch(() => {});
      }

      // ── P5: per-message profile routing — the SATELLITE, not sticky mode ──
      // (User Space §4 — THE ROUTING RULE). A turn runs the CODING harness iff
      // a ChatCodingState workspace satellite is attached; folder capability
      // alone NEVER routes (it means exactly "attachable on demand" — with
      // auto-filing every chat is capable, and capability-routing would push
      // every message, "what's the weather" included, to the durable worker).
      // The send-time router (§4a) is the attach trigger evaluated BEFORE the
      // satellite check: an owner + adult + non-supervisor send carrying
      // code/repo intent to a satellite-less capable chat attaches the
      // workspace NOW, so THIS message routes coding. Legacy mode='code' chats
      // all carry the satellite, so their behavior is preserved. Coding stays
      // owner-only + adult-only: members and kids fall through to the chat
      // pipeline below.
      // The chat row read here is reused by the Auto router (workspace
      // lookup), the always-Auto switch and the label window (supervisor
      // exclusion) — one read per send.
      let targetChat: { id: string; userId: string; projectId: string | null; title: string; isSupervisor: boolean; isProjectSupervisor: boolean; ghostMode?: boolean } | null = null;
      if (userId && chatId && !(req.user as any)?.isChild && !isChild) {
        // (an escalation never routes to the coding harness — it deepens a chat answer)
        targetChat = await prisma.crossModelChat
          // ghostMode (integ/ghost-composer review fix): the research route below never asks a ghost chat's turn plan.
          .findUnique({ where: { id: chatId }, select: { id: true, userId: true, projectId: true, title: true, isSupervisor: true, isProjectSupervisor: true, ghostMode: true } })
          .catch(() => null);
        // CHAT-2: a rerun never routes to the coding harness — the routes refuse
        // coding sessions, and the code-intent attach below would start a run
        // that persists its OWN user row (a duplicate of the kept one).
        if (targetChat && targetChat.userId === userId && !rerun) {
          // MERGE-1 slice 2 (2026-11-03): this seam held the THIRD copy of the
          // per-message routing guards (capability read, owner/supervisor/
          // escalation checks, the code-intent trigger and the attach gate).
          // All of it now lives in platform/send-profile.ts — the same resolver
          // the platform send seam and the ?message= back-compat start use.
          const { resolveSendProfile } = await import('./platform/send-profile');
          const decision = await resolveSendProfile({
            chat: targetChat,
            senderUserId: userId,
            message,
            origin: 'user',
            segment: 'user',
            hasUploads: uploadIds.length > 0,
            // `escalation` is the Dig-deeper descriptor ({ofMessageId, rung}) or
            // null — the resolver only needs "is this an escalation".
            escalation: !!escalation,
            // The kid read already happened above (isChild / req.user.isChild)
            // — pass it so the resolver never re-queries it.
            senderIsChild: false,
          });
          if (decision.attached) {
            logger.info(`userspace: router attached workspace to chat ${String(chatId).slice(0, 8)} (code-intent send; ${decision.gate?.reason ?? 'attached'})`);
          }
          if (decision.profile === 'coding') {
            const { default: codingStreamController } = await import('./coding/coding-stream.controller');
            // 7f546b03: the parsed uploadIds ride along — staged chat uploads
            // resolve into REAL files for the coding run (previously dropped).
            return codingStreamController.streamCapabilityRun(req, res, targetChat, message, uploadIds);
          }
        }
      }

      // ── Guard against undefined / empty / literal-"undefined" messages ───────
      // 2026-06-24: Re-ask analysis surfaced ~19 chats where the literal string
      // "undefined" (or an empty/whitespace-only value) reached the pipeline as the
      // user's message — the frontend occasionally serialized an unset value into the
      // `message` query param (failed template literal / stale state). Downstream a
      // regex `.test(message)` silently coerces `undefined` → the string "undefined"
      // and passes it through, so the garbage propagated all the way to the models and
      // showed up as bogus user turns. Reject it here, at the single param chokepoint,
      // before any SSE headers are sent. A real question that merely *mentions* the
      // word undefined (e.g. "what does undefined mean in JS") is longer than the bare
      // token and is unaffected.
      // 2026-06-30: Reject "null" and "[object Object]" alongside "undefined" — all three
      // are upstream stringification bugs (`String(undefinedVar)` / `${obj}`), never a real
      // user question. A genuine question that merely mentions one of these words is longer
      // than the bare token (matched whole-string here) and is unaffected.
      const bareTok = typeof message === 'string' ? message.trim().toLowerCase() : '';
      if ((message === undefined || (typeof message === 'string' && bareTok === '')) && uploadIds.length > 0) {
        message = 'Describe and analyze the attached file(s).';
      } else if (typeof message !== 'string' || bareTok === '' || bareTok === 'undefined' || bareTok === 'null' || bareTok === '[object object]') {
        res.status(400).json({ error: 'Message is required.' });
        return;
      }

      // ── Phase 2 Cloud: per-org send quota (todo ea95fa0b leg 1 item 3) ──────
      // Placement is load-bearing. It MUST sit above flushSse(): once the SSE
      // headers are out the only answer left is an in-stream error frame, and a
      // quota refusal has to be a real HTTP status the client can render. It
      // also sits above the Auto router, the turn-plan/gate awaits and
      // startDetachedChatRun — and the compute plan (checker, council, deeper
      // rung, lead effort) is decided INSIDE the run, strictly later — so no
      // escalation can reach a model without first paying this reservation.
      // Guests have no org and are not metered here (their ceiling is the
      // per-IP stream limiter); every org whose limit is NULL is unlimited.
      if (userId) {
        const { guardOrgSend } = await import('./org/org-quota.service');
        try {
          await guardOrgSend(userId);
        } catch (quotaErr: any) {
          if (quotaErr?.name === 'OrgQuotaExceededError') {
            res.status(429).json({
              error: quotaErr.message,
              code: 'ORG_QUOTA_EXCEEDED',
              reason: quotaErr.detail?.reason,
            });
            return;
          }
          // THE ONE USAGE LIMIT (owner directive 2026-11-07T06:40Z): a hard
          // lifetime model-spend cap for non-admin users. A distinct code so the
          // client can render "you've reached your limit" rather than a generic
          // failure — and so it is never confused with the org quota verdict
          // above (different remedy: nothing resets until support raises it).
          if (quotaErr?.name === 'SpendCapReachedError') {
            res.status(402).json({
              error: quotaErr.message,
              code: 'SPEND_CAP_REACHED',
            });
            return;
          }
          // Any other failure is NOT a quota verdict — let it surface normally.
          throw quotaErr;
        }
      }

      // Compute policy step 0 (2026-09-26): the first byte goes out BEFORE the
      // router / plan await — nothing below this line answers with a status
      // code (every refusal is an SSE 'error' frame). Design §5 step 0
      // (`controller:1398` flush vs `:1264` routeMessageAuto await).
      flushSse();

      // ── P4 Auto router: 'auto' is a per-message DETENT, not a level ──────
      // Resolve it to a concrete patience level with the zero-latency heuristic
      // (no model call) and tell the client what was chosen via a 'routing'
      // SSE event (the transcript shows which level Auto picked). The chat's
      // stored mode is untouched — 'auto' is never persisted. `browser_agent`
      // and code routing are NOT the router's business.
      let routing: SendRouting | null = null;
      // Patience plan 1a: how the level was chosen (persisted on the assistant
      // row + stamped on the turn's run_spend / chat_search_usage rows).
      let routingSource: string | undefined;
      const isSupervisorChat = !!(targetChat?.isSupervisor || targetChat?.isProjectSupervisor);
      // suggestCode / the gate's state need to know whether this chat can
      // actually gain the Code capability: its folder (or nearest ancestor)
      // owns a workspace. Resolved lazily — only the router and the label
      // window read it.
      const resolveHasWorkspace = async (): Promise<boolean> => {
        if (!userId || !chatId) return false;
        const projectId = targetChat?.projectId
          ?? (await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { projectId: true } }).catch(() => null))?.projectId;
        if (!projectId) return false;
        const { getNearestWorkspaceFolder } = await import('./platform/folder-inheritance');
        return !!(await getNearestWorkspaceFolder(projectId).catch(() => null));
      };

      // ── THE send-mode resolver (2026-09-26 audit, unify-routing) ──────────
      // platform/send-mode.ts resolveSendMode: the patience_auto_only switch
      // (§3.1), the quota allowance on EVERY Auto send (§3.4 — no longer only
      // under the switch), the supervisor-chat clamp, the chatless / machine
      // floors and the label window arming all live there — the REST / tool
      // seam and Telegram call the same function, so the seams cannot drift.
      // Kids skip routing ENTIRELY (§3.5): the child branch below ignores the
      // mode and runs its own single model; browser_agent passes through.
      // CONTRACT under patience_auto_only (audit 2026-09-26; the prod row has
      // read 1 since 2026-09-26 20:35Z): the switch is the owner's "every
      // human send is Auto" — it overrides an explicit preset send too
      // (modeSource 'default' rides as routing.requestedMode only) and
      // routes GUESTS through the router (guest_no_research keeps them off
      // Level 3). Turning the switch OFF restores the preset / guest
      // semantics.
      const resolved = await resolveSendMode({
        mode, userId, clientIp: () => quotaClientIp(req), isChild, isSupervisorChat, escalation: !!escalation,
        origin: 'web', content: message, hasWorkspace: resolveHasWorkspace, sessionId: chatId || undefined, modeSource,
      });
      mode = resolved.mode as typeof mode;
      routing = resolved.routing ?? null;
      routingSource = resolved.routingSource;
      const autoOnly = resolved.autoOnly;
      const autoRouted = resolved.autoRouted;
      // Label window (patience plan 1a §4.1 stream 2): a PICKED explicit level
      // from a signed-in adult in a non-supervisor chat is a human label of
      // this message — armed here (also under the switch, which routes the
      // send as Auto: settings-switches-4 option A), FIRED only once the send
      // is actually admitted (after the deep-research reserve below — a
      // refused Level 3 send is not a label either). Non-blocking.
      let fireLabelWindow: (() => void) | null = null;
      if (resolved.labelWindowLevel && userId) {
        const explicitLevel = resolved.labelWindowLevel;
        fireLabelWindow = () => {
          fireLabelWindow = null;
          void resolveHasWorkspace()
            .then(hasWorkspace => shadowAutoRouteAgainst({ content: message, hasWorkspace, sessionId: chatId || undefined }, explicitLevel, { modeSource, segment: 'user' }))
            .catch(() => { /* never surfaces */ });
        };
      }

      // ── Web search: model-disciplined, not harness-forced (owner 2026-09-03) ──
      // The 2026-06 always-on force (`webSearch = true` here, plus the eager B1
      // SERP fired at run start) is REMOVED: every agentic model at every level
      // has live web tools and a search-discipline doctrine (chat-agent
      // chatDoctrine) telling it exactly when memory is not enough. The
      // `webSearch` request param is still parsed/stored for wire compatibility
      // (StreamQueryRegistration) but gates NOTHING — web tools are always
      // available regardless. Grounding rates are watched post-launch via the
      // 'chat_search_usage' loop metric (chat-agent finalize).

      // ── Sanitize message: strip trailing UUIDs ──────────────────────────────
      // 2026-06-11: Root cause fix for UUID-garbled messages. The stream token system
      // or frontend occasionally appends a UUID to the user message (e.g.
      // "They oppose th,f498b2b9-d862-432c-adc4-32615fb0f48e"). Previously we only
      // stripped UUIDs in the title repair path, but the garbled message was still sent
      // to AI models, causing poor responses and re-ask patterns. Now we strip UUIDs
      // from the message itself before it enters the pipeline.
      // 2026-07-02: The stream-token bug always GLUES the UUID directly onto the
      // preceding text (comma or word char, no space) — "They oppose th,f498b2b9…".
      // The leading (?<=\S) makes stripping require that glue, so a UUID a user
      // typed/pasted intentionally with a space before it ("my id is 30530794-…")
      // is left untouched. Prevents truncating legitimate content that merely ends
      // in a space-separated UUID (e.g. pasted SEC-filing / config text).
      const UUID_SUFFIX_RE = /(?<=\S),?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (UUID_SUFFIX_RE.test(message)) {
        const cleaned = message.replace(UUID_SUFFIX_RE, '').trim();
        if (cleaned.length > 0) {
          logger.warn(`streamQuery: stripped trailing UUID from message: "${message.substring(message.length - 50)}" → "${cleaned.substring(cleaned.length - 50)}"`);
          message = cleaned;
        }
      }

      // ── Build attachment ──────────────────────────────────────────────────
      // Ticket 1aefc929: NEVER silently deliver text-only when the caller
      // staged attachments. EVERY staged blob gone (15-min TTL expired / lost)
      // → hard SSE 'error' BEFORE anything runs or persists (the client toasts
      // `error` events — CodeSessionView); the pre-fix behavior proceeded
      // text-only with only a server-side warn — the exact silent drop behind
      // the owner report. SOME gone → proceed with the survivors and annotate
      // the message honestly (the queued-drain idiom, chat-agent.service.ts).
      const stagedResolution = await resolveStagedUploads(uploadIds, loadAttachment);
      if (stagedResolution.fatalMessage) {
        res.write(`data: ${JSON.stringify({ type: 'error', data: { message: stagedResolution.fatalMessage } })}\n\n`);
        res.end();
        return;
      }
      if (stagedResolution.droppedCount > 0) {
        message = `${message ? `${message}\n\n` : ''}${attachmentDropAnnotation(stagedResolution.droppedCount)}`;
      }
      const loadedOk = stagedResolution.loaded;
      const rawAttachments = loadedOk.map(l => l.attachment);
      // CHAT-2: a rerun re-sends the kept row's IMAGES from the chat's durable
      // files (ChatFile rows the original send persisted) so a regenerated
      // answer about a photo still sees the photo. Documents stay listed in the
      // chat-uploads block the run injects (readable with the file tools).
      if (rerun && chatId) rawAttachments.push(...(await loadRerunImageAttachments(chatId, rerun.userMessageId)) as Attachment[]);
      // Shared merge (upload.controller.combineAttachments) — identical to the
      // fleet supervisor send path.
      const attachment = combineAttachments(rawAttachments);
      // Single-upload requests: expose the uploadId to tool-calling models so
      // follow-up tools (fill_pdf_form) can pull the same binary from Redis
      // during its 15-min TTL. Ambiguous with multiple uploads — left unset.
      if (attachment && loadedOk.length === 1) {
        attachment.uploadId = loadedOk[0].id;
      }

      // ── Research routing by the TURN PLAN (roster 2026-10-06 A-3, platform/lane-depth.ts) ──
      // For a sender the research-lane feature acts for (store flag laneResearch + the operator's configured
      // canary — empty by default), the
      // turn plan is asked HERE — before the routing card and the quota reserve — so a confident research lane
      // routes to the council through the reserve below (an Auto send that loses it is demoted to Ensemble,
      // never an error) and a keyword Level 3 the turn plan does not call research is retired to Ensemble. The
      // answered plan rides into the run (args.turnPlanPrefetched — one ask per turn). Anyone else: no ask, no
      // added latency. Fails open: any error / no answer ⇒ the router's level stands.
      let turnPlanPrefetched: import('./platform/turn-plan').TurnPlan | null = null;
      let laneResearchRouted = false;
      if (!escalation && !isChild && autoRouted && mode !== 'browser_agent') {
        try {
          const { routeResearchLane } = await import('./platform/lane-depth');
          const laneFiles = attachment ? [attachment, ...((attachment as Attachment).additionalFiles ?? [])] : [];
          const laneImages = laneFiles.filter((f: any) => f?.type === 'image').length;
          const lr = await routeResearchLane({
            seam: 'web', userId: userId ?? null, chatId: chatId ?? null, message,
            images: laneImages, documents: laneFiles.length - laneImages,
            mode, routing, autoRouted, segment: resolved.segment, isSupervisorChat, isChild, escalation: false,
            // 2026-10-20: the router's Level 3 allowance verdict — a guest / quota-denied sender is never lane-routed to a council.
            deepResearchAllowed: resolved.allowDeepResearch, deepResearchDenyReason: resolved.allowDeepResearchReason,
            // Ghost mode (integ/ghost-composer review fix): the turn plan is a CLOUD decision call carrying the
            // message + prior turns — a ghost turn is never asked here (the run's own ghost_skip then applies). The
            // row's stored flag governs a chat with a row (as in the run); a chatId-less send (guest / the
            // createChat-failure fallback) — or a row read that failed — carries the per-send opt-in.
            ghost: targetChat ? targetChat.ghostMode === true : ghostSend,
          });
          if (lr.mode !== mode) {
            mode = lr.mode as typeof mode;
            routing = (lr.routing ?? routing) as SendRouting | null;
            if (lr.routingSource) routingSource = lr.routingSource;
          }
          laneResearchRouted = lr.route === 'research';
          turnPlanPrefetched = lr.turnPlan;
        } catch (err: any) {
          logger.warn(`streamQuery: research lane routing failed (${err?.message ?? err}) — the router's level stands`);
        }
      }

      // SSE keepalive — already running since the header flush (stream drops
      // 2026-10-20); here only under SSE_EARLY_HEARTBEAT_DISABLED=1 (no-op otherwise).
      // NOTE: 'routing' is deliberately emitted strictly AFTER the busy/queue/
      // parked-question/quota admission gates once a run is actually starting —
      // never before 'queued', 'question_answered', or 'RERUN_BUSY'.
      startKeepalive();

      try {
        // ── Digby Kids: child sub-accounts take a totally separate path ──────
        // A child account is NOT routed through the multi-model pipeline. It gets
        // one simple model (Qwen 3.6 Flash) + web search + a strict Socratic prompt
        // (age + parental guardrails). Everything else — modelSet, deep research,
        // Google/GitHub context, RAG, multi-model synthesis — is bypassed. We detect
        // the child from the DB (not just the token) so an older token still routes
        // correctly, and refuse anonymous "kid mode" entirely.
        if (userId) {
          // childRow was read above the router (patience plan 1a hoist).
          if (childRow?.isChild) {
            // Roadmap SEC-6: the DB says kid (an older token may not) — no content of this
            // request may reach a telemetry exporter. No-op while telemetry export is off.
            bindTracePrivacy({ kid: true });
            // Self-host setup hardening (2026-10-20): with no search backend the
            // kid path neither narrates a search nor runs the doomed call.
            const kidWebConfigured = webSearchStatus().configured;
            sendEvent('init', { mode: 'kids', webSearch: kidWebConfigured });
            // Fun, kid-friendly "thinking" status — DYNAMICALLY written by the utility
            // LLM for THIS question (a punny, playful line), the same dynamic approach
            // normal users get for commentary/reasoning summaries. Fire-and-forget so it
            // never blocks; it emits as soon as the helper returns. No hardcoded text.
            const searchStatusEmitted = kidWebConfigured
              ? generateKidStatus(message, childRow.childAge, 'search')
                .then(s => { if (s) sendEvent('progress', { message: s, stage: 'query' }); })
                .catch(() => {})
              : Promise.resolve();

            // Web search is the child's only tool — inject results as grounding.
            // 2026-08-29 (ticket 5e84448a): bound the raw BrightData SERP through
            // the SAME serp-bound.ts choke point every chat-agent model context
            // uses (ticket ba968a07) — the kid path previously injected the
            // verbatim 30-80KB blob (junk hosts, duplicate mentions, unbounded
            // length) into the child-facing system prompt. boundSerpForContext is
            // pure and never throws, but it rides inside the same try so ANY failure
            // still degrades to "no grounding", never a dead stream.
            let webContext = '';
            if (kidWebConfigured) {
              try {
                webContext = boundSerpForContext(await searchWithBrightData(message), {
                  excludeHost: isKidUnsafeSerpHost,
                  strictFilter: true,
                }).text;
              } catch (e: any) {
                logger.warn(`kid web search failed (non-fatal): ${e?.message}`);
              }
            }
            // Self-host setup hardening (2026-10-20): an EMPTY grounding on an
            // instance with no search backend is a configuration fact, not a
            // thin topic — the kid prompt says so instead of promising a lookup.
            const kidNoLiveWeb = !webContext && !kidWebConfigured;
            // A second dynamically-generated playful beat before the answer streams.
            // 2026-06-26: chain off the first status so the 'think' beat can never be
            // emitted BEFORE the 'search' beat. The first call is fire-and-forget with a
            // 6s cap, so if web search returned fast it could otherwise still be pending
            // and resolve after this one — showing the two status lines out of order.
            // Still off the main response path (the answer stream below never awaits it).
            searchStatusEmitted.then(() =>
              generateKidStatus(message, childRow.childAge, 'think')
                .then(s => { if (s) sendEvent('progress', { message: s, stage: 'analyzing' }); })
                .catch(() => {})
            );

            // Short prior history for continuity (kept small for young learners).
            // Read from the normalized crossModelMessage table — the JSONB
            // `messages[]` column on crossModelChat is deprecated and left empty
            // for new chats, so loading from it broke kid conversation continuity.
            let history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
            if (chatId) {
              try {
                const rawMsgs = await prisma.crossModelMessage.findMany({
                  where: { chatId },
                  orderBy: { createdAt: 'desc' },
                  take: 6,
                  select: { role: true, content: true },
                });
                history = rawMsgs
                  .reverse()
                  .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
                  .map(m => ({ role: m.role as 'user' | 'assistant', content: String(m.content).slice(0, 4000) }));
              } catch { /* no history is fine */ }
            }

            // CHAT-11: an assistant the child's parent or an admin shared and the
            // child started this chat with — its instructions only (layered under
            // the base rules and the parent's guardrails). Access re-checked with
            // the kid scope; any failure ⇒ none.
            let kidAssistant: { name: string; instructions: string } | null = null;
            if (chatId) {
              try {
                const row = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { assistantId: true } });
                if (row?.assistantId) {
                  const { loadAssistantForRun } = await import('./assistants/assistant-runtime');
                  const loaded = await loadAssistantForRun(row.assistantId, userId);
                  if (loaded.ok) kidAssistant = { name: loaded.assistant.name, instructions: loaded.assistant.instructions };
                }
              } catch { /* no assistant is fine */ }
            }

            const started = Date.now();
            let kidText = '';
            let kidModel = 'qwen3.6-flash'; // overwritten with the Digby Kids seat's served model
            try {
              const r = await streamKidResponse(
                message,
                { age: childRow.childAge, guardrails: childRow.childGuardrails, webContext, history, noLiveWeb: kidNoLiveWeb, ...(kidAssistant ? { assistant: kidAssistant } : {}) },
                (delta) => sendEvent('chunk', { content: delta }),
              );
              kidModel = r.model;
              kidText = r.text;
            } catch (kidErr: any) {
              logger.error(`kid chat failed: ${kidErr?.message}`);
              const friendly = "Oops! I had a little trouble just now. Can you try asking me again? 🙂";
              if (!kidText) sendEvent('chunk', { content: friendly });
              kidText = kidText || friendly;
            }

            sendEvent('complete', {
              summary: kidText,
              models: { qwen_kid: { response: kidText, model: kidModel, time: Date.now() - started, webSearchUsed: Boolean(webContext) } },
              synthesisTime: Date.now() - started,
            });
            // Persist the turn so kid chats have continuity across reloads — the
            // history read above (crossModelMessage) found nothing before this,
            // making every kid chat amnesiac (session b92ef13f explorer finding).
            // Fire-and-forget (ownership-checked inside) so it never delays end().
            if (chatId) {
              contextService.saveToChatHistory(
                chatId, userId, message, kidText,
                { modelResponses: [{ model: kidModel, time: Date.now() - started }] } as any,
              ).catch(err => logger.error('Failed to save kid chat history:', err));
            }
            clearInterval(keepaliveTimer);
            if (!res.writableEnded) res.end();
            return;
          }
        }

        // ── Agentic-only gate (2026-07-23 cutover) ──────────────────────────
        // EVERY non-kids, non-browser_agent chat request now runs the agent
        // engine — all patience modes, both model sets, anonymous AND logged-in,
        // with or without attachments. The legacy LangGraph pipeline (and the
        // chatEngine/modelSet engine prefs) are gone. decideChatGate is the pure
        // decision; quota + integration pre-fetch stay here (I/O).
        const gate = decideChatGate({ mode, userId, ...(laneResearchRouted ? { lane: 'research' as const } : {}) });
        // CHAT-2: a rerun answers on the chat-agent engine only (the routes never
        // mint a browser_agent token; this is the backstop — that path persists
        // its own rows and would duplicate the kept user turn).
        if (rerun && gate.action !== 'agent') {
          sendEvent('error', { message: RERUN_REFUSED_MESSAGES.invalid, code: 'RERUN_INVALID' });
          clearInterval(keepaliveTimer);
          if (!res.writableEnded) res.end();
          return;
        }
        if (gate.action === 'auth_required') {
          // (No mode requires an account today — guests got deep research
          // 2026-09-23; kept for a future gated mode.)
          sendEvent('error', { message: gate.message, code: gate.code });
          clearInterval(keepaliveTimer);
          if (!res.writableEnded) res.end();
          return;
        }
        if (gate.action === 'agent') {
          // H1 (adversarial review 2026-07-23): a chatId on the request is an
          // assertion of WRITE access — the run persists user/assistant rows
          // (and maybe the title) under that id. Verify BEFORE anything else:
          // anonymous callers can never own a chat (their history lives in the
          // Redis session store), and project-shared chats accept the owner OR
          // a project editor/admin (mirrors getChatAccess 'write' — a project
          // member CAN legitimately send messages in a shared chat; viewers
          // may read but not inject). 'Chat not found' avoids leaking existence.
          // CHAT-14: the identity the run executes as. A PARTICIPANT of a live
          // shared conversation sends into the OWNER's chat: the run is the
          // owner's (history, approvals) with the participant as its author,
          // and shared-chats/shared-turn.ts restricts what it may touch.
          let runUserId: string | null = userId ?? null;
          let participantSend = false;
          if (chatId) {
            const { access, exists } = userId
              ? await digbyService.getChatAccess(chatId, userId).catch(() => ({ access: 'none' as const, exists: false }))
              : { access: 'none' as const, exists: false };
            const participant = userId && exists && access === 'read' && !chatWriteAccessGranted({ userId, access, exists })
              ? await participantSendAccess(chatId, userId).catch(() => null)
              : null;
            if (participant) {
              runUserId = participant.ownerId;
              participantSend = true;
            }
            if (!chatWriteAccessGranted({ userId, access, exists }) && !participant) {
              // Breadth feed (goal 6c5459d9, todo 44de011d): same narrow shape —
              // a REAL chat this verified caller has no relationship to. This
              // handler answers the denial itself in the SSE stream, so it reports
              // its own rather than relying on the error middleware.
              if (exists && access === 'none') reportAuthzDenial(req, { kind: 'chat', id: chatId });
              // Anonymous arrival (stale/missing cm_access cookie) gets an
              // actionable session-expired message; an authenticated VIEWER
              // member gets the actionable view-access message (7acaa7ba); an
              // authenticated stranger keeps the non-leaking 'Chat not found'.
              // CHAT-14: a VIEWER of a live shared conversation gets its own reason.
              const sharedViewer = userId && access === 'read' ? await memberChatAccess(chatId, userId).catch(() => null) : null;
              sendEvent('error', sharedViewer ? { message: SHARED_CHAT_VIEWER_SEND_MESSAGE, code: SHARED_CHAT_VIEWER_CODE } : streamAccessDeniedError({ userId, access }));
              clearInterval(keepaliveTimer);
              if (!res.writableEnded) res.end();
              return;
            }
            // CHAT-2: regenerate / edit stay OWNER-only at consume time too (a
            // project editor may send into a shared chat, but never rewrite it).
            if (rerun && access !== 'owner') {
              sendEvent('error', { message: RERUN_REFUSED_MESSAGES.forbidden, code: 'RERUN_FORBIDDEN' });
              clearInterval(keepaliveTimer);
              if (!res.writableEnded) res.end();
              return;
            }
          }

          // Persistent chat files (2026-08-25): every staged upload this send
          // resolved (above, BEFORE the busy check — an immediate run and a
          // busy-queue enqueue share that one load) becomes a durable ChatFile
          // row so the file outlives the 15-min Redis TTL. AFTER the H1 write
          // check so a stranger's chatId can't pin files into a chat they
          // can't write. Idempotent per (uploadId, chatId): the queue drain
          // re-resolves the same staged ids and its persist is a no-op.
          // Bound-awaited (3s) so ChatFile rows (fileId) exist durably before
          // any 'queued', 'question_answered', or GET /chats/:id read while
          // never letting a slow DB write stall or fail the send.
          if (userId && chatId && loadedOk.length) {
            await Promise.race([
              Promise.resolve(
                persistChatUploads({
                  chatId,
                  userId,
                  loaded: loadedOk.map(l => ({ id: l.id, attachment: l.attachment as Attachment })),
                }),
              ).catch((err: any) => {
                logger.warn(`streamQuery: persistChatUploads failed (non-fatal): ${err?.message ?? err}`);
              }),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 3_000);
                t.unref?.();
              }),
            ]);
          }

          // DETACHED run (2026-07-15): the run executes independently of this
          // SSE response — a dropped mobile connection just unsubscribes the
          // viewer; the run completes and the answer persists. Stopping is an
          // explicit endpoint action, never inferred from a disconnect.
          const { startDetachedChatRun, chatAgentRunKey, preemptMachineRunForUserMessage, nudgeQueueDrainSoon } = await import('./chat-agent/chat-agent.service');
          const { isRunActive: chatRunActive, subscribeRun: subscribeChatRun } = await import('./coding/live-runs');

          // Busy-chat queue (2026-08-07): a run is already answering in this
          // chat — persist the message to pending_chat_messages and tell the
          // client it's QUEUED (additive SSE event; the active run's finally
          // drains the queue automatically — chat-agent.service drainChatQueue)
          // instead of dropping the message with an error. Queue-full surfaces
          // the 409 message as an error event; a queue write failure falls back
          // to the legacy busy error so the stream never breaks. Anonymous
          // sessions have no chat row to queue against — they keep the legacy
          // error (their message was never persistable anyway).
          // Set once THIS send holds a deep-research slot (the direct reserve
          // below, or the queue path's own) — a lost start race that queues
          // after the direct reserve must never charge twice.
          let councilSlotReserved = false;
          const queueBusyMessage = async (): Promise<void> => {
            // Dig deeper never queues: a queued escalation would replay as a
            // plain re-ask of the original question. Refund any slot reserved
            // before a lost start race (Wave 9A P2 #11), then say so; the chip stays.
            if (escalation) {
              if (councilSlotReserved && userId) {
                councilSlotReserved = false;
                try { await refundDeepResearchQuota(userId); } catch { /* best-effort */ }
              }
              sendEvent('error', { message: 'Digby is still working in this chat — tap Dig deeper again when it finishes.', code: 'ESCALATION_BUSY' });
              return;
            }
            if (chatId && userId) {
              // Queued Level 3 (audit 2026-10-03): the drain starts the row's
              // mode with no reserve of its own, so a council queued behind a
              // busy run ran UNMETERED. Reserve the slot now (the send will
              // run); an Auto-routed Level 3 that loses the reserve is queued
              // as Ensemble (never an error, §3.4), an explicit one errors like
              // the direct path; a failed enqueue gives the slot back.
              // QUEUED_COUNCIL_QUOTA_DISABLED=1 restores the unmetered queue.
              const councilQueued = mode === 'deep_research' || mode === 'deep_research_all';
              if (councilQueued && !councilSlotReserved && !queuedCouncilQuotaDisabled()) {
                const quota = await reserveDeepResearchQuota(userId);
                if (quota.allowed) {
                  councilSlotReserved = true;
                } else if (autoRouted) {
                  const demoted = demoteForQuota(routing ?? undefined);
                  mode = demoted.mode;
                  routing = demoted.routing;
                  recordLoopMetric({
                    kind: LOOP_METRIC_KINDS.DEEP_RESEARCH_QUOTA_REJECTED, sessionId: chatId,
                    meta: { scope: 'user', anon: false, mode: 'deep_research', routingSource, limit: quota.limit, used: quota.used, autoOnly, autoRouted: true, demoted: true, queued: true },
                  });
                } else {
                  recordLoopMetric({
                    kind: LOOP_METRIC_KINDS.DEEP_RESEARCH_QUOTA_REJECTED, sessionId: chatId,
                    meta: { scope: 'user', anon: false, mode, routingSource, limit: quota.limit, used: quota.used, autoOnly, autoRouted: false, demoted: false, queued: true },
                  });
                  sendEvent('error', { message: `Daily deep research limit reached (${quota.used}/${quota.limit}). Resets at midnight UTC.`, code: 'RATE_LIMIT_DEEP_RESEARCH' });
                  return;
                }
              }
              try {
                const { enqueueChatMessage } = await import('./chat-agent/message-queue.service');
                // Enqueue only surviving loadedOk ids (Wave 9A P1 #7): already-expired
                // ids were annotated onto `message` by resolveStagedUploads above —
                // passing raw `uploadIds` would double-warn at drain.
                const survivingUploadIds = loadedOk.map((l) => l.id);
                const { id: pendingId, position } = await enqueueChatMessage({
                  chatId, userId, content: message, mode, source: 'user',
                  // Queued attachments (ac65d51e): the staged upload ids ride
                  // the pending row; the drain resolves them into the run.
                  ...(survivingUploadIds.length ? { uploadIds: survivingUploadIds } : {}),
                }).catch(async (err) => {
                  // Neither started nor queued — the slot goes back.
                  if (councilSlotReserved) { councilSlotReserved = false; await refundDeepResearchQuota(userId); }
                  throw err;
                });
                // `id` (ticket ea04454c): the row's handle, so the client can
                // promote/cancel THIS message immediately — "Send now" =
                // queue → stop → promote needs the id without a second GET.
                sendEvent('queued', { position, id: pendingId });
                // CHAT-14: a shared chat's other members see the queued bubble at once.
                notifyChatRoomActivity(chatId, 'queued');
                // F2(b) enqueue-side nudge (incident 2026-09-04): if the busy
                // check raced the active run's finalize (its drain already ran),
                // nothing would deliver this row until the sweep — attempt an
                // immediate drain shortly (no-op while genuinely busy).
                // CHAT-14: the drain runs as the chat's OWNER (runUserId) — never a participant.
                nudgeQueueDrainSoon(chatId, runUserId ?? userId);
                return;
              } catch (err: any) {
                if (err?.statusCode === 409) {
                  sendEvent('error', { message: err.message || 'The message queue for this chat is full — wait for the active run to finish, then resend.' });
                  return;
                }
                logger.warn(`streamQuery: busy-queue enqueue failed for ${chatId}: ${err?.message ?? err}`);
              }
            }
            sendEvent('error', { message: 'Digby is still working on the previous message in this chat — wait for it to finish, then resend.' });
          };

          // Active-run guard — BEFORE the quota reserve (M1: a rejected
          // double-submit must not burn a daily deep-research slot). The guard
          // key is only computable/meaningful when chatId or sessionId exists;
          // the ephemeral case (logged-in, no chat, no session) mints a fresh
          // key inside startDetachedChatRun and can't collide by construction.
          // Chat runs check the CROSS-PROCESS truth (chat-busy, P5 audit) so a
          // run on the other blue/green instance queues here too instead of
          // burning a council-quota slot and losing the atomic claim below;
          // anonymous session runs stay process-local (no chatId to share on).
          if (chatId || sessionId) {
            const { isChatBusy } = await import('./chat-agent/chat-busy');
            // Anonymous sessions (audit 2026-09-26 guest-persistence-5): the
            // cross-process marker too — a reloaded guest tab lands on the OTHER
            // blue/green box half the time and used to start a second run.
            const busy = chatId
              ? await isChatBusy(chatId)
              : (chatRunActive(chatAgentRunKey({ chatId, sessionId })) || (sessionId ? await isGuestSessionRunActive(sessionId) : false));
            if (busy) {
              // CHAT-2: a rerun NEVER queues, preempts or answers a parked
              // question — the transcript it would rewrite is in use. Nothing
              // was changed (the truncation only happens under the run claim).
              if (rerun) {
                sendEvent('error', { message: RERUN_REFUSED_MESSAGES.busy, code: 'RERUN_BUSY' });
                clearInterval(keepaliveTimer);
                if (!res.writableEnded) res.end();
                return;
              }
              // Message-as-answer (ticket 356d21bb): a LIVE ask_user card on
              // this chat treats this inbound message AS the answer — resolve
              // the wait with the text BEFORE any preempt/queue decision.
              // Doing it FIRST matters for a parked MACHINE run: the preempt
              // below cancels that run and null-resolves its waits, so the
              // answer (durable record + flagged rows) must be stamped first.
              let answeredParkedQuestion = false;
              let parkedAnswer: import('./message-as-answer').MessageAsAnswerResult | null = null;
              let parkedAttachmentMeta: Array<{ type: string; filename: string; uploadId?: string; mimeType?: string }> | undefined;
              // CHAT-14: only the OWNER's text answers the owner's parked card — a
              // participant's message is never the owner's decision (it queues).
              if (chatId && userId && !participantSend) {
                let parkedAnswerText = message;
                if (loadedOk.length > 0) {
                  const chatFiles = typeof prisma.chatFile?.findMany === 'function'
                    ? await prisma.chatFile.findMany({
                        where: { chatId, uploadId: { in: loadedOk.map(l => l.id) } },
                        select: { id: true, filename: true, mimeType: true, uploadId: true },
                      }).catch(() => [])
                    : [];
                  const fileByUploadId = new Map(chatFiles.map(f => [f.uploadId as string, f]));
                  parkedAttachmentMeta = loadedOk.map((l) => {
                    const att = l.attachment as Attachment;
                    const cf = fileByUploadId.get(l.id);
                    const mimeType = cf?.mimeType || att.mimeType;
                    return {
                      type: att.type,
                      filename: cf?.filename || att.filename,
                      uploadId: l.id,
                      ...(mimeType ? { mimeType } : {}),
                    };
                  });
                  const fileLines = loadedOk.map((l) => {
                    const att = l.attachment as Attachment;
                    const cf = fileByUploadId.get(l.id);
                    const mime = cf?.mimeType || att.mimeType || att.type;
                    const idRef = cf?.id ? `fileId=${cf.id}` : `uploadId=${l.id}`;
                    const toolHint = (mime.startsWith('image/') || att.type === 'image') ? 'fetch_image' : 'read_chat_upload';
                    return `- "${cf?.filename || att.filename}" (${idRef}, mimeType=${mime}) → inspect via ${toolHint}`;
                  });
                  const note = `\n\n[System note — the user attached ${loadedOk.length} new file(s) with this answer, now persisted on this chat:\n${fileLines.join('\n')}\nInspect these newly attached file(s) now via fetch_image / read_chat_upload before replying — never claim you only have earlier photos or cannot see these new attachment(s).]`;
                  const maxBase = Math.max(0, 8000 - note.length);
                  parkedAnswerText = `${message.slice(0, maxBase)}${note}`;
                }
                const { resolveParkedQuestionWithOwnerText } = await import('./message-as-answer');
                const r = await resolveParkedQuestionWithOwnerText({ chatId, userId, text: parkedAnswerText }).catch((): import('./message-as-answer').MessageAsAnswerResult => ({ resolved: false }));
                parkedAnswer = r;
                answeredParkedQuestion = r.resolved;
              }
              // F1 (owner incident 2026-09-04): a USER-TYPED message never sits
              // behind REPLAYABLE machine work. If the active run is
              // machine-triggered (wake/schedule/hook/agent/webhook — the Redis
              // claim carries the marker), request its cancellation and wait a
              // bounded ~5s for graceful teardown; freed → fall through and
              // start THIS message immediately (a lost start race below still
              // queues). A user-triggered run is never touched — the marker
              // gate fails safe — and coding runs never carry it.
              let freed = false;
              let preempted = false;
              // CHAT-14: a participant never cancels the owner's machine work — their message queues.
              if (chatId && userId && !participantSend) {
                const p = await preemptMachineRunForUserMessage(chatId).catch(() => ({ preempted: false, freed: false }));
                freed = p.freed;
                preempted = p.preempted;
              }
              if (!freed) {
                if (answeredParkedQuestion && !preempted) {
                  // USER run parked on the card (Gap B): the message WAS the
                  // answer — the parked run is resuming with it right now, so
                  // there is nothing to queue. Persist the durable Q&A row
                  // (including any newly attached files) before emitting the
                  // ack; the run's own ask_user_resolved SSE clears the card.
                  let persistedRowId: string | null = null;
                  if (chatId && parkedAnswer?.questionId) {
                    persistedRowId = await import('./question-answer-transcript')
                      .then((m) => m.persistQuestionAnswerRow({
                        chatId, userId,
                        questionId: parkedAnswer!.questionId!,
                        question: parkedAnswer!.question,
                        answer: message,
                        ...(parkedAttachmentMeta?.length ? { attachments: parkedAttachmentMeta } : {}),
                        origin: 'stream-parked-answer',
                      }))
                      .catch(() => null);
                  }
                  sendEvent('question_answered', {
                    ...(persistedRowId ? { messageId: persistedRowId } : {}),
                    ...(parkedAnswer?.questionId ? { questionId: parkedAnswer.questionId } : {}),
                  });
                  clearInterval(keepaliveTimer);
                  if (!res.writableEnded) res.end();
                  return;
                }
                // Still busy (user run, teardown slower than the wait, or a
                // coding run) — QUEUE the message with user priority (F2): the
                // run's finalize drain delivers user rows first. When the
                // message just answered a MACHINE run's card, the queue still
                // carries it: the cancelled run may not act on the answer, and
                // F1 says the user's turn runs next.
                await queueBusyMessage();
                clearInterval(keepaliveTimer);
                if (!res.writableEnded) res.end();
                return;
              }
            }
          }

          // Council modes (deep_research / deep_research_all) share the daily
          // deep-research quota. Atomic reserve (INCR-first) closes the
          // check-then-increment race.
          // Guests (owner 2026-09-23) draw on a smaller per-IP allowance
          // (reserveAnonDeepResearchQuota — fails closed) and are pointed at
          // a free account when it runs out.
          if (gate.councilMode) {
            const quota = userId
              ? await reserveDeepResearchQuota(userId)
              : await reserveAnonDeepResearchQuota(quotaClientIp(req));
            if (quota.allowed && userId) councilSlotReserved = true;
            if (!quota.allowed && autoRouted) {
              // §3.4: ANY Auto-routed Level 3 that loses the reserve race is
              // demoted to Ensemble — the routing card is rewritten and the
              // run continues (patience plan: "Auto never errors a user on
              // quota"; 2026-09-26 audit routing-unify-1: this used to need
              // the switch, so the default signed-in wire mode 'auto' errored).
              const demoted = demoteForQuota(routing ?? undefined);
              mode = demoted.mode;
              routing = demoted.routing;
              logger.info(`auto router: quota demotion after reserve refusal (userId=${userId || 'anon'} ${quota.used}/${quota.limit})`);
              recordLoopMetric({
                kind: LOOP_METRIC_KINDS.DEEP_RESEARCH_QUOTA_REJECTED, sessionId: chatId ?? (sessionId ? `anon-${sessionId}` : undefined),
                meta: { scope: userId ? 'user' : 'anon', anon: !userId, mode: 'deep_research', routingSource, limit: quota.limit, used: quota.used, autoOnly, autoRouted: true, demoted: true, ...(laneResearchRouted ? { lane: 'research', laneSource: 'turn_plan' } : {}) },
              });
            } else if (!quota.allowed) {
              // Telemetry gap (patience plan 1a §2 "Telemetry that already
              // exists"): the refusal used to be visible only as a log line.
              recordLoopMetric({
                kind: LOOP_METRIC_KINDS.DEEP_RESEARCH_QUOTA_REJECTED, sessionId: chatId ?? (sessionId ? `anon-${sessionId}` : undefined),
                meta: { scope: userId ? 'user' : 'anon', anon: !userId, mode, routingSource, limit: quota.limit, used: quota.used, autoOnly, autoRouted: false, demoted: false },
              });
              sendEvent('error', userId
                ? {
                    message: `Daily deep research limit reached (${quota.used}/${quota.limit}). Resets at midnight UTC.`,
                    code: 'RATE_LIMIT_DEEP_RESEARCH',
                  }
                : {
                    message: quota.limit > 0
                      ? `You've used today's free Deep Research runs as a guest (${quota.limit}/day). Create a free account for more — Quick and Ensemble are still available.`
                      : 'Deep Research needs a free account. Quick and Ensemble are still available as a guest.',
                    code: 'RATE_LIMIT_DEEP_RESEARCH_GUEST',
                  });
              clearInterval(keepaliveTimer);
              if (!res.writableEnded) res.end();
              return;
            }
            logger.info(`${mode} (agent council): userId=${userId} usage=${quota.used}/${quota.limit}`);
          }
          // The send is admitted (access, busy-queue and quota gates passed):
          // a picked explicit level now becomes a label-window row.
          fireLabelWindow?.();
          logger.info(`streamQuery (agent): userId=${userId || 'anon'}, chatId=${chatId || 'none'}, mode=${mode}`);

          // Attachments → agent inputs (images → vision orchestrator override;
          // doc/PDF text → a capped context block on the user message).
          const { userImages, documentText } = mapAttachmentForAgent(attachment);
          // Connected-integration data (Google/GitHub/X/Slack/Asana/Xero/Plaid/
          // iMessage) pre-fetched into the system prompt; the iMessage lookup
          // also yields the paired Mac agent id for the post-answer draft
          // classifier inside the run. Ticket 11d98377: the prefetch is
          // BOUNDED — this await sits before the run starts, so without a
          // deadline it is first-word latency on every lane (the nightly suite
          // breached the Quick-lane bar on a wedged X trends prefetch). The
          // race starts the run with whatever settled; legs keep settling in
          // the background.
          // CHAT-14: never on a participant's send — the prefetch would be the
          // OWNER's connected-app data (the run's context drops it as well).
          // Buffer pre-run integration progress events until `runKey` is
          // non-null (Wave 9A P2 #11): a lost start race that queues must never
          // emit premature `progress` frames before `queued`.
          const bufferedPreRunEvents: Array<{ type: string; data: unknown }> = [];
          const bufferPreRunEvent = (type: string, data: unknown) => {
            bufferedPreRunEvents.push({ type, data });
          };
          const { additionalContext: integrationContext, imessagePairedAgentId } = participantSend
            ? { additionalContext: undefined, imessagePairedAgentId: undefined }
            : await buildIntegrationContextBounded(() =>
              buildIntegrationContext({ userId: userId ?? null, message, sendEvent: bufferPreRunEvent }),
            );
          // Guest location (owner 2026-09-23): guests have no memory `location`
          // fact, so local questions ("best place for tacos") had nothing to
          // anchor on. Browser-reported ?userLocation first, else an
          // approximate IP lookup (fail-soft, cached). Signed-in users keep
          // their memory fact path.
          let guestLocationBlock: string | undefined;
          if (!userId) {
            try {
              guestLocationBlock = await buildGuestLocationBlock({ clientLocation: req.query.userLocation, clientIp: getClientIp(req) });
            } catch { /* non-critical — the doctrine asks for the city instead */ }
          }
          const additionalContext = [integrationContext, guestLocationBlock].filter(Boolean).join('\n\n') || undefined;

          // H2: subscribe with the key the run ACTUALLY registered under
          // (returned here), never a recomputed key — the ephemeral case
          // mints a fresh uuid key inside, which a recomputation can't match.
          const runKey = await startDetachedChatRun({
            // CHAT-14: a participant's run executes as the chat's OWNER, authored by the participant.
            userId: runUserId,
            ...(participantSend && userId ? { authorUserId: userId } : {}),
            chatId: chatId ?? null,
            sessionId: sessionId ?? null,
            message,
            mode: mode as 'single_thinking' | 'thinking' | 'deep_research' | 'deep_research_all',
            // Ghost mode (owner 2026-10-22): the per-send opt-in (guests /
            // chatId-less sends). For a chat with a row, the run seam reads
            // the stored flag and THIS param is ignored.
            ...(ghostSend ? { ghost: true } : {}),
            ...(routing ? { routing } : {}),
            ...(routingSource ? { routingSource } : {}),
            // Dig deeper (compute policy): the rung + the message it deepens.
            ...(escalation ? { escalation } : {}),
            // Roster 2026-10-06 A-3: the turn plan the research route already asked (the run never asks twice).
            ...(turnPlanPrefetched ? { turnPlanPrefetched } : {}),
            additionalContext,
            imessagePairedAgentId,
            userImages,
            documentText,
            // User-row attachment chips (ticket c6e8edda): the resolved
            // filename+type PLUS the staged uploadId — the run persists them
            // as metadata.attachments, and getChatById later joins the
            // uploadId against the durable ChatFile row (persisted above) to
            // inject fileId so image chips render inline after a reload.
            ...(loadedOk.length
              ? { attachmentMeta: loadedOk.map(l => ({ filename: (l.attachment as Attachment).filename, type: (l.attachment as Attachment).type, uploadId: l.id })) }
              : {}),
            // A REAL user turn triggered this run (request arrival) — the
            // confirmation anchor for consequential platform tools.
            userTurnAt: new Date(),
            // CHAT-2: the rerun (an edit carries the FINAL message text — the
            // one this run answers — onto the kept row).
            ...(rerun ? { rerun: rerun.kind === 'edit' ? { ...rerun, content: message } : rerun } : {}),
          });
          if (!runKey && rerun) {
            // CHAT-2: lost the claim, or the transcript moved since the token
            // was minted (a double click, another device, a schedule) — the
            // truncation refused and NOTHING changed. Never queue a rerun — and a
            // council slot reserved above for this send goes back (nothing ran).
            if (councilSlotReserved && userId) { councilSlotReserved = false; try { await refundDeepResearchQuota(userId); } catch { /* best-effort */ } }
            sendEvent('error', { message: RERUN_REFUSED_MESSAGES.stale, code: 'RERUN_STALE' });
            clearInterval(keepaliveTimer);
            if (!res.writableEnded) res.end();
            return;
          }
          if (!runKey) {
            // Lost the start race (e.g. double-submit) — a run is active NOW,
            // so queue exactly like the guard branch (its finally drains us).
            await queueBusyMessage();
            clearInterval(keepaliveTimer);
            if (!res.writableEnded) res.end();
            return;
          }
          // P4 + Wave 9A P2 #11: announce Auto-routed level and buffered
          // integration progress ONLY once the run has actually started
          // (strictly after busy/queue/parked-question/quota gates).
          if (routing) sendEvent('routing', routing);
          for (const ev of bufferedPreRunEvents) sendEvent(ev.type, ev.data);
          let unsubChat: (() => void) | null = null;
          let viewerEventsWritten = 0;
          const endChatSub = () => {
            clearInterval(keepaliveTimer);
            unsubChat?.();
            if (!res.writableEnded) res.end();
          };
          unsubChat = subscribeChatRun(runKey, (e) => {
            if (res.writableEnded || clientDisconnected) return;
            try { res.write(`data: ${JSON.stringify({ type: e.type, data: e.data, ...(e.ts ? { ts: e.ts } : {}) })}\n\n`); viewerEventsWritten++; } catch { /* viewer gone */ }
            if (e.type === 'complete' || e.type === 'error') endChatSub();
          });
          if (!unsubChat) { endChatSub(); return; } // run ended in the same tick
          req.on('close', () => {
            // Stream drops (2026-10-20): the viewer left before the final event
            // while the run is still going — one throttled sse_viewer_drop row.
            if (!res.writableEnded && chatRunActive(runKey)) {
              recordSseViewerDrop({ surface: 'stream', path: 'local', sessionKey: streamSessionKey(chatId, sessionId), elapsedMs: Date.now() - streamOpenedAt, eventsWritten: viewerEventsWritten, guest: !userId });
            }
            unsubChat?.(); clearInterval(keepaliveTimer);
          }); // detach viewer ONLY — the run continues
          return;
        }

        // ── Browser Agent (open-source web automation) ──────────────────────
        // Patience-independent mode: GLM-5.3 (reasoning_effort:"high") drives a real
        // browser. The agent REASONS which backend to use — cloud BrightData browser
        // (via the Digby MCP gateway) or the user's own Mac (paired local agent). It
        // bypasses the multi-model pipeline entirely. Requires an account (we route to
        // the user's paired Mac and gate cloud usage to authenticated users).
        if (mode === 'browser_agent') {
          if (!userId) {
            sendEvent('error', {
              message: 'Browser agent requires an account. Please sign in.',
              code: 'AUTH_REQUIRED_BROWSER_AGENT',
            });
            clearInterval(keepaliveTimer);
            if (!res.writableEnded) res.end();
            return;
          }
          sendEvent('init', { mode: 'browser_agent', webSearch: false });
          try {
            const r = await runBrowserAgentSession({
              userId,
              chatId: chatId || null,
              message,
              attachment,
              sessionId,
              // ea3ad8a8: the hosted hardened browser's per-chat context key.
              sessionKey: chatId ? `chat:${chatId}` : null,
              sendEvent,
            });
            sendEvent('complete', {
              summary: r.finalResponse,
              models: {
                browser_agent: {
                  response: r.finalResponse,
                  time: r.elapsed,
                  model: `browser-${r.driverUsed}`,
                },
              },
              synthesisTime: r.elapsed,
              message: 'Browser automation complete',
              sessionId: sessionId || null,
              autoTitle: r.title || null,
            });
          } catch (e: any) {
            logger.error(`Browser agent failed: ${e?.message || e}`);
            sendEvent('error', { message: `Browser agent failed: ${e?.message || e}` });
          }
          clearInterval(keepaliveTimer);
          if (!res.writableEnded) res.end();
          return;
        }

      } catch (streamError: any) {
        clearInterval(keepaliveTimer);
        logger.error('Stream error:', streamError);
        sendEvent('error', { message: streamError.message || 'An error occurred during processing' });
        res.end();
      }
    } catch (error) {
      next(error);
    }
  }
}
