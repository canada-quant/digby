/**
 * User-scoped token & usage reporting (`GET /api/digby/usage/report`).
 *
 * Gives every signed-in adult user full visibility into WHAT is consuming
 * their tokens and usage budget across:
 *   - Sessions (individual chats, coding sessions, spawned sub-sessions,
 *     supervisors, agent/assistant threads, and synthetic background consumers)
 *   - Framework & product entities (Chats, Coding sessions, Sub-sessions,
 *     Project supervisors, Fleet supervisor, Digby Framework [admin-only],
 *     Named agents, Assistants, Ambient watch, Memory & indexing, Web/media)
 *   - Projects / folders (with live schedule counts and project spend caps)
 *   - Named agents & Assistants
 *   - Trigger sources (Interactive vs. Scheduled routines vs. Event hooks vs.
 *     Autonomous/background)
 *   - Time-series activity (hourly for Today UTC; daily for 7d / 14d / 30d),
 *     split into Interactive vs. Automated
 *
 * Data sources — BOTH 100% index-driven per user (never a fleet-wide scan):
 *   1. `loop_metrics` (`run_spend`, `run_tokens_in`, `run_tokens_out`, 30d
 *      retention) via three disjoint indexed arms:
 *        · Arm A: chats owned by the user where `meta.billUserId` is unset
 *          (`crossmodel_chats(userId)` → `loop_metrics(sessionId, kind, createdAt)`)
 *        · Arm B: shared chats where the user is a `ChatMember` AND
 *          `meta.billUserId = userId` (`chat_members(userId, status)` → `loop_metrics`)
 *        · Arm C: account-level Ambient Watch synthetic session
 *          `chatless-ambient-<userId>` (`loop_metrics(sessionId, kind, createdAt)`)
 *   2. `usage_events` (`usage_events(userId, occurredAt)`), fail-open, for
 *      non-LLM-run surfaces (`embedding`, `web`, `image`, `video`, `sandbox`,
 *      `stt`, `tts`) so embeddings and tool/media calls are visible without
 *      double-counting LLM runs already in `loop_metrics`. Internal provider
 *      `costUsdMicro` is NEVER read or returned.
 *
 * Zero-Disclosure Minimal View & Framework Isolation (hard invariants):
 *   - Non-admin viewers NEVER receive vendor model IDs, endpoint labels, seat
 *     names, internal decision-gate/reflection plumbing names, or the Digby
 *     Framework project classification (`byModel` and `harnessOverhead` are
 *     omitted; `framework` entity kind is never emitted for non-admins).
 *   - Admin viewers (`isAdminViewer(viewer)`) additionally see `framework`
 *     entity attribution, `byModel` (canonicalized via `spend-model-keys`),
 *     and `harnessOverhead` (decision gate & reflection council breakdown).
 */

import prisma from '../../../config/database';
import { isAdminViewer, type ViewerLike } from '../view/view-mode';
import { isFrameworkProjectRow, instanceOwnRepoSlugSoft } from './framework-project';
// OSS build: this tree ships no usage-billing module and no daily spend-cap
// surface (lifetime cap only), so the allowance block reports the self-host
// fallback (no daily cap) and billing stays off. Local seams keep the report
// contract identical to the product line's.
const billingEnabled = (): boolean => false;
async function readBillingAccountSummary(_userId: string): Promise<any> {
  return null;
}
const dailySpendCapUsd = (): number | null => null;
import { DECISION_SPEND_PROFILE, decisionCallUsd, decisionPriceFor } from './decision-gate-pricing';
import { bareToSpecMap, canonicalSpendModelKey } from './spend-model-keys';
import { PRICES, turnCostUsd } from '../coding/cost';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const USAGE_REPORT_RETENTION_DAYS = 30;
export const MAX_REPORT_SESSIONS = 100;

export type UsageReportWindow = 'today' | '7d' | '14d' | '30d';

export type UsageEntityKind =
  | 'chat'
  | 'coding_session'
  | 'sub_session'
  | 'project_supervisor'
  | 'fleet_supervisor'
  | 'framework'
  | 'named_agent'
  | 'assistant'
  | 'ambient_watch'
  | 'memory_indexing'
  | 'tools_media';

export type UsageTriggerBucket = 'interactive' | 'scheduled' | 'hook' | 'autonomous';

export interface UsageReportTotals {
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  cacheHitPct: number | null;
  usd: number;
  runs: number;
  interactiveTokens: number;
  automatedTokens: number;
  interactiveUsd: number;
  automatedUsd: number;
  interactivePct: number;
  automatedPct: number;
  activeSessionsCount: number;
  activeSchedulesCount: number;
}

export interface UsageSeriesPoint {
  /** ISO date ('YYYY-MM-DD') for daily windows, or ISO UTC hour ('YYYY-MM-DDTHH:00:00Z') for 'today'. */
  bucket: string;
  label: string;
  tokensIn: number;
  tokensOut: number;
  tokensTotal: number;
  interactiveTokens: number;
  automatedTokens: number;
  usd: number;
  interactiveUsd: number;
  automatedUsd: number;
  runs: number;
}

export interface UsageEntityKindRow {
  kind: UsageEntityKind;
  count: number;
  runs: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  usd: number;
  sharePct: number;
  units?: number;
  unitKind?: string | null;
}

export interface UsageTriggerRow {
  trigger: UsageTriggerBucket;
  runs: number;
  tokensTotal: number;
  usd: number;
  sharePct: number;
}

export interface UsageProjectRow {
  projectId: string | null;
  name: string;
  isFramework: boolean;
  isUserSpace: boolean;
  archived: boolean;
  sessionsCount: number;
  activeSchedulesCount: number;
  supervisorChatId: string | null;
  spendCapUsdPerDay: number | null;
  runs: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  usd: number;
  sharePct: number;
}

export interface UsageAgentRow {
  kind: 'named_agent' | 'assistant';
  id: string;
  name: string;
  emoji: string | null;
  status: string | null;
  proactiveEnabled: boolean;
  sessionsCount: number;
  runs: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  usd: number;
  sharePct: number;
}

export interface UsageSessionRow {
  /** Stable unique row key (chat id or synthetic id like 'ambient_watch', 'memory_indexing', 'tools:web'). */
  id: string;
  /** Real chat id when navigable via `/digby?chatId=...`; null for non-chat background consumers. */
  chatId: string | null;
  title: string;
  entityKind: UsageEntityKind;
  projectId: string | null;
  projectName: string | null;
  agentId: string | null;
  agentName: string | null;
  archived: boolean;
  ghostMode: boolean;
  shared: boolean;
  activeScheduleCount: number;
  scheduleCadenceSec: number | null;
  runs: number;
  interactiveRuns: number;
  scheduledRuns: number;
  automatedRuns: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  cacheHitPct: number | null;
  usd: number;
  sharePct: number;
  lastActiveAt: string | null;
  units?: number;
  unitKind?: string | null;
}

export interface UsageAllowanceContext {
  kind: 'monthly_included' | 'daily_free' | 'daily_cap';
  limitUsd: number | null;
  usedUsd: number;
  remainingUsd: number | null;
  resetsAt: string;
  balanceUsd: number | null;
  planName: string | null;
  exempt: boolean;
  billingEnabled: boolean;
}

export interface UsageModelRow {
  model: string;
  profile: 'main' | 'decision';
  runs: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
  tokensTotal: number;
  cacheHitPct: number | null;
  usd: number;
  sharePct: number;
  estimated: boolean;
}

export interface UsageHarnessOverhead {
  decisionCalls: number;
  decisionTokens: number;
  decisionUsd: number;
  reflectionRuns: number;
  reflectionTokens: number;
  reflectionUsd: number;
}

export interface UserUsageReport {
  window: UsageReportWindow;
  since: string;
  until: string;
  bucketUnit: 'hour' | 'day';
  retentionDays: number;
  totals: UsageReportTotals;
  series: UsageSeriesPoint[];
  byEntityKind: UsageEntityKindRow[];
  byTrigger: UsageTriggerRow[];
  byProject: UsageProjectRow[];
  byAgent: UsageAgentRow[];
  sessions: UsageSessionRow[];
  totalSessionsCount: number;
  allowance: UsageAllowanceContext | null;
  /** Admin-only: strictly undefined for non-admin viewers. */
  byModel?: UsageModelRow[];
  /** Admin-only: strictly undefined for non-admin viewers. */
  harnessOverhead?: UsageHarnessOverhead;
}

// ── Raw row shapes (exported for pure-helper unit tests) ────────────────────

export interface RawSessionMetricRow {
  session_id: string;
  kind: string;
  profile: string | null;
  trigger_kind: string | null;
  cnt: number | string | null;
  v: number | string | null;
  cached: number | string | null;
  last_at: Date | string | null;
}

export interface RawSeriesMetricRow {
  bucket: Date | string;
  kind: string;
  trigger_kind: string | null;
  profile: string | null;
  cnt: number | string | null;
  v: number | string | null;
}

export interface RawModelMetricRow {
  model: string | null;
  kind: string;
  profile: string | null;
  cnt: number | string | null;
  v: number | string | null;
  cached: number | string | null;
  estimated: boolean | null;
}

export interface RawSurfaceEventRow {
  surface: string;
  session_id: string | null;
  bucket: Date | string;
  cnt: number | string | null;
  tokens_in: number | string | null;
  tokens_cached: number | string | null;
  tokens_out: number | string | null;
  units: number | string | null;
  bill_usd: number | string | null;
}

export interface HydratedChatMeta {
  id: string;
  title: string;
  userId: string;
  projectId: string | null;
  isSupervisor: boolean;
  isProjectSupervisor: boolean;
  parentChatId: string | null;
  namedAgentId: string | null;
  assistantId: string | null;
  ghostMode: boolean;
  archivedAt: Date | null;
  updatedAt: Date;
  hasCodingState: boolean;
}

export interface HydratedProjectMeta {
  id: string;
  name: string;
  repoUrl: string | null;
  isUserSpace: boolean;
  archivedAt: Date | null;
  supervisorChatId: string | null;
  spendCapUsdPerDay: number | null;
}

export interface HydratedAgentMeta {
  id: string;
  name: string;
  emoji: string | null;
  status: string | null;
  proactiveEnabled: boolean;
}

export interface HydratedAssistantMeta {
  id: string;
  name: string;
  emoji: string | null;
}

export interface HydratedScheduleInfo {
  count: number;
  shortestIntervalSec: number | null;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

export function normalizeUsageWindow(raw: unknown): UsageReportWindow {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'today' || s === '1d' || s === '24h' || s === '1') return 'today';
  if (s === '14d' || s === '14') return '14d';
  if (s === '30d' || s === '30') return '30d';
  return '7d';
}

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function startOfUtcHour(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()));
}

export function windowBounds(window: UsageReportWindow, now: Date): { since: Date; until: Date; bucketUnit: 'hour' | 'day'; bucketCount: number } {
  const today0 = startOfUtcDay(now);
  if (window === 'today') {
    const hours = Math.max(1, now.getUTCHours() + 1);
    return { since: today0, until: now, bucketUnit: 'hour', bucketCount: hours };
  }
  const days = window === '30d' ? 30 : window === '14d' ? 14 : 7;
  const since = new Date(today0.getTime() - (days - 1) * DAY_MS);
  return { since, until: now, bucketUnit: 'day', bucketCount: days };
}

export function classifyTriggerBucket(triggerKind: string | null | undefined, profile: string | null | undefined): UsageTriggerBucket {
  const p = String(profile ?? '').trim().toLowerCase();
  if (p === 'proactive' || p === 'decision' || p === 'reflection_council') return 'autonomous';
  const t = String(triggerKind ?? '').trim().toLowerCase();
  if (t === 'schedule') return 'scheduled';
  if (t === 'hook') return 'hook';
  if (t === 'machine') return 'autonomous';
  return 'interactive';
}

/**
 * Classify a chat/session into one mutually exclusive entity kind.
 * Framework classification is strictly ADMIN-ONLY so non-admin users never
 * receive internal framework identity.
 */
export function classifySessionEntity(
  chat: HydratedChatMeta | undefined,
  project: HydratedProjectMeta | undefined,
  opts: { isAdmin: boolean; ownRepoSlug: string; sessionId: string; userId: string },
): UsageEntityKind {
  if (opts.sessionId === `chatless-ambient-${opts.userId}`) return 'ambient_watch';
  if (!chat) return 'chat';
  if (opts.isAdmin && project && isFrameworkProjectRow(project, opts.ownRepoSlug)) {
    return 'framework';
  }
  if (chat.isSupervisor) return 'fleet_supervisor';
  if (chat.isProjectSupervisor) return 'project_supervisor';
  if (chat.namedAgentId) return 'named_agent';
  if (chat.assistantId) return 'assistant';
  if (chat.parentChatId) return 'sub_session';
  if (chat.hasCodingState) return 'coding_session';
  return 'chat';
}

function roundUsd(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 10_000) / 10_000;
}

function roundPct(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const parsed = d instanceof Date ? d : new Date(d);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function bucketKeyOf(d: Date | string, unit: 'hour' | 'day'): string {
  const dt = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(dt.getTime())) return '';
  if (unit === 'hour') return startOfUtcHour(dt).toISOString();
  return startOfUtcDay(dt).toISOString().slice(0, 10);
}

function surfaceLabel(surface: string): string {
  switch (surface) {
    case 'embedding': return 'Memory & search indexing';
    case 'web': return 'Web search & browsing';
    case 'image': return 'Image generation';
    case 'video': return 'Video generation';
    case 'sandbox': return 'Code sandbox';
    case 'stt': return 'Voice transcription';
    case 'tts': return 'Voice synthesis';
    default: return surface.replace(/_/g, ' ');
  }
}

export interface BuildUsageReportInput {
  userId: string;
  isAdmin: boolean;
  ownRepoSlug: string;
  window: UsageReportWindow;
  now: Date;
  sessionRows: RawSessionMetricRow[];
  seriesRows: RawSeriesMetricRow[];
  surfaceRows: RawSurfaceEventRow[];
  modelRows?: RawModelMetricRow[];
  bareToSpec?: Map<string, string>;
  registryPrices?: Map<string, { in?: number; out?: number } | null>;
  chatsById: Map<string, HydratedChatMeta>;
  projectsById: Map<string, HydratedProjectMeta>;
  agentsById: Map<string, HydratedAgentMeta>;
  assistantsById: Map<string, HydratedAssistantMeta>;
  schedulesByChatId: Map<string, HydratedScheduleInfo>;
  allowance: UsageAllowanceContext | null;
}

/**
 * PURE aggregation core — converts pre-aggregated SQL rows + hydrated metadata
 * into the final `UserUsageReport`. Exported for exhaustive unit testing.
 */
export function buildUserUsageReport(input: BuildUsageReportInput): UserUsageReport {
  const { since, until, bucketUnit, bucketCount } = windowBounds(input.window, input.now);
  const ambientSid = `chatless-ambient-${input.userId}`;

  // ── 1. Dense time-series scaffold ─────────────────────────────────────────
  const seriesMap = new Map<string, UsageSeriesPoint>();
  const startMs = since.getTime();
  const stepMs = bucketUnit === 'hour' ? HOUR_MS : DAY_MS;
  for (let i = 0; i < bucketCount; i++) {
    const dt = new Date(startMs + i * stepMs);
    const key = bucketUnit === 'hour' ? dt.toISOString() : dt.toISOString().slice(0, 10);
    const label = bucketUnit === 'hour' ? `${String(dt.getUTCHours()).padStart(2, '0')}:00` : key.slice(5);
    seriesMap.set(key, {
      bucket: key,
      label,
      tokensIn: 0,
      tokensOut: 0,
      tokensTotal: 0,
      interactiveTokens: 0,
      automatedTokens: 0,
      usd: 0,
      interactiveUsd: 0,
      automatedUsd: 0,
      runs: 0,
    });
  }

  for (const r of input.seriesRows) {
    const key = bucketKeyOf(r.bucket, bucketUnit);
    const pt = seriesMap.get(key);
    if (!pt) continue;
    const v = toNum(r.v);
    const cnt = toNum(r.cnt);
    const trig = classifyTriggerBucket(r.trigger_kind, r.profile);
    const isInteractive = trig === 'interactive';
    if (r.kind === 'run_spend') {
      pt.runs += cnt;
      pt.usd += v;
      if (isInteractive) pt.interactiveUsd += v;
      else pt.automatedUsd += v;
    } else if (r.kind === 'run_tokens_in') {
      pt.tokensIn += v;
      pt.tokensTotal += v;
      if (isInteractive) pt.interactiveTokens += v;
      else pt.automatedTokens += v;
    } else if (r.kind === 'run_tokens_out') {
      pt.tokensOut += v;
      pt.tokensTotal += v;
      if (isInteractive) pt.interactiveTokens += v;
      else pt.automatedTokens += v;
    }
  }

  // ── 2. Per-session aggregation from loop_metrics ──────────────────────────
  interface SessionAcc {
    id: string;
    chatId: string | null;
    title: string;
    entityKind: UsageEntityKind;
    projectId: string | null;
    projectName: string | null;
    agentId: string | null;
    agentName: string | null;
    archived: boolean;
    ghostMode: boolean;
    shared: boolean;
    activeScheduleCount: number;
    scheduleCadenceSec: number | null;
    runs: number;
    interactiveRuns: number;
    scheduledRuns: number;
    automatedRuns: number;
    tokensIn: number;
    tokensCached: number;
    tokensOut: number;
    usd: number;
    lastActiveMs: number;
    units: number;
    unitKind: string | null;
  }

  const sessionMap = new Map<string, SessionAcc>();
  const triggerTotals = new Map<UsageTriggerBucket, { runs: number; tokensTotal: number; usd: number }>([
    ['interactive', { runs: 0, tokensTotal: 0, usd: 0 }],
    ['scheduled', { runs: 0, tokensTotal: 0, usd: 0 }],
    ['hook', { runs: 0, tokensTotal: 0, usd: 0 }],
    ['autonomous', { runs: 0, tokensTotal: 0, usd: 0 }],
  ]);

  const harnessOverhead: UsageHarnessOverhead = {
    decisionCalls: 0,
    decisionTokens: 0,
    decisionUsd: 0,
    reflectionRuns: 0,
    reflectionTokens: 0,
    reflectionUsd: 0,
  };

  let totalTokensIn = 0;
  let totalTokensCached = 0;
  let totalTokensOut = 0;
  let totalUsd = 0;
  let totalRuns = 0;

  const ensureSessionAcc = (sid: string): SessionAcc => {
    let acc = sessionMap.get(sid);
    if (acc) return acc;
    const isAmbient = sid === ambientSid;
    const chat = isAmbient ? undefined : input.chatsById.get(sid);
    const project = chat?.projectId ? input.projectsById.get(chat.projectId) : undefined;
    const entityKind = classifySessionEntity(chat, project, {
      isAdmin: input.isAdmin,
      ownRepoSlug: input.ownRepoSlug,
      sessionId: sid,
      userId: input.userId,
    });
    const agent = chat?.namedAgentId ? input.agentsById.get(chat.namedAgentId) : undefined;
    const assistant = !agent && chat?.assistantId ? input.assistantsById.get(chat.assistantId) : undefined;
    const sched = input.schedulesByChatId.get(sid);
    const isFrameworkProj = Boolean(input.isAdmin && project && isFrameworkProjectRow(project, input.ownRepoSlug));
    const projectName = project
      ? (isFrameworkProj ? 'Digby Framework' : project.isUserSpace ? 'Personal workspace' : project.name)
      : null;
    const title = isAmbient
      ? 'Ambient inbox & calendar watch'
      : (chat?.title?.trim() || (entityKind === 'fleet_supervisor' ? 'Fleet Supervisor' : 'Untitled chat'));
    acc = {
      id: isAmbient ? 'ambient_watch' : sid,
      chatId: isAmbient || !chat ? null : chat.id,
      title,
      entityKind,
      projectId: project?.id ?? null,
      projectName,
      agentId: agent?.id ?? assistant?.id ?? null,
      agentName: agent?.name ?? assistant?.name ?? null,
      archived: Boolean(chat?.archivedAt),
      ghostMode: Boolean(chat?.ghostMode),
      shared: Boolean(chat && chat.userId !== input.userId),
      activeScheduleCount: sched?.count ?? 0,
      scheduleCadenceSec: sched?.shortestIntervalSec ?? null,
      runs: 0,
      interactiveRuns: 0,
      scheduledRuns: 0,
      automatedRuns: 0,
      tokensIn: 0,
      tokensCached: 0,
      tokensOut: 0,
      usd: 0,
      lastActiveMs: 0,
      units: 0,
      unitKind: null,
    };
    sessionMap.set(sid, acc);
    return acc;
  };

  for (const r of input.sessionRows) {
    const sid = String(r.session_id || '').trim();
    if (!sid) continue;
    const acc = ensureSessionAcc(sid);
    const v = toNum(r.v);
    const cnt = toNum(r.cnt);
    const cached = toNum(r.cached);
    const prof = String(r.profile ?? '').trim().toLowerCase();
    const trig = classifyTriggerBucket(r.trigger_kind, r.profile);
    const trigAcc = triggerTotals.get(trig)!;
    const lastIso = toIso(r.last_at);
    if (lastIso) {
      const ms = new Date(lastIso).getTime();
      if (ms > acc.lastActiveMs) acc.lastActiveMs = ms;
    }

    if (r.kind === 'run_spend') {
      acc.runs += cnt;
      acc.usd += v;
      totalRuns += cnt;
      totalUsd += v;
      trigAcc.runs += cnt;
      trigAcc.usd += v;
      if (trig === 'interactive') acc.interactiveRuns += cnt;
      else if (trig === 'scheduled') acc.scheduledRuns += cnt;
      else acc.automatedRuns += cnt;
      if (prof === DECISION_SPEND_PROFILE) {
        harnessOverhead.decisionCalls += cnt;
        harnessOverhead.decisionUsd += v;
      } else if (prof === 'reflection_council') {
        harnessOverhead.reflectionRuns += cnt;
        harnessOverhead.reflectionUsd += v;
      }
    } else if (r.kind === 'run_tokens_in') {
      acc.tokensIn += v;
      acc.tokensCached += cached;
      totalTokensIn += v;
      totalTokensCached += cached;
      trigAcc.tokensTotal += v;
      if (prof === DECISION_SPEND_PROFILE) harnessOverhead.decisionTokens += v;
      else if (prof === 'reflection_council') harnessOverhead.reflectionTokens += v;
    } else if (r.kind === 'run_tokens_out') {
      acc.tokensOut += v;
      totalTokensOut += v;
      trigAcc.tokensTotal += v;
      if (prof === DECISION_SPEND_PROFILE) harnessOverhead.decisionTokens += v;
      else if (prof === 'reflection_council') harnessOverhead.reflectionTokens += v;
    }
  }

  // ── 3. Non-LLM-run usage_events (embeddings, web, image, video, sandbox) ──
  const syntheticSurfaceMap = new Map<string, SessionAcc>();
  for (const r of input.surfaceRows) {
    const surface = String(r.surface || '').trim().toLowerCase();
    if (!surface) continue;
    const cnt = toNum(r.cnt);
    const tIn = toNum(r.tokens_in);
    const tCached = toNum(r.tokens_cached);
    const tOut = toNum(r.tokens_out);
    const units = toNum(r.units);
    const usd = toNum(r.bill_usd);
    if (cnt <= 0 && tIn <= 0 && tOut <= 0 && usd <= 0) continue;

    const kind: UsageEntityKind = surface === 'embedding' ? 'memory_indexing' : 'tools_media';
    const syntheticKey = surface === 'embedding' ? 'memory_indexing' : `tools:${surface}`;

    // Fold into time-series as automated/background activity
    const bKey = bucketKeyOf(r.bucket, bucketUnit);
    const pt = seriesMap.get(bKey);
    if (pt) {
      pt.runs += cnt;
      pt.tokensIn += tIn;
      pt.tokensOut += tOut;
      pt.tokensTotal += tIn + tOut;
      pt.automatedTokens += tIn + tOut;
      pt.usd += usd;
      pt.automatedUsd += usd;
    }

    totalRuns += cnt;
    totalTokensIn += tIn;
    totalTokensCached += tCached;
    totalTokensOut += tOut;
    totalUsd += usd;

    const autoTrig = triggerTotals.get('autonomous')!;
    autoTrig.runs += cnt;
    autoTrig.tokensTotal += tIn + tOut;
    autoTrig.usd += usd;

    let acc = syntheticSurfaceMap.get(syntheticKey);
    if (!acc) {
      acc = {
        id: syntheticKey,
        chatId: null,
        title: surfaceLabel(surface),
        entityKind: kind,
        projectId: null,
        projectName: null,
        agentId: null,
        agentName: null,
        archived: false,
        ghostMode: false,
        shared: false,
        activeScheduleCount: 0,
        scheduleCadenceSec: null,
        runs: 0,
        interactiveRuns: 0,
        scheduledRuns: 0,
        automatedRuns: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensOut: 0,
        usd: 0,
        lastActiveMs: 0,
        units: 0,
        unitKind: surface === 'embedding' ? 'tokens' : surface === 'image' ? 'images' : surface === 'video' ? 'videos' : 'calls',
      };
      syntheticSurfaceMap.set(syntheticKey, acc);
    }
    acc.runs += cnt;
    acc.automatedRuns += cnt;
    acc.tokensIn += tIn;
    acc.tokensCached += tCached;
    acc.tokensOut += tOut;
    acc.usd += usd;
    acc.units += units > 0 ? units : cnt;
    const bIso = toIso(r.bucket);
    if (bIso) {
      const ms = new Date(bIso).getTime();
      if (ms > acc.lastActiveMs) acc.lastActiveMs = ms;
    }
  }

  const allSessionAccs = [...sessionMap.values(), ...syntheticSurfaceMap.values()].filter(
    (s) => s.runs > 0 || s.tokensIn > 0 || s.tokensOut > 0 || s.usd > 0,
  );
  const totalTokens = Math.round(totalTokensIn + totalTokensOut);
  const shareDenominator = totalTokens > 0 ? 'tokens' : 'usd';
  const shareOf = (tokens: number, usd: number) =>
    shareDenominator === 'tokens' ? roundPct(tokens, totalTokens) : roundPct(usd, totalUsd);

  // ── 4. Entity-kind rollup ─────────────────────────────────────────────────
  const entityMap = new Map<UsageEntityKind, UsageEntityKindRow>();
  for (const s of allSessionAccs) {
    let e = entityMap.get(s.entityKind);
    if (!e) {
      e = {
        kind: s.entityKind,
        count: 0,
        runs: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensOut: 0,
        tokensTotal: 0,
        usd: 0,
        sharePct: 0,
      };
      entityMap.set(s.entityKind, e);
    }
    e.count += 1;
    e.runs += s.runs;
    e.tokensIn += s.tokensIn;
    e.tokensCached += s.tokensCached;
    e.tokensOut += s.tokensOut;
    e.tokensTotal += s.tokensIn + s.tokensOut;
    e.usd += s.usd;
    if (s.units > 0 && s.unitKind && s.unitKind !== 'tokens') {
      e.units = (e.units ?? 0) + s.units;
      e.unitKind = e.unitKind ?? s.unitKind;
    }
  }
  const byEntityKind: UsageEntityKindRow[] = [...entityMap.values()]
    .map((e) => ({
      ...e,
      tokensIn: Math.round(e.tokensIn),
      tokensCached: Math.round(e.tokensCached),
      tokensOut: Math.round(e.tokensOut),
      tokensTotal: Math.round(e.tokensTotal),
      usd: roundUsd(e.usd),
      sharePct: shareOf(e.tokensTotal, e.usd),
    }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal || b.usd - a.usd);

  // ── 5. Trigger-source rollup ──────────────────────────────────────────────
  const byTrigger: UsageTriggerRow[] = (['interactive', 'scheduled', 'hook', 'autonomous'] as const)
    .map((trigger) => {
      const t = triggerTotals.get(trigger)!;
      return {
        trigger,
        runs: Math.round(t.runs),
        tokensTotal: Math.round(t.tokensTotal),
        usd: roundUsd(t.usd),
        sharePct: shareOf(t.tokensTotal, t.usd),
      };
    })
    .filter((t) => t.runs > 0 || t.tokensTotal > 0 || t.usd > 0)
    .sort((a, b) => b.tokensTotal - a.tokensTotal || b.usd - a.usd);

  // ── 6. Project / Folder rollup ────────────────────────────────────────────
  const projMap = new Map<string, UsageProjectRow>();
  for (const s of sessionMap.values()) {
    if (!s.chatId) continue; // exclude synthetic ambient_watch / embeddings from folder rollup
    const key = s.projectId ?? '__none__';
    let p = projMap.get(key);
    if (!p) {
      const meta = s.projectId ? input.projectsById.get(s.projectId) : undefined;
      const isFw = Boolean(input.isAdmin && meta && isFrameworkProjectRow(meta, input.ownRepoSlug));
      p = {
        projectId: s.projectId,
        name: s.projectName ?? 'Unfiled chats',
        isFramework: isFw,
        isUserSpace: Boolean(meta?.isUserSpace),
        archived: Boolean(meta?.archivedAt),
        sessionsCount: 0,
        activeSchedulesCount: 0,
        supervisorChatId: meta?.supervisorChatId ?? null,
        spendCapUsdPerDay: meta?.spendCapUsdPerDay ?? null,
        runs: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensOut: 0,
        tokensTotal: 0,
        usd: 0,
        sharePct: 0,
      };
      projMap.set(key, p);
    }
    p.sessionsCount += 1;
    p.activeSchedulesCount += s.activeScheduleCount;
    p.runs += s.runs;
    p.tokensIn += s.tokensIn;
    p.tokensCached += s.tokensCached;
    p.tokensOut += s.tokensOut;
    p.tokensTotal += s.tokensIn + s.tokensOut;
    p.usd += s.usd;
  }
  const byProject: UsageProjectRow[] = [...projMap.values()]
    .map((p) => ({
      ...p,
      tokensIn: Math.round(p.tokensIn),
      tokensCached: Math.round(p.tokensCached),
      tokensOut: Math.round(p.tokensOut),
      tokensTotal: Math.round(p.tokensTotal),
      usd: roundUsd(p.usd),
      sharePct: shareOf(p.tokensTotal, p.usd),
    }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal || b.usd - a.usd);

  // ── 7. Named Agent & Assistant rollup ─────────────────────────────────────
  const agentMap = new Map<string, UsageAgentRow>();
  for (const s of sessionMap.values()) {
    if ((s.entityKind !== 'named_agent' && s.entityKind !== 'assistant') || !s.agentId) continue;
    const key = `${s.entityKind}:${s.agentId}`;
    let a = agentMap.get(key);
    if (!a) {
      const na = s.entityKind === 'named_agent' ? input.agentsById.get(s.agentId) : undefined;
      const asst = s.entityKind === 'assistant' ? input.assistantsById.get(s.agentId) : undefined;
      a = {
        kind: s.entityKind,
        id: s.agentId,
        name: na?.name ?? asst?.name ?? s.agentName ?? 'Agent',
        emoji: na?.emoji ?? asst?.emoji ?? null,
        status: na?.status ?? null,
        proactiveEnabled: Boolean(na?.proactiveEnabled),
        sessionsCount: 0,
        runs: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensOut: 0,
        tokensTotal: 0,
        usd: 0,
        sharePct: 0,
      };
      agentMap.set(key, a);
    }
    a.sessionsCount += 1;
    a.runs += s.runs;
    a.tokensIn += s.tokensIn;
    a.tokensCached += s.tokensCached;
    a.tokensOut += s.tokensOut;
    a.tokensTotal += s.tokensIn + s.tokensOut;
    a.usd += s.usd;
  }
  const byAgent: UsageAgentRow[] = [...agentMap.values()]
    .map((a) => ({
      ...a,
      tokensIn: Math.round(a.tokensIn),
      tokensCached: Math.round(a.tokensCached),
      tokensOut: Math.round(a.tokensOut),
      tokensTotal: Math.round(a.tokensTotal),
      usd: roundUsd(a.usd),
      sharePct: shareOf(a.tokensTotal, a.usd),
    }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal || b.usd - a.usd);

  // ── 8. Top sessions / entities list ───────────────────────────────────────
  const sortedSessions = [...allSessionAccs].sort(
    (a, b) => (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut) || b.usd - a.usd || b.runs - a.runs,
  );
  const sessions: UsageSessionRow[] = sortedSessions.slice(0, MAX_REPORT_SESSIONS).map((s) => {
    const tokTotal = Math.round(s.tokensIn + s.tokensOut);
    const tIn = Math.round(s.tokensIn);
    const tCached = Math.round(s.tokensCached);
    return {
      id: s.id,
      chatId: s.chatId,
      title: s.title,
      entityKind: s.entityKind,
      projectId: s.projectId,
      projectName: s.projectName,
      agentId: s.agentId,
      agentName: s.agentName,
      archived: s.archived,
      ghostMode: s.ghostMode,
      shared: s.shared,
      activeScheduleCount: s.activeScheduleCount,
      scheduleCadenceSec: s.scheduleCadenceSec,
      runs: Math.round(s.runs),
      interactiveRuns: Math.round(s.interactiveRuns),
      scheduledRuns: Math.round(s.scheduledRuns),
      automatedRuns: Math.round(s.automatedRuns),
      tokensIn: tIn,
      tokensCached: tCached,
      tokensOut: Math.round(s.tokensOut),
      tokensTotal: tokTotal,
      cacheHitPct: tIn > 0 ? Math.round((Math.min(tIn, tCached) / tIn) * 1000) / 10 : null,
      usd: roundUsd(s.usd),
      sharePct: shareOf(tokTotal, s.usd),
      lastActiveAt: s.lastActiveMs > 0 ? new Date(s.lastActiveMs).toISOString() : null,
      ...(s.units > 0 && s.unitKind && s.unitKind !== 'tokens' ? { units: Math.round(s.units), unitKind: s.unitKind } : {}),
    };
  });

  // ── 9. Summary totals & rounded series ────────────────────────────────────
  const interactiveTrig = triggerTotals.get('interactive')!;
  const interactiveTokens = Math.round(interactiveTrig.tokensTotal);
  const automatedTokens = Math.max(0, totalTokens - interactiveTokens);
  const interactiveUsd = roundUsd(interactiveTrig.usd);
  const automatedUsd = roundUsd(Math.max(0, totalUsd - interactiveTrig.usd));
  const activeSchedulesCount = [...sessionMap.values()].reduce((sum, s) => sum + s.activeScheduleCount, 0);

  const series: UsageSeriesPoint[] = [...seriesMap.values()].map((pt) => ({
    ...pt,
    tokensIn: Math.round(pt.tokensIn),
    tokensOut: Math.round(pt.tokensOut),
    tokensTotal: Math.round(pt.tokensTotal),
    interactiveTokens: Math.round(pt.interactiveTokens),
    automatedTokens: Math.round(pt.automatedTokens),
    usd: roundUsd(pt.usd),
    interactiveUsd: roundUsd(pt.interactiveUsd),
    automatedUsd: roundUsd(pt.automatedUsd),
    runs: Math.round(pt.runs),
  }));

  const totals: UsageReportTotals = {
    tokensIn: Math.round(totalTokensIn),
    tokensCached: Math.round(totalTokensCached),
    tokensOut: Math.round(totalTokensOut),
    tokensTotal: totalTokens,
    cacheHitPct: totalTokensIn > 0 ? Math.round((Math.min(totalTokensIn, totalTokensCached) / totalTokensIn) * 1000) / 10 : null,
    usd: roundUsd(totalUsd),
    runs: Math.round(totalRuns),
    interactiveTokens,
    automatedTokens,
    interactiveUsd,
    automatedUsd,
    interactivePct: shareOf(interactiveTokens, interactiveUsd),
    automatedPct: totalTokens > 0 || totalUsd > 0 ? Math.round((100 - shareOf(interactiveTokens, interactiveUsd)) * 10) / 10 : 0,
    activeSessionsCount: allSessionAccs.length,
    activeSchedulesCount,
  };

  // ── 10. Admin-only model & harness breakdown (NEVER emitted for non-admins)
  let byModel: UsageModelRow[] | undefined;
  let adminHarness: UsageHarnessOverhead | undefined;
  if (input.isAdmin) {
    const bareMap = input.bareToSpec ?? new Map<string, string>();
    const regPrices = input.registryPrices ?? new Map<string, { in?: number; out?: number } | null>();
    const mMap = new Map<string, { model: string; profile: 'main' | 'decision'; inTok: number; cachedTok: number; outTok: number; inCnt: number; outCnt: number; estimated: boolean }>();
    for (const r of input.modelRows ?? []) {
      const recorded = String(r.model || 'unknown').trim() || 'unknown';
      const isDecision = r.profile === DECISION_SPEND_PROFILE;
      const canonical = isDecision ? recorded : canonicalSpendModelKey(recorded, bareMap);
      const key = `${isDecision ? 'decision' : 'main'}:${canonical}`;
      let acc = mMap.get(key);
      if (!acc) {
        acc = { model: canonical, profile: isDecision ? 'decision' : 'main', inTok: 0, cachedTok: 0, outTok: 0, inCnt: 0, outCnt: 0, estimated: false };
        mMap.set(key, acc);
      }
      const v = toNum(r.v);
      const cnt = toNum(r.cnt);
      if (r.kind === 'run_tokens_in') {
        acc.inTok += v;
        acc.cachedTok += toNum(r.cached);
        acc.inCnt += cnt;
      } else if (r.kind === 'run_tokens_out') {
        acc.outTok += v;
        acc.outCnt += cnt;
      }
      acc.estimated = acc.estimated || r.estimated === true;
    }
    const modelTotalTokens = [...mMap.values()].reduce((s, m) => s + m.inTok + m.outTok, 0);
    byModel = [...mMap.values()]
      .map((m) => {
        const reg = m.model.includes(':') ? (regPrices.get(m.model) ?? null) : undefined;
        const usd =
          m.profile === 'decision'
            ? decisionCallUsd(decisionPriceFor(m.model, { registryPrice: reg ?? null }), m.inTok, m.outTok)
            : turnCostUsd(m.model, { promptTokens: m.inTok, completionTokens: m.outTok, cachedTokens: m.cachedTok, estimated: m.estimated }, reg);
        const tokTotal = Math.round(m.inTok + m.outTok);
        const tIn = Math.round(m.inTok);
        const tCached = Math.round(m.cachedTok);
        return {
          model: m.model,
          profile: m.profile,
          runs: Math.max(m.inCnt, m.outCnt),
          tokensIn: tIn,
          tokensCached: tCached,
          tokensOut: Math.round(m.outTok),
          tokensTotal: tokTotal,
          cacheHitPct: tIn > 0 ? Math.round((Math.min(tIn, tCached) / tIn) * 1000) / 10 : null,
          usd: roundUsd(usd),
          sharePct: roundPct(tokTotal, modelTotalTokens),
          estimated: m.estimated,
        };
      })
      .sort((a, b) => b.tokensTotal - a.tokensTotal || b.usd - a.usd);

    adminHarness = {
      decisionCalls: Math.round(harnessOverhead.decisionCalls),
      decisionTokens: Math.round(harnessOverhead.decisionTokens),
      decisionUsd: roundUsd(harnessOverhead.decisionUsd),
      reflectionRuns: Math.round(harnessOverhead.reflectionRuns),
      reflectionTokens: Math.round(harnessOverhead.reflectionTokens),
      reflectionUsd: roundUsd(harnessOverhead.reflectionUsd),
    };
  }

  return {
    window: input.window,
    since: since.toISOString(),
    until: until.toISOString(),
    bucketUnit,
    retentionDays: USAGE_REPORT_RETENTION_DAYS,
    totals,
    series,
    byEntityKind,
    byTrigger,
    byProject,
    byAgent,
    sessions,
    totalSessionsCount: allSessionAccs.length,
    allowance: input.allowance,
    ...(byModel !== undefined ? { byModel } : {}),
    ...(adminHarness !== undefined ? { harnessOverhead: adminHarness } : {}),
  };
}

// ── SQL query layer (100% user-scoped, index-driven, positional params) ─────

function loopMetricsUnionSql(selectCols: string, groupByClause: string, bucketExpr: string | null): string {
  const bucketSel = bucketExpr ? `${bucketExpr} AS bucket,` : '';
  return `
    SELECT ${selectCols}
    FROM (
      SELECT lm."sessionId" AS session_id, lm."kind" AS kind,
             COALESCE(lm."meta"->>'profile', 'coding') AS profile,
             COALESCE(lm."meta"->>'triggerKind', 'user') AS trigger_kind,
             ${bucketSel}
             lm."meta"->>'model' AS model,
             COALESCE((lm."meta"->>'estimated')::boolean, false) AS estimated,
             lm."createdAt" AS created_at,
             COALESCE(lm."value", 0)::float AS val,
             CASE WHEN lm."kind" = 'run_tokens_in' THEN COALESCE((lm."meta"->>'cachedTokens')::float, 0) ELSE 0 END::float AS cached_val
        FROM "crossmodel_chats" c
        JOIN "loop_metrics" lm ON lm."sessionId" = c."id"
       WHERE c."userId" = $1
         AND (lm."meta"->>'billUserId' IS NULL OR lm."meta"->>'billUserId' = '')
         AND lm."kind" IN ('run_spend', 'run_tokens_in', 'run_tokens_out')
         AND lm."createdAt" >= $2
      UNION ALL
      SELECT lm."sessionId" AS session_id, lm."kind" AS kind,
             COALESCE(lm."meta"->>'profile', 'coding') AS profile,
             COALESCE(lm."meta"->>'triggerKind', 'user') AS trigger_kind,
             ${bucketSel}
             lm."meta"->>'model' AS model,
             COALESCE((lm."meta"->>'estimated')::boolean, false) AS estimated,
             lm."createdAt" AS created_at,
             COALESCE(lm."value", 0)::float AS val,
             CASE WHEN lm."kind" = 'run_tokens_in' THEN COALESCE((lm."meta"->>'cachedTokens')::float, 0) ELSE 0 END::float AS cached_val
        FROM "chat_members" cm
        JOIN "crossmodel_chats" c ON c."id" = cm."chatId"
        JOIN "loop_metrics" lm ON lm."sessionId" = cm."chatId"
       WHERE cm."userId" = $1
         AND c."userId" <> $1
         AND NULLIF(lm."meta"->>'billUserId', '') = $1
         AND lm."kind" IN ('run_spend', 'run_tokens_in', 'run_tokens_out')
         AND lm."createdAt" >= $2
      UNION ALL
      SELECT lm."sessionId" AS session_id, lm."kind" AS kind,
             COALESCE(lm."meta"->>'profile', 'proactive') AS profile,
             COALESCE(lm."meta"->>'triggerKind', 'schedule') AS trigger_kind,
             ${bucketSel}
             lm."meta"->>'model' AS model,
             COALESCE((lm."meta"->>'estimated')::boolean, false) AS estimated,
             lm."createdAt" AS created_at,
             COALESCE(lm."value", 0)::float AS val,
             CASE WHEN lm."kind" = 'run_tokens_in' THEN COALESCE((lm."meta"->>'cachedTokens')::float, 0) ELSE 0 END::float AS cached_val
        FROM "loop_metrics" lm
       WHERE lm."sessionId" = $3
         AND lm."kind" IN ('run_spend', 'run_tokens_in', 'run_tokens_out')
         AND lm."createdAt" >= $2
    ) t
    GROUP BY ${groupByClause}
  `;
}

async function resolveAllowanceContext(
  userId: string,
  viewer: ViewerLike,
  isAdmin: boolean,
  now: Date,
): Promise<UsageAllowanceContext | null> {
  const billingOn = billingEnabled();
  if (billingOn) {
    try {
      const summary = await readBillingAccountSummary(userId);
      if (summary) {
        const monthly = summary.allowance?.monthly;
        const daily = summary.allowance?.daily;
        const active = monthly ?? daily;
        if (active) {
          return {
            kind: monthly ? 'monthly_included' : 'daily_free',
            limitUsd: active.limitUsd,
            usedUsd: active.usedUsd,
            remainingUsd: active.remainingUsd,
            resetsAt: active.resetsAt,
            balanceUsd: summary.balanceUsd,
            planName: summary.planName,
            exempt: summary.exempt || isAdmin,
            billingEnabled: true,
          };
        }
      }
    } catch {
      /* fall through to daily cap read */
    }
  }

  // Fallback for self-host or non-billing instances: show today's UTC usage vs daily cap if configured
  const cap = dailySpendCapUsd();
  const todayStart = startOfUtcDay(now);
  const resetAt = new Date(todayStart.getTime() + DAY_MS).toISOString();
  let usageExempt = false;
  try {
    if (typeof (prisma as any).user?.findUnique === 'function') {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { usageExempt: true } });
      usageExempt = Boolean(u?.usageExempt);
    }
  } catch {
    usageExempt = false;
  }
  const exempt = isAdmin || usageExempt || cap === null;
  // OSS build: per-user daily spend aggregation is not part of this tree's
  // spend-cap surface (lifetime cap only) — today's usage reads 0 here.
  let todayUsd = 0;
  return {
    kind: 'daily_cap',
    limitUsd: exempt ? null : cap,
    usedUsd: todayUsd,
    remainingUsd: exempt || cap === null ? null : roundUsd(Math.max(0, cap - todayUsd)),
    resetsAt: resetAt,
    balanceUsd: null,
    planName: null,
    exempt,
    billingEnabled: billingOn,
  };
}

/**
 * Load the caller's complete personal usage report for the requested window.
 * Strictly scoped to `viewer.id` — never accepts a foreign user id.
 */
export async function getUserUsageReport(
  viewer: ViewerLike & { id: string },
  opts: { window?: unknown; now?: Date } = {},
): Promise<UserUsageReport> {
  const userId = String(viewer.id || '').trim();
  const now = opts.now ?? new Date();
  const window = normalizeUsageWindow(opts.window);
  const isAdmin = isAdminViewer(viewer);
  const ownRepoSlug = instanceOwnRepoSlugSoft();
  const { since, bucketUnit } = windowBounds(window, now);
  const ambientSid = `chatless-ambient-${userId}`;
  const truncUnit = bucketUnit === 'hour' ? 'hour' : 'day';

  const sessionSql = loopMetricsUnionSql(
    `t.session_id, t.kind, t.profile, t.trigger_kind, COUNT(*)::int AS cnt, SUM(t.val)::float AS v, SUM(t.cached_val)::float AS cached, MAX(t.created_at) AS last_at`,
    `1, 2, 3, 4`,
    null,
  );
  const seriesSql = loopMetricsUnionSql(
    `t.bucket, t.kind, t.trigger_kind, t.profile, COUNT(*)::int AS cnt, SUM(t.val)::float AS v`,
    `1, 2, 3, 4`,
    `date_trunc('${truncUnit}', lm."createdAt")`,
  );
  const modelSql = isAdmin
    ? loopMetricsUnionSql(
        `t.model, t.kind, CASE WHEN t.profile = '${DECISION_SPEND_PROFILE}' THEN '${DECISION_SPEND_PROFILE}' ELSE NULL END AS profile, COUNT(*)::int AS cnt, SUM(t.val)::float AS v, SUM(t.cached_val)::float AS cached, BOOL_OR(t.estimated) AS estimated`,
        `1, 2, 3`,
        null,
      )
    : null;

  const surfaceSql = `
    SELECT ue."surface" AS surface,
           ue."sessionId" AS session_id,
           date_trunc('${truncUnit}', ue."occurredAt") AS bucket,
           COUNT(*)::int AS cnt,
           SUM(ue."tokensIn")::float AS tokens_in,
           SUM(ue."tokensCached")::float AS tokens_cached,
           SUM(ue."tokensOut")::float AS tokens_out,
           SUM(ue."units")::float AS units,
           (SUM(ue."billUsdMicro")::float / 1000000.0) AS bill_usd
      FROM "usage_events" ue
     WHERE ue."userId" = $1
       AND ue."occurredAt" >= $2
       AND ue."surface" NOT IN ('chat', 'coding', 'schedule', 'checker', 'research', 'proactive')
     GROUP BY 1, 2, 3
  `;

  const [sessionRows, seriesRows, surfaceRows, modelRows, allowance] = await Promise.all([
    prisma.$queryRawUnsafe<RawSessionMetricRow[]>(sessionSql, userId, since, ambientSid),
    prisma.$queryRawUnsafe<RawSeriesMetricRow[]>(seriesSql, userId, since, ambientSid),
    prisma.$queryRawUnsafe<RawSurfaceEventRow[]>(surfaceSql, userId, since).catch(() => [] as RawSurfaceEventRow[]),
    modelSql
      ? prisma.$queryRawUnsafe<RawModelMetricRow[]>(modelSql, userId, since, ambientSid).catch(() => [] as RawModelMetricRow[])
      : Promise.resolve([] as RawModelMetricRow[]),
    resolveAllowanceContext(userId, viewer, isAdmin, now).catch(() => null),
  ]);

  const chatSessionIds = [...new Set(
    (Array.isArray(sessionRows) ? sessionRows : [])
      .map((r) => String(r.session_id || ''))
      .filter((id) => id && id !== ambientSid && !id.startsWith('chatless-') && !id.startsWith('anon-')),
  )];

  // ── Hydrate chats + live schedules in parallel ────────────────────────────
  const [chatRows, scheduleRows] = await Promise.all([
    chatSessionIds.length && typeof (prisma as any).crossModelChat?.findMany === 'function'
      ? prisma.crossModelChat.findMany({
          where: { id: { in: chatSessionIds } },
          select: {
            id: true,
            title: true,
            userId: true,
            projectId: true,
            isSupervisor: true,
            isProjectSupervisor: true,
            parentChatId: true,
            namedAgentId: true,
            assistantId: true,
            ghostMode: true,
            archivedAt: true,
            updatedAt: true,
            codingState: { select: { id: true } },
          },
        })
      : Promise.resolve([]),
    chatSessionIds.length && typeof (prisma as any).chatSchedule?.findMany === 'function'
      ? prisma.chatSchedule.findMany({
          where: { sessionId: { in: chatSessionIds }, enabled: true },
          select: { sessionId: true, intervalSec: true },
        }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const chatsById = new Map<string, HydratedChatMeta>();
  const projectIds = new Set<string>();
  const agentIds = new Set<string>();
  const assistantIds = new Set<string>();

  for (const c of chatRows as any[]) {
    chatsById.set(c.id, {
      id: c.id,
      title: String(c.title ?? ''),
      userId: String(c.userId ?? ''),
      projectId: c.projectId ?? null,
      isSupervisor: Boolean(c.isSupervisor),
      isProjectSupervisor: Boolean(c.isProjectSupervisor),
      parentChatId: c.parentChatId ?? null,
      namedAgentId: c.namedAgentId ?? null,
      assistantId: c.assistantId ?? null,
      ghostMode: Boolean(c.ghostMode),
      archivedAt: c.archivedAt ?? null,
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt : new Date(c.updatedAt ?? 0),
      hasCodingState: Boolean(c.codingState?.id),
    });
    if (c.projectId) projectIds.add(c.projectId);
    if (c.namedAgentId) agentIds.add(c.namedAgentId);
    if (c.assistantId) assistantIds.add(c.assistantId);
  }

  const schedulesByChatId = new Map<string, HydratedScheduleInfo>();
  for (const s of scheduleRows as Array<{ sessionId: string; intervalSec: number | null }>) {
    const prev = schedulesByChatId.get(s.sessionId) ?? { count: 0, shortestIntervalSec: null };
    prev.count += 1;
    const sec = typeof s.intervalSec === 'number' && s.intervalSec > 0 ? s.intervalSec : null;
    if (sec !== null && (prev.shortestIntervalSec === null || sec < prev.shortestIntervalSec)) {
      prev.shortestIntervalSec = sec;
    }
    schedulesByChatId.set(s.sessionId, prev);
  }

  // ── Hydrate projects, project supervisors, project spend caps, agents, assistants
  const projectIdList = [...projectIds];
  const agentIdList = [...agentIds];
  const assistantIdList = [...assistantIds];
  const settingsNsList = projectIdList.map((pid) => `${pid}:settings`);

  const [projectRows, supervisorRows, projectSettingsRows, agentRows, assistantRows, endpointRows] = await Promise.all([
    projectIdList.length && typeof (prisma as any).crossModelProject?.findMany === 'function'
      ? prisma.crossModelProject.findMany({
          where: { id: { in: projectIdList } },
          select: { id: true, name: true, repoUrl: true, isUserSpace: true, archivedAt: true },
        }).catch(() => [])
      : Promise.resolve([]),
    projectIdList.length && typeof (prisma as any).crossModelChat?.findMany === 'function'
      ? prisma.crossModelChat.findMany({
          where: { userId, isProjectSupervisor: true, projectId: { in: projectIdList }, archivedAt: null },
          select: { id: true, projectId: true },
        }).catch(() => [])
      : Promise.resolve([]),
    settingsNsList.length && typeof (prisma as any).contextStoreEntry?.findMany === 'function'
      ? prisma.contextStoreEntry.findMany({
          where: { namespacePath: { in: settingsNsList }, key: 'state' },
          select: { namespacePath: true, value: true },
        }).catch(() => [])
      : Promise.resolve([]),
    agentIdList.length && typeof (prisma as any).namedAgent?.findMany === 'function'
      ? prisma.namedAgent.findMany({
          where: { id: { in: agentIdList } },
          select: { id: true, name: true, emoji: true, status: true, proactive: { select: { enabled: true } } },
        }).catch(() => [])
      : Promise.resolve([]),
    assistantIdList.length && typeof (prisma as any).assistant?.findMany === 'function'
      ? prisma.assistant.findMany({
          where: { id: { in: assistantIdList } },
          select: { id: true, name: true, emoji: true },
        }).catch(() => [])
      : Promise.resolve([]),
    isAdmin && typeof (prisma as any).modelEndpoint?.findMany === 'function'
      ? (prisma as any).modelEndpoint.findMany({ select: { label: true, enabled: true, models: true } }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const supByProjectId = new Map<string, string>();
  for (const row of supervisorRows as Array<{ id: string; projectId: string | null }>) {
    if (row.projectId) supByProjectId.set(row.projectId, row.id);
  }
  const capByProjectId = new Map<string, number>();
  for (const row of projectSettingsRows as Array<{ namespacePath: string; value: any }>) {
    const pid = row.namespacePath.endsWith(':settings') ? row.namespacePath.slice(0, -':settings'.length) : '';
    const cap = Number(row.value?.spendCapUsdPerDay);
    if (pid && Number.isFinite(cap) && cap > 0) capByProjectId.set(pid, cap);
  }

  const projectsById = new Map<string, HydratedProjectMeta>();
  for (const p of projectRows as any[]) {
    projectsById.set(p.id, {
      id: p.id,
      name: String(p.name ?? 'Project'),
      repoUrl: p.repoUrl ?? null,
      isUserSpace: Boolean(p.isUserSpace),
      archivedAt: p.archivedAt ?? null,
      supervisorChatId: supByProjectId.get(p.id) ?? null,
      spendCapUsdPerDay: capByProjectId.get(p.id) ?? null,
    });
  }

  const agentsById = new Map<string, HydratedAgentMeta>();
  for (const a of agentRows as any[]) {
    agentsById.set(a.id, {
      id: a.id,
      name: String(a.name ?? 'Agent'),
      emoji: a.emoji ?? null,
      status: a.status ?? null,
      proactiveEnabled: Boolean(a.proactive?.enabled),
    });
  }

  const assistantsById = new Map<string, HydratedAssistantMeta>();
  for (const a of assistantRows as any[]) {
    assistantsById.set(a.id, {
      id: a.id,
      name: String(a.name ?? 'Assistant'),
      emoji: a.emoji ?? null,
    });
  }

  // Admin-only model key canonicalization & registry price lookup
  let bareToSpec = new Map<string, string>();
  const registryPrices = new Map<string, { in?: number; out?: number } | null>();
  if (isAdmin) {
    bareToSpec = bareToSpecMap(
      Array.isArray(endpointRows) ? endpointRows : [],
      (id) => Object.prototype.hasOwnProperty.call(PRICES, id),
    );
    const customSpecs = new Set<string>();
    for (const r of modelRows) {
      const recorded = String(r.model || '');
      const canonical = r.profile === DECISION_SPEND_PROFILE ? recorded : canonicalSpendModelKey(recorded, bareToSpec);
      if (canonical.includes(':')) customSpecs.add(canonical);
    }
    if (customSpecs.size > 0) {
      try {
        const { resolveRegistryModel } = await import('../model-endpoints/model-endpoints.service');
        await Promise.all(
          [...customSpecs].map(async (spec) => {
            try {
              const reg = await resolveRegistryModel(spec);
              registryPrices.set(
                spec,
                reg
                  ? {
                      ...(typeof reg.usdPerMTokIn === 'number' ? { in: reg.usdPerMTokIn } : {}),
                      ...(typeof reg.usdPerMTokOut === 'number' ? { out: reg.usdPerMTokOut } : {}),
                    }
                  : null,
              );
            } catch {
              registryPrices.set(spec, null);
            }
          }),
        );
      } catch {
        /* fail-open: family / default prices still apply */
      }
    }
  }

  return buildUserUsageReport({
    userId,
    isAdmin,
    ownRepoSlug,
    window,
    now,
    sessionRows: Array.isArray(sessionRows) ? sessionRows : [],
    seriesRows: Array.isArray(seriesRows) ? seriesRows : [],
    surfaceRows: Array.isArray(surfaceRows) ? surfaceRows : [],
    modelRows: isAdmin && Array.isArray(modelRows) ? modelRows : undefined,
    bareToSpec,
    registryPrices,
    chatsById,
    projectsById,
    agentsById,
    assistantsById,
    schedulesByChatId,
    allowance,
  });
}
