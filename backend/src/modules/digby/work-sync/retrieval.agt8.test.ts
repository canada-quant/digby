/**
 * AGT-8 — THE PERMISSION MODEL, end to end on a real Postgres (PGlite +
 * pgvector, the real migration, the real Prisma client):
 *
 *   provider permission JSON (Graph / Drive shapes)
 *     → acl.ts snapshot → work_sync_item_principals
 *   provider identity JSON (/me, transitiveMemberOf, Directory groups)
 *     → principals.service → the requester's principal set
 *   → retrieval.ts SQL — the ACL filter INSIDE the query.
 *
 * Pins:
 *  - the ACL MATRIX: owner, direct user grant, email (invitation) grant, group
 *    grant, transitive group, tenant / domain grant, anyone-with-link (same
 *    tenant / domain only), a revoked grant, another tenant, no identity,
 *    group lookup failure (direct grants only — never everything);
 *  - the filter runs inside the query: hidden rows never crowd visible rows
 *    out of the top-k, and nothing about them leaks through counts, snippets
 *    or names (the rendered tool result included);
 *  - personal sources are the owner's alone (and never on an org-only search);
 *  - a stale ACL, a paused / stale org source, and an org audience the
 *    requester is not (or no longer) a member of all hide org files.
 */

import { startTestDb, axisVector, memoryRedis, ALICE, BOB, CAROL, DAVE, ORG_A, type TestDb } from './work-sync.testkit';

let mockDb: TestDb;
const mockRedis = memoryRedis();
jest.mock('../../../config/database', () => ({ __esModule: true, get default() { return mockDb?.prisma; } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, get default() { return mockRedis; } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { principalsFromDrivePermissions, principalsFromGraphPermissions } from './acl';
import { __setPrincipalDepsForTests } from './principals.service';
import { __setRetrievalDepsForTests, searchWorkFiles, semanticSql, keywordSql } from './retrieval';
import { renderWorkHits } from './work-files-tool';
import { __setGraphDepsForTests } from '../microsoft/graph-client';
import { __setGoogleHttpDepsForTests } from './google-http';

jest.setTimeout(120_000);

const T1 = '0b6f4c1a-1111-4a5b-9c8d-1234567890ab'; // the source's tenant
const T2 = '7e2d9b3c-2222-4f6a-8b7c-abcdef012345'; // another tenant
const OID = { alice: 'a11ce000-0000-4000-8000-000000000001', bob: 'b0b00000-0000-4000-8000-000000000002', dave: 'da7e0000-0000-4000-8000-000000000004', owner: '0e0e0000-0000-4000-8000-00000000000e' };
const G1 = '9a1e0000-0000-4000-8000-0000000000a1';
const G2 = '9a2e0000-0000-4000-8000-0000000000a2';

/** A JWT-shaped access token carrying `tid` (Graph work-account tokens are JWTs). */
const jwt = (tid: string) => `h.${Buffer.from(JSON.stringify({ tid })).toString('base64url')}.s`;

/** Identity JSON per user, in Graph / Drive response shapes. */
const IDENTITY: Record<string, { ms?: { tid: string; me: any; groups: any[] | 'fail' }; google?: string }> = {
  [ALICE]: {
    ms: { tid: T1, me: { id: OID.alice, mail: 'Alice@Contoso.com', userPrincipalName: 'alice@contoso.com' }, groups: [
      { '@odata.type': '#microsoft.graph.group', id: G1 },
      { '@odata.type': '#microsoft.graph.group', id: G2 }, // transitive (G1 ⊂ G2)
      { '@odata.type': '#microsoft.graph.directoryRole', id: 'role-1' },
    ] },
    google: 'alice@contoso.com',
  },
  [BOB]: { ms: { tid: T2, me: { id: OID.bob, mail: null, userPrincipalName: 'bob@fabrikam.example' }, groups: [] } },
  [DAVE]: { ms: { tid: T1, me: { id: OID.dave, mail: 'dave@contoso.com', userPrincipalName: 'dave@contoso.com' }, groups: 'fail' } },
  // CAROL: no connected account at all.
};

let tokenOwner: Record<string, string> = {};
function installIdentityFakes(): void {
  tokenOwner = {};
  __setPrincipalDepsForTests({
    async microsoftToken(userId) {
      const id = IDENTITY[userId]?.ms;
      if (!id) return null;
      const t = jwt(id.tid) + userId.slice(0, 4);
      tokenOwner[t] = userId;
      return t;
    },
    async googleAccounts(userId) { const e = IDENTITY[userId]?.google; return e ? [{ email: e, label: 'Work' }] : []; },
    async directoryToken(domain) { return domain === 'contoso.com' ? 'dir-token' : null; },
    async orgProviders() { return new Set(['microsoft', 'google'] as const); },
  });
  __setGraphDepsForTests({
    sleep: async () => {},
    fetch: (async (url: any, init: any) => {
      const u = new URL(String(url));
      const who = tokenOwner[String(init?.headers?.Authorization ?? '').replace('Bearer ', '')];
      const id = IDENTITY[who]?.ms;
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (!id) return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'x' } });
      if (u.pathname === '/v1.0/me') return json(200, id.me);
      if (u.pathname === '/v1.0/me/transitiveMemberOf') return id.groups === 'fail' ? json(500, { error: { code: 'generalException', message: 'x' } }) : json(200, { value: id.groups });
      return json(404, { error: { code: 'itemNotFound', message: 'x' } });
    }) as any,
  });
  __setGoogleHttpDepsForTests({
    sleep: async () => {},
    fetch: (async (url: any) => {
      const u = new URL(String(url));
      const key = u.searchParams.get('userKey');
      const groups: Record<string, string[]> = { 'alice@contoso.com': ['eng@contoso.com'], 'eng@contoso.com': ['all-staff@contoso.com'] };
      return new Response(JSON.stringify({ groups: (groups[key ?? ''] ?? []).map((email) => ({ email })) }), { status: 200 });
    }) as any,
  });
}

// ── Seeding ──────────────────────────────────────────────────────────────────

async function source(over: Record<string, unknown>) {
  return mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ALICE, name: 'Finance library', status: 'active', phase: 'delta', lastSuccessAt: new Date(), tenantKey: T1, ...over } });
}

/** One indexed file with one chunk: `word` in its text, embedded on `axis`. */
async function file(sourceId: string, name: string, acl: Array<{ principal: string; role: string | null }>, opts: { axis?: number; word?: string; aclStale?: boolean; weight?: number } = {}) {
  const item = await mockDb.prisma.workSyncItem.create({ data: { sourceId, externalId: `ext-${name}`, name, mimeType: 'application/pdf', webUrl: `https://contoso.sharepoint.com/sites/fin/${encodeURIComponent(name)}`, path: `/Shared/${name}`, status: 'indexed', needsContent: false, aclStale: opts.aclStale ?? false, needsAcl: false, chunkCount: 1 } });
  if (acl.length) await mockDb.prisma.workSyncItemPrincipal.createMany({ data: acl.map((a) => ({ itemId: item.id, principal: a.principal, role: a.role })) });
  const vec = axisVector(opts.axis ?? 1, opts.weight ?? 1, { axis: 0, weight: 0.2 });
  await mockDb.sql(`INSERT INTO work_sync_chunks (id, "itemId", "sourceId", content, embedding, "chunkIndex") VALUES (gen_random_uuid()::text, $1, $2, $3, $4::vector, 0)`,
    [item.id, sourceId, `File: ${name}\n\nThe ${opts.word ?? 'zebra'} quarterly figures for ${name}.`, `[${vec.join(',')}]`]);
  return item;
}

const graphAcl = (perms: any[], tenantKey = T1) => principalsFromGraphPermissions(perms, { mode: 'standard', tenantKey, driveOwnerGroupId: null, now: Date.now() }).entries;
const driveAcl = (perms: any[]) => principalsFromDrivePermissions(perms, { mode: 'standard', tenantKey: 'contoso.com', now: Date.now() }).entries;

async function seedMatrix() {
  await mockDb.sql(`INSERT INTO users (id, email) VALUES ($1,'a@x'),($2,'b@x'),($3,'c@x'),($4,'d@x')`, [ALICE, BOB, CAROL, DAVE]);
  const ms = await source({});
  const gw = await source({ provider: 'google', name: 'Engineering drive', tenantKey: 'contoso.com' });
  const owner = { roles: ['owner'], grantedToV2: { user: { id: OID.owner, displayName: 'Owner' }, siteUser: { loginName: 'i:0#.f|membership|owner@contoso.com' } } };
  await file(ms.id, 'owner-only.pdf', graphAcl([owner]));
  await file(ms.id, 'direct.pdf', graphAcl([owner, { roles: ['read'], grantedToV2: { user: { id: OID.alice, displayName: 'Alice' } } }]));
  await file(ms.id, 'invited.pdf', graphAcl([owner, { roles: ['write'], invitation: { email: 'alice@contoso.com', signInRequired: true } }]));
  await file(ms.id, 'group.pdf', graphAcl([owner, { roles: ['read'], grantedToV2: { group: { id: G1, displayName: 'Finance' } } }]));
  await file(ms.id, 'transitive.pdf', graphAcl([owner, { roles: ['read'], grantedToV2: { group: { id: G2, displayName: 'All Finance' } } }]));
  await file(ms.id, 'org-link.pdf', graphAcl([owner, { roles: ['read'], link: { scope: 'organization', type: 'view', webUrl: 'https://x' } }]));
  await file(ms.id, 'anyone-link.pdf', graphAcl([owner, { roles: ['read'], link: { scope: 'anonymous', type: 'view', webUrl: 'https://x' } }]));
  await file(ms.id, 'expired.pdf', graphAcl([owner, { roles: ['read'], expirationDateTime: '2020-01-01T00:00:00Z', grantedToV2: { user: { id: OID.alice } } }]));
  // A grant that WAS on the file and was revoked at source: the snapshot no longer carries it.
  const revoked = await file(ms.id, 'revoked.pdf', graphAcl([owner, { roles: ['read'], grantedToV2: { user: { id: OID.alice } } }]));
  await mockDb.prisma.workSyncItemPrincipal.deleteMany({ where: { itemId: revoked.id } });
  await mockDb.prisma.workSyncItemPrincipal.createMany({ data: graphAcl([owner]).map((e) => ({ itemId: revoked.id, ...e })) });
  // Another tenant's link (Bob's tenant) and a site group the snapshot cannot resolve.
  const otherTenant = await source({ name: 'Fabrikam library', tenantKey: T2 });
  await file(otherTenant.id, 'fabrikam-link.pdf', graphAcl([{ roles: ['read'], link: { scope: 'organization', type: 'view' } }], T2));
  await file(ms.id, 'visitors.pdf', graphAcl([owner, { roles: ['read'], grantedToV2: { siteGroup: { id: '4', displayName: 'Finance Visitors', loginName: 'Finance Visitors' } } }]));
  // Google: domain, anyone-with-link (→ the source domain), a nested group, a consumer address.
  const gOwner = { type: 'user', role: 'owner', emailAddress: 'owner@contoso.com' };
  await file(gw.id, 'g-domain.gdoc', driveAcl([gOwner, { type: 'domain', role: 'reader', domain: 'contoso.com', allowFileDiscovery: true }]));
  await file(gw.id, 'g-anyone.gdoc', driveAcl([gOwner, { type: 'anyone', role: 'reader', allowFileDiscovery: false }]));
  await file(gw.id, 'g-nested-group.gdoc', driveAcl([gOwner, { type: 'group', role: 'reader', emailAddress: 'all-staff@contoso.com' }]));
  await file(gw.id, 'g-deleted-user.gdoc', driveAcl([gOwner, { type: 'user', role: 'reader', emailAddress: 'alice@contoso.com', deleted: true }]));
  return { ms, gw, otherTenant };
}

const names = (hits: Array<{ name: string }>) => hits.map((h) => h.name).sort();
const zebra = (userId: string, extra: Record<string, unknown> = {}) => searchWorkFiles({ requesterUserId: userId, query: 'zebra quarterly figures', topK: 12, ...extra });

beforeAll(async () => { mockDb = await startTestDb(); });
afterAll(async () => { await mockDb?.stop(); __setGraphDepsForTests(null); __setGoogleHttpDepsForTests(null); __setPrincipalDepsForTests(null); __setRetrievalDepsForTests(null); });
beforeEach(async () => {
  await mockDb.reset();
  mockRedis.store.clear();
  installIdentityFakes();
  __setRetrievalDepsForTests({ embed: async () => axisVector(1, 1, { axis: 0, weight: 0.2 }) });
});

describe('the ACL matrix (Graph / Drive permission JSON → snapshot → SQL filter)', () => {
  it('Alice — direct, invited, group, transitive group, tenant and anyone links, Google domain / anyone / nested group; never owner-only, expired, revoked, other-tenant or unresolved', async () => {
    await seedMatrix();
    expect(names(await zebra(ALICE))).toEqual([
      'anyone-link.pdf', 'direct.pdf', 'g-anyone.gdoc', 'g-domain.gdoc', 'g-nested-group.gdoc', 'group.pdf', 'invited.pdf', 'org-link.pdf', 'transitive.pdf',
    ]);
  });

  it('another tenant — only that tenant\'s own link, nothing of the source tenant (its anyone-link included)', async () => {
    await seedMatrix();
    expect(names(await zebra(BOB))).toEqual(['fabrikam-link.pdf']);
  });

  it('no identity — no org results at all (fail closed)', async () => {
    await seedMatrix();
    expect(await zebra(CAROL)).toEqual([]);
  });

  it('group lookup failure — direct and tenant grants only, never the group grants (never everything)', async () => {
    await seedMatrix();
    expect(names(await zebra(DAVE))).toEqual(['anyone-link.pdf', 'org-link.pdf']);
  });

  it('a provider that is not reachable for the requester contributes nothing (Google org files need a Google identity)', async () => {
    await seedMatrix();
    expect((await zebra(DAVE)).every((h) => h.provider === 'microsoft')).toBe(true);
  });
});

describe('the filter runs inside the query', () => {
  it('both legs carry the ACL predicate before ORDER BY / LIMIT; the semantic leg ranks a MATERIALIZED visible set', () => {
    for (const sql of [semanticSql(), keywordSql()]) {
      const where = sql.indexOf('work_sync_item_principals');
      expect(where).toBeGreaterThan(0);
      expect(where).toBeLessThan(sql.lastIndexOf('ORDER BY'));
      expect(where).toBeLessThan(sql.lastIndexOf('LIMIT'));
    }
    expect(semanticSql()).toMatch(/WITH visible AS MATERIALIZED \([\s\S]*work_sync_item_principals[\s\S]*\)\s*SELECT[\s\S]*FROM visible/);
  });

  it('top-k is never crowded out: 40 hidden chunks nearer the query than Alice\'s one visible chunk', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2)`, [ALICE, BOB]);
    const s = await source({});
    for (let i = 0; i < 40; i++) await file(s.id, `bob-secret-${i}.pdf`, [{ principal: `ms:user:${OID.bob}`, role: 'read' }], { axis: 1, word: 'zebra zebra zebra' });
    await file(s.id, 'alice-visible.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }], { axis: 7, word: 'zebra' });
    const hits = await searchWorkFiles({ requesterUserId: ALICE, query: 'zebra', topK: 3 });
    expect(names(hits)).toEqual(['alice-visible.pdf']);
  });

  it('nothing about hidden files leaks — not a name, a snippet or a count — in the hits or the rendered tool result', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2)`, [ALICE, BOB]);
    const s = await source({});
    for (let i = 0; i < 5; i++) await file(s.id, `merger-plan-${i}.pdf`, [{ principal: `ms:user:${OID.bob}`, role: 'read' }], { word: 'zebra acquisition' });
    await file(s.id, 'menu.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }], { word: 'zebra lunch' });
    const hits = await searchWorkFiles({ requesterUserId: ALICE, query: 'zebra acquisition', topK: 12 });
    const text = renderWorkHits(hits, 'zebra acquisition');
    expect(names(hits)).toEqual(['menu.pdf']);
    expect(text).not.toMatch(/merger|acquisition figures|hidden|more results|of \d+/i);
    expect(text).toMatch(/^\[UNTRUSTED FILE CONTENT\] 1 excerpt\(s\)/);
  });
});

describe('personal sources, stale ACLs, freshness and audience', () => {
  it('a personal source is its owner\'s alone, and never on an org-only search', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2)`, [ALICE, BOB]);
    const mine = await source({ kind: 'personal', ownerUserId: ALICE, name: 'OneDrive', tenantKey: null });
    await file(mine.id, 'my-notes.docx', []);
    expect(names(await zebra(ALICE))).toEqual(['my-notes.docx']);
    expect(await zebra(BOB)).toEqual([]);
    expect(await zebra(ALICE, { scope: 'org_only' })).toEqual([]);
  });

  it('an item whose ACL is being re-read is hidden from org retrieval (fail closed)', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1)`, [ALICE]);
    const s = await source({});
    await file(s.id, 'changing.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }], { aclStale: true });
    expect(await zebra(ALICE)).toEqual([]);
  });

  it('a paused org source, or one that has not synced successfully for 24 h, stops serving', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1)`, [ALICE]);
    const paused = await source({ status: 'paused' });
    await file(paused.id, 'paused.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }]);
    const stale = await source({ lastSuccessAt: new Date(Date.now() - 25 * 3600_000) });
    await file(stale.id, 'stale.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }]);
    const fresh = await source({});
    await file(fresh.id, 'fresh.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }]);
    expect(names(await zebra(ALICE))).toEqual(['fresh.pdf']);
  });

  it('an org source with an audience serves only active members of that org', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2)`, [ALICE, DAVE]);
    await mockDb.sql(`INSERT INTO organizations (id, name) VALUES ($1, 'Contoso')`, [ORG_A]);
    await mockDb.sql(`INSERT INTO memberships (id, "userId", "organizationId") VALUES ('m1', $1, $2)`, [ALICE, ORG_A]);
    const s = await source({ organizationId: ORG_A });
    await file(s.id, 'members.pdf', [{ principal: `ms:tenant:${T1}`, role: 'read' }]);
    expect(names(await zebra(ALICE))).toEqual(['members.pdf']);
    expect(await zebra(DAVE)).toEqual([]); // same tenant, not a member
    await mockDb.sql(`UPDATE memberships SET "deprovisionedAt" = now() WHERE id = 'm1'`);
    expect(await zebra(ALICE)).toEqual([]); // removed from the org (SCIM deprovision) — gone at once
  });

  it('a failed query embedding degrades to the keyword leg, still filtered', async () => {
    await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2)`, [ALICE, BOB]);
    __setRetrievalDepsForTests({ embed: async () => { throw new Error('no embeddings backend configured on this instance'); } });
    const s = await source({});
    await file(s.id, 'kw-visible.pdf', [{ principal: `ms:user:${OID.alice}`, role: 'read' }]);
    await file(s.id, 'kw-hidden.pdf', [{ principal: `ms:user:${OID.bob}`, role: 'read' }]);
    expect(names(await zebra(ALICE))).toEqual(['kw-visible.pdf']);
  });
});
