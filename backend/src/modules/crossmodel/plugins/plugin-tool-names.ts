/**
 * ENG-9 — model-facing names of plugin tools (pure leaf, imported by the agent
 * loop and coding/tool-groups.ts).
 *
 *   plugin_<slug>_<tool>   slug = the plugin name without "-", ≤ 12 chars
 *
 * ≤ 7 + 12 + 1 + 40 = 60 characters, inside every provider's 64-char limit, and
 * disjoint from the user-MCP namespace (mcp_<server>_<tool>).
 */

export const PLUGIN_TOOL_PREFIX = 'plugin_';
export const PLUGIN_SLUG_MAX = 12;
const PLUGIN_TOOL_NAME_RE = /^plugin_[a-z0-9]{1,12}_[a-z][a-z0-9_]*$/;

export function pluginSlug(pluginName: string): string {
  return String(pluginName ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, PLUGIN_SLUG_MAX) || 'plugin';
}

export function pluginToolExposedName(pluginName: string, toolName: string): string {
  return `${PLUGIN_TOOL_PREFIX}${pluginSlug(pluginName)}_${toolName}`;
}

export function isPluginToolName(name: unknown): boolean {
  return typeof name === 'string' && PLUGIN_TOOL_NAME_RE.test(name);
}
