/**
 * Enterprise Org Governance API client — Spend Budgets, Chargeback CSV/JSON,
 * and DLP Egress Policy (`org/org-spend-budget.routes.ts`).
 */

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';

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

export interface OrgSpendBudgetResponse {
  organizationId: string;
  config: OrgSpendBudgetConfig;
  utilization: {
    dayStartUtc: string;
    monthStartUtc: string;
    orgDailySpentUsd: number;
    orgMonthlySpentUsd: number;
    memberCount: number;
  };
}

export interface OrgChargebackReport {
  organizationId: string;
  from: string;
  to: string;
  totalUsd: number;
  totalRuns: number;
  byCostCenter: Array<{ costCenter: string; spendUsd: number; runs: number; members: number }>;
  members: Array<{
    userId: string;
    email: string | null;
    name: string | null;
    costCenter: string;
    teamId: string | null;
    teamLabel: string | null;
    spendUsd: number;
    runs: number;
  }>;
}

export type DlpMode = 'off' | 'audit' | 'redact' | 'block';
export type DlpBuiltinCategory = 'PAYMENT_CARD' | 'US_SSN' | 'CA_SIN' | 'IBAN' | 'EMAIL' | 'PHONE';

export interface DlpCustomRule {
  id: string;
  label: string;
  pattern: string;
  flags?: string;
}

export interface OrgDlpPolicy {
  mode: DlpMode;
  categories: DlpBuiltinCategory[];
  customRules: DlpCustomRule[];
  updatedAt?: string;
  updatedBy?: string | null;
}

async function reqJson<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    throw new Error(body?.message || body?.error || `Request failed (HTTP ${res.status})`);
  }
  return body.data as T;
}

export const orgGovernanceApi = {
  getSpendBudgets(orgId: string, token: string): Promise<OrgSpendBudgetResponse> {
    return reqJson<OrgSpendBudgetResponse>(`/digby/orgs/${encodeURIComponent(orgId)}/spend-budgets`, token);
  },

  updateSpendBudgets(
    orgId: string,
    token: string,
    config: OrgSpendBudgetConfig,
  ): Promise<{ organizationId: string; config: OrgSpendBudgetConfig }> {
    return reqJson(`/digby/orgs/${encodeURIComponent(orgId)}/spend-budgets`, token, {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  },

  getChargebackJson(orgId: string, token: string, from: string, to: string): Promise<OrgChargebackReport> {
    const qs = new URLSearchParams({ from, to, format: 'json' }).toString();
    return reqJson<OrgChargebackReport>(`/digby/orgs/${encodeURIComponent(orgId)}/chargeback?${qs}`, token);
  },

  async downloadChargebackCsv(orgId: string, token: string, from: string, to: string): Promise<string> {
    const qs = new URLSearchParams({ from, to, format: 'csv' }).toString();
    const res = await fetch(`${API_BASE}/digby/orgs/${encodeURIComponent(orgId)}/chargeback?${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => null);
      throw new Error(errBody?.message || `CSV export failed (HTTP ${res.status})`);
    }
    return await res.text();
  },

  getDlpPolicy(orgId: string, token: string): Promise<{ organizationId: string; policy: OrgDlpPolicy }> {
    return reqJson(`/digby/orgs/${encodeURIComponent(orgId)}/dlp-policy`, token);
  },

  updateDlpPolicy(
    orgId: string,
    token: string,
    policy: OrgDlpPolicy,
  ): Promise<{ organizationId: string; policy: OrgDlpPolicy }> {
    return reqJson(`/digby/orgs/${encodeURIComponent(orgId)}/dlp-policy`, token, {
      method: 'PUT',
      body: JSON.stringify(policy),
    });
  },
};
