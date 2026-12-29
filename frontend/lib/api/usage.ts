/**
 * User-scoped token & usage reporting API client (`GET /api/digby/usage/report`).
 *
 * Works identically on Digby Cloud and self-hosted / OSS instances (zero
 * imports from Cloud-only billing code).
 */
import apiClient from '../api-client';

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
  byModel?: UsageModelRow[];
  harnessOverhead?: UsageHarnessOverhead;
}

export const usageReportApi = {
  async getReport(
    window: UsageReportWindow = '7d',
    opts?: { signal?: AbortSignal },
  ): Promise<UserUsageReport> {
    const { data } = await apiClient.get('/digby/usage/report', {
      params: { window },
      signal: opts?.signal,
    });
    const body = data as { data?: UserUsageReport } | null;
    if (body && typeof body === 'object' && body.data) return body.data;
    return data as UserUsageReport;
  },
};
