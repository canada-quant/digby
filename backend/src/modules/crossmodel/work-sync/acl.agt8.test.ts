/**
 * AGT-8 — the permission model's pure core and the principal resolver's
 * fail-closed rules (the SQL half is retrieval.agt8.test.ts).
 *
 * Pins:
 *  - permission modes: `exclude_links` drops sharing links (but keeps a
 *    "specific people" link's named people); `direct_only` keeps only grants
 *    that name a person;
 *  - anyone-with-link scopes to the source's OWN tenant / Workspace domain —
 *    never the personal-Microsoft-account tenant, never a consumer domain;
 *  - SharePoint site groups: the owning Microsoft 365 group's Members / Owners
 *    map to that group; anything else is unresolved (grants nothing, counted);
 *  - expired / deleted / published-view grants grant nothing;
 *  - principals are provider-scoped (a Google grant never matches a Microsoft UPN);
 *  - the resolver: no identity → nothing; group lookup failure → direct only;
 *    cached for the short TTL and dropped by purgePrincipalCache.
 */

jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: { get: async () => { throw new Error('down'); }, setEx: async () => { throw new Error('down'); }, del: async () => 0 } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { MSA_TENANT_ID, principalsForGoogle, principalsForMicrosoft, principalsFromDrivePermissions, principalsFromGraphPermissions } from './acl';
import { __setPrincipalDepsForTests, purgePrincipalCache, resolvePrincipals } from './principals.service';
import { __setGraphDepsForTests } from '../microsoft/graph-client';
import { WORK_SYNC_LIMITS, pathAllowed, cleanPathRules, extractFamily } from './work-sync-config';
import { classifySyncError } from './errors';

const T1 = '0b6f4c1a-1111-4a5b-9c8d-1234567890ab';
const NOW = Date.parse('2026-11-20T12:00:00Z');
const P = (s: { entries: Array<{ principal: string }> }) => s.entries.map((e) => e.principal);

const link = (scope: string) => ({ roles: ['read'], link: { scope, type: 'view' } });
const userGrant = (id: string) => ({ roles: ['read'], grantedToV2: { user: { id } } });
const groupGrant = (id: string) => ({ roles: ['write'], grantedToV2: { group: { id } } });
const peopleLink = { roles: ['read'], link: { scope: 'users', type: 'view' }, grantedToIdentitiesV2: [{ user: { id: 'u-named' }, siteUser: { loginName: 'i:0#.f|membership|named@contoso.com' } }] };

describe('Graph permissions → snapshot', () => {
  it('standard: users, groups, the tenant for org / anyone links, the named people of a people link', () => {
    const s = principalsFromGraphPermissions([userGrant('u1'), groupGrant('g1'), link('organization'), link('anonymous'), peopleLink, link('existingAccess')], { mode: 'standard', tenantKey: T1, now: NOW });
    expect(P(s)).toEqual(['ms:email:named@contoso.com', 'ms:group:g1', `ms:tenant:${T1}`, 'ms:user:u-named', 'ms:user:u1']);
    expect(s.unresolved).toBe(0);
  });
  it('exclude_links drops org / anyone links but keeps a people link\'s named people', () => {
    expect(P(principalsFromGraphPermissions([userGrant('u1'), link('organization'), link('anonymous'), peopleLink], { mode: 'exclude_links', tenantKey: T1, now: NOW })))
      .toEqual(['ms:email:named@contoso.com', 'ms:user:u-named', 'ms:user:u1']);
  });
  it('direct_only keeps only grants naming a person', () => {
    expect(P(principalsFromGraphPermissions([userGrant('u1'), groupGrant('g1'), link('organization'), peopleLink], { mode: 'direct_only', tenantKey: T1, now: NOW })))
      .toEqual(['ms:email:named@contoso.com', 'ms:user:u-named', 'ms:user:u1']);
  });
  it('a consumer drive (no tenant, or the MSA tenant) — links grant nothing and are counted unresolved', () => {
    for (const tenantKey of [null, MSA_TENANT_ID]) {
      const s = principalsFromGraphPermissions([link('anonymous')], { mode: 'standard', tenantKey, now: NOW });
      expect(s).toEqual({ entries: [], unresolved: 1 });
    }
  });
  it('site groups: the owning group\'s Members / Owners map to it; Visitors and custom groups are unresolved', () => {
    const sg = (name: string) => ({ roles: ['read'], grantedToV2: { siteGroup: { id: '5', displayName: name, loginName: name } } });
    const s = principalsFromGraphPermissions([sg('Finance Members'), sg('Finance Owners'), sg('Finance Visitors'), sg('Membres de Finance')], { mode: 'standard', tenantKey: T1, driveOwnerGroupId: 'grp-site', now: NOW });
    expect(P(s)).toEqual(['ms:group:grp-site']);
    expect(s.unresolved).toBe(2);
    expect(principalsFromGraphPermissions([sg('Finance Members')], { mode: 'standard', tenantKey: T1, driveOwnerGroupId: null, now: NOW }).unresolved).toBe(1);
  });
  it('expired grants grant nothing; DateTime.MinValue means no expiry', () => {
    const s = principalsFromGraphPermissions([{ ...userGrant('gone'), expirationDateTime: '2026-01-01T00:00:00Z' }, { ...userGrant('kept'), expirationDateTime: '0001-01-01T00:00:00Z' }], { mode: 'standard', tenantKey: T1, now: NOW });
    expect(P(s)).toEqual(['ms:user:kept']);
  });
  it('the strongest role wins per principal', () => {
    const s = principalsFromGraphPermissions([userGrant('u1'), { roles: ['owner'], grantedToV2: { user: { id: 'u1' } } }], { mode: 'standard', tenantKey: T1, now: NOW });
    expect(s.entries).toEqual([{ principal: 'ms:user:u1', role: 'owner' }]);
  });
});

describe('Drive permissions → snapshot', () => {
  const base = { mode: 'standard' as const, tenantKey: 'contoso.com', now: NOW };
  it('user, group, domain; anyone → the source domain', () => {
    const s = principalsFromDrivePermissions([
      { type: 'user', role: 'reader', emailAddress: 'Ann@Contoso.com' },
      { type: 'group', role: 'writer', emailAddress: 'eng@contoso.com' },
      { type: 'domain', role: 'reader', domain: 'partner.example' },
      { type: 'anyone', role: 'reader', allowFileDiscovery: false },
    ], base);
    expect(P(s)).toEqual(['gw:domain:contoso.com', 'gw:domain:partner.example', 'gw:email:ann@contoso.com', 'gw:group:eng@contoso.com']);
  });
  it('a consumer source domain: anyone grants nothing; a gmail.com "domain" grant is never a principal', () => {
    const s = principalsFromDrivePermissions([{ type: 'anyone', role: 'reader' }, { type: 'domain', role: 'reader', domain: 'gmail.com' }], { ...base, tenantKey: 'gmail.com' });
    expect(s).toEqual({ entries: [], unresolved: 2 });
  });
  it('deleted accounts, expired grants and published views grant nothing; modes apply', () => {
    const perms = [
      { type: 'user', role: 'reader', emailAddress: 'gone@contoso.com', deleted: true },
      { type: 'user', role: 'reader', emailAddress: 'old@contoso.com', expirationTime: '2026-01-01T00:00:00Z' },
      { type: 'anyone', role: 'reader', view: 'published' },
      { type: 'group', role: 'reader', emailAddress: 'eng@contoso.com' },
      { type: 'domain', role: 'reader', domain: 'contoso.com', allowFileDiscovery: false },
    ];
    expect(P(principalsFromDrivePermissions(perms, base))).toEqual(['gw:domain:contoso.com', 'gw:group:eng@contoso.com']);
    expect(P(principalsFromDrivePermissions(perms, { ...base, mode: 'exclude_links' }))).toEqual(['gw:group:eng@contoso.com']);
    expect(P(principalsFromDrivePermissions(perms, { ...base, mode: 'direct_only' }))).toEqual([]);
  });
});

describe('identities → principals (provider-scoped)', () => {
  it('Microsoft: object id, mail / UPN, the tenant (never the MSA tenant), groups', () => {
    expect(principalsForMicrosoft({ oid: 'OID-1', emails: ['A@Contoso.com', 'not an email'], tenantId: T1, groups: ['G1'] }).sort())
      .toEqual(['ms:email:a@contoso.com', 'ms:group:g1', `ms:tenant:${T1}`, 'ms:user:oid-1']);
    expect(principalsForMicrosoft({ oid: 'x', emails: [], tenantId: MSA_TENANT_ID, groups: null })).toEqual(['ms:user:x']);
  });
  it('Google: the address, its Workspace domain (never a consumer domain), groups', () => {
    expect(principalsForGoogle({ emails: ['ann@contoso.com'], groups: ['eng@contoso.com'] }).sort()).toEqual(['gw:domain:contoso.com', 'gw:email:ann@contoso.com', 'gw:group:eng@contoso.com']);
    expect(principalsForGoogle({ emails: ['ann@gmail.com'], groups: null })).toEqual(['gw:email:ann@gmail.com']);
  });
  it('a Google grant to an address never matches the same address as a Microsoft UPN', () => {
    const msUser = principalsForMicrosoft({ oid: 'o', emails: ['ann@contoso.com'], tenantId: null, groups: [] });
    expect(msUser).not.toContain('gw:email:ann@contoso.com');
  });
});

describe('the resolver fails closed and caches briefly', () => {
  let clock = NOW;
  let graphCalls = 0;
  let meStatus = 200;
  let groupsStatus = 200;
  beforeEach(() => {
    clock = NOW; graphCalls = 0; meStatus = 200; groupsStatus = 200;
    __setPrincipalDepsForTests({
      microsoftToken: async (u) => (u === 'with-ms' ? `h.${Buffer.from(JSON.stringify({ tid: T1 })).toString('base64url')}.s` : null),
      googleAccounts: async () => [],
      directoryToken: async () => null,
      orgProviders: async () => new Set(['microsoft'] as const),
      now: () => clock,
    });
    __setGraphDepsForTests({
      sleep: async () => {},
      fetch: (async (url: any) => {
        graphCalls += 1;
        const p = new URL(String(url)).pathname;
        if (p.endsWith('/me')) return new Response(JSON.stringify(meStatus === 200 ? { id: 'oid-1', userPrincipalName: 'a@contoso.com' } : { error: { code: 'x' } }), { status: meStatus });
        return new Response(JSON.stringify(groupsStatus === 200 ? { value: [{ '@odata.type': '#microsoft.graph.group', id: 'g1' }] } : { error: { code: 'x' } }), { status: groupsStatus });
      }) as any,
    });
  });
  afterAll(() => { __setPrincipalDepsForTests(null); __setGraphDepsForTests(null); });

  it('no connected account → no principals', async () => {
    expect((await resolvePrincipals('no-ms')).principals).toEqual([]);
  });
  it('the identity call fails → no principals (no org results)', async () => {
    meStatus = 403;
    const r = await resolvePrincipals('with-ms');
    expect(r.principals).toEqual([]);
    expect(r.microsoft.identity).toBe('no_identity');
  });
  it('only the group lookup fails → direct principals only', async () => {
    groupsStatus = 500;
    const r = await resolvePrincipals('with-ms');
    expect(r.principals.sort()).toEqual(['ms:email:a@contoso.com', `ms:tenant:${T1}`, 'ms:user:oid-1']);
    expect(r.microsoft.groups).toBe('failed');
  });
  it('cached for the TTL (Redis down → in-process copy), re-resolved after it, dropped by purge', async () => {
    await resolvePrincipals('with-ms');
    const first = graphCalls;
    await resolvePrincipals('with-ms');
    expect(graphCalls).toBe(first);
    clock += WORK_SYNC_LIMITS.principalTtlMs + 1;
    await resolvePrincipals('with-ms');
    expect(graphCalls).toBeGreaterThan(first);
    const second = graphCalls;
    await purgePrincipalCache('with-ms');
    await resolvePrincipals('with-ms');
    expect(graphCalls).toBeGreaterThan(second);
  });
});

describe('rules, families and error codes', () => {
  it('include / exclude paths: excludes win, includes narrow, an unknown path passes only without rules', () => {
    const inc = cleanPathRules(['Finance/', '/finance', ' /Legal ']);
    expect(inc).toEqual(['/finance', '/legal']);
    expect(pathAllowed('/Finance/Q3/plan.docx', inc, ['/finance/q3'])).toBe(false);
    expect(pathAllowed('/Finance/Q4/plan.docx', inc, ['/finance/q3'])).toBe(true);
    expect(pathAllowed('/Financials/x.pdf', inc, [])).toBe(false);
    expect(pathAllowed(null, [], [])).toBe(true);
    expect(pathAllowed(null, [], ['/x'])).toBe(false);
  });
  it('file families: documents, PDFs, sheets, slides and Google-native files; images are not indexed', () => {
    expect(extractFamily('application/vnd.google-apps.spreadsheet', 'x')).toBe('gsheet');
    expect(extractFamily('application/octet-stream', 'deck.PPTX')).toBe('pptx');
    expect(extractFamily('image/png', 'x.png')).toBeNull();
  });
  it('errors map to a fixed vocabulary carrying Retry-After', () => {
    expect(classifySyncError({ status: 429, retryAfterMs: 5000 })).toEqual({ code: 'throttled', retryAfterMs: 5000 });
    expect(classifySyncError({ status: 410 })).toEqual({ code: 'cursor_reset' });
    expect(classifySyncError(new Error('boom'))).toEqual({ code: 'internal' });
  });
});
