/**
 * AGT-7 — the connector catalogue API (`/api/crossmodel/connectors/*`).
 * Mirrors backend connectors/connector-catalog.ts, connector-demand.ts and
 * connector-prefs.ts. The demand POST carries ONLY the kind and the app name.
 */

import apiClient from '../api-client';

export type CatalogStatus = 'connected' | 'available' | 'needs_admin' | 'coming' | 'no_connector';
export type CatalogSource = 'builtin' | 'template' | 'bridge' | 'none';
export type CatalogStatusReason =
  | 'instance_setup' | 'admin_only' | 'oauth_coming' | 'bridge_coming' | 'hosted_only'
  | 'needs_auth' | 'server_unhealthy' | 'server_not_tested' | 'server_paused' | 'no_tools';
export type CatalogNetwork = 'vendor_cloud' | 'your_server' | 'local_only' | 'your_device';
export type FallbackMode = 'off' | 'ask' | 'allow';
export type ComputerState = 'ready' | 'no_consent' | 'offline' | 'none';
export type BrowserState = 'act' | 'read';

export interface CatalogEntry {
  id: string;
  source: CatalogSource;
  name: string;
  description: string;
  category: string;
  aliases: string[];
  status: CatalogStatus;
  statusReason?: CatalogStatusReason;
  auth: string;
  network: CatalogNetwork;
  downloadsAtRuntime: boolean;
  airgap: boolean;
  templateId?: string;
  provider?: string;
  docsUrl?: string;
  scopes?: string[];
  tools?: { read: string[]; write: string[] };
  /** The user's stored MCP server behind a template card: its health and discovered tools. */
  connection?: {
    health: 'unknown' | 'healthy' | 'degraded' | 'unhealthy';
    toolCount: number;
    enabled: boolean;
    lastError?: string;
    lastErrorClass?: string;
  };
}

export interface ConnectorCatalog {
  airgap: boolean;
  hiddenForAirgap: number;
  admin: boolean;
  fallback: { mode: FallbackMode; computer: ComputerState; browser: BrowserState };
  categories: string[];
  entries: CatalogEntry[];
}

export interface DemandRow { name: string; searches: number; requests: number; firstDay: string; lastDay: string }

export const connectorsApi = {
  catalog: async (): Promise<ConnectorCatalog> => (await apiClient.get('/crossmodel/connectors/catalog')).data.data,
  recordDemand: async (kind: 'search_miss' | 'request', app: string): Promise<{ recorded: boolean }> =>
    (await apiClient.post('/crossmodel/connectors/demand', { kind, app })).data.data,
  demand: async (limit = 50): Promise<{ rows: DemandRow[]; total: number }> =>
    (await apiClient.get('/crossmodel/connectors/demand', { params: { limit } })).data.data,
  preferences: async (): Promise<{ fallback: FallbackMode }> => (await apiClient.get('/crossmodel/connectors/preferences')).data.data,
  setPreferences: async (fallback: FallbackMode): Promise<{ fallback: FallbackMode }> =>
    (await apiClient.put('/crossmodel/connectors/preferences', { fallback })).data.data,
};
