/**
 * DigbyController — live agent runs (active-run probe, guest session state + stream, attach / stream / stop)
 * and the busy-chat queue controls. Split out of digby.controller.ts (SEC-10, 2026-11-20; a pure move);
 * mixed onto DigbyController there.
 */

import { Request, Response } from 'express';
import digbyService from './digby.service';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { resolveViewModeForRequest } from './view/view-mode';
import { wrapSseResponse } from './view/minimal-sse';
import contextService from './context.service';
import { isGuestSessionRunActive } from './chat-agent/guest-session-run';
import {
  guestStreamAttachDisabled, recordSseViewerDrop, recordSseReattach, streamSessionKey,
} from './chat-agent/stream-drops';
import { reportAuthzDenial } from '../../middleware/authz-denial-signal';
import prisma from '../../config/database';
import { chatReadAccessGranted } from './chat-agent/chat-gate';
// CHAT-14: live shared conversations — participant sends, the member stream cut-off, the room hints.
import { memberChatAccess } from './shared-chats/chat-members.service';
import { registerMemberConnection } from './shared-chats/chat-room';
// Compute policy (2026-09-26, branch cp/harness): DIG DEEPER (escalationOf →
// the next rung on a persisted assistant message), the DepthBudget refusal of
// the next rung, the early SSE header flush switch and the UX beacon endpoint.
import { attachGuestStateChips } from './chat-agent/compute-policy-wiring';
import { GUEST_SESSION_ID_RE, elapsedSince } from './digby-controller.shared';

// ── Stream Query Pre-registration ─────────────────────────────────────────────
// Used when message is too large to fit safely in a GET URL query string (>~1.5KB).
// POST /stream/register stores the full params and returns a streamToken UUID;
// GET /stream consumes them by token (single-use). Redis-backed (see
// stream-registration.ts) — the register POST and the EventSource GET land on
// DIFFERENT web instances behind the ALB, so this state must never live in
// module memory (2026-08-16 prod 410 class).

// ── News Headlines — delegated to news.service.ts ────────────────────────────
// The news.service.ts module handles Redis caching + background pre-fetch scheduler.
// We import lazily inside the handler to avoid circular-dependency issues at startup.

// ── Busy-chat queue controls: shared auth/ownership + refusal→HTTP mapping ────
// MODULE-LEVEL ON PURPOSE (ticket ffbf1315). These three handlers are wired as
// bare route callbacks (`router.post(..., controller.promoteChatQueueItem)`), and
// Express calls a handler with NO receiver — so `this` is undefined inside them.
// The first cut kept this helper as a private method reached via
// `this.applyQueueControl(...)`, which threw
// "Cannot read properties of undefined (reading 'applyQueueControl')" on every
// cancel/promote/move click: a 500 with no `code` field, which the UI could only
// render as the generic "Could not update the queue — refreshing it now."
// Keeping it free-standing makes the handlers callable unbound, like every other
// method on the controller (none of which touch `this`).
async function applyQueueControl(
  req: Request,
  res: Response,
  run: (chatId: string, userId: string, pendingId: string) => Promise<import('./chat-agent/queue-controls').QueueControlResult>,
) {
  try {
    const userId = req.user!.id;
    const chatId = String(req.params.id || '');
    const pendingId = String(req.params.pendingId || '');
    if (!chatId || !pendingId) return res.status(400).json({ error: 'chatId and pendingId are required' });
    const { access, exists } = await digbyService.getChatAccess(chatId, userId);
    if (!chatReadAccessGranted({ userId, access, exists })) {
      return res.status(404).json({ error: 'Chat not found' }); // no existence leak
    }
    const result = await run(chatId, userId, pendingId);
    if (result.ok) return res.json({ success: true, data: { queue: result.queue } });
    // Honest, distinguishable refusals: the UI names what happened instead of
    // silently dropping the click ("no longer queued" vs "not yours").
    if (result.refusal === 'not_owned' || result.refusal === 'not_a_user_row') {
      return res.status(403).json({
        error: result.refusal === 'not_owned'
          ? 'Only the sender can change that queued message.'
          : 'That queued message came from a machine sender — it cannot be edited from here.',
        code: result.refusal === 'not_owned' ? 'QUEUE_NOT_OWNER' : 'QUEUE_NOT_USER_ROW',
        data: { queue: result.queue },
      });
    }
    if (result.refusal === 'blocked') {
      // Another person is waiting on the row in the way — their place is not
      // ours to move (they cannot see or undo it).
      return res.status(409).json({
        error: 'Someone else is waiting on the message next to that one — its position is theirs to keep.',
        code: 'QUEUE_BLOCKED_BY_OTHER',
        data: { queue: result.queue },
      });
    }
    return res.status(404).json({
      error: 'That message is no longer queued — the list has been refreshed.',
      code: 'QUEUE_ITEM_GONE',
      data: { queue: result.queue },
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
}

export class CrossModelChatRunHandlers {
  /**
   * Create new chat
   */
  /** One-Digby: is a detached agent run live for this chat? (UI attach check +
   *  the queued-drain watch's poll target.)
   *  Access is READ level (P5 audit): project members can queue messages into
   *  a shared chat (chatWriteAccessGranted), so their drain watch must get a
   *  real answer here — the old owner-only 404 read as "idle" and cleared the
   *  Queued badge before the answer existed. Busy state is the CROSS-PROCESS
   *  truth (chat-busy), not this process's registry alone. */
  async agentRunActive(req: Request, res: Response) {
    try {
      const userId = req.user!.id;
      const chatId = String(req.query.chatId || '');
      if (!chatId) return res.status(400).json({ error: 'chatId is required' });
      const { access, exists } = await digbyService.getChatAccess(chatId, userId);
      if (!chatReadAccessGranted({ userId, access, exists })) {
        return res.status(404).json({ error: 'Chat not found' }); // no existence leak
      }
      const { isChatBusy } = await import('./chat-agent/chat-busy');
      return res.json({ success: true, data: { active: await isChatBusy(chatId) } });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * GET /api/digby/session/:sessionId/state — GUEST resume (owner report
   * 2026-09-26: a guest who reloaded mid-answer came back to a chat with the
   * assistant turn GONE). Anonymous-only: the guest chat lives in the browser
   * plus the 24h Redis `cm_session:<id>` history the run appends to at finalize
   * (detached runs finish without a viewer), so a reloaded tab reads BOTH the
   * answer the tab never received and whether the run is still live
   * (guest-session-run.ts marker — truthful on either blue/green instance).
   * Returns { active, messages:[{role, content}] }. A signed-in caller gets 404
   * (their chats have rows + the /chats/:id/stream attach); a non-UUID id 400.
   */
  async guestSessionState(req: Request, res: Response) {
    try {
      if (req.user?.id) return res.status(404).json({ error: 'Not found' });
      const sessionId = String(req.params.sessionId || '');
      if (!GUEST_SESSION_ID_RE.test(sessionId)) return res.status(400).json({ error: 'sessionId must be a UUID' });
      const [active, ctx] = await Promise.all([
        isGuestSessionRunActive(sessionId),
        contextService.loadSessionContext(sessionId),
      ]);
      const history = (ctx.fullHistory ?? []).map(m => ({ role: m.role, content: m.content }));
      // Depth UX (2026-09-26, audit sse-ui-restore-14): the guest's depth chip
      // (`signin_deeper`, or none under DIG_DEEPER_DISABLED=1) rides the LAST
      // assistant message — the reloaded tab hydrates the same control the
      // streaming tab showed (the Redis history keeps content only).
      const messages = attachGuestStateChips(history);
      return res.json({ success: true, data: { active, messages } });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * GET /api/digby/session/:sessionId/stream — GUEST reattach (stream
   * drops, 2026-10-20). A guest whose SSE dropped mid-answer used to be told
   * "Connection lost — send your message again" while the run kept going (and a
   * resend then hit "Digby is still working…"). This is the guest twin of
   * GET /chats/:id/stream, with the same credential model as /state: the
   * unguessable guest session UUID in the path (anonymous-ONLY — a signed-in
   * caller gets 404; a non-UUID 400). The run key and the mirror key are both
   * DERIVED from that id (`chat:session:<sid>` / `cm:runevents:session:<sid>`),
   * so a caller can only ever read the session it names. Precedence:
   *   1. a run ACTIVE in THIS process — replay + tail;
   *   2. a guest run live on the OTHER box (cross-process marker) — tail its
   *      Redis mirror (chat-agent.service mirrors guest runs too);
   *   3. a run that just finished in THIS process (its 30 s retention) —
   *      replay it;
   *   4. a run that just finished on the other box — replay its mirror;
   *   5. otherwise one complete{interrupted:true} (the client then reads
   *      /state for the answer the session history holds).
   * A LIVE run outranks every finished one (review 2026-10-20): the retained
   * run here can be the guest's PREVIOUS turn while the turn the tab waits on
   * runs on the other box. A finished replay still cannot say which question
   * it answered, so the client resolves every guest-attach complete against
   * the session history (CodeSessionView startGuestResume) — never appends it.
   * Rate-limited per client in app.ts. GUEST_STREAM_ATTACH_DISABLED=1 ⇒ 404.
   */
  async guestSessionStream(req: Request, res: Response) {
    if (guestStreamAttachDisabled()) return res.status(404).json({ error: 'Not found' });
    if (req.user?.id) return res.status(404).json({ error: 'Not found' });
    const sessionId = String(req.params.sessionId || '');
    if (!GUEST_SESSION_ID_RE.test(sessionId)) return res.status(400).json({ error: 'sessionId must be a UUID' });
    // Minimal view (2026-10-16): the same per-viewer frame filter as the stream it resumes.
    res = wrapSseResponse(res, await resolveViewModeForRequest(req as any));
    const liveRuns = await import('./coding/live-runs');
    const { chatSessionRunKey } = await import('./chat-agent/guest-session-run');
    const sessionKey = streamSessionKey(null, sessionId);
    const runKey = chatSessionRunKey(sessionId);
    const attachLocal = () => {
      recordSseReattach({ surface: 'guest', source: liveRuns.isRunTruncated(runKey) ? 'truncated' : 'local', sessionKey, guest: true });
      return liveRuns.attachRunToResponse({
        req, res, runKey,
        onDrop: (d) => { recordSseViewerDrop({ surface: 'guest', path: 'local', sessionKey, elapsedMs: d.elapsedMs, eventsWritten: d.eventsWritten, runElapsedMs: elapsedSince(liveRuns.runStartedAt(runKey)), guest: true }); },
      });
    };
    if (liveRuns.isRunActive(runKey)) return attachLocal();
    const { attachRemoteChatRun, replayFinishedRemoteRun, guestMirrorId } = await import('./chat-agent/run-event-mirror');
    const mirrorId = guestMirrorId(sessionId);
    if (await isGuestSessionRunActive(sessionId)) {
      return attachRemoteChatRun({
        req, res, chatId: mirrorId,
        isBusy: () => isGuestSessionRunActive(sessionId),
        onReplay: (r) => { recordSseReattach({ surface: 'guest', source: r.truncated ? 'truncated' : 'remote', sessionKey, events: r.events, guest: true }); },
        onDrop: (d) => { recordSseViewerDrop({ surface: 'guest', path: 'remote', sessionKey, elapsedMs: d.elapsedMs, eventsWritten: d.eventsWritten, guest: true }); },
      });
    }
    // Only once nothing is live anywhere: this process's retained finished run.
    if (liveRuns.runExists(runKey)) return attachLocal();
    if (await replayFinishedRemoteRun(res, mirrorId)) return;
    const hb = liveRuns.openSSEStream(res);
    return liveRuns.endSSEWithEvent(res, hb, 'complete', { interrupted: true });
  }

  /**
   * P4: RETIRED in favor of the unified GET /chats/:id/stream (one endpoint for
   * BOTH pipelines). 308-redirects, preserving every query param but moving
   * ?chatId= into the path. (308 = permanent, method-preserving.)
   */
  async attachAgentRun(req: Request, res: Response) {
    const chatId = String(req.query.chatId || '');
    if (!chatId) return res.status(400).json({ error: 'chatId is required' });
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (k === 'chatId') continue;
      if (typeof v === 'string') params.set(k, v);
      else if (Array.isArray(v)) for (const item of v) if (typeof item === 'string') params.append(k, item);
    }
    const qs = params.toString();
    return res.redirect(308, `/api/digby/chats/${encodeURIComponent(chatId)}/stream${qs ? `?${qs}` : ''}`);
  }

  /**
   * P4 — THE one SSE run stream: GET /api/digby/chats/:id/stream.
   *
   * Attaches to the chat's ACTIVE run regardless of pipeline: chat-agent runs
   * register in-process under `chat:${id}`; coding runs execute on the WORKER
   * tier (#74/#75) and are followed through the durable agent_events log via
   * the coding stream controller. Replays what the client missed, then tails
   * live. A viewer disconnect never cancels the run (runs are detached;
   * stopping is an explicit action on the stop endpoints).
   *
   * Auth: header JWT or ?token= (EventSource can't set headers) via
   * optionalAuthenticate; access = owner or any project member (read) — the
   * same rule as platform getChatStatus.
   *
   * Query params (inherited from the two retired attach endpoints):
   *   - token    — query JWT (unchanged).
   *   - message  — BACK-COMPAT start: the retired coding GET stream accepted a
   *                message to START a run; honored here for code-capable chats
   *                by delegating to the coding stream controller (409 when a run
   *                is already active). Plain chats never started runs from a
   *                GET — send via POST /stream or POST /chats/:id/messages.
   *
   * The retired endpoints 308 here: GET /agent/attach and
   * GET /coding/sessions/:id/stream (query string preserved).
   */
  async streamChatRun(req: Request, res: Response) {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    // Minimal view (2026-10-16, view/minimal-sse.ts): every frame written below is filtered for this viewer.
    res = wrapSseResponse(res, await resolveViewModeForRequest(req as any));
    const chatId = String(req.params.id || '');
    if (!chatId) return res.status(400).json({ error: 'chat id is required' });

    // Same access rule as getChatStatus: owner or project member, read level.
    let chat: { id: string; title: string; mode: string; userId: string; projectId: string | null };
    try {
      chat = await digbyService.getChatById(chatId, userId, 'read');
    } catch (err: any) {
      // Breadth feed (goal 6c5459d9, todo 44de011d): this handler answers the
      // denial itself instead of delegating to the error middleware, so it must
      // report its own. Only a real-chat/no-relationship denial is marked on the
      // error; the helper re-gates on req.user and emits nothing otherwise.
      reportAuthzDenial(req, err?.deniedResource);
      return res.status(err.statusCode || 404).json({ error: err.message || 'Chat not found' });
    }

    // CHAT-14: a MEMBER of a live shared conversation (not the owner) watching
    // the run: removing them closes this stream at once, on whichever box
    // holds it (shared-chats/chat-room.ts kickChatMember).
    if (chat.userId !== userId && await memberChatAccess(chatId, userId).catch(() => null)) {
      const sseRes = res;
      const unregister = registerMemberConnection(chatId, userId, () => {
        try {
          if (!sseRes.writableEnded) {
            sseRes.write(`data: ${JSON.stringify({ type: 'error', data: { message: 'You no longer have access to this chat.', code: 'CHAT_ACCESS_REVOKED' } })}\n\n`);
            sseRes.end();
          }
        } catch { /* already gone */ }
        setImmediate(() => { try { sseRes.socket?.destroy(); } catch { /* already gone */ } });
      });
      req.on('close', unregister);
    }

    const message = typeof req.query.message === 'string' ? req.query.message : '';
    const liveRuns = await import('./coding/live-runs');

    // P5: the coding surface follows CAPABILITY (workspace satellite / folder
    // workspace), never a stored mode — legacy mode='code' chats all carry the
    // satellite, so this is behavior-preserving. Computed lazily, once.
    // (User Space §4: the ATTACH precedence below keys off hasWorkspaceState;
    // the capability read here feeds only the kid 403 + the back-compat
    // ?message= start, whose lazy attach inside streamCapabilityRun is the
    // sanctioned backstop.)
    let capability: { codeCapable: boolean; hasWorkspaceState: boolean; workspaceReady: boolean } | null = null;
    const getCap = async () => {
      if (!capability) {
        const { getChatCapability } = await import('./coding/coding-data.service');
        capability = await getChatCapability(chat)
          .catch(() => ({ codeCapable: false, hasWorkspaceState: false, workspaceReady: false }));
      }
      return capability;
    };

    // Coding stays an adult surface (mirrors the retired coding stream endpoint).
    if ((req.user as any)?.isChild && (await getCap()).codeCapable) {
      return res.status(403).json({ error: 'Coding is not available for child accounts' });
    }

    // ── Back-compat START (?message=… — see docstring). ──────────────────────
    // MERGE-1 slice 2 (2026-11-03): this branch used to read
    // `if (capability.codeCapable) streamCapabilityRun(...)`. codeCapable
    // includes the folder-chain leg and every chat is auto-filed into a capable
    // user-space project, so ANY `GET /chats/<plain>/stream?message=hello`
    // attached a PERMANENT workspace satellite — silently converting the chat
    // into a coding session for good, with no code-intent trigger, no
    // supervisor guard and no task-kind gate. A mutating GET, ungated, at the
    // exact seam the 2026-10-20 workspace-attach audit exists to close.
    // It now asks the SAME per-message resolver as the two POST send seams
    // (platform/send-profile.ts): the satellite routes, the gates decide
    // whether this send may attach one.
    if (message.trim()) {
      const { resolveSendProfile } = await import('./platform/send-profile');
      const decision = await resolveSendProfile({
        chat,
        senderUserId: userId,
        message,
        origin: 'user',
        hasUploads: false,
      });
      if (decision.profile === 'coding') {
        const { default: codingStreamController } = await import('./coding/coding-stream.controller');
        return codingStreamController.streamCapabilityRun(req, res, chat, message);
      }
      // Busy is the CROSS-PROCESS truth (chat-busy): the local registry alone
      // missed runs live on the other blue/green instance (wrong error text).
      const { isChatBusy } = await import('./chat-agent/chat-busy');
      if (await isChatBusy(chatId)) {
        return res.status(409).json({ error: 'A run is already in progress for this chat. Wait for it to finish (or Stop it) before sending another message.' });
      }
      return res.status(400).json({ error: 'This endpoint attaches to runs — send chat messages via POST /api/digby/stream (or the platform messages endpoint).' });
    }

    // ── ATTACH precedence (durable-runs tier + Wave 9A P0 #1 / P1 #8): ──
    //  1. an ACTIVE in-process run (live-runs registry, chat:${id} or ${id}) — replay+tail;
    //  2. a workspace-state chat → the coding DURABLE event log via the coding
    //     stream controller (tails queued/running rows, replays the latest
    //     finished run, and owns the orphaned-'running' reset);
    //  3. a BUSY plain chat with no active local run → the run is live on the
    //     OTHER blue/green instance — tail its Redis event mirror (checked
    //     BEFORE any retained finished local run so retained Turn 1 on Box A
    //     never shadows live Turn 2 on Box B);
    //  4. a retained FINISHED local run (only once nothing is live anywhere);
    //  5. a just-finished peer-instance run via replayFinishedRemoteRun;
    //  6. Turn-1→Turn-2 drain-gap guard: if pending messages exist, briefly
    //     poll (up to ~2.5s every 150ms) so Turn 2 attaches directly;
    //  7. an idle plain chat → a single interrupted complete (client reloads).
    const attachLocalRun = (runKey: string) => {
      recordSseReattach({ surface: 'attach', source: liveRuns.isRunTruncated(runKey) ? 'truncated' : 'local', sessionKey: chatId, guest: false });
      return liveRuns.attachRunToResponse({
        req, res, runKey,
        onDrop: (d) => { recordSseViewerDrop({ surface: 'attach', path: 'local', sessionKey: chatId, elapsedMs: d.elapsedMs, eventsWritten: d.eventsWritten, runElapsedMs: elapsedSince(liveRuns.runStartedAt(runKey)), guest: false }); },
      });
    };
    const attachRemoteRun = (attachRemote: typeof import('./chat-agent/run-event-mirror').attachRemoteChatRun) =>
      attachRemote({
        req, res, chatId,
        onReplay: (r) => { recordSseReattach({ surface: 'attach', source: r.truncated ? 'truncated' : 'remote', sessionKey: chatId, events: r.events, guest: false }); },
        onDrop: (d) => { recordSseViewerDrop({ surface: 'attach', path: 'remote', sessionKey: chatId, elapsedMs: d.elapsedMs, eventsWritten: d.eventsWritten, guest: false }); },
      });

    const activeLocalKey = liveRuns.chatRunKeys(chatId).find((k) => liveRuns.isRunActive(k)) ?? null;
    if (activeLocalKey) return attachLocalRun(activeLocalKey);
    if ((await getCap()).hasWorkspaceState) {
      const { default: codingStreamController } = await import('./coding/coding-stream.controller');
      return codingStreamController.streamRun(req, res);
    }
    const { isChatBusy } = await import('./chat-agent/chat-busy');
    const { attachRemoteChatRun, replayFinishedRemoteRun } = await import('./chat-agent/run-event-mirror');
    if (await isChatBusy(chatId)) return attachRemoteRun(attachRemoteChatRun);
    // Only once nothing is live anywhere: this process's retained finished run.
    const retainedLocalKey = liveRuns.findLiveRunKey(chatId);
    if (retainedLocalKey) return attachLocalRun(retainedLocalKey);
    // The run may have JUST finished on the peer instance (local
    // FINISHED_RETENTION_MS replay only exists where the run executed) — the
    // mirror still holds the full window incl. the terminal; replay it rather
    // than reporting an interruption that never happened.
    if (await replayFinishedRemoteRun(res, chatId)) return;
    // Wave 9A P1 #8: Turn-1→Turn-2 drain-gap guard. If queued messages exist
    // while Turn 1 just released its lease and Turn 2 is starting up, briefly
    // poll (up to 2.5s at 150ms) to attach directly into Turn 2 instead of
    // emitting a premature idle/interrupted close.
    const pendingBeforeIdle = typeof (prisma as any)?.pendingChatMessage?.count === 'function'
      ? await prisma.pendingChatMessage.count({ where: { chatId } }).catch(() => 0)
      : 0;
    if (pendingBeforeIdle > 0) {
      let viewerClosed = false;
      req.on('close', () => { viewerClosed = true; });
      const drainGapDeadline = Date.now() + 2_500;
      while (!viewerClosed && !res.writableEnded && Date.now() < drainGapDeadline) {
        await new Promise((r) => setTimeout(r, 150));
        if (viewerClosed || res.writableEnded) return;
        const nextLocal = liveRuns.chatRunKeys(chatId).find((k) => liveRuns.isRunActive(k)) ?? null;
        if (nextLocal) return attachLocalRun(nextLocal);
        if (await isChatBusy(chatId)) return attachRemoteRun(attachRemoteChatRun);
      }
      if (viewerClosed || res.writableEnded) return;
    }
    const hb = liveRuns.openSSEStream(res);
    return liveRuns.endSSEWithEvent(res, hb, 'complete', { interrupted: true });
  }

  /** One-Digby: explicitly stop a detached agent chat run (never inferred from disconnects). */
  async stopAgentRun(req: Request, res: Response) {
    try {
      const userId = req.user!.id;
      const chatId = String(req.body?.chatId || '');
      if (!chatId) return res.status(400).json({ error: 'chatId is required' });
      const chat = await prisma.crossModelChat.findUnique({ where: { id: chatId }, select: { userId: true } });
      if (!chat || chat.userId !== userId) return res.status(404).json({ error: 'Chat not found' });
      const { chatRunKey } = await import('./chat-agent/chat-agent.service');
      const { isRunActive, cancelRun } = await import('./coding/live-runs');
      const key = chatRunKey(chatId);
      if (isRunActive(key)) {
        cancelRun(key);
        // A Stop ALSO releases any ask_user wait immediately (coding Stop parity —
        // run-executor does the same): the chat run keys its questions on the chat
        // id, and without this a run parked inside awaitAnswer would sit out the
        // 60-min registry window before finalizing 'cancelled'. The askUser
        // wrapper clears the confirm:pending presence key as the wait unwinds.
        const { resolvePendingForSession } = await import('./coding/question-registry');
        resolvePendingForSession(chatId);
        return res.json({ success: true, data: { stopping: true } });
      }
      // Cross-process stop (P5 audit): the run may be executing on the OTHER
      // blue/green instance — its heartbeat owns the Redis liveness key. Leave
      // a stop-request flag the owning process's heartbeat polls and applies
      // (it cancels + releases parked ask_user waits there), instead of the old
      // process-local stopping:false lie.
      const { hasRemoteChatRun, requestChatRunStop } = await import('./chat-agent/chat-busy');
      if (await hasRemoteChatRun(chatId)) {
        await requestChatRunStop(chatId);
        return res.json({ success: true, data: { stopping: true } });
      }
      return res.json({ success: true, data: { stopping: false } });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * GET /api/digby/chats/:id/queue — the caller's OWN user messages
   * waiting behind a live run, in the order the drain will deliver them
   * (ticket ea04454c). Position + content + attachment count; machine relay
   * rows and other people's rows are never listed (queue-controls.ts).
   */
  async listChatQueue(req: Request, res: Response) {
    try {
      const userId = req.user!.id;
      const chatId = String(req.params.id || '');
      if (!chatId) return res.status(400).json({ error: 'chatId is required' });
      const { access, exists } = await digbyService.getChatAccess(chatId, userId);
      if (!chatReadAccessGranted({ userId, access, exists })) {
        return res.status(404).json({ error: 'Chat not found' }); // no existence leak
      }
      const { listUserQueue } = await import('./chat-agent/queue-controls');
      return res.json({ success: true, data: { queue: await listUserQueue(chatId, userId) } });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }

  /**
   * POST /api/digby/chats/:id/queue/:pendingId/cancel — drop a queued
   * message before it fires (ticket ea04454c: the owner had only wait-or-stop).
   */
  async cancelChatQueueItem(req: Request, res: Response) {
    return applyQueueControl(req, res, (chatId, userId, pendingId) =>
      import('./chat-agent/queue-controls').then((m) => m.cancelQueuedUserMessage(chatId, userId, pendingId)));
  }

  /**
   * POST /api/digby/chats/:id/queue/:pendingId/promote — make it the NEXT
   * turn. When `{ interrupt: true }` is passed in the body (Wave 9A P1 #5
   * atomic "Send now"), also requests a token-fenced stop of the active run
   * ONLY if `pendingId` is still pending after promotion (never kills Turn 2).
   * When `interrupt` is omitted/false, keeps the exact `{ queue }` response.
   */
  async promoteChatQueueItem(req: Request, res: Response) {
    if (req.body?.interrupt !== true) {
      return applyQueueControl(req, res, (chatId, userId, pendingId) =>
        import('./chat-agent/queue-controls').then((m) => m.promoteQueuedUserMessage(chatId, userId, pendingId)));
    }
    try {
      const userId = req.user!.id;
      const chatId = String(req.params.id || '');
      const pendingId = String(req.params.pendingId || '');
      if (!chatId || !pendingId) return res.status(400).json({ error: 'chatId and pendingId are required' });
      const { access, exists } = await digbyService.getChatAccess(chatId, userId);
      if (!chatReadAccessGranted({ userId, access, exists })) {
        return res.status(404).json({ error: 'Chat not found' }); // no existence leak
      }
      // Snapshot the currently executing run's identity BEFORE promoting so an
      // interrupt request is strictly fenced to THAT run (never a Turn 2 that
      // drained `pendingId` while we ran).
      const { chatRunKey } = await import('./chat-agent/chat-agent.service');
      const liveRuns = await import('./coding/live-runs');
      const chatBusy = await import('./chat-agent/chat-busy');
      const key = chatRunKey(chatId);
      const preLocalActive = liveRuns.isRunActive(key);
      const preLocalStartedAt = preLocalActive ? liveRuns.runStartedAt(key) : null;
      const preRemoteToken = typeof chatBusy.getChatLiveRunToken === 'function'
        ? await chatBusy.getChatLiveRunToken(chatId)
        : null;

      const { promoteQueuedUserMessage } = await import('./chat-agent/queue-controls');
      const result = await promoteQueuedUserMessage(chatId, userId, pendingId);
      if (!result.ok) {
        if (result.refusal === 'not_owned' || result.refusal === 'not_a_user_row') {
          return res.status(403).json({
            error: result.refusal === 'not_owned'
              ? 'Only the sender can change that queued message.'
              : 'That queued message came from a machine sender — it cannot be edited from here.',
            code: result.refusal === 'not_owned' ? 'QUEUE_NOT_OWNER' : 'QUEUE_NOT_USER_ROW',
            data: { queue: result.queue },
          });
        }
        if (result.refusal === 'blocked') {
          return res.status(409).json({
            error: 'Someone else is waiting on the message next to that one — its position is theirs to keep.',
            code: 'QUEUE_BLOCKED_BY_OTHER',
            data: { queue: result.queue },
          });
        }
        return res.status(404).json({
          error: 'That message is no longer queued (it may have already started).',
          code: 'QUEUE_ITEM_GONE',
          data: { queue: result.queue },
        });
      }

      // Only stop the active run if `pendingId` is STILL pending in the fresh
      // queue (if it already drained during promote, stopping now would kill it).
      let stopping = false;
      const stillPending = result.queue.some((item) => item.id === pendingId);
      if (stillPending) {
        if (preLocalActive && liveRuns.isRunActive(key) && liveRuns.runStartedAt(key) === preLocalStartedAt) {
          liveRuns.cancelRun(key);
          const { resolvePendingForSession } = await import('./coding/question-registry');
          resolvePendingForSession(chatId);
          stopping = true;
        } else if (preRemoteToken && typeof chatBusy.requestChatRunStop === 'function') {
          stopping = await chatBusy.requestChatRunStop(chatId, preRemoteToken);
        } else if (typeof chatBusy.getChatLiveRunToken === 'function' && typeof chatBusy.requestChatRunStop === 'function') {
          const curToken = await chatBusy.getChatLiveRunToken(chatId);
          if (curToken) stopping = await chatBusy.requestChatRunStop(chatId, curToken);
        } else if (typeof chatBusy.hasRemoteChatRun === 'function' && typeof chatBusy.requestChatRunStop === 'function' && await chatBusy.hasRemoteChatRun(chatId)) {
          stopping = await chatBusy.requestChatRunStop(chatId);
        }
      }
      return res.json({ success: true, data: { queue: result.queue, stopping } });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  }

  /** POST /api/digby/chats/:id/queue/:pendingId/move { direction } — one slot up/down (reorder). */
  async moveChatQueueItem(req: Request, res: Response) {
    const direction = req.body?.direction === 'down' ? 'down' : req.body?.direction === 'up' ? 'up' : null;
    if (!direction) return res.status(400).json({ error: "direction must be 'up' or 'down'" });
    return applyQueueControl(req, res, (chatId, userId, pendingId) =>
      import('./chat-agent/queue-controls').then((m) => m.moveQueuedUserMessage(chatId, userId, pendingId, direction)));
  }
}
