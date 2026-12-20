/**
 * CrossModelController — feedback and feature-request handlers (user and admin). Split out of
 * crossmodel.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto CrossModelController there.
 */

import { Request, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import logger from '../../utils/logger';
import prisma from '../../config/database';
import { FEEDBACK_TYPES } from './feedback/feedback.service';
import { normalizeTicketStatus, ticketStatusRank } from './feedback/ticket-status';

export class CrossModelFeedbackHandlers {
  // ── User Feedback ──────────────────────────────────────────────────────────

  /**
   * POST /api/crossmodel/feedback
   * Submit feedback on an AI response (thumbs_down / thumbs_up / report).
   * Works for both authenticated and anonymous users.
   */
  async submitFeedback(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = (req as any).user?.id ?? null;
      const { messageId, chatId, type, reason, comment, modelSet } = req.body as {
        messageId?: string;
        chatId: string;
        type: 'thumbs_down' | 'thumbs_up' | 'report';
        reason?: string;
        comment?: string;
        modelSet?: string;
      };

      // Ownership check: if authenticated, verify the chatId belongs to this user
      if (userId) {
        const chat = await prisma.crossModelChat.findFirst({ where: { id: chatId, userId } });
        if (!chat) {
          return res.status(403).json({ error: 'Forbidden: chat does not belong to this user' });
        }
      }

      // Message link check (ticket bd5b95b5, 2026-10-06 — coding-session answers now carry the feedback row too):
      // message_feedback.messageId is a FOREIGN KEY to crossmodel_messages, so an id that is not a row of THIS chat
      // (a legacy coding_messages id from a not-yet-mirrored session, another chat's row) used to 500 the whole
      // submission. Now such an id is not linked — the feedback still saves (chat-scoped) and the ticket names the
      // id. A lookup error keeps the old behaviour (link as sent). FEEDBACK_MESSAGE_LINK_CHECK_DISABLED=1 restores it.
      let linkedMessageId: string | null = messageId ?? null;
      let unlinkedMessageId: string | null = null;
      if (messageId && process.env.FEEDBACK_MESSAGE_LINK_CHECK_DISABLED !== '1') {
        try {
          const row = await prisma.crossModelMessage.findFirst({ where: { id: messageId, chatId }, select: { id: true } });
          if (!row) {
            linkedMessageId = null;
            unlinkedMessageId = messageId;
          }
        } catch (lookupErr: any) {
          logger.debug(`submitFeedback: message link check skipped (${lookupErr?.message ?? lookupErr})`);
        }
      }

      const feedback = await prisma.messageFeedback.create({
        data: {
          messageId: linkedMessageId,
          chatId,
          userId,
          type,
          reason: reason ?? null,
          comment: comment ?? null,
          modelSet: modelSet ?? null,
        },
      });
      // Compute policy (cp/labels 2026-09-26, design §4 D2 "thumbs+reason"): a
      // thumbs on an answer that carries a compute_policy decision labels it
      // (+ revision_material when the pill read 'updated'). Off the response
      // path — fire-and-forget, never a throw.
      if (linkedMessageId && (type === 'thumbs_up' || type === 'thumbs_down')) {
        void import('../digby/chat-agent/compute-policy-label-hooks')
          .then((m) => m.labelThumbsForMessage({ messageId: linkedMessageId, chatId, type, reason: reason ?? null, sessionId: chatId }))
          .catch(() => {});
      }

      // Also create a user_feature_requests entry so in-chat feedback appears
      // in the user's Feedback tab (Account → Feedback). Only for authenticated
      // users with negative feedback (thumbs_down / report).
      let featureRequestId: string | null = null;
      if (userId && (type === 'thumbs_down' || type === 'report')) {
        try {
          const reasonLabels: Record<string, string> = {
            wrong:       'Wrong answer',
            incomplete:  'Incomplete response',
            slow:        'Too slow',
            formatting:  'Formatting issue',
            harmful:     'Harmful content',
            other:       'Other issue',
          };
          const reasonLabel = reason ? (reasonLabels[reason] || reason) : 'AI response issue';
          const frType = (reason === 'wrong' || reason === 'harmful' || type === 'report')
            ? 'bug_report'
            : 'general_feedback';
          const frTitle = `In-chat feedback: ${reasonLabel}`;
          const descParts: string[] = [];
          if (comment?.trim()) descParts.push(comment.trim());
          if (reason) descParts.push(`Reason: ${reasonLabel}`);
          if (modelSet) descParts.push(`Model set: ${modelSet}`);
          descParts.push(`Chat ID: ${chatId}`);
          if (unlinkedMessageId) descParts.push(`Message ID: ${unlinkedMessageId} (not a message row of this chat — feedback saved unlinked)`);
          const frDescription = descParts.join('\n');

          const featureRequest = await prisma.userFeatureRequest.create({
            data: {
              userId,
              type: frType,
              title: frTitle,
              description: frDescription,
            },
          });
          featureRequestId = featureRequest.id;
          logger.info(`In-chat feedback also created feature request ${featureRequest.id} for visibility in Feedback tab`);
        } catch (frError: any) {
          // Non-critical — the message_feedback was already saved
          logger.warn(`Failed to create feature request from in-chat feedback: ${frError.message}`);
        }
      }

      logger.info(`Feedback submitted: ${type} on chat ${chatId} by ${userId || 'anonymous'}`);
      res.json({ success: true, id: feedback.id, featureRequestId });
    } catch (error: any) {
      logger.error('submitFeedback error:', error.message);
      res.status(500).json({ error: 'Failed to submit feedback' });
    }
  }

  // ── Feature Requests ──────────────────────────────────────────────────────

  /**
   * POST /api/crossmodel/feature-request
   * Submit a feature request, bug report, or general feedback.
   * Body: { type, title, description }
   * type is validated against the SHARED FEEDBACK_TYPES (feedback service) so
   * users can file the agent-loop categories (mishap/enhancement/research_idea) too.
   */
  async submitFeatureRequest(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { type, title, description } = req.body as {
        type: string;
        title: string;
        description: string;
      };

      if (!(FEEDBACK_TYPES as readonly string[]).includes(type)) {
        return res.status(400).json({ error: `type must be one of: ${FEEDBACK_TYPES.join(', ')}` });
      }
      if (!title?.trim()) {
        return res.status(400).json({ error: 'title is required' });
      }
      if (!description?.trim()) {
        return res.status(400).json({ error: 'description is required' });
      }

      const request = await prisma.userFeatureRequest.create({
        data: {
          userId,
          type,
          title: title.trim(),
          description: description.trim(),
        },
      });

      logger.info(`Feature request submitted: type=${type}, userId=${userId}`);

      // Live ticket hook (Phase 4): route USER-filed tickets into the platform
      // engineer lane (a coding-session chat) so they get worked continuously.
      // Fire-and-forget — a dispatch hiccup must never fail the user's filing;
      // the service is env-gated and never throws. Dynamic import keeps the
      // controller's static import graph untouched.
      void import('./feedback/ticket-dispatch.service')
        .then((m) => Promise.all([
          m.dispatchTicketToLane(request),
          // Burn-down drain (2026-08-22): every filing also batches the open
          // backlog into the lane (the new ticket is dedupe-skipped there).
          m.drainOpenTicketsToLane(),
        ]))
        .catch(() => {});

      res.status(201).json({ success: true, data: request });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/crossmodel/feature-requests/:id/resolve
   * Lets the authenticated user mark their own submission as "done".
   * Only the owner can resolve their own ticket.
   */
  async resolveOwnFeatureRequest(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params;

      // Verify the ticket belongs to this user
      const existing = await prisma.userFeatureRequest.findFirst({
        where: { id, userId },
      });

      if (!existing) {
        return res.status(404).json({ error: 'Submission not found' });
      }
      // A harness ticket is not the user's submission (audit 2026-10-08 W5-1b) — invisible, so not resolvable either.
      const { hiddenFromSubjectTab } = await import('./feedback/harness-ticket');
      if (hiddenFromSubjectTab(existing, (req as any).user?.role === 'ADMIN')) {
        return res.status(404).json({ error: 'Submission not found' });
      }

      if (existing.status === 'done') {
        return res.json({ success: true, data: existing });
      }

      const updated = await prisma.userFeatureRequest.update({
        where: { id },
        data: {
          status: 'done',
          adminNote: existing.adminNote && !existing.adminNote.includes('kanban_task:')
            ? existing.adminNote
            : 'Marked as resolved by user.',
        },
      });

      logger.info(`User ${userId} resolved their own feature request ${id}`);
      res.json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/crossmodel/feature-requests
   * Returns the authenticated user's own feature requests, newest first.
   * Cleans up generic/internal adminNotes before returning to the user.
   */
  async getFeatureRequests(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;

      // Fetch a generous page (was take:50 — a user with 300+ tickets saw their
      // history vanish past the newest 50, and per-tab counts reflected only
      // that slice, which read as 'older tickets are gone'; owner report
      // 2026-08-23). Counts below are computed across ALL the user's tickets so
      // the tab numbers are always the true totals regardless of the page size.
      const allRequests = await prisma.userFeatureRequest.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });
      // Exact per-status + per-source totals across the user's whole history.
      const [byStatus, bySource] = await Promise.all([
        prisma.userFeatureRequest.groupBy({ by: ['status'], where: { userId }, _count: { _all: true } }),
        prisma.userFeatureRequest.groupBy({ by: ['source'], where: { userId }, _count: { _all: true } }),
      ]).catch(() => [[], []] as any);
      // HARNESS tickets (a detector-stamped mishap / verifier / class row the
      // framework filed ABOUT a run on this account) are internal framework
      // records — a non-admin never sees them in their own tab (audit
      // 2026-10-08 W5-1b: an external account saw the "Phantom action claim …"
      // ticket the verifier filed about their chat). The totals subtract the
      // hidden rows (one bounded agent-row read — groupBy cannot read the JSON
      // stamp). Kill switch FEEDBACK_HARNESS_HIDE_FROM_SUBJECT_DISABLED=1.
      const { hiddenFromSubjectTab, harnessHideFromSubjectDisabled } = await import('./feedback/harness-ticket');
      const requesterIsAdmin = (req as any).user?.role === 'ADMIN';
      const requests = allRequests.filter((r) => !hiddenFromSubjectTab(r, requesterIsAdmin));
      let hiddenRows: Array<{ status: string; source: string }> = [];
      if (!requesterIsAdmin && !harnessHideFromSubjectDisabled()) {
        const agentRows = await prisma.userFeatureRequest.findMany({
          where: { userId, source: 'agent' },
          select: { status: true, source: true, context: true },
          take: 5000,
        }).catch(() => [] as any[]);
        hiddenRows = (agentRows as any[]).filter((r) => hiddenFromSubjectTab(r, false));
      }
      const counts = {
        total: 0,
        open: 0, in_progress: 0, done: 0, resolved: 0,
        bySource: { user: 0, agent: 0 } as Record<string, number>,
      };
      for (const g of byStatus as any[]) {
        // A legacy closed spelling ('resolved') counts as done (ticket-status.ts,
        // audit T8) — the `resolved` key stays for old clients and reads 0.
        const key = normalizeTicketStatus(g.status);
        (counts as any)[key] = ((counts as any)[key] ?? 0) + g._count._all;
        counts.total += g._count._all;
      }
      for (const g of bySource as any[]) counts.bySource[g.source] = g._count._all;
      for (const h of hiddenRows) {
        const key = normalizeTicketStatus(h.status);
        (counts as any)[key] = Math.max(0, ((counts as any)[key] ?? 0) - 1);
        counts.total = Math.max(0, counts.total - 1);
        counts.bySource[h.source] = Math.max(0, (counts.bySource[h.source] ?? 0) - 1);
      }

      // Clean up adminNotes for user-facing display:
      // - Replace old generic "Digby Kanban autopilot" notes with friendlier versions
      // - Strip internal metadata (kanban_task:, retries:, etc.)
      const cleaned = requests.map(r => {
        let note = r.adminNote || '';

        // Strip internal-only notes entirely
        if (/^kanban_task:/.test(note) || /^retries:\d+$/.test(note.trim()) || note.startsWith('Awaiting clarification')) {
          note = '';
        }

        // Replace old generic autopilot notes with a friendlier summary
        if (/^(Fixed|Implemented|Addressed) by Digby Kanban autopilot on \d{4}-\d{2}-\d{2}\.\s*(Changes committed and deployed|Feature deployed|Your feedback.*has been reviewed)/.test(note)) {
          const title = r.title || '';
          if (r.type === 'bug_report') {
            note = `Fixed! "${title}" has been corrected and deployed. Refresh the page to see the changes.`;
          } else if (r.type === 'feature_request') {
            note = `Done! "${title}" has been built and deployed. It should be live now — try it out!`;
          } else {
            note = `Thanks for the feedback! "${title}" has been reviewed and changes have been deployed.`;
          }
        }

        // Lift the dedup occurrence count so the UI can badge recurring
        // tickets (agent filings merge repeat sightings into one row —
        // feedback.service bumpDedupedTicket). Same convention as the admin
        // listFeedback mapper.
        const ctx = (r.context ?? {}) as Record<string, unknown>;
        const occurrences = typeof ctx.occurrences === 'number' ? ctx.occurrences : 1;

        // A legacy closed spelling reads as 'done' so the Feedback tab's
        // open / active / done filters show the row (audit T8).
        return { ...r, status: normalizeTicketStatus(r.status), adminNote: note, occurrences };
      });

      // Backward compatible: `data` stays the array old clients read; `counts`
      // + `truncated` are additive so the UI can show true totals and a
      // 'showing newest N' note when a user has more than the page size.
      res.json({ success: true, data: cleaned, counts, truncated: counts.total > requests.length });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/crossmodel/admin/feature-requests
   * Returns ALL feature requests across all users (admin only).
   * Supports ?status=open|in_progress|queued|done&type=bug_report|feature_request|general_feedback
   */
  async adminListFeatureRequests(req: Request, res: Response, next: NextFunction) {
    try {
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }

      const { status, type, limit = '100' } = req.query as Record<string, string>;

      const requests = await prisma.userFeatureRequest.findMany({
        where: {
          ...(status ? { status } : {}),
          ...(type   ? { type   } : {}),
        },
        include: {
          user: { select: { id: true, email: true, name: true } },
        },
        // NOTE: no status in orderBy — alphabetical enum order is 'done' <
        // 'in_progress' < 'open', the opposite of the intended open-first
        // grouping (same bug fixed in feedback.service listFeedbackTickets,
        // ticket a1ca6bfc). Open-first is applied via the explicit rank below.
        orderBy: [
          { priority:  'desc' },
          { createdAt: 'desc' },
        ],
        take: Math.min(parseInt(limit) || 100, 500),
      });
      // Rank + read via the shared vocabulary (ticket-status.ts, audit T8): a
      // legacy 'resolved' row ranks and reads as done.
      requests.sort((a, b) => ticketStatusRank(a.status) - ticketStatusRank(b.status));
      const data = requests.map((r) => ({ ...r, status: normalizeTicketStatus(r.status) }));

      res.json({ success: true, data, total: data.length });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/crossmodel/admin/feature-requests/:id
   * Update status and/or adminNote on a feature request (admin only).
   * Body: { status?: 'open'|'in_progress'|'done', adminNote?: string }
   */
  async adminUpdateFeatureRequest(req: Request, res: Response, next: NextFunction) {
    try {
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }

      const { id } = req.params;
      const { status, adminNote, priority, dependsOnTicketIds } = req.body as {
        status?: string;
        adminNote?: string;
        priority?: number;
        dependsOnTicketIds?: string[] | null;
      };

      const validStatuses = ['open', 'in_progress', 'queued', 'done'];
      if (status && !validStatuses.includes(status)) {
        return res.status(400).json({ error: 'Invalid status. Must be open, in_progress, queued, or done.' });
      }

      // ── Ticket dependencies (9dacab1a) ──
      // The admin REST path is the HUMAN writer for dependsOnTicketIds: an
      // owner gates one ticket on another (same validation as the tool path —
      // unknown blocker 404, self-reference 400, cycle 409). The validated
      // list lands in the row's context Json (the ticket-side home for
      // dispatch state — dispatchedTo / family / verification live there).
      //
      // ROUND-1 REVIEW (F7/F8/F9): the branch no longer early-returns on
      // success — deps + status/adminNote/priority apply in ONE update; the
      // context write is optimistic-concurrency-guarded (expectContext, one
      // fresh-read retry, then a clean 409); and a DISPATCHED row is refused
      // (reason dispatched_elsewhere) before any validation, mirroring the
      // tool path — a live lane's row is its lane's, deps or no deps.
      if (dependsOnTicketIds !== undefined) {
        const { setTicketDependencies } = await import('./feedback/ticket-priority');
        const { getFeedbackTicketById } = await import('./feedback/feedback.service');
        const loadTicket = async (depId: string) => {
          const r = await getFeedbackTicketById(depId).catch(() => null);
          return r && r.ok ? (r.ticket as any) : null;
        };
        // F9: refuse a dispatched row first — deps gate UNdispatched tickets
        // only (the drain's reclaim paths own dispatched rows; gating a live
        // row would strand it behind its own blockers).
        const selfRow = await prisma.userFeatureRequest.findUnique({ where: { id }, select: { id: true, context: true } });
        if (selfRow) {
          const selfCtx = (selfRow.context ?? {}) as Record<string, unknown>;
          const selfDispatchedTo = typeof selfCtx.dispatchedTo === 'string' ? selfCtx.dispatchedTo.trim() : '';
          if (selfDispatchedTo) {
            return res.status(409).json({ error: `Ticket ${id} is dispatched to a lane (${selfDispatchedTo.slice(0, 8)}) — dependencies gate tickets that are NOT on a lane. Wait for the lane to finish (or close/stall), then gate it.` });
          }
        }
        const verdict = await setTicketDependencies(id, dependsOnTicketIds, loadTicket);
        if (!verdict.ok) {
          return res.status(verdict.status).json({ error: verdict.error });
        }
        const nextList = verdict.dependsOnTicketIds;
        const prevCtx = (selfRow?.context ?? {}) as Record<string, unknown>;
        const nextCtx: Record<string, unknown> = nextList.length
          ? { ...prevCtx, dependsOnTicketIds: nextList }
          : (() => { const { dependsOnTicketIds: _drop, ...rest } = prevCtx; return rest; })();
        // F8: guard the context write on the context this handler read. ONE
        // fresh-read retry on a conflict; a second miss is a real race — 409.
        const applyDeps = async (ctxToWrite: Record<string, unknown>, expect: unknown): Promise<boolean> => {
          // Prisma on this stack (client 7.x + PrismaPg driver adapter): a
          // SQL-NULL context matches NEITHER `equals: {}` NOR `equals: null`
          // inside one filter — only `equals: Prisma.AnyNull` does (verified
          // against a real Postgres, ticket 696d4346, 2026-10-28; the
          // guarded write in feedback.service updateFeedbackTicket carries
          // the same fix with the full evidence note).
          const expectCtx = (expect && typeof expect === 'object' && !Array.isArray(expect))
            ? expect as Record<string, unknown> : {};
          const guarded = Object.keys(expectCtx).length === 0
            ? { id, OR: [{ context: { equals: {} as any } }, { context: { equals: Prisma.AnyNull } }] }
            : { id, context: { equals: expectCtx as any } };
          const res2 = await prisma.userFeatureRequest.updateMany({
            where: guarded as any,
            data: {
              context: ctxToWrite as any,
              ...(status !== undefined ? { status } : {}),
              ...(adminNote !== undefined ? { adminNote } : {}),
              ...(priority !== undefined ? { priority } : {}),
            },
          });
          return res2.count > 0;
        };
        let landed = await applyDeps(nextCtx, prevCtx);
        if (!landed) {
          const freshRow = await prisma.userFeatureRequest.findUnique({ where: { id }, select: { context: true } });
          const freshCtx = (freshRow?.context ?? {}) as Record<string, unknown>;
          // ROUND-2 B2 (ticket 19e0c050): re-run the dispatched gate against
          // the FRESH context before the retry — between the first read and
          // this one the dispatcher may have stamped dispatchedTo (the
          // concurrent write is exactly what makes the guard miss). Retrying
          // blind would write deps onto a row a lane now owns. Refuse;
          // nothing was mutated.
          const freshDispatchedTo = typeof freshCtx.dispatchedTo === 'string' ? freshCtx.dispatchedTo.trim() : '';
          if (freshDispatchedTo) {
            return res.status(409).json({ error: `Ticket ${id} was dispatched to a lane (${freshDispatchedTo.slice(0, 8)}) while the dependencies were being written — the write was abandoned and nothing was mutated. Dependencies gate tickets that are NOT on a lane; wait for the lane to finish (or close/stall), then gate it.` });
          }
          const retryCtx: Record<string, unknown> = nextList.length
            ? { ...freshCtx, dependsOnTicketIds: nextList }
            : (() => { const { dependsOnTicketIds: _drop, ...rest } = freshCtx; return rest; })();
          landed = await applyDeps(retryCtx, freshCtx);
          if (!landed) {
            return res.status(409).json({ error: 'The ticket changed while the dependencies were being written — reload it and retry.' });
          }
        }
        logger.info(`Admin set ticket ${id} dependencies: ${nextList.length ? nextList.map((x: string) => x.slice(0, 8)).join(', ') : '(cleared)'}`);
        // The updated row (deps + any sibling fields) for the UI.
        const updated = await prisma.userFeatureRequest.findUnique({ where: { id } });
        return res.json({ success: true, data: { ...updated, dependsOnTicketIds: nextList } });
      }

      const updated = await prisma.userFeatureRequest.update({
        where: { id },
        data: {
          ...(status    !== undefined && { status }),
          ...(adminNote !== undefined && { adminNote }),
          ...(priority  !== undefined && { priority }),
        },
      });

      logger.info(`Admin updated feature request ${id}: status=${status}, hasNote=${!!adminNote}`);
      res.json({ success: true, data: updated });
    } catch (error: any) {
      if (error.code === 'P2025') {
        return res.status(404).json({ error: 'Feature request not found' });
      }
      next(error);
    }
  }

  /**
   * GET /api/crossmodel/admin/feature-requests/held
   * The tickets the owner-only ticket-lane rule HOLDS (another account's, no
   * admin approval yet) — Account → Admin → Feedback (audit 2026-10-08 W5-1a).
   */
  async adminListHeldFeatureRequests(req: Request, res: Response, next: NextFunction) {
    try {
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }
      const { listHeldTickets } = await import('./feedback/ticket-dispatch.service');
      const { ownerResolved, degraded, error: listError, tickets } = await listHeldTickets();
      res.json({ success: true, data: tickets, ownerResolved, degraded, error: listError, total: tickets.length });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/crossmodel/admin/feature-requests/:id/approve-dispatch
   * Body: { approved?: boolean } (default true; false revokes). An admin
   * approves a HELD ticket for an auto-merging ticket lane — sets
   * context.dispatchApproved (+ by / at), audited (audit 2026-10-08 W5-1a).
   */
  async adminApproveFeatureRequestDispatch(req: Request, res: Response, next: NextFunction) {
    try {
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }
      const { approveTicketForLane } = await import('./feedback/ticket-dispatch.service');
      const approved = (req.body as { approved?: unknown } | undefined)?.approved !== false;
      const r = await approveTicketForLane({ ticketId: String(req.params.id ?? ''), adminUserId: req.user!.id, approved });
      if (!r.ok) return res.status(r.status).json({ error: r.error });
      res.json({ success: true, data: r.ticket, changed: r.changed });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/crossmodel/admin/feedback/:id/resolve
   * Mark a MessageFeedback item as resolved (admin only).
   * Body: { resolved: boolean }
   */
  async adminResolveFeedback(req: Request, res: Response, next: NextFunction) {
    try {
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }

      const { id } = req.params;
      const { resolved = true } = req.body as { resolved?: boolean };

      const updated = await prisma.messageFeedback.update({
        where: { id },
        data: { resolved: Boolean(resolved) },
      });

      logger.info(`Admin ${resolved ? 'resolved' : 'reopened'} feedback ${id}`);
      res.json({ success: true, data: updated });
    } catch (error: any) {
      if (error.code === 'P2025') {
        return res.status(404).json({ error: 'Feedback item not found' });
      }
      next(error);
    }
  }

  /**
   * GET /api/crossmodel/feedback/summary
   * Returns aggregate feedback data for the autopilot to read.
   * Counts by type/reason + recent unresolved comments.
   */
  async getFeedbackSummary(req: Request, res: Response, next: NextFunction) {
    try {
      // Admin-only endpoint — reject non-admin users
      // NOTE: Prisma Role enum is 'ADMIN' (uppercase) — match exactly
      if ((req as any).user?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Forbidden: admin access required' });
      }

      const [byType, byReason, recent] = await Promise.all([
        // Count by type (last 30 days)
        prisma.messageFeedback.groupBy({
          by: ['type'],
          _count: { type: true },
          where: { createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
        }),

        // Count by reason (last 30 days, non-null reasons)
        prisma.messageFeedback.groupBy({
          by: ['reason'],
          _count: { reason: true },
          where: {
            reason: { not: null },
            createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
          },
          orderBy: { _count: { reason: 'desc' } },
          take: 10,
        }),

        // Most recent unresolved items with comments
        prisma.messageFeedback.findMany({
          where: {
            resolved: false,
            type: { in: ['thumbs_down', 'report'] },
            createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            type: true,
            reason: true,
            comment: true,
            modelSet: true,
            chatId: true,
            createdAt: true,
          },
        }),
      ]);

      res.json({
        success: true,
        summary: {
          byType: byType.reduce((acc, r) => ({ ...acc, [r.type]: r._count.type }), {} as Record<string, number>),
          byReason: byReason.reduce((acc, r) => r.reason ? { ...acc, [r.reason]: r._count.reason } : acc, {} as Record<string, number>),
          total: byType.reduce((sum, r) => sum + r._count.type, 0),
          recentUnresolved: recent,
        },
      });
    } catch (error: any) {
      logger.error('getFeedbackSummary error:', error.message);
      res.status(500).json({ error: 'Failed to get feedback summary' });
    }
  }
}
