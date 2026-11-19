/**
 * Instance plugins (ENG-9) — API client for the admin plugin list.
 *
 *   GET /crossmodel/admin/plugins        → every plugin in the server's plugin directory: status, version, hooks, tools
 *   PUT /crossmodel/admin/plugins/:name  → { enabled }: enable (pins the plugin's current files) / disable
 *
 * Admin-only (403 otherwise). A plugin is installed by the admin on the server
 * filesystem (DIGBY_PLUGINS_DIR) — there is no upload. 409 when plugins are off
 * on the server; 400 when a plugin is invalid or its hooks fail to load.
 * Every mutation answers with the fresh view.
 */

import apiClient from '../api-client';

export type PluginStatus = 'enabled' | 'disabled' | 'changed' | 'invalid' | 'missing';
export type HookPoint = 'beforeToolCall' | 'afterToolCall' | 'beforeModelCall' | 'afterModelCall';

export interface PluginHookView {
  point: HookPoint;
  module: string;
  export: string;
  required: boolean;
  timeoutMs: number;
  order: number;
}

export interface PluginToolView {
  name: string;
  exposedName: string;
  kind: 'prompt' | 'mcp';
  readOnly: boolean;
  description: string;
  /** Origin + path of an mcp tool's endpoint (never a query string or header). */
  endpoint: string | null;
}

export interface PluginEntry {
  name: string;
  version: string | null;
  description: string | null;
  status: PluginStatus;
  errors: string[];
  digest: string | null;
  enabledAt: string | null;
  enabledBy: string | null;
  hooks: PluginHookView[];
  tools: PluginToolView[];
}

export interface PluginsView {
  /** DIGBY_PLUGINS_DIR is set on the server. */
  configured: boolean;
  dir: string | null;
  rootError: string | null;
  plugins: PluginEntry[];
  /** Enabled plugins that are not running right now. */
  problems: string[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export function isPluginsView(v: unknown): v is PluginsView {
  return !!v && typeof v === 'object' && typeof (v as PluginsView).configured === 'boolean' && Array.isArray((v as PluginsView).plugins);
}

const view = (data: unknown): PluginsView => {
  if (!isPluginsView(data)) throw new Error('unexpected plugins view');
  return data;
};

export const pluginsApi = {
  get: async (): Promise<PluginsView> => view((await apiClient.get('/crossmodel/admin/plugins')).data?.data),
  setEnabled: async (name: string, enabled: boolean): Promise<PluginsView> =>
    view((await apiClient.put(`/crossmodel/admin/plugins/${encodeURIComponent(name)}`, { enabled })).data?.data),
};

export const PLUGIN_STATUS_LABEL: Record<PluginStatus, string> = {
  enabled: 'Enabled',
  disabled: 'Disabled',
  changed: 'Changed since enabled',
  invalid: 'Invalid',
  missing: 'Missing',
};

export const HOOK_POINT_LABEL: Record<HookPoint, string> = {
  beforeToolCall: 'before tool calls',
  afterToolCall: 'after tool calls',
  beforeModelCall: 'before model calls',
  afterModelCall: 'after model calls',
};
