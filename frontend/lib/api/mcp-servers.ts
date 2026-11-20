/**
 * User-added MCP servers API (ticket e294f9a4) — `/api/crossmodel/mcp-servers/*`.
 * Every route is the caller's OWN servers. Tokens and secret-bearing URLs are
 * write-only: responses carry `hasAuth` / `authPreview` ("••••abcd") and a
 * masked `url`, never the secret. Mirrors backend user-mcp.service.ts views.
 */

import apiClient from '../api-client';

export type McpTransportPref = 'auto' | 'streamable_http' | 'sse' | 'stdio';
export type McpHealthStatus = 'unknown' | 'healthy' | 'degraded' | 'unhealthy';
/** 'env' (AGT-7): a local server's secret, handed to it as an environment variable. */
export type McpTemplateAuthKind = 'none' | 'optional_bearer' | 'bearer' | 'header' | 'oauth' | 'env';
export type McpTemplateKind = 'remote' | 'local' | 'bridge';
export type AutomationProviderId = 'n8n' | 'node_red' | 'activepieces';

/** AGT-7: a local (stdio) template's pinned command line and its fields. */
export interface McpLocalSpec {
  command: string;
  package: string;
  version: string;
  args: string[];
  placeholders?: Array<{ key: string; label: string; hint?: string }>;
  env?: Array<{ name: string; label: string; default?: string; required?: boolean; fixed?: boolean }>;
}

export interface McpServerTemplate {
  id: string;
  name: string;
  description: string;
  /** AGT-7 fields below are optional on the client: an older backend omits them (absent kind = remote). */
  kind?: McpTemplateKind;
  url: string | null;
  urlRequired: boolean;
  urlHint?: string;
  transport: McpTransportPref;
  local?: McpLocalSpec;
  bridge?: { provider: AutomationProviderId };
  auth: { kind: McpTemplateAuthKind; headerName?: string; envName?: string; tokenLabel?: string; tokenHelpUrl?: string; note?: string; scopes?: string[] };
  tools?: { read: string[]; write: string[] };
  network?: 'vendor_cloud' | 'your_server' | 'local_only';
  downloadsAtRuntime?: boolean;
  airgap?: boolean;
  adminOnly?: boolean;
  docsUrl: string;
  verifiedAt: string;
  category: string;
}

/** AGT-7: an automation tool the bridge can talk to (backend automation-bridge.ts). */
export interface AutomationProvider {
  id: AutomationProviderId;
  name: string;
  strategy: 'mcp' | 'rest';
  supported: boolean;
  unsupportedReason?: string;
  description: string;
  docsUrl: string;
  baseUrlHint: string;
  pathField?: { label: string; hint: string };
  tokenLabel: string;
  tokenHelp: string;
  readOnlyConvention: string;
  verifiedAt: string;
}

export interface McpServerHealth {
  status: McpHealthStatus;
  consecutiveFailures: number;
  lastError: string | null;
  lastErrorClass: string | null;
  lastCheckAt: string | null;
  lastOkAt: string | null;
  nextCheckAt: string | null;
  lastLatencyMs: number | null;
  transport: 'streamable_http' | 'sse' | null;
  serverName: string | null;
  serverVersion: string | null;
  protocolVersion: string | null;
  toolsAt: string | null;
  toolsTruncated: boolean;
  callsOk: number;
  callsFailed: number;
  lastCallAt: string | null;
}

export interface McpServerTool {
  name: string;
  exposedName: string;
  title?: string;
  description: string;
  readOnly: boolean;
  /** 'annotation' = the server marked it read-only; 'name' = inferred from a read-verb name (the server sent no hint); 'declared' = a bridged flow tagged [read-only]. */
  readOnlySource?: 'annotation' | 'name' | 'declared';
  destructive: boolean;
  enabled: boolean;
}

export interface McpServer {
  id: string;
  name: string;
  slug: string;
  url: string;
  transport: McpTransportPref;
  authHeader: string;
  hasAuth: boolean;
  authPreview: string | null;
  authUnreadable: boolean;
  enabled: boolean;
  machineWrites: boolean;
  templateId: string | null;
  /** AGT-7: remote (HTTPS), local (stdio on the Digby host) or bridge (your automation tool). Absent on older backends = remote. */
  kind?: McpTemplateKind;
  /** A local server's command line and its NON-secret settings (its secret is never returned). */
  command?: string | null;
  args?: string[] | null;
  env?: Record<string, string> | null;
  bridge?: { provider: AutomationProviderId; baseUrl: string; path: string | null; prefix: string | null } | null;
  createdAt: string;
  updatedAt: string;
  health: McpServerHealth;
  tools: McpServerTool[];
}

export interface McpProbe {
  ok: boolean;
  latencyMs: number;
  transport: string | null;
  serverName: string | null;
  serverVersion: string | null;
  protocolVersion: string | null;
  toolCount: number;
  tools: Array<{ name: string; readOnly: boolean; description: string }>;
  truncated: boolean;
  error?: string;
  errorClass?: string;
  oauth?: boolean;
}

export interface McpServerInput {
  name?: string;
  url?: string;
  transport?: McpTransportPref;
  authHeader?: string;
  /** Full header value; '' clears; omitted keeps (update). */
  authValue?: string;
  enabled?: boolean;
  machineWrites?: boolean;
  disabledTools?: string[];
  templateId?: string | null;
  /** AGT-7 local servers: a template's placeholder values, its settings; custom: the command + args. */
  placeholders?: Record<string, string>;
  env?: Record<string, string>;
  command?: string;
  args?: string[];
  /** AGT-7: an automation bridge. */
  bridge?: { provider?: AutomationProviderId; baseUrl?: string; path?: string | null; prefix?: string | null };
}

export interface McpTemplatesInfo { templates: McpServerTemplate[]; bridges: AutomationProvider[]; airgap: boolean }

export const mcpServersApi = {
  list: async (): Promise<McpServer[]> => (await apiClient.get('/crossmodel/mcp-servers')).data.data.servers,
  templates: async (): Promise<McpServerTemplate[]> => (await apiClient.get('/crossmodel/mcp-servers/templates')).data.data.templates,
  /** AGT-7: the templates plus the automation-bridge providers and the air-gap flag. */
  templatesInfo: async (): Promise<McpTemplatesInfo> => {
    const d = (await apiClient.get('/crossmodel/mcp-servers/templates')).data.data;
    return { templates: d.templates ?? [], bridges: d.bridges ?? [], airgap: !!d.airgap };
  },
  create: async (input: McpServerInput): Promise<{ server: McpServer; probe: McpProbe | null }> =>
    (await apiClient.post('/crossmodel/mcp-servers', input)).data.data,
  testDraft: async (input: Pick<McpServerInput, 'url' | 'transport' | 'authHeader' | 'authValue' | 'templateId' | 'placeholders' | 'env' | 'command' | 'args' | 'bridge'>): Promise<McpProbe> =>
    (await apiClient.post('/crossmodel/mcp-servers/test', input)).data.data.probe,
  update: async (id: string, patch: McpServerInput): Promise<{ server: McpServer; probe: McpProbe | null }> =>
    (await apiClient.patch(`/crossmodel/mcp-servers/${id}`, patch)).data.data,
  test: async (id: string): Promise<{ server: McpServer; probe: McpProbe }> =>
    (await apiClient.post(`/crossmodel/mcp-servers/${id}/test`)).data.data,
  remove: async (id: string): Promise<void> => { await apiClient.delete(`/crossmodel/mcp-servers/${id}`); },
};
