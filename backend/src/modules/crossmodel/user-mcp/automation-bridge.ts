/**
 * AGT-7 — the SELF-HOSTED AUTOMATION BRIDGE (docs/AUTOMATION_BRIDGE.md).
 *
 * Zapier is a hosted route to breadth. A sovereign instance's route is the
 * automation tool the operator ALREADY runs on their own network — n8n,
 * Node-RED, Activepieces. A bridge is a user-MCP server of a special kind:
 * Digby lists the tool's flows, offers each one to the model as a tool
 * (`mcp_<server>_<flow>`), validates the arguments against the flow's own
 * schema before it calls, and every call goes through the same gates as any
 * MCP tool (the URL guard, the machine-run write gate, SUP-1 `mcp_write`).
 * Digby ships NO container image for any of these tools; it only talks to the
 * one the operator runs.
 *
 * One adapter per tool, two strategies:
 *
 *   mcp  — the tool serves MCP itself. n8n: the MCP Server Trigger node
 *          (`<base>/mcp/<path>`; each "Call n8n Workflow Tool" attached to it
 *          is one tool, its name, description and inputs set in n8n) or the
 *          instance-level MCP server (`<base>/mcp-server/http`). Digby's own
 *          MCP client does the rest (mcp-client.ts).
 *   rest — the tool has no MCP server; Digby reads its flows over the admin
 *          API and calls each flow's HTTP endpoint. Node-RED: GET /flows
 *          (`Node-RED-API-Version: v2`) lists the "http in" nodes under a path
 *          prefix (default /digby/); a POST to the node's URL runs the flow.
 *          connectRestBridge() presents the SAME McpConnection surface, so the
 *          probe, the health sweep and the run executor need no special case.
 *
 * READ-ONLY IS DECLARED, NEVER GUESSED. A plain user-MCP tool counts as
 * read-only by its annotation or, failing that, a read-verb name. A bridged
 * flow runs arbitrary automation, so it is read-only ONLY when the flow says
 * so — the MCP `readOnlyHint` annotation, or the tag `[read-only]` in its
 * description (n8n tool description, Node-RED node description). Everything
 * else is a write: SUP-1 categorizes it `mcp_write` and unattended runs do not
 * see it unless the user allowed changes on scheduled runs.
 */

import { guardedHttpRequest, McpClientError, type McpCallResult, type McpConnection, type McpToolDef } from './mcp-client';
import { toCachedTool, type CachedMcpTool } from './user-mcp-tools';

export type AutomationProviderId = 'n8n' | 'node_red' | 'activepieces';
export type BridgeStrategy = 'mcp' | 'rest';

export interface AutomationProvider {
  id: AutomationProviderId;
  name: string;
  strategy: BridgeStrategy;
  /** How this bridge signs in (bearer token or MCP OAuth 2.1). */
  authKind?: 'bearer' | 'oauth';
  /** false = designed and documented, not wired yet (`unsupportedReason` says why). */
  supported: boolean;
  unsupportedReason?: string;
  description: string;
  docsUrl: string;
  /** The URL the user types: the tool's own address. */
  baseUrlHint: string;
  /** The optional second field. */
  pathField?: { label: string; hint: string };
  tokenLabel: string;
  tokenHelp: string;
  /** How a flow declares itself read-only on this tool. */
  readOnlyConvention: string;
  verifiedAt: string;
}

export const AUTOMATION_PROVIDERS: readonly AutomationProvider[] = Object.freeze([
  {
    id: 'n8n', name: 'n8n', strategy: 'mcp', authKind: 'bearer', supported: true,
    description: 'Run the workflows you expose through an n8n MCP Server Trigger (one tool per workflow), or n8n\'s instance-level MCP server.',
    docsUrl: 'https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger/',
    baseUrlHint: 'https://n8n.example.com',
    pathField: { label: 'MCP path', hint: 'The path of the MCP Server Trigger\'s Production URL (the part after /mcp/). Leave empty to use n8n\'s instance-level MCP server (/mcp-server/http).' },
    tokenLabel: 'Bearer token set on the MCP Server Trigger (or the instance-level MCP access token)',
    tokenHelp: 'In n8n: MCP Server Trigger → Authentication → Bearer Auth, or Settings → Instance-level MCP → API key.',
    readOnlyConvention: 'Put [read-only] in the tool\'s description in n8n (or send the MCP readOnlyHint annotation).',
    verifiedAt: '2026-11-20',
  },
  {
    id: 'node_red', name: 'Node-RED', strategy: 'rest', authKind: 'bearer', supported: true,
    description: 'Run Node-RED flows that start with an HTTP In node under a path prefix (default /digby/).',
    docsUrl: 'https://nodered.org/docs/api/admin/methods/get/flows/',
    baseUrlHint: 'https://nodered.example.com:1880',
    pathField: { label: 'Path prefix', hint: 'Only HTTP In nodes whose URL starts with this prefix become tools. Default: /digby/' },
    tokenLabel: 'Admin API bearer token',
    tokenHelp: 'A token from adminAuth (POST /auth/token, or a static token from adminAuth.tokens in settings.js).',
    readOnlyConvention: 'Put [read-only] in the HTTP In node\'s description.',
    verifiedAt: '2026-11-20',
  },
  {
    id: 'activepieces', name: 'Activepieces', strategy: 'mcp', authKind: 'oauth', supported: true,
    description: 'Flows that start with the MCP Tool trigger, served by your Activepieces instance and connected via MCP OAuth 2.1.',
    docsUrl: 'https://www.activepieces.com/docs/mcp/overview',
    baseUrlHint: 'https://activepieces.example.com',
    pathField: { label: 'MCP path', hint: 'Optional path to your Activepieces MCP endpoint (defaults to /mcp if omitted).' },
    tokenLabel: 'MCP OAuth 2.1 sign-in',
    tokenHelp: 'Connects via OAuth 2.1 + PKCE on your Activepieces sign-in page — no static token required.',
    readOnlyConvention: 'MCP readOnlyHint annotation, or [read-only] in the flow\'s tool description.',
    verifiedAt: '2026-11-20',
  },
]);

export function automationProvider(id: unknown): AutomationProvider | null {
  return AUTOMATION_PROVIDERS.find((p) => p.id === id) ?? null;
}

export const NODE_RED_DEFAULT_PREFIX = '/digby/';

/** Trim, drop the trailing slashes; '' when empty. */
function cleanBase(raw: string): string {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

/**
 * The URL Digby connects to for a bridge: the MCP endpoint (mcp strategy) or
 * the admin API root (rest). Shape only — the URL guard runs on the result.
 */
export function resolveBridgeEndpoint(provider: AutomationProviderId, baseUrl: string, path?: string | null): string {
  const base = cleanBase(baseUrl);
  if (!base) throw new Error('Enter the address of your automation tool.');
  if (provider === 'n8n') {
    let pathname = '';
    try { pathname = new URL(base).pathname; } catch { throw new Error('That is not a valid URL.'); }
    // The user pasted the full MCP URL: use it as it is.
    if (/\/mcp-server\/http$/.test(pathname) || /\/mcp(?:-test)?\/[^/]+/.test(pathname)) return base;
    const p = String(path ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!p) return `${base}/mcp-server/http`;
    if (/^(?:mcp|mcp-test)\//.test(p) || p === 'mcp-server/http') return `${base}/${p}`;
    if (!/^[A-Za-z0-9._~:@!$&'()*+,;=%/-]+$/.test(p)) throw new Error('The MCP path may only contain URL path characters.');
    return `${base}/mcp/${p}`;
  }
  if (provider === 'activepieces') {
    let pathname = '';
    try { pathname = new URL(base).pathname; } catch { throw new Error('That is not a valid URL.'); }
    if (/\/mcp(?:\/|$)/.test(pathname)) return base;
    const p = String(path ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!p) return `${base}/mcp`;
    if (!/^[A-Za-z0-9._~:@!$&'()*+,;=%/-]+$/.test(p)) throw new Error('The MCP path may only contain URL path characters.');
    if (/^(?:mcp|api)\//.test(p) || p === 'mcp') return `${base}/${p}`;
    return `${base}/mcp/${p}`;
  }
  // rest (Node-RED): the admin API root itself.
  try { new URL(base); } catch { throw new Error('That is not a valid URL.'); }
  return base;
}

/** Node-RED path prefix: leading and trailing slash, URL path characters only. */
export function normalizeNodeRedPrefix(raw: string | null | undefined): string {
  let p = String(raw ?? '').trim();
  if (!p) return NODE_RED_DEFAULT_PREFIX;
  if (!/^[A-Za-z0-9._~/-]+$/.test(p)) throw new Error('The path prefix may only contain letters, digits and / . _ ~ -');
  if (!p.startsWith('/')) p = `/${p}`;
  if (!p.endsWith('/')) p = `${p}/`;
  return p.slice(0, 120);
}

// ── Read-only by declaration ─────────────────────────────────────────────────

export const READ_ONLY_TAG_RE = /\[\s*read[\s_-]?only\s*\]/i;

/**
 * A bridged flow → the cached tool shape, with read-only DECLARED only
 * (annotation or the [read-only] tag) — the read-verb name inference that
 * plain MCP tools get is OFF for bridges.
 */
export function bridgeCachedTool(t: McpToolDef): CachedMcpTool {
  const base = toCachedTool(t);
  const ann = t.annotations ?? {};
  const destructive = ann.destructiveHint === true;
  const byAnnotation = ann.readOnlyHint === true && !destructive;
  const byTag = !byAnnotation && !destructive && READ_ONLY_TAG_RE.test(String(t.description ?? ''));
  const { readOnlySource: _drop, ...rest } = base;
  return {
    ...rest,
    readOnly: byAnnotation || byTag,
    ...(byAnnotation ? { readOnlySource: 'annotation' as const } : byTag ? { readOnlySource: 'declared' as const } : {}),
  };
}

// ── Node-RED (rest) ──────────────────────────────────────────────────────────

export interface NodeRedRoute { tool: McpToolDef; method: 'get' | 'post' | 'put' | 'patch' | 'delete'; url: string }

interface RedNode { id?: unknown; type?: unknown; z?: unknown; name?: unknown; url?: unknown; method?: unknown; info?: unknown; d?: unknown; label?: unknown; disabled?: unknown }

function toolSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'flow';
}

/** A ```json fenced block in a node description that is an object schema → the flow's input schema. */
export function schemaFromInfo(info: string): Record<string, unknown> | null {
  const m = String(info ?? '').match(/```(?:json|json-schema)\s*\n([\s\S]*?)```/i);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.type === 'object' || parsed.properties)) return { type: 'object', ...parsed };
  } catch { /* not JSON — no schema */ }
  return null;
}

function plainText(md: string): string {
  return String(md ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * The flows → tools: every enabled "http in" node (in an enabled tab) whose URL
 * starts with the prefix. Route parameters (`/digby/:id`) are skipped — the
 * flow's arguments travel in the body (POST/PUT/PATCH) or the query (GET).
 */
export function nodeRedFlowsToTools(flowsDoc: unknown, opts: { prefix: string }): NodeRedRoute[] {
  const list: RedNode[] = Array.isArray(flowsDoc)
    ? flowsDoc as RedNode[]
    : flowsDoc && typeof flowsDoc === 'object' && Array.isArray((flowsDoc as any).flows) ? (flowsDoc as any).flows : [];
  const tabs = new Map<string, { label: string; disabled: boolean }>();
  for (const n of list) {
    if (n && n.type === 'tab' && typeof n.id === 'string') tabs.set(n.id, { label: typeof n.label === 'string' ? n.label : '', disabled: n.disabled === true });
  }
  const prefix = opts.prefix;
  const used = new Set<string>();
  const out: NodeRedRoute[] = [];
  for (const n of list) {
    if (!n || n.type !== 'http in' || n.d === true) continue;
    const url = typeof n.url === 'string' ? (n.url.startsWith('/') ? n.url : `/${n.url}`) : '';
    if (!url.startsWith(prefix) || url.includes('/:') || url.includes('*')) continue;
    const tab = typeof n.z === 'string' ? tabs.get(n.z) : undefined;
    if (tab?.disabled) continue;
    const method = String(n.method ?? 'get').toLowerCase();
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
    const label = typeof n.name === 'string' && n.name.trim() ? n.name.trim() : url.slice(prefix.length);
    let name = toolSlug(label);
    for (let i = 2; used.has(name); i++) name = `${toolSlug(label).slice(0, 56)}_${i}`;
    used.add(name);
    const info = typeof n.info === 'string' ? n.info : '';
    const described = plainText(info);
    const description = (described || `Node-RED flow${tab?.label ? ` "${tab.label}"` : ''}: ${method.toUpperCase()} ${url}`).slice(0, 1_000);
    const schema = schemaFromInfo(info) ?? { type: 'object', properties: {}, additionalProperties: true };
    out.push({
      tool: { name, title: label.slice(0, 120), description, inputSchema: schema },
      method: method as NodeRedRoute['method'],
      url,
    });
    if (out.length >= 200) break;
  }
  return out;
}

function statusError(status: number, what: string): McpClientError {
  if (status === 401 || status === 403) return new McpClientError('auth', `HTTP ${status} — ${what} rejected the credentials (check the admin token)`, status);
  if (status === 404) return new McpClientError('not_found', `HTTP 404 — ${what} was not found at that address`, status);
  return new McpClientError('http', `HTTP ${status} from ${what}`, status);
}

function joinPath(root: string, url: string): string {
  const r = String(root || '/').replace(/\/+$/, '');
  return `${r}${url.startsWith('/') ? url : `/${url}`}`;
}

/**
 * The Node-RED adapter as an MCP-shaped connection: listTools() reads the
 * flows, callTool() runs one. Every request goes through guardedHttpRequest
 * (URL guard + DNS re-check + no redirects).
 */
export async function connectRestBridge(target: { provider: string; baseUrl: string; headers: Record<string, string>; prefix?: string | null }, opts: { timeoutMs: number }): Promise<McpConnection> {
  if (target.provider !== 'node_red') throw new McpClientError('protocol', `the ${target.provider} bridge does not use the REST strategy`);
  const base = cleanBase(target.baseUrl);
  const prefix = normalizeNodeRedPrefix(target.prefix ?? null);
  const headers = { ...target.headers, 'Node-RED-API-Version': 'v2' };
  const settings = await guardedHttpRequest(`${base}/settings`, { headers, timeoutMs: opts.timeoutMs, maxBytes: 512 * 1024 });
  if (settings.status >= 400) throw statusError(settings.status, 'the Node-RED admin API');
  let parsed: any = null;
  try { parsed = JSON.parse(settings.text); } catch { /* checked below */ }
  if (!parsed || typeof parsed !== 'object' || !('httpNodeRoot' in parsed || 'version' in parsed)) {
    throw new McpClientError('protocol', 'that address did not answer like the Node-RED admin API (GET /settings)');
  }
  const httpNodeRoot = typeof parsed.httpNodeRoot === 'string' ? parsed.httpNodeRoot : '/';
  const origin = new URL(base).origin;
  let routes: NodeRedRoute[] | null = null;

  const loadRoutes = async (timeoutMs: number): Promise<NodeRedRoute[]> => {
    const res = await guardedHttpRequest(`${base}/flows`, { headers, timeoutMs, maxBytes: 8 * 1024 * 1024 });
    if (res.status >= 400) throw statusError(res.status, 'the Node-RED admin API');
    let doc: unknown;
    try { doc = JSON.parse(res.text); } catch { throw new McpClientError('protocol', 'GET /flows did not answer JSON'); }
    routes = nodeRedFlowsToTools(doc, { prefix });
    return routes;
  };

  return {
    info: {
      transport: 'rest',
      protocolVersion: 'node-red-admin-v2',
      serverName: 'Node-RED',
      serverVersion: typeof parsed.version === 'string' ? parsed.version.slice(0, 40) : null,
      instructions: null,
      hasTools: true,
    },
    async listTools(o) {
      const list = await loadRoutes(o?.timeoutMs ?? opts.timeoutMs);
      return { tools: list.map((r) => r.tool), truncated: list.length >= 200 };
    },
    async callTool(name, args, o): Promise<McpCallResult> {
      const timeoutMs = o?.timeoutMs ?? opts.timeoutMs;
      const list = routes ?? await loadRoutes(timeoutMs);
      const route = list.find((r) => r.tool.name === name);
      if (!route) throw new McpClientError('rpc', `no Node-RED flow named ${name} under ${prefix} (it was renamed, disabled or removed)`, undefined, { rpcCode: -32602 });
      let url = `${origin}${joinPath(httpNodeRoot, route.url)}`;
      let flowOrigin = '';
      try { flowOrigin = new URL(url).origin; } catch { /* refused below */ }
      if (flowOrigin !== origin) {
        throw new McpClientError('protocol', `the Node-RED flow ${name} resolves outside ${origin} (check httpNodeRoot) — refused`);
      }
      const isGet = route.method === 'get';
      if (isGet) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(args ?? {})) {
          if (v === undefined || v === null) continue;
          qs.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
        }
        const q = qs.toString();
        if (q) url += `?${q}`;
      }
      const method = route.method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      const res = await guardedHttpRequest(url, { method, headers: { ...target.headers }, ...(isGet ? {} : { json: args ?? {} }), timeoutMs, maxBytes: 2 * 1024 * 1024 });
      let text = res.text;
      if (/json/i.test(res.contentType)) {
        try { text = JSON.stringify(JSON.parse(res.text), null, 2); } catch { /* keep the raw body */ }
      }
      if (res.status >= 400) return { isError: true, content: [{ type: 'text', text: `HTTP ${res.status} from the flow${text ? `: ${text.slice(0, 2_000)}` : ''}` }] };
      return { content: [{ type: 'text', text: text || `(the flow answered HTTP ${res.status} with an empty body)` }] };
    },
    async close() { /* stateless */ },
  };
}
