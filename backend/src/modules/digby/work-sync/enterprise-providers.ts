/**
 * Enterprise SaaS Work-Sync Adapters (SOTA Phase 5C):
 *   - Jira Cloud (REST v3 JQL incremental sync + project/issue-security ACLs)
 *   - Confluence Cloud (REST v2 page sync + space/page/ancestor-restriction ACLs)
 *   - Notion (REST v1 search sorted by last_edited_time + workspace/collaborator ACLs)
 *   - Linear (GraphQL issues ordered by updatedAt + team/org/assignee ACLs)
 *
 * Security invariants:
 *   - Every outbound request validates the target origin via `assertUserMcpUrl`
 *     (HTTPS only, public IPs only, DNS pinned via `guardedLookup`, zero redirects).
 *   - Stored API tokens live encrypted at rest via `encryptSecret` / `tryDecrypt`
 *     inside `ContextStoreEntry` (`[userId, 'work-sync-cred', provider]`).
 *   - Every adapter produces normalized `EnterprisePermissionGrant[]` consumed
 *     by `principalsFromEnterprisePermissions()` in `acl.ts` — fail-closed,
 *     provider-scoped, zero cross-provider email matching.
 *   - Body overflow (> MAX_JSON_BYTES), malformed JSON, and Linear GraphQL
 *     errors all throw `ProviderHttpError` so `sync-engine` backs off instead
 *     of treating an error payload as an empty page (`sweepUnseen` protection).
 */

import https from 'https';
import { assertUserMcpUrl, guardedLookup } from '../user-mcp/url-guard';
import { ProviderHttpError } from './errors';
import type {
  NormalizedItem,
  ProviderAdapter,
  SourceRef,
} from './providers';
import type { EnterpriseIdentity, EnterprisePermissionGrant } from './acl';
import type { EnterpriseTokenProvider } from './work-sync-config';

function encodeCursor(c: Record<string, string | null | undefined>): string {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) if (typeof v === 'string' && v) out[k] = v;
  return JSON.stringify(out);
}
function decodeCursor(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, string>) : {};
  } catch {
    return {};
  }
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const VALID_JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,31}$/;
const VALID_CONFLUENCE_SPACE_KEY_RE = /^[A-Za-z0-9~_.-]{1,128}$/;

export type EnterpriseFetchFn = (
  url: string,
  opts: { method?: 'GET' | 'POST'; headers: Record<string, string>; body?: string; timeoutMs?: number },
) => Promise<{ status: number; body: string }>;

function defaultEnterpriseFetch(
  rawUrl: string,
  opts: { method?: 'GET' | 'POST'; headers: Record<string, string>; body?: string; timeoutMs?: number },
): Promise<{ status: number; body: string }> {
  const parsed = assertUserMcpUrl(rawUrl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method ?? 'GET',
        lookup: guardedLookup as any,
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Digby-WorkSync/1.0',
          ...opts.headers,
          ...(opts.body ? { 'Content-Length': String(Buffer.byteLength(opts.body, 'utf8')) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_JSON_BYTES) {
            res.destroy();
            finishErr(new ProviderHttpError(413, `Response from ${parsed.hostname} exceeded ${MAX_JSON_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (err) => finishErr(err));
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Work-sync request timed out after ${timeoutMs} ms`));
    });
    req.on('error', (err) => finishErr(err));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

let fetchImpl: EnterpriseFetchFn = defaultEnterpriseFetch;

/** Tests only: inject a deterministic HTTP transport stub. */
export function __setEnterpriseFetchForTests(fn: EnterpriseFetchFn | null): void {
  fetchImpl = fn ?? defaultEnterpriseFetch;
}

async function fetchJson(
  url: string,
  opts: { method?: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
): Promise<any> {
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const res = await fetchImpl(url, {
    method: opts.method ?? 'GET',
    headers: {
      ...(bodyStr !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: bodyStr,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new ProviderHttpError(res.status, `HTTP ${res.status} from ${new URL(url).hostname}`);
  }
  if (!res.body || !res.body.trim()) return {};
  try {
    return JSON.parse(res.body);
  } catch {
    throw new ProviderHttpError(502, `Invalid JSON response from ${new URL(url).hostname}`);
  }
}

async function fetchLinearGraphql(token: string, body: { query: string; variables?: Record<string, unknown> }): Promise<any> {
  const data = await fetchJson(LINEAR_API, {
    method: 'POST',
    headers: { Authorization: token },
    body,
  });
  if (Array.isArray(data?.errors) && data.errors.length > 0) {
    const firstMsg = String(data.errors[0]?.message ?? 'GraphQL error').slice(0, 160);
    const isAuth = /auth|unauthenticated|forbidden|invalid token/i.test(firstMsg);
    throw new ProviderHttpError(isAuth ? 401 : 502, `Linear GraphQL error: ${firstMsg}`);
  }
  return data;
}

function toDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t) : null;
}

export function safeEnterpriseOrigin(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  const u = assertUserMcpUrl(s);
  return `${u.protocol}//${u.host}`;
}

function originHost(baseUrl: string): string {
  return new URL(baseUrl).host.toLowerCase();
}

/** Origin-scoped tenant/scope key (`host!key`) legal under `acl.ts` `ID_RE` so two Atlassian sites never collide. */
export function originScopeKey(baseUrl: string, key: string): string {
  return `${originHost(baseUrl)}!${key.trim()}`;
}

export function safeJiraProjectKey(raw: unknown): string {
  const key = String(raw ?? '').trim().toUpperCase();
  if (!VALID_JIRA_PROJECT_KEY_RE.test(key)) {
    throw new Error('Jira projectKey must be 1–32 uppercase letters, digits, or underscores starting with a letter.');
  }
  return key;
}

function assertValidJiraProjectKey(raw: unknown): string {
  return safeJiraProjectKey(raw);
}

function assertValidConfluenceSpaceKey(raw: unknown): string {
  const key = String(raw ?? '').trim();
  if (!VALID_CONFLUENCE_SPACE_KEY_RE.test(key)) {
    throw new Error('Confluence spaceKey is invalid.');
  }
  return key;
}

/** Extract plain text from Atlassian Document Format (ADF) JSON nodes recursively. */
export function adfToText(node: unknown): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfToText).filter(Boolean).join('\n');
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (Array.isArray(obj.content)) return obj.content.map(adfToText).filter(Boolean).join(obj.type === 'paragraph' ? '' : '\n');
  }
  return '';
}

/** Strip Confluence XHTML storage tags cleanly into readable plain text. */
export function stripHtmlToText(html: string): string {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(?:p|div|h[1-6]|li|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function atlassianAuthHeader(token: string): Record<string, string> {
  // Accept either `email:apiToken` (Basic auth) or raw OAuth Bearer token.
  if (token.includes(':') && !token.startsWith('eyJ')) {
    return { Authorization: `Basic ${Buffer.from(token, 'utf8').toString('base64')}` };
  }
  return { Authorization: `Bearer ${token}` };
}

function previewToken(token: string): string {
  const s = token.trim();
  const tail = s.length >= 4 ? s.slice(-4) : '••••';
  return `••••${tail}`;
}

// ── Encrypted Credential Store for Enterprise SaaS Connectors ────────────────

export interface EnterpriseConnectorMeta {
  provider: EnterpriseTokenProvider;
  connected: boolean;
  baseUrl: string | null;
  account: string | null;
  preview: string | null;
  updatedAt: string | null;
}

interface StoredEnterpriseCred {
  enc: string;
  baseUrl?: string | null;
  account?: string | null;
  preview?: string | null;
  updatedAt: string;
}

export async function saveEnterpriseConnectorToken(
  userId: string,
  provider: EnterpriseTokenProvider,
  token: string,
  meta?: { baseUrl?: string | null; account?: string | null },
): Promise<EnterpriseConnectorMeta> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error('API token is required.');
  const normalizedBaseUrl = meta?.baseUrl ? safeEnterpriseOrigin(meta.baseUrl) : null;
  const { encryptSecret } = await import('../user-mcp/user-mcp.store');
  const { storePut } = await import('../memory/context-store');
  const updatedAt = new Date().toISOString();
  const preview = previewToken(trimmed);
  const enc = encryptSecret(trimmed);
  const account = typeof meta?.account === 'string' && meta.account.trim() ? meta.account.trim().slice(0, 160) : null;
  await storePut([userId, 'work-sync-cred', provider], 'token', {
    enc,
    baseUrl: normalizedBaseUrl,
    account,
    preview,
    updatedAt,
  });
  return { provider, connected: true, baseUrl: normalizedBaseUrl, account, preview, updatedAt };
}

export async function loadEnterpriseConnectorToken(
  userId: string,
  provider: EnterpriseTokenProvider,
): Promise<string | null> {
  const { tryDecrypt } = await import('../user-mcp/user-mcp.store');
  const { storeGet } = await import('../memory/context-store');
  const row = await storeGet<StoredEnterpriseCred>([userId, 'work-sync-cred', provider], 'token');
  if (!row?.enc) return null;
  return tryDecrypt(row.enc);
}

export async function loadEnterpriseConnectorMeta(
  userId: string,
  provider: EnterpriseTokenProvider,
): Promise<EnterpriseConnectorMeta> {
  const { tryDecrypt } = await import('../user-mcp/user-mcp.store');
  const { storeGet } = await import('../memory/context-store');
  const row = await storeGet<StoredEnterpriseCred>([userId, 'work-sync-cred', provider], 'token').catch(() => null);
  const usable = Boolean(row?.enc && tryDecrypt(row.enc) !== null);
  return {
    provider,
    connected: usable,
    baseUrl: usable && typeof row?.baseUrl === 'string' ? row.baseUrl : null,
    account: usable && typeof row?.account === 'string' ? row.account : null,
    preview: usable && typeof row?.preview === 'string' ? row.preview : null,
    updatedAt: usable && typeof row?.updatedAt === 'string' ? row.updatedAt : null,
  };
}

export async function deleteEnterpriseConnectorToken(
  userId: string,
  provider: EnterpriseTokenProvider,
): Promise<void> {
  const { storeDelete } = await import('../memory/context-store');
  await storeDelete([userId, 'work-sync-cred', provider], 'token');
}

export async function listEnterpriseConnectorMeta(
  userId: string,
): Promise<Record<EnterpriseTokenProvider, EnterpriseConnectorMeta>> {
  const [jira, confluence, notion, linear] = await Promise.all([
    loadEnterpriseConnectorMeta(userId, 'jira'),
    loadEnterpriseConnectorMeta(userId, 'confluence'),
    loadEnterpriseConnectorMeta(userId, 'notion'),
    loadEnterpriseConnectorMeta(userId, 'linear'),
  ]);
  return { jira, confluence, notion, linear };
}

// ── Live Identity Verification (ACL Principal Resolution) & Target Discovery ─

export interface VerifiedEnterpriseIdentity extends EnterpriseIdentity {
  displayName: string | null;
  baseUrl?: string | null;
}

/**
 * Verify a user's enterprise connector token directly with the upstream API and
 * return their verified identity + accessible project/space/workspace/team scopes
 * for fail-closed ACL principal matching (`principalsForEnterprise`).
 */
export async function verifyEnterpriseIdentity(
  provider: EnterpriseTokenProvider,
  token: string,
  baseUrlRaw?: string | null,
): Promise<VerifiedEnterpriseIdentity> {
  if (provider === 'jira') {
    const baseUrl = safeEnterpriseOrigin(baseUrlRaw);
    const headers = atlassianAuthHeader(token);
    const me = await fetchJson(`${baseUrl}/rest/api/3/myself`, { headers });
    const accountId = typeof me?.accountId === 'string' && me.accountId ? me.accountId : null;
    const emails = typeof me?.emailAddress === 'string' && me.emailAddress ? [me.emailAddress] : [];
    const displayName = typeof me?.displayName === 'string' ? me.displayName : emails[0] ?? null;
    const scopes: string[] = [];
    try {
      const projPage = await fetchJson(`${baseUrl}/rest/api/3/project/search?maxResults=50`, { headers });
      const values = Array.isArray(projPage?.values) ? projPage.values : [];
      for (const p of values) {
        if (typeof p?.key === 'string' && VALID_JIRA_PROJECT_KEY_RE.test(p.key.toUpperCase())) {
          const k = p.key.toUpperCase();
          scopes.push(originScopeKey(baseUrl, k));
        }
      }
    } catch { /* non-fatal: user retains direct accountId/email principals */ }
    if (!accountId && !emails.length) throw new ProviderHttpError(401, 'Jira token did not return a valid user profile.');
    return { accountId, emails, displayName, scopes, baseUrl };
  }

  if (provider === 'confluence') {
    const baseUrl = safeEnterpriseOrigin(baseUrlRaw);
    const headers = atlassianAuthHeader(token);
    const me = await fetchJson(`${baseUrl}/wiki/rest/api/user/current`, { headers });
    const accountId = typeof me?.accountId === 'string' && me.accountId ? me.accountId : null;
    const emails = typeof me?.email === 'string' && me.email ? [me.email] : [];
    const displayName = typeof me?.displayName === 'string' ? me.displayName : emails[0] ?? null;
    const scopes: string[] = [];
    try {
      const spPage = await fetchJson(`${baseUrl}/wiki/api/v2/spaces?limit=50`, { headers });
      const results = Array.isArray(spPage?.results) ? spPage.results : [];
      for (const sp of results) {
        if (typeof sp?.key === 'string' && sp.key.trim()) {
          scopes.push(originScopeKey(baseUrl, sp.key.trim()));
        }
      }
    } catch { /* non-fatal */ }
    if (!accountId && !emails.length) throw new ProviderHttpError(401, 'Confluence token did not return a valid user profile.');
    return { accountId, emails, displayName, scopes, baseUrl };
  }

  if (provider === 'notion') {
    const me = await fetchJson(`${NOTION_API}/users/me`, { headers: notionHeaders(token) });
    const accountId = typeof me?.id === 'string' && me.id ? me.id : null;
    const email = typeof me?.person?.email === 'string' && me.person.email
      ? me.person.email
      : typeof me?.bot?.owner?.user?.person?.email === 'string'
        ? me.bot.owner.user.person.email
        : null;
    const wsId = typeof me?.bot?.owner?.workspace_id === 'string'
      ? me.bot.owner.workspace_id
      : accountId;
    const displayName = typeof me?.bot?.workspace_name === 'string'
      ? me.bot.workspace_name
      : typeof me?.name === 'string'
        ? me.name
        : email;
    if (!accountId) throw new ProviderHttpError(401, 'Notion token did not return a valid user or integration identity.');
    return {
      accountId,
      emails: email ? [email] : [],
      displayName: displayName ?? null,
      scopes: wsId ? [wsId] : [],
    };
  }

  // Linear
  const data = await fetchLinearGraphql(token, {
    query: `{
      viewer {
        id email name
        teams(first: 50) { nodes { id } }
        organization { id name }
      }
    }`,
  });
  const viewer = data?.data?.viewer;
  const accountId = typeof viewer?.id === 'string' && viewer.id ? viewer.id : null;
  const emails = typeof viewer?.email === 'string' && viewer.email ? [viewer.email] : [];
  const groups = Array.isArray(viewer?.teams?.nodes)
    ? viewer.teams.nodes.map((t: any) => String(t?.id ?? '')).filter(Boolean)
    : [];
  const orgId = typeof viewer?.organization?.id === 'string' && viewer.organization.id ? viewer.organization.id : null;
  if (!accountId) throw new ProviderHttpError(401, 'Linear token did not return a valid viewer profile.');
  return {
    accountId,
    emails,
    displayName: typeof viewer?.name === 'string' ? viewer.name : emails[0] ?? null,
    groups,
    scopes: orgId ? [orgId] : [],
  };
}

export interface EnterpriseTargetOption {
  kind: 'jira_project' | 'confluence_space' | 'notion_workspace' | 'linear_org';
  id: string;
  name: string;
  webUrl: string | null;
  target: Record<string, string>;
}

/** Discover selectable targets (Jira projects, Confluence spaces, Notion workspace, Linear org). */
export async function listEnterpriseTargets(
  provider: EnterpriseTokenProvider,
  token: string,
  opts?: { baseUrl?: string | null; search?: string },
): Promise<EnterpriseTargetOption[]> {
  const search = String(opts?.search ?? '').trim().toLowerCase();
  if (provider === 'jira') {
    const baseUrl = safeEnterpriseOrigin(opts?.baseUrl);
    const qs = new URLSearchParams({ maxResults: '50', ...(search ? { query: search } : {}) });
    const data = await fetchJson(`${baseUrl}/rest/api/3/project/search?${qs.toString()}`, {
      headers: atlassianAuthHeader(token),
    });
    const values = Array.isArray(data?.values) ? data.values : [];
    return values
      .filter((p: any) => typeof p?.key === 'string' && VALID_JIRA_PROJECT_KEY_RE.test(p.key.toUpperCase()))
      .map((p: any) => {
        const key = String(p.key).toUpperCase();
        const label = typeof p.name === 'string' && p.name.trim() ? `${key} — ${p.name.trim()}` : key;
        return {
          kind: 'jira_project' as const,
          id: key,
          name: label,
          webUrl: `${baseUrl}/jira/software/projects/${encodeURIComponent(key)}`,
          target: { baseUrl, projectKey: key },
        };
      });
  }

  if (provider === 'confluence') {
    const baseUrl = safeEnterpriseOrigin(opts?.baseUrl);
    const data = await fetchJson(`${baseUrl}/wiki/api/v2/spaces?limit=50`, {
      headers: atlassianAuthHeader(token),
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    return results
      .filter((sp: any) => typeof sp?.key === 'string' && sp.key.trim())
      .filter((sp: any) => !search || `${sp.key} ${sp.name ?? ''}`.toLowerCase().includes(search))
      .map((sp: any) => {
        const spaceKey = String(sp.key).trim();
        const spaceId = String(sp.id ?? '');
        const label = typeof sp.name === 'string' && sp.name.trim() ? `${spaceKey} — ${sp.name.trim()}` : spaceKey;
        return {
          kind: 'confluence_space' as const,
          id: spaceKey,
          name: label,
          webUrl: `${baseUrl}/wiki/spaces/${encodeURIComponent(spaceKey)}`,
          target: { baseUrl, spaceKey, ...(spaceId ? { spaceId } : {}) },
        };
      });
  }

  if (provider === 'notion') {
    const me = await fetchJson(`${NOTION_API}/users/me`, { headers: notionHeaders(token) });
    const wsName = String(me?.bot?.workspace_name ?? me?.name ?? 'Notion Workspace');
    const wsId = String(me?.bot?.owner?.workspace_id ?? me?.id ?? 'notion');
    return [{
      kind: 'notion_workspace',
      id: wsId,
      name: wsName,
      webUrl: 'https://www.notion.so',
      target: { workspaceId: wsId, workspaceName: wsName },
    }];
  }

  // Linear
  const data = await fetchLinearGraphql(token, {
    query: '{ organization { id name urlKey } }',
  });
  const org = data?.data?.organization;
  if (!org?.id) return [];
  const orgId = String(org.id);
  const name = typeof org.name === 'string' && org.name.trim() ? org.name.trim() : 'Linear Workspace';
  const urlKey = typeof org.urlKey === 'string' ? org.urlKey : '';
  return [{
    kind: 'linear_org',
    id: orgId,
    name,
    webUrl: urlKey ? `https://linear.app/${encodeURIComponent(urlKey)}` : 'https://linear.app',
    target: { orgId, ...(urlKey ? { orgKey: urlKey } : {}) },
  }];
}

// ── 1. Jira Cloud Adapter (REST v3) ──────────────────────────────────────────

export const jiraAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const projectKey = assertValidJiraProjectKey(src.target.projectKey);
    const proj = await fetchJson(`${baseUrl}/rest/api/3/project/${encodeURIComponent(projectKey)}`, {
      headers: atlassianAuthHeader(token),
    });
    const key = assertValidJiraProjectKey(proj?.key || projectKey);
    return {
      target: { ...src.target, baseUrl, projectKey: key, projectId: String(proj?.id ?? '') },
      tenantKey: originScopeKey(baseUrl, key),
      name: typeof proj?.name === 'string' && proj.name.trim() ? `Jira · ${proj.name.trim()}` : `Jira · ${key}`,
    };
  },

  async crawlPage(token, src, cursorRaw) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const projectKey = assertValidJiraProjectKey(src.target.projectKey);
    const c = decodeCursor(cursorRaw);
    const nextPageToken = c.nextPageToken || undefined;
    const jql = `project = "${projectKey}" ORDER BY updated DESC`;
    const body: Record<string, unknown> = {
      jql,
      maxResults: 50,
      fields: ['summary', 'updated', 'status', 'assignee', 'reporter', 'security', 'project'],
      ...(nextPageToken ? { nextPageToken } : {}),
    };
    const data = await fetchJson(`${baseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: atlassianAuthHeader(token),
      body,
    });
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    let latestMs = Number(c.sinceMs || 0);
    const items: NormalizedItem[] = issues.map((iss: any) => {
      const updatedAt = toDate(iss?.fields?.updated);
      if (updatedAt && updatedAt.getTime() > latestMs) latestMs = updatedAt.getTime();
      const key = String(iss?.key || iss?.id);
      return {
        externalId: key,
        removed: false,
        isFolder: false,
        name: `${key}: ${String(iss?.fields?.summary ?? key)}`.slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: updatedAt,
        webUrl: `${baseUrl}/browse/${encodeURIComponent(key)}`,
        parentExternalId: null,
        contentHash: updatedAt ? updatedAt.toISOString() : null,
      };
    });
    const nextTok = typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null;
    return {
      items,
      cursor: encodeCursor({ nextPageToken: nextTok, sinceMs: String(latestMs || Date.now()) }),
      done: !nextTok,
    };
  },

  async deltaPage(token, src, cursorRaw) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const projectKey = assertValidJiraProjectKey(src.target.projectKey);
    const c = decodeCursor(cursorRaw);
    const sinceMs = Number(c.sinceMs || Date.now() - 3600_000);
    // Use relative minutes (`updated >= "-Nm"`) so Jira's per-user profile timezone
    // offset never misses or loops updates across UTC vs local timezones.
    const elapsedMins = Math.max(5, Math.min(43_200, Math.ceil((Date.now() - sinceMs) / 60_000) + 5));
    const data = await fetchJson(`${baseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: atlassianAuthHeader(token),
      body: {
        jql: `project = "${projectKey}" AND updated >= "-${elapsedMins}m" ORDER BY updated ASC`,
        maxResults: 50,
        fields: ['summary', 'updated', 'status', 'assignee', 'reporter', 'security', 'project'],
        ...(c.nextPageToken ? { nextPageToken: c.nextPageToken } : {}),
      },
    });
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    let latestMs = sinceMs;
    const items: NormalizedItem[] = [];
    for (const iss of issues) {
      const updatedAt = toDate(iss?.fields?.updated);
      if (updatedAt && updatedAt.getTime() <= sinceMs) continue;
      if (updatedAt && updatedAt.getTime() > latestMs) latestMs = updatedAt.getTime();
      const key = String(iss?.key || iss?.id);
      items.push({
        externalId: key,
        removed: false,
        isFolder: false,
        name: `${key}: ${String(iss?.fields?.summary ?? key)}`.slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: updatedAt,
        webUrl: `${baseUrl}/browse/${encodeURIComponent(key)}`,
        parentExternalId: null,
        contentHash: updatedAt ? updatedAt.toISOString() : null,
      });
    }
    const nextTok = typeof data?.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null;
    return {
      items,
      cursor: encodeCursor({ nextPageToken: nextTok, sinceMs: String(latestMs) }),
      done: !nextTok,
    };
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const projectKey = String(src.target.projectKey ?? '').trim().toUpperCase();
    const iss = await fetchJson(
      `${baseUrl}/rest/api/3/issue/${encodeURIComponent(externalId)}?fields=assignee,reporter,security,project`,
      { headers: atlassianAuthHeader(token) },
    );
    const grants: EnterprisePermissionGrant[] = [];
    const fields = iss?.fields ?? {};
    if (fields.assignee?.accountId || fields.assignee?.emailAddress) {
      grants.push({ type: 'user', id: fields.assignee.accountId, email: fields.assignee.emailAddress, role: 'write' });
    }
    if (fields.reporter?.accountId || fields.reporter?.emailAddress) {
      grants.push({ type: 'user', id: fields.reporter.accountId, email: fields.reporter.emailAddress, role: 'read' });
    }
    // Only grant project-wide scope when the issue carries NO issue-level security restriction (fail-closed!)
    if (!fields.security) {
      const pKey = String(fields.project?.key || projectKey).toUpperCase();
      if (pKey) grants.push({ type: 'scope', id: originScopeKey(baseUrl, pKey), role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, src, item, maxBytes) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const iss = await fetchJson(
      `${baseUrl}/rest/api/3/issue/${encodeURIComponent(item.externalId)}?fields=summary,description,status,priority,assignee,reporter,comment`,
      { headers: atlassianAuthHeader(token) },
    );
    const f = iss?.fields ?? {};
    const comments = Array.isArray(f.comment?.comments)
      ? f.comment.comments.slice(-20).map((cm: any) => `- ${cm?.author?.displayName || 'User'}: ${adfToText(cm?.body)}`).join('\n')
      : '';
    const md = [
      `# ${item.externalId}: ${String(f.summary ?? '')}`,
      `Status: ${f.status?.name ?? 'Unknown'} | Priority: ${f.priority?.name ?? 'None'}`,
      '',
      adfToText(f.description),
      comments ? `\n## Comments\n${comments}` : '',
    ].join('\n').trim();
    const bytes = Buffer.from(md, 'utf8').subarray(0, maxBytes);
    return { bytes, mimeType: 'text/markdown', name: `${item.externalId}.md` };
  },
};

// ── 2. Confluence Cloud Adapter (REST v2) ────────────────────────────────────

export const confluenceAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const spaceKey = assertValidConfluenceSpaceKey(src.target.spaceKey);
    const data = await fetchJson(`${baseUrl}/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}&limit=1`, {
      headers: atlassianAuthHeader(token),
    });
    const space = Array.isArray(data?.results) ? data.results[0] : null;
    const spaceId = String(space?.id ?? src.target.spaceId ?? '');
    if (!spaceId) throw new Error(`Confluence space "${spaceKey}" not found`);
    return {
      target: { ...src.target, baseUrl, spaceKey, spaceId },
      tenantKey: originScopeKey(baseUrl, spaceKey),
      name: typeof space?.name === 'string' && space.name.trim() ? `Confluence · ${space.name.trim()}` : `Confluence · ${spaceKey}`,
    };
  },

  async crawlPage(token, src, cursorRaw) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const spaceId = String(src.target.spaceId ?? '');
    const c = decodeCursor(cursorRaw);
    const nextUrl = c.nextPath
      ? `${baseUrl}${c.nextPath.startsWith('/') ? c.nextPath : `/${c.nextPath}`}`
      : `${baseUrl}/wiki/api/v2/spaces/${encodeURIComponent(spaceId)}/pages?limit=50&sort=-modified-date`;
    const data = await fetchJson(nextUrl, { headers: atlassianAuthHeader(token) });
    const pages = Array.isArray(data?.results) ? data.results : [];
    let latestMs = Number(c.sinceMs || 0);
    const items: NormalizedItem[] = pages.map((pg: any) => {
      const mod = toDate(pg?.version?.createdAt ?? pg?.createdAt);
      if (mod && mod.getTime() > latestMs) latestMs = mod.getTime();
      const id = String(pg?.id);
      const webPath = typeof pg?._links?.webui === 'string' ? pg._links.webui : `/wiki/pages/${id}`;
      return {
        externalId: id,
        removed: pg?.status === 'trashed' || pg?.status === 'archived',
        isFolder: false,
        name: String(pg?.title ?? id).slice(0, 240),
        mimeType: 'text/plain',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: `${baseUrl}${webPath.startsWith('/') ? webPath : `/${webPath}`}`,
        parentExternalId: pg?.parentId ? String(pg.parentId) : null,
        contentHash: pg?.version?.number ? `v${pg.version.number}` : mod?.toISOString() ?? null,
      };
    });
    const nextPath = typeof data?._links?.next === 'string' && data._links.next ? data._links.next : null;
    return {
      items,
      cursor: encodeCursor({ nextPath, sinceMs: String(latestMs || Date.now()) }),
      done: !nextPath,
    };
  },

  async deltaPage(token, src, cursorRaw) {
    // Pages are returned newest-first (`-modified-date`). Only emit pages modified
    // strictly AFTER `sinceMs` and stop paginating as soon as we reach the watermark,
    // avoiding re-emitting unchanged items (which would thrash `aclStale: true`).
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const spaceId = String(src.target.spaceId ?? '');
    const c = decodeCursor(cursorRaw);
    const sinceMs = Number(c.sinceMs || 0);
    let maxSeenMs = Number(c.maxSeenMs || sinceMs);
    const nextUrl = c.nextPath
      ? `${baseUrl}${c.nextPath.startsWith('/') ? c.nextPath : `/${c.nextPath}`}`
      : `${baseUrl}/wiki/api/v2/spaces/${encodeURIComponent(spaceId)}/pages?limit=50&sort=-modified-date`;
    const data = await fetchJson(nextUrl, { headers: atlassianAuthHeader(token) });
    const pages = Array.isArray(data?.results) ? data.results : [];
    const items: NormalizedItem[] = [];
    let reachedWatermark = false;
    for (const pg of pages) {
      const mod = toDate(pg?.version?.createdAt ?? pg?.createdAt);
      const modMs = mod ? mod.getTime() : 0;
      if (sinceMs > 0 && modMs > 0 && modMs <= sinceMs) {
        reachedWatermark = true;
        break;
      }
      if (modMs > maxSeenMs) maxSeenMs = modMs;
      const id = String(pg?.id);
      const webPath = typeof pg?._links?.webui === 'string' ? pg._links.webui : `/wiki/pages/${id}`;
      items.push({
        externalId: id,
        removed: pg?.status === 'trashed' || pg?.status === 'archived',
        isFolder: false,
        name: String(pg?.title ?? id).slice(0, 240),
        mimeType: 'text/plain',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: `${baseUrl}${webPath.startsWith('/') ? webPath : `/${webPath}`}`,
        parentExternalId: pg?.parentId ? String(pg.parentId) : null,
        contentHash: pg?.version?.number ? `v${pg.version.number}` : mod?.toISOString() ?? null,
      });
    }
    const rawNext = typeof data?._links?.next === 'string' && data._links.next ? data._links.next : null;
    const done = reachedWatermark || !rawNext;
    return {
      items,
      cursor: done
        ? encodeCursor({ sinceMs: String(maxSeenMs || sinceMs || Date.now()) })
        : encodeCursor({ nextPath: rawNext, sinceMs: String(sinceMs), maxSeenMs: String(maxSeenMs) }),
      done,
    };
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const spaceKey = String(src.target.spaceKey ?? '');
    const headers = atlassianAuthHeader(token);
    const data = await fetchJson(
      `${baseUrl}/wiki/rest/api/content/${encodeURIComponent(externalId)}/restriction/byOperation/read?expand=restrictions.user,restrictions.group`,
      { headers },
    );
    const extractFromRestriction = (resObj: any): EnterprisePermissionGrant[] => {
      const users = Array.isArray(resObj?.user?.results) ? resObj.user.results : [];
      const groups = Array.isArray(resObj?.group?.results) ? resObj.group.results : [];
      const out: EnterprisePermissionGrant[] = [];
      for (const u of users) out.push({ type: 'user', id: u?.accountId, email: u?.email, role: 'read' });
      for (const g of groups) out.push({ type: 'group', id: g?.id || g?.name, role: 'read' });
      return out;
    };
    const grants = extractFromRestriction(data?.restrictions);
    // Confluence inherits read restrictions from ancestor pages! If this page has no
    // direct restriction, check ancestors' read restrictions before granting space scope.
    if (grants.length === 0) {
      try {
        const meta = await fetchJson(
          `${baseUrl}/wiki/rest/api/content/${encodeURIComponent(externalId)}?expand=ancestors.restrictions.read.restrictions.user,ancestors.restrictions.read.restrictions.group`,
          { headers },
        );
        const ancestors = Array.isArray(meta?.ancestors) ? meta.ancestors : [];
        // Nearest restricting ancestor governs inherited read visibility (walk leaf→root).
        for (let i = ancestors.length - 1; i >= 0; i--) {
          const ancGrants = extractFromRestriction(ancestors[i]?.restrictions?.read?.restrictions);
          if (ancGrants.length > 0) {
            grants.push(...ancGrants);
            break;
          }
        }
      } catch { /* ancestor expansion unavailable — fall through cleanly if space scope applies */ }
    }
    if (grants.length === 0 && spaceKey) {
      grants.push({ type: 'scope', id: originScopeKey(baseUrl, spaceKey), role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, src, item, maxBytes) {
    const baseUrl = safeEnterpriseOrigin(src.target.baseUrl);
    const pg = await fetchJson(
      `${baseUrl}/wiki/api/v2/pages/${encodeURIComponent(item.externalId)}?body-format=storage`,
      { headers: atlassianAuthHeader(token) },
    );
    const title = String(pg?.title ?? item.externalId);
    const body = stripHtmlToText(String(pg?.body?.storage?.value ?? ''));
    const text = `# ${title}\n\n${body}`.trim();
    return { bytes: Buffer.from(text, 'utf8').subarray(0, maxBytes), mimeType: 'text/plain', name: `${title}.txt` };
  },
};

// ── 3. Notion Adapter (REST API 2022-06-28) ──────────────────────────────────

const NOTION_API = 'https://api.notion.com/v1';

function notionHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'Notion-Version': '2022-06-28' };
}

function notionPageTitle(page: any): string {
  const props = page?.properties ?? {};
  for (const val of Object.values(props) as any[]) {
    if (val?.type === 'title' && Array.isArray(val.title)) {
      const t = val.title.map((r: any) => r?.plain_text ?? '').join('').trim();
      if (t) return t;
    }
  }
  return String(page?.id ?? 'Untitled');
}

export const notionAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const me = await fetchJson(`${NOTION_API}/users/me`, { headers: notionHeaders(token) });
    const wsName = String(me?.bot?.workspace_name ?? src.target.workspaceName ?? 'Notion Workspace');
    const wsId = String(me?.bot?.owner?.workspace_id ?? me?.id ?? src.target.workspaceId ?? 'notion');
    return {
      target: { ...src.target, workspaceId: wsId, workspaceName: wsName },
      tenantKey: wsId,
      name: `Notion · ${wsName}`,
    };
  },

  async crawlPage(token, _src, cursorRaw) {
    const c = decodeCursor(cursorRaw);
    const data = await fetchJson(`${NOTION_API}/search`, {
      method: 'POST',
      headers: notionHeaders(token),
      body: {
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: 50,
        ...(c.startCursor ? { start_cursor: c.startCursor } : {}),
      },
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    let latestMs = Number(c.sinceMs || 0);
    const items: NormalizedItem[] = results.map((pg: any) => {
      const mod = toDate(pg?.last_edited_time);
      if (mod && mod.getTime() > latestMs) latestMs = mod.getTime();
      const id = String(pg?.id);
      return {
        externalId: id,
        removed: Boolean(pg?.archived || pg?.in_trash),
        isFolder: false,
        name: notionPageTitle(pg).slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: typeof pg?.url === 'string' ? pg.url : null,
        parentExternalId: pg?.parent?.page_id ? String(pg.parent.page_id) : null,
        contentHash: mod ? mod.toISOString() : null,
      };
    });
    const nextCursor = data?.has_more && typeof data?.next_cursor === 'string' ? data.next_cursor : null;
    return {
      items,
      cursor: encodeCursor({ startCursor: nextCursor, sinceMs: String(latestMs || Date.now()) }),
      done: !nextCursor,
    };
  },

  async deltaPage(token, _src, cursorRaw) {
    const c = decodeCursor(cursorRaw);
    const sinceMs = Number(c.sinceMs || 0);
    let maxSeenMs = Number(c.maxSeenMs || sinceMs);
    const data = await fetchJson(`${NOTION_API}/search`, {
      method: 'POST',
      headers: notionHeaders(token),
      body: {
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: 50,
        ...(c.startCursor ? { start_cursor: c.startCursor } : {}),
      },
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    const items: NormalizedItem[] = [];
    let reachedWatermark = false;
    for (const pg of results) {
      const mod = toDate(pg?.last_edited_time);
      const modMs = mod ? mod.getTime() : 0;
      if (sinceMs > 0 && modMs > 0 && modMs <= sinceMs) {
        reachedWatermark = true;
        break;
      }
      if (modMs > maxSeenMs) maxSeenMs = modMs;
      const id = String(pg?.id);
      items.push({
        externalId: id,
        removed: Boolean(pg?.archived || pg?.in_trash),
        isFolder: false,
        name: notionPageTitle(pg).slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: typeof pg?.url === 'string' ? pg.url : null,
        parentExternalId: pg?.parent?.page_id ? String(pg.parent.page_id) : null,
        contentHash: mod ? mod.toISOString() : null,
      });
    }
    const rawNext = data?.has_more && typeof data?.next_cursor === 'string' ? data.next_cursor : null;
    const done = reachedWatermark || !rawNext;
    return {
      items,
      cursor: done
        ? encodeCursor({ sinceMs: String(maxSeenMs || sinceMs || Date.now()) })
        : encodeCursor({ startCursor: rawNext, sinceMs: String(sinceMs), maxSeenMs: String(maxSeenMs) }),
      done,
    };
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const pg = await fetchJson(`${NOTION_API}/pages/${encodeURIComponent(externalId)}`, {
      headers: notionHeaders(token),
    });
    const grants: EnterprisePermissionGrant[] = [];
    if (pg?.archived || pg?.in_trash) return grants;
    if (pg?.created_by?.id) grants.push({ type: 'user', id: String(pg.created_by.id), role: 'owner' });
    if (pg?.last_edited_by?.id) grants.push({ type: 'user', id: String(pg.last_edited_by.id), role: 'write' });
    const wsId = String(src.target.workspaceId ?? src.tenantKey ?? '');
    const parentType = String(pg?.parent?.type ?? '');
    // Pages explicitly shared with the connected workspace integration (root, database items,
    // or nested subpages) inherit workspace visibility when verified against the workspace scope.
    if (wsId && (parentType === 'workspace' || parentType === 'database_id' || parentType === 'page_id' || parentType === 'block_id')) {
      grants.push({ type: 'scope', id: wsId, role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, _src, item, maxBytes) {
    const lines: string[] = [];
    let totalBytes = 0;
    let nextCursor: string | null = null;
    for (let page = 0; page < 5 && totalBytes < maxBytes; page++) {
      const qs = new URLSearchParams({ page_size: '100', ...(nextCursor ? { start_cursor: nextCursor } : {}) });
      const data = await fetchJson(
        `${NOTION_API}/blocks/${encodeURIComponent(item.externalId)}/children?${qs.toString()}`,
        { headers: notionHeaders(token) },
      );
      const blocks = Array.isArray(data?.results) ? data.results : [];
      for (const blk of blocks) {
        const t = blk?.type;
        const body = t ? blk[t] : null;
        const rich = Array.isArray(body?.rich_text)
          ? body.rich_text.map((r: any) => r?.plain_text ?? '').join('')
          : '';
        if (rich.trim()) {
          const line = rich.trim();
          lines.push(line);
          totalBytes += Buffer.byteLength(line, 'utf8') + 2;
          if (totalBytes >= maxBytes) break;
        }
      }
      nextCursor = data?.has_more && typeof data?.next_cursor === 'string' ? data.next_cursor : null;
      if (!nextCursor) break;
    }
    const bytes = Buffer.from(lines.join('\n\n'), 'utf8').subarray(0, maxBytes);
    return { bytes, mimeType: 'text/markdown', name: `${item.externalId}.md` };
  },
};

// ── 4. Linear Adapter (GraphQL API) ──────────────────────────────────────────

const LINEAR_API = 'https://api.linear.app/graphql';

export const linearAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const data = await fetchLinearGraphql(token, {
      query: '{ organization { id name urlKey } }',
    });
    const org = data?.data?.organization;
    const orgId = String(org?.id ?? src.target.orgId ?? '');
    if (!orgId) throw new Error('Linear organization lookup failed');
    return {
      target: { ...src.target, orgId, orgKey: String(org?.urlKey ?? '') },
      tenantKey: orgId,
      name: typeof org?.name === 'string' && org.name.trim() ? `Linear · ${org.name.trim()}` : 'Linear',
    };
  },

  async crawlPage(token, _src, cursorRaw) {
    const c = decodeCursor(cursorRaw);
    const data = await fetchLinearGraphql(token, {
      query: `query($after: String) {
        issues(first: 50, after: $after, orderBy: updatedAt) {
          pageInfo { hasNextPage endCursor }
          nodes { id identifier title url updatedAt archivedAt team { id key } }
        }
      }`,
      variables: { after: c.after || null },
    });
    const conn = data?.data?.issues;
    const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
    let latestMs = Number(c.sinceMs || 0);
    const items: NormalizedItem[] = nodes.map((n: any) => {
      const mod = toDate(n?.updatedAt);
      if (mod && mod.getTime() > latestMs) latestMs = mod.getTime();
      const id = String(n?.id);
      const ident = String(n?.identifier ?? id);
      return {
        externalId: id,
        removed: Boolean(n?.archivedAt),
        isFolder: false,
        name: `${ident}: ${String(n?.title ?? ident)}`.slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: typeof n?.url === 'string' ? n.url : null,
        parentExternalId: null,
        contentHash: mod ? mod.toISOString() : null,
      };
    });
    const nextAfter = conn?.pageInfo?.hasNextPage && typeof conn?.pageInfo?.endCursor === 'string'
      ? conn.pageInfo.endCursor
      : null;
    return {
      items,
      cursor: encodeCursor({ after: nextAfter, sinceMs: String(latestMs || Date.now()) }),
      done: !nextAfter,
    };
  },

  async deltaPage(token, _src, cursorRaw) {
    const c = decodeCursor(cursorRaw);
    const sinceMs = Number(c.sinceMs || Date.now() - 3600_000);
    const sinceIso = new Date(sinceMs).toISOString();
    let maxSeenMs = Number(c.maxSeenMs || sinceMs);
    const data = await fetchLinearGraphql(token, {
      query: `query($after: String, $since: DateTimeOrDuration!) {
        issues(first: 50, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: $since } }) {
          pageInfo { hasNextPage endCursor }
          nodes { id identifier title url updatedAt archivedAt team { id key } }
        }
      }`,
      variables: { after: c.after || null, since: sinceIso },
    });
    const conn = data?.data?.issues;
    const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
    const items: NormalizedItem[] = [];
    for (const n of nodes) {
      const mod = toDate(n?.updatedAt);
      const modMs = mod ? mod.getTime() : 0;
      if (sinceMs > 0 && modMs > 0 && modMs <= sinceMs) continue;
      if (modMs > maxSeenMs) maxSeenMs = modMs;
      const id = String(n?.id);
      const ident = String(n?.identifier ?? id);
      items.push({
        externalId: id,
        removed: Boolean(n?.archivedAt),
        isFolder: false,
        name: `${ident}: ${String(n?.title ?? ident)}`.slice(0, 240),
        mimeType: 'text/markdown',
        sizeBytes: 0,
        modifiedAt: mod,
        webUrl: typeof n?.url === 'string' ? n.url : null,
        parentExternalId: null,
        contentHash: mod ? mod.toISOString() : null,
      });
    }
    const nextAfter = conn?.pageInfo?.hasNextPage && typeof conn?.pageInfo?.endCursor === 'string'
      ? conn.pageInfo.endCursor
      : null;
    const done = !nextAfter;
    return {
      items,
      cursor: done
        ? encodeCursor({ sinceMs: String(maxSeenMs || sinceMs) })
        : encodeCursor({ after: nextAfter, sinceMs: String(sinceMs), maxSeenMs: String(maxSeenMs) }),
      done,
    };
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const data = await fetchLinearGraphql(token, {
      query: `query($id: String!) {
        issue(id: $id) {
          assignee { id email }
          creator { id email }
          team { id private }
        }
      }`,
      variables: { id: externalId },
    });
    const iss = data?.data?.issue;
    const grants: EnterprisePermissionGrant[] = [];
    if (iss?.assignee?.id || iss?.assignee?.email) {
      grants.push({ type: 'user', id: iss.assignee.id, email: iss.assignee.email, role: 'write' });
    }
    if (iss?.creator?.id || iss?.creator?.email) {
      grants.push({ type: 'user', id: iss.creator.id, email: iss.creator.email, role: 'read' });
    }
    if (iss?.team?.id) {
      grants.push({ type: 'group', id: String(iss.team.id), role: 'read' });
    }
    // Public (non-private) teams are visible to the Linear organization; private teams stay strictly team-scoped!
    if (iss?.team && iss.team.private === false && src.tenantKey) {
      grants.push({ type: 'scope', id: src.tenantKey, role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, _src, item, maxBytes) {
    const data = await fetchLinearGraphql(token, {
      query: `query($id: String!) {
        issue(id: $id) {
          identifier title description state { name }
          comments(first: 20) { nodes { body user { name } } }
        }
      }`,
      variables: { id: item.externalId },
    });
    const iss = data?.data?.issue ?? {};
    const comments = Array.isArray(iss?.comments?.nodes)
      ? iss.comments.nodes.map((cm: any) => `- ${cm?.user?.name || 'Member'}: ${String(cm?.body ?? '')}`).join('\n')
      : '';
    const md = [
      `# ${String(iss.identifier ?? item.externalId)}: ${String(iss.title ?? '')}`,
      `State: ${iss.state?.name ?? 'Unknown'}`,
      '',
      String(iss.description ?? ''),
      comments ? `\n## Comments\n${comments}` : '',
    ].join('\n').trim();
    return { bytes: Buffer.from(md, 'utf8').subarray(0, maxBytes), mimeType: 'text/markdown', name: `${iss.identifier ?? item.externalId}.md` };
  },
};
