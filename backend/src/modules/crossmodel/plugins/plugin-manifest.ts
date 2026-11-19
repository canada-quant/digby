/**
 * ENG-9 — the plugin package format: `digby-plugin.json`, validated by a strict
 * zod schema (pure; no I/O).
 *
 * A plugin is a DIRECTORY under the instance's plugin directory
 * (DIGBY_PLUGINS_DIR, plugins/plugins-env.ts) whose name equals the manifest's
 * `name`. It declares:
 *
 *   hooks   in-process JS functions the agent loop calls at four points
 *           (plugins/plugin-hooks.ts): beforeToolCall, afterToolCall,
 *           beforeModelCall, afterModelCall. `module` is a .js / .cjs file
 *           INSIDE the plugin directory; `export` names the function.
 *   tools   optional model-facing tools, declarative only — never plugin JS:
 *             kind "prompt" — a text template rendered with the call's
 *                             arguments (read-only by construction);
 *             kind "mcp"    — one tool on an MCP-style HTTP endpoint (the
 *                             same client and SSRF fence as a user-added MCP
 *                             server). `readOnly` defaults to false, so the
 *                             session's permission mode governs it.
 *
 * The schema is strict (an unknown key is an error, so a typo never silently
 * disables a hook) and bounded (≤ 8 hooks, ≤ 16 tools, bounded strings).
 * `required` exists only on beforeToolCall: a required hook FAILS CLOSED (a
 * throw / timeout / malformed answer denies the call). Observe hooks always
 * fail open, so `required` anywhere else is refused rather than ignored.
 */

import { z } from 'zod';

export const PLUGIN_MANIFEST_FILE = 'digby-plugin.json';
export const PLUGIN_MANIFEST_MAX_BYTES = 64 * 1024;
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
export const HOOK_POINTS = ['beforeToolCall', 'afterToolCall', 'beforeModelCall', 'afterModelCall'] as const;
export type HookPoint = (typeof HOOK_POINTS)[number];

export const HOOK_TIMEOUT_DEFAULT_MS = 2_000;
export const HOOK_TIMEOUT_MIN_MS = 50;
export const HOOK_TIMEOUT_MAX_MS = 10_000;
export const HOOK_ORDER_DEFAULT = 100;
export const MAX_HOOKS_PER_PLUGIN = 8;
export const MAX_TOOLS_PER_PLUGIN = 16;
export const PROMPT_TEMPLATE_MAX_CHARS = 16_000;
export const TOOL_DESCRIPTION_MAX_CHARS = 1_000;
export const MCP_TOOL_TIMEOUT_DEFAULT_MS = 60_000;

const SEMVER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;
/** Relative, inside the plugin directory, no "..", no backslash, .js or .cjs. */
const MODULE_RE = /^(?![/.])(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_./-]{1,200}\.c?js$/;
const EXPORT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

const hookSchema = z.object({
  point: z.enum(HOOK_POINTS),
  module: z.string().regex(MODULE_RE, 'module must be a relative .js / .cjs path inside the plugin directory (no "..")'),
  export: z.string().regex(EXPORT_RE, 'export must be a JavaScript identifier'),
  required: z.boolean().optional(),
  timeoutMs: z.number().int().min(HOOK_TIMEOUT_MIN_MS).max(HOOK_TIMEOUT_MAX_MS).optional(),
  order: z.number().int().min(0).max(1_000).optional(),
}).strict().refine((h) => !h.required || h.point === 'beforeToolCall', {
  message: 'only a beforeToolCall hook can be "required" (fail-closed); the other hook points always fail open',
  path: ['required'],
});

/** A JSON-schema object for the tool's arguments (type object at the top). */
const inputSchemaSchema = z.record(z.string(), z.unknown())
  .refine((s) => s.type === undefined || s.type === 'object', 'inputSchema must describe an object (type "object")')
  .refine((s) => { try { return JSON.stringify(s).length <= 16_000; } catch { return false; } }, 'inputSchema is too large (16,000 characters at most)');

const toolBase = {
  name: z.string().regex(PLUGIN_TOOL_NAME_RE, 'tool name must be 2–40 chars: a lowercase letter, then lowercase letters, digits or _'),
  description: z.string().trim().min(1).max(TOOL_DESCRIPTION_MAX_CHARS),
  inputSchema: inputSchemaSchema.optional(),
};

const promptToolSchema = z.object({
  ...toolBase,
  kind: z.literal('prompt'),
  template: z.string().min(1).max(PROMPT_TEMPLATE_MAX_CHARS),
}).strict();

const mcpEndpointSchema = z.object({
  url: z.string().max(2_048).refine((u) => {
    try { const p = new URL(u); return p.protocol === 'https:' || p.protocol === 'http:'; } catch { return false; }
  }, 'endpoint.url must be an http(s) URL'),
  /** The tool's name on the endpoint (defaults to the plugin tool's name). */
  tool: z.string().min(1).max(128).optional(),
  transport: z.enum(['auto', 'streamable_http', 'sse']).optional(),
  /** Static request headers (e.g. an Authorization value). Never echoed by the admin API or in a tool result. */
  headers: z.record(z.string().regex(HEADER_NAME_RE), z.string().max(4_096).refine((v) => !/[\r\n]/.test(v), 'header values cannot contain line breaks')).optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
}).strict();

const mcpToolSchema = z.object({
  ...toolBase,
  kind: z.literal('mcp'),
  /** true = the tool only reads; false (default) = it changes data and the permission mode applies. */
  readOnly: z.boolean().optional(),
  endpoint: mcpEndpointSchema,
}).strict();

const toolSchema = z.discriminatedUnion('kind', [promptToolSchema, mcpToolSchema]);

export const pluginManifestSchema = z.object({
  manifestVersion: z.literal(1).optional(),
  name: z.string().regex(PLUGIN_NAME_RE, 'name must be 2–32 chars: a lowercase letter, then lowercase letters, digits or -'),
  version: z.string().regex(SEMVER_RE, 'version must be semver (e.g. 1.0.0)'),
  description: z.string().trim().min(1).max(500),
  hooks: z.array(hookSchema).max(MAX_HOOKS_PER_PLUGIN).optional(),
  tools: z.array(toolSchema).max(MAX_TOOLS_PER_PLUGIN).optional(),
}).strict().superRefine((m, ctx) => {
  const hooks = m.hooks ?? [];
  const tools = m.tools ?? [];
  if (!hooks.length && !tools.length) ctx.addIssue({ code: 'custom', message: 'a plugin must declare at least one hook or tool', path: [] });
  const seenHooks = new Set<string>();
  hooks.forEach((h, i) => {
    const key = `${h.point}:${h.module}:${h.export}`;
    if (seenHooks.has(key)) ctx.addIssue({ code: 'custom', message: `duplicate hook ${h.point} → ${h.module}#${h.export}`, path: ['hooks', i] });
    seenHooks.add(key);
  });
  const seenTools = new Set<string>();
  tools.forEach((t, i) => {
    if (seenTools.has(t.name)) ctx.addIssue({ code: 'custom', message: `duplicate tool name "${t.name}"`, path: ['tools', i, 'name'] });
    seenTools.add(t.name);
  });
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginHookDecl = z.infer<typeof hookSchema>;
export type PluginToolDecl = z.infer<typeof toolSchema>;
export type PluginPromptToolDecl = z.infer<typeof promptToolSchema>;
export type PluginMcpToolDecl = z.infer<typeof mcpToolSchema>;

export type ManifestParse =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; errors: string[] };

function issuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('').replace(/^\./, '');
}

/** Validate a parsed manifest. Every reason is reported (one line each), never thrown. */
export function parsePluginManifest(raw: unknown): ManifestParse {
  const r = pluginManifestSchema.safeParse(raw);
  if (r.success) return { ok: true, manifest: r.data };
  const errors = r.error.issues.map((i) => {
    const where = issuePath(i.path);
    return where ? `${where}: ${i.message}` : i.message;
  });
  return { ok: false, errors: [...new Set(errors)] };
}

/** Parse the manifest file's TEXT (JSON + schema). */
export function parsePluginManifestText(text: string): ManifestParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err: any) {
    return { ok: false, errors: [`${PLUGIN_MANIFEST_FILE} is not valid JSON (${String(err?.message ?? err).slice(0, 120)})`] };
  }
  return parsePluginManifest(raw);
}
