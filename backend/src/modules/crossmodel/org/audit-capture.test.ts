/**
 * Audit CAPTURE coverage (Phase 3 Enterprise, todo 39002154).
 *
 * audit.test.ts pins the ledger's own guarantees. THIS file answers the different
 * question the acceptance criteria actually ask: do the security-relevant acts
 * EMIT — and emit the right action, the right severity, and the right actor?
 *
 * A capture hook that is wired to nothing is the failure mode this file exists to
 * catch: it is invisible in a unit test of the recorder, invisible in a manual
 * click-through (the act still succeeds), and only surfaces when somebody tries
 * to answer "who changed this role" during an incident.
 *
 * The REAL routers run against a mocked prisma, so a route that forgets its
 * recordAuditEvent fails here rather than silently shipping a blind spot.
 */
jest.mock('../../../config/database', () => {
  const client: Record<string, any> = {
    auditEvent: { create: jest.fn(), findMany: jest.fn(), groupBy: jest.fn(), count: jest.fn() },
    auditSink: { findUnique: jest.fn().mockResolvedValue(null) }, // no sink ⇒ inert path
    auditDelivery: { create: jest.fn() },
    membership: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn(), count: jest.fn() },
    user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    organization: { findUnique: jest.fn(), findFirst: jest.fn() },
    // Phase 3 licence management (todo 0c7fedb5): the invite and SCIM-mint paths
    // now consult the licence service. null ⇒ no licence ⇒ nothing gated, which is
    // the state these pre-licence tests were written against.
    orgLicence: { findUnique: jest.fn().mockResolvedValue(null) },
    scimToken: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    scimGroup: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  };
  client.$transaction = jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(client) : Promise.all(arg)));
  client.$executeRawUnsafe = jest.fn().mockResolvedValue(0);
  return { __esModule: true, default: client };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import express, { type Express } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { orgMembersRoutes } from './org-members.routes';
import { scimTokenRoutes } from './scim-tokens.routes';
import { resetRefusalDedupeForTests } from './audit-log';

const db = prisma as unknown as Record<string, any>;

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // OWNER
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // ADMIN
const TARGET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const TOKEN_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const hdrs = (id: string) => ({
  'content-type': 'application/json',
  'x-test-user': JSON.stringify({ id, userId: id, role: 'USER', email: 'x@example.com' }),
});

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.header('x-test-user');
    if (raw) (req as any).user = JSON.parse(raw);
    next();
  });
  app.use(orgMembersRoutes);
  app.use(scimTokenRoutes);
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Validation' });
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: err?.message ?? 'error' });
  });
  return app;
}

/** role table the prisma mock reads: org → user → role. Mutable per test. */
let ROLES: Record<string, Record<string, string>> = {};

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  jest.clearAllMocks();
  resetRefusalDedupeForTests();
  ROLES = {
    [ORG_A]: { [ALICE]: 'OWNER', [BOB]: 'ADMIN', [TARGET]: 'MEMBER' },
  };
  db.auditSink.findUnique.mockResolvedValue(null);
  db.auditEvent.create.mockImplementation(async (a: any) => ({ id: a.data.id, ...a.data }));
  // Membership roles are DATA per test, so a route that resolves membership more
  // than once (the gate, then the target) cannot desync a chained mock.
  db.membership.findUnique.mockImplementation(async (a: any) => {
    const { userId, organizationId } = a.where.userId_organizationId;
    const role = ROLES[organizationId]?.[userId];
    if (!role) return null;
    return { organizationId, userId, role, deactivatedAt: null, createdAt: new Date('2026-01-01T00:00:00Z') };
  });
  db.organization.findUnique.mockResolvedValue({ id: ORG_A, personal: false, plan: 'ENTERPRISE' });
  db.organization.findFirst.mockResolvedValue({ id: ORG_A, personal: false, plan: 'ENTERPRISE' });
});

/** Every action written to the ledger during this test. */
function emitted(): string[] {
  return db.auditEvent.create.mock.calls.map((c: any) => c[0].data.action);
}
/** The full row written for one action. */
function rowFor(action: string): any {
  const call = db.auditEvent.create.mock.calls.find((c: any) => c[0].data.action === action);
  return call?.[0]?.data;
}

describe('member lifecycle is captured', () => {
  it('a role change records from → to at critical severity', async () => {
    db.membership.update.mockResolvedValue({ userId: TARGET, role: 'BILLING' });

    const res = await fetch(`${base}/orgs/${ORG_A}/members/${TARGET}`, {
      method: 'PATCH',
      headers: hdrs(ALICE),
      body: JSON.stringify({ role: 'BILLING' }),
    });
    expect(res.status).toBe(200);

    const row = rowFor('member.role.changed');
    expect(row).toBeTruthy();
    // from→to is the whole point: "promoted to BILLING" without what they were
    // is not an auditable statement.
    expect(row.detail).toEqual({ from: 'MEMBER', to: 'BILLING' });
    expect(row.severity).toBe('critical');
    expect(row.actorUserId).toBe(ALICE);
    expect(row.targetId).toBe(TARGET);
    expect(row.organizationId).toBe(ORG_A);
  });

  it('a no-op role write records NOTHING (no false audit line)', async () => {
    await fetch(`${base}/orgs/${ORG_A}/members/${TARGET}`, {
      method: 'PATCH',
      headers: hdrs(ALICE),
      body: JSON.stringify({ role: 'MEMBER' }),
    });
    expect(emitted()).not.toContain('member.role.changed');
  });

  it('a removal records the role the member HELD', async () => {
    ROLES[ORG_A][TARGET] = 'BILLING';
    db.membership.delete.mockResolvedValue({});

    const res = await fetch(`${base}/orgs/${ORG_A}/members/${TARGET}`, {
      method: 'DELETE',
      headers: hdrs(ALICE),
    });
    expect(res.status).toBe(200);
    const row = rowFor('member.removed');
    expect(row?.detail).toEqual({ role: 'BILLING' });
  });

  it('an invite records member.invited', async () => {
    delete ROLES[ORG_A][TARGET]; // not a member yet
    db.user.findFirst.mockResolvedValue({ id: TARGET, name: 'T', firstName: 'T', email: 't@example.com' });
    db.membership.create.mockResolvedValue({ userId: TARGET, role: 'MEMBER' });

    const res = await fetch(`${base}/orgs/${ORG_A}/members`, {
      method: 'POST',
      headers: hdrs(ALICE),
      body: JSON.stringify({ email: 't@example.com' }),
    });
    expect(res.status).toBe(201);
    expect(rowFor('member.invited')?.detail).toEqual({ role: 'MEMBER' });
  });
});

describe('SCIM token lifecycle is captured', () => {
  it('mint records the label + scopes, never the secret', async () => {
    db.scimToken.findUnique.mockResolvedValue(null);
    db.scimToken.create.mockResolvedValue({
      id: 'tok-1',
      name: 'Okta production',
      tokenPrefix: ('scim_' + 'ab12cd34'),
      scopes: ['users:read', 'users:write'],
      expiresAt: null,
      createdAt: new Date(),
    });

    const res = await fetch(`${base}/orgs/${ORG_A}/scim/tokens`, {
      method: 'POST',
      headers: hdrs(ALICE),
      body: JSON.stringify({ name: 'Okta production', scopes: ['users:read', 'users:write'] }),
    });
    expect(res.status).toBe(201);
    const row = rowFor('scim.token.minted');
    expect(row).toBeTruthy();
    expect(row.severity).toBe('critical');
    expect(row.detail.label).toBe('Okta production');
    expect(row.detail.scopes).toEqual(['users:read', 'users:write']);
    // The RAW secret is in the response and NOWHERE in the ledger row.
    const raw = (await res.json()) as { data: { secret: string } };
    expect(raw.data.secret).toMatch(/^scim_/);
    expect(JSON.stringify(row)).not.toContain(raw.data.secret);
  });

  it('rotate records scim.token.rotated', async () => {
    db.scimToken.findFirst.mockResolvedValue({ id: TOKEN_ID, revokedAt: null });
    db.scimToken.update.mockResolvedValue({
      id: TOKEN_ID,
      name: 'Okta',
      tokenPrefix: ('scim_' + 'ab12cd34'),
      scopes: ['users:read'],
      expiresAt: null,
    });

    const res = await fetch(`${base}/orgs/${ORG_A}/scim/tokens/${TOKEN_ID}/rotate`, {
      method: 'POST',
      headers: hdrs(ALICE),
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(emitted()).toContain('scim.token.rotated');
  });

  it('revoke records scim.token.revoked', async () => {
    db.scimToken.updateMany.mockResolvedValue({ count: 1 });
    const res = await fetch(`${base}/orgs/${ORG_A}/scim/tokens/${TOKEN_ID}`, {
      method: 'DELETE',
      headers: hdrs(ALICE),
    });
    expect(res.status).toBe(200);
    expect(emitted()).toContain('scim.token.revoked');
  });

  it('an ADMIN may NOT mint — so no token.minted line exists for one', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/scim/tokens`, {
      method: 'POST',
      headers: hdrs(BOB),
      body: JSON.stringify({ name: 'x', scopes: ['users:read'] }),
    });
    expect(res.status).toBe(403);
    expect(emitted()).not.toContain('scim.token.minted');
  });
});

describe('cross-tenant refusals are captured (and deduped)', () => {
  it('a non-member probing a foreign org records authz.tenant.denied for THAT org', async () => {
    const foreign = '22222222-2222-4222-8222-222222222222';
    const res = await fetch(`${base}/orgs/${foreign}/members`, { headers: hdrs(ALICE) });
    // Still 404 — the ledger is written for the tenant that was probed, and the
    // caller learns nothing.
    expect(res.status).toBe(404);

    const row = rowFor('authz.tenant.denied');
    expect(row).toBeTruthy();
    expect(row.organizationId).toBe(foreign);
    expect(row.severity).toBe('warn');
    expect(row.actorUserId).toBe(ALICE);
  });

  it('a repeat inside the dedupe window does NOT append a second row', async () => {
    const foreign = '33333333-3333-4333-8333-333333333333';
    await fetch(`${base}/orgs/${foreign}/members`, { headers: hdrs(ALICE) });
    await fetch(`${base}/orgs/${foreign}/members`, { headers: hdrs(ALICE) });
    await fetch(`${base}/orgs/${foreign}/members`, { headers: hdrs(ALICE) });

    // One row, not three: an attacker-triggerable refusal must not be a write
    // amplifier against the tenant that is being probed.
    const denials = emitted().filter((a) => a === 'authz.tenant.denied');
    expect(denials).toHaveLength(1);
  });

  it('a member lacking a capability records authz.capability.denied', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/members`, { headers: hdrs(TARGET) });
    expect(res.status).toBe(403);
    const row = rowFor('authz.capability.denied');
    expect(row).toBeTruthy();
    expect(row.organizationId).toBe(ORG_A);
  });
});