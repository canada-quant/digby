/**
 * Enterprise Org / Team / Member Spend Budgets, Soft Threshold Alerts &
 * Chargeback Reporting (SOTA Phase 2B).
 *
 * Extends the platform's daily per-user $100 spend cap (`spend-cap.service.ts`)
 * with full enterprise governance:
 *   - Org-wide daily & monthly USD caps (`orgDailyUsd`, `orgMonthlyUsd`);
 *   - Team / cost-center daily & monthly USD caps (`teamCaps`);
 *   - Per-member default & custom daily/monthly USD caps (`defaultUserDailyUsd`,
 *     `defaultUserMonthlyUsd`, `memberCaps`);
 *   - Soft threshold alerts (`alertThresholdsPct`, default `[50, 80, 90]`)
 *     persisted with per-month deduplication, recorded in the org audit log,
 *     and optionally posted to an SSRF-checked HTTPS webhook (`assertUserMcpUrl`
 *     + `guardedLookup`);
 *   - Chargeback breakdown by member and cost center over any UTC window (up to
 *     92 days) in JSON or formula-injection-safe CSV (`formatChargebackCsv`).
 *
 * Persistence: stored in `ContextStoreEntry` under namespace
 * `['org-spend-budget', orgId]` — zero Prisma migration required, zero cost on
 * orgs that have not configured custom budgets.
 *
 * Fail-open on DB read errors (money guard, not a security boundary);
 * fail-closed with `SpendCapReachedError` (HTTP 402) when any configured hard
 * cap is reached.
 */

import * as http from 'http';
import * as https from 'https';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { storeGet, storePut } from '../memory/context-store';
import { startOfUtcDay, SqlParams } from '../visitors/visitor-analytics.service';
const BILL_USER_KEY_SQL = `lm."meta"->>'billUserId'`;
import { SpendCapReachedError, formatUsd } from './spend-cap.service';
import { isAdminViewer } from '../view/view-mode';
import { assertUserMcpUrl, guardedLookup } from '../user-mcp/url-guard';
import { recordAuditEvent } from './audit-log';

const BUDGET_NS = 'org-spend-budget';
const BUDGET_CONFIG_KEY = 'config';

export interface MemberCapOverride {
  dailyUsd?: number | null;
  monthlyUsd?: number | null;
  costCenter?: string | null;
}

export interface TeamBudgetCap {
  label: string;
  memberIds: string[];
  dailyUsd?: number | null;
  monthlyUsd?: number | null;
  costCenter?: string | null;
}

export interface OrgSpendBudgetConfig {
  orgDailyUsd: number | null;
  orgMonthlyUsd: number | null;
  defaultUserDailyUsd: number | null;
  defaultUserMonthlyUsd: number | null;
  memberCaps: Record<string, MemberCapOverride>;
  teamCaps: Record<string, TeamBudgetCap>;
  alertThresholdsPct: number[];
  alertWebhookUrl: string | null;
  updatedAt?: string;
  updatedBy?: string | null;
}

export interface OrgChargebackRow {
  userId: string;
  email: string | null;
  name: string | null;
  costCenter: string;
  teamId: string | null;
  teamLabel: string | null;
  spendUsd: number;
  runs: number;
}

export interface OrgChargebackReport {
  organizationId: string;
  from: string;
  to: string;
  totalUsd: number;
  totalRuns: number;
  byCostCenter: Array<{ costCenter: string; spendUsd: number; runs: number; members: number }>;
  members: OrgChargebackRow[];
}

export function defaultOrgSpendBudgetConfig(): OrgSpendBudgetConfig {
  return {
    orgDailyUsd: null,
    orgMonthlyUsd: null,
    defaultUserDailyUsd: null,
    defaultUserMonthlyUsd: null,
    memberCaps: {},
    teamCaps: {},
    alertThresholdsPct: [50, 80, 90],
    alertWebhookUrl: null,
  };
}

/** First instant (00:00:00.000 UTC) of the current UTC calendar month. */
export function startOfUtcMonth(at: Date = new Date()): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

export function utcMonthKey(at: Date = new Date()): string {
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function hasAnyConfiguredBudget(cfg: OrgSpendBudgetConfig | null | undefined): boolean {
  if (!cfg) return false;
  if (cfg.orgDailyUsd !== null || cfg.orgMonthlyUsd !== null) return true;
  if (cfg.defaultUserDailyUsd !== null || cfg.defaultUserMonthlyUsd !== null) return true;
  if (Object.values(cfg.memberCaps ?? {}).some((c) => (c?.dailyUsd ?? null) !== null || (c?.monthlyUsd ?? null) !== null)) return true;
  if (Object.values(cfg.teamCaps ?? {}).some((t) => (t?.dailyUsd ?? null) !== null || (t?.monthlyUsd ?? null) !== null)) return true;
  return false;
}

function normalizeOptionalCap(v: unknown, field: string): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === undefined || v === '') return { ok: true, value: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) {
    return { ok: false, error: `${field} must be null or a positive USD amount (<= 10,000,000).` };
  }
  return { ok: true, value: Math.round(n * 100) / 100 };
}

export function validateOrgSpendBudgetInput(raw: any): { ok: true; config: OrgSpendBudgetConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Budget body must be a JSON object.' };
  const orgDaily = normalizeOptionalCap(raw.orgDailyUsd, 'orgDailyUsd');
  if (!orgDaily.ok) return orgDaily;
  const orgMonthly = normalizeOptionalCap(raw.orgMonthlyUsd, 'orgMonthlyUsd');
  if (!orgMonthly.ok) return orgMonthly;
  const defDaily = normalizeOptionalCap(raw.defaultUserDailyUsd, 'defaultUserDailyUsd');
  if (!defDaily.ok) return defDaily;
  const defMonthly = normalizeOptionalCap(raw.defaultUserMonthlyUsd, 'defaultUserMonthlyUsd');
  if (!defMonthly.ok) return defMonthly;

  const memberCaps: Record<string, MemberCapOverride> = {};
  if (raw.memberCaps && typeof raw.memberCaps === 'object' && !Array.isArray(raw.memberCaps)) {
    const entries = Object.entries(raw.memberCaps).slice(0, 500);
    for (const [uid, val] of entries) {
      if (!val || typeof val !== 'object') continue;
      const v = val as any;
      const d = normalizeOptionalCap(v.dailyUsd, `memberCaps.${uid}.dailyUsd`);
      if (!d.ok) return d;
      const m = normalizeOptionalCap(v.monthlyUsd, `memberCaps.${uid}.monthlyUsd`);
      if (!m.ok) return m;
      const costCenter = typeof v.costCenter === 'string' && v.costCenter.trim() ? v.costCenter.trim().slice(0, 64) : null;
      memberCaps[uid.trim()] = { dailyUsd: d.value, monthlyUsd: m.value, costCenter };
    }
  }

  const teamCaps: Record<string, TeamBudgetCap> = {};
  if (raw.teamCaps && typeof raw.teamCaps === 'object' && !Array.isArray(raw.teamCaps)) {
    const entries = Object.entries(raw.teamCaps).slice(0, 100);
    for (const [tid, val] of entries) {
      if (!val || typeof val !== 'object') continue;
      const v = val as any;
      const d = normalizeOptionalCap(v.dailyUsd, `teamCaps.${tid}.dailyUsd`);
      if (!d.ok) return d;
      const m = normalizeOptionalCap(v.monthlyUsd, `teamCaps.${tid}.monthlyUsd`);
      if (!m.ok) return m;
      const label = typeof v.label === 'string' && v.label.trim() ? v.label.trim().slice(0, 80) : tid;
      const memberIds: string[] = Array.isArray(v.memberIds)
        ? Array.from(new Set<string>(v.memberIds.map((x: unknown) => String(x).trim()).filter(Boolean))).slice(0, 500)
        : [];
      const costCenter = typeof v.costCenter === 'string' && v.costCenter.trim() ? v.costCenter.trim().slice(0, 64) : null;
      teamCaps[tid.trim().slice(0, 64)] = { label, memberIds, dailyUsd: d.value, monthlyUsd: m.value, costCenter };
    }
  }

  let alertThresholdsPct: number[] = [50, 80, 90];
  if (Array.isArray(raw.alertThresholdsPct)) {
    const cleaned = Array.from(new Set<number>(
      raw.alertThresholdsPct
        .map((n: unknown) => Math.round(Number(n)))
        .filter((n: number) => Number.isFinite(n) && n >= 10 && n <= 100),
    )).sort((a: number, b: number) => a - b);
    if (cleaned.length) alertThresholdsPct = cleaned.slice(0, 6);
  }

  let alertWebhookUrl: string | null = null;
  if (raw.alertWebhookUrl !== undefined && raw.alertWebhookUrl !== null && String(raw.alertWebhookUrl).trim() !== '') {
    try {
      alertWebhookUrl = assertUserMcpUrl(String(raw.alertWebhookUrl).trim()).toString();
    } catch (err: any) {
      return { ok: false, error: `Invalid alertWebhookUrl: ${err?.message ?? err}` };
    }
  }

  return {
    ok: true,
    config: {
      orgDailyUsd: orgDaily.value,
      orgMonthlyUsd: orgMonthly.value,
      defaultUserDailyUsd: defDaily.value,
      defaultUserMonthlyUsd: defMonthly.value,
      memberCaps,
      teamCaps,
      alertThresholdsPct,
      alertWebhookUrl,
    },
  };
}

export async function getOrgSpendBudgetConfig(orgId: string): Promise<OrgSpendBudgetConfig | null> {
  if (!orgId) return null;
  try {
    return await storeGet<OrgSpendBudgetConfig>([BUDGET_NS, orgId], BUDGET_CONFIG_KEY);
  } catch {
    return null;
  }
}

export async function saveOrgSpendBudgetConfig(
  orgId: string,
  config: OrgSpendBudgetConfig,
  updatedBy?: string | null,
): Promise<OrgSpendBudgetConfig> {
  const next: OrgSpendBudgetConfig = {
    ...config,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy ?? null,
  };
  await storePut([BUDGET_NS, orgId], BUDGET_CONFIG_KEY, next as unknown as Record<string, unknown>);
  return next;
}

// ── SQL spend aggregation (shared billing attribution with spend-cap.service) ─

type RawClient = { $queryRawUnsafe: <T = unknown>(sql: string, ...params: unknown[]) => Promise<T> };

/**
 * Sum spend USD for a set of userIds over `[from, to)` by combining complete
 * prior-day `spend_daily_rollups` with today's live `loop_metrics` (`run_spend`)
 * so zero double-counting occurs across the rollup boundary.
 */
export async function usersPeriodSpendUsd(
  userIds: readonly string[],
  from: Date,
  to: Date,
  now: Date = new Date(),
  client: RawClient = prisma as unknown as RawClient,
): Promise<Map<string, { usd: number; runs: number }>> {
  const out = new Map<string, { usd: number; runs: number }>();
  const uniq = [...new Set(userIds.map((u) => String(u ?? '').trim()).filter(Boolean))];
  if (!uniq.length) return out;

  const todayStart = startOfUtcDay(now);
  const bump = (uid: string, usd: number, runs: number) => {
    const cur = out.get(uid) ?? { usd: 0, runs: 0 };
    cur.usd += Number.isFinite(usd) ? usd : 0;
    cur.runs += Number.isFinite(runs) ? runs : 0;
    out.set(uid, cur);
  };

  // 1. Historical complete UTC days strictly before todayStart from spend_daily_rollups
  if (from < todayStart) {
    const rollupTo = to < todayStart ? to : todayStart;
    const p = new SqlParams();
    const pUids = p.add(uniq);
    const pFrom = p.add(from);
    const pTo = p.add(rollupTo);
    const rows = await client.$queryRawUnsafe<Array<{ sid: string; usd: unknown; runs: unknown }>>(
      `SELECT "subjectId" AS sid,
              COALESCE(SUM("usd"), 0)::float AS usd,
              COALESCE(SUM("runs"), 0)::int AS runs
         FROM "spend_daily_rollups"
        WHERE "kind" = 'user'
          AND "subjectId" = ANY(${pUids}::text[])
          AND "day" >= ${pFrom} AND "day" < ${pTo}
        GROUP BY "subjectId"`,
      ...p.values,
    );
    for (const r of Array.isArray(rows) ? rows : []) {
      bump(String(r.sid), Number(r.usd ?? 0), Number(r.runs ?? 0));
    }
  }

  // 2. Live portion `[max(from, todayStart), to)` from loop_metrics (owner + billUserId arms)
  if (to > todayStart) {
    const liveFrom = from > todayStart ? from : todayStart;
    const p = new SqlParams();
    const pUids = p.add(uniq);
    const pFrom = p.add(liveFrom);
    const pTo = p.add(to);
    const rows = await client.$queryRawUnsafe<Array<{ sid: string; usd: unknown; runs: unknown }>>(
      `SELECT t.sid,
              COALESCE(SUM(t.usd), 0)::float AS usd,
              COUNT(*)::int AS runs
         FROM (
           SELECT c."userId" AS sid, COALESCE(lm."value", 0)::float AS usd
             FROM "crossmodel_chats" c
             JOIN "loop_metrics" lm ON lm."sessionId" = c."id"
            WHERE c."userId" = ANY(${pUids}::text[])
              AND (lm."meta"->>'billUserId' IS NULL OR lm."meta"->>'billUserId' = '')
              AND lm."kind" = 'run_spend'
              AND lm."createdAt" >= ${pFrom} AND lm."createdAt" < ${pTo}
           UNION ALL
           SELECT NULLIF(${BILL_USER_KEY_SQL}, '') AS sid, COALESCE(lm."value", 0)::float AS usd
             FROM "loop_metrics" lm
             LEFT JOIN "crossmodel_chats" c ON c."id" = lm."sessionId"
            WHERE NULLIF(${BILL_USER_KEY_SQL}, '') = ANY(${pUids}::text[])
              AND lm."kind" = 'run_spend'
              AND lm."createdAt" >= ${pFrom} AND lm."createdAt" < ${pTo}
              AND (c."id" IS NULL OR c."userId" IS NOT NULL)
         ) t
        GROUP BY t.sid`,
      ...p.values,
    );
    for (const r of Array.isArray(rows) ? rows : []) {
      bump(String(r.sid), Number(r.usd ?? 0), Number(r.runs ?? 0));
    }
  }

  return out;
}

function sumMap(m: Map<string, { usd: number; runs: number }>, ids?: readonly string[]): number {
  let total = 0;
  if (!ids) {
    for (const v of m.values()) total += v.usd;
    return total;
  }
  for (const id of ids) total += m.get(id)?.usd ?? 0;
  return total;
}

// ── Soft threshold alert emission (deduped per UTC month, fire-and-forget) ───

async function postAlertWebhook(webhookUrl: string, payload: Record<string, unknown>): Promise<void> {
  let parsed: URL;
  try {
    parsed = assertUserMcpUrl(webhookUrl);
  } catch {
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  await new Promise<void>((resolve) => {
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        lookup: guardedLookup as any,
        timeout: 5_000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(body.byteLength),
          'User-Agent': 'Digby-SpendAlert/1.0',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.on('error', () => resolve());
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.write(body);
    req.end();
  });
}

async function maybeEmitSoftThresholdAlert(opts: {
  orgId: string;
  scope: string;
  window: 'daily' | 'monthly';
  spentUsd: number;
  capUsd: number;
  thresholds: number[];
  webhookUrl: string | null;
  now: Date;
}): Promise<void> {
  if (!opts.capUsd || opts.capUsd <= 0 || !opts.thresholds.length) return;
  const pct = (opts.spentUsd / opts.capUsd) * 100;
  const crossed = opts.thresholds.filter((t) => pct >= t);
  if (!crossed.length) return;
  const highest = crossed[crossed.length - 1];
  const bucketKey = opts.window === 'daily'
    ? `alerts:d:${opts.now.toISOString().slice(0, 10)}`
    : `alerts:m:${utcMonthKey(opts.now)}`;

  try {
    const fired = (await storeGet<Record<string, number>>([BUDGET_NS, opts.orgId], bucketKey)) ?? {};
    const key = `${opts.scope}:${opts.window}`;
    if ((fired[key] ?? 0) >= highest) return;
    fired[key] = highest;
    await storePut([BUDGET_NS, opts.orgId], bucketKey, fired);

    logger.warn(
      `spend-budget: org ${opts.orgId} ${opts.scope} crossed ${highest}% of ${opts.window} budget (${formatUsd(opts.spentUsd)} / ${formatUsd(opts.capUsd)})`,
      {
        source: 'org',
        organizationId: opts.orgId,
        scope: opts.scope,
        window: opts.window,
        thresholdPct: highest,
        spentUsd: Number(opts.spentUsd.toFixed(4)),
        capUsd: opts.capUsd,
      },
    );
    await recordAuditEvent({
      organizationId: opts.orgId,
      action: 'billing.spend_budget.threshold_crossed',
      category: 'billing',
      actor: { type: 'system', label: 'spend-budget' },
      target: { type: 'spend_budget', id: opts.scope },
      detail: {
        scope: opts.scope,
        window: opts.window,
        thresholdPct: highest,
        spentUsd: Number(opts.spentUsd.toFixed(4)),
        capUsd: opts.capUsd,
      },
    }).catch(() => undefined);
    if (opts.webhookUrl) {
      await postAlertWebhook(opts.webhookUrl, {
        event: 'spend_budget.threshold_crossed',
        organizationId: opts.orgId,
        scope: opts.scope,
        window: opts.window,
        thresholdPct: highest,
        spentUsd: Number(opts.spentUsd.toFixed(4)),
        capUsd: opts.capUsd,
        timestamp: opts.now.toISOString(),
      });
    }
  } catch { /* alert delivery never fails a send */ }
}

// ── Enforcement hook called from guardOrgSend ────────────────────────────────

/**
 * Enforce configured org / team / per-member daily & monthly USD caps.
 * No-op (1 cheap KV read) when the org has no custom budget configured.
 * Admins remain exempt from per-user caps unless the ORG-WIDE budget itself is
 * explicitly exhausted (enterprise cost control).
 */
export async function assertWithinOrgSpendBudgets(
  userId: string,
  orgId: string,
  now: Date = new Date(),
): Promise<void> {
  if (!userId || !orgId) return;
  const cfg = await getOrgSpendBudgetConfig(orgId);
  if (!hasAnyConfiguredBudget(cfg)) return;

  let userRow: { role: string | null; email: string | null } | null = null;
  try {
    userRow = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, email: true } });
  } catch {
    return; // fail-open on read error
  }
  const isAdmin = userRow ? isAdminViewer(userRow) : false;

  const memberCap = cfg!.memberCaps?.[userId];
  const effectiveUserDaily = memberCap?.dailyUsd ?? cfg!.defaultUserDailyUsd ?? null;
  const effectiveUserMonthly = memberCap?.monthlyUsd ?? cfg!.defaultUserMonthlyUsd ?? null;
  const userTeams = Object.entries(cfg!.teamCaps ?? {}).filter(([, t]) => t.memberIds.includes(userId));

  const needOrgDaily = cfg!.orgDailyUsd !== null;
  const needOrgMonthly = cfg!.orgMonthlyUsd !== null;
  const needTeamDaily = userTeams.some(([, t]) => (t.dailyUsd ?? null) !== null);
  const needTeamMonthly = userTeams.some(([, t]) => (t.monthlyUsd ?? null) !== null);
  const needUserDaily = !isAdmin && effectiveUserDaily !== null;
  const needUserMonthly = !isAdmin && effectiveUserMonthly !== null;

  if (!needOrgDaily && !needOrgMonthly && !needTeamDaily && !needTeamMonthly && !needUserDaily && !needUserMonthly) {
    return;
  }

  let orgMemberIds: string[] = [userId];
  if (needOrgDaily || needOrgMonthly) {
    try {
      const memberships = await prisma.membership.findMany({
        where: { organizationId: orgId },
        select: { userId: true },
      });
      orgMemberIds = [...new Set([userId, ...memberships.map((m) => m.userId)])];
    } catch {
      return; // fail-open on read error
    }
  }

  const allTeamMembers = userTeams.flatMap(([, t]) => t.memberIds);
  const queryUsers = [...new Set([userId, ...orgMemberIds, ...allTeamMembers])];
  const to = new Date(now.getTime() + 60_000);

  try {
    if (needOrgDaily || needTeamDaily || needUserDaily) {
      const daySpend = await usersPeriodSpendUsd(queryUsers, startOfUtcDay(now), to, now);

      if (needOrgDaily && cfg!.orgDailyUsd !== null) {
        const spent = sumMap(daySpend, orgMemberIds);
        void maybeEmitSoftThresholdAlert({
          orgId, scope: 'org', window: 'daily', spentUsd: spent, capUsd: cfg!.orgDailyUsd,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= cfg!.orgDailyUsd) throw new SpendCapReachedError(cfg!.orgDailyUsd, spent);
      }

      for (const [teamId, team] of userTeams) {
        if ((team.dailyUsd ?? null) === null) continue;
        const spent = sumMap(daySpend, team.memberIds);
        void maybeEmitSoftThresholdAlert({
          orgId, scope: `team:${teamId}`, window: 'daily', spentUsd: spent, capUsd: team.dailyUsd!,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= team.dailyUsd!) throw new SpendCapReachedError(team.dailyUsd!, spent);
      }

      if (needUserDaily && effectiveUserDaily !== null) {
        const spent = daySpend.get(userId)?.usd ?? 0;
        void maybeEmitSoftThresholdAlert({
          orgId, scope: `user:${userId}`, window: 'daily', spentUsd: spent, capUsd: effectiveUserDaily,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= effectiveUserDaily) throw new SpendCapReachedError(effectiveUserDaily, spent);
      }
    }

    if (needOrgMonthly || needTeamMonthly || needUserMonthly) {
      const monthSpend = await usersPeriodSpendUsd(queryUsers, startOfUtcMonth(now), to, now);

      if (needOrgMonthly && cfg!.orgMonthlyUsd !== null) {
        const spent = sumMap(monthSpend, orgMemberIds);
        void maybeEmitSoftThresholdAlert({
          orgId, scope: 'org', window: 'monthly', spentUsd: spent, capUsd: cfg!.orgMonthlyUsd,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= cfg!.orgMonthlyUsd) throw new SpendCapReachedError(cfg!.orgMonthlyUsd, spent);
      }

      for (const [teamId, team] of userTeams) {
        if ((team.monthlyUsd ?? null) === null) continue;
        const spent = sumMap(monthSpend, team.memberIds);
        void maybeEmitSoftThresholdAlert({
          orgId, scope: `team:${teamId}`, window: 'monthly', spentUsd: spent, capUsd: team.monthlyUsd!,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= team.monthlyUsd!) throw new SpendCapReachedError(team.monthlyUsd!, spent);
      }

      if (needUserMonthly && effectiveUserMonthly !== null) {
        const spent = monthSpend.get(userId)?.usd ?? 0;
        void maybeEmitSoftThresholdAlert({
          orgId, scope: `user:${userId}`, window: 'monthly', spentUsd: spent, capUsd: effectiveUserMonthly,
          thresholds: cfg!.alertThresholdsPct, webhookUrl: cfg!.alertWebhookUrl, now,
        });
        if (spent >= effectiveUserMonthly) throw new SpendCapReachedError(effectiveUserMonthly, spent);
      }
    }
  } catch (err: any) {
    if (err instanceof SpendCapReachedError || err?.name === 'SpendCapReachedError') throw err;
    logger.warn(`spend-budget: budget check unreadable for org ${orgId}, allowing send: ${err?.message ?? err}`);
  }
}

// ── Chargeback report & CSV export ───────────────────────────────────────────

export async function buildOrgChargebackReport(
  orgId: string,
  opts: { from: Date; to: Date; now?: Date },
): Promise<OrgChargebackReport> {
  const now = opts.now ?? new Date();
  const [cfg, memberships] = await Promise.all([
    getOrgSpendBudgetConfig(orgId),
    prisma.membership.findMany({
      where: { organizationId: orgId },
      include: { user: { select: { id: true, email: true, name: true } } },
    }),
  ]);

  const userIds = memberships.map((m) => m.userId);
  const spendMap = await usersPeriodSpendUsd(userIds, opts.from, opts.to, now);

  // Map each user to their primary team & cost center
  const teamByUser = new Map<string, { id: string; label: string; costCenter: string | null }>();
  for (const [teamId, team] of Object.entries(cfg?.teamCaps ?? {})) {
    for (const uid of team.memberIds) {
      if (!teamByUser.has(uid)) teamByUser.set(uid, { id: teamId, label: team.label, costCenter: team.costCenter ?? null });
    }
  }

  const members: OrgChargebackRow[] = memberships.map((m) => {
    const stat = spendMap.get(m.userId) ?? { usd: 0, runs: 0 };
    const team = teamByUser.get(m.userId);
    const memberOverride = cfg?.memberCaps?.[m.userId];
    const costCenter = memberOverride?.costCenter || team?.costCenter || 'unassigned';
    return {
      userId: m.userId,
      email: m.user?.email ?? null,
      name: m.user?.name ?? null,
      costCenter,
      teamId: team?.id ?? null,
      teamLabel: team?.label ?? null,
      spendUsd: Number(stat.usd.toFixed(6)),
      runs: stat.runs,
    };
  }).sort((a, b) => b.spendUsd - a.spendUsd || a.userId.localeCompare(b.userId));

  const ccMap = new Map<string, { spendUsd: number; runs: number; members: number }>();
  let totalUsd = 0;
  let totalRuns = 0;
  for (const row of members) {
    totalUsd += row.spendUsd;
    totalRuns += row.runs;
    const cc = ccMap.get(row.costCenter) ?? { spendUsd: 0, runs: 0, members: 0 };
    cc.spendUsd += row.spendUsd;
    cc.runs += row.runs;
    cc.members += 1;
    ccMap.set(row.costCenter, cc);
  }

  const byCostCenter = [...ccMap.entries()]
    .map(([costCenter, v]) => ({
      costCenter,
      spendUsd: Number(v.spendUsd.toFixed(6)),
      runs: v.runs,
      members: v.members,
    }))
    .sort((a, b) => b.spendUsd - a.spendUsd || a.costCenter.localeCompare(b.costCenter));

  return {
    organizationId: orgId,
    from: opts.from.toISOString(),
    to: opts.to.toISOString(),
    totalUsd: Number(totalUsd.toFixed(6)),
    totalRuns,
    byCostCenter,
    members,
  };
}

/** Escape a CSV cell safely and neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR). */
function csvCell(raw: unknown): string {
  let s = String(raw ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function formatChargebackCsv(report: OrgChargebackReport): string {
  const header = ['user_id', 'email', 'name', 'cost_center', 'team_id', 'team_label', 'spend_usd', 'runs'].join(',');
  const lines = report.members.map((m) =>
    [
      csvCell(m.userId),
      csvCell(m.email ?? ''),
      csvCell(m.name ?? ''),
      csvCell(m.costCenter),
      csvCell(m.teamId ?? ''),
      csvCell(m.teamLabel ?? ''),
      m.spendUsd.toFixed(6),
      String(m.runs),
    ].join(','),
  );
  return [header, ...lines].join('\n') + '\n';
}
