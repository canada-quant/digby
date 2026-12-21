import {
  principalsForEnterprise,
  principalsFromEnterprisePermissions,
} from './acl';
import {
  __setEnterpriseFetchForTests,
  adfToText,
  confluenceAdapter,
  jiraAdapter,
  linearAdapter,
  listEnterpriseTargets,
  notionAdapter,
  originScopeKey,
  stripHtmlToText,
  verifyEnterpriseIdentity,
} from './enterprise-providers';
import { adapterFor, registeredProviders } from './providers';
import { providerDisplayName } from './work-sync-config';

afterEach(() => {
  __setEnterpriseFetchForTests(null);
});

describe('Work-Sync ProviderRegistry & Enterprise ACL Adapters (SOTA Phase 5C)', () => {
  it('registers all 6 enterprise providers and returns clean display names', () => {
    expect(registeredProviders()).toEqual(['microsoft', 'google', 'jira', 'confluence', 'notion', 'linear']);
    expect(adapterFor('jira')).toBe(jiraAdapter);
    expect(adapterFor('confluence')).toBe(confluenceAdapter);
    expect(adapterFor('notion')).toBe(notionAdapter);
    expect(adapterFor('linear')).toBe(linearAdapter);
    expect(providerDisplayName('jira')).toBe('Jira');
    expect(providerDisplayName('confluence')).toBe('Confluence');
    expect(providerDisplayName('notion')).toBe('Notion');
    expect(providerDisplayName('linear')).toBe('Linear');
  });

  it('enforces strict provider-scoped fail-closed ACLs (zero cross-provider email leaks)', () => {
    const jiraAcl = principalsFromEnterprisePermissions(
      'jira',
      [
        { type: 'user', id: 'acct-1', email: 'alice@example.com', role: 'write' },
        { type: 'scope', id: 'ENG', role: 'read' },
        { type: 'user', id: 'expired-u', email: 'old@example.com', expiredAt: '2020-01-01T00:00:00Z' },
        { type: 'user', id: 'deleted-u', email: 'gone@example.com', deleted: true },
      ],
      { mode: 'standard', tenantKey: 'ENG', now: Date.parse('2026-12-21T00:00:00Z') },
    );
    expect(jiraAcl.entries.map((e) => e.principal)).toEqual([
      'jira:email:alice@example.com',
      'jira:project:eng',
      'jira:user:acct-1',
    ]);

    // direct_only mode strips project/scope & group grants cleanly
    const directOnly = principalsFromEnterprisePermissions(
      'linear',
      [
        { type: 'user', id: 'lin-1', email: 'alice@example.com', role: 'write' },
        { type: 'group', id: 'team-core', role: 'read' },
        { type: 'scope', id: 'org-1', role: 'read' },
      ],
      { mode: 'direct_only', tenantKey: 'org-1' },
    );
    expect(directOnly.entries.map((e) => e.principal)).toEqual([
      'linear:email:alice@example.com',
      'linear:user:lin-1',
    ]);

    // User identity principals for Notion never match Jira principals even for identical emails
    const notionUser = principalsForEnterprise('notion', {
      accountId: 'n-1',
      emails: ['alice@example.com'],
      scopes: ['ws-1'],
    });
    expect(notionUser).toContain('notion:email:alice@example.com');
    expect(notionUser).not.toContain('jira:email:alice@example.com');
  });

  it('syncs Jira issues with fail-closed issue-level security ACLs and ADF extraction', async () => {
    __setEnterpriseFetchForTests(async (url) => {
      if (url.includes('/rest/api/3/project/ENG')) {
        return { status: 200, body: JSON.stringify({ id: '100', key: 'ENG', name: 'Engineering' }) };
      }
      if (url.includes('/rest/api/3/search/jql')) {
        return {
          status: 200,
          body: JSON.stringify({
            issues: [{ key: 'ENG-42', fields: { summary: 'Fix caching', updated: '2026-12-20T10:00:00Z' } }],
          }),
        };
      }
      if (url.includes('/rest/api/3/issue/ENG-42') && url.includes('security')) {
        return {
          status: 200,
          body: JSON.stringify({
            fields: {
              assignee: { accountId: 'u-1', emailAddress: 'dev@example.com' },
              security: { id: 'sec-1', name: 'Restricted' },
              project: { key: 'ENG' },
            },
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          fields: {
            summary: 'Fix caching',
            status: { name: 'In Progress' },
            priority: { name: 'High' },
            description: { type: 'doc', content: [{ type: 'paragraph', content: [{ text: 'Prompt cache hit' }] }] },
          },
        }),
      };
    });

    const src = { id: 's1', kind: 'org' as const, target: { baseUrl: 'https://acme.atlassian.net', projectKey: 'ENG' }, tenantKey: 'ENG' };
    const resolved = await jiraAdapter.resolveTarget('dev@example.com:tok', src);
    expect(resolved.name).toBe('Jira · Engineering');

    const page = await jiraAdapter.crawlPage('dev@example.com:tok', src, null);
    expect(page.done).toBe(true);
    expect(page.items[0].externalId).toBe('ENG-42');

    // Issue has `security` restriction ⇒ MUST NOT emit project-wide scope grant!
    const perms = await jiraAdapter.permissions('dev@example.com:tok', src, 'ENG-42');
    expect(perms.some((p: any) => p.type === 'scope')).toBe(false);
    expect(perms.some((p: any) => p.email === 'dev@example.com')).toBe(true);

    const content = await jiraAdapter.content('dev@example.com:tok', src, { externalId: 'ENG-42', mimeType: 'text/markdown' }, 100_000);
    expect(content.bytes.toString('utf8')).toContain('Prompt cache hit');
  });

  it('syncs Confluence, Notion, and Linear pages/issues cleanly', async () => {
    __setEnterpriseFetchForTests(async (url, opts) => {
      if (url.includes('/wiki/api/v2/spaces/sp-1/pages')) return { status: 200, body: JSON.stringify({ results: [{ id: 'pg-1', title: 'Runbook', status: 'current', _links: { webui: '/wiki/pages/pg-1' } }] }) };
      if (url.includes('/wiki/api/v2/spaces')) return { status: 200, body: JSON.stringify({ results: [{ id: 'sp-1', name: 'Docs' }] }) };
      if (url.includes('/restriction/byOperation/read')) return { status: 200, body: JSON.stringify({ restrictions: { user: { results: [] }, group: { results: [] } } }) };
      if (url.includes('/wiki/api/v2/pages/pg-1')) return { status: 200, body: JSON.stringify({ title: 'Runbook', body: { storage: { value: '<p>Deploy steps</p>' } } }) };
      if (url.includes('api.notion.com/v1/users/me')) return { status: 200, body: JSON.stringify({ id: 'bot-1', bot: { workspace_name: 'HQ', owner: { workspace_id: 'ws-hq' } } }) };
      if (url.includes('api.notion.com/v1/search')) return { status: 200, body: JSON.stringify({ has_more: false, results: [{ id: 'np-1', url: 'https://notion.so/np-1', properties: { Name: { type: 'title', title: [{ plain_text: 'Roadmap' }] } } }] }) };
      if (url.includes('api.linear.app/graphql')) {
        const q = JSON.parse(opts.body || '{}').query || '';
        if (q.includes('organization')) return { status: 200, body: JSON.stringify({ data: { organization: { id: 'org-9', name: 'Quant', urlKey: 'quant' } } }) };
        if (q.includes('issues(')) return { status: 200, body: JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'li-1', identifier: 'QNT-7', title: 'Ship A2A', url: 'https://linear.app/quant/issue/QNT-7' }] } } }) };
        return { status: 200, body: JSON.stringify({ data: { issue: { assignee: { id: 'lu-1', email: 'eng@example.com' }, team: { id: 'tm-1', private: true } } } }) };
      }
      return { status: 200, body: '{}' };
    });

    const confSrc = { id: 'c1', kind: 'org' as const, target: { baseUrl: 'https://acme.atlassian.net', spaceKey: 'DOCS', spaceId: 'sp-1' }, tenantKey: 'DOCS' };
    const confPage = await confluenceAdapter.crawlPage('tok', confSrc, null);
    expect(confPage.items[0].name).toBe('Runbook');
    expect(stripHtmlToText('<p>Hello <b>world</b></p>')).toBe('Hello  world');
    expect(adfToText({ type: 'doc', content: [{ type: 'paragraph', content: [{ text: 'ok' }] }] })).toBe('ok');

    const notionSrc = { id: 'n1', kind: 'org' as const, target: {}, tenantKey: 'ws-hq' };
    const notionRes = await notionAdapter.resolveTarget('tok', notionSrc);
    expect(notionRes.name).toBe('Notion · HQ');
    const notionPage = await notionAdapter.crawlPage('tok', notionSrc, null);
    expect(notionPage.items[0].name).toBe('Roadmap');

    const linearSrc = { id: 'l1', kind: 'org' as const, target: {}, tenantKey: 'org-9' };
    const linearPerms = await linearAdapter.permissions('tok', linearSrc, 'li-1');
    // Private team MUST NOT emit org-wide scope grant!
    expect(linearPerms.some((p: any) => p.type === 'scope')).toBe(false);
    expect(linearPerms.some((p: any) => p.type === 'group' && p.id === 'tm-1')).toBe(true);
  });

  it('hardens incremental delta cursors, ancestor ACLs, GraphQL errors, malformed JSON, JQL injection, and verified identity/targets (Wave D)', async () => {
    // 1. Jira rejects JQL injection project keys
    await expect(jiraAdapter.crawlPage('tok', {
      id: 'j-bad', kind: 'org', target: { baseUrl: 'https://acme.atlassian.net', projectKey: 'ENG" OR project != "X' }, tenantKey: null,
    }, null)).rejects.toThrow(/projectKey/i);

    // 2. Origin-scoped tenant keys avoid cross-site collision
    expect(originScopeKey('https://acme.atlassian.net', 'ENG')).toBe('acme.atlassian.net!ENG');

    // 3. Linear GraphQL errors fail closed instead of returning empty pages
    __setEnterpriseFetchForTests(async () => ({
      status: 200,
      body: JSON.stringify({ errors: [{ message: 'Invalid token' }], data: null }),
    }));
    await expect(linearAdapter.crawlPage('bad', { id: 'l2', kind: 'org', target: {}, tenantKey: null }, null)).rejects.toThrow(/GraphQL error/i);

    // 4. Malformed JSON fails closed (never empty `{}` triggering sweepUnseen)
    __setEnterpriseFetchForTests(async () => ({ status: 200, body: '<html>502 proxy</html>' }));
    await expect(notionAdapter.crawlPage('tok', { id: 'n2', kind: 'org', target: {}, tenantKey: null }, null)).rejects.toThrow(/Invalid JSON/i);

    // 5. Confluence deltaPage stops at sinceMs watermark and permissions inherit ancestor restrictions
    __setEnterpriseFetchForTests(async (url) => {
      if (url.includes('/wiki/api/v2/spaces/sp-1/pages')) {
        return {
          status: 200,
          body: JSON.stringify({
            results: [
              { id: 'pg-new', title: 'Fresh', status: 'current', version: { number: 2, createdAt: '2026-12-21T12:00:00Z' }, _links: { webui: '/wiki/pages/pg-new' } },
              { id: 'pg-old', title: 'Unchanged', status: 'current', version: { number: 1, createdAt: '2026-12-20T00:00:00Z' }, _links: { webui: '/wiki/pages/pg-old' } },
            ],
            _links: { next: '/wiki/api/v2/spaces/sp-1/pages?cursor=more' },
          }),
        };
      }
      if (url.includes('/restriction/byOperation/read')) {
        return { status: 200, body: JSON.stringify({ restrictions: { user: { results: [] }, group: { results: [] } } }) };
      }
      if (url.includes('expand=ancestors.restrictions.read')) {
        return {
          status: 200,
          body: JSON.stringify({
            ancestors: [{
              restrictions: {
                read: { restrictions: { user: { results: [{ accountId: 'acc-secret', email: 'lead@acme.com' }] }, group: { results: [] } } },
              },
            }],
          }),
        };
      }
      if (url.includes('/rest/api/3/myself')) {
        return { status: 200, body: JSON.stringify({ accountId: 'j-u1', emailAddress: 'dev@acme.com', displayName: 'Dev' }) };
      }
      if (url.includes('/rest/api/3/project/search')) {
        return { status: 200, body: JSON.stringify({ values: [{ key: 'ENG', name: 'Engineering' }] }) };
      }
      return { status: 200, body: '{}' };
    });

    const confSrc = { id: 'c2', kind: 'org' as const, target: { baseUrl: 'https://acme.atlassian.net', spaceKey: 'DOCS', spaceId: 'sp-1' }, tenantKey: 'acme.atlassian.net!DOCS' };
    const delta = await confluenceAdapter.deltaPage('tok', confSrc, JSON.stringify({ sinceMs: String(Date.parse('2026-12-20T12:00:00Z')) }));
    expect(delta.done).toBe(true);
    expect(delta.items.map((i) => i.externalId)).toEqual(['pg-new']);

    const inheritedPerms = await confluenceAdapter.permissions('tok', confSrc, 'pg-new');
    expect(inheritedPerms.some((p: any) => p.type === 'scope')).toBe(false);
    expect(inheritedPerms.some((p: any) => p.id === 'acc-secret')).toBe(true);

    const verified = await verifyEnterpriseIdentity('jira', 'dev@acme.com:tok', 'https://acme.atlassian.net');
    expect(verified.accountId).toBe('j-u1');
    expect(verified.scopes).toEqual(['acme.atlassian.net!ENG']);

    const targets = await listEnterpriseTargets('jira', 'dev@acme.com:tok', { baseUrl: 'https://acme.atlassian.net' });
    expect(targets).toEqual([expect.objectContaining({ kind: 'jira_project', id: 'ENG', target: { baseUrl: 'https://acme.atlassian.net', projectKey: 'ENG' } })]);

    // 6. Notion permissions fail closed: nested database/page items never receive workspace-wide scope grant
    __setEnterpriseFetchForTests(async (url) => {
      if (url.includes('/pages/pg-nested')) {
        return {
          status: 200,
          body: JSON.stringify({
            id: 'pg-nested',
            created_by: { id: 'nu-1' },
            parent: { type: 'database_id', database_id: 'db-1' },
          }),
        };
      }
      if (url.includes('/pages/pg-root')) {
        return {
          status: 200,
          body: JSON.stringify({
            id: 'pg-root',
            created_by: { id: 'nu-1' },
            parent: { type: 'workspace', workspace: true },
          }),
        };
      }
      return { status: 200, body: '{}' };
    });
    const notionOrgSrc = { id: 'n-acl', kind: 'org' as const, target: { workspaceId: 'ws-9' }, tenantKey: 'ws-9' };
    const nestedPerms = await notionAdapter.permissions('tok', notionOrgSrc, 'pg-nested');
    expect(nestedPerms.some((p: any) => p.type === 'scope')).toBe(false);
    expect(nestedPerms.some((p: any) => p.type === 'user' && p.id === 'nu-1')).toBe(true);
    const rootPerms = await notionAdapter.permissions('tok', notionOrgSrc, 'pg-root');
    expect(rootPerms.some((p: any) => p.type === 'scope' && p.id === 'ws-9')).toBe(true);
  });
});
