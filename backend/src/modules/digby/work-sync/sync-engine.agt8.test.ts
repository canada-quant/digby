/**
 * AGT-8 — the SYNC ENGINE end to end: the REAL provider adapters talking to
 * fake Graph v1.0 / Drive v3 servers that answer in the documented response
 * shapes (driveItem delta with @odata.nextLink / @odata.deltaLink, the
 * `deleted` facet, 410 Gone; changes.getStartPageToken, files.list,
 * changes.list with nextPageToken / newStartPageToken, `removed`, trashed;
 * permissions.list), on a real Postgres (PGlite) with the real migration.
 *
 * Pins, for BOTH providers:
 *  - crawl → delta; the cursor is persisted per page and a run resumes from it;
 *  - deletes (deleted facet / removed / trashed) leave the index at once;
 *  - a permission change propagates on the next delta, and the item is HIDDEN
 *    from org retrieval from the moment the delta reports it until its ACL is
 *    re-read — even when that re-read fails (the revocation window is the
 *    delta interval, not the re-read);
 *  - 429 / 503 with Retry-After parks the source until then (cursor kept);
 *  - Graph 410 → full re-crawl, and the sweep drops what it no longer returns;
 *  - the periodic ACL sweep catches a permission removed without a delta entry;
 *  - caps (type, size, count) and include / exclude paths;
 *  - a personal source never reads permissions (owner-only by construction).
 */

import { startTestDb, memoryRedis, ALICE, BOB, type TestDb } from './work-sync.testkit';

let mockDb: TestDb;
const mockRedis = memoryRedis();
jest.mock('../../../config/database', () => ({ __esModule: true, get default() { return mockDb?.prisma; } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, get default() { return mockRedis; } }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { __setEngineDepsForTests, requestRecrawl, runSource, reapplyPathRules } from './sync-engine';
import { __setIndexerDepsForTests } from './indexer';
import { __setGraphDepsForTests } from '../microsoft/graph-client';
import { __setGoogleHttpDepsForTests } from './google-http';
import { WORK_SYNC_LIMITS } from './work-sync-config';
import loggerMock from '../../../utils/logger';

jest.setTimeout(120_000);

const T1 = '0b6f4c1a-1111-4a5b-9c8d-1234567890ab';
const OID_ALICE = 'a11ce000-0000-4000-8000-000000000001';
const OID_BOB = 'b0b00000-0000-4000-8000-000000000002';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const DRIVE = 'https://www.googleapis.com/drive/v3';

let clock = Date.parse('2026-11-20T12:00:00Z');
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const graphError = (status: number, code: string, headers: Record<string, string> = {}) => json(status, { error: { code, message: 'File "Secret plan.docx" could not be read' } }, headers);

// ── A fake Graph drive ───────────────────────────────────────────────────────

interface FakeItem { id: string; name: string; parent: string | null; folder?: boolean; root?: boolean; mime?: string; size?: number; hash?: string; text?: string; perms: any[] }

class FakeGraph {
  items = new Map<string, FakeItem>();
  /** delta token → what that call returns (an explicit, scripted feed). */
  feed: Record<string, { ids: string[]; deleted?: string[]; next?: string; delta?: string; status?: number; headers?: Record<string, string> }> = {};
  calls: string[] = [];
  permFail = new Set<string>();
  constructor(public driveId = 'drive-fin') {}
  add(it: FakeItem) { this.items.set(it.id, it); }
  driveItem(it: FakeItem) {
    return {
      id: it.id, name: it.name, eTag: `"{${it.id}},1"`, lastModifiedDateTime: '2026-11-01T10:00:00Z', webUrl: `https://contoso.sharepoint.com/sites/fin/Shared%20Documents/${encodeURIComponent(it.name)}`,
      parentReference: it.parent ? { driveId: this.driveId, driveType: 'documentLibrary', id: it.parent } : { driveId: this.driveId, driveType: 'documentLibrary' },
      ...(it.root ? { root: {} } : {}),
      ...(it.folder || it.root ? { folder: { childCount: 1 } } : { file: { mimeType: it.mime ?? 'text/plain', hashes: { quickXorHash: it.hash ?? `h-${it.id}` } }, size: it.size ?? 100 }),
    };
  }
  fetch = (async (url: any) => {
    const u = new URL(String(url));
    const p = u.pathname.replace('/v1.0', '');
    this.calls.push(`${p}${u.search}`);
    if (p === `/drives/${this.driveId}` || p === '/me/drive') return json(200, { id: this.driveId, name: 'Documents', driveType: 'documentLibrary', owner: { group: { id: 'grp-site', displayName: 'Finance' } } });
    if (p === `/drives/${this.driveId}/root/delta`) {
      const token = u.searchParams.get('token') ?? 'start';
      const f = this.feed[token];
      if (!f) return graphError(500, 'noFeed');
      if (f.status) return graphError(f.status, f.status === 410 ? 'resyncRequired' : 'activityLimitReached', f.headers ?? {});
      const value = [...f.ids.map((id) => this.driveItem(this.items.get(id)!)), ...(f.deleted ?? []).map((id) => ({ id, deleted: { state: 'deleted' }, parentReference: { driveId: this.driveId } }))];
      return json(200, { value, ...(f.next ? { '@odata.nextLink': `${GRAPH}/drives/${this.driveId}/root/delta?token=${f.next}` } : {}), ...(f.delta ? { '@odata.deltaLink': `${GRAPH}/drives/${this.driveId}/root/delta?token=${f.delta}` } : {}) });
    }
    let m = p.match(/^\/drives\/[^/]+\/items\/([^/]+)\/permissions$/);
    if (m) {
      if (this.permFail.has(m[1])) return graphError(503, 'serviceNotAvailable', { 'Retry-After': '600' });
      const it = this.items.get(m[1]);
      return it ? json(200, { value: it.perms }) : graphError(404, 'itemNotFound');
    }
    m = p.match(/^\/drives\/[^/]+\/items\/([^/]+)\/content$/);
    if (m) return new Response(null, { status: 302, headers: { location: `https://files.contoso.example/dl/${m[1]}` } });
    if (u.host === 'files.contoso.example') {
      const it = this.items.get(u.pathname.split('/').pop()!);
      return it ? new Response(it.text ?? `zebra text of ${it.id}`, { status: 200, headers: { 'content-length': String(Buffer.byteLength(it.text ?? `zebra text of ${it.id}`)) } }) : new Response('', { status: 404 });
    }
    m = p.match(/^\/drives\/[^/]+\/items\/([^/]+)$/);
    if (m) { const it = this.items.get(m[1]); return it ? json(200, this.driveItem(it)) : graphError(404, 'itemNotFound'); }
    return graphError(404, 'unknownPath');
  }) as any;
}

// ── A fake shared drive ──────────────────────────────────────────────────────

interface FakeFile { id: string; name: string; mime: string; parents: string[]; size?: number; md5?: string; trashed?: boolean; text?: string; perms: any[] }

class FakeDrive {
  files = new Map<string, FakeFile>();
  filesPages: Record<string, { ids: string[]; next?: string }> = {};
  changes: Record<string, { items: Array<{ fileId: string; removed?: boolean }>; next?: string; fresh?: string; status?: number; headers?: Record<string, string> }> = {};
  calls: string[] = [];
  add(f: FakeFile) { this.files.set(f.id, f); }
  file(f: FakeFile) {
    return { id: f.id, name: f.name, mimeType: f.mime, parents: f.parents, ...(f.size !== undefined ? { size: String(f.size) } : {}), ...(f.md5 ? { md5Checksum: f.md5 } : {}), version: '7', modifiedTime: '2026-11-01T10:00:00.000Z', webViewLink: `https://docs.google.com/d/${f.id}/view`, trashed: !!f.trashed, driveId: 'sd-eng' };
  }
  fetch = (async (url: any) => {
    const u = new URL(String(url));
    const p = u.pathname.replace('/drive/v3', '');
    this.calls.push(`${p}?${u.searchParams.toString()}`);
    if (p === '/drives/sd-eng') return json(200, { id: 'sd-eng', name: 'Engineering' });
    if (p === '/about') return json(200, { user: { emailAddress: 'admin@contoso.com' } });
    if (p === '/changes/startPageToken') return json(200, { kind: 'drive#startPageToken', startPageToken: '100' });
    if (p === '/files') {
      const page = this.filesPages[u.searchParams.get('pageToken') ?? 'first'];
      return json(200, { files: page.ids.map((id) => this.file(this.files.get(id)!)), ...(page.next ? { nextPageToken: page.next } : {}) });
    }
    if (p === '/changes') {
      const c = this.changes[u.searchParams.get('pageToken') ?? ''];
      if (!c) return json(400, { error: { errors: [{ reason: 'invalid' }] } });
      if (c.status) return json(c.status, { error: { errors: [{ reason: c.status === 429 ? 'rateLimitExceeded' : 'backendError' }] } }, c.headers ?? {});
      return json(200, {
        kind: 'drive#changeList',
        changes: c.items.map((ch) => ch.removed ? { kind: 'drive#change', changeType: 'file', fileId: ch.fileId, removed: true, time: '2026-11-02T10:00:00Z' } : { kind: 'drive#change', changeType: 'file', fileId: ch.fileId, removed: false, file: this.file(this.files.get(ch.fileId)!), time: '2026-11-02T10:00:00Z' }),
        ...(c.next ? { nextPageToken: c.next } : {}), ...(c.fresh ? { newStartPageToken: c.fresh } : {}),
      });
    }
    let m = p.match(/^\/files\/([^/]+)\/permissions$/);
    if (m) { const f = this.files.get(m[1]); return f ? json(200, { kind: 'drive#permissionList', permissions: f.perms }) : json(404, { error: { errors: [{ reason: 'notFound' }] } }); }
    m = p.match(/^\/files\/([^/]+)\/export$/);
    if (m) { const f = this.files.get(m[1]); return new Response(f?.text ?? `zebra export ${m[1]}`, { status: 200 }); }
    m = p.match(/^\/files\/([^/]+)$/);
    if (m) {
      const f = this.files.get(m[1]);
      if (!f) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
      if (u.searchParams.get('alt') === 'media') return new Response(f.text ?? `zebra bytes ${f.id}`, { status: 200 });
      return json(200, this.file(f));
    }
    return json(404, { error: { errors: [{ reason: 'notFound' }] } });
  }) as any;
}

// ── Harness ──────────────────────────────────────────────────────────────────

const ownerPerm = { id: 'p0', roles: ['owner'], grantedToV2: { user: { id: 'owner-oid', displayName: 'Owner' } } };
const alicePerm = { id: 'p1', roles: ['read'], grantedToV2: { user: { id: OID_ALICE, displayName: 'Alice' } } };
const bobPerm = { id: 'p2', roles: ['read'], grantedToV2: { user: { id: OID_BOB, displayName: 'Bob' } } };

let graph: FakeGraph;
let drive: FakeDrive;

function install(scopes: string[] = ['Files.Read.All', 'Sites.Read.All', 'https://www.googleapis.com/auth/drive.readonly']) {
  __setEngineDepsForTests({
    db: mockDb.prisma,
    now: () => clock,
    airgap: () => false,
    async token() { return { ok: true, token: `h.${Buffer.from(JSON.stringify({ tid: T1 })).toString('base64url')}.s`, scopes }; },
  });
  __setGraphDepsForTests({ fetch: graph.fetch, sleep: async () => {}, now: () => clock });
  __setGoogleHttpDepsForTests({ fetch: drive.fetch, sleep: async () => {} });
  __setIndexerDepsForTests({
    async chunk(text) { return [{ content: text, chunkIndex: 0, tokenCount: Math.ceil(text.length / 4) }]; },
    async embed(texts) { return texts.map(() => { const v = new Array(1536).fill(0); v[1] = 1; return v; }); },
    async extract(_family, bytes) { return bytes.toString('utf8'); },
  });
}

async function msSource(over: Record<string, unknown> = {}) {
  return mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'microsoft', ownerUserId: ALICE, name: 'Finance', target: { driveId: 'drive-fin' }, maxItems: 100, ...over } });
}
const items = async (sourceId: string) => mockDb.prisma.workSyncItem.findMany({ where: { sourceId, isFolder: false }, orderBy: { externalId: 'asc' }, include: { principals: true } });
const byExt = async (sourceId: string) => Object.fromEntries((await items(sourceId)).map((i: any) => [i.externalId, i]));
const principalsOf = (it: any) => it.principals.map((p: any) => p.principal).sort();
const src = async (id: string) => mockDb.prisma.workSyncSource.findUnique({ where: { id } });

beforeAll(async () => { mockDb = await startTestDb(); });
afterAll(async () => { await mockDb?.stop(); __setEngineDepsForTests(null); __setGraphDepsForTests(null); __setGoogleHttpDepsForTests(null); __setIndexerDepsForTests(null); });
beforeEach(async () => {
  await mockDb.reset();
  await mockDb.sql(`INSERT INTO users (id) VALUES ($1), ($2)`, [ALICE, BOB]);
  clock = Date.parse('2026-11-20T12:00:00Z');
  graph = new FakeGraph();
  drive = new FakeDrive();
  graph.add({ id: 'root', name: 'root', parent: null, root: true, perms: [] });
  graph.add({ id: 'fold-fin', name: 'Finance', parent: 'root', folder: true, perms: [] });
  graph.add({ id: 'A', name: 'budget.txt', parent: 'fold-fin', perms: [ownerPerm, alicePerm] });
  graph.add({ id: 'B', name: 'roadmap.txt', parent: 'root', perms: [ownerPerm, { id: 'g', roles: ['read'], grantedToV2: { group: { id: 'grp-1' } } }] });
  graph.add({ id: 'C', name: 'handbook.txt', parent: 'root', perms: [ownerPerm, { id: 'l', roles: ['read'], link: { scope: 'organization', type: 'view' } }] });
  install();
});

describe('Microsoft — driveItem delta', () => {
  it('crawl (nextLink → deltaLink) indexes files with their ACL snapshots; the next run reads the deltaLink', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A'], next: 'p2' }, p2: { ids: ['B', 'C'], delta: 'd1' }, d1: { ids: [], delta: 'd2' } };
    const s = await msSource();
    const r = await runSource(s.id);
    expect(r).toMatchObject({ outcome: 'ok', pages: 2 });
    const it = await byExt(s.id);
    expect(Object.keys(it)).toEqual(['A', 'B', 'C']);
    expect(principalsOf(it.A)).toEqual([`ms:user:${OID_ALICE}`, 'ms:user:owner-oid']);
    expect(principalsOf(it.B)).toEqual(['ms:group:grp-1', 'ms:user:owner-oid']);
    expect(principalsOf(it.C)).toEqual(['ms:tenant:' + T1, 'ms:user:owner-oid']);
    expect(it.A).toMatchObject({ status: 'indexed', aclStale: false, path: '/Finance/budget.txt', chunkCount: 1 });
    const after = await src(s.id);
    expect(after).toMatchObject({ phase: 'delta', tenantKey: T1, itemCount: 3, lastError: null });
    expect(JSON.parse(after!.cursor!).next).toContain('token=d1');
    graph.calls = [];
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    expect(await runSource(s.id)).toMatchObject({ outcome: 'ok', pages: 1, changes: 0 });
    expect(graph.calls.filter((c) => c.includes('/root/delta'))).toEqual(['/drives/drive-fin/root/delta?token=d1']);
  });

  it('resumes from the persisted nextLink after a 503 with Retry-After — the source waits until then', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A'], next: 'p2' }, p2: { ids: [], status: 503, headers: { 'Retry-After': '120' } } };
    const s = await msSource();
    const r = await runSource(s.id);
    expect(r).toMatchObject({ outcome: 'backoff', code: 'throttled', pages: 1 });
    let row = await src(s.id);
    expect(JSON.parse(row!.cursor!).next).toContain('token=p2');
    expect(row!.backoffUntil!.getTime()).toBe(clock + 120_000);
    expect(row!.lastError).toBe('throttled');
    expect(await runSource(s.id)).toMatchObject({ outcome: 'backoff' }); // not before Retry-After
    graph.feed.p2 = { ids: ['B', 'C'], delta: 'd1' };
    graph.calls = [];
    clock += 121_000;
    expect(await runSource(s.id)).toMatchObject({ outcome: 'ok', pages: 1 });
    expect(graph.calls.filter((c) => c.includes('/root/delta'))).toEqual(['/drives/drive-fin/root/delta?token=p2']); // page 1 never re-read
    row = await src(s.id);
    expect(row).toMatchObject({ phase: 'delta', consecutiveFailures: 0, backoffUntil: null, itemCount: 3 });
  });

  it('a delete (deleted facet) leaves the index on the next delta — item, ACL rows and chunks', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C'], delta: 'd1' }, d1: { ids: [], deleted: ['A'], delta: 'd2' } };
    const s = await msSource();
    await runSource(s.id);
    const aId = (await byExt(s.id)).A.id;
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    expect(await runSource(s.id)).toMatchObject({ removed: 1 });
    expect(Object.keys(await byExt(s.id))).toEqual(['B', 'C']);
    expect(await mockDb.sql('SELECT count(*)::int AS n FROM work_sync_chunks WHERE "itemId" = $1', [aId])).toEqual([{ n: 0 }]);
    expect(await mockDb.sql('SELECT count(*)::int AS n FROM work_sync_item_principals WHERE "itemId" = $1', [aId])).toEqual([{ n: 0 }]);
  });

  it('a permission change propagates on the next delta; the item is hidden from the moment the delta reports it — even when the re-read fails', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C'], delta: 'd1' }, d1: { ids: ['A'], delta: 'd2' }, d2: { ids: [], delta: 'd3' } };
    const s = await msSource();
    await runSource(s.id);
    // At source: Alice's grant on A is replaced by Bob's; the delta reports A. The permissions endpoint is down for this run.
    graph.items.get('A')!.perms = [ownerPerm, bobPerm];
    graph.permFail.add('A');
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    const r = await runSource(s.id);
    expect(r).toMatchObject({ outcome: 'backoff', code: 'throttled' });
    let a = (await byExt(s.id)).A;
    expect(a.aclStale).toBe(true); // hidden from org retrieval (retrieval requires aclStale = false)
    expect(principalsOf(a)).toContain(`ms:user:${OID_ALICE}`); // old snapshot kept, but not served
    // The re-read succeeds on the next run: Bob in, Alice out.
    graph.permFail.clear();
    clock += 601_000;
    await runSource(s.id);
    a = (await byExt(s.id)).A;
    expect(a.aclStale).toBe(false);
    expect(principalsOf(a)).toEqual([`ms:user:${OID_BOB}`, 'ms:user:owner-oid']);
  });

  it('Graph 410 Gone → a fresh enumeration; the sweep drops what the new crawl no longer returns', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C'], delta: 'd1' }, d1: { ids: [], status: 410 } };
    const s = await msSource();
    await runSource(s.id);
    graph.feed.start = { ids: ['root', 'C'], delta: 'd9' };
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    const r = await runSource(s.id);
    expect(r.swept).toBeGreaterThanOrEqual(2);
    expect(Object.keys(await byExt(s.id))).toEqual(['C']);
    expect(await src(s.id)).toMatchObject({ phase: 'delta', generation: 1 });
  });

  it('the periodic ACL sweep catches a permission removed without any delta entry', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C'], delta: 'd1' }, d1: { ids: [], delta: 'd1' } };
    const s = await msSource();
    await runSource(s.id);
    graph.items.get('C')!.perms = [ownerPerm]; // the org link was removed; the feed is silent
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    await runSource(s.id);
    expect(principalsOf((await byExt(s.id)).C)).toContain(`ms:tenant:${T1}`); // not yet: inside the sweep interval
    clock += WORK_SYNC_LIMITS.aclSweepIntervalMs;
    await runSource(s.id);
    expect(principalsOf((await byExt(s.id)).C)).toEqual(['ms:user:owner-oid']);
  });

  it('caps and rules: unsupported type, too large, count cap, excluded path', async () => {
    graph.add({ id: 'IMG', name: 'photo.png', parent: 'root', mime: 'image/png', perms: [ownerPerm] });
    graph.add({ id: 'BIG', name: 'huge.pdf', parent: 'root', mime: 'application/pdf', size: 60 * 1024 * 1024, perms: [ownerPerm] });
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C', 'IMG', 'BIG'], delta: 'd1' } };
    const s = await msSource({ maxItems: 1, excludePaths: ['/finance'] });
    await runSource(s.id);
    const it = await byExt(s.id);
    expect(it.IMG).toMatchObject({ status: 'skipped', skipReason: 'type' });
    expect(it.BIG).toMatchObject({ status: 'skipped', skipReason: 'too_large' });
    expect(it.A).toMatchObject({ status: 'skipped', skipReason: 'excluded' });
    expect([it.B.status, it.C.status].sort()).toEqual(['indexed', 'skipped']);
    expect([it.B.skipReason, it.C.skipReason]).toContain('count_cap');
    // Lifting the exclusion re-queues the excluded file (DB-only).
    await mockDb.prisma.workSyncSource.update({ where: { id: s.id }, data: { excludePaths: [], maxItems: 10 } });
    expect(await reapplyPathRules(s.id)).toMatchObject({ requeued: 1 });
  });

  it('a full re-crawl re-reads every ACL without hiding the source meanwhile; unchanged files are not downloaded again', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B', 'C'], delta: 'd1' } };
    const s = await msSource();
    await runSource(s.id);
    await requestRecrawl(s.id);
    const mid = await items(s.id);
    expect(mid.every((i: any) => i.needsAcl && !i.aclStale)).toBe(true);
    graph.calls = [];
    await runSource(s.id, { force: true });
    expect(graph.calls.filter((c) => c.endsWith('/permissions')).length).toBe(3);
    expect(graph.calls.some((c) => c.endsWith('/content'))).toBe(false);
  });

  it('a personal source never reads permissions and stores no ACL (owner-only by construction)', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A', 'B'], delta: 'd1' } };
    const s = await mockDb.prisma.workSyncSource.create({ data: { kind: 'personal', provider: 'microsoft', ownerUserId: ALICE, name: 'OneDrive' } });
    install(['Files.Read']);
    await runSource(s.id);
    expect(graph.calls.some((c) => c.endsWith('/permissions'))).toBe(false);
    const it = await byExt(s.id);
    expect(it.A).toMatchObject({ status: 'indexed', aclStale: false });
    expect(it.A.principals).toEqual([]);
  });

  it('a connection without the scopes stops at needs_consent (nothing is read)', async () => {
    const s = await msSource();
    install(['User.Read', 'Mail.ReadWrite']);
    expect(await runSource(s.id)).toMatchObject({ outcome: 'needs_consent' });
    expect(graph.calls).toEqual([]);
    expect(await src(s.id)).toMatchObject({ status: 'needs_consent', lastError: 'needs_consent' });
  });

  it('privacy: no file name and no provider message reaches the logs', async () => {
    graph.feed = { start: { ids: ['root', 'fold-fin', 'A'], next: 'p2' }, p2: { ids: [], status: 503, headers: { 'Retry-After': '120' } } };
    const s = await msSource();
    await runSource(s.id);
    const logged = JSON.stringify([...(loggerMock.info as jest.Mock).mock.calls, ...(loggerMock.warn as jest.Mock).mock.calls]);
    expect(logged).not.toMatch(/budget\.txt|Finance|Secret plan/);
  });
});

describe('Google — changes.list with a start page token', () => {
  async function gwSource(over: Record<string, unknown> = {}) {
    return mockDb.prisma.workSyncSource.create({ data: { kind: 'org', provider: 'google', ownerUserId: ALICE, name: 'Engineering', target: { sharedDriveId: 'sd-eng' }, maxItems: 100, ...over } });
  }
  const gOwner = { id: 'o', type: 'user', role: 'organizer', emailAddress: 'admin@contoso.com' };
  beforeEach(() => {
    drive.add({ id: 'gf', name: 'Specs', mime: 'application/vnd.google-apps.folder', parents: ['sd-eng'], perms: [] });
    drive.add({ id: 'g1', name: 'design.gdoc', mime: 'application/vnd.google-apps.document', parents: ['gf'], perms: [gOwner, { id: 'a', type: 'anyone', role: 'reader', allowFileDiscovery: false }] });
    drive.add({ id: 'g2', name: 'notes.pdf', mime: 'application/pdf', parents: ['gf'], size: 500, md5: 'm1', perms: [gOwner, { id: 'u', type: 'user', role: 'reader', emailAddress: 'alice@contoso.com' }] });
    drive.add({ id: 'g3', name: 'plan.gsheet', mime: 'application/vnd.google-apps.spreadsheet', parents: ['sd-eng'], perms: [gOwner, { id: 'g', type: 'group', role: 'reader', emailAddress: 'eng@contoso.com' }] });
    drive.filesPages = { first: { ids: ['gf', 'g1'], next: 'fp2' }, fp2: { ids: ['g2', 'g3'] } };
  });

  it('takes the start token BEFORE the files.list crawl, then pages changes.list; the domain scopes anyone-with-link', async () => {
    drive.changes = { '100': { items: [], fresh: '101' } };
    const s = await gwSource();
    const r = await runSource(s.id);
    expect(r).toMatchObject({ outcome: 'ok' });
    const order = drive.calls.map((c) => c.split('?')[0]);
    expect(order.indexOf('/changes/startPageToken')).toBeLessThan(order.indexOf('/files'));
    const it = await byExt(s.id);
    expect(Object.keys(it)).toEqual(['g1', 'g2', 'g3']);
    expect(principalsOf(it.g1)).toEqual(['gw:domain:contoso.com', 'gw:email:admin@contoso.com']);
    expect(principalsOf(it.g2)).toContain('gw:email:alice@contoso.com');
    expect(principalsOf(it.g3)).toContain('gw:group:eng@contoso.com');
    expect(it.g1).toMatchObject({ status: 'indexed', path: '/Specs/design.gdoc' });
    expect(drive.calls.some((c) => c.startsWith('/files/g1/export?') && c.includes('mimeType=text%2Fplain'))).toBe(true);
    expect(drive.calls.some((c) => c.startsWith('/files/g3/export?') && c.includes('spreadsheetml'))).toBe(true);
    expect(drive.calls.every((c) => !c.startsWith('/files?') || (c.includes('supportsAllDrives=true') && c.includes('driveId=sd-eng')))).toBe(true);
    expect(await src(s.id)).toMatchObject({ phase: 'delta', tenantKey: 'contoso.com' });
    expect(JSON.parse((await src(s.id))!.cursor!)).toEqual({ page: '100' });
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    await runSource(s.id);
    expect(JSON.parse((await src(s.id))!.cursor!)).toEqual({ page: '101' });
  });

  it('removed / trashed changes delete; a permission change hides then re-reads; the page token resumes across a 429', async () => {
    drive.changes = { '100': { items: [{ fileId: 'g2', removed: true }], next: '100b' }, '100b': { items: [], status: 429, headers: { 'Retry-After': '30' } } };
    const s = await gwSource();
    await runSource(s.id); // crawl
    clock += WORK_SYNC_LIMITS.syncIntervalMs;
    const r = await runSource(s.id); // page 1 (removal) applied, page 2 throttled
    expect(r).toMatchObject({ outcome: 'backoff', code: 'throttled', removed: 1 });
    expect(JSON.parse((await src(s.id))!.cursor!)).toEqual({ page: '100b' });
    expect(Object.keys(await byExt(s.id))).toEqual(['g1', 'g3']);
    // The anyone link on g1 is removed at source and the change reported; g3 is trashed.
    drive.files.get('g1')!.perms = [gOwner];
    drive.files.get('g3')!.trashed = true;
    drive.changes['100b'] = { items: [{ fileId: 'g1' }, { fileId: 'g3' }], fresh: '102' };
    clock += 31_000;
    await runSource(s.id);
    const it = await byExt(s.id);
    expect(Object.keys(it)).toEqual(['g1']);
    expect(principalsOf(it.g1)).toEqual(['gw:email:admin@contoso.com']);
    expect(it.g1.aclStale).toBe(false);
  });
});
