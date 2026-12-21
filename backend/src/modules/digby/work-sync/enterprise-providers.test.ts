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
  notionAdapter,
  safeJiraProjectKey,
  stripHtmlToText,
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

  it('rejects malformed or JQL-injecting Jira projectKey values before issuing requests', async () => {
    const fetchSpy = jest.fn();
    __setEnterpriseFetchForTests(fetchSpy);
    expect(safeJiraProjectKey('eng_2')).toBe('ENG_2');
    expect(() => safeJiraProjectKey('ENG" OR project != "X')).toThrow(/projectKey/i);
    await expect(
      jiraAdapter.crawlPage('dev@example.com:tok', {
        id: 's-bad',
        kind: 'org',
        target: { baseUrl: 'https://acme.atlassian.net', projectKey: 'ENG" OR project != "X' },
        tenantKey: 'ENG',
      }, null),
    ).rejects.toThrow(/projectKey/i);
    expect(fetchSpy).not.toHaveBeenCalled();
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
});
