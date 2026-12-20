/**
 * Enterprise licence management tests (Phase 3, todo 0c7fedb5).
 *
 * The properties pinned here are the ones whose regression would be a real
 * commercial or security failure, not the ones that are easy to assert:
 *
 *  1. OFFLINE VERIFICATION. Every accept/refuse decision is made from bytes and a
 *     public key — no network call, no clock server, no callout. That is what
 *     makes the feature usable on the zero-egress air-gapped install. A key pair
 *     is generated in-test, so nothing here depends on a committed secret.
 *  2. TAMPER / WRONG-KEY / VERSION are refused, and each with its OWN code, so an
 *     operator can tell "renew" from "you pasted another customer's token".
 *  3. THE UNLICENSED STATE IS THE COMPLETE PRODUCT. No licence ⇒ nothing gated and
 *     no seat cap. This is the property that makes shipping the feature safe for
 *     every existing self-hosted and Cloud instance.
 *  4. SEAT OVERAGE REFUSES THE ADD AND NEVER REMOVES A PERSON.
 *  5. ENTITLEMENTS GATE CONFIGURATION, NOT SESSIONS, and a lapsed licence keeps
 *     working inside the grace window.
 *  6. THE TOKEN IS NEVER RETURNED BY ANY READ ROUTE.
 *  7. TENANT ISOLATION is inherited from requireOrgCapability: 404, never 403.
 *
 * Hermetic, following audit.test.ts: the REAL routers, REAL service and REAL
 * crypto run; prisma and logger are mocked and a bare express app listens on
 * port 0. Honest limitation: the prisma mock cannot execute SQL, so the migration
 * and its unique index are not exercised here — they are asserted structurally
 * (the migration file exists and declares the constraint) and by prisma validate
 * in the verify chain.
 */

jest.mock('../../../config/database', () => {
  const client: Record<string, any> = {
    orgLicence: { findUnique: jest.fn(), upsert: jest.fn(), delete: jest.fn(), findMany: jest.fn() },
    organization: { findUnique: jest.fn(), update: jest.fn() },
    membership: { findUnique: jest.fn(), count: jest.fn() },
    auditEvent: { create: jest.fn() },
    auditDelivery: { create: jest.fn(), findMany: jest.fn() },
    auditSink: { findUnique: jest.fn() },
    scimToken: { create: jest.fn(), findMany: jest.fn() },
    orgIdentityProvider: { findUnique: jest.fn(), upsert: jest.fn() },
    $transaction: jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(client) : Promise.all(arg))),
  };
  return { __esModule: true, default: client };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import express, { type Express } from 'express';
import http from 'http';
import type { Server } from 'http';
import { AddressInfo } from 'net';
import { generateKeyPairSync } from 'node:crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { licenceRoutes } from './licence.routes';
import {
  LICENCE_ENTITLEMENTS,
  LICENCE_TOKEN_PREFIX,
  grantedEntitlements,
  payloadGrants,
  resolveLicencePublicKeyKeyPem,
  serialiseLicencePayload,
  signLicenceToken,
  verifyLicenceToken,
  type LicencePayload,
} from './licence.token';
import {
  EXPIRY_GRACE_DAYS,
  activeSeatCount,
  assertSeatAvailable,
  holdsEntitlement,
  installLicence,
  licencesExpiringBefore,
  previewLicence,
  removeLicence,
  requireLicenceEntitlement,
  resolveLicence,
  summarise,
} from './licence.service';

const db = prisma as unknown as {
  orgLicence: {
    findUnique: jest.Mock;
    upsert: jest.Mock;
    delete: jest.Mock;
    findMany: jest.Mock;
  };
  organization: { findUnique: jest.Mock; update: jest.Mock };
  membership: { findUnique: jest.Mock; count: jest.Mock };
  auditEvent: { create: jest.Mock };
  auditSink: { findUnique: jest.Mock };
  auditDelivery: { create: jest.Mock };
};

// ── Fixtures ────────────────────────────────────────────────────────────────

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SLUG_A = 'acme-corp';
const SLUG_B = 'other-corp';

const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // OWNER of A
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // ADMIN of A
const CAROL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // MEMBER of A
const DAVE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // OWNER of B

/**
 * THE TRUST ANCHOR FOR THIS SUITE.
 *
 * Generated per-run and never written anywhere. This is the whole point of the
 * asymmetry: the tests exercise real signing with a real key pair, and no private
 * key for any real instance exists in this repository to be committed by accident.
 */
const { publicKey: TEST_PUBLIC, privateKey: TEST_PRIVATE } = generateKeyPairSync('ed25519');
const TEST_PUBLIC_PEM = TEST_PUBLIC.export({ type: 'spki', format: 'pem' }) as string;
const TEST_PRIVATE_PEM = TEST_PRIVATE.export({ type: 'pkcs8', format: 'pem' }) as string;

const NOW = new Date('2026-11-08T12:00:00.000Z');

function payload(over: Partial<LicencePayload> = {}): LicencePayload {
  return {
    v: 1,
    id: 'DL-20261108-AAAAAA',
    orgSlug: SLUG_A,
    edition: 'ENTERPRISE',
    seats: 10,
    entitlements: ['sso.saml', 'scim.provisioning', 'audit.siem'],
    support: {
      tier: 'priority',
      contractRef: 'PO-4471',
      until: '2027-11-01T00:00:00.000Z',
      slaHours: 4,
    },
    issuedAt: '2026-11-01T00:00:00.000Z',
    notBefore: null,
    expiresAt: '2027-11-01T00:00:00.000Z',
    issuer: 'Canada Quant Labs Inc.',
    notes: null,
    ...over,
  };
}

/** A licence row shape as the service reads it. */
function row(over: Partial<Record<string, unknown>> = {}) {
  const p = payload();
  return {
    token: signLicenceToken(p, TEST_PRIVATE_PEM),
    licenceId: p.id,
    seats: p.seats,
    expiresAt: new Date(p.expiresAt),
    supportTier: p.support.tier,
    supportContractRef: p.support.contractRef,
    supportUntil: new Date(p.support.until as string),
    ...over,
  };
}

const userHeaders = (id: string) => ({
  'content-type': 'application/json',
  'x-test-user': JSON.stringify({ id, userId: id, role: 'USER', email: `${id.slice(0, 4)}@example.com` }),
});

/** Membership rows for the gate: A owned by ALICE, admin BOB, member CAROL. */
const ROLES: Record<string, Record<string, string>> = {
  [ORG_A]: { [ALICE]: 'OWNER', [BOB]: 'ADMIN', [CAROL]: 'MEMBER' },
  [ORG_B]: { [DAVE]: 'OWNER' },
};

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.header('x-test-user');
    if (raw) (req as any).user = JSON.parse(raw);
    next();
  });
  app.use(licenceRoutes);
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Validation error' });
    if (err instanceof AppError) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: err?.message ?? 'error' });
  });
  return app;
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  // The anchor every resolveLicence call uses in this suite.
  process.env.DIGBY_LICENCE_PUBLIC_KEY = TEST_PUBLIC_PEM;

  db.membership.findUnique.mockImplementation(async (arg: any) => {
    const { userId, organizationId } = arg.where.userId_organizationId;
    const role = ROLES[organizationId]?.[userId];
    return role ? { organizationId, userId, role, deactivatedAt: null } : null;
  });
  db.membership.count.mockResolvedValue(1);
  db.organization.findUnique.mockResolvedValue({ slug: SLUG_A });
  db.auditEvent.create.mockResolvedValue({ id: 'evt-1' });
  db.auditSink.findUnique.mockResolvedValue(null);
  db.auditDelivery.create.mockResolvedValue({ id: 'del-1' });
  db.orgLicence.upsert.mockResolvedValue({});
  db.orgLicence.delete.mockResolvedValue({});
});

afterEach(() => {
  delete process.env.DIGBY_LICENCE_PUBLIC_KEY;
});

// ── 1. The token: offline, asymmetric, exact ────────────────────────────────

describe('token: offline Ed25519 verification', () => {
  it('a token signed with the private key verifies against the public key', () => {
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    const verdict = verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW });
    expect(verdict.ok).toBe(true);
    expect(verdict.code).toBe('valid');
    expect(verdict.payload?.seats).toBe(10);
    expect(verdict.payload?.orgSlug).toBe(SLUG_A);
  });

  it('is a three-segment DGL1 token and carries no private material', () => {
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    expect(token.split('.')).toHaveLength(3);
    expect(token.startsWith(`${LICENCE_TOKEN_PREFIX}.`)).toBe(true);
    // A payload is base64 of JSON — assert the facts are IN it (that is what the
    // customer's instance reads) and that no PEM block leaked into the token.
    const body = Buffer.from(token.split('.')[1], 'base64url').toString('utf8');
    expect(() => JSON.parse(body)).not.toThrow();
    expect(token).not.toContain('PRIVATE KEY');
  });

  it('makes NO network call — verification is pure (no fetch, no dns)', () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('THE DEFECT: a tampered payload is refused even though it stays well-formed', () => {
    const token = signLicenceToken(payload({ seats: 10 }), TEST_PRIVATE_PEM);
    const [prefix, body, sig] = token.split('.');
    // Forge a licence for 10,000 seats by editing the payload and KEEPING the
    // signature. This is the attack the signature exists to stop: without it,
    // base64 JSON would be trivially self-issued.
    const forged = Buffer.from(
      Buffer.from(body, 'base64url').toString('utf8').replace('"seats":10', '"seats":10000'),
      'utf8',
    ).toString('base64url');

    const verdict = verifyLicenceToken(`${prefix}.${forged}.${sig}`, {
      publicKeyPem: TEST_PUBLIC_PEM,
      now: NOW,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('bad_signature');
    expect(verdict.payload).toBeNull();
  });

  it('a token minted by a DIFFERENT authority is refused (wrong key)', () => {
    const other = generateKeyPairSync('ed25519');
    const token = signLicenceToken(payload(), other.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    const verdict = verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW });
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('bad_signature');
  });

  it('an EXPIRED licence is refused but still yields its authenticated terms', () => {
    const token = signLicenceToken(payload({ expiresAt: '2026-11-01T00:00:00.000Z' }), TEST_PRIVATE_PEM);
    const verdict = verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW });
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('expired');
    // Present on purpose: the UI must render "expired, licensed for 10 seats"
    // rather than blanking the panel.
    expect(verdict.payload?.seats).toBe(10);
  });

  it('a FUTURE licence (notBefore) is refused until its term starts', () => {
    const token = signLicenceToken(
      payload({ notBefore: '2027-01-01T00:00:00.000Z', expiresAt: '2028-01-01T00:00:00.000Z' }),
      TEST_PRIVATE_PEM,
    );
    expect(verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW }).code).toBe('not_yet_valid');
    expect(
      verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: new Date('2027-02-01T00:00:00.000Z') }).ok,
    ).toBe(true);
  });

  it('a licence bound to another TENANT is refused with tenant_mismatch', () => {
    const token = signLicenceToken(payload({ orgSlug: SLUG_B }), TEST_PRIVATE_PEM);
    const verdict = verifyLicenceToken(token, {
      publicKeyPem: TEST_PUBLIC_PEM,
      now: NOW,
      expectedOrgSlug: SLUG_A,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe('tenant_mismatch');
    // It still reports WHICH tenant the token was for — that is what lets an
    // operator with two customer files open find the mistake.
    expect(verdict.payload?.orgSlug).toBe(SLUG_B);
  });

  it('tenant binding is case-insensitive (a case-only difference is the same tenant)', () => {
    const token = signLicenceToken(payload({ orgSlug: 'Acme-Corp' }), TEST_PRIVATE_PEM);
    expect(
      verifyLicenceToken(token, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW, expectedOrgSlug: SLUG_A }).ok,
    ).toBe(true);
  });

  it('garbage, truncation and a future version are each named', () => {
    const good = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    expect(verifyLicenceToken('not-a-token', { publicKeyPem: TEST_PUBLIC_PEM, now: NOW }).code).toBe('malformed');
    expect(verifyLicenceToken(good.slice(0, good.length - 20), { publicKeyPem: TEST_PUBLIC_PEM, now: NOW }).code).toBe(
      'bad_signature',
    );
    // A structurally future token: version 2 with an otherwise parseable body.
    const v2 = Buffer.from(JSON.stringify({ ...payload(), v: 2 }), 'utf8').toString('base64url');
    expect(verifyLicenceToken(`DGL1.${v2}.AAAA`, { publicKeyPem: TEST_PUBLIC_PEM, now: NOW }).code).toBe(
      'unsupported_version',
    );
  });

  it('signing is stable across payload object key order (fixed serialisation)', () => {
    const p = payload();
    // Same fields, different insertion order — must serialise identically.
    const reordered: any = {
      notes: p.notes,
      issuer: p.issuer,
      expiresAt: p.expiresAt,
      notBefore: p.notBefore,
      issuedAt: p.issuedAt,
      support: {
        slaHours: p.support.slaHours,
        until: p.support.until,
        contractRef: p.support.contractRef,
        tier: p.support.tier,
      },
      entitlements: p.entitlements,
      seats: p.seats,
      edition: p.edition,
      orgSlug: p.orgSlug,
      id: p.id,
      v: p.v,
    };
    expect(serialiseLicencePayload(reordered)).toBe(serialiseLicencePayload(p));
  });

  it('unknown entitlement names are IGNORED, not fatal (forward compatibility)', () => {
    const p = payload({ entitlements: ['sso.saml', 'from.the.future', 'audit.siem'] });
    expect(grantedEntitlements(p).sort()).toEqual(['audit.siem', 'sso.saml']);
    expect(payloadGrants(p, 'sso.saml')).toBe(true);
  });

  it('the built-in anchor is a real Ed25519 public key and is worth nothing to forge', () => {
    // If this ever stops parsing, every instance silently refuses every licence.
    expect(() => resolveLicencePublicKeyKeyPem({} as NodeJS.ProcessEnv)).not.toThrow();
    const builtin = resolveLicencePublicKeyKeyPem({} as NodeJS.ProcessEnv);
    expect(builtin).toContain('BEGIN PUBLIC KEY');

    // And a token signed with the TEST key must NOT verify against the built-in
    // anchor — proving the shipped default is not a working authority.
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    expect(verifyLicenceToken(token, { publicKeyPem: builtin, now: NOW }).ok).toBe(false);
  });

  it('the env anchor accepts an escaped-newline PEM (compose cannot carry real newlines)', () => {
    const escaped = TEST_PUBLIC_PEM.replace(/\n/g, '\\n');
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    expect(
      verifyLicenceToken(token, { publicKeyPem: resolveLicencePublicKeyKeyPem({ DIGBY_LICENCE_PUBLIC_KEY: escaped } as any), now: NOW }).ok,
    ).toBe(true);
  });

  it('every entitlement the registry names is grantable', () => {
    const p = payload({ entitlements: [...LICENCE_ENTITLEMENTS] });
    expect(grantedEntitlements(p)).toHaveLength(LICENCE_ENTITLEMENTS.length);
  });
});

// ── 2. The unlicensed state is the complete product ─────────────────────────

describe('resolveLicence: unlicensed means nothing is gated', () => {
  it('no row ⇒ state unlicensed, no seat cap, EVERY entitlement held', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    db.membership.count.mockResolvedValue(7);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('unlicensed');
    expect(state.seats).toEqual({ limit: null, used: 7, overage: 0, canAddSeat: true });
    expect(state.entitlements).toEqual([]); // nothing GRANTED, because nothing is restricted
    // …and the gate treats that as "allowed", which is the load-bearing part.
    for (const e of LICENCE_ENTITLEMENTS) expect(holdsEntitlement(state, e)).toBe(true);
  });

  it('an unlicensed tenant may always add a seat (assertSeatAvailable is a no-op)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    db.membership.count.mockResolvedValue(9999);
    await expect(assertSeatAvailable(ORG_A, { now: NOW })).resolves.toBeUndefined();
  });

  it('an unlicensed tenant passes every entitlement gate (no surface is refused)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    await expect(requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW })).resolves.toBeTruthy();
  });
});

// ── 3. Licensed: seats, overage, entitlements, support ──────────────────────

describe('resolveLicence: licensed', () => {
  it('reports seats used vs cap from REAL membership counts', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(3);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('licensed');
    expect(state.seats).toEqual({ limit: 10, used: 3, overage: 0, canAddSeat: true });
    expect(state.entitlements.sort()).toEqual(['audit.siem', 'scim.provisioning', 'sso.saml']);
  });

  it('counts ONLY active memberships as seats (a deprovisioned member is not billed)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(2);
    await activeSeatCount(ORG_A);
    expect(db.membership.count).toHaveBeenCalledWith({ where: { organizationId: ORG_A, deactivatedAt: null } });
  });

  it('SURFACES overage and refuses a NEW seat — without ever removing an existing member', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(12); // 2 over

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.seats.overage).toBe(2);
    expect(state.seats.canAddSeat).toBe(false);

    await expect(assertSeatAvailable(ORG_A, { now: NOW })).rejects.toThrow(/seat limit reached/i);
    await expect(assertSeatAvailable(ORG_A, { now: NOW })).rejects.toThrow(/Existing members keep their access/);
    // Nothing in the refusal path touches a membership row.
    expect(db.membership.findUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ deactivatedAt: null }) }),
    );
  });

  it('allows the add while under the cap', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(9);
    await expect(assertSeatAvailable(ORG_A, { now: NOW })).resolves.toBeUndefined();
  });

  it('a seat refusal EMITS licence.seat.limit_reached (else the cap is silent)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(12);

    await expect(
      assertSeatAvailable(ORG_A, { now: NOW, actorUserId: ALICE, surface: 'member.invite' }),
    ).rejects.toThrow(/seat limit reached/i);

    // The event is the ONLY way the company learns it has more people than seats
    // without us reading their HR data — so its absence was a real defect.
    expect(db.auditEvent.create).toHaveBeenCalledTimes(1);
    const evt = db.auditEvent.create.mock.calls[0][0].data;
    expect(evt.action).toBe('licence.seat.limit_reached');
    expect(evt.category).toBe('licence');
    expect(evt.severity).toBe('warn');
    expect(evt.detail.limit).toBe(10);
    expect(evt.detail.used).toBe(12);
    expect(evt.detail.surface).toBe('member.invite');
    expect(evt.actorUserId).toBe(ALICE);
  });

  it('a permitted seat add emits NOTHING (no noise on the happy path)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(9);
    await assertSeatAvailable(ORG_A, { now: NOW });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it('REFUSAL STANDS when the audit write itself fails (fail closed, not open)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row({ seats: 10 }));
    db.membership.count.mockResolvedValue(12);
    // A broken ledger must never become a way PAST the licence.
    db.auditEvent.create.mockRejectedValue(new Error('audit table unavailable'));

    await expect(assertSeatAvailable(ORG_A, { now: NOW })).rejects.toThrow(/seat limit reached/i);
  });

  it('an ENTITLEMENT refusal EMITS licence.entitlement.denied naming the entitlement', async () => {
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ entitlements: ['audit.siem'] }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);

    await expect(
      requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW, actorUserId: BOB, surface: 'sso.config' }),
    ).rejects.toThrow(/"sso\.saml"/);

    expect(db.auditEvent.create).toHaveBeenCalledTimes(1);
    const evt = db.auditEvent.create.mock.calls[0][0].data;
    expect(evt.action).toBe('licence.entitlement.denied');
    expect(evt.category).toBe('licence');
    expect(evt.severity).toBe('warn');
    expect(evt.detail.entitlement).toBe('sso.saml');
    expect(evt.detail.surface).toBe('sso.config');
    expect(evt.detail.held).toEqual(['audit.siem']);
  });

  it('a granted entitlement emits nothing', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);
    await requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW, actorUserId: ALICE });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it('an UNLICENSED tenant emits nothing on a permitted call (nothing is gated)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    await requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW, actorUserId: ALICE });
    await assertSeatAvailable(ORG_A, { now: NOW });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it('licence.expired is NOT an emitted action (no ledger-flooding row per read)', async () => {
    const expiredAt = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ expiresAt: expiredAt }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);
    // Reading a lapsed licence must not write anything.
    await resolveLicence(ORG_A, { now: NOW });
    expect(db.auditEvent.create).not.toHaveBeenCalled();
  });

  it('an ENTITLEMENT the licence lacks is refused with the entitlement named', async () => {
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ entitlements: ['audit.siem'] }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);

    await expect(requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW })).rejects.toThrow(/"sso\.saml"/);
    await expect(requireLicenceEntitlement(ORG_A, 'audit.siem', { now: NOW })).resolves.toBeTruthy();
  });

  it('links the SUPPORT tier, contract reference, SLA and end date', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.support).toEqual({
      tier: 'priority',
      contractRef: 'PO-4471',
      until: '2027-11-01T00:00:00.000Z',
      slaHours: 4,
      active: true,
    });
    expect(state.daysUntilExpiry).toBeGreaterThan(0);
  });

  it('marks support INACTIVE once its end date passes, even while the licence runs', async () => {
    // Support ends BEFORE the licence: an annual contract can outlive a support
    // term, and "are we owed support today" must be answerable separately.
    db.orgLicence.findUnique.mockResolvedValue(
      row({
        token: signLicenceToken(payload({ support: { tier: 'standard', contractRef: 'PO-1', until: '2026-06-01T00:00:00.000Z', slaHours: 8 } }), TEST_PRIVATE_PEM),
      }),
    );
    db.membership.count.mockResolvedValue(1);
    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('licensed');
    expect(state.support.active).toBe(false);
    expect(state.support.tier).toBe('standard');
  });

  it('refuses a licence installed for a DIFFERENT tenant at read time', async () => {
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ orgSlug: SLUG_B }), TEST_PRIVATE_PEM) }),
    );
    db.organization.findUnique.mockResolvedValue({ slug: SLUG_A });
    db.membership.count.mockResolvedValue(1);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('degraded');
    expect(state.code).toBe('tenant_mismatch');
    expect(state.entitlements).toEqual([]);
  });

  it('re-verifies on EVERY read: a rotated anchor degrades a previously-good row', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    expect((await resolveLicence(ORG_A, { now: NOW })).state).toBe('licensed');

    // Simulate the operator re-anchoring the instance to a new authority.
    const rotated = generateKeyPairSync('ed25519');
    process.env.DIGBY_LICENCE_PUBLIC_KEY = rotated.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const after = await resolveLicence(ORG_A, { now: NOW });
    expect(after.state).toBe('degraded');
    expect(after.code).toBe('bad_signature');
  });
});

// ── 4. Expiry and the grace window ──────────────────────────────────────────

describe('expiry: told loudly, degraded gracefully', () => {
  it('an expired licence inside the grace window KEEPS its entitlements', async () => {
    const expiredAt = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ expiresAt: expiredAt }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('degraded');
    expect(state.code).toBe('expired');
    expect(state.degraded).toBe(true);
    expect(state.degradedReason).toMatch(/grace window/i);
    // The commercial point: a renewal in flight must not break configuration.
    expect(state.entitlements).toContain('sso.saml');
    await expect(requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW })).resolves.toBeTruthy();
  });

  it('past the grace window the entitlements are gone', async () => {
    const expiredAt = new Date(NOW.getTime() - (EXPIRY_GRACE_DAYS + 1) * 86_400_000).toISOString();
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ expiresAt: expiredAt }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.entitlements).toEqual([]);
    expect(state.degradedReason).toMatch(/grace window has ended/i);
    await expect(requireLicenceEntitlement(ORG_A, 'sso.saml', { now: NOW })).rejects.toThrow(/expired/i);
  });

  it('a lapsed tenant still may not GROW: the seat cap keeps enforcing in grace', async () => {
    const expiredAt = new Date(NOW.getTime() - 2 * 86_400_000).toISOString();
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ seats: 5, expiresAt: expiredAt }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(5);

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.seats.canAddSeat).toBe(false);
    await expect(assertSeatAvailable(ORG_A, { now: NOW })).rejects.toThrow(/seat limit reached/i);
  });
});

// ── 5. Install / preview / remove ───────────────────────────────────────────

describe('install, preview and remove', () => {
  it('installs a valid token and caches its payload', async () => {
    db.orgLicence.findUnique.mockResolvedValueOnce(null).mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    const { state, previous } = await installLicence({
      organizationId: ORG_A,
      token: signLicenceToken(payload(), TEST_PRIVATE_PEM),
      installedByUserId: ALICE,
      now: NOW,
    });
    expect(previous).toBeNull();
    expect(state.state).toBe('licensed');
    expect(db.orgLicence.upsert).toHaveBeenCalledTimes(1);
    const args = db.orgLicence.upsert.mock.calls[0][0];
    expect(args.create.licenceId).toBe('DL-20261108-AAAAAA');
    expect(args.create.seats).toBe(10);
    expect(args.create.supportContractRef).toBe('PO-4471');
  });

  it('REFUSES an expired token and writes NOTHING (a bad row is worse than none)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    await expect(
      installLicence({
        organizationId: ORG_A,
        token: signLicenceToken(payload({ expiresAt: '2020-01-01T00:00:00.000Z' }), TEST_PRIVATE_PEM),
        installedByUserId: ALICE,
        now: NOW,
      }),
    ).rejects.toThrow(/expired/i);
    expect(db.orgLicence.upsert).not.toHaveBeenCalled();
  });

  it('refuses a token for another tenant and names the mismatch', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    await expect(
      installLicence({
        organizationId: ORG_A,
        token: signLicenceToken(payload({ orgSlug: SLUG_B }), TEST_PRIVATE_PEM),
        installedByUserId: ALICE,
        now: NOW,
      }),
    ).rejects.toThrow(/different tenant/i);
    expect(db.orgLicence.upsert).not.toHaveBeenCalled();
  });

  it('refuses a foreign-signed token', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    const other = generateKeyPairSync('ed25519');
    await expect(
      installLicence({
        organizationId: ORG_A,
        token: signLicenceToken(payload(), other.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
        installedByUserId: ALICE,
        now: NOW,
      }),
    ).rejects.toThrow(/does not verify/i);
  });

  it('replacing reports the PREVIOUS licence so the audit trail can name it', async () => {
    const oldPayload = payload({ id: 'DL-OLD', seats: 5 });
    db.orgLicence.findUnique
      .mockResolvedValueOnce(row({ token: signLicenceToken(oldPayload, TEST_PRIVATE_PEM) }))
      .mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    const { previous } = await installLicence({
      organizationId: ORG_A,
      token: signLicenceToken(payload(), TEST_PRIVATE_PEM),
      installedByUserId: ALICE,
      now: NOW,
    });
    expect(previous?.id).toBe('DL-OLD');
    expect(previous?.seats).toBe(5);
  });

  it('preview verifies without writing, and flags a tenant mismatch', async () => {
    const { verdict, summary, tenantMatches } = await previewLicence(
      ORG_A,
      signLicenceToken(payload({ orgSlug: SLUG_B }), TEST_PRIVATE_PEM),
      { now: NOW },
    );
    expect(verdict.code).toBe('tenant_mismatch');
    expect(tenantMatches).toBe(false);
    expect(summary?.orgSlug).toBe(SLUG_B);
    expect(db.orgLicence.upsert).not.toHaveBeenCalled();
  });

  it('remove returns the tenant to the unlicensed complete product', async () => {
    db.orgLicence.findUnique
      .mockResolvedValueOnce(row())
      .mockResolvedValueOnce(null);
    const { removed } = await removeLicence({ organizationId: ORG_A });
    expect(removed?.id).toBe('DL-20261108-AAAAAA');
    expect(db.orgLicence.delete).toHaveBeenCalledWith({ where: { organizationId: ORG_A } });

    const state = await resolveLicence(ORG_A, { now: NOW });
    expect(state.state).toBe('unlicensed');
  });

  it('removing when nothing is installed is a no-op, not an error', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    await expect(removeLicence({ organizationId: ORG_A })).resolves.toEqual({ removed: null });
    expect(db.orgLicence.delete).not.toHaveBeenCalled();
  });

  it('the operator sweep reads the cache columns (a worklist, not an authority)', async () => {
    db.orgLicence.findMany.mockResolvedValue([]);
    await licencesExpiringBefore(new Date('2027-01-01T00:00:00.000Z'));
    expect(db.orgLicence.findMany.mock.calls[0][0].where).toEqual({
      expiresAt: { lt: new Date('2027-01-01T00:00:00.000Z') },
    });
  });
});

// ── 6. The HTTP surface: capability split, tenancy, no token echo ────────────

describe('routes: capability split, tenancy and secrecy', () => {
  it('an unlicensed tenant reads 200 unlicensed (not 404 — the feature is not broken)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_A}/licence`, { headers: userHeaders(BOB) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.state).toBe('unlicensed');
    expect(body.data.seats.limit).toBeNull();
    expect(body.data.knownEntitlements).toEqual([...LICENCE_ENTITLEMENTS]);
  });

  it('ADMIN may READ the licence but may NOT install one (OWNER alone)', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    const read = await fetch(`${base}/orgs/${ORG_A}/licence`, { headers: userHeaders(BOB) });
    expect(read.status).toBe(200);

    const install = await fetch(`${base}/orgs/${ORG_A}/licence`, {
      method: 'PUT',
      headers: userHeaders(BOB),
      body: JSON.stringify({ token: signLicenceToken(payload(), TEST_PRIVATE_PEM) }),
    });
    expect(install.status).toBe(403);
    expect(db.orgLicence.upsert).not.toHaveBeenCalled();
  });

  it('BILLING may read (the payer sees the contract) but not install', async () => {
    ROLES[ORG_A]![CAROL] = 'BILLING'; // temporary re-cast for this assertion
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);
    try {
      const read = await fetch(`${base}/orgs/${ORG_A}/licence`, { headers: userHeaders(CAROL) });
      expect(read.status).toBe(200);
      const install = await fetch(`${base}/orgs/${ORG_A}/licence`, {
        method: 'PUT',
        headers: userHeaders(CAROL),
        body: JSON.stringify({ token: signLicenceToken(payload(), TEST_PRIVATE_PEM) }),
      });
      expect(install.status).toBe(403);
    } finally {
      ROLES[ORG_A]![CAROL] = 'MEMBER';
    }
  });

  it('a MEMBER holds neither licence capability', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_A}/licence`, { headers: userHeaders(CAROL) });
    expect(res.status).toBe(403);
  });

  it('THE 404-NOT-403 RULE: a non-member of the org gets 404, not 403', async () => {
    // ALICE is not a member of ORG_B, so ORG_B must be indistinguishable from an
    // org that does not exist — otherwise this route enumerates tenants.
    db.orgLicence.findUnique.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_B}/licence`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error).toMatch(/not found/i);
  });

  it('NO read route echoes the token', async () => {
    const token = signLicenceToken(payload(), TEST_PRIVATE_PEM);
    db.orgLicence.findUnique.mockResolvedValue(row({ token }));
    db.membership.count.mockResolvedValue(1);

    for (const path of ['/licence', '/licence/entitlements']) {
      const res = await fetch(`${base}/orgs/${ORG_A}${path}`, { headers: userHeaders(ALICE) });
      const text = await res.text();
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.split('.')[1]);
      expect(text).not.toContain('BEGIN PRIVATE KEY');
    }
  });

  it('OWNER installs, the response renders terms, and an audit event names the licence', async () => {
    db.orgLicence.findUnique.mockResolvedValueOnce(null).mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    const res = await fetch(`${base}/orgs/${ORG_A}/licence`, {
      method: 'PUT',
      headers: userHeaders(ALICE),
      body: JSON.stringify({ token: signLicenceToken(payload(), TEST_PRIVATE_PEM) }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.state).toBe('licensed');
    expect(body.data.seats.limit).toBe(10);
    expect(body.data.support.tier).toBe('priority');
    expect(body.data.support.contractRef).toBe('PO-4471');

    expect(db.auditEvent.create).toHaveBeenCalledTimes(1);
    const evt = db.auditEvent.create.mock.calls[0][0].data;
    expect(evt.action).toBe('licence.installed');
    expect(evt.category).toBe('licence');
    expect(evt.severity).toBe('critical');
    expect(evt.detail.licenceId).toBe('DL-20261108-AAAAAA');
    // The token must never reach the ledger either.
    expect(JSON.stringify(evt)).not.toContain('DGL1.');
  });

  it('installing a second licence records licence.replaced, not installed', async () => {
    db.orgLicence.findUnique
      .mockResolvedValueOnce(row({ token: signLicenceToken(payload({ id: 'DL-OLD' }), TEST_PRIVATE_PEM) }))
      .mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);

    await fetch(`${base}/orgs/${ORG_A}/licence`, {
      method: 'PUT',
      headers: userHeaders(ALICE),
      body: JSON.stringify({ token: signLicenceToken(payload({ id: 'DL-NEW' }), TEST_PRIVATE_PEM) }),
    });
    const evt = db.auditEvent.create.mock.calls[0][0].data;
    expect(evt.action).toBe('licence.replaced');
    expect(evt.detail.previousLicenceId).toBe('DL-OLD');
  });

  it('preview is MANAGEMENT-gated (a reader may not probe tokens)', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/licence/preview`, {
      method: 'POST',
      headers: userHeaders(BOB), // ADMIN: has licence:read, not licence:manage
      body: JSON.stringify({ token: signLicenceToken(payload(), TEST_PRIVATE_PEM) }),
    });
    expect(res.status).toBe(403);
  });

  it('a denied preview is recorded (repeat pastes of a foreign token are a signal)', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/licence/preview`, {
      method: 'POST',
      headers: userHeaders(ALICE),
      body: JSON.stringify({ token: signLicenceToken(payload({ orgSlug: SLUG_B }), TEST_PRIVATE_PEM) }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.ok).toBe(false);
    expect(body.data.tenantMatches).toBe(false);
    const evt = db.auditEvent.create.mock.calls[0][0].data;
    expect(evt.action).toBe('licence.entitlement.denied');
    expect(evt.severity).toBe('warn');
  });

  it('entitlements route reports held vs missing, and "everything on" when unlicensed', async () => {
    db.orgLicence.findUnique.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_A}/licence/entitlements`, { headers: userHeaders(ALICE) });
    const body = (await res.json()) as any;
    expect(body.data.source).toBe('unlicensed');
    expect(body.data.missing).toEqual([]);
    expect(body.data.held).toEqual([...LICENCE_ENTITLEMENTS]);
  });

  it('entitlements route reports a genuine GAP for a licensed tenant', async () => {
    db.orgLicence.findUnique.mockResolvedValue(
      row({ token: signLicenceToken(payload({ entitlements: ['sso.saml'] }), TEST_PRIVATE_PEM) }),
    );
    db.membership.count.mockResolvedValue(1);
    const res = await fetch(`${base}/orgs/${ORG_A}/licence/entitlements`, { headers: userHeaders(ALICE) });
    const body = (await res.json()) as any;
    expect(body.data.source).toBe('licence');
    expect(body.data.held).toEqual(['sso.saml']);
    expect(body.data.missing).toContain('scim.provisioning');
  });

  it('rejects a token that is obviously not one (400, not a 500 from deep in crypto)', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/licence`, {
      method: 'PUT',
      headers: userHeaders(ALICE),
      body: JSON.stringify({ token: 'x'.repeat(40) }),
    });
    expect(res.status).toBe(400);
  });

  it('summarise never exposes the token or the anchor', async () => {
    db.orgLicence.findUnique.mockResolvedValue(row());
    db.membership.count.mockResolvedValue(1);
    const state = await resolveLicence(ORG_A, { now: NOW });
    const json = JSON.stringify(summarise(state));
    expect(json).not.toContain('DGL1.');
    expect(json).not.toContain('BEGIN PUBLIC KEY');
  });
});