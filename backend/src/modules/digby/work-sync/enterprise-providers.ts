/**
 * Enterprise SaaS Work-Sync Adapters (SOTA Phase 5C):
 *   - Jira Cloud (REST v3 JQL incremental sync + project/issue-security ACLs)
 *   - Confluence Cloud (REST v2 page sync + space/page-restriction ACLs)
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
 */

import https from 'https';
import { assertUserMcpUrl, guardedLookup } from '../user-mcp/url-guard';
import { ProviderHttpError } from './errors';
import type {
  NormalizedItem,
  PageResult,
  ProviderAdapter,
  SourceRef,
} from './providers';
import type { EnterprisePermissionGrant } from './acl';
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
          if (bytes <= MAX_JSON_BYTES) chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Work-sync request timed out after ${timeoutMs} ms`));
    });
    req.on('error', reject);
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
  try {
    return res.body ? JSON.parse(res.body) : {};
  } catch {
    return {};
  }
}

function toDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t) : null;
}

function safeOrigin(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  const u = assertUserMcpUrl(s);
  return `${u.protocol}//${u.host}`;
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

// ── Encrypted Credential Store for Enterprise SaaS Connectors ────────────────

export async function saveEnterpriseConnectorToken(
  userId: string,
  provider: EnterpriseTokenProvider,
  token: string,
): Promise<void> {
  const { encryptSecret } = await import('../user-mcp/user-mcp.store');
  const { storePut } = await import('../memory/context-store');
  const enc = encryptSecret(token.trim());
  await storePut([userId, 'work-sync-cred', provider], 'token', { enc, updatedAt: new Date().toISOString() });
}

export async function loadEnterpriseConnectorToken(
  userId: string,
  provider: EnterpriseTokenProvider,
): Promise<string | null> {
  const { tryDecrypt } = await import('../user-mcp/user-mcp.store');
  const { storeGet } = await import('../memory/context-store');
  const row = await storeGet<{ enc?: string }>([userId, 'work-sync-cred', provider], 'token');
  if (!row?.enc) return null;
  return tryDecrypt(row.enc);
}

// ── 1. Jira Cloud Adapter (REST v3) ──────────────────────────────────────────

const JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,31}$/;

/** Strictly validate a Jira project key before interpolating into JQL or URLs. */
export function safeJiraProjectKey(raw: unknown): string {
  const key = String(raw ?? '').trim().toUpperCase();
  if (!JIRA_PROJECT_KEY_RE.test(key)) {
    throw new Error('Jira source requires a valid target.projectKey (A-Z, 0-9, underscore)');
  }
  return key;
}

export const jiraAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const baseUrl = safeOrigin(src.target.baseUrl);
    const projectKey = safeJiraProjectKey(src.target.projectKey);
    const proj = await fetchJson(`${baseUrl}/rest/api/3/project/${encodeURIComponent(projectKey)}`, {
      headers: atlassianAuthHeader(token),
    });
    const key = safeJiraProjectKey(proj?.key || projectKey);
    return {
      target: { ...src.target, baseUrl, projectKey: key, projectId: String(proj?.id ?? '') },
      tenantKey: key,
      name: typeof proj?.name === 'string' && proj.name.trim() ? `Jira · ${proj.name.trim()}` : `Jira · ${key}`,
    };
  },

  async crawlPage(token, src, cursorRaw) {
    const baseUrl = safeOrigin(src.target.baseUrl);
    const projectKey = safeJiraProjectKey(src.target.projectKey);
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
    const baseUrl = safeOrigin(src.target.baseUrl);
    const projectKey = safeJiraProjectKey(src.target.projectKey);
    const c = decodeCursor(cursorRaw);
    const sinceMs = Number(c.sinceMs || Date.now() - 3600_000);
    const sinceStr = new Date(sinceMs).toISOString().slice(0, 16).replace('T', ' ');
    const data = await fetchJson(`${baseUrl}/rest/api/3/search/jql`, {
      method: 'POST',
      headers: atlassianAuthHeader(token),
      body: {
        jql: `project = "${projectKey}" AND updated >= "${sinceStr}" ORDER BY updated ASC`,
        maxResults: 50,
        fields: ['summary', 'updated', 'status', 'assignee', 'reporter', 'security', 'project'],
        ...(c.nextPageToken ? { nextPageToken: c.nextPageToken } : {}),
      },
    });
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    let latestMs = sinceMs;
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
      cursor: encodeCursor({ nextPageToken: nextTok, sinceMs: String(latestMs) }),
      done: !nextTok,
    };
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const baseUrl = safeOrigin(src.target.baseUrl);
    const projectKey = String(src.target.projectKey ?? src.tenantKey ?? '').trim().toUpperCase();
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
      if (pKey) grants.push({ type: 'scope', id: pKey, role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, src, item, maxBytes) {
    const baseUrl = safeOrigin(src.target.baseUrl);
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
    const baseUrl = safeOrigin(src.target.baseUrl);
    const spaceKey = String(src.target.spaceKey ?? '').trim();
    if (!spaceKey) throw new Error('Confluence source requires target.spaceKey');
    const data = await fetchJson(`${baseUrl}/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}&limit=1`, {
      headers: atlassianAuthHeader(token),
    });
    const space = Array.isArray(data?.results) ? data.results[0] : null;
    const spaceId = String(space?.id ?? src.target.spaceId ?? '');
    if (!spaceId) throw new Error(`Confluence space "${spaceKey}" not found`);
    return {
      target: { ...src.target, baseUrl, spaceKey, spaceId },
      tenantKey: spaceKey,
      name: typeof space?.name === 'string' && space.name.trim() ? `Confluence · ${space.name.trim()}` : `Confluence · ${spaceKey}`,
    };
  },

  async crawlPage(token, src, cursorRaw) {
    const baseUrl = safeOrigin(src.target.baseUrl);
    const spaceId = String(src.target.spaceId ?? '');
    const c = decodeCursor(cursorRaw);
    const nextUrl = c.nextPath
      ? `${baseUrl}${c.nextPath.startsWith('/') ? c.nextPath : `/${c.nextPath}`}`
      : `${baseUrl}/wiki/api/v2/spaces/${encodeURIComponent(spaceId)}/pages?limit=50&sort=-modified-date`;
    const data = await fetchJson(nextUrl, { headers: atlassianAuthHeader(token) });
    const pages = Array.isArray(data?.results) ? data.results : [];
    const items: NormalizedItem[] = pages.map((pg: any) => {
      const mod = toDate(pg?.version?.createdAt ?? pg?.createdAt);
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
      cursor: encodeCursor({ nextPath, syncedAt: new Date().toISOString() }),
      done: !nextPath,
    };
  },

  async deltaPage(token, src, cursorRaw) {
    // Confluence v2 pages sorted by `-modified-date` supports incremental top-page sweeps.
    return confluenceAdapter.crawlPage(token, src, cursorRaw);
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const baseUrl = safeOrigin(src.target.baseUrl);
    const spaceKey = String(src.target.spaceKey ?? src.tenantKey ?? '');
    const data = await fetchJson(
      `${baseUrl}/wiki/rest/api/content/${encodeURIComponent(externalId)}/restriction/byOperation/read?expand=restrictions.user,restrictions.group`,
      { headers: atlassianAuthHeader(token) },
    );
    const users = Array.isArray(data?.restrictions?.user?.results) ? data.restrictions.user.results : [];
    const groups = Array.isArray(data?.restrictions?.group?.results) ? data.restrictions.group.results : [];
    const grants: EnterprisePermissionGrant[] = [];
    for (const u of users) {
      grants.push({ type: 'user', id: u?.accountId, email: u?.email, role: 'read' });
    }
    for (const g of groups) {
      grants.push({ type: 'group', id: g?.id || g?.name, role: 'read' });
    }
    // No explicit page-level read restriction ⇒ readable by space members.
    if (grants.length === 0 && spaceKey) {
      grants.push({ type: 'scope', id: spaceKey, role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, src, item, maxBytes) {
    const baseUrl = safeOrigin(src.target.baseUrl);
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
    const items: NormalizedItem[] = results.map((pg: any) => {
      const mod = toDate(pg?.last_edited_time);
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
      cursor: encodeCursor({ startCursor: nextCursor, syncedAt: new Date().toISOString() }),
      done: !nextCursor,
    };
  },

  async deltaPage(token, src, cursorRaw) {
    return notionAdapter.crawlPage(token, src, cursorRaw);
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const pg = await fetchJson(`${NOTION_API}/pages/${encodeURIComponent(externalId)}`, {
      headers: notionHeaders(token),
    });
    const grants: EnterprisePermissionGrant[] = [];
    if (pg?.created_by?.id) grants.push({ type: 'user', id: String(pg.created_by.id), role: 'owner' });
    if (pg?.last_edited_by?.id) grants.push({ type: 'user', id: String(pg.last_edited_by.id), role: 'write' });
    const wsId = String(src.target.workspaceId ?? src.tenantKey ?? '');
    if (wsId && pg?.parent?.type === 'workspace') {
      grants.push({ type: 'scope', id: wsId, role: 'read' });
    }
    return grants;
  },

  async folder() { return null; },

  async content(token, _src, item, maxBytes) {
    const data = await fetchJson(
      `${NOTION_API}/blocks/${encodeURIComponent(item.externalId)}/children?page_size=100`,
      { headers: notionHeaders(token) },
    );
    const blocks = Array.isArray(data?.results) ? data.results : [];
    const lines: string[] = [];
    for (const blk of blocks) {
      const t = blk?.type;
      const body = t ? blk[t] : null;
      const rich = Array.isArray(body?.rich_text)
        ? body.rich_text.map((r: any) => r?.plain_text ?? '').join('')
        : '';
      if (rich.trim()) lines.push(rich.trim());
    }
    const bytes = Buffer.from(lines.join('\n\n'), 'utf8').subarray(0, maxBytes);
    return { bytes, mimeType: 'text/markdown', name: `${item.externalId}.md` };
  },
};

// ── 4. Linear Adapter (GraphQL API) ──────────────────────────────────────────

const LINEAR_API = 'https://api.linear.app/graphql';

export const linearAdapter: ProviderAdapter = {
  async resolveTarget(token, src) {
    const data = await fetchJson(LINEAR_API, {
      method: 'POST',
      headers: { Authorization: token },
      body: { query: '{ organization { id name urlKey } }' },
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
    const data = await fetchJson(LINEAR_API, {
      method: 'POST',
      headers: { Authorization: token },
      body: {
        query: `query($after: String) {
          issues(first: 50, after: $after, orderBy: updatedAt) {
            pageInfo { hasNextPage endCursor }
            nodes { id identifier title url updatedAt archivedAt team { id key } }
          }
        }`,
        variables: { after: c.after || null },
      },
    });
    const conn = data?.data?.issues;
    const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
    const items: NormalizedItem[] = nodes.map((n: any) => {
      const mod = toDate(n?.updatedAt);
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
      cursor: encodeCursor({ after: nextAfter, syncedAt: new Date().toISOString() }),
      done: !nextAfter,
    };
  },

  async deltaPage(token, src, cursorRaw) {
    return linearAdapter.crawlPage(token, src, cursorRaw);
  },

  async permissions(token, src, externalId): Promise<EnterprisePermissionGrant[]> {
    const data = await fetchJson(LINEAR_API, {
      method: 'POST',
      headers: { Authorization: token },
      body: {
        query: `query($id: String!) {
          issue(id: $id) {
            assignee { id email }
            creator { id email }
            team { id private }
          }
        }`,
        variables: { id: externalId },
      },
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
    const data = await fetchJson(LINEAR_API, {
      method: 'POST',
      headers: { Authorization: token },
      body: {
        query: `query($id: String!) {
          issue(id: $id) {
            identifier title description state { name }
            comments(first: 20) { nodes { body user { name } } }
          }
        }`,
        variables: { id: item.externalId },
      },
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
