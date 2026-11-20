/**
 * Workspace targets (ENG-11) + network-off (SEC-9) — API client.
 *
 * Admin (403 for everyone else):
 *   GET    /crossmodel/admin/workspace-targets                      → targets + defaults + this server's docker runtimes
 *   POST   /crossmodel/admin/workspace-targets                      → create
 *   PUT    /crossmodel/admin/workspace-targets/:id                  → update (secrets: omitted = kept, null = cleared)
 *   DELETE /crossmodel/admin/workspace-targets/:id
 *   POST   /crossmodel/admin/workspace-targets/:id/test             → test the connection
 *   POST   /crossmodel/admin/workspace-targets/:id/host-key/scan    → { paste? } → pending fingerprints
 *   POST   /crossmodel/admin/workspace-targets/:id/host-key/confirm → { fingerprint }
 *   PUT    /crossmodel/admin/workspace-settings                     → { defaultTargetId?, untrustedNetworkOff?, dockerRuntime? }
 * Session / folder pick (the owner):
 *   GET    /crossmodel/coding/workspace-targets
 *   GET|PUT /crossmodel/coding/sessions/:id/workspace
 *   GET|PUT /crossmodel/coding/projects/:id/workspace
 *
 * No response ever carries a credential: `secrets` is a map of field → "is set".
 */

import apiClient from '../api-client';

export type WorkspaceKind = 'docker' | 'local' | 'ssh' | 'kubernetes' | 'remote';
export type NetworkMode = 'on' | 'off';
export type NetworkOffSupport = 'enforced' | 'unsupported' | 'depends';

export interface WorkspaceTarget {
  id: string;
  name: string;
  type: WorkspaceKind;
  description: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  secrets: Record<string, boolean>;
  networkMode: NetworkMode | null;
  sandboxRuntime: string | null;
  sandboxRuntimeLabel: string | null;
  networkOff: NetworkOffSupport;
  interactive: boolean;
  hostKey: { fingerprint: string | null; confirmedAt: string | null; confirmedBy: string | null; pending: Array<{ type: string; fingerprint: string }> } | null;
  lastTest: { at: string | null; ok: boolean | null; message: string | null };
  usage: { sessions: number; projects: number };
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSettings { defaultTargetId: string | null; untrustedNetworkOff: boolean; dockerRuntime: string | null }

export interface WorkspaceAdminView {
  targets: WorkspaceTarget[];
  settings: WorkspaceSettings;
  docker: { containerMode: boolean; runtimes: string[] | null };
}

export interface WorkspaceTargetInput {
  name?: string;
  type?: WorkspaceKind;
  description?: string | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
  secrets?: Record<string, string | null>;
  networkMode?: NetworkMode | null;
  sandboxRuntime?: string | null;
}

export interface WorkspaceTargetOption {
  id: string | null;
  name: string;
  type: WorkspaceKind;
  description: string | null;
  networkOff: NetworkOffSupport;
  networkMode: NetworkMode | null;
  sandboxRuntime: string | null;
}

export interface SessionWorkspaceView {
  sessionId: string;
  targetId: string | null;
  networkMode: NetworkMode | null;
  project: { id: string; targetId: string | null; networkMode: NetworkMode | null } | null;
  effective: {
    targetId: string | null; name: string; type: WorkspaceKind; source: string;
    network: NetworkMode; networkSource: string; networkLocked: boolean; networkOffUnenforceable: boolean;
    runtime: string | null; runtimeLabel: string | null; problem: string | null; signature: string;
  };
  options: WorkspaceTargetOption[];
  admin: { untrustedNetworkOff: boolean };
}

export interface ProjectWorkspaceView {
  projectId: string;
  targetId: string | null;
  networkMode: NetworkMode | null;
  imported: boolean;
  options: WorkspaceTargetOption[];
  admin: { untrustedNetworkOff: boolean; defaultTargetId: string | null };
}

export interface TargetTestResult { ok: boolean; message: string; target: WorkspaceTarget }

const data = <T,>(r: { data?: { data?: T } }): T => {
  if (!r?.data || r.data.data === undefined) throw new Error('unexpected response');
  return r.data.data;
};

export const workspacesApi = {
  adminList: async (): Promise<WorkspaceAdminView> => data(await apiClient.get('/crossmodel/admin/workspace-targets')),
  create: async (input: WorkspaceTargetInput): Promise<WorkspaceTarget> => data(await apiClient.post('/crossmodel/admin/workspace-targets', input)),
  update: async (id: string, input: WorkspaceTargetInput): Promise<WorkspaceTarget> => data(await apiClient.put(`/crossmodel/admin/workspace-targets/${encodeURIComponent(id)}`, input)),
  remove: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/admin/workspace-targets/${encodeURIComponent(id)}`); },
  test: async (id: string): Promise<TargetTestResult> => data(await apiClient.post(`/crossmodel/admin/workspace-targets/${encodeURIComponent(id)}/test`)),
  scanHostKey: async (id: string, paste?: string): Promise<WorkspaceTarget> =>
    data(await apiClient.post(`/crossmodel/admin/workspace-targets/${encodeURIComponent(id)}/host-key/scan`, paste !== undefined ? { paste } : {})),
  confirmHostKey: async (id: string, fingerprint: string): Promise<WorkspaceTarget> =>
    data(await apiClient.post(`/crossmodel/admin/workspace-targets/${encodeURIComponent(id)}/host-key/confirm`, { fingerprint })),
  saveSettings: async (patch: Partial<WorkspaceSettings>): Promise<WorkspaceSettings> => data(await apiClient.put('/crossmodel/admin/workspace-settings', patch)),
  options: async (): Promise<WorkspaceTargetOption[]> => data(await apiClient.get('/crossmodel/coding/workspace-targets')),
  session: async (id: string): Promise<SessionWorkspaceView> => data(await apiClient.get(`/crossmodel/coding/sessions/${encodeURIComponent(id)}/workspace`)),
  setSession: async (id: string, patch: { targetId?: string | null; networkMode?: NetworkMode | null }): Promise<SessionWorkspaceView> =>
    data(await apiClient.put(`/crossmodel/coding/sessions/${encodeURIComponent(id)}/workspace`, patch)),
  project: async (id: string): Promise<ProjectWorkspaceView> => data(await apiClient.get(`/crossmodel/coding/projects/${encodeURIComponent(id)}/workspace`)),
  setProject: async (id: string, patch: { targetId?: string | null; networkMode?: NetworkMode | null }): Promise<ProjectWorkspaceView> =>
    data(await apiClient.put(`/crossmodel/coding/projects/${encodeURIComponent(id)}/workspace`, patch)),
};

export const KIND_LABEL: Record<WorkspaceKind, string> = {
  docker: 'Docker', local: 'Local (host)', ssh: 'SSH', kubernetes: 'Kubernetes', remote: 'Remote runner',
};

export const NETWORK_SOURCE_LABEL: Record<string, string> = {
  target: 'set on the workspace target',
  session: 'set on this session',
  project: 'set on this folder',
  admin_untrusted: 'admin default for imported repositories',
  default: 'default',
};

/** Which secret fields each type takes (mirrors the backend). */
export const SECRET_FIELDS: Record<WorkspaceKind, Array<{ key: string; label: string; multiline: boolean }>> = {
  docker: [],
  local: [],
  ssh: [{ key: 'privateKey', label: 'Private key (OpenSSH / PEM, no passphrase)', multiline: true }],
  kubernetes: [
    { key: 'token', label: 'Service-account token', multiline: false },
    { key: 'caCert', label: 'Cluster CA certificate (PEM)', multiline: true },
    { key: 'clientCert', label: 'Client certificate (PEM)', multiline: true },
    { key: 'clientKey', label: 'Client key (PEM)', multiline: true },
    { key: 'kubeconfig', label: 'Kubeconfig (JSON: kubectl config view --raw --minify --flatten -o json)', multiline: true },
  ],
  remote: [{ key: 'token', label: 'Runner bearer token', multiline: false }],
};
