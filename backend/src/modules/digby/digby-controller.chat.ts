/**
 * DigbyController — preferences, chat CRUD / search / schedules, the profile stream and memory handlers.
 * Split out of digby.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto DigbyController there.
 */

import { Request, Response, NextFunction } from 'express';
import digbyService from './digby.service';
import * as platformService from './platform/platform.service';
import { subscribeChatEvents } from './platform/chat-events';
import { openSSEStream } from './coding/live-runs';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { resolveViewModeForRequest, isAdminViewer } from './view/view-mode';
import { minimalChatDto } from './view/minimal-view';
import contextService from './context.service';
// moonshotIntegration — still used by profileStream + consolidateMemory
import moonshotIntegration from './integrations/moonshot.integration';
import logger from '../../utils/logger';
import redisClient from '../../config/redis';
import {
  CreateChatInput, ListChatsQuery, ListChatChangesQuery, GetChatParams, GetChatQuery,
  CHAT_TRANSCRIPT_PAGE_DEFAULT, UpdateChatInput, UpdateChatParams, DeleteChatParams,
  MarkChatReadParams, MarkChatReadInput,
} from './digby.validation';
import prisma from '../../config/database';
import { isSupportedUiLocale, SUPPORTED_UI_LOCALES } from './ui-locale';
import { updateContextAsync } from './langgraph/memory.graph';
import { humanizeCron, projectCronOccurrences, validateCronExpr, validateTimezone } from './coding/cron-next';
import {
  buildUpdatedProfileInterviewState,
  clearProfileInterviewState,
  loadProfileInterviewState,
  normalizeProfileMode,
  parseProfileHistoryQuery,
  sanitizeProfileHistory,
  sanitizeProfileMessageText,
  saveProfileInterviewState,
  windowProfileHistoryForModel,
} from './profile-interview';

const CANONICAL_API_PREFIX = '/api/digby';

/**
 * Rewrite persisted inline base64 image parts on a plain-chat GET response to
 * lazy same-origin URLs (`/api/digby/chats/:id/messages/:messageId/image/:partIndex`)
 * matching `stripInlineImageData` on the coding GET path. Prevents historical
 * chats with multi-MB inline image parts from expanding V8 heap/JSON responses
 * on every GET /chats/:id. Parts that already carry a `url` are left untouched.
 */
export function stripChatInlineImageData(
  chatId: string,
  messages: Array<{ id?: string; parts?: unknown }> | undefined,
): void {
  if (!Array.isArray(messages)) return;
  for (const m of messages) {
    if (!m || typeof m.id !== 'string' || !m.id || !Array.isArray(m.parts)) continue;
    let changed = false;
    const nextParts = (m.parts as any[]).map((p, i) => {
      if (p && p.type === 'image' && typeof p.data === 'string' && p.data.length > 0 && !p.url) {
        changed = true;
        return {
          ...p,
          data: undefined,
          url: `${CANONICAL_API_PREFIX}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(m.id!)}/image/${i}`,
        };
      }
      return p;
    });
    if (changed) m.parts = nextParts;
  }
}

export class CrossModelChatHandlers {
  // ── User Preferences (model set) ──────────────────────────────────────────

  /**
   * GET /api/digby/preferences
   * Returns the user's current model set preference.
   */
  async getPreferences(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const prefs = await prisma.userPreferences.findUnique({ where: { userId } });
      // Seats govern sessions (2026-09-28): is the stored codingModel a pick the user
      // made THEMSELVES (context-store marker), and what does the Workspace default
      // seat resolve to right now — Account → Coding renders "Following the admin
      // seat (<model>)" when there is no explicit pick. Fail-open on both.
      const governance = await import('./coding/seat-governance').catch(() => null);
      const [codingModelExplicit, codingSeatModel] = governance
        ? await Promise.all([
          governance.isCodingModelExplicit(userId, prefs?.codingModel).catch(() => false),
          governance.resolveCodingSeatModel().catch(() => 'glm-5.3'),
        ])
        : [false, 'glm-5.3'];
      res.json({
        success: true,
        data: {
          modelSet: prefs?.modelSet || 'open_source',
          // Legacy aliases: stored kimi-k2.6 reads as kimi-k3 (2026-07-17 switch);
          // stored glm-5.2 reads as glm-5.3 (owner 2026-09-03 GLM-5.3 cutover);
          // stored deepseek-v4-pro reads as deepseek-flash (V4.1 Flash cutover 2026-09-10).
          codingModel: (prefs?.codingModel === 'kimi-k2.6' ? 'kimi-k3'
            : prefs?.codingModel === 'glm-5.2' ? 'glm-5.3'
            : prefs?.codingModel === 'deepseek-v4-pro' ? 'deepseek-flash'
            : prefs?.codingModel) || 'glm-5.3',
          codingModelExplicit,
          codingSeatModel,
          codingPermissionMode: prefs?.codingPermissionMode || 'auto', // platform default 'auto' since 2026-09-17 (owner oq_93a7e24c)
          // chatEngine was persisted by PUT + returned there, but OMITTED here —
          // so the Digby Agent toggle saved yet reverted to off on every reload
          // (the read never echoed the stored value). Owner-reported 2026-07-22.
          chatEngine: (prefs as any)?.chatEngine ?? '',
          devContainerEnabled: prefs?.devContainerEnabled ?? false,
          // SEC-8: the saved UI language — '' when the user never chose one.
          locale: prefs?.locale ?? '',
          // B2: Account preference toggles persisted on UserPreferences.
          followUpSuggestionsEnabled: (prefs as any)?.followUpSuggestionsEnabled ?? true,
          a11yLargeTargetsEnabled: (prefs as any)?.a11yLargeTargetsEnabled ?? false,
          ...(await import('./home-panels/home-visibility').then((m) => m.getHomeVisibilityPrefs(userId)).catch(() => ({ homeTaskBoardVisible: true, homeLivePanelsVisible: true }))),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/digby/preferences
   * Upsert the user's model set preference. Body: { modelSet: 'frontier' | 'open_source' }
   * (any subset of modelSet / coding fields / locale — SEC-8: 'en-CA' | 'fr-CA').
   */
  async updatePreferences(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const {
        modelSet,
        codingModel,
        codingPermissionMode,
        devContainerEnabled,
        locale,
        followUpSuggestionsEnabled,
        a11yLargeTargetsEnabled,
        homeTaskBoardVisible,
        homeLivePanelsVisible,
      } = req.body as {
        modelSet?: string;
        codingModel?: string;
        codingPermissionMode?: string;
        devContainerEnabled?: boolean;
        locale?: unknown;
        followUpSuggestionsEnabled?: unknown;
        a11yLargeTargetsEnabled?: unknown;
        homeTaskBoardVisible?: boolean;
        homeLivePanelsVisible?: boolean;
      };

      if (modelSet !== undefined && modelSet !== 'frontier' && modelSet !== 'open_source') {
        return res.status(400).json({ success: false, message: 'modelSet must be "frontier" or "open_source"' });
      }
      // Digby Code: open-source models ONLY. (kimi-k2.6 → kimi-k3, 2026-07-17;
      // glm-5.2 → glm-5.3, owner 2026-09-03; stored legacy prefs are mapped
      // forward on read, new writes must use the current ids — glm-5.2 is
      // still ACCEPTED here so in-flight clients don't 400 mid-rollout, and is
      // normalized forward at resolution time.)
      const OS_CODING = ['glm-5.3', 'glm-5.2', 'deepseek-flash', 'deepseek-v4-pro', 'kimi-k3'];
      // '' = "follow the admin's Workspace default seat" (seats govern sessions, 2026-09-28).
      if (codingModel !== undefined && codingModel !== '' && !OS_CODING.includes(codingModel)) {
        // Digby Edge (Phase 2): a '<label>:<modelId>' spec is accepted when it
        // resolves to an enabled, coding-capable custom endpoint model.
        const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
        const reg = await resolveRegistryModel(codingModel, userId).catch(() => null);
        if (!reg?.coding) {
          return res.status(400).json({ success: false, message: `codingModel must be one of ${OS_CODING.join(', ')} or a "<label>:<modelId>" custom endpoint model` });
        }
      }
      if (codingPermissionMode !== undefined && !['auto', 'plan', 'ask'].includes(codingPermissionMode)) {
        return res.status(400).json({ success: false, message: 'codingPermissionMode must be auto|plan|ask' });
      }
      if (devContainerEnabled !== undefined && typeof devContainerEnabled !== 'boolean') {
        return res.status(400).json({ success: false, message: 'devContainerEnabled must be a boolean' });
      }
      // SEC-8: only a supported UI locale is stored (never the dev pseudo-locale).
      if (locale !== undefined && !isSupportedUiLocale(locale)) {
        return res.status(400).json({ success: false, message: `locale must be one of ${SUPPORTED_UI_LOCALES.join(', ')}` });
      }
      if (followUpSuggestionsEnabled !== undefined && typeof followUpSuggestionsEnabled !== 'boolean') {
        return res.status(400).json({ success: false, message: 'followUpSuggestionsEnabled must be a boolean' });
      }
      if (a11yLargeTargetsEnabled !== undefined && typeof a11yLargeTargetsEnabled !== 'boolean') {
        return res.status(400).json({ success: false, message: 'a11yLargeTargetsEnabled must be a boolean' });
      }
      // Home screen panel visibility toggles (Task board "Waiting on you" & Live panels).
      if (homeTaskBoardVisible !== undefined && typeof homeTaskBoardVisible !== 'boolean') {
        return res.status(400).json({ success: false, message: 'homeTaskBoardVisible must be a boolean' });
      }
      if (homeLivePanelsVisible !== undefined && typeof homeLivePanelsVisible !== 'boolean') {
        return res.status(400).json({ success: false, message: 'homeLivePanelsVisible must be a boolean' });
      }
      // 2026-07-23 agentic-only cutover: chatEngine is no longer validated or
      // persisted — every chat runs the agent engine now. The column stays in
      // the schema (old clients still send/read the key; it is accepted and
      // ignored here, and echoed from storage below).

      const data: any = {};
      if (modelSet !== undefined) data.modelSet = modelSet;
      if (codingModel !== undefined) data.codingModel = codingModel;
      if (codingPermissionMode !== undefined) data.codingPermissionMode = codingPermissionMode;
      if (devContainerEnabled !== undefined) data.devContainerEnabled = devContainerEnabled;
      if (locale !== undefined) data.locale = locale;
      if (followUpSuggestionsEnabled !== undefined) data.followUpSuggestionsEnabled = followUpSuggestionsEnabled;
      if (a11yLargeTargetsEnabled !== undefined) data.a11yLargeTargetsEnabled = a11yLargeTargetsEnabled;

      const prefs = await prisma.userPreferences.upsert({
        where: { userId },
        update: data,
        create: { userId, ...data },
      });
      // A permission mode the user set THEMSELVES (cohesive chat live fixes
      // 2026-09-28, platform/human-spawn.ts): marks the preference DELIBERATE
      // so a human-turn spawn honours a non-auto choice — a stored pre-flip
      // 'ask' default that was never chosen does not cripple the user's ask.
      if (codingPermissionMode !== undefined) {
        void import('./platform/human-spawn').then((m) => m.markPermissionModeExplicit(userId, codingPermissionMode, 'settings')).catch(() => {});
      }
      // Seats govern sessions (2026-09-28): a coding model saved here is an EXPLICIT pick
      // (the marker names the stored value); '' / the schema default clears the marker so
      // the admin's Workspace default seat governs the user's sessions again.
      if (codingModel !== undefined) {
        await import('./coding/seat-governance').then((m) => m.markCodingModelExplicit(userId, codingModel, 'settings')).catch(() => {});
      }

      // Refresh the Redis modelSet cache when it changed (see 2026-06-20 note).
      if (modelSet !== undefined) {
        redisClient.setEx(`user:modelset:${userId}`, 60, modelSet).catch(() => {});
      }

      // Home screen panel visibility (persisted in context-store; zero Prisma schema edits).
      const homeVisibility =
        homeTaskBoardVisible !== undefined || homeLivePanelsVisible !== undefined
          ? await import('./home-panels/home-visibility').then((m) =>
              m.updateHomeVisibilityPrefs(userId, { homeTaskBoardVisible, homeLivePanelsVisible }),
            )
          : await import('./home-panels/home-visibility')
              .then((m) => m.getHomeVisibilityPrefs(userId))
              .catch(() => ({ homeTaskBoardVisible: true, homeLivePanelsVisible: true }));

      logger.info(`Preferences updated: userId=${userId} ${JSON.stringify({ ...data, ...(homeTaskBoardVisible !== undefined ? { homeTaskBoardVisible } : {}), ...(homeLivePanelsVisible !== undefined ? { homeLivePanelsVisible } : {}) })}`);
      res.json({
        success: true,
        data: {
          modelSet: prefs.modelSet,
          codingModel: prefs.codingModel,
          codingPermissionMode: prefs.codingPermissionMode,
          chatEngine: (prefs as any).chatEngine ?? '',
          devContainerEnabled: prefs.devContainerEnabled ?? false,
          locale: prefs.locale ?? '',
          followUpSuggestionsEnabled: (prefs as any).followUpSuggestionsEnabled ?? true,
          a11yLargeTargetsEnabled: (prefs as any).a11yLargeTargetsEnabled ?? false,
          ...homeVisibility,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/digby/jobs — list all schedules/jobs owned by the caller. */
  async listJobs(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const jobs = await platformService.listSchedules({ userId });
      return res.json({ success: true, data: { jobs, schedules: jobs } });
    } catch (error) {
      return next(error);
    }
  }

  /** POST /api/digby/jobs/preview — read-only dry-run cron/timezone schedule preview. */
  async previewJob(req: Request, res: Response, next: NextFunction) {
    try {
      const { cronExpr, timezone, prompt } = req.body as {
        cronExpr: string;
        timezone?: string;
        prompt?: string;
      };
      const rawTz = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'UTC';
      const promptStr = typeof prompt === 'string' ? prompt : '';
      const mentionsExternalAction = /\b(send|email|reply|post|tweet|slack|message|delete|pay|charge|book|invite|cancel|transfer|publish)\b/i.test(promptStr);
      const safetySummary = mentionsExternalAction
        ? 'Unattended runs stay draft-only and honor your Approvals rules — external actions (such as sending emails or messages) are drafted or held for your confirmation before anything is sent.'
        : 'Unattended runs stay draft-only and honor your Approvals rules — Digby prepares updates and drafts without sending messages or changing external records unless you approve.';

      const tzCheck = validateTimezone(rawTz);
      if (!tzCheck.valid || !tzCheck.normalized) {
        return res.json({
          success: true,
          data: { valid: false, error: tzCheck.error || 'Invalid timezone', cronHuman: null, timezone: rawTz, nextRuns: [], safetySummary },
        });
      }
      const cronCheck = validateCronExpr(cronExpr);
      if (!cronCheck.valid || !cronCheck.normalized) {
        return res.json({
          success: true,
          data: { valid: false, error: cronCheck.error || 'Invalid cron expression', cronHuman: null, timezone: tzCheck.normalized, nextRuns: [], safetySummary },
        });
      }
      const nextRuns = projectCronOccurrences(cronCheck.normalized, tzCheck.normalized, new Date(), 3);
      const cronHuman = humanizeCron(cronCheck.normalized, tzCheck.normalized);
      return res.json({
        success: true,
        data: { valid: true, cronHuman, timezone: tzCheck.normalized, nextRuns, safetySummary },
      });
    } catch (error) {
      return next(error);
    }
  }

  /** POST /api/digby/jobs — create a named/clock-time or interval job on a chat. */
  async createJob(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { chatId, prompt, kind, intervalSec, maxRuns, name, cronExpr, timezone } = req.body as {
        chatId?: string;
        prompt: string;
        kind?: 'once' | 'recurring';
        intervalSec?: number;
        maxRuns?: number;
        name?: string | null;
        cronExpr?: string | null;
        timezone?: string | null;
      };
      let targetChatId = chatId;
      if (!targetChatId) {
        const firstLine = prompt.trim().split('\n')[0]?.trim() || 'Routine';
        const chatTitle = (name?.trim() || firstLine).slice(0, 120) || 'Routine';
        const chat = await platformService.createChat({ userId, title: chatTitle, mode: 'auto' });
        targetChatId = (chat as { id: string }).id;
        if (prisma.crossModelChat) {
          await prisma.crossModelChat.update({
            where: { id: targetChatId },
            data: { lastHumanActivityAt: new Date() },
          }).catch(() => {});
        }
      }
      const job = await platformService.scheduleChatRun({
        userId,
        chatId: targetChatId,
        prompt,
        kind: kind ?? 'recurring',
        ...(intervalSec !== undefined ? { intervalSec } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(cronExpr !== undefined ? { cronExpr } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
        promptSetBy: 'user',
        ownerSubscribed: true,
      });
      return res.status(201).json({ success: true, data: { job, schedule: job } });
    } catch (error) {
      return next(error);
    }
  }

  /** PATCH /api/digby/jobs/:id — edit name/prompt/cadence/clock-time and/or pause/resume. */
  async updateJob(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as { id: string };
      const { enabled, prompt, intervalSec, name, cronExpr, timezone } = req.body as {
        enabled?: boolean;
        prompt?: string;
        intervalSec?: number;
        name?: string | null;
        cronExpr?: string | null;
        timezone?: string | null;
      };
      const existing = await platformService.getSchedule({ userId, id });
      if (!existing) return res.status(404).json({ error: 'Job not found' });

      let schedule: any = existing;
      let warning: string | undefined;
      if (prompt !== undefined || intervalSec !== undefined || name !== undefined || cronExpr !== undefined || timezone !== undefined) {
        const upd = await platformService.updateSchedule({
          userId,
          id: existing.id,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(intervalSec !== undefined ? { intervalSec } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(cronExpr !== undefined ? { cronExpr } : {}),
          ...(timezone !== undefined ? { timezone } : {}),
          promptSetBy: 'user',
        });
        if (!upd.ok || !upd.schedule) {
          return res.status(400).json({ error: upd.error || 'Job update refused' });
        }
        schedule = upd.schedule;
        warning = upd.warning;
      }
      if (enabled !== undefined) {
        const toggled = await platformService.setChatScheduleEnabled({
          userId,
          chatId: existing.sessionId,
          scheduleId: existing.id,
          enabled,
        });
        schedule = { ...toggled.schedule, sessionId: existing.sessionId };
      }
      return res.json({
        success: true,
        data: { job: schedule, schedule, ...(warning ? { warning } : {}) },
      });
    } catch (error) {
      return next(error);
    }
  }

  /** DELETE /api/digby/jobs/:id — cancel (disable) one of the caller's jobs. */
  async deleteJob(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as { id: string };
      const ok = await platformService.cancelSchedule({ userId, id });
      if (!ok) return res.status(404).json({ error: 'Job not found' });
      return res.json({ success: true, data: { cancelled: true } });
    } catch (error) {
      return next(error);
    }
  }

  /** POST /api/digby/jobs/:id/run — trigger one of the caller's jobs immediately on demand. */
  async runJobNow(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as { id: string };
      const result = await platformService.runScheduleNow({ userId, id });
      return res.json({ success: true, data: { ...result, job: result.schedule } });
    } catch (error) {
      return next(error);
    }
  }

  async createChat(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { title, mode } = req.body as CreateChatInput;
      const projectId = req.body.projectId || null;
      const ghostMode = req.body.ghostMode === true;

      // P1: platform.service owns creation (+ authz for project chats) — one
      // implementation shared with the agent platform tools.
      const chat = await platformService.createChat({ userId, title, mode, projectId, ghostMode });

      res.status(201).json({
        success: true,
        data: chat,
        message: 'Chat created successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List chats
   */
  async listChats(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { page, limit, archived } = req.query as unknown as ListChatsQuery;

      // ?archived=true = the Archived browse view; default excludes archived rows
      // and stale 0-message orphaned plain chats (filtered inside platformService.listChats).
      const result = await platformService.listChats({ userId, page, limit, ...(archived ? { archived: true } : {}) });

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/chats/changes?since=<ISO>&limit=<n> — the sidebar's
   * live delta (ticket d6b2eef5): every chat the caller can see whose
   * updatedAt is at/after `since`, newest first, in the SAME row shape as
   * GET /chats (lineage-completed, running / attention / schedule flags), so a
   * supervisor-spawned session shows up in the open sidebar without a reload
   * and a renamed / re-parented / re-foldered row refreshes in place. The
   * client keeps the newest updatedAt it has seen as the next watermark — no
   * server clock is involved.
   * includeArchived=1 (ticket 6201e0ee): ALSO rows that just got archived (a
   * supervisor lane's archive_chat bumps updatedAt, but the archived row
   * left the DEFAULT list, so the feed could never report it — the sidebar's
   * row lingered until a manual refresh). The client filters what it renders
   * by archivedAt exactly as the live list does; the feed is a superset.
   */
  async listChatChanges(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { since, limit } = req.query as unknown as ListChatChangesQuery;
      // includeArchived: the push-kicked delta must see OTHER lanes' archives
      // (6201e0ee) — own-action archives are already optimistically patched.
      const includeArchived = (req.query as any).includeArchived === '1' || (req.query as any).includeArchived === 'true';
      const result = await platformService.listChats({ userId, page: 1, limit, updatedAfter: new Date(since), ...(includeArchived ? { archivedAny: true } : {}) });
      res.json({ success: true, data: { chats: result.chats, total: result.pagination.total } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/chats/events — per-user SSE stream of chat-list
   * invalidation notices (ticket 6201e0ee). The sidebar keeps this open
   * (EventSource, ?token= auth); each notice is a HINT to re-run the existing
   * /chats/changes delta fetch — it carries no chat data, so authorization
   * and row shape stay in exactly one place (the list path). Emissions fire
   * on the platform.service chat mutations (create/rename/move/archive/
   * restore/session-spawn) from ANY box — the Redis leg crosses boxes behind
   * the ALB.
   */
  async chatEvents(req: Request, res: Response, _next: NextFunction) {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const unsubscribe = subscribeChatEvents(userId, (event) => {
      if (res.writableEnded) return;
      try { res.write(`data: ${JSON.stringify({ type: 'chat-list-changed', data: event })}\n\n`); } catch { /* viewer gone */ }
    });
    const heartbeat = openSSEStream(res);
    // A ready event so the client can tell "connected" from "connecting".
    try { res.write(`data: ${JSON.stringify({ type: 'ready', data: { userId } })}\n\n`); } catch { /* viewer gone */ }
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  }

  /**
   * POST /api/digby/chats/:id/archive — archive a chat (owner-only,
   * matching delete's access level). The chat leaves the default lists/search
   * but still loads by direct id; restore below is the lossless inverse.
   * Refusals (409: run active / enabled schedules) ride next(error).
   */
  async archiveChat(req: Request, res: Response, next: NextFunction) {
    try {
      // The owner's own Archive button (second review fixer 2026-10-21): the cascade keeps its owner-wide semantics.
      const result = await platformService.archiveChat({ userId: req.user!.id, chatId: req.params.id, archived: true, ownerAction: true });
      res.json({ success: true, data: result, message: 'Chat archived' });
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/digby/chats/:id/restore — clear the archive stamp (owner-only). */
  async restoreChat(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await platformService.archiveChat({ userId: req.user!.id, chatId: req.params.id, archived: false });
      res.json({ success: true, data: result, message: 'Chat restored' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/digby/chats/search?q=... — deep search across ALL the
   * caller's own chats, by chat title AND message content (case-insensitive).
   * Returns ranked, capped results for the sidebar search box. Inline-validated
   * (the same idiom as listChatSchedules): an empty / too-short query returns an
   * empty result set rather than 400 — the box calls this on every keystroke, so
   * a blank/1-char box must never error. Scoped to req.user.id in the service.
   */
  async searchChats(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const q = String(req.query.q ?? '').trim();
      // <2 chars: not worth a full-table substring scan; return empty quietly.
      if (q.length < 2) {
        return res.json({ success: true, data: { results: [], query: q } });
      }
      const bounded = q.slice(0, 200); // guard against pathological long inputs
      const { results } = await digbyService.searchChatsAndMessages(userId, bounded);
      return res.json({ success: true, data: { results, query: bounded } });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * GET /api/digby/chats/:id/schedules — the chat's schedule rows (both
   * enabled and terminal), powering the session panel's Schedules section for
   * ANY chat (coding or plain). Same access rule as streamChatRun (owner or
   * project member, read level — 404 without existence leak), via the cheap
   * getChatAccess lookup rather than getChatById (a poll endpoint must not
   * load the whole transcript).
   */
  async listChatSchedules(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const chatId = String(req.params.id || '');
      if (!chatId) return res.status(400).json({ error: 'chat id is required' });
      const { access, exists } = await digbyService.getChatAccess(chatId, userId);
      if (!exists || access === 'none') return res.status(404).json({ error: 'Chat not found' });
      // Dynamic import: schedule.service pulls config/redis — the same lazy
      // boundary the other coding-module touches in this controller use.
      const { listSchedules } = await import('./coding/schedule.service');
      return res.json({ success: true, data: { schedules: await listSchedules(chatId) } });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * DELETE /api/digby/chats/:id/schedules/:scheduleId — cancel (disable)
   * one schedule on this chat, NO confirmation round-trip (owner directive
   * 2026-09-02: "you need to be able to delete or cancel them without
   * asking" — the UI offers a short Undo instead). Owner-only: unlike the
   * read-level GET above, stopping a cadence acts AS the chat (schedules fire
   * with the owner's identity). The exact cancel_schedule tool semantics —
   * lastStatus 'cancelled', schedule_disabled hook event (supervisor-audible),
   * 'schedule.cancel' Activity audit — live in platformService.cancelChatSchedule;
   * the response carries the deaf-lane warning when the chat is left with no
   * enabled schedules.
   */
  async cancelChatSchedule(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id, scheduleId } = req.params as { id: string; scheduleId: string };
      const result = await platformService.cancelChatSchedule({ userId, chatId: id, scheduleId });
      return res.json({ success: true, data: result });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * PATCH /api/digby/chats/:id/schedules/:scheduleId {enabled} — pause
   * (false) / resume (true) one schedule on this chat. Owner-only, same gate
   * as the cancel above. Resume recomputes a stale nextRunAt (never an
   * immediate catch-up fire), re-checks the active-schedule cap, and refuses
   * completed schedules (409 with the honest reason); it also serves as the
   * Undo for a just-cancelled row (cancel persists as enabled:false — nothing
   * is destroyed). See platformService.setChatScheduleEnabled.
   */
  async updateChatSchedule(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id, scheduleId } = req.params as { id: string; scheduleId: string };
      const { enabled } = req.body as { enabled: boolean };
      const result = await platformService.setChatScheduleEnabled({ userId, chatId: id, scheduleId, enabled });
      return res.json({ success: true, data: result });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Get chat by ID
   */
  async getChat(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as GetChatParams;
      // Opt-in transcript paging & Phase 4 settingsPolicy projection
      const { messageLimit, messagesBefore, include } = req.query as unknown as GetChatQuery;

      const chat = await digbyService.getChatById(id, userId, 'read', {
        messageLimit: messageLimit ?? CHAT_TRANSCRIPT_PAGE_DEFAULT,
        messagesBefore,
      });
      // P5-B: the FE branches on the coding CAPABILITY (CodeSessionView vs
      // chat view) — expose it on the DTO (single chat → direct lookup).
      // Cross-client read cursor loads in parallel (fail-open: never blocks open).
      const [{ getChatCapability }, readCursor] = await Promise.all([
        import('./coding/coding-data.service'),
        import('./chat-read-cursor.service').then((m) => m.getChatReadCursor(userId, id)).catch(() => null),
      ]);
      const cap = await getChatCapability(chat).catch(() => null);

      // Minimal view (2026-10-16, view/minimal-view.ts): machinery never leaves the server for this viewer.
      const viewChat: any = (await resolveViewModeForRequest(req as any)) === 'minimal' ? minimalChatDto(chat) : chat;
      stripChatInlineImageData(id, viewChat?.messages);
      // CHAT-11: the chat's assistant (header chip + empty-chat starters) — only
      // while the caller may still see it; otherwise the chat reads as normal.
      const assistantId = (chat as { assistantId?: string | null }).assistantId ?? null;
      const [assistant, settingsPolicy] = await Promise.all([
        assistantId
          ? import('./assistants/assistant-runtime').then((m) => m.chatAssistantSummary(assistantId, userId)).catch(() => null)
          : Promise.resolve(null),
        include === 'settingsPolicy'
          ? import('./platform/chat-posture-lock')
              .then((m) =>
                m.loadEffectiveChatSettingsPolicy(
                  chat as any,
                  { userId, isChild: (req.user as any)?.isChild === true },
                  { hasWorkspaceState: cap?.hasWorkspaceState ?? false, codeCapable: cap?.codeCapable ?? false },
                ),
              )
              .catch(() => null)
          : Promise.resolve(undefined),
      ]);

      res.json({
        success: true,
        data: {
          ...viewChat,
          assistant,
          codeCapable: cap?.codeCapable ?? false,
          hasWorkspaceState: cap?.hasWorkspaceState ?? false,
          readCursor,
          ...(settingsPolicy !== undefined && settingsPolicy !== null ? { settingsPolicy } : {}),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Lazy binary for a plain-chat transcript image part — `getChat` strips inline
   * base64 into `/api/digby/chats/:id/messages/:messageId/image/:partIndex` so
   * the transcript payload stays bounded while `<img>` fetches bytes on render
   * under the same owner/member read access rule as `getChat`.
   */
  async getChatMessageImage(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id, messageId, partIndex } = req.params;
      const { access, exists } = await digbyService.getChatAccess(id, userId);
      if (!exists || access === 'none') {
        return res.status(404).json({ error: 'Chat not found' });
      }
      const idx = Number.parseInt(partIndex, 10);
      if (!Number.isInteger(idx) || idx < 0 || String(idx) !== partIndex) {
        return res.status(400).json({ error: 'Invalid part index' });
      }
      const row = await prisma.crossModelMessage.findUnique({
        where: { id: messageId },
        select: { chatId: true, parts: true },
      });
      if (!row || row.chatId !== id) {
        return res.status(404).json({ error: 'Message not found' });
      }
      const part = Array.isArray(row.parts) ? (row.parts as any[])[idx] : null;
      if (!part || part.type !== 'image' || typeof part.data !== 'string' || !part.data) {
        return res.status(404).json({ error: 'Image not found' });
      }
      const buf = Buffer.from(part.data, 'base64');
      res.setHeader('Content-Type', typeof part.mediaType === 'string' && part.mediaType ? part.mediaType : 'application/octet-stream');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(buf);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /chats/:id/lead-model — the composer's model picker (CHAT-3): the
   * chat's stored lead pick + the models the write gate accepts for this user.
   * The write itself stays PUT /chats/:id { leadModel } (updateChat below).
   * A non-admin (owner decision 2026-11-19: the picker is admin-only, in every
   * view mode) or a minimal-view viewer gets `available: false` — model ids
   * never leave the server for them (view/minimal-view.ts).
   */
  async getChatLeadModel(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as GetChatParams;
      const admin = isAdminViewer(req.user as any);
      const minimal = (await resolveViewModeForRequest(req as any)) === 'minimal';
      const data = await digbyService.getChatLeadModelView(id, userId, { minimal, admin });
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update chat (rename; move between projects via projectId)
   */
  async updateChat(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as UpdateChatParams;
      const data = req.body as UpdateChatInput;

      // P1: rename → platform.service.renameChat; move (projectId present) →
      // platform.service.moveChat; a bare mode change keeps the legacy path.
      // All three share the one authz implementation with the platform tools.
      let chat;
      // Fields the rename / move paths do not carry (2026-10-04 — a {title, leadModel} PUT used to apply the rename
      // and silently drop the lead pick; a move dropped standing instructions the same way).
      const rest = {
        ...(data.leadModel !== undefined ? { leadModel: data.leadModel } : {}),
        ...(data.systemPrompt !== undefined ? { systemPrompt: data.systemPrompt } : {}),
        // Ghost mode (owner 2026-10-22): flips with a rename / move the same
        // way — the posture must survive a re-file into a folder.
        ...(data.ghostMode !== undefined ? { ghostMode: data.ghostMode } : {}),
      };
      if (data.projectId !== undefined) {
        chat = await platformService.moveChat({ userId, chatId: id, projectId: data.projectId ?? null });
        // A mode change may ride along with a move — apply it through the same path.
        if (data.mode !== undefined || data.title !== undefined || Object.keys(rest).length) {
          chat = await digbyService.updateChat(id, userId, { ...(data.title !== undefined ? { title: data.title } : {}), ...(data.mode !== undefined ? { mode: data.mode } : {}), ...rest });
        }
      } else if (data.title !== undefined && data.mode === undefined) {
        chat = await platformService.renameChat({ userId, chatId: id, title: data.title });
        if (Object.keys(rest).length) chat = await digbyService.updateChat(id, userId, rest);
      } else {
        chat = await digbyService.updateChat(id, userId, data);
      }

      res.json({
        success: true,
        data: chat,
        message: 'Chat updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /chats/:id/read — record monotonic per-user last-read cursor
   * (lastReadMessageId / lastReadAt) so web, desktop, and mobile clients
   * resume at the last unread message with "Jump to latest".
   */
  async markChatRead(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as MarkChatReadParams;
      const body = req.body as MarkChatReadInput;
      const { access, exists } = await digbyService.getChatAccess(id, userId);
      if (!exists || access === 'none') {
        return res.status(404).json({ error: 'Chat not found' });
      }
      const { updateChatReadCursor } = await import('./chat-read-cursor.service');
      const readCursor = await updateChatReadCursor(userId, id, body);
      return res.json({ success: true, data: { readCursor } });
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Convert a plain chat to a coding session in place: attach the workspace
   * satellite (id == chat id); optionally move the chat into a target folder
   * first. Idempotent — re-converting returns the existing session.
   * Errors ride next(error) — the global errorHandler maps AppError (this
   * file's convention; a direct AppError import here would drag env.ts into
   * suites that mock the service graph).
   */
  async convertChatToCoding(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await platformService.convertChatToCoding({
        userId: req.user!.id,
        chatId: req.params.id,
        projectId: req.body?.projectId,
      });
      res.json({ success: true, data: session });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete chat
   */
  async deleteChat(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { id } = req.params as DeleteChatParams;

      const result = await platformService.deleteChat({ userId, chatId: id });

      res.json({
        success: true,
        message: result.message,
      });
    } catch (error) {
      next(error);
    }
  }

  // ── Profile Chat ───────────────────────────────────────────────────────────

  /**
   * GET /api/digby/profile/history
   *
   * Returns the caller's persisted profile interview transcript so returning
   * to /profile resumes the exact conversation instead of discarding it.
   */
  async getProfileHistory(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const state = await loadProfileInterviewState(req.user.id);
      res.json({
        success: true,
        data: state ?? {
          mode: 'setup',
          messages: [],
          profileComplete: false,
          updatedAt: null,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /api/digby/profile/history
   *
   * Clears the caller's saved profile interview transcript ("Start fresh
   * interview"). Saved UserMemory facts are untouched.
   */
  async clearProfileHistory(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      await clearProfileInterviewState(req.user.id);
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/profile/stream  (JSON body: { message, mode?, history? })
   * GET  /api/digby/profile/stream?message=...&history=...&token=... (legacy EventSource)
   *
   * SSE endpoint — Digby conducts a friendly profile interview.
   * Streams Digby's response, parses [MEMORY:key=value] tags inline,
   * saves extracted facts to UserMemory, strips tags before displaying, and
   * persists the transcript so the user can always continue the interview.
   */
  async profileStream(req: Request, res: Response, next: NextFunction) {
    let headersFlushed = false;
    let clientClosed = false;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const sendEvent = (type: string, data: any) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
    };

    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required. Please log in to use the profile feature.' });
        return;
      }
      const userId = req.user.id;
      const isPost = req.method === 'POST';
      const body = isPost && req.body && typeof req.body === 'object' ? req.body : {};

      const message = sanitizeProfileMessageText(isPost ? body.message : req.query.message);
      if (!message) {
        res.status(400).json({ error: 'Message is required.' });
        return;
      }

      const profileMode = normalizeProfileMode(isPost ? body.mode : req.query.mode);
      const conversationHistory = isPost
        ? sanitizeProfileHistory(body.history)
        : parseProfileHistoryQuery(req.query.history);
      const modelHistory = windowProfileHistoryForModel(conversationHistory);

      let existingFacts: Record<string, string> = {};
      try {
        existingFacts = await contextService.getUserMemory(userId);
      } catch { /* non-critical */ }

      const prevState = await loadProfileInterviewState(userId);

      // SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      headersFlushed = true;

      if (typeof res.on === 'function') {
        res.on('close', () => { clientClosed = true; });
      }
      keepaliveTimer = setInterval(() => {
        if (!clientClosed && !res.writableEnded) {
          res.write(': keepalive\n\n');
        }
      }, 20_000);
      keepaliveTimer.unref?.();

      let fullResponse = '';

      if (profileMode === 'continuation') {
        for await (const chunk of moonshotIntegration.profileStreamContinuation(
          message, existingFacts, modelHistory
        )) {
          if (clientClosed) break;
          fullResponse += chunk;
          sendEvent('chunk', { content: chunk });
        }
      } else {
        for await (const chunk of moonshotIntegration.profileStream(message, modelHistory)) {
          if (clientClosed) break;
          fullResponse += chunk;
          sendEvent('chunk', { content: chunk });
        }
      }

      // Parse [MEMORY:key=value] tags from complete response
      const newFacts: Record<string, string> = {};
      const memoryRegex = /\[MEMORY:([^=\]]+)=([^\]]+)\]/g;
      let match: RegExpExecArray | null;
      while ((match = memoryRegex.exec(fullResponse)) !== null) {
        const key = match[1].trim().toLowerCase().replace(/\s+/g, '_');
        const value = match[2].trim();
        newFacts[key] = value;
      }

      for (const [key, value] of Object.entries(newFacts)) {
        await contextService.updateMemoryFact(userId, key, value);
      }

      if (Object.keys(newFacts).length > 0) {
        const factSummary = Object.entries(newFacts).map(([k, v]) => `${k}: ${v}`).join(', ');
        updateContextAsync({
          userId,
          projectId: null,
          chatId: null,
          userMessage: `[Profile update] ${factSummary}`,
          synthesis: fullResponse.replace(/\[MEMORY:[^\]]+\]/g, '').replace(/\[PROFILE_COMPLETE\]/g, '').trim(),
        });
      }

      const isComplete = fullResponse.includes('[PROFILE_COMPLETE]');
      const cleanResponse = fullResponse
        .replace(/\[MEMORY:[^\]]+\]/g, '')
        .replace(/\[PROFILE_COMPLETE\]/g, '')
        .trim();

      if (!clientClosed && cleanResponse) {
        const updatedState = buildUpdatedProfileInterviewState({
          history: conversationHistory,
          userMessage: message,
          assistantMessage: cleanResponse,
          mode: profileMode,
          profileComplete: isComplete,
          previousProfileComplete: prevState?.profileComplete && conversationHistory.length > 0,
        });
        await saveProfileInterviewState(userId, updatedState);
      }

      logger.info(`profileStream: userId=${userId}, method=${req.method}, mode=${profileMode}, historyTurns=${conversationHistory.length}, extracted ${Object.keys(newFacts).length} facts, complete=${isComplete}`);

      sendEvent('complete', {
        message: cleanResponse,
        factsExtracted: newFacts,
        profileComplete: isComplete,
      });

      if (!res.writableEnded) res.end();
    } catch (error: any) {
      if (headersFlushed) {
        logger.error(`profileStream post-flush error: ${error?.message ?? error}`);
        sendEvent('error', { message: 'Profile interview stream failed. Please try again.' });
        if (!res.writableEnded) res.end();
        return;
      }
      next(error);
    } finally {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
    }
  }

  /**
   * POST /api/digby/memory/consolidate
   *
   * Digby reviews all existing memory facts + recent chat titles and
   * returns an improved consolidated profile. This is the "scheduled
   * ingestion" — triggered on demand from the profile page.
   */
  async consolidateMemory(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;

      // Get current memory facts
      const currentFacts = await contextService.getUserMemory(userId);

      // Get recent chat titles for context
      const recentResult = await digbyService.listChats(userId, 1, 10);
      const recentTitles: string[] = recentResult.chats.map((c: any) => c.title);

      if (Object.keys(currentFacts).length === 0 && recentTitles.length === 0) {
        return res.json({
          success: true,
          data: { facts: {}, consolidated: 0 },
          message: 'No data to consolidate yet — start chatting to build your profile!',
        });
      }

      logger.info(`consolidateMemory: userId=${userId}, ${Object.keys(currentFacts).length} existing facts, ${recentTitles.length} chats`);

      // Ask Digby to consolidate
      const consolidatedFacts = await moonshotIntegration.consolidateMemory(currentFacts, recentTitles);

      // Save consolidated facts
      for (const [key, value] of Object.entries(consolidatedFacts)) {
        await contextService.updateMemoryFact(userId, key.toLowerCase().replace(/\s+/g, '_'), String(value));
      }

      const updatedFacts = await contextService.getUserMemory(userId);

      res.json({
        success: true,
        data: {
          facts: updatedFacts,
          consolidated: Object.keys(consolidatedFacts).length,
        },
        message: `Profile consolidated — ${Object.keys(consolidatedFacts).length} facts updated`,
      });
    } catch (error) {
      next(error);
    }
  }

  // ── Memory Management ──────────────────────────────────────────────────────

  /**
   * GET /api/digby/memory
   * Returns the current user's memory facts.
   */
  async getMemory(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      // `meta` (2026-10-20, additive): key → { since, source, sourceChatId } from the fact's
      // current version (memory/fact-versions.ts). {} when FACT_VERSIONS_DISABLED=1 or unknown.
      const { getFactMeta } = await import('./memory/fact-versions');
      const [facts, allMeta] = await Promise.all([contextService.getUserMemory(userId), getFactMeta(userId)]);
      const meta = Object.fromEntries(Object.entries(allMeta).filter(([k]) => Object.prototype.hasOwnProperty.call(facts, k)));
      res.json({ success: true, data: { facts, meta } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/digby/memory/rebuild — rebuild the caller's personal memory
   * from THEIR OWN past conversations (2026-09-15 memory-wipe recovery). One
   * job per user at a time; returns immediately, poll GET /memory/rebuild.
   * Scoped to req.user — never another user's chats.
   */
  async rebuildMemory(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { startUserMemoryRebuild } = await import('./langgraph/memory.graph');
      const r = await startUserMemoryRebuild(userId);
      if (!r.started) {
        return res.status(r.reason === 'already_running' ? 409 : 200).json({
          success: r.reason !== 'already_running',
          data: { started: false, reason: r.reason, total: 0 },
          message: r.reason === 'already_running'
            ? 'A rebuild is already running — it finishes within a few minutes.'
            : 'No past conversations to rebuild from yet — start chatting and Digby will build your memory as you go.',
        });
      }
      res.json({ success: true, data: { started: true, total: r.total }, message: `Rebuilding your memory from ${r.total} past exchange(s) — this runs in the background.` });
    } catch (error) {
      next(error);
    }
  }

  /** GET /api/digby/memory/rebuild — the caller's rebuild status + current fact count. */
  async rebuildMemoryStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { getUserMemoryRebuildStatus } = await import('./langgraph/memory.graph');
      res.json({ success: true, data: await getUserMemoryRebuildStatus(userId) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/digby/memory
   * Upsert a single fact. Body: { key: string, value: string }
   */
  async updateMemoryFact(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const { key, value } = req.body as { key: string; value: string };
      // The user typing a fact into the Memory tab is an explicit remember — it lifts an older
      // "forget this topic" ban on the same fact (ticket ccd634fb).
      await contextService.updateMemoryFact(userId, key, value, 'api', { liftRejections: true });
      res.json({ success: true, message: `Fact "${key}" saved` });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /api/digby/memory
   * - If ?key=xxx is provided: delete that single fact
   * - Otherwise: clear all memory
   */
  async deleteMemory(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = req.user!.id;
      const key = typeof req.query.key === 'string' ? req.query.key : undefined;

      if (key) {
        await contextService.deleteMemoryFact(userId, key);
        res.json({ success: true, message: `Fact "${key}" deleted` });
      } else {
        await contextService.clearUserMemory(userId);
        res.json({ success: true, message: 'All memory cleared' });
      }
    } catch (error) {
      next(error);
    }
  }
}
