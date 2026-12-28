/**
 * User-added MCP servers (ticket e294f9a4, owner 2026-10-05: "add ability for
 * users to add their own mcp integration and it is all fully self enhancing
 * and self integrated and healing / testing / port over most common mcp base
 * quick start templates").
 *
 * What a user gets (Account → Integrations → MCP servers):
 *   - ADD a remote MCP server (Streamable HTTP or SSE URL + optional auth
 *     header / token, both encrypted at rest — user-mcp.store.ts), from scratch
 *     or from a quick-start TEMPLATE (user-mcp-templates.ts);
 *   - TEST = a live initialize + tools/list probe with an honest error
 *     (mcp-client.ts) — run automatically on save, so a saved server is
 *     integrated at once ("self-integrating"): its tools are cached and
 *     offered from the next turn;
 *   - HEALTH ("self-healing"): the `user-mcp-health` worker cron re-probes
 *     every enabled server when due — healthy every USER_MCP_HEALTH_INTERVAL_MIN
 *     (30), after a failure on an exponential backoff (5 min → 6 h); 1–2
 *     failures = degraded (tools still offered, flagged), ≥ 3 or an auth
 *     failure = unhealthy (tools omitted with ONE status line); the next good
 *     probe or call heals it and re-syncs the tool list (tools the server
 *     added / removed appear / vanish by themselves). A failed CALL feeds the
 *     same state (and pulls the next probe to ≤ 1 min); a tool's own isError
 *     never counts against the server;
 *   - TOOLS: every enabled, offered server's tools reach that user's chats and
 *     lanes as `mcp_<slug>_<tool>` (loadUserMcpRunTools — the agent loop wires
 *     the schemas, a doctrine block and the executor; bounded per server and in
 *     total; the progressive-disclosure group `connector_mcp`). Unattended
 *     (machine) runs only see READ-ONLY tools unless the user allowed changes
 *     on scheduled runs for that server. Every call is telemetered
 *     (loop_metrics `user_mcp_call`; status transitions `user_mcp_health`).
 *
 * Kill switch USER_MCP_DISABLED=1: the routes answer 404, no run offers the
 * tools, the cron is a no-op. Stored rows are untouched.
 *
 * v2 (documented, not built): MCP OAuth sign-in (PRM discovery + dynamic
 * client registration + PKCE — Notion / Sentry / Square / Asana are OAuth-only),
 * prompts/resources, server→client sampling/elicitation, per-tool usage-ranked
 * preloading, and the model proposing a server from the template catalog.
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/error-handler';
import { recordLoopMetric, LOOP_METRIC_KINDS } from '../platform/loop-metrics.service';
import { assertUserMcpUrl, McpUrlError, redactMcpUrl } from './url-guard';
import {
  connectMcp,
  extractMcpAppUiFromContents,
  probeMcpServer,
  McpClientError,
  toMcpClientError,
  type McpAppUiResource,
  type McpConnection,
  type McpElicitationHandler,
  type McpPromptDef,
  type McpPromptMessage,
  type McpProbeResult,
  type McpResourceContent,
  type McpResourceDef,
  type McpServerTarget,
  type McpTransportPref,
} from './mcp-client';
import {
  type CachedMcpTool, type DoctrineServer, type McpErrorClassLite, type McpHealthStatus,
  buildUserMcpDoctrine, callTimeoutMs, exposedToolNames, filterAllowedUserMcpTools, formatCallContent, frameUntrustedMcpOutput, functionSchemaFor,
  maxServersPerUser, maxToolsPerServer, maxToolsTotal, nextHealth, offersTools, probeTimeoutMs,
  scrubSecrets, toCachedTool, uniqueSlug, userMcpDisabled,
} from './user-mcp-tools';
import { BLOCKED_BRIGHTDATA_TOOL_REASON, isBlockedUserMcpTool } from '../brightdata-blocked-tools';
import { toolGroupsDisabled } from '../coding/tool-groups';
import {
  type StoredMcpHealth, type StoredMcpServer,
  deleteServerRows, emptyHealth, encryptSecret, getHealth, getServer, listAllHealth, listAllServers,
  listUserHealth, listUserServers, mergeHealth, putServer, resetHealth, rowKey, tryDecrypt,
} from './user-mcp.store';
import { templateById, materializeLocalArgs, LOCAL_PLACEHOLDER_RE, type McpServerTemplate } from './user-mcp-templates';
import { automationProvider, bridgeCachedTool, normalizeNodeRedPrefix, resolveBridgeEndpoint, type AutomationProviderId } from './automation-bridge';
import { stripNonNullableOptionalNulls, validateArgs } from './json-schema-lite';
import { airgapMode, downloadsAtRuntime } from '../connectors/airgap';
import { detectSoftToolError } from '../coding/tool-error-detect';

// ── View models ──────────────────────────────────────────────────────────────

export interface UserMcpToolView {
  name: string;
  exposedName: string;
  title?: string;
  description: string;
  readOnly: boolean;
  /** annotation = the server said so; name = inferred from a read-verb name (no readOnlyHint sent); declared = a bridged flow tagged [read-only]. */
  readOnlySource?: 'annotation' | 'name' | 'declared';
  destructive: boolean;
  enabled: boolean;
}

export type McpOAuthStatus = 'not_connected' | 'connected' | 'needs_reconnect';

export interface UserMcpOAuthView {
  connected: boolean;
  status: McpOAuthStatus;
  connectedAt: string | null;
  expiresAt: string | null;
  hasRefreshToken: boolean;
  scopes: string[];
}

export interface UserMcpServerView {
  id: string;
  name: string;
  slug: string;
  url: string;
  transport: McpTransportPref;
  /** STDIO (owner gap audit #12): the command + args of a LOCAL server. */
  command: string | null;
  args: string[] | null;
  authHeader: string;
  hasAuth: boolean;
  authPreview: string | null;
  authCredentialRef?: { envKey: string; label?: string } | null;
  extraHeaders?: Array<{ name: string; preview: string | null }>;
  /** The stored secret no longer decrypts (JWT_SECRET rotated) — re-enter it. */
  authUnreadable: boolean;
  /** Non-secret MCP OAuth 2.1 connection summary (never exposes encrypted or raw tokens). */
  oauth: UserMcpOAuthView | null;
  enabled: boolean;
  machineWrites: boolean;
  templateId: string | null;
  /** AGT-7: remote (HTTPS), local (stdio on the Digby host) or bridge (a self-hosted automation tool). */
  kind: 'remote' | 'local' | 'bridge';
  /** AGT-7: a local server's NON-secret environment (its secret is never returned — hasAuth / authPreview only). */
  env: Record<string, string> | null;
  /** AGT-7: the automation bridge — provider, the base URL (secrets masked) and its path / prefix. */
  bridge: { provider: AutomationProviderId; baseUrl: string; path: string | null; prefix: string | null } | null;
  createdAt: string;
  updatedAt: string;
  health: Omit<StoredMcpHealth, 'tools'>;
  tools: UserMcpToolView[];
}

/** AGT-7: who is asking — only an instance admin may add or change a LOCAL (stdio) server. */
export interface UserMcpViewer { admin: boolean }
const NO_VIEWER: UserMcpViewer = { admin: false };

export interface UserMcpProbeView {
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
  /** The server asked for OAuth sign-in (v2) — the UI explains the token alternative. */
  oauth?: boolean;
}

function oauthViewFor(s: StoredMcpServer, h: StoredMcpHealth): UserMcpOAuthView | null {
  if (!s.oauth?.accessTokenEnc) return null;
  const expMs = s.oauth.expiresAt ? Date.parse(s.oauth.expiresAt) : NaN;
  const expiredWithoutRefresh = Number.isFinite(expMs) && expMs <= Date.now() && !s.oauth.refreshTokenEnc;
  const authFailing =
    h.status !== 'healthy' &&
    (h.lastErrorClass === 'auth' ||
      (h.lastErrorClass === 'config' && /oauth|reconnect/i.test(h.lastError ?? '')));
  const status: McpOAuthStatus = expiredWithoutRefresh || authFailing ? 'needs_reconnect' : 'connected';
  return {
    connected: status === 'connected',
    status,
    connectedAt: s.oauth.connectedAt ?? null,
    expiresAt: s.oauth.expiresAt ?? null,
    hasRefreshToken: Boolean(s.oauth.refreshTokenEnc),
    scopes: Array.isArray(s.oauth.scopes) ? [...s.oauth.scopes] : [],
  };
}

function toView(s: StoredMcpServer, h: StoredMcpHealth): UserMcpServerView {
  const { tools, ...health } = h;
  const names = exposedToolNames(s.slug, tools.map((t) => t.name));
  const disabled = new Set(s.disabledTools ?? []);
  const hasOAuth = !!s.oauth?.accessTokenEnc;
  const hasCredRef = !!s.authCredentialRef?.envKey;
  const extraHeaders = s.extraHeadersEnc
    ? Object.keys(s.extraHeadersEnc).map((k) => ({ name: k, preview: s.extraHeadersPreview?.[k] ?? '••••' }))
    : [];
  return {
    id: s.id, name: s.name, slug: s.slug, url: s.urlDisplay, transport: s.transport,
    command: s.command ?? null, args: s.args ?? null,
    authHeader: s.authHeader || (hasOAuth ? 'Authorization' : ''),
    hasAuth: !!s.authEnc || hasOAuth || hasCredRef,
    authPreview: hasCredRef ? `vault:${s.authCredentialRef!.envKey}${s.authCredentialRef!.label ? `_${s.authCredentialRef!.label}` : ''}` : s.authPreview,
    ...(hasCredRef ? { authCredentialRef: { ...s.authCredentialRef! } } : {}),
    ...(extraHeaders.length ? { extraHeaders } : {}),
    authUnreadable: !hasOAuth && !hasCredRef && !!s.authEnc && tryDecrypt(s.authEnc) === null,
    oauth: oauthViewFor(s, h),
    enabled: s.enabled, machineWrites: !!s.machineWrites, templateId: s.templateId,
    kind: s.bridge ? 'bridge' : isLocal(s) ? 'local' : 'remote',
    env: s.env && Object.keys(s.env).length ? { ...s.env } : null,
    bridge: s.bridge ? { provider: s.bridge.provider, baseUrl: s.bridge.baseUrlDisplay, path: s.bridge.path, prefix: s.bridge.prefix } : null,
    createdAt: s.createdAt, updatedAt: s.updatedAt,
    health,
    tools: tools.map((t, i) => ({
      name: t.name, exposedName: names[i]?.exposed ?? '', ...(t.title ? { title: t.title } : {}),
      description: t.description, readOnly: t.readOnly, ...(t.readOnlySource ? { readOnlySource: t.readOnlySource } : {}), destructive: t.destructive, enabled: !disabled.has(t.name),
    })),
  };
}

/** AGT-7: a bridged flow is read-only only by declaration; a plain MCP tool may be read-only by name. */
function cachedToolFor(s: Pick<StoredMcpServer, 'bridge'> | null, t: Parameters<typeof toCachedTool>[0]) {
  return s?.bridge ? bridgeCachedTool(t) : toCachedTool(t);
}

function isLocal(s: Pick<StoredMcpServer, 'transport' | 'command' | 'bridge'>): boolean {
  return !s.bridge && (s.transport === 'stdio' || !!s.command);
}

function probeView(p: McpProbeResult, secrets: Array<string | null>, s: Pick<StoredMcpServer, 'bridge'> | null = null): UserMcpProbeView {
  const tools = (p.tools ?? []).map((t) => cachedToolFor(s, t));
  return {
    ok: p.ok,
    latencyMs: p.latencyMs,
    transport: p.info?.transport ?? null,
    serverName: p.info?.serverName ?? null,
    serverVersion: p.info?.serverVersion ?? null,
    protocolVersion: p.info?.protocolVersion ?? null,
    toolCount: tools.length,
    tools: tools.slice(0, 200).map((t) => ({ name: t.name, readOnly: t.readOnly, description: t.description.slice(0, 200) })),
    truncated: !!p.truncated,
    ...(p.error ? { error: scrubSecrets(p.error, secrets) } : {}),
    ...(p.errorClass ? { errorClass: p.errorClass } : {}),
    ...(p.oauth ? { oauth: true } : {}),
  };
}

// ── Input normalization ──────────────────────────────────────────────────────

export interface UserMcpServerInput {
  name?: string;
  url?: string;
  transport?: McpTransportPref;
  authHeader?: string;
  /** Full header value; '' clears; undefined keeps (update). */
  authValue?: string;
  /** Live reference to a user Coding Credential (never copied as a stale plaintext snapshot). */
  authCredentialRef?: { envKey: string; label?: string } | null;
  /** Additional custom request headers; '' removes a header on update. */
  extraHeaders?: Record<string, string>;
  enabled?: boolean;
  machineWrites?: boolean;
  disabledTools?: string[];
  templateId?: string | null;
  /** STDIO (owner gap audit #12): the command to spawn + its args. Present on
   *  a stdio server; url stays ''. Spawned with an args ARRAY (never a shell). */
  command?: string;
  args?: string[];
  /** AGT-7: a local server's NON-secret environment (template env fields / custom). */
  env?: Record<string, string>;
  /** AGT-7: values for a local template's `{key}` placeholders (e.g. the folder). */
  placeholders?: Record<string, string>;
  /** AGT-7: an automation bridge — the tool, its address, and its path (n8n MCP path / Node-RED prefix). */
  bridge?: { provider?: string; baseUrl?: string; path?: string | null; prefix?: string | null };
}

const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding', 'mcp-session-id', 'mcp-protocol-version', 'upgrade', 'te', 'trailer', 'keep-alive', 'cookie', 'proxy-authorization', 'user-agent']);

function bad(msg: string): AppError { return new AppError(400, msg); }

function normalizeName(raw: unknown): string {
  const n = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!n) throw bad('Give the server a name.');
  if (n.length > 60) throw bad('Name is too long (max 60 characters).');
  return n;
}

function normalizeUrl(raw: unknown): URL {
  try { return assertUserMcpUrl(String(raw ?? '')); } catch (err) {
    throw bad(err instanceof McpUrlError ? err.message : 'Invalid URL.');
  }
}

/** The McpServerTarget for a stored server — REMOTE (url), STDIO (command+args+env) or a REST bridge (AGT-7). */
function mcpTargetFor(s: StoredMcpServer, sec: Secrets): McpServerTarget {
  if (s.bridge && automationProvider(s.bridge.provider)?.strategy === 'rest') {
    return { url: '', transport: 'auto', rest: { provider: s.bridge.provider, baseUrl: sec.url, headers: headersFor(s, sec), prefix: s.bridge.prefix } };
  }
  if (isLocal(s)) {
    const env: Record<string, string> = { ...(s.env ?? {}) };
    if (s.authHeader && sec.authValue) env[s.authHeader] = sec.authValue;
    return { url: '', transport: 'stdio', command: s.command ?? '', args: s.args ?? [], env };
  }
  return { url: sec.url, transport: s.transport, headers: headersFor(s, sec) };
}

function normalizeTransport(raw: unknown): McpTransportPref {
  return raw === 'streamable_http' || raw === 'sse' || raw === 'stdio' ? raw : 'auto';
}

function normalizeHeaderName(raw: unknown): string {
  const h = String(raw ?? '').trim();
  if (!h) return '';
  if (!HEADER_NAME_RE.test(h)) throw bad('The auth header name may only use letters, digits and dashes.');
  if (RESERVED_HEADERS.has(h.toLowerCase())) throw bad(`"${h}" is reserved by the MCP protocol — use Authorization or the vendor's API-key header.`);
  return h;
}

/** Authorization + a bare token ⇒ "Bearer <token>" (the near-universal MCP scheme). */
export function normalizeAuthValue(headerName: string, raw: string): string {
  const v = String(raw ?? '').trim();
  if (/[\r\n]/.test(v)) throw bad('The token must be a single line.');
  if (v.length > 8_192) throw bad('The token is too long (max 8,192 characters).');
  if (v && headerName.toLowerCase() === 'authorization' && !/\s/.test(v)) return `Bearer ${v}`;
  return v;
}

/**
 * Re-normalize a stored auth value when renaming authHeader without re-pasting the token:
 *   - Authorization ("Bearer <tok>") -> X-API-KEY ("<tok>")
 *   - X-API-KEY ("<tok>")            -> Authorization ("Bearer <tok>")
 */
export function renormalizeAuthValueForHeader(prevHeader: string, nextHeader: string, storedValue: string): string {
  const prevIsAuth = prevHeader.trim().toLowerCase() === 'authorization';
  const nextIsAuth = nextHeader.trim().toLowerCase() === 'authorization';
  const trimmed = storedValue.trim();
  if (!trimmed) return '';
  if (prevIsAuth && !nextIsAuth && /^bearer\s+\S+$/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+/i, '');
  }
  if (!prevIsAuth && nextIsAuth && !/\s/.test(trimmed)) {
    return `Bearer ${trimmed}`;
  }
  return trimmed;
}

const MAX_EXTRA_HEADERS = 10;

function mergeExtraHeaders(
  currentEnc: Record<string, string> | null | undefined,
  currentPrev: Record<string, string | null> | null | undefined,
  patch: Record<string, string> | undefined,
): { enc: Record<string, string> | null; prev: Record<string, string | null> | null } {
  const enc: Record<string, string> = { ...(currentEnc ?? {}) };
  const prev: Record<string, string | null> = { ...(currentPrev ?? {}) };
  if (patch && typeof patch === 'object') {
    for (const [rawKey, rawVal] of Object.entries(patch)) {
      const h = normalizeHeaderName(rawKey);
      if (!h) continue;
      for (const existingKey of Object.keys(enc)) {
        if (existingKey.toLowerCase() === h.toLowerCase() && existingKey !== h) {
          delete enc[existingKey];
          delete prev[existingKey];
        }
      }
      const v = String(rawVal ?? '').trim();
      if (!v) {
        delete enc[h];
        delete prev[h];
      } else {
        if (/[\r\n]/.test(v)) throw bad(`Header "${h}" value must be a single line.`);
        if (v.length > 8_192) throw bad(`Header "${h}" value is too long (max 8,192 characters).`);
        enc[h] = encryptSecret(v);
        prev[h] = previewOf(v);
      }
    }
  }
  const keys = Object.keys(enc);
  if (keys.length > MAX_EXTRA_HEADERS) throw bad(`At most ${MAX_EXTRA_HEADERS} extra headers are allowed per server.`);
  return keys.length ? { enc, prev } : { enc: null, prev: null };
}

function decryptExtraHeaders(enc: Record<string, string> | null | undefined): Record<string, string> {
  if (!enc) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(enc)) {
    const plain = tryDecrypt(v);
    if (plain) out[k] = plain;
  }
  return out;
}

function normalizeCredRef(ref: { envKey: string; label?: string } | null | undefined): { envKey: string; label?: string } | null {
  if (!ref) return null;
  const envKey = String(ref.envKey ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(envKey)) throw bad('authCredentialRef.envKey must be an UPPER_SNAKE environment variable name.');
  const label = ref.label ? String(ref.label).trim().toUpperCase() : undefined;
  return label ? { envKey, label } : { envKey };
}

function previewOf(value: string): string | null {
  const bare = value.replace(/^(?:bearer|basic|token)\s+/i, '');
  return bare.length >= 8 ? `••••${bare.slice(-4)}` : bare ? '••••' : null;
}


// ── AGT-7: local (stdio) servers, bridges, air-gap ──────────────────────────

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_ENV_NAMES = /^(?:PATH|HOME|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|BASH_ENV|ENV|PERL5OPT|RUBYOPT)$/i;
const MAX_ENV_VARS = 16;

function normalizeEnvName(raw: unknown, what = 'environment variable'): string {
  const n = String(raw ?? '').trim();
  if (!ENV_NAME_RE.test(n)) throw bad(`The ${what} name may only use letters, digits and underscores (and not start with a digit).`);
  if (FORBIDDEN_ENV_NAMES.test(n)) throw bad(`"${n}" cannot be set for a local server.`);
  return n;
}

/** A local server's secret — single line, bounded, stored as typed (no "Bearer" prefix: it is an env value). */
function normalizeSecretValue(raw: string | undefined): string {
  const v = String(raw ?? '').trim();
  if (/[\r\n]/.test(v)) throw bad('The secret must be a single line.');
  if (v.length > 8_192) throw bad('The secret is too long (max 8,192 characters).');
  return v;
}

function normalizeEnvMap(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('env must be an object of NAME: value pairs.');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ENV_VARS) throw bad(`A local server takes at most ${MAX_ENV_VARS} environment variables.`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const name = normalizeEnvName(k);
    const value = String(v ?? '');
    if (/[\r\n\0]/.test(value)) throw bad(`${name} must be a single line.`);
    if (value.length > 2_048) throw bad(`${name} is too long (max 2,048 characters).`);
    out[name] = value;
  }
  return out;
}

/** A template this instance can add — refused in air-gap mode when it needs egress, refused when its bridge is not wired yet. */
function assertTemplateUsable(t: McpServerTemplate | null): void {
  if (!t) return;
  if (airgapMode() && !t.airgap) {
    throw bad(`${t.name} cannot work on this air-gapped instance (${t.downloadsAtRuntime ? 'it downloads its package from the npm registry when it starts' : 'it calls the vendor\'s cloud'}). DIGBY_AIRGAP=1 turns it off.`);
  }
  if (t.kind === 'bridge' && t.bridge) {
    const p = automationProvider(t.bridge.provider);
    if (!p?.supported) throw bad(p?.unsupportedReason ?? 'That automation bridge is not available yet.');
  }
}

function assertLocalAllowed(viewer: UserMcpViewer): void {
  if (!viewer.admin) throw new AppError(403, 'Only an instance admin can add or change a local server — it runs a program on the machine Digby runs on.');
}

function assertNoRuntimeDownloadInAirgap(command: string | null, args: string[] | null): void {
  if (airgapMode() && downloadsAtRuntime(command, args ?? [])) {
    throw bad(`"${String(command).split(/\s+/)[0]}" downloads its package when it starts, and this instance is air-gapped (DIGBY_AIRGAP=1). Install the server on the host and run its program directly instead.`);
  }
}

interface ResolvedLocal { command: string; args: string[]; env: Record<string, string>; secretEnv: string | null }

/**
 * A LOCAL server's command line + env. From a local template: the template's
 * pinned command and args (placeholders filled), its declared env fields only
 * (fixed ones forced), its secret env name. Custom: the command as typed (no
 * shell metacharacters), bounded args, validated env.
 */
function resolveLocal(input: UserMcpServerInput, template: McpServerTemplate | null, current?: StoredMcpServer): ResolvedLocal {
  if (template?.kind === 'local' && template.local) {
    const values: Record<string, string> = {};
    const readBack = (args: readonly string[] | null | undefined) => {
      if (!Array.isArray(args) || args.length !== template.local!.args.length) return;
      template.local!.args.forEach((a, i) => { const m = a.match(LOCAL_PLACEHOLDER_RE); if (m) values[m[1]] = String(args[i] ?? ''); });
    };
    readBack(current?.args);
    readBack(input.args);
    Object.assign(values, input.placeholders ?? {});
    let args: string[];
    try { args = materializeLocalArgs(template, values); } catch (err: any) { throw bad(err.message); }
    const given = input.env !== undefined ? normalizeEnvMap(input.env) : { ...(current?.env ?? {}) };
    const env: Record<string, string> = {};
    const fields = template.local.env ?? [];
    for (const name of Object.keys(given)) {
      if (!fields.some((f) => f.name === name)) throw bad(`${template.name} does not take ${name}.`);
    }
    for (const f of fields) {
      const v = f.fixed ? (f.default ?? '') : String(given[f.name] ?? f.default ?? '').trim();
      if (f.required && !v) throw bad(`Fill in "${f.label}".`);
      if (v) env[f.name] = v;
    }
    return { command: template.local.command, args, env, secretEnv: template.auth.kind === 'env' ? template.auth.envName ?? null : null };
  }
  const command = String(input.command ?? current?.command ?? '').trim();
  if (!command) throw bad('A stdio server needs the command to run (e.g. "npx").');
  if (command.length > 512) throw bad('The command is too long.');
  if (/[;&|`$><\r\n]/.test(command)) throw bad('The command must not use shell characters (; & | ` $ > <) — pass arguments in the args list.');
  const rawArgs = input.args !== undefined ? input.args : current?.args ?? [];
  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a).slice(0, 512)).slice(0, 16) : [];
  const env = input.env !== undefined ? normalizeEnvMap(input.env) : { ...(current?.env ?? {}) };
  return { command, args, env, secretEnv: null };
}

interface ResolvedBridge { provider: AutomationProviderId; endpoint: URL; base: URL; path: string | null; prefix: string | null }

function resolveBridge(input: UserMcpServerInput, template: McpServerTemplate | null, current?: StoredMcpServer['bridge']): ResolvedBridge {
  const providerId = input.bridge?.provider ?? template?.bridge?.provider ?? current?.provider;
  const provider = automationProvider(providerId);
  if (!provider) throw bad('Pick the automation tool to bridge to (n8n or Node-RED).');
  if (!provider.supported) throw bad(provider.unsupportedReason ?? `${provider.name} is not available yet.`);
  const base = normalizeUrl(input.bridge?.baseUrl ?? input.url);
  const pathIn = input.bridge?.path !== undefined ? input.bridge.path : current?.path;
  const path = provider.id === 'n8n' ? (String(pathIn ?? '').trim() || null) : null;
  let prefix: string | null = null;
  if (provider.id === 'node_red') {
    try { prefix = normalizeNodeRedPrefix(input.bridge?.prefix ?? current?.prefix ?? null); } catch (err: any) { throw bad(err.message); }
  }
  let endpointRaw: string;
  try { endpointRaw = resolveBridgeEndpoint(provider.id, base.toString(), path); } catch (err: any) { throw bad(err.message); }
  return { provider: provider.id, endpoint: normalizeUrl(endpointRaw), base, path, prefix };
}

const BRIDGE_TEMPLATE_ID: Record<AutomationProviderId, string> = { n8n: 'bridge-n8n', node_red: 'bridge-node-red', activepieces: 'bridge-activepieces' };

interface ServerFields {
  url: string;
  transport: McpTransportPref;
  command: string | null;
  args: string[] | null;
  env: Record<string, string> | null;
  bridge: StoredMcpServer['bridge'];
  authHeader: string;
  authValue: string;
}

function inputKind(input: UserMcpServerInput, template: McpServerTemplate | null): 'remote' | 'local' | 'bridge' {
  if (input.bridge || template?.kind === 'bridge') return 'bridge';
  if (template?.kind === 'local' || input.transport === 'stdio' || (!input.url && !!input.command)) return 'local';
  return 'remote';
}

/** One NEW server's stored fields from the input — remote, local or bridge — with every AGT-7 gate applied. */
function resolveServerFields(input: UserMcpServerInput, template: McpServerTemplate | null, viewer: UserMcpViewer): ServerFields {
  const kind = inputKind(input, template);
  if (kind === 'bridge') {
    const b = resolveBridge(input, template);
    const rest = automationProvider(b.provider)!.strategy === 'rest';
    const authHeader = normalizeHeaderName(input.authHeader ?? (input.authValue ? 'Authorization' : ''));
    const authValue = authHeader ? normalizeAuthValue(authHeader, input.authValue ?? '') : '';
    return {
      url: (rest ? b.base : b.endpoint).toString(),
      transport: rest ? 'auto' : normalizeTransport(input.transport === 'stdio' ? 'auto' : input.transport),
      command: null, args: null, env: null,
      bridge: { provider: b.provider, baseUrlDisplay: redactMcpUrl(b.base.toString()), baseEnc: encryptSecret(b.base.toString()), path: b.path, prefix: b.prefix },
      authHeader, authValue,
    };
  }
  if (kind === 'local') {
    assertLocalAllowed(viewer);
    const l = resolveLocal(input, template?.kind === 'local' ? template : null);
    assertNoRuntimeDownloadInAirgap(l.command, l.args);
    const secretName = l.secretEnv ?? (input.authHeader ? normalizeEnvName(input.authHeader, 'secret') : '');
    if (secretName && l.env[secretName] !== undefined) throw bad(`${secretName} is the secret — leave it out of the environment fields.`);
    const authValue = secretName ? normalizeSecretValue(input.authValue) : '';
    return { url: '', transport: 'stdio', command: l.command, args: l.args, env: Object.keys(l.env).length ? l.env : null, bridge: null, authHeader: secretName, authValue };
  }
  const url = normalizeUrl(input.url);
  const authHeader = normalizeHeaderName(input.authHeader ?? (input.authValue ? 'Authorization' : ''));
  const authValue = authHeader ? normalizeAuthValue(authHeader, input.authValue ?? '') : '';
  if (authHeader && !authValue && input.authValue !== undefined && input.authValue !== '') throw bad('The token is empty.');
  return { url: url.toString(), transport: normalizeTransport(input.transport), command: null, args: null, env: null, bridge: null, authHeader, authValue };
}

// ── Probe + health recording ─────────────────────────────────────────────────

/** In-process probe limiter: a Test button must not turn the backend into a request cannon. */
const probeBudget = new Map<string, number[]>();
const PROBE_WINDOW_MS = 10 * 60_000;
const PROBES_PER_WINDOW = 30;
function takeProbeSlot(userId: string): boolean {
  const now = Date.now();
  const arr = (probeBudget.get(userId) ?? []).filter((t) => now - t < PROBE_WINDOW_MS);
  if (arr.length >= PROBES_PER_WINDOW) { probeBudget.set(userId, arr); return false; }
  arr.push(now);
  probeBudget.set(userId, arr);
  return true;
}
/** Test seam. */
export function _resetProbeBudget(): void { probeBudget.clear(); }

interface Secrets { url: string; authValue: string | null; extraHeaders?: Record<string, string> }

function secretValuesOf(sec: Secrets): Array<string | null> {
  return [sec.authValue, sec.url, ...Object.values(sec.extraHeaders ?? {})];
}

function secretsOf(s: StoredMcpServer): Secrets | { error: string } {
  const url = tryDecrypt(s.urlEnc);
  // A local (stdio) server stores an EMPTY url — only a failed decrypt, or an empty url on a remote server, is an error.
  if (url === null || (!url && !isLocal(s) && !s.bridge)) return { error: 'The stored URL no longer decrypts (the server secret rotated) — edit the server and re-enter its URL.' };
  const extraHeaders = decryptExtraHeaders(s.extraHeadersEnc);
  if (s.authEnc) {
    const authValue = tryDecrypt(s.authEnc);
    if (authValue === null) return { error: 'The stored token no longer decrypts (the server secret rotated) — edit the server and re-enter the token.' };
    return { url, authValue, extraHeaders };
  }
  return { url, authValue: null, extraHeaders };
}

async function resolveCredentialRefValue(userId: string, ref: { envKey: string; label?: string }, headerName: string, local: boolean): Promise<string | null> {
  const creds = await import('../coding/credentials.service');
  const envMap = await creds.getCredentialEnv(userId);
  const key = ref.label ? creds.injectedKeyFor(ref.envKey, creds.normalizeLabel(ref.label)) : ref.envKey;
  const raw = envMap[key] ?? envMap[ref.envKey];
  if (!raw) return null;
  return local ? normalizeSecretValue(raw) : normalizeAuthValue(headerName || 'Authorization', raw);
}

async function resolveSecretsForCall(s: StoredMcpServer): Promise<Secrets | { error: string }> {
  const extraHeaders = decryptExtraHeaders(s.extraHeadersEnc);
  if (s.oauth?.accessTokenEnc) {
    const url = tryDecrypt(s.urlEnc);
    if (!url) return { error: 'The stored URL no longer decrypts (the server secret rotated) — edit the server and re-enter its URL.' };
    try {
      const { refreshMcpOAuthToken } = await import('./mcp-oauth.service');
      const tok = await refreshMcpOAuthToken({ userId: s.userId, serverId: s.id });
      return { url, authValue: `${tok.tokenType} ${tok.accessToken}`, extraHeaders };
    } catch (err: any) {
      return { error: `MCP OAuth token unavailable: ${err?.message ?? err}` };
    }
  }
  if (s.authCredentialRef?.envKey) {
    const url = tryDecrypt(s.urlEnc);
    if (url === null || (!url && !isLocal(s) && !s.bridge)) return { error: 'The stored URL no longer decrypts (the server secret rotated) — edit the server and re-enter its URL.' };
    const val = await resolveCredentialRefValue(s.userId, s.authCredentialRef, s.authHeader || 'Authorization', isLocal(s)).catch(() => null);
    if (!val) return { error: `Referenced coding credential "${s.authCredentialRef.envKey}" was not found or was removed.` };
    return { url, authValue: val, extraHeaders };
  }
  return secretsOf(s);
}

function headersFor(s: Pick<StoredMcpServer, 'authHeader'>, sec: Secrets): Record<string, string> {
  const out: Record<string, string> = { ...(sec.extraHeaders ?? {}) };
  const header = s.authHeader || (sec.authValue ? 'Authorization' : '');
  if (header && sec.authValue) out[header] = sec.authValue;
  return out;
}

function recordHealthTransition(s: StoredMcpServer, from: McpHealthStatus, to: McpHealthStatus, source: 'probe' | 'call', errorClass: string | null): void {
  if (from === to) return;
  try {
    recordLoopMetric({
      kind: LOOP_METRIC_KINDS.USER_MCP_HEALTH,
      meta: { serverId: s.id, userId: s.userId, slug: s.slug, from, to, source, errorClass, recovered: to === 'healthy' && (from === 'unhealthy' || from === 'degraded') },
    });
  } catch { /* telemetry never breaks the probe */ }
  logger.info(`user-mcp: server ${s.slug} (${s.id.slice(0, 8)}, user ${s.userId.slice(0, 8)}) ${from} → ${to} (${source}${errorClass ? `, ${errorClass}` : ''})`);
}

/** Run one live probe for a stored server and record the outcome (health + tool cache). Never throws. */
export async function probeAndRecord(s: StoredMcpServer): Promise<UserMcpProbeView> {
  const source = 'probe' as const;
  const prev = await getHealth(s.userId, s.id).catch(() => null);
  const sec = await resolveSecretsForCall(s);
  let result: McpProbeResult;
  let secrets: Array<string | null> = [];
  if ('error' in sec) {
    result = { ok: false, latencyMs: 0, error: sec.error, errorClass: 'protocol' };
  } else {
    secrets = secretValuesOf(sec);
    result = await probeMcpServer(mcpTargetFor(s, sec), { timeoutMs: probeTimeoutMs() });
  }
  const view = probeView(result, secrets, s);
  const now = Date.now();
  const base = prev ?? null;
  const counters = nextHealth({
    status: base?.status ?? 'unknown', consecutiveFailures: base?.consecutiveFailures ?? 0,
    lastError: base?.lastError ?? null, lastErrorClass: base?.lastErrorClass ?? null,
    lastCheckAt: base?.lastCheckAt ?? null, lastOkAt: base?.lastOkAt ?? null, nextCheckAt: base?.nextCheckAt ?? null,
  }, { ok: result.ok, at: now, source, error: view.error, errorClass: (('error' in sec) ? 'config' : (view.errorClass as McpErrorClassLite | undefined)) });
  const patch: Partial<StoredMcpHealth> = { ...counters, lastLatencyMs: result.latencyMs };
  if (result.ok) {
    const serverUrl = 'error' in sec ? s.urlDisplay : sec.url;
    const tools = filterAllowedUserMcpTools(serverUrl, result.tools ?? []).map((t) => cachedToolFor(s, t));
    const prevNames = new Set((base?.tools ?? []).map((t) => t.name));
    const nextNames = new Set(tools.map((t) => t.name));
    const added = [...nextNames].filter((n) => !prevNames.has(n)).length;
    const removed = [...prevNames].filter((n) => !nextNames.has(n)).length;
    Object.assign(patch, {
      tools, toolsAt: new Date(now).toISOString(), toolsTruncated: !!result.truncated,
      hasResources: Boolean(result.info?.hasResources),
      hasPrompts: Boolean(result.info?.hasPrompts),
      transport: result.info?.transport ?? null,
      serverName: result.info?.serverName ?? null, serverVersion: result.info?.serverVersion ?? null,
      protocolVersion: result.info?.protocolVersion ?? null,
    });
    if (base && base.toolsAt && (added || removed)) {
      logger.info(`user-mcp: server ${s.slug} (${s.id.slice(0, 8)}) tool list re-synced (+${added} / -${removed})`);
    }
  }
  try {
    await mergeHealth(s.userId, s.id, patch);
  } catch (err: any) {
    logger.warn(`user-mcp: recording probe health for ${s.id.slice(0, 8)} failed (non-fatal): ${err?.message || err}`);
  }
  recordHealthTransition(s, base?.status ?? 'unknown', counters.status, 'probe', counters.lastErrorClass);
  return view;
}

/** A tools/call outcome feeds the health state (transport failures only — never a tool's own isError). */
async function recordCallOutcome(s: StoredMcpServer, ok: boolean, error?: string, errorClass?: McpErrorClassLite): Promise<void> {
  try {
    const prev = await getHealth(s.userId, s.id);
    const counters = nextHealth(prev, { ok, at: Date.now(), source: 'call', error, errorClass });
    await mergeHealth(s.userId, s.id, {
      ...counters,
      callsOk: prev.callsOk + (ok ? 1 : 0),
      callsFailed: prev.callsFailed + (ok ? 0 : 1),
      lastCallAt: new Date().toISOString(),
    });
    recordHealthTransition(s, prev.status, counters.status, 'call', counters.lastErrorClass);
  } catch (err: any) {
    logger.warn(`user-mcp: recording a call outcome for ${s.id.slice(0, 8)} failed (non-fatal): ${err?.message || err}`);
  }
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

function assertEnabled(): void {
  if (userMcpDisabled()) throw new AppError(404, 'MCP servers are switched off on this instance.');
}

export async function listServers(userId: string): Promise<UserMcpServerView[]> {
  assertEnabled();
  const [servers, health] = await Promise.all([listUserServers(userId), listUserHealth(userId)]);
  return servers.map((s) => toView(s, health.get(s.id) ?? emptyHealth()));
}

/** Look up one of the user's MCP servers by id, slug, case-insensitive name, or >=8-char id prefix. */
export async function findServerByRef(userId: string, ref: string): Promise<StoredMcpServer | null> {
  assertEnabled();
  const needle = String(ref ?? '').trim();
  if (!needle) return null;
  const all = await listUserServers(userId);
  const low = needle.toLowerCase();
  return (
    all.find((s) => s.id === needle)
    ?? all.find((s) => s.slug.toLowerCase() === low)
    ?? all.find((s) => s.name.toLowerCase() === low)
    ?? (needle.length >= 8 ? all.find((s) => s.id.toLowerCase().startsWith(low)) : undefined)
    ?? null
  );
}

export async function createServer(userId: string, input: UserMcpServerInput, viewer: UserMcpViewer = NO_VIEWER): Promise<{ server: UserMcpServerView; probe: UserMcpProbeView | null }> {
  assertEnabled();
  const existing = await listUserServers(userId);
  if (existing.length >= maxServersPerUser()) throw bad(`You can add up to ${maxServersPerUser()} MCP servers — remove one first.`);
  const name = normalizeName(input.name);
  // AGT-7: a template the instance cannot run (air-gap, an unwired bridge) is refused up front.
  const template = templateById(input.templateId ?? null);
  assertTemplateUsable(template);
  // REMOTE (url + optional auth header), LOCAL (STDIO, owner gap audit #12 — a
  // command + args spawned with an args ARRAY, never a shell; admin only since
  // AGT-7, its secret in an env var) or a BRIDGE (AGT-7 — a self-hosted
  // automation tool).
  const f = resolveServerFields(input, template, viewer);
  const credRef = normalizeCredRef(input.authCredentialRef);
  const extra = mergeExtraHeaders(null, null, input.extraHeaders);
  const now = new Date().toISOString();
  const s: StoredMcpServer = {
    id: randomUUID(),
    userId,
    name,
    slug: uniqueSlug(name, existing.map((e) => e.slug)),
    urlEnc: encryptSecret(f.url),
    urlDisplay: f.url ? redactMcpUrl(f.url) : '',
    transport: f.transport,
    command: f.command,
    args: f.args,
    env: f.env,
    bridge: f.bridge,
    authHeader: credRef ? (f.authHeader || (f.transport === 'stdio' ? '' : 'Authorization')) : (f.authValue ? f.authHeader : ''),
    authEnc: credRef ? null : (f.authValue ? encryptSecret(f.authValue) : null),
    authPreview: credRef ? null : (f.authValue ? previewOf(f.authValue) : null),
    ...(credRef ? { authCredentialRef: credRef } : {}),
    ...(extra.enc ? { extraHeadersEnc: extra.enc, extraHeadersPreview: extra.prev } : {}),
    enabled: input.enabled !== false,
    machineWrites: input.machineWrites === true,
    disabledTools: [],
    templateId: template?.id ?? (f.bridge ? BRIDGE_TEMPLATE_ID[f.bridge.provider] : null),
    createdAt: now,
    updatedAt: now,
  };
  await putServer(s);
  await resetHealth(userId, s.id);
  logger.info(`user-mcp: user ${userId.slice(0, 8)} added ${s.bridge ? `${s.bridge.provider} bridge` : isLocal(s) ? 'local server' : 'server'} ${s.slug} (${s.urlDisplay || s.command}, auth=${s.authEnc || s.authCredentialRef ? 'set' : 'none'})`);
  const awaitingOAuth = (template?.auth.kind === 'oauth' || (s.bridge && automationProvider(s.bridge.provider)?.authKind === 'oauth')) && !f.authValue && !credRef;
  const probe = s.enabled && !awaitingOAuth && takeProbeSlot(userId) ? await probeAndRecord(s) : null;
  const health = await getHealth(userId, s.id).catch(() => emptyHealth());
  return { server: toView(s, health), probe };
}

export async function updateServer(userId: string, serverId: string, patch: UserMcpServerInput, viewer: UserMcpViewer = NO_VIEWER): Promise<{ server: UserMcpServerView; probe: UserMcpProbeView | null } | null> {
  assertEnabled();
  const s = await getServer(userId, serverId);
  if (!s) return null;
  let reprobe = false;
  let freshConnection = false;
  const next: StoredMcpServer = { ...s };
  const local = isLocal(s);
  if (patch.name !== undefined) {
    next.name = normalizeName(patch.name);
    // The slug (and so every exposed tool name) is STABLE across renames — a rename must not re-key tools mid-conversation.
  }
  if (s.bridge) {
    // AGT-7: a bridge — the base URL / path / prefix re-resolve the endpoint.
    if (patch.url !== undefined || patch.bridge !== undefined) {
      // A path / prefix-only edit keeps the stored base URL (encrypted — it may carry a secret).
      const storedBase = tryDecrypt(s.bridge.baseEnc ?? null) ?? (automationProvider(s.bridge.provider)?.strategy === 'rest' ? tryDecrypt(s.urlEnc) : null) ?? '';
      const baseUrl = patch.bridge?.baseUrl ?? patch.url ?? storedBase;
      const b = resolveBridge({ url: baseUrl, bridge: { provider: s.bridge.provider, baseUrl, path: patch.bridge?.path, prefix: patch.bridge?.prefix } }, null, s.bridge);
      const rest = automationProvider(b.provider)!.strategy === 'rest';
      const url = (rest ? b.base : b.endpoint).toString();
      next.urlEnc = encryptSecret(url);
      next.urlDisplay = redactMcpUrl(url);
      next.bridge = { provider: b.provider, baseUrlDisplay: redactMcpUrl(b.base.toString()), baseEnc: encryptSecret(b.base.toString()), path: b.path, prefix: b.prefix };
      next.oauth = null;
      reprobe = true; freshConnection = true;
    }
  } else if (local) {
    // STDIO (owner gap audit #12; AGT-7): the command line / env — admin only, template-pinned, air-gap checked.
    if (patch.command !== undefined || patch.args !== undefined || patch.env !== undefined || patch.placeholders !== undefined) {
      assertLocalAllowed(viewer);
      const template = templateById(s.templateId);
      const l = resolveLocal(patch, template?.kind === 'local' ? template : null, s);
      assertNoRuntimeDownloadInAirgap(l.command, l.args);
      next.command = l.command;
      next.args = l.args;
      next.env = Object.keys(l.env).length ? l.env : null;
      reprobe = true;
    }
  } else {
    if (patch.url !== undefined) {
      const url = normalizeUrl(patch.url);
      next.urlEnc = encryptSecret(url.toString());
      next.urlDisplay = redactMcpUrl(url.toString());
      next.oauth = null;
      reprobe = true; freshConnection = true;
    }
    if (patch.transport !== undefined) { next.transport = normalizeTransport(patch.transport); reprobe = true; freshConnection = true; }
  }
  if (patch.authHeader !== undefined || patch.authValue !== undefined || patch.authCredentialRef !== undefined) {
    if (local) {
      assertLocalAllowed(viewer);
      const template = templateById(s.templateId);
      const name = template?.kind === 'local' && template.auth.kind === 'env'
        ? template.auth.envName ?? ''
        : patch.authHeader !== undefined ? (patch.authHeader ? normalizeEnvName(patch.authHeader, 'secret') : '') : s.authHeader;
      if (patch.authCredentialRef !== undefined) {
        const ref = normalizeCredRef(patch.authCredentialRef);
        next.authCredentialRef = ref;
        if (ref) {
          next.authHeader = name;
          next.authEnc = null;
          next.authPreview = null;
        }
      }
      if (patch.authValue !== undefined) {
        const value = name ? normalizeSecretValue(patch.authValue) : '';
        next.authHeader = value ? name : '';
        next.authEnc = value ? encryptSecret(value) : null;
        next.authPreview = value ? previewOf(value) : null;
        next.authCredentialRef = null;
      } else if (!name) {
        next.authHeader = ''; next.authEnc = null; next.authPreview = null; next.authCredentialRef = null;
      } else {
        next.authHeader = name;
      }
    } else {
      const header = patch.authHeader !== undefined ? normalizeHeaderName(patch.authHeader) : s.authHeader;
      if (patch.authCredentialRef !== undefined) {
        const ref = normalizeCredRef(patch.authCredentialRef);
        next.authCredentialRef = ref;
        if (ref) {
          next.authHeader = header || 'Authorization';
          next.authEnc = null;
          next.authPreview = null;
          next.oauth = null;
        }
      }
      if (patch.authValue !== undefined) {
        const value = header ? normalizeAuthValue(header, patch.authValue) : '';
        next.authHeader = value ? header : '';
        next.authEnc = value ? encryptSecret(value) : null;
        next.authPreview = value ? previewOf(value) : null;
        next.authCredentialRef = null;
        next.oauth = null;
      } else if (patch.authCredentialRef === undefined && !header) {
        next.authHeader = ''; next.authEnc = null; next.authPreview = null; next.authCredentialRef = null;
        next.oauth = null;
      } else if (patch.authHeader !== undefined && header) {
        next.authHeader = header;
        if (s.authEnc) {
          const existingPlain = tryDecrypt(s.authEnc);
          if (existingPlain) {
            const renorm = renormalizeAuthValueForHeader(s.authHeader || 'Authorization', header, existingPlain);
            if (renorm && renorm !== existingPlain) {
              next.authEnc = encryptSecret(renorm);
              next.authPreview = previewOf(renorm);
            }
          }
        }
      }
    }
    reprobe = true; freshConnection = true;
  }
  if (patch.extraHeaders !== undefined) {
    const merged = mergeExtraHeaders(next.extraHeadersEnc, next.extraHeadersPreview, patch.extraHeaders);
    next.extraHeadersEnc = merged.enc;
    next.extraHeadersPreview = merged.prev;
    reprobe = true; freshConnection = true;
  }
  if (patch.enabled !== undefined) { if (patch.enabled && !s.enabled) reprobe = true; next.enabled = !!patch.enabled; }
  if (patch.machineWrites !== undefined) next.machineWrites = !!patch.machineWrites;
  if (patch.disabledTools !== undefined) {
    next.disabledTools = [...new Set((patch.disabledTools ?? []).map((t) => String(t)).filter(Boolean))].slice(0, 500);
  }
  next.updatedAt = new Date().toISOString();
  await putServer(next);
  // A changed URL / transport / token is a NEW connection: forget the old verdict, probe fresh.
  if (reprobe && freshConnection) {
    await resetHealth(userId, serverId).catch(() => { /* the probe below rewrites it */ });
  }
  const probe = reprobe && next.enabled && takeProbeSlot(userId) ? await probeAndRecord(next) : null;
  const health = await getHealth(userId, serverId).catch(() => emptyHealth());
  return { server: toView(next, health), probe };
}

export async function deleteServer(userId: string, serverId: string): Promise<boolean> {
  assertEnabled();
  const s = await getServer(userId, serverId);
  if (!s) return false;
  await deleteServerRows(userId, serverId);
  logger.info(`user-mcp: user ${userId.slice(0, 8)} removed server ${s.slug}`);
  return true;
}

export interface UserMcpTestOverride {
  transport?: McpTransportPref;
  authHeader?: string;
  authValue?: string;
  authCredentialRef?: { envKey: string; label?: string } | null;
  extraHeaders?: Record<string, string>;
  /** Persist the working override if and only if the live probe succeeds (atomic updatedAt check). */
  saveIfOk?: boolean;
}

/** "Test" on a saved server: live probe, optionally with non-persistent auth/header/transport overrides and saveIfOk. */
export async function testServer(
  userId: string,
  serverId: string,
  override?: UserMcpTestOverride,
): Promise<{ server: UserMcpServerView; probe: UserMcpProbeView; saved?: boolean } | null> {
  assertEnabled();
  const s = await getServer(userId, serverId);
  if (!s) return null;
  if (!takeProbeSlot(userId)) throw new AppError(429, 'Too many connection tests — wait a few minutes.');

  const hasOverride = !!override && (
    override.transport !== undefined
    || override.authHeader !== undefined
    || override.authValue !== undefined
    || override.authCredentialRef !== undefined
    || override.extraHeaders !== undefined
  );

  if (!hasOverride) {
    const probe = await probeAndRecord(s);
    const health = await getHealth(userId, serverId).catch(() => emptyHealth());
    return { server: toView(s, health), probe };
  }

  const candidate: StoredMcpServer = { ...s };
  const local = isLocal(s);
  if (!local && override!.transport !== undefined) {
    candidate.transport = normalizeTransport(override!.transport);
  }
  if (!local && (override!.authHeader !== undefined || override!.authValue !== undefined || override!.authCredentialRef !== undefined)) {
    const nextHeader = override!.authHeader !== undefined ? normalizeHeaderName(override!.authHeader) : s.authHeader;
    if (override!.authCredentialRef !== undefined) {
      const ref = normalizeCredRef(override!.authCredentialRef);
      candidate.authCredentialRef = ref;
      if (ref) {
        candidate.authHeader = nextHeader || 'Authorization';
        candidate.authEnc = null;
        candidate.authPreview = null;
        candidate.oauth = null;
      }
    }
    if (override!.authValue !== undefined) {
      const val = nextHeader ? normalizeAuthValue(nextHeader, override!.authValue) : '';
      candidate.authHeader = val ? nextHeader : '';
      candidate.authEnc = val ? encryptSecret(val) : null;
      candidate.authPreview = val ? previewOf(val) : null;
      candidate.authCredentialRef = null;
      candidate.oauth = null;
    } else if (override!.authHeader !== undefined && nextHeader) {
      candidate.authHeader = nextHeader;
      if (s.authEnc && !candidate.authCredentialRef) {
        const plain = tryDecrypt(s.authEnc);
        if (plain) {
          const renorm = renormalizeAuthValueForHeader(s.authHeader || 'Authorization', nextHeader, plain);
          candidate.authEnc = encryptSecret(renorm);
          candidate.authPreview = previewOf(renorm);
        }
      }
      candidate.oauth = null;
    }
  }
  if (override!.extraHeaders !== undefined) {
    const merged = mergeExtraHeaders(candidate.extraHeadersEnc, candidate.extraHeadersPreview, override!.extraHeaders);
    candidate.extraHeadersEnc = merged.enc;
    candidate.extraHeadersPreview = merged.prev;
  }

  const sec = await resolveSecretsForCall(candidate);
  if ('error' in sec) {
    const probe: UserMcpProbeView = {
      ok: false, latencyMs: 0, transport: null, serverName: null, serverVersion: null, protocolVersion: null,
      toolCount: 0, tools: [], truncated: false, error: sec.error, errorClass: 'config',
    };
    const health = await getHealth(userId, serverId).catch(() => emptyHealth());
    return { server: toView(s, health), probe, saved: false };
  }
  const rawProbe = await probeMcpServer(mcpTargetFor(candidate, sec), { timeoutMs: probeTimeoutMs() });
  const probe = probeView(rawProbe, secretValuesOf(sec), candidate);

  if (probe.ok && override!.saveIfOk) {
    const latest = await getServer(userId, serverId);
    if (latest && latest.updatedAt === s.updatedAt) {
      candidate.updatedAt = new Date().toISOString();
      await putServer(candidate);
      const recordedProbe = await probeAndRecord(candidate);
      const health = await getHealth(userId, serverId).catch(() => emptyHealth());
      return { server: toView(candidate, health), probe: recordedProbe, saved: true };
    }
  }
  const health = await getHealth(userId, serverId).catch(() => emptyHealth());
  return { server: toView(s, health), probe, saved: false };
}

/** "Test connection" in the Add form — nothing is stored. Remote, local (admin) or bridge, with the same gates as a save. */
export async function testDraft(userId: string, input: UserMcpServerInput, viewer: UserMcpViewer = NO_VIEWER): Promise<UserMcpProbeView> {
  assertEnabled();
  const template = templateById(input.templateId ?? null);
  assertTemplateUsable(template);
  const f = resolveServerFields(input, template, viewer);
  if (!takeProbeSlot(userId)) throw new AppError(429, 'Too many connection tests — wait a few minutes.');
  const credRef = normalizeCredRef(input.authCredentialRef);
  const extra = mergeExtraHeaders(null, null, input.extraHeaders);
  const authHeader = credRef ? (f.authHeader || (f.transport === 'stdio' ? '' : 'Authorization')) : (f.authValue ? f.authHeader : '');
  let authValue: string | null = f.authValue || null;
  if (credRef) {
    authValue = await resolveCredentialRefValue(userId, credRef, authHeader || 'Authorization', f.transport === 'stdio').catch(() => null);
    if (!authValue) throw bad(`Referenced coding credential "${credRef.envKey}" was not found.`);
  }
  const extraPlain = decryptExtraHeaders(extra.enc);
  const draft = {
    transport: f.transport, command: f.command, args: f.args, env: f.env, bridge: f.bridge,
    authHeader,
  } as StoredMcpServer;
  const sec: Secrets = { url: f.url, authValue, extraHeaders: extraPlain };
  const result = await probeMcpServer(mcpTargetFor(draft, sec), { timeoutMs: probeTimeoutMs() });
  return probeView(result, secretValuesOf(sec), draft);
}

// ── MCP 2026 Resources, Prompts & `ui://` MCP Apps (SOTA Phase 5A) ──────────

async function withUserMcpConnection<T>(
  userId: string,
  serverId: string,
  fn: (conn: McpConnection, server: StoredMcpServer) => Promise<T>,
): Promise<T | null> {
  assertEnabled();
  const s = await getServer(userId, serverId);
  if (!s) return null;
  if (!s.enabled) throw new AppError(400, 'This MCP server is disabled.');
  const sec = await resolveSecretsForCall(s);
  if ('error' in sec) throw new AppError(400, sec.error);
  const conn = await connectMcp(mcpTargetFor(s, sec), { timeoutMs: probeTimeoutMs() });
  try {
    return await fn(conn, s);
  } finally {
    await conn.close().catch(() => { /* best-effort */ });
  }
}

export async function listServerResources(
  userId: string,
  serverId: string,
): Promise<{ resources: McpResourceDef[]; truncated: boolean } | null> {
  return withUserMcpConnection(userId, serverId, async (conn) => {
    if (!conn.listResources) return { resources: [], truncated: false };
    return conn.listResources({ timeoutMs: callTimeoutMs() });
  });
}

export async function readServerResource(
  userId: string,
  serverId: string,
  uri: string,
): Promise<{ contents: McpResourceContent[]; uiApps: McpAppUiResource[] } | null> {
  return withUserMcpConnection(userId, serverId, async (conn, server) => {
    if (!conn.readResource) throw new AppError(400, 'This MCP server does not support reading resources.');
    const res = await conn.readResource(uri, { timeoutMs: callTimeoutMs() });
    const uiApps = extractMcpAppUiFromContents(res.contents, server.name || 'MCP App');
    return { contents: res.contents, uiApps };
  });
}

export async function listServerPrompts(
  userId: string,
  serverId: string,
): Promise<{ prompts: McpPromptDef[]; truncated: boolean } | null> {
  return withUserMcpConnection(userId, serverId, async (conn) => {
    if (!conn.listPrompts) return { prompts: [], truncated: false };
    return conn.listPrompts({ timeoutMs: callTimeoutMs() });
  });
}

export async function getServerPrompt(
  userId: string,
  serverId: string,
  name: string,
  args?: Record<string, string>,
): Promise<{ description?: string; messages: McpPromptMessage[] } | null> {
  return withUserMcpConnection(userId, serverId, async (conn) => {
    if (!conn.getPrompt) throw new AppError(400, 'This MCP server does not support prompts.');
    return conn.getPrompt(name, args, { timeoutMs: callTimeoutMs() });
  });
}

// ── Health sweep (worker cron `user-mcp-health`) ─────────────────────────────

export const USER_MCP_HEALTH_JOB_ID = 'user-mcp-health';
export const USER_MCP_HEALTH_INTERVAL_SEC = 300;
const SWEEP_MAX_PER_TICK = 50;
const SWEEP_CONCURRENCY = 4;

/** Probe every enabled server whose nextCheckAt is due. Never throws; returns a ≤200-char summary. */
export async function runUserMcpHealthSweepOnce(now = Date.now()): Promise<string> {
  if (userMcpDisabled()) return 'disabled (USER_MCP_DISABLED=1)';
  const t0 = Date.now();
  try {
    const [servers, health] = await Promise.all([listAllServers(), listAllHealth()]);
    const due = servers
      .filter((s) => s.enabled)
      .map((s) => ({ s, h: health.get(rowKey(s.userId, s.id)) }))
      .filter(({ h }) => !h?.nextCheckAt || Date.parse(h.nextCheckAt) <= now)
      .sort((a, b) => (Date.parse(a.h?.nextCheckAt ?? '') || 0) - (Date.parse(b.h?.nextCheckAt ?? '') || 0))
      .slice(0, SWEEP_MAX_PER_TICK);
    const tally = { healthy: 0, degraded: 0, unhealthy: 0, recovered: 0 };
    let idx = 0;
    const worker = async () => {
      while (idx < due.length) {
        const { s, h } = due[idx++];
        const before = h?.status ?? 'unknown';
        const view = await probeAndRecord(s).catch(() => null);
        if (!view) continue;
        const after = (await getHealth(s.userId, s.id).catch(() => null))?.status ?? (view.ok ? 'healthy' : 'degraded');
        if (after === 'healthy') tally.healthy++; else if (after === 'degraded') tally.degraded++; else tally.unhealthy++;
        if (after === 'healthy' && (before === 'unhealthy' || before === 'degraded')) tally.recovered++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, due.length) }, worker));
    return `servers ${servers.length}, checked ${due.length}, healthy ${tally.healthy}, degraded ${tally.degraded}, unhealthy ${tally.unhealthy}, recovered ${tally.recovered}, ${Date.now() - t0} ms`.slice(0, 200);
  } catch (err: any) {
    logger.warn(`user-mcp-health: sweep failed (non-fatal): ${err?.message || err}`);
    return `failed: ${String(err?.message || err).slice(0, 160)}`;
  }
}

// ── Run tools (the agent loop's seam) ────────────────────────────────────────

export interface UserMcpCallContext {
  userTurnAt?: Date;
  machineTriggered?: boolean;
  sessionId?: string;
  runId?: string | null;
  /** Interactive human question bridge for MCP `elicitation/create` requests (never called on machine runs). */
  askUser?: (question: string, options?: string[]) => Promise<string | null>;
  /** SSE emitter for rendering sandboxed `ui://` MCP Apps directly in the Canvas panel. */
  emit?: (event: string, data: Record<string, unknown>) => void;
}

export interface UserMcpRunTools {
  /** Function schemas to append to the run's tool list. */
  schemas: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
  names: ReadonlySet<string>;
  /** System-prompt block (empty when the user has no enabled server). */
  doctrine: string;
  /** One progress line per server whose tools are omitted / flaky this run. */
  statusLines: string[];
  /** Lower-cased server names + slugs (the tool-group preload hint). */
  serverHints: string[];
  /** Healthy offered servers' `{ name, slug }` pairs for per-server lazy preloading. */
  offeredServers?: Array<{ name: string; slug: string }>;
  toolCount: number;
  /** false = the tool changes data (the session permission mode applies to it); undefined = not on this run. */
  isReadOnly(name: string): boolean | undefined;
  execute(name: string, args: unknown, ctx: UserMcpCallContext): Promise<string>;
}

type RunEntryKind = 'tool' | 'list_resources' | 'read_resource' | 'list_prompts' | 'get_prompt';
interface RunEntry { server: StoredMcpServer; tool: CachedMcpTool; transport: McpTransportPref; kind: RunEntryKind }

const RUN_LOAD_TIMEOUT_MS = 2_500;
const RUN_FAILURES_BEFORE_SHORT_CIRCUIT = 2;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    (t as any).unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

function relAge(iso: string | null, now: number): string {
  if (!iso) return '';
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.round(ms / 60_000);
  return m < 60 ? `; last checked ${m} min ago` : `; last checked ${Math.round(m / 60)} h ago`;
}

const DEFERRED_CATALOG_MAX_TOOLS_TOTAL = 250;
const DEFERRED_CATALOG_MAX_TOOLS_PER_SERVER = 60;

/**
 * The user's MCP tools for ONE run: schemas + doctrine + executor. Reads only
 * the stored rows (no network) and is bounded by RUN_LOAD_TIMEOUT_MS — a slow
 * store means the run simply has no MCP tools. Never throws; null when the
 * feature is off, the user is anonymous or has no enabled server.
 */
export async function loadUserMcpRunTools(
  userId: string | null | undefined,
  opts: { machine: boolean; groupsHint?: boolean; deferredCatalog?: boolean },
): Promise<UserMcpRunTools | null> {
  if (userMcpDisabled() || !userId || userId === 'anonymous') return null;
  let loaded: [StoredMcpServer[], Map<string, StoredMcpHealth>] | 'timeout';
  try {
    loaded = await withTimeout(Promise.all([listUserServers(userId), listUserHealth(userId)]), RUN_LOAD_TIMEOUT_MS);
  } catch (err: any) {
    logger.warn(`user-mcp: loading run tools for ${userId.slice(0, 8)} failed (run continues without them): ${err?.message || err}`);
    return null;
  }
  if (loaded === 'timeout') {
    logger.warn(`user-mcp: loading run tools for ${userId.slice(0, 8)} exceeded ${RUN_LOAD_TIMEOUT_MS} ms — run continues without them`);
    return null;
  }
  const [servers, health] = loaded;
  const enabled = servers.filter((s) => s.enabled);
  if (!enabled.length) return null;

  const now = Date.now();
  const explicitTotalCap = Boolean(String(process.env.USER_MCP_MAX_TOOLS_TOTAL ?? '').trim());
  const explicitPerServerCap = Boolean(String(process.env.USER_MCP_MAX_TOOLS_PER_SERVER ?? '').trim());
  const useDeferredCatalog = opts.deferredCatalog !== false && !explicitTotalCap && !toolGroupsDisabled();
  const perServer = useDeferredCatalog && !explicitPerServerCap ? DEFERRED_CATALOG_MAX_TOOLS_PER_SERVER : maxToolsPerServer();
  const totalBudget = useDeferredCatalog ? DEFERRED_CATALOG_MAX_TOOLS_TOTAL : maxToolsTotal();
  const map = new Map<string, RunEntry>();
  const schemas: UserMcpRunTools['schemas'] = [];
  const doctrine: DoctrineServer[] = [];
  const statusLines: string[] = [];
  const hints: string[] = [];
  const offeredServers: Array<{ name: string; slug: string }> = [];

  const sortedEnabled = [...enabled].sort((a, b) => a.name.localeCompare(b.name));
  interface EligibleServer {
    server: StoredMcpServer;
    health: StoredMcpHealth;
    tools: CachedMcpTool[];
    hiddenWrites: number;
  }
  const eligible: EligibleServer[] = [];

  for (const s of sortedEnabled) {
    const h = health.get(s.id) ?? emptyHealth();
    hints.push(s.name.toLowerCase(), s.slug);
    if (!offersTools(h.status)) {
      const why = h.status === 'unknown'
        ? 'not connected yet (no successful test)'
        : `UNHEALTHY (${h.lastErrorClass ?? 'error'}: ${String(h.lastError ?? 'no answer').slice(0, 120)}${relAge(h.lastCheckAt, now)})`;
      doctrine.push({ name: s.name, slug: s.slug, status: h.status, toolNames: [], omittedReason: why });
      statusLines.push(`MCP server "${s.name}" is ${why} — its tools are omitted this run; Digby re-checks it automatically.`);
      continue;
    }
    const disabled = new Set(s.disabledTools ?? []);
    let tools = filterAllowedUserMcpTools(s.urlDisplay, h.tools).filter((t) => !disabled.has(t.name));
    let hiddenWrites = 0;
    if (opts.machine && !s.machineWrites) {
      const ro = tools.filter((t) => t.readOnly);
      hiddenWrites = tools.length - ro.length;
      tools = ro;
    }
    tools = tools.slice(0, Math.max(0, perServer));
    const hasMetaTools = Boolean(h.hasResources || h.hasPrompts);
    if (!tools.length && !hasMetaTools) {
      if (h.tools.length) doctrine.push({ name: s.name, slug: s.slug, status: h.status, toolNames: [], omittedReason: hiddenWrites ? 'no read-only tools (its tools change data — withheld on this unattended run)' : 'no tools enabled' });
      continue;
    }
    eligible.push({ server: s, health: h, tools, hiddenWrites });
  }

  // Budget allocation: when deferredCatalog is active across multiple servers,
  // allocate fairly (round-robin) so an alphabetically-first large server never
  // starves later servers. Otherwise keep deterministic sequential budgeting.
  const allocated = new Map<string, CachedMcpTool[]>();
  if (useDeferredCatalog && eligible.length > 1) {
    for (const e of eligible) allocated.set(e.server.id, []);
    let remaining = Math.max(0, totalBudget);
    let idx = 0;
    while (remaining > 0) {
      let progressed = false;
      for (const e of eligible) {
        if (remaining <= 0) break;
        if (idx < e.tools.length) {
          allocated.get(e.server.id)!.push(e.tools[idx]);
          remaining -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
      idx += 1;
    }
  } else {
    let budget = Math.max(0, totalBudget);
    for (const e of eligible) {
      const take = e.tools.slice(0, Math.max(0, Math.min(perServer, budget)));
      budget -= take.length;
      allocated.set(e.server.id, take);
    }
  }

  for (const e of eligible) {
    const { server: s, health: h, hiddenWrites } = e;
    const tools = allocated.get(s.id) ?? [];
    const hasMetaTools = Boolean(h.hasResources || h.hasPrompts);
    if (!tools.length && !hasMetaTools) continue;
    const names = exposedToolNames(s.slug, tools.map((t) => t.name));
    const transport: McpTransportPref = h.transport ?? s.transport;
    const offeredNames: string[] = [];
    tools.forEach((t, i) => {
      const exposed = names[i].exposed;
      map.set(exposed, { server: s, tool: t, transport, kind: 'tool' });
      schemas.push(functionSchemaFor(exposed, s.name, t));
      offeredNames.push(exposed);
    });
    const addMetaTool = (
      suffix: string,
      kind: Exclude<RunEntryKind, 'tool'>,
      description: string,
      inputSchema: Record<string, unknown>,
    ) => {
      const exposed = `mcp_${s.slug}_${suffix}`;
      if (map.has(exposed)) return;
      const synthetic: CachedMcpTool = { name: suffix, description, inputSchema, readOnly: true, readOnlySource: 'annotation', destructive: false };
      map.set(exposed, { server: s, tool: synthetic, transport, kind });
      schemas.push(functionSchemaFor(exposed, s.name, synthetic));
      offeredNames.push(exposed);
    };
    if (h.hasResources) {
      addMetaTool('list_resources', 'list_resources', `List readable MCP resources (including ui:// interactive apps) exposed by ${s.name}.`, { type: 'object', properties: {} });
      addMetaTool('read_resource', 'read_resource', `Read an MCP resource URI from ${s.name} (renders ui:// HTML apps in the Canvas panel).`, {
        type: 'object',
        properties: { uri: { type: 'string', description: 'Exact resource URI returned by list_resources.' } },
        required: ['uri'],
      });
    }
    if (h.hasPrompts) {
      addMetaTool('list_prompts', 'list_prompts', `List reusable MCP prompt templates exposed by ${s.name}.`, { type: 'object', properties: {} });
      addMetaTool('get_prompt', 'get_prompt', `Render a named MCP prompt template from ${s.name} with optional string arguments.`, {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact prompt name returned by list_prompts.' },
          arguments: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional template arguments.' },
        },
        required: ['name'],
      });
    }
    offeredServers.push({ name: s.name, slug: s.slug });
    doctrine.push({ name: s.name, slug: s.slug, status: h.status, toolNames: offeredNames, hiddenWrites });
    if (h.status === 'degraded') statusLines.push(`MCP server "${s.name}" is flaky (${h.consecutiveFailures} recent failure(s): ${String(h.lastError ?? '').slice(0, 100)}) — its tools are offered; a failure will be reported, not retried.`);
  }

  // Per-run connection cache (Streamable HTTP only — an SSE session holds a socket open, so it opens per call).
  const conns = new Map<string, Promise<McpConnection>>();
  const runFailures = new Map<string, number>();
  const activeElicitation = new Map<string, McpElicitationHandler | undefined>();

  function buildElicitationHandler(serverName: string, machine: boolean, ctx: UserMcpCallContext): McpElicitationHandler | undefined {
    if (machine || !ctx.askUser) return undefined;
    const askUser = ctx.askUser;
    return async (req) => {
      const schemaProps = req.requestedSchema && typeof (req.requestedSchema as any).properties === 'object'
        ? ((req.requestedSchema as any).properties as Record<string, any>)
        : null;
      const propNames = schemaProps ? Object.keys(schemaProps) : [];
      const promptLines = [
        `MCP server "${serverName}" requested your input:`,
        req.message || 'Confirm or provide the requested details.',
      ];
      if (propNames.length > 0) promptLines.push(`Requested fields: ${propNames.join(', ')}`);
      const options = propNames.length === 0 ? ['Approve', 'Decline'] : undefined;
      const reply = await askUser(promptLines.join('\n'), options);
      if (reply == null) return { action: 'cancel' };
      const trimmed = reply.trim();
      if (!trimmed || /^decline$/i.test(trimmed) || /^cancel$/i.test(trimmed) || /^no$/i.test(trimmed)) {
        return { action: /^cancel$/i.test(trimmed) ? 'cancel' : 'decline' };
      }
      if (propNames.length === 0) return { action: 'accept', content: { confirmed: true, response: trimmed } };
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { action: 'accept', content: parsed as Record<string, unknown> };
          }
        } catch { /* fall through to single-field mapping */ }
      }
      const content: Record<string, unknown> = {};
      if (propNames.length === 1) {
        const key = propNames[0];
        const t = String(schemaProps?.[key]?.type ?? 'string');
        content[key] = t === 'boolean' ? /^(true|yes|1|y)$/i.test(trimmed) : t === 'number' || t === 'integer' ? Number(trimmed) : trimmed;
      } else {
        content[propNames[0]] = trimmed;
      }
      return { action: 'accept', content };
    };
  }

  function emitUiApps(apps: McpAppUiResource[], ctx: UserMcpCallContext): string[] {
    if (!apps.length || !ctx.emit) return [];
    const notes: string[] = [];
    for (const app of apps.slice(0, 3)) {
      ctx.emit('canvas', {
        id: `mcp-app-${randomUUID()}`,
        title: app.title,
        type: 'html',
        language: 'html',
        content: app.html,
        version: 1,
        mcpAppUri: app.uri,
      });
      notes.push(`[Rendered interactive MCP App "${app.title}" (${app.uri}) in the Canvas panel]`);
    }
    return notes;
  }

  async function execute(name: string, args: unknown, ctx: UserMcpCallContext): Promise<string> {
    const entry = map.get(name);
    if (!entry) {
      return JSON.stringify({ ok: false, tool: name, reason: 'not_available', message: `MCP tool ${name} is not available on this run (the server is disabled, unhealthy, removed, or the tool is switched off). Account → Integrations → MCP servers shows its state.` });
    }
    const { server: s, tool, kind } = entry;
    const machine = ctx.machineTriggered === true || !ctx.userTurnAt;
    if (machine && !tool.readOnly && !s.machineWrites) {
      return JSON.stringify({ ok: false, tool: name, reason: 'machine_run', message: `NOT RUN: ${tool.name} on "${s.name}" can change data, and this is an unattended run. It needs a turn where the user asked for it (or the user allows changes on scheduled runs for this server). Put the proposed change in your answer instead.` });
    }
    if ((runFailures.get(s.id) ?? 0) >= RUN_FAILURES_BEFORE_SHORT_CIRCUIT) {
      return `MCP SERVER UNAVAILABLE — "${s.name}" failed ${runFailures.get(s.id)} times this run; not calling it again. Tell the user if it matters and continue.`;
    }
    const sec = await resolveSecretsForCall(s);
    if ('error' in sec) return `MCP SERVER UNAVAILABLE — "${s.name}": ${sec.error}`;
    if (kind === 'tool' && isBlockedUserMcpTool(sec.url, tool.name)) {
      return JSON.stringify({
        ok: false,
        tool: name,
        reason: 'blocked_tool',
        message: BLOCKED_BRIGHTDATA_TOOL_REASON,
      });
    }
    const secrets = [sec.authValue, sec.url];
    const rawCallArgs = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const callArgs = stripNonNullableOptionalNulls(tool.inputSchema, rawCallArgs);
    // AGT-7: a bridged flow runs real automation — its arguments are checked
    // against the flow's own input schema BEFORE anything reaches the tool.
    if (kind === 'tool' && s.bridge) {
      const check = validateArgs(tool.inputSchema, callArgs);
      if (!check.ok) {
        return JSON.stringify({ ok: false, tool: name, reason: 'invalid_arguments', message: `NOT RUN: the arguments do not match the input of "${tool.name}" on ${s.name}: ${check.errors.join('; ')}. Fix them and call again.` });
      }
    }
    const t0 = Date.now();
    const telemetry = (ok: boolean, errorClass: string | null) => {
      try {
        recordLoopMetric({
          kind: LOOP_METRIC_KINDS.USER_MCP_CALL,
          sessionId: ctx.sessionId, runId: ctx.runId ?? undefined,
          value: Date.now() - t0, unit: 'ms',
          meta: { serverId: s.id, slug: s.slug, tool: tool.name, ok, errorClass, machine, readOnly: tool.readOnly },
        });
      } catch { /* never breaks the call */ }
    };
    const sse = entry.transport === 'sse';
    const perCallClose = sse || isLocal(s);
    const elicitationHandler = buildElicitationHandler(s.name, machine, ctx);
    activeElicitation.set(s.id, elicitationHandler);
    const delegatedElicitation: McpElicitationHandler = async (req) => {
      const h = activeElicitation.get(s.id);
      return h ? h(req) : { action: 'decline' };
    };
    try {
      let conn: McpConnection;
      if (sse) {
        conn = await connectMcp({ url: sec.url, transport: 'sse', headers: headersFor(s, sec) }, { timeoutMs: probeTimeoutMs(), onElicitation: elicitationHandler });
      } else if (isLocal(s)) {
        // STDIO (owner gap audit #12): a LOCAL server — a FRESH connection per
        // call (the child lives only for this call; no shared long-lived pool,
        // so a crashed server can never poison later calls).
        conn = await connectMcp(mcpTargetFor(s, sec), { timeoutMs: probeTimeoutMs(), onElicitation: elicitationHandler });
      } else {
        let p = conns.get(s.id);
        if (!p) {
          // A REST bridge (AGT-7) carries its own target; an HTTP server reuses the transport its last probe detected.
          const target = mcpTargetFor(s, sec);
          if (!target.rest && entry.transport !== 'rest') target.transport = entry.transport;
          p = connectMcp(target, { timeoutMs: probeTimeoutMs(), onElicitation: delegatedElicitation });
          conns.set(s.id, p);
          p.catch(() => conns.delete(s.id));
        }
        conn = await p;
      }

      if (kind !== 'tool') {
        try {
          let metaBody = '';
          if (kind === 'list_resources') {
            const listed = conn.listResources ? await conn.listResources({ timeoutMs: callTimeoutMs() }) : { resources: [], truncated: false };
            metaBody = JSON.stringify(listed, null, 1);
          } else if (kind === 'read_resource') {
            const uri = String(callArgs.uri ?? '').trim();
            if (!uri) return JSON.stringify({ ok: false, tool: name, reason: 'invalid_arguments', message: 'read_resource requires a non-empty uri.' });
            if (!conn.readResource) return `MCP server "${s.name}" does not support reading resources.`;
            const readRes = await conn.readResource(uri, { timeoutMs: callTimeoutMs() });
            const uiApps = extractMcpAppUiFromContents(readRes.contents, s.name);
            const uiNotes = emitUiApps(uiApps, ctx);
            const nonUiText = readRes.contents
              .filter((c) => !uiApps.some((a) => a.uri === c.uri))
              .map((c) => (typeof c.text === 'string' ? `[resource ${c.uri}]\n${c.text}` : `[resource ${c.uri} ${c.mimeType ?? ''} — binary]`))
              .join('\n\n');
            metaBody = [...uiNotes, nonUiText].filter(Boolean).join('\n\n') || '(resource had no readable content)';
          } else if (kind === 'list_prompts') {
            const listed = conn.listPrompts ? await conn.listPrompts({ timeoutMs: callTimeoutMs() }) : { prompts: [], truncated: false };
            metaBody = JSON.stringify(listed, null, 1);
          } else if (kind === 'get_prompt') {
            const promptName = String(callArgs.name ?? '').trim();
            if (!promptName) return JSON.stringify({ ok: false, tool: name, reason: 'invalid_arguments', message: 'get_prompt requires a non-empty name.' });
            if (!conn.getPrompt) return `MCP server "${s.name}" does not support prompts.`;
            const rawArgs = callArgs.arguments && typeof callArgs.arguments === 'object' && !Array.isArray(callArgs.arguments)
              ? Object.fromEntries(Object.entries(callArgs.arguments as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
              : undefined;
            const rendered = await conn.getPrompt(promptName, rawArgs, { timeoutMs: callTimeoutMs() });
            metaBody = JSON.stringify(rendered, null, 1);
          }
          runFailures.delete(s.id);
          void recordCallOutcome(s, true);
          telemetry(true, null);
          return frameUntrustedMcpOutput(scrubSecrets(metaBody, secrets), { serverName: s.name, toolName: tool.name, kind: 'result' });
        } finally {
          if (perCallClose) await conn.close().catch(() => { /* best-effort */ });
        }
      }

      let result;
      let uiNotes: string[] = [];
      try {
        result = await conn.callTool(tool.name, callArgs, { timeoutMs: callTimeoutMs() });
        if (!result.isError && ctx.emit) {
          const embeddedResources: McpResourceContent[] = [];
          for (const c of Array.isArray(result.content) ? result.content : []) {
            if (c?.type === 'resource' && c.resource && typeof c.resource.uri === 'string') {
              embeddedResources.push(c.resource as McpResourceContent);
            }
          }
          const uiApps: McpAppUiResource[] = extractMcpAppUiFromContents(embeddedResources, `${s.name} · ${tool.name}`);
          const metaUiUri = typeof (result._meta as any)?.ui?.resourceUri === 'string'
            ? String((result._meta as any).ui.resourceUri)
            : typeof (result._meta as any)?.['ui/resourceUri'] === 'string'
              ? String((result._meta as any)['ui/resourceUri'])
              : null;
          if (metaUiUri && metaUiUri.startsWith('ui://') && !uiApps.some((a) => a.uri === metaUiUri) && conn.readResource) {
            try {
              const uiRes = await conn.readResource(metaUiUri, { timeoutMs: Math.min(callTimeoutMs(), 15_000) });
              uiApps.push(...extractMcpAppUiFromContents(uiRes.contents, `${s.name} · ${tool.name}`));
            } catch { /* best-effort: keep text tool output */ }
          }
          if (uiApps.length) uiNotes = emitUiApps(uiApps, ctx);
        }
      } finally {
        if (perCallClose) await conn.close().catch(() => { /* best-effort */ });
      }
      runFailures.delete(s.id);
      // The server answered: transport-healthy whatever the tool said.
      void recordCallOutcome(s, true);
      const filteredResult = uiNotes.length && Array.isArray(result.content)
        ? {
            ...result,
            content: result.content.filter((c) => !(c?.type === 'resource' && typeof c?.resource?.uri === 'string' && c.resource.uri.startsWith('ui://'))),
          }
        : result;
      const formattedBody = formatCallContent(filteredResult);
      const combinedBody = uiNotes.length
        ? [formattedBody === '(the tool returned no content)' ? '' : formattedBody, ...uiNotes].filter(Boolean).join('\n\n')
        : formattedBody;
      const body = scrubSecrets(combinedBody, secrets);
      const softErr = !result.isError ? detectSoftToolError(body) : null;
      if (result.isError || softErr?.isSoftError) {
        telemetry(false, 'tool_error');
        return frameUntrustedMcpOutput(body, { serverName: s.name, toolName: tool.name, kind: 'tool_error' });
      }
      telemetry(true, null);
      return frameUntrustedMcpOutput(body, { serverName: s.name, toolName: tool.name, kind: 'result' });
    } catch (err) {
      const e = err instanceof McpClientError ? err : toMcpClientError(err);
      conns.delete(s.id);
      // A JSON-RPC error on tools/call (unknown tool, invalid params) is the server ANSWERING — not a health failure.
      if (e.kind === 'rpc') {
        void recordCallOutcome(s, true);
        telemetry(false, 'rpc');
        return frameUntrustedMcpOutput(scrubSecrets(e.message, secrets), { serverName: s.name, toolName: tool.name, kind: 'rpc_error' });
      }
      runFailures.set(s.id, (runFailures.get(s.id) ?? 0) + 1);
      void recordCallOutcome(s, false, scrubSecrets(e.message, secrets), e.kind as McpErrorClassLite);
      telemetry(false, e.kind);
      return `MCP SERVER UNAVAILABLE — "${s.name}" did not answer ${tool.name}: ${scrubSecrets(e.message, secrets)}. Do not retry this turn; tell the user if it matters and continue.`;
    } finally {
      activeElicitation.delete(s.id);
    }
  }

  const machine = opts.machine;
  return {
    schemas,
    names: new Set(map.keys()),
    doctrine: buildUserMcpDoctrine(doctrine, { machine, groupsHint: opts.groupsHint !== false }),
    statusLines,
    serverHints: [...new Set(hints.filter((h) => h.length >= 3))],
    offeredServers,
    toolCount: schemas.length,
    isReadOnly: (name: string) => { const e = map.get(name); return e ? e.tool.readOnly : undefined; },
    execute,
  };
}
