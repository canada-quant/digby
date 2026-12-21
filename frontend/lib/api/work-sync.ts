/**
 * AGT-8 — work sync API (`/api/digby/work-sync/*`, docs/WORK_SYNC.md).
 * Mirrors backend work-sync/work-sync.service.ts. A source's payload is its
 * PUBLIC shape: status, counts, the error CODE, the rules — never a cursor, a
 * token or a file name.
 */

import apiClient from '../api-client';

export type WorkSyncProvider = 'microsoft' | 'google' | 'jira' | 'confluence' | 'notion' | 'linear';
export type EnterpriseTokenProvider = 'jira' | 'confluence' | 'notion' | 'linear';
export type PermissionMode = 'standard' | 'exclude_links' | 'direct_only';

export interface EnterpriseConnectorMeta {
  provider: EnterpriseTokenProvider;
  connected: boolean;
  baseUrl: string | null;
  account: string | null;
  preview: string | null;
  updatedAt: string | null;
}
export type SourceStatus = 'active' | 'paused' | 'needs_consent' | 'error';
export type WorkSyncErrorCode =
  | 'not_connected' | 'token_refresh' | 'needs_consent' | 'not_configured' | 'target_not_found'
  | 'forbidden' | 'throttled' | 'provider_down' | 'cursor_reset' | 'airgap' | 'internal';

export interface ScopeNeed { scope: string; label: string; why: string; optional: boolean }

export interface WorkSource {
  id: string;
  kind: 'personal' | 'org';
  provider: WorkSyncProvider;
  name: string;
  status: SourceStatus;
  phase: 'crawl' | 'delta';
  googleLabel: string | null;
  organizationId: string | null;
  includePaths: string[];
  excludePaths: string[];
  permissionMode: PermissionMode;
  maxFileBytes: number;
  maxItems: number;
  itemCount: number;
  skippedCount: number;
  chunkCount: number;
  pendingCount: number;
  unresolvedGrants: number;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastAclSweepAt: string | null;
  lastError: WorkSyncErrorCode | null;
  lastErrorAt: string | null;
  backoffUntil: string | null;
  createdAt: string;
}

export interface PersonalStatus {
  available: boolean;
  airgap: boolean;
  microsoft: { configured: boolean; connected: boolean; account: string | null; enabledFeatures: string[]; source: WorkSource | null; missingScopes: ScopeNeed[]; requiredScopes: ScopeNeed[] };
  google: { configured: boolean; accounts: Array<{ label: string; email: string | null }>; source: WorkSource | null; missingScopes: ScopeNeed[]; requiredScopes: ScopeNeed[] };
  enterprise?: Record<EnterpriseTokenProvider, EnterpriseConnectorMeta & { source: WorkSource | null }>;
}

export interface EnableResult { source: WorkSource; needsConsent: boolean; missingScopes: ScopeNeed[] }

export interface AdminOverview {
  available: boolean;
  airgap: boolean;
  sources: WorkSource[];
  orgs: Array<{ id: string; name: string }>;
  connections: {
    microsoft: { configured: boolean; connected: boolean; account: string | null; missingScopes: ScopeNeed[]; enabledFeatures: string[] };
    google: { configured: boolean; accounts: Array<{ label: string; email: string | null; missingScopes: ScopeNeed[]; directory: boolean }> };
    enterprise?: Record<EnterpriseTokenProvider, EnterpriseConnectorMeta>;
  };
  requiredScopes: { microsoft: ScopeNeed[]; google: ScopeNeed[] };
}

export interface WorkTarget {
  kind: 'site' | 'library' | 'shared_drive' | 'jira_project' | 'confluence_space' | 'notion_workspace' | 'linear_org';
  id: string;
  name: string;
  webUrl: string | null;
  siteId?: string;
  target?: Record<string, string>;
}

export interface OrgSourceInput {
  provider: WorkSyncProvider;
  name?: string;
  target: {
    driveId?: string;
    siteId?: string;
    sharedDriveId?: string;
    webUrl?: string;
    baseUrl?: string;
    projectKey?: string;
    spaceKey?: string;
    spaceId?: string;
    workspaceId?: string;
    workspaceName?: string;
    orgId?: string;
    orgKey?: string;
  };
  googleLabel?: string | null;
  organizationId?: string | null;
  includePaths?: string[];
  excludePaths?: string[];
  permissionMode?: PermissionMode;
}

export type OrgSourcePatch = Partial<Pick<OrgSourceInput, 'name' | 'includePaths' | 'excludePaths' | 'permissionMode' | 'organizationId'>> & { paused?: boolean; maxFileBytes?: number; maxItems?: number };

export const workSyncApi = {
  status: async (): Promise<PersonalStatus> => (await apiClient.get('/digby/work-sync/status')).data.data,
  enable: async (provider: WorkSyncProvider, label?: string | null): Promise<EnableResult> =>
    (await apiClient.post('/digby/work-sync/personal', { provider, ...(label ? { label } : {}) })).data.data,
  setPaused: async (id: string, paused: boolean): Promise<WorkSource> => (await apiClient.patch(`/digby/work-sync/personal/${id}`, { paused })).data.data,
  resync: async (id: string): Promise<WorkSource> => (await apiClient.post(`/digby/work-sync/personal/${id}/resync`)).data.data,
  disable: async (id: string): Promise<void> => { await apiClient.delete(`/digby/work-sync/personal/${id}`); },

  adminOverview: async (): Promise<AdminOverview> => (await apiClient.get('/digby/work-sync/admin/sources')).data.data,
  adminTargets: async (q: { provider: WorkSyncProvider; q?: string; siteId?: string; label?: string }): Promise<WorkTarget[]> =>
    (await apiClient.get('/digby/work-sync/admin/targets', { params: q })).data.data,
  adminCreate: async (input: OrgSourceInput): Promise<EnableResult> => (await apiClient.post('/digby/work-sync/admin/sources', input)).data.data,
  adminUpdate: async (id: string, patch: OrgSourcePatch): Promise<WorkSource> => (await apiClient.patch(`/digby/work-sync/admin/sources/${id}`, patch)).data.data,
  adminRecrawl: async (id: string): Promise<WorkSource> => (await apiClient.post(`/digby/work-sync/admin/sources/${id}/recrawl`)).data.data,
  adminRemove: async (id: string): Promise<void> => { await apiClient.delete(`/digby/work-sync/admin/sources/${id}`); },

  saveEnterpriseCredential: async (input: { provider: EnterpriseTokenProvider; token: string; baseUrl?: string | null }): Promise<EnterpriseConnectorMeta & { scopesCount: number }> =>
    (await apiClient.post('/digby/work-sync/enterprise/credentials', input)).data.data,
  testEnterpriseCredential: async (input: { provider: EnterpriseTokenProvider; token?: string; baseUrl?: string | null }): Promise<{ ok: boolean; account: string | null; scopesCount: number; error?: string }> =>
    (await apiClient.post('/digby/work-sync/enterprise/test', input)).data.data,
  deleteEnterpriseCredential: async (provider: EnterpriseTokenProvider): Promise<void> => {
    await apiClient.delete(`/digby/work-sync/enterprise/credentials/${provider}`);
  },
};

function apiBase(): string {
  return (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api').replace(/\/+$/, '');
}

/**
 * The browser-redirect URL that asks the provider for work sync's scopes —
 * INCREMENTAL: Microsoft keeps the features already on (`features`) and adds
 * the sync scopes; Google keeps the account's label and (`directory`) adds
 * only the optional Directory group scope.
 */
export function workSyncConsentUrl(
  provider: WorkSyncProvider,
  kind: 'personal' | 'org',
  opts: { token: string | null; features?: string[]; label?: string | null; directory?: boolean; base?: string },
): string {
  const q = new URLSearchParams();
  if (opts.token) q.set('token', opts.token);
  const base = (opts.base ?? apiBase()).replace(/\/+$/, '');
  if (provider === 'microsoft') {
    if (opts.features && opts.features.length) q.set('features', opts.features.join(','));
    q.set('sync', kind);
    return `${base}/digby/microsoft/auth?${q.toString()}`;
  }
  if (opts.label) q.set('label', opts.label);
  q.set('workSync', opts.directory ? 'directory' : kind);
  return `${base}/digby/google/auth?${q.toString()}`;
}

/** Bytes → "25 MB" for the caps line. */
export function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

/** "/Finance\n/HR/Private" ↔ ["/Finance", "/HR/Private"] for the rule text areas. */
export function rulesFromText(text: string): string[] {
  return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
}
