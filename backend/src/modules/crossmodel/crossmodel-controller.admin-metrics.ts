/**
 * CrossModelController — admin observability: deep-research usage, stats, API costs, error logs, job health and
 * loop metrics. Split out of crossmodel.controller.ts (SEC-10, 2026-11-20; a pure move); mixed onto
 * CrossModelController there.
 */

import { Request, Response } from 'express';
// isAdminViewer = ONE admin predicate: ADMIN role, or the owner e-mail on PRODUCTION only — the inline
// `email !== 'example-user@example.com'` checks made that address a super-admin on any open-registration
// self-host (self-host setup hardening 2026-10-20).
import { isAdminViewer } from './view/view-mode';
import {
  queryLoopMetrics, queryLoopMetricOutcomes, queryLoopMetricPayloadSizes, summarizeLoopMetrics,
} from '../digby/platform/loop-metrics.service';
import { turnCostUsd, resolvePrice } from '../digby/coding/cost';
import logger from '../../utils/logger';
import prisma from '../../config/database';
import { decisionSpendSummary } from '../digby/platform/decision-gate-spend';
import {
  decisionPriceFor, decisionCallUsd, DECISION_SPEND_PROFILE, DECISION_GATE_SYNTHETIC_SESSION,
} from '../digby/platform/decision-gate-pricing';
import { getDeepResearchDailyLimit, getAllDeepResearchUsageToday } from './rate-limit.service';

export class CrossModelAdminMetricsHandlers {
  /**
   * GET /api/crossmodel/admin/deep-research-usage
   * Returns today's deep_research usage across all users (admin only).
   * Enriches with user email from the database.
   */
  async getAdminDeepResearchUsage(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const usageData = await getAllDeepResearchUsageToday();
      const limit = await getDeepResearchDailyLimit();

      // Enrich with user emails
      const userIds = usageData.map(u => u.userId);
      const users = userIds.length > 0
        ? await prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, email: true, name: true },
          })
        : [];
      const userMap = new Map(users.map(u => [u.id, u]));

      const enriched = usageData.map(u => ({
        userId: u.userId,
        email: userMap.get(u.userId)?.email || 'unknown',
        name: userMap.get(u.userId)?.name || null,
        count: u.count,
      }));

      return res.json({
        success: true,
        data: {
          limit,
          usage: enriched,
          date: new Date().toISOString().slice(0, 10),
        },
      });
    } catch (error: any) {
      logger.error('getAdminDeepResearchUsage error:', error.message);
      return res.status(500).json({ error: 'Failed to get usage data' });
    }
  }

  // ── Admin: Clarification Requests ────────────────────────────────────────

  /**
   * GET /api/crossmodel/admin/stats
   * Returns high-level admin stats: total users, chats, signups today/7d/30d, open tickets.
   * Admin only (example-user@example.com or ADMIN role).
   */
  async getAdminStats(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const now = new Date();
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const startOf7d  = new Date(now.getTime() - 7  * 24 * 60 * 60 * 1000);
      const startOf30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

      const [totalUsers, totalChats, newUsersToday, newUsers7d, newUsers30d, openTickets] = await Promise.all([
        prisma.user.count(),
        prisma.crossModelChat.count(),
        prisma.user.count({ where: { createdAt: { gte: startOfDay } } }),
        prisma.user.count({ where: { createdAt: { gte: startOf7d  } } }),
        prisma.user.count({ where: { createdAt: { gte: startOf30d } } }),
        prisma.userFeatureRequest.count({ where: { status: 'open' } }),
      ]);

      return res.json({
        success: true,
        data: { totalUsers, totalChats, newUsersToday, newUsers7d, newUsers30d, openTickets },
      });
    } catch (error: any) {
      logger.error('getAdminStats error:', error.message);
      return res.status(500).json({ error: 'Failed to get stats' });
    }
  }

  /** Continued in getAdminApiCosts below */
  async getAdminApiCosts(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }
    try {
      const days = Math.min(parseInt(req.query.days as string, 10) || 30, 90);
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      // ── Chat query volume (truthful message counts — kept from the legacy panel) ──
      const messages = await prisma.crossModelMessage.findMany({
        where: { role: 'assistant', createdAt: { gte: since } },
        select: { metadata: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      });
      const dailyCounts: Record<string, Record<string, number>> = {};
      const modeCounts: Record<string, number> = { fast: 0, thinking: 0, deep_research: 0, deep_research_all: 0 };
      let totalMessages = 0;
      for (const msg of messages) {
        const meta = msg.metadata as any;
        if (!meta?.models) continue;
        totalMessages++;
        if (meta.mode && modeCounts[meta.mode] !== undefined) modeCounts[meta.mode]++;
        const dateKey = msg.createdAt.toISOString().slice(0, 10);
        if (!dailyCounts[dateKey]) dailyCounts[dateKey] = {};
        dailyCounts[dateKey]['_total'] = (dailyCounts[dateKey]['_total'] || 0) + 1;
      }
      const dailyTrend = Object.entries(dailyCounts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, counts]) => ({ date, total: counts['_total'] || 0 }));

      // ── REAL spend (ticket e553c81b): the loop_metrics run_spend / run_tokens_*
      // rows recorded at every top-level run finalize (chat AND coding since
      // 2026-09-13, agent.ts:3911-3920). Retention is 30 days — the spend window
      // clamps even when the message-count window is longer. The legacy panel's
      // flat per-call guesses + synthesized 'moonshot' row are gone: per-model
      // dollars are list-price estimates from RECORDED tokens via the coding
      // cost table; the headline total is the recorded run_spend sum.
      const spendWindowDays = Math.min(days, 30);
      const spendSince = new Date(Date.now() - spendWindowDays * 24 * 60 * 60 * 1000);
      const [tokenRows, spendSplitRows, perUserRows] = await Promise.all([
        prisma.$queryRaw<Array<{ model: string | null; kind: string; profile: string | null; tokens: number | null; cached: number | null; estimated: boolean | null; runs: number | null }>>`
          SELECT lm."meta"->>'model' AS model, lm."kind" AS kind,
                 CASE WHEN lm."meta"->>'profile' = ${DECISION_SPEND_PROFILE} THEN ${DECISION_SPEND_PROFILE} ELSE NULL END AS profile,
                 SUM(lm."value")::float AS tokens,
                 SUM(COALESCE((lm."meta"->>'cachedTokens')::float, 0))::float AS cached,
                 BOOL_OR(COALESCE((lm."meta"->>'estimated')::boolean, false)) AS estimated,
                 COUNT(DISTINCT lm."runId")::int AS runs
          FROM "loop_metrics" lm
          WHERE lm."kind" IN ('run_tokens_in', 'run_tokens_out') AND lm."createdAt" >= ${spendSince}
          GROUP BY 1, 2, 3`,
        prisma.$queryRaw<Array<{ profile: string | null; trigger_kind: string | null; usd: number | null }>>`
          SELECT COALESCE(lm."meta"->>'profile', 'coding') AS profile,
                 COALESCE(lm."meta"->>'triggerKind', 'user') AS trigger_kind,
                 SUM(lm."value")::float AS usd
          FROM "loop_metrics" lm
          WHERE lm."kind" = 'run_spend' AND lm."createdAt" >= ${spendSince}
          GROUP BY 1, 2`,
        prisma.$queryRaw<Array<{ user_id: string | null; profile: string | null; usd: number | null }>>`
          SELECT c."userId" AS user_id,
                 COALESCE(lm."meta"->>'profile', 'coding') AS profile,
                 SUM(lm."value")::float AS usd
          FROM "loop_metrics" lm
          LEFT JOIN "crossmodel_chats" c ON c."id" = lm."sessionId"
          WHERE lm."kind" = 'run_spend' AND lm."createdAt" >= ${spendSince}
            AND COALESCE(lm."sessionId", '') <> ${DECISION_GATE_SYNTHETIC_SESSION}
          GROUP BY 1, 2`,
      ]);
      // Decision gate (2026-09-28, owner "add jev to api costs"): the block the panel renders
      // (calls / tokens / $ per backend + purpose, p50, what-it-replaced estimate). Fail-open: null on error.
      const decisionGate = await decisionSpendSummary({ since: spendSince, windowDays: spendWindowDays }).catch(() => null);
      // Seats govern sessions (2026-09-28): what GOVERNED each coding run's model in the
      // window (run_spend meta.modelSource — 'explicit' | 'project' | 'preference' | 'seat'
      // | 'stamp'; rows older than the change read 'unstamped'). Fail-open: [] on error.
      const governanceRows = await prisma.$queryRaw<Array<{ source: string | null; runs: number | null; usd: number | null }>>`
        SELECT COALESCE(lm."meta"->>'modelSource', 'unstamped') AS source,
               COUNT(*)::int AS runs,
               SUM(lm."value")::float AS usd
        FROM "loop_metrics" lm
        WHERE lm."kind" = 'run_spend' AND lm."createdAt" >= ${spendSince}
          AND COALESCE(lm."meta"->>'profile', 'coding') = 'coding'
        GROUP BY 1`.catch(() => [] as Array<{ source: string | null; runs: number | null; usd: number | null }>);
      const modelGovernance = (Array.isArray(governanceRows) ? governanceRows : [])
        .map((r) => ({ source: String(r.source || 'unstamped'), runs: Number(r.runs) || 0, usd: Math.round((Number(r.usd) || 0) * 100) / 100 }))
        .sort((a, b) => b.runs - a.runs);

      // Per-model pivot: real recorded tokens; cost recomputed at list price.
      // audit 2026-10-08 W3-4: history recorded a gateway model under its bare id on coding rows and its
      // registry spec on chat rows — fold a bare id that exactly ONE enabled endpoint serves into that spec
      // (SPEND_MODEL_KEY_NORMALIZE_DISABLED=1 skips the fold). Fail-open: no registry read ⇒ no fold.
      let bareToSpec = new Map<string, string>();
      if (String(process.env.SPEND_MODEL_KEY_NORMALIZE_DISABLED ?? '').trim() !== '1') {
        try {
          const eps = await (prisma as any).modelEndpoint?.findMany?.({ select: { label: true, enabled: true, models: true } });
          const { bareToSpecMap } = await import('../digby/platform/spend-model-keys');
          const { PRICES } = await import('../digby/coding/cost');
          bareToSpec = bareToSpecMap(Array.isArray(eps) ? eps : [], (id) => Object.prototype.hasOwnProperty.call(PRICES, id));
        } catch { bareToSpec = new Map(); }
      }
      const runsByName = new Map<string, Map<string, number>>();
      const byModel = new Map<string, { model: string; inTokens: number; outTokens: number; cachedTokens: number; runs: number; estimated: boolean; custom: boolean; listCostUsd: number; cacheHitPct?: number | null; profile?: 'decision'; priceSource?: string; unpriced?: boolean; priceNote?: string }>();
      for (const row of tokenRows) {
        const recorded = row.model || 'unknown';
        const model = row.profile === DECISION_SPEND_PROFILE ? recorded : (recorded.includes(':') ? recorded : (bareToSpec.get(recorded) ?? recorded));
        // Decision-gate rows (profile 'decision') pivot SEPARATELY from the chat / coding rows of the same
        // vendor (deepseek-flash as the logprob readout vs as the Double Checker) and price via the decision
        // price table (Jev list / env price, registry price, self-hosted $0) — never DEFAULT_PRICE.
        const isDecision = row.profile === DECISION_SPEND_PROFILE;
        const key = isDecision ? `decision:${model}` : model;
        let acc = byModel.get(key);
        if (!acc) {
          acc = { model, inTokens: 0, outTokens: 0, cachedTokens: 0, runs: 0, estimated: false, custom: model.includes(':'), listCostUsd: 0, ...(isDecision ? { profile: 'decision' as const } : {}) };
          byModel.set(key, acc);
        }
        const tokens = Number(row.tokens) || 0;
        if (row.kind === 'run_tokens_in') { acc.inTokens += tokens; acc.cachedTokens += Number(row.cached) || 0; }
        else if (row.kind === 'run_tokens_out') acc.outTokens += tokens;
        // runs per recorded name = max(in, out) as before; a folded key sums its names (disjoint row sets)
        const perName = runsByName.get(key) ?? new Map<string, number>();
        perName.set(recorded, Math.max(perName.get(recorded) ?? 0, Number(row.runs) || 0));
        runsByName.set(key, perName);
        acc.runs = [...perName.values()].reduce((a, b) => a + b, 0);
        acc.estimated = acc.estimated || row.estimated === true;
      }
      // Registry prices for the decision gate's custom backends (Laya on exampleorg-litellm): resolved once per spec.
      const registryPrice = new Map<string, { in?: number; out?: number } | null>();
      // build 2026-10-08 Q-1: chat / coding custom specs resolve their registry price too (it wins over the family price).
      for (const acc of byModel.values()) {
        if (!acc.custom || registryPrice.has(acc.model)) continue;
        try {
          const { resolveRegistryModel } = await import('./model-endpoints/model-endpoints.service');
          const reg = await resolveRegistryModel(acc.model);
          registryPrice.set(acc.model, reg ? { ...(typeof reg.usdPerMTokIn === 'number' ? { in: reg.usdPerMTokIn } : {}), ...(typeof reg.usdPerMTokOut === 'number' ? { out: reg.usdPerMTokOut } : {}) } : null);
        } catch { registryPrice.set(acc.model, null); }
      }
      const models = [...byModel.values()].map((acc) => {
        if (acc.profile === 'decision') {
          const price = decisionPriceFor(acc.model, { registryPrice: registryPrice.get(acc.model) ?? null });
          const usd = decisionCallUsd(price, acc.inTokens, acc.outTokens);
          return { ...acc, listCostUsd: Math.round(usd * 10_000) / 10_000, priceSource: price.source, unpriced: price.source === 'unpriced' || price.source === 'self_hosted', priceNote: price.note };
        }
        // Custom Edge endpoints ('<label>:<modelId>') have no PRICES entry — they price at their registry
        // price, else their model family's list price, else DEFAULT_PRICE (build 2026-10-08 Q-1).
        // audit 2026-10-08 W3-2: cached input prices at the model's cache rate when one is known (cost.ts PRICES cachedIn).
        // build 2026-10-08 Q-1: registry price > family list price > default (cost.ts resolvePrice); priceSource says which.
        const reg = acc.custom ? (registryPrice.get(acc.model) ?? null) : undefined;
        const listCostUsd = turnCostUsd(acc.model, { promptTokens: acc.inTokens, completionTokens: acc.outTokens, cachedTokens: acc.cachedTokens, estimated: acc.estimated }, reg);
        const cacheHitPct = acc.inTokens > 0 && acc.cachedTokens > 0 ? Math.round((acc.cachedTokens / acc.inTokens) * 1000) / 10 : acc.inTokens > 0 ? 0 : null;
        const resolved = resolvePrice(acc.model, reg);
        return { ...acc, cacheHitPct, listCostUsd: Math.round(listCostUsd * 100) / 100, priceSource: resolved.source === 'family' && resolved.family ? `family:${resolved.family}` : resolved.source };
      }).sort((a, b) => b.listCostUsd - a.listCostUsd);
      // audit 2026-10-08 W3-2: prompt-cache hit rate per profile from the run_spend rows that carry it
      // (rows recorded before the change have no inTokens field and are left out). Fail-open: [].
      const cacheProfileRows = await prisma.$queryRaw<Array<{ profile: string | null; runs: number | null; in_tokens: number | null; cached: number | null }>>`
        SELECT COALESCE(lm."meta"->>'profile', 'coding') AS profile,
               COUNT(*)::int AS runs,
               SUM((lm."meta"->>'inTokens')::float)::float AS in_tokens,
               SUM(COALESCE((lm."meta"->>'cachedTokens')::float, 0))::float AS cached
        FROM "loop_metrics" lm
        WHERE lm."kind" = 'run_spend' AND lm."createdAt" >= ${spendSince} AND lm."meta" ? 'inTokens'
        GROUP BY 1`.catch(() => [] as Array<{ profile: string | null; runs: number | null; in_tokens: number | null; cached: number | null }>);
      const promptCacheByProfile = (Array.isArray(cacheProfileRows) ? cacheProfileRows : [])
        .map((r) => {
          const inTokens = Number(r.in_tokens) || 0;
          const cachedTokens = Number(r.cached) || 0;
          return { profile: String(r.profile || 'coding'), runs: Number(r.runs) || 0, inTokens, cachedTokens, cacheHitPct: inTokens > 0 ? Math.round((cachedTokens / inTokens) * 1000) / 10 : 0 };
        })
        .filter((r) => r.inTokens > 0)
        .sort((a, b) => b.inTokens - a.inTokens);

      // Surface + trigger splits + the recorded total. triggerKind is stamped
      // with FOUR values, not two: 'user' | 'machine' | 'schedule' | 'hook'
      // (agent.ts stamps schedule/hook wakes; run-executor.ts likewise) — each
      // gets its own bucket; anything missing/unexpected defaults to 'user'
      // (the SQL already COALESCEs absent meta to 'user').
      const surfaceSpend: Record<string, number> = { coding: 0, chat: 0, chat_research: 0, decision: 0 };
      const triggerSpend: Record<string, number> = { user: 0, machine: 0, schedule: 0, hook: 0, decision: 0 };
      let totalSpendUsd = 0;
      for (const row of spendSplitRows) {
        const usd = Number(row.usd) || 0;
        totalSpendUsd += usd;
        const profile = row.profile && surfaceSpend[row.profile] !== undefined ? row.profile : 'coding';
        surfaceSpend[profile] += usd;
        // Decision-gate rows carry no triggerKind (a decision serves whatever consumer asked) — their own bucket,
        // never 'user' by default.
        const trigger = profile === DECISION_SPEND_PROFILE ? 'decision' : row.trigger_kind === 'machine' || row.trigger_kind === 'schedule' || row.trigger_kind === 'hook' ? row.trigger_kind : 'user';
        triggerSpend[trigger] += usd;
      }

      // Per-user rollup (top 20 by spend); rows whose chat was deleted join to
      // user_id NULL — kept as an explicit '(deleted chat)' bucket (soft refs).
      const perUserMap = new Map<string, { userId: string | null; totalUsd: number; codingUsd: number; chatUsd: number; chatResearchUsd: number }>();
      for (const row of perUserRows) {
        const key = row.user_id ?? '';
        let acc = perUserMap.get(key);
        if (!acc) {
          acc = { userId: row.user_id, totalUsd: 0, codingUsd: 0, chatUsd: 0, chatResearchUsd: 0 };
          perUserMap.set(key, acc);
        }
        const usd = Number(row.usd) || 0;
        acc.totalUsd += usd;
        if (row.profile === 'chat') acc.chatUsd += usd;
        else if (row.profile === 'chat_research') acc.chatResearchUsd += usd;
        else acc.codingUsd += usd;
      }
      const topUsers = [...perUserMap.values()].sort((a, b) => b.totalUsd - a.totalUsd).slice(0, 20);
      const userIds = topUsers.map((u) => u.userId).filter((id): id is string => !!id);
      const userRows = userIds.length
        ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, name: true } })
        : [];
      const emailById = new Map(userRows.map((u) => [u.id, u.email || u.name || u.id]));
      const perUser = topUsers.map((u) => ({
        userId: u.userId,
        email: u.userId ? emailById.get(u.userId) || u.userId : '(deleted chat)',
        totalUsd: Math.round(u.totalUsd * 100) / 100,
        codingUsd: Math.round(u.codingUsd * 100) / 100,
        chatUsd: Math.round((u.chatUsd + u.chatResearchUsd) * 100) / 100,
      }));

      const round2 = (n: number) => Math.round(n * 100) / 100;
      return res.json({
        success: true,
        data: {
          days, spendWindowDays,
          spendRecordedSince: '2026-09-13',
          totalSpendUsd: round2(totalSpendUsd),
          surfaceSpend: { coding: round2(surfaceSpend.coding), chat: round2(surfaceSpend.chat + surfaceSpend.chat_research), chatResearch: round2(surfaceSpend.chat_research), decision: Math.round(surfaceSpend.decision * 10_000) / 10_000 },
          triggerSpend: { user: round2(triggerSpend.user), machine: round2(triggerSpend.machine), schedule: round2(triggerSpend.schedule), hook: round2(triggerSpend.hook), decision: Math.round(triggerSpend.decision * 10_000) / 10_000 },
          models, perUser,
          decisionGate,
          modelGovernance,
          promptCacheByProfile,
          totalMessages, modeCounts, dailyTrend,
        },
      });
    } catch (error: any) {
      logger.error('getAdminApiCosts error:', error.message);
      return res.status(500).json({ error: 'Failed to get API cost data' });
    }
  }


  // (The frontier fact-check stream — GET /fact-check/stream, a direct Gemini
  // call critiquing an open-source transcript — was RETIRED 2026-09-22: the
  // owner removed every frontier model and its UI trigger had been gone since
  // the C3 transcript rewrite.)

  // ── Admin: Error Logs ─────────────────────────────────────────────────────

  /**
   * GET /api/crossmodel/admin/error-logs
   * Returns paginated app error/warning logs from the database.
   * Admin only (example-user@example.com or ADMIN role).
   * Query: ?level=error|warn  &page=1  &limit=50  &since=ISO  &until=ISO  &search=text
   */
  async getAdminErrorLogs(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const page  = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 50));
      const level = req.query.level as string | undefined;
      const since = req.query.since ? new Date(req.query.since as string) : undefined;
      const until = req.query.until ? new Date(req.query.until as string) : undefined;
      const search = (req.query.search as string || '').trim();

      const where: any = {};
      if (level && ['error', 'warn'].includes(level)) {
        where.level = level;
      }
      if (since || until) {
        where.createdAt = {};
        if (since) where.createdAt.gte = since;
        if (until) where.createdAt.lte = until;
      }
      if (search) {
        where.message = { contains: search, mode: 'insensitive' };
      }

      const [logs, total] = await Promise.all([
        (prisma as any).appErrorLog.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        (prisma as any).appErrorLog.count({ where }),
      ]);

      return res.json({
        success: true,
        data: logs,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch (error: any) {
      logger.error('getAdminErrorLogs error:', error.message);
      return res.status(500).json({ error: 'Failed to get error logs' });
    }
  }

  /**
   * DELETE /api/crossmodel/admin/error-logs
   * Purge old error logs. Admin only.
   * Query: ?olderThanDays=30 (default 30)
   */
  async purgeAdminErrorLogs(req: Request, res: Response) {
    const user = (req as any).user;
    if (!isAdminViewer(user)) {
      return res.status(403).json({ error: 'Forbidden: admin access required' });
    }

    try {
      const days = Math.max(1, parseInt(req.query.olderThanDays as string) || 30);
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const result = await (prisma as any).appErrorLog.deleteMany({
        where: { createdAt: { lt: cutoff } },
      });

      logger.info(`Admin purged ${result.count} error logs older than ${days} days`);
      return res.json({ success: true, deleted: result.count });
    } catch (error: any) {
      logger.error('purgeAdminErrorLogs error:', error.message);
      return res.status(500).json({ error: 'Failed to purge error logs' });
    }
  }

  // ── Admin: Job Health ───────────────────────────────────────────────────
  async getAdminJobHealth(req: Request, res: Response) {
    const u = (req as any).user;
    if (!isAdminViewer(u)) return res.status(403).json({ error: 'Forbidden' });
    try {
      const now = new Date(), h1 = new Date(+now - 3600000), h24 = new Date(+now - 86400000), d7 = new Date(+now - 604800000);
      const [e24, w24, e7, w7, e1h] = await Promise.all([
        (prisma as any).appErrorLog.count({ where: { level: 'error', createdAt: { gte: h24 } } }),
        (prisma as any).appErrorLog.count({ where: { level: 'warn',  createdAt: { gte: h24 } } }),
        (prisma as any).appErrorLog.count({ where: { level: 'error', createdAt: { gte: d7  } } }),
        (prisma as any).appErrorLog.count({ where: { level: 'warn',  createdAt: { gte: d7  } } }),
        (prisma as any).appErrorLog.count({ where: { level: 'error', createdAt: { gte: h1  } } }),
      ]);
      const recent = await (prisma as any).appErrorLog.findMany({ where: { level: 'error' }, orderBy: { createdAt: 'desc' }, take: 15, select: { id: true, level: true, message: true, source: true, createdAt: true } });
      const [oT, iT, dT, tT] = await Promise.all([
        prisma.userFeatureRequest.count({ where: { status: 'open' } }),
        prisma.userFeatureRequest.count({ where: { status: 'in_progress' } }),
        prisma.userFeatureRequest.count({ where: { status: 'done', updatedAt: { gte: d7 } } }),
        prisma.userFeatureRequest.count(),
      ]);
      // WI-M (2026-09-25): the live https probe moved to fleet/deploy-health.ts
      // so get_fleet_telemetry views 'jobHealth' / 'deploy' answer the SAME
      // probe (60 s cache; DEPLOY_HEALTH_PROBE_DISABLED=1 → status 'skipped').
      let dh: any = { status: 'unknown', checkedAt: now.toISOString() };
      try {
        const { probeDeployHealth } = await import('./fleet/deploy-health');
        dh = await probeDeployHealth({ now });
      } catch { /* ok */ }
      const avg = e24 > 0 ? e24 / 24 : 0;
      return res.json({ success: true, data: {
        errorSummary: { last24h: { error: e24, warn: w24 }, last7d: { error: e7, warn: w7 }, last1h: { error: e1h }, avgErrorsPerHour: Math.round(avg * 10) / 10, errorSpike: e1h > 5 && e1h > avg * 3 },
        recentErrors: recent.map((e: any) => ({ ...e, message: String(e.message).substring(0, 200), createdAt: e.createdAt?.toISOString?.() || e.createdAt })),
        ticketPipeline: { open: oT, inProgress: iT, done7d: dT, total: tT },
        deployHealth: dh,
      }});
    } catch (err: any) { logger.error('getAdminJobHealth error:', err.message); return res.status(500).json({ error: 'Failed to get job health' }); }
  }

  // ── Admin: Loop Metrics (audit #12) ─────────────────────────────────────
  /**
   * GET /api/crossmodel/admin/loop-metrics
   * Unified loop telemetry. With ?kind= → per-hour/day buckets (count, sum,
   * avg) for that kind over ?hours= (default 24; ?bucket=hour|day), PLUS the
   * ok/fail outcome aggregate grouped by `meta.unit` (ticket d59499f4 — a rate
   * pooled across units is ambiguous: one embed call writes an attempt row and
   * a call roll-up at the same timestamp) and the p50/p95 payload sizes when
   * the rows carry one. Both extras are best-effort: a failed read leaves them
   * null rather than taking the counts down. Without ?kind= → compact summary
   * of ALL kinds (count + sum) over the window.
   * Admin only (same posture as /admin/job-health).
   */
  async getAdminLoopMetrics(req: Request, res: Response) {
    const u = (req as any).user;
    if (!isAdminViewer(u)) return res.status(403).json({ error: 'Forbidden' });
    try {
      const kindRaw = req.query.kind;
      const kind = typeof kindRaw === 'string' && kindRaw.trim() ? kindRaw.trim() : undefined;
      const hours = Math.min(24 * 90, Math.max(1, parseInt(req.query.hours as string) || 24));
      const bucket = req.query.bucket === 'day' ? ('day' as const) : ('hour' as const);
      if (!kind) {
        const kinds = await summarizeLoopMetrics(hours);
        return res.json({ success: true, data: { mode: 'summary', hours, kinds } });
      }
      const [buckets, outcomes, payloadSizes] = await Promise.all([
        queryLoopMetrics(kind, { hours, bucket }),
        queryLoopMetricOutcomes(kind, { hours, bucket }).catch(() => null),
        queryLoopMetricPayloadSizes(kind, { hours }).catch(() => null),
      ]);
      return res.json({ success: true, data: { mode: 'series', kind, hours, bucket, buckets, outcomes, payloadSizes: payloadSizes?.length ? payloadSizes : null } });
    } catch (err: any) { logger.error('getAdminLoopMetrics error:', err.message); return res.status(500).json({ error: 'Failed to get loop metrics' }); }
  }
}
