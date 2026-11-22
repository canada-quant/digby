/**
 * AGT-8 — the work-sync routes over real HTTP on a real Postgres (PGlite),
 * and the PURGE paths.
 *
 * Pins:
 *  - personal routes act on the caller's own sources (someone else's is 404);
 *    turning sync on answers needsConsent + the exact missing scopes and why;
 *  - admin routes are admin-only (403 ADMIN_ONLY), Digby Kids are 403 on every
 *    route, and validation refuses unknown fields and malformed ids;
 *  - air-gap: the status says unavailable, starting / resuming / connecting
 *    answers 409 AIRGAP, and the cron does nothing;
 *  - purge: turning sync off / disconnecting a source deletes its items, ACL
 *    rows and chunks; disconnecting the provider purges the personal source
 *    and stops the org sources that account connected; removal from an org
 *    pauses the sources that member connected for it and drops their cached
 *    principals; deleting the account cascades everything.
 */

import { startTestDb, memoryRedis, ALICE, BOB, KID, ADMIN, ORG_A, type TestDb } from './work-sync.testkit';

let mockDb: TestDb;
const mockRedis = memoryRedis();
jest.mock('../../../config/database', () => ({ __esModule: true, get default() { return mockDb?.prisma; } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, get default() { return mockRedis; } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../../middleware/auth', () => ({
  rejectChild: (req: any, res: any, next: any) =>
    req.user?.isChild ? res.status(403).json({ error: 'This feature is not available on a child account.', code: 'CHILD_ACCOUNT_FORBIDDEN' }) : next(),
}));
// The sync run itself is covered by sync-engine.agt8.test.ts — here it is a recorded no-op.
const mockRuns: string[] = [];
jest.mock('./sync-engine', () => {
  const actual = jest.requireActual('./sync-engine');
  return { ...actual, runSource: async (id: string) => { mockRuns.push(id); return { sourceId: id, outcome: 'ok', pages: 0, changes: 0, removed: 0, aclRefreshed: 0, indexed: 0, skipped: 0, swept: 0 }; } };
});

import express, { Express, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';
import router from './work-sync.routes';
import { purgeForAccountDeletion, purgeForDisconnect, purgeForOrgRemoval, runWorkSyncCronOnce } from './work-sync.service';

jest.setTimeout(120_000);

let server: Server;
let base: string;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: any, res, next) => {
    const uid = req.header('x-test-user');
    if (!uid) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: uid, userId: uid, role: uid === ADMIN ? 'ADMIN' : 'USER', isChild: uid === KID, email: `${uid}@x.test` };
    next();
  });
  app.use('/api/crossmodel', router);
  // The app's error handler maps a validation failure to 400 (middleware/validate passes the ZodError on).
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Validation error' });
    console.error(err);
    return res.status(500).json({ error: 'Internal' });
  });
  return app;
}

async function call(method: string, path: string, user: string | null, body?: unknown) {
  const res = await fetch(`${base}/api/crossmodel${path}`, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json: any = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

async function seedSyncedItem(sourceId: string) {
  const it = await mockDb.prisma.workSyncItem.create({ data: { sourceId, externalId: `x-${Math.random()}`, name: 'f.pdf', mimeType: 'application/pdf', status: 'indexed', aclStale: false, needsAcl: false, needsContent: false } });
  await mockDb.prisma.workSyncItemPrincipal.create({ data: { itemId: it.id, principal: 'ms:user:x' } });
  await mockDb.sql(`INSERT INTO work_sync_chunks (id, "itemId", "sourceId", content, "chunkIndex") VALUES (gen_random_uuid()::text, $1, $2, 'c', 0)`, [it.id, sourceId]);
  return it;
}
const count = async (table: string) => (await mockDb.sql(`SELECT count(*)::int AS n FROM ${table}`))[0].n;

beforeAll(async () => {
  mockDb = await startTestDb();
  server = buildApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await mockDb?.stop(); });
beforeEach(async () => {
  await mockDb.reset();
  mockRuns.length = 0;
  mockRedis.store.clear();
  delete process.env.DIGBY_AIRGAP;
  process.env.MS_GRAPH_CLIENT_ID = 'test-client-id';
  await mockDb.sql(`INSERT INTO users (id) VALUES ($1),($2),($3),($4)`, [ALICE, BOB, KID, ADMIN]);
  await mockDb.sql(`INSERT INTO microsoft_oauth_tokens (id, "userId", email, scopes) VALUES ('m1', $1, 'alice@contoso.com', ARRAY['offline_access','user.read','mail.readwrite','mail.send'])`, [ALICE]);
  await mockDb.sql(`INSERT INTO microsoft_oauth_tokens (id, "userId", email, scopes) VALUES ('m2', $1, 'admin@contoso.com', ARRAY['offline_access','user.read','files.readwrite.all','sites.read.all'])`, [ADMIN]);
});
afterAll(() => { delete process.env.MS_GRAPH_CLIENT_ID; });

describe('personal "Sync my files"', () => {
  it('turning it on without the scope answers needsConsent with exactly the missing scope and why — and creates the source waiting for consent', async () => {
    const r = await call('POST', '/work-sync/personal', ALICE, { provider: 'microsoft' });
    expect(r.status).toBe(200);
    expect(r.body.data.needsConsent).toBe(true);
    expect(r.body.data.missingScopes).toEqual([expect.objectContaining({ scope: 'Files.Read', why: expect.stringMatching(/OneDrive/) })]);
    expect(r.body.data.source).toMatchObject({ kind: 'personal', provider: 'microsoft', status: 'needs_consent' });
    expect(mockRuns).toEqual([]); // nothing runs before consent
    const s = await call('GET', '/work-sync/status', ALICE);
    expect(s.body.data).toMatchObject({ available: true, airgap: false, microsoft: { connected: true, enabledFeatures: ['mail'], missingScopes: [expect.objectContaining({ scope: 'Files.Read' })] } });
    expect(JSON.stringify(s.body)).not.toMatch(/cursor|accessToken|refreshToken/);
  });

  it('with the scope already granted it starts at once; pause / resume / re-sync are the owner\'s alone', async () => {
    await mockDb.sql(`UPDATE microsoft_oauth_tokens SET scopes = ARRAY['offline_access','user.read','files.readwrite.all'] WHERE "userId" = $1`, [ALICE]);
    const on = await call('POST', '/work-sync/personal', ALICE, { provider: 'microsoft' });
    expect(on.body.data).toMatchObject({ needsConsent: false, source: { status: 'active' } });
    const id = on.body.data.source.id;
    await new Promise((r) => setTimeout(r, 20));
    expect(mockRuns).toContain(id);
    expect((await call('PATCH', `/work-sync/personal/${id}`, ALICE, { paused: true })).body.data.status).toBe('paused');
    expect((await call('PATCH', `/work-sync/personal/${id}`, BOB, { paused: false })).status).toBe(404);
    expect((await call('DELETE', `/work-sync/personal/${id}`, BOB)).status).toBe(404);
    expect((await call('POST', `/work-sync/personal/${id}/resync`, ALICE)).status).toBe(200);
  });

  it('turning sync off purges the source, its items, ACL rows and chunks', async () => {
    const src = await mockDb.prisma.workSyncSource.create({ data: { kind: 'personal', provider: 'microsoft', ownerUserId: ALICE, name: 'OneDrive' } });
    await seedSyncedItem(src.id);
    expect((await call('DELETE', `/work-sync/personal/${src.id}`, ALICE)).status).toBe(200);
    expect([await count('work_sync_sources'), await count('work_sync_items'), await count('work_sync_item_principals'), await count('work_sync_chunks')]).toEqual([0, 0, 0, 0]);
  });

  it('validation: unknown provider, unknown fields and malformed ids are refused', async () => {
    expect((await call('POST', '/work-sync/personal', ALICE, { provider: 'dropbox' })).status).toBe(400);
    expect((await call('POST', '/work-sync/personal', ALICE, { provider: 'microsoft', scopes: ['Directory.ReadWrite.All'] })).status).toBe(400);
    expect((await call('PATCH', '/work-sync/personal/not-a-uuid', ALICE, { paused: true })).status).toBe(400);
  });

  it('Google needs a connected account', async () => {
    expect((await call('POST', '/work-sync/personal', ALICE, { provider: 'google' })).body).toMatchObject({ code: 'NOT_CONNECTED' });
  });
});

describe('posture', () => {
  it('Digby Kids are 403 on every route; admin routes are admin-only', async () => {
    for (const [m, p, b] of [['GET', '/work-sync/status'], ['POST', '/work-sync/personal', { provider: 'microsoft' }], ['GET', '/work-sync/admin/sources']] as const) {
      expect((await call(m, p, KID, b)).body).toMatchObject({ code: 'CHILD_ACCOUNT_FORBIDDEN' });
    }
    expect((await call('GET', '/work-sync/admin/sources', ALICE)).body).toMatchObject({ code: 'ADMIN_ONLY' });
    expect((await call('POST', '/work-sync/admin/sources', ALICE, { provider: 'microsoft', target: { driveId: 'b!abc' } })).status).toBe(403);
  });

  it('air-gap: unavailable in the status; enabling, resuming and connecting refuse with 409 AIRGAP; the cron is off', async () => {
    process.env.DIGBY_AIRGAP = '1';
    expect((await call('GET', '/work-sync/status', ALICE)).body.data).toMatchObject({ available: false, airgap: true });
    expect((await call('POST', '/work-sync/personal', ALICE, { provider: 'microsoft' })).body).toMatchObject({ code: 'AIRGAP' });
    expect((await call('POST', '/work-sync/admin/sources', ADMIN, { provider: 'microsoft', target: { driveId: 'b!abc' } })).body).toMatchObject({ code: 'AIRGAP' });
    expect(await runWorkSyncCronOnce()).toBe('work sync: off (air-gap)');
  });
});

describe('admin work sources', () => {
  it('connect, edit rules / permission mode / audience, re-crawl, pause and disconnect', async () => {
    await mockDb.sql(`INSERT INTO organizations (id, name, personal) VALUES ($1, 'Contoso', false)`, [ORG_A]);
    const created = await call('POST', '/work-sync/admin/sources', ADMIN, {
      provider: 'microsoft', name: 'Finance', target: { siteId: 'contoso.sharepoint.com,1,2', driveId: 'b!lib' },
      includePaths: ['/Finance/', 'Finance'], excludePaths: ['/Finance/HR'], permissionMode: 'exclude_links', organizationId: ORG_A,
    });
    expect(created.status).toBe(201);
    const s = created.body.data.source;
    expect(s).toMatchObject({ kind: 'org', status: 'active', includePaths: ['/finance'], excludePaths: ['/finance/hr'], permissionMode: 'exclude_links', organizationId: ORG_A });
    const list = await call('GET', '/work-sync/admin/sources', ADMIN);
    expect(list.body.data).toMatchObject({ available: true, sources: [expect.objectContaining({ id: s.id })], orgs: [{ id: ORG_A, name: 'Contoso' }] });
    expect(list.body.data.connections.microsoft).toMatchObject({ connected: true, missingScopes: [] });
    const item = await seedSyncedItem(s.id);
    const mode = await call('PATCH', `/work-sync/admin/sources/${s.id}`, ADMIN, { permissionMode: 'direct_only' });
    expect(mode.body.data.permissionMode).toBe('direct_only');
    expect(await mockDb.prisma.workSyncItem.findUnique({ where: { id: item.id } })).toMatchObject({ aclStale: true, needsAcl: true }); // hidden until re-read under the new mode
    expect((await call('POST', `/work-sync/admin/sources/${s.id}/recrawl`, ADMIN)).body.data.phase).toBe('crawl');
    expect((await call('PATCH', `/work-sync/admin/sources/${s.id}`, ADMIN, { paused: true })).body.data.status).toBe('paused');
    expect((await call('PATCH', `/work-sync/admin/sources/${s.id}`, ADMIN, {})).status).toBe(400);
    expect((await call('DELETE', `/work-sync/admin/sources/${s.id}`, ADMIN)).status).toBe(200);
    expect([await count('work_sync_sources'), await count('work_sync_chunks')]).toEqual([0, 0]);
  });

  it('raising a cap re-queues the files the old cap skipped', async () => {
    const s = await mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ADMIN, name: 'Lib', maxItems: 1 } });
    const skipped = await mockDb.prisma.workSyncItem.create({ data: { sourceId: s.id, externalId: 'x', name: 'f.pdf', mimeType: 'application/pdf', status: 'skipped', skipReason: 'count_cap', needsContent: false } });
    const typeSkipped = await mockDb.prisma.workSyncItem.create({ data: { sourceId: s.id, externalId: 'y', name: 'p.png', mimeType: 'image/png', status: 'skipped', skipReason: 'type', needsContent: false } });
    expect((await call('PATCH', `/work-sync/admin/sources/${s.id}`, ADMIN, { maxItems: 500 })).body.data.maxItems).toBe(500);
    expect(await mockDb.prisma.workSyncItem.findUnique({ where: { id: skipped.id } })).toMatchObject({ status: 'pending', needsContent: true });
    expect(await mockDb.prisma.workSyncItem.findUnique({ where: { id: typeSkipped.id } })).toMatchObject({ status: 'skipped', skipReason: 'type' });
  });

  it('a connection without the org scopes is created waiting for consent, with the scopes and why', async () => {
    await mockDb.sql(`UPDATE microsoft_oauth_tokens SET scopes = ARRAY['offline_access','user.read'] WHERE "userId" = $1`, [ADMIN]);
    const r = await call('POST', '/work-sync/admin/sources', ADMIN, { provider: 'microsoft', target: { driveId: 'b!lib' } });
    expect(r.body.data).toMatchObject({ needsConsent: true, source: { status: 'needs_consent' } });
    expect(r.body.data.missingScopes.map((n: any) => n.scope)).toEqual(['Files.Read.All', 'Sites.Read.All']);
  });
});

describe('the worker cron', () => {
  it('runs due sources only: first syncs and stale deltas — never paused, backing-off or freshly synced ones', async () => {
    const mk = (over: Record<string, unknown>) => mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ADMIN, name: 'x', ...over } });
    const crawl = await mk({ phase: 'crawl', lastSyncAt: new Date() });
    const stale = await mk({ phase: 'delta', lastSyncAt: new Date(Date.now() - 10 * 60_000) });
    await mk({ phase: 'delta', lastSyncAt: new Date() }); // fresh
    await mk({ phase: 'crawl', status: 'paused' });
    await mk({ phase: 'crawl', backoffUntil: new Date(Date.now() + 60_000) });
    const summary = await runWorkSyncCronOnce();
    expect(mockRuns.sort()).toEqual([crawl.id, stale.id].sort());
    expect(summary).toMatch(/^work sync: 2\/2 source\(s\) ran/);
    expect(summary.length).toBeLessThanOrEqual(200);
  });
});

describe('purge paths', () => {
  it('disconnecting the provider purges the personal source and stops the org sources that account connected', async () => {
    const personal = await mockDb.prisma.workSyncSource.create({ data: { kind: 'personal', provider: 'microsoft', ownerUserId: ALICE, name: 'OneDrive' } });
    await seedSyncedItem(personal.id);
    const org = await mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ALICE, name: 'Lib', status: 'active' } });
    await mockRedis.setEx(`worksync:principals:v1:${ALICE}`, 600, '{"principals":["ms:user:x"]}');
    await purgeForDisconnect(ALICE, 'microsoft');
    expect(await mockDb.prisma.workSyncSource.findUnique({ where: { id: personal.id } })).toBeNull();
    expect(await count('work_sync_chunks')).toBe(0);
    expect(await mockDb.prisma.workSyncSource.findUnique({ where: { id: org.id } })).toMatchObject({ status: 'error', lastError: 'not_connected' });
    expect(await mockRedis.get(`worksync:principals:v1:${ALICE}`)).toBeNull();
  });

  it('removal from an org pauses the sources that member connected for it and drops their cached principals', async () => {
    const forOrg = await mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: BOB, organizationId: ORG_A, name: 'Lib', status: 'active' } });
    const other = await mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: BOB, name: 'Instance lib', status: 'active' } });
    await mockRedis.setEx(`worksync:principals:v1:${BOB}`, 600, '{}');
    await purgeForOrgRemoval(BOB, ORG_A);
    expect(await mockDb.prisma.workSyncSource.findUnique({ where: { id: forOrg.id } })).toMatchObject({ status: 'paused' });
    expect(await mockDb.prisma.workSyncSource.findUnique({ where: { id: other.id } })).toMatchObject({ status: 'active' });
    expect(await mockRedis.get(`worksync:principals:v1:${BOB}`)).toBeNull();
  });

  it('deleting the account cascades every source, item, ACL row and chunk; the principal cache goes too', async () => {
    const s = await mockDb.prisma.workSyncSource.create({ data: { kind: 'personal', provider: 'microsoft', ownerUserId: ALICE, name: 'OneDrive' } });
    await seedSyncedItem(s.id);
    const org = await mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ADMIN, name: 'Lib' } }); // principals are cached only while an org source exists
    await mockRedis.setEx(`worksync:principals:v1:${ALICE}`, 600, '{}');
    await mockDb.sql('DELETE FROM users WHERE id = $1', [ALICE]);
    await purgeForAccountDeletion(ALICE);
    expect(await mockDb.sql('SELECT id FROM work_sync_sources')).toEqual([{ id: org.id }]);
    expect([await count('work_sync_items'), await count('work_sync_item_principals'), await count('work_sync_chunks')]).toEqual([0, 0, 0]);
    expect(await mockRedis.get(`worksync:principals:v1:${ALICE}`)).toBeNull();
  });

  it('the purge hooks are wired: provider disconnects, org removal and account deletion', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (p: string) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');
    expect(read('crossmodel/microsoft/microsoft-oauth.controller.ts')).toContain("purgeForDisconnect(userId, 'microsoft')");
    expect(read('crossmodel/google/google-oauth.controller.ts')).toContain("purgeForDisconnect(userId, 'google', label)");
    expect(read('crossmodel/org/org-members.routes.ts')).toContain('purgeForOrgRemoval(targetUserId, orgId)');
    expect(read('auth/auth.service.ts')).toContain('purgeForAccountDeletion(userId)');
  });
});
