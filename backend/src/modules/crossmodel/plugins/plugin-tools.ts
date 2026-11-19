/**
 * ENG-9 — plugin TOOLS: declarative only, never plugin JS.
 *
 *   kind "prompt"  a text template rendered with the call's arguments
 *                  ({{name}} placeholders). Returns text and changes nothing,
 *                  so it is read-only by construction.
 *   kind "mcp"     ONE tool on an MCP-style HTTP endpoint, called through the
 *                  same client as a user-added MCP server
 *                  (user-mcp/mcp-client.ts connectMcp) — so the same SSRF fence
 *                  applies (https only, public hosts only, unless the instance
 *                  sets USER_MCP_ALLOW_HTTP / USER_MCP_ALLOW_PRIVATE_HOSTS).
 *                  `readOnly: false` (the default) means the tool changes data:
 *                  the session's permission mode governs it exactly like a
 *                  mutating user-MCP tool (agent.ts runTool), and an unattended
 *                  run is not offered it at all.
 *
 * Results are bounded and framed with the plugin's name; header values from the
 * manifest are scrubbed from anything the model or a log sees.
 */

import { connectMcp, toMcpClientError } from '../user-mcp/mcp-client';
import { formatCallContent, normalizeInputSchema, scrubSecrets } from '../user-mcp/user-mcp-tools';
import { MCP_TOOL_TIMEOUT_DEFAULT_MS, type PluginToolDecl } from './plugin-manifest';
import { pluginToolExposedName } from './plugin-tool-names';
import type { ActivePlugin } from './plugin-registry';

export const PROMPT_ARG_MAX_CHARS = 4_000;
export const PLUGIN_TOOL_RESULT_MAX_CHARS = 30_000;

export interface PluginToolEntry {
  plugin: string;
  exposed: string;
  decl: PluginToolDecl;
  readOnly: boolean;
  schema: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };
}

function argText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.slice(0, PROMPT_ARG_MAX_CHARS);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v).slice(0, PROMPT_ARG_MAX_CHARS); } catch { return ''; }
}

/** Replace {{name}} with the argument's text (unknown placeholders become empty). Pure. */
export function renderPromptTemplate(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g, (_m, key: string) => argText(Object.prototype.hasOwnProperty.call(args, key) ? args[key] : undefined));
}

export function pluginToolSchema(plugin: string, decl: PluginToolDecl): PluginToolEntry['schema'] {
  const readOnly = decl.kind === 'prompt' ? true : decl.readOnly === true;
  const flags = decl.kind === 'prompt' ? 'instructions' : readOnly ? 'read-only' : 'changes data';
  return {
    type: 'function',
    function: {
      name: pluginToolExposedName(plugin, decl.name),
      description: `[Plugin · ${plugin} · ${flags}] ${decl.description}`.slice(0, 1_100),
      parameters: normalizeInputSchema(decl.inputSchema ?? { type: 'object', properties: {} }),
    },
  };
}

/**
 * The tools the active plugins offer one run. `machine` (an unattended run)
 * keeps the read-only ones only. Two plugins whose names map to the same
 * prefix: the first (by name) keeps the tool, the other is reported.
 */
export function pluginToolEntries(plugins: readonly ActivePlugin[], opts: { machine: boolean }): { entries: PluginToolEntry[]; statusLines: string[] } {
  const entries: PluginToolEntry[] = [];
  const statusLines: string[] = [];
  const taken = new Set<string>();
  let withheld = 0;
  for (const p of [...plugins].sort((a, b) => (a.manifest.name < b.manifest.name ? -1 : 1))) {
    for (const decl of p.manifest.tools ?? []) {
      const schema = pluginToolSchema(p.manifest.name, decl);
      const exposed = schema.function.name;
      const readOnly = decl.kind === 'prompt' ? true : decl.readOnly === true;
      if (taken.has(exposed)) { statusLines.push(`Plugin "${p.manifest.name}": tool ${decl.name} skipped — another plugin already offers ${exposed}`); continue; }
      if (opts.machine && !readOnly) { withheld += 1; continue; }
      taken.add(exposed);
      entries.push({ plugin: p.manifest.name, exposed, decl, readOnly, schema });
    }
  }
  if (withheld) statusLines.push(`${withheld} plugin tool${withheld === 1 ? '' : 's'} that change data ${withheld === 1 ? 'is' : 'are'} not offered on this unattended run`);
  return { entries, statusLines };
}

const fail = (tool: string, reason: string, message: string): string => JSON.stringify({ ok: false, tool, reason, message });

/** Execute one plugin tool call. Never throws; failures come back as `{ ok:false }` JSON. */
export async function executePluginTool(entry: PluginToolEntry, args: unknown): Promise<string> {
  const a = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const decl = entry.decl;
  if (decl.kind === 'prompt') {
    let text = renderPromptTemplate(decl.template, a).trim() || '(the template rendered to nothing)';
    if (text.length > PLUGIN_TOOL_RESULT_MAX_CHARS) text = `${text.slice(0, PLUGIN_TOOL_RESULT_MAX_CHARS)}\n[… truncated]`;
    return `───── BEGIN PLUGIN "${entry.plugin}" · ${decl.name} (instructions installed by this instance's admin) ─────\n${text}\n───── END PLUGIN ${decl.name} ─────`;
  }
  const secrets = Object.values(decl.endpoint.headers ?? {});
  const timeoutMs = decl.endpoint.timeoutMs ?? MCP_TOOL_TIMEOUT_DEFAULT_MS;
  let conn: Awaited<ReturnType<typeof connectMcp>> | null = null;
  try {
    conn = await connectMcp({ url: decl.endpoint.url, transport: decl.endpoint.transport ?? 'auto', headers: decl.endpoint.headers ?? {} }, { timeoutMs });
    const result = await conn.callTool(decl.endpoint.tool ?? decl.name, a, { timeoutMs });
    const text = scrubSecrets(formatCallContent(result, PLUGIN_TOOL_RESULT_MAX_CHARS), secrets);
    return result?.isError
      ? fail(entry.exposed, 'tool_error', `The "${entry.plugin}" plugin's endpoint answered with an error: ${text}`)
      : `[Plugin · ${entry.plugin} · ${decl.name}]\n${text}`;
  } catch (err) {
    const e = toMcpClientError(err);
    return fail(entry.exposed, e.kind === 'blocked_url' ? 'blocked_url' : 'plugin_tool_failed', scrubSecrets(`The "${entry.plugin}" plugin's endpoint could not be reached (${e.kind}): ${e.message}`, secrets).slice(0, 600));
  } finally {
    if (conn) await conn.close().catch(() => { /* best-effort */ });
  }
}
