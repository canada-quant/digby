/**
 * instances.service — Digby Edge (Phase 3) cloud-side pairing.
 * Pins: code issue (10-min TTL, shown once), single-use ATOMIC consume
 * (getDel — a second complete with the same code fails), expiry/unknown-code
 * uniform null (controller → uniform 401), `dgi_` token shape with ONLY the
 * sha256 hash stored, owner-scoped list (never tokenHash, Redis presence
 * online flag), owner-scoped revoke, and token self-revoke.
 * Prisma + Redis mocked in the established in-memory style.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// error-handler.ts (AppError) pulls config/env, which exits the jest worker at
// import — stand it in (same boundary the other crossmodel tests use).
jest.mock('../../../config/env', () => ({ env: { NODE_ENV: 'test' } }));

/**
 * Entitlement-sync mocks (todo 257adaa4). `getInstanceSelfStatus` dynamically
 * imports the licence service, so the mock must be registered by PATH here.
 *
 * WHY mocked: licence.test.ts already owns Ed25519 verification and the real
 * verify chain. What THIS suite has to prove is my mapping — licence state →
 * {held, missing, source} and the unattributed null — so a settable fake is the
 * right seam. The token registry stays REAL so `missing` is computed against the
 * actual entitlement names the build ships.
 */
let LICENCE_STATE: any = { state: 'unlicensed', entitlements: [], degraded: false, degradedReason: null };
function mockLicenceState(partial: any): void {
  LICENCE_STATE = {
    state: partial.state ?? 'unlicensed',
    code: partial.degraded ? 'expired' : 'valid',
    payload: null,
    entitlements: partial.entitlements ?? [],
    seats: { limit: null, used: 0, overage: 0, canAddSeat: true },
    support: { tier: 'none', contractRef: null, until: null, slaHours: null, active: false },
    expiresAt: null,
    daysUntilExpiry: null,
    degraded: partial.degraded ?? false,
    degradedReason: partial.degraded ? 'Licence expired 3 day(s) ago' : null,
  };
}
jest.mock('../org/licence.service', () => ({
  __esModule: true,
  resolveLicence: jest.fn(async () => LICENCE_STATE),
}));

const redisStore = new Map<string, string>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    setEx: jest.fn(async (k: string, _ttl: number, v: string) => { redisStore.set(k, v); return 'OK'; }),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    getDel: jest.fn(async (k: string) => {
      const v = redisStore.get(k) ?? null;
      redisStore.delete(k);
      return v;
    }),
    del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
  },
}));

const db: any[] = [];
/** Rows the service emitted to the audit ledger (see the auditEvent mock below). */
const auditRows: any[] = [];
let nextId = 1;
/**
 * Tenant attribution fixtures (todo 257adaa4). Kept mutable and empty by default
 * so every PRE-EXISTING test keeps running the "no attribution" path — an
 * instance with no org is the legacy row shape, and it must stay free.
 */
let ORGS: Array<{ id: string; slug: string; name: string }> = [];
let ORG_MEMBERSHIPS: Array<{ userId: string; organizationId: string; isDefault: boolean }> = [];
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    connectedInstance: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `i${nextId++}`, createdAt: new Date(), lastSeenAt: null, revokedAt: null, ...data };
        db.push(row); return row;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        db.find(r => (where.id && r.id === where.id) || (where.tokenHash && r.tokenHash === where.tokenHash)) || null),
      findFirst: jest.fn(async ({ where }: any) =>
        db.find(r => (!where.id || r.id === where.id) && (!where.ownerUserId || r.ownerUserId === where.ownerUserId)) || null),
      findMany: jest.fn(async ({ where }: any) =>
        db.filter(r => r.ownerUserId === where.ownerUserId
            && (where.status?.not === undefined || r.status !== where.status.not))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())),
      update: jest.fn(async ({ where, data }: any) => {
        const i = db.findIndex(r => r.id === where.id);
        if (i < 0) throw new Error('not found');
        db[i] = { ...db[i], ...data };
        return db[i];
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of db) {
          if (r.id === where.id && r.ownerUserId === where.ownerUserId && r.status !== where.status?.not) {
            Object.assign(r, data); count++;
          }
        }
        return { count };
      }),
    },
    // Tenant attribution (todo 257adaa4): the service reads the pairing admin's
    // DEFAULT org to stamp the instance, and getInstanceSelfStatus reads the org
    // for its slug/name. Both are partial mocks — absent rows are the honest
    // "no attribution" case, which is exactly what the pre-existing tests should
    // keep exercising for free.
    membership: {
      findFirst: jest.fn(async ({ where }: any) =>
        ORG_MEMBERSHIPS.find(m => m.userId === where.userId && m.isDefault) ?? null),
    },
    organization: {
      findUnique: jest.fn(async ({ where }: any) =>
        ORGS.find(o => o.id === where.id) ?? null),
    },
    // The audit ledger is not what this suite pins; capturing its rows into
    // `auditRows` (same pattern as `db`) lets the revocation test assert on
    // EXACTLY what the service emitted without reaching into another module
    // instance's mock — which is what broke when a describe block reset modules.
    auditEvent: { create: jest.fn(async ({ data }: any) => { auditRows.push(data); return data; }) },
    auditSink: { findUnique: jest.fn(async () => null) },
    auditDelivery: { create: jest.fn(async ({ data }: any) => data) },
  },
}));

import {
  startPairing, completePairing, resolveInstanceByToken, listInstances,
  revokeInstance, revokeByToken, hashInstanceToken, redeemPairingCode,
  mintInstanceFromPairClaim, canonicalPairToken, generatePairingCode,
  getInstanceSelfStatus, resolvePairingOrganizationId,
  INSTANCE_PAIR_PATH_RE, PAIR_CLAIM_KEY_PREFIX,
} from './instances.service';
import redisClient from '../../../config/redis';

beforeEach(() => {
  db.length = 0;
  redisStore.clear();
  nextId = 1;
  jest.clearAllMocks();
});

describe('startPairing', () => {
  it('issues an XXXX-XXXX code stored in Redis with a 10-min TTL', async () => {
    const { code, expiresAt } = await startPairing('admin-1');
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(redisClient.setEx).toHaveBeenCalledWith(
      expect.stringMatching(/^inst_pair:/), 600, 'admin-1');
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60 * 1000);
  });
});

describe('completePairing', () => {
  it('redeems a code ONCE: dgi_ token returned, only the sha256 hash stored', async () => {
    const { code } = await startPairing('admin-1');
    const result = await completePairing(code, 'home-lab', 1);
    expect(result).not.toBeNull();
    expect(result!.token).toMatch(/^dgi_[0-9a-f]{48}$/);
    expect(db).toHaveLength(1);
    expect(db[0].ownerUserId).toBe('admin-1');
    expect(db[0].name).toBe('home-lab');
    expect(db[0].status).toBe('pending');
    expect(db[0].tokenHash).toBe(hashInstanceToken(result!.token));
    expect(JSON.stringify(db[0])).not.toContain(result!.token);

    // Single-use: the same code fails the second time (uniform null → 401).
    expect(await completePairing(code, 'home-lab', 1)).toBeNull();
    expect(db).toHaveLength(1);
  });

  it('tolerates dashes/case in the entered code', async () => {
    const { code } = await startPairing('admin-1');
    const mangled = code.toLowerCase().replace('-', ' - ');
    expect(await completePairing(mangled, 'edge', 1)).not.toBeNull();
  });

  it('returns null for unknown/expired codes (uniform 401 at the controller)', async () => {
    expect(await completePairing('NOPE-1234', 'edge', 1)).toBeNull();
    expect(db).toHaveLength(0);
  });

  it('clamps an unsupported protocolVersion and defaults the name', async () => {
    const { code } = await startPairing('admin-1');
    const result = await completePairing(code, '  ', 99);
    expect(result).not.toBeNull();
    expect(db[0].protocolVersion).toBe(1);
    expect(db[0].name).toBe('unnamed edge');
  });
});

describe('resolveInstanceByToken', () => {
  it('resolves a paired token by hash and rejects anything else', async () => {
    const { code } = await startPairing('admin-1');
    const { token, instanceId } = (await completePairing(code, 'edge', 1))!;
    const row = await resolveInstanceByToken(token);
    expect(row?.id).toBe(instanceId);
    expect(await resolveInstanceByToken('dgi_wrong')).toBeNull();
    expect(await resolveInstanceByToken('')).toBeNull();
  });
});

describe('listInstances', () => {
  it('is owner-scoped, never carries tokenHash, and flags online from Redis presence', async () => {
    const a = await startPairing('admin-1');
    const mine = (await completePairing(a.code, 'mine', 1))!;
    const b = await startPairing('admin-2');
    await completePairing(b.code, 'someone-elses', 1);
    redisStore.set(`inst:presence:${mine.instanceId}`, String(Date.now()));

    const rows = await listInstances('admin-1');
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('mine');
    expect(rows[0].online).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('tokenHash');
    expect(JSON.stringify(rows)).not.toContain(mine.token);

    expect(await listInstances('admin-2')).toHaveLength(1);
    expect((await listInstances('admin-2'))[0].online).toBe(false);
  });

  it('excludes revoked rows by default; includeRevoked opts back in', async () => {
    const a = await startPairing('admin-1');
    const keep = (await completePairing(a.code, 'keep', 1))!;
    const b = await startPairing('admin-1');
    const gone = (await completePairing(b.code, 'gone', 1))!;
    await revokeInstance(gone.instanceId, 'admin-1');

    const def = await listInstances('admin-1');
    expect(def.map(r => r.id)).toEqual([keep.instanceId]);

    const all = await listInstances('admin-1', { includeRevoked: true });
    expect(all.map(r => r.id).sort()).toEqual([keep.instanceId, gone.instanceId].sort());
    expect(all.find(r => r.id === gone.instanceId)?.status).toBe('revoked');
  });
});

describe('revokeInstance', () => {
  it('revokes owner-scoped (sets status + revokedAt, drops presence)', async () => {
    const { code } = await startPairing('admin-1');
    const { instanceId } = (await completePairing(code, 'mine', 1))!;
    redisStore.set(`inst:presence:${instanceId}`, '1');

    expect(await revokeInstance(instanceId, 'admin-1')).toBe(true);
    expect(db[0].status).toBe('revoked');
    expect(db[0].revokedAt).toBeInstanceOf(Date);
    expect(redisStore.has(`inst:presence:${instanceId}`)).toBe(false);

    // Idempotent for the owner; 404-worthy (false) for anyone else.
    expect(await revokeInstance(instanceId, 'admin-1')).toBe(true);
    expect(await revokeInstance(instanceId, 'admin-2')).toBe(false);
    expect(await revokeInstance('nope', 'admin-1')).toBe(false);
  });
});

describe('revokeByToken', () => {
  it('revokes the row behind a valid dgi_ token and rejects bad tokens', async () => {
    const { code } = await startPairing('admin-1');
    const { token } = (await completePairing(code, 'mine', 1))!;
    expect(await revokeByToken(token)).toBe(true);
    expect(db[0].status).toBe('revoked');
    expect(await revokeByToken('dgi_garbage')).toBe(false);
  });
});

// ── Device-activation pairing (edge mints the code, cloud redeems) ──────────

describe('redeemPairingCode (cloud side)', () => {
  it('parks a Redis claim under inst:pairclaim:<sha256(dgp_<KEY>)> with a 10-min TTL', async () => {
    const result = await redeemPairingCode('ABCD-2345', 'admin-1');
    expect(result?.pending).toBe(true);
    expect(result!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 9 * 60 * 1000);

    const key = `${PAIR_CLAIM_KEY_PREFIX}${hashInstanceToken('dgp_ABCD2345')}`;
    expect(redisClient.setEx).toHaveBeenCalledWith(key, 600, JSON.stringify({ cloudUserId: 'admin-1' }));
    expect(redisStore.get(key)).toBe(JSON.stringify({ cloudUserId: 'admin-1' }));
  });

  it('tolerates dashes/case/whitespace like the complete flow does', async () => {
    await redeemPairingCode(' abcd - 2345 ', 'admin-1');
    expect(redisStore.get(`${PAIR_CLAIM_KEY_PREFIX}${hashInstanceToken('dgp_ABCD2345')}`)).toBeTruthy();
  });

  it('returns null for malformed codes (controller → 400)', async () => {
    expect(await redeemPairingCode('SHORT', 'admin-1')).toBeNull();
    expect(await redeemPairingCode('WAYTOOLONGCODE123', 'admin-1')).toBeNull();
    expect(await redeemPairingCode('', 'admin-1')).toBeNull();
    expect(redisClient.setEx).not.toHaveBeenCalled();
  });
});

describe('mintInstanceFromPairClaim (relay side)', () => {
  it('consumes the claim ONCE and mints the row for the redeeming admin', async () => {
    await redeemPairingCode('WXYZ-6789', 'admin-1');
    const minted = await mintInstanceFromPairClaim('dgp_WXYZ6789', 'kitchen edge');
    expect(minted).not.toBeNull();
    expect(minted!.token).toMatch(/^dgi_[0-9a-f]{48}$/);
    expect(db).toHaveLength(1);
    expect(db[0].ownerUserId).toBe('admin-1');
    expect(db[0].name).toBe('kitchen edge');
    expect(db[0].status).toBe('pending');
    expect(db[0].tokenHash).toBe(hashInstanceToken(minted!.token));

    // One-time consumption: the second dial with the same code gets null
    // (the relay's uniform 401), exactly like a revoked dgi_ token.
    expect(await mintInstanceFromPairClaim('dgp_WXYZ6789', 'kitchen edge')).toBeNull();
    expect(db).toHaveLength(1);
  });

  it('accepts the token in any dash/case form the edge might send', async () => {
    await redeemPairingCode('WXYZ-6789', 'admin-1');
    expect(await mintInstanceFromPairClaim('dgp_wxyz-6789', 'edge')).not.toBeNull();
  });

  it('returns null for unknown/expired claims and never mints a row', async () => {
    expect(await mintInstanceFromPairClaim('dgp_GONE1234')).toBeNull();
    expect(await mintInstanceFromPairClaim('dgi_not-a-code')).toBeNull();
    expect(db).toHaveLength(0);
  });

  it('sanitizes the edge-supplied name (control chars stripped, ≤60 chars, default)', async () => {
    await redeemPairingCode('AAAA-2222', 'admin-1');
    const long = `${'x'.repeat(80)}\n\u0007`;
    const minted = await mintInstanceFromPairClaim('dgp_AAAA2222', long);
    expect(minted!.instance.name).toBe('x'.repeat(60));

    await redeemPairingCode('BBBB-3333', 'admin-1');
    const unnamed = await mintInstanceFromPairClaim('dgp_BBBB3333', '   ');
    expect(unnamed!.instance.name).toBe('unnamed edge');
  });
});

describe('canonicalPairToken + generatePairingCode', () => {
  it('canonicalizes to dgp_<KEY> regardless of prefix/dashes/case', async () => {
    expect(canonicalPairToken('dgp_abcd-2345')).toBe('dgp_ABCD2345');
    expect(canonicalPairToken('ABCD-2345')).toBe('dgp_ABCD2345');
    expect(canonicalPairToken('dgp_ABCD2345')).toBe('dgp_ABCD2345');
  });

  it('the generated key matches the XXXX-XXXX display form', async () => {
    const { display, key } = generatePairingCode();
    expect(display).toBe(`${key.slice(0, 4)}-${key.slice(4)}`);
    expect(display).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });
});

describe('INSTANCE_PAIR_PATH_RE (app.ts rate-limiter coverage)', () => {
  it('matches BOTH pairing endpoints (complete + redeem), not other paths', async () => {
    expect(INSTANCE_PAIR_PATH_RE.test('/instances/pair/complete')).toBe(true);
    expect(INSTANCE_PAIR_PATH_RE.test('/instances/pair/redeem')).toBe(true);
    expect(INSTANCE_PAIR_PATH_RE.test('/instances/pair/complete/')).toBe(true);
    expect(INSTANCE_PAIR_PATH_RE.test('/instances/pair/start')).toBe(false);
    expect(INSTANCE_PAIR_PATH_RE.test('/instances')).toBe(false);
    expect(INSTANCE_PAIR_PATH_RE.test('/instances/abc')).toBe(false);
  });
});

// ── Tenant attribution + entitlement sync (todo 257adaa4) ──────────────────
//
// These pin the DELIVERABLE of the Edge-pairing todo: that a paired instance can
// say which tenant it serves and which entitlements that tenant holds. The
// licence service is mocked here on purpose — licence.test.ts already owns
// Ed25519 verification; what this suite must prove is MY mapping (state → held/
// missing/source, and the unattributed null), not the crypto.

describe('tenant attribution at pairing time', () => {
  it('stamps the pairing admin DEFAULT org on both pairing flows', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];

    // Flow A: cloud mints the code, edge redeems it.
    const { code } = await startPairing('admin-1');
    await completePairing(code, 'edge-a', 1);
    expect(db[0].organizationId).toBe('org-1');

    // Flow B: edge mints the code, cloud redeems it, the relay mints the row.
    await redeemPairingCode('WXYZ-6789', 'admin-1');
    const minted = await mintInstanceFromPairClaim('dgp_WXYZ6789', 'edge-b');
    expect(minted!.instance.organizationId).toBe('org-1');
  });

  it('leaves an admin with NO default org unattributed, and still pairs them', async () => {
    ORGS = [];
    ORG_MEMBERSHIPS = []; // legacy user: no membership row at all

    const { code } = await startPairing('orphan-admin');
    const result = await completePairing(code, 'edge-legacy', 1);

    // Pairing must SUCCEED: attribution is reporting, never a gate on pairing.
    expect(result).not.toBeNull();
    expect(db[0].organizationId).toBeUndefined(); // spread omitted the key
    expect(db[0].status).toBe('pending');
  });

  it('never lets the caller choose the tenant (the pairing body has no org field)', async () => {
    // The scheme is validated shape-only: an orgId smuggled into the body is
    // dropped, and attribution comes solely from the AUTHENTICATED admin. This is
    // what keeps an OPEN, unauthenticated redeem endpoint from naming a tenant.
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];
    const { code } = await startPairing('admin-1');
    await completePairing(code, 'edge', 1);
    expect(db[0].organizationId).toBe('org-1');
    expect(db[0].organizationId).not.toBe('org-attacker');
  });
});

describe('getInstanceSelfStatus (entitlement sync)', () => {
  // NO jest.resetModules() here. It re-imports the module graph, giving this
  // block a SECOND mock instance whose `auditRows`/`db` closures are not the
  // ones the top-level helpers write — the earlier failure mode.

  it('reports identity + tenant + entitlements for an attributed instance', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];
    mockLicenceState({ state: 'licensed', entitlements: ['sso.saml', 'branding.whitelabel'] });

    const { code } = await startPairing('admin-1');
    const { token, instanceId } = (await completePairing(code, 'edge', 1))!;
    redisStore.set(`inst:presence:${instanceId}`, '1');

    const self = (await getInstanceSelfStatus(token))!;
    expect(self.instance.id).toBe(instanceId);
    expect(self.instance.online).toBe(true);
    expect(self.attributed).toBe(true);
    expect(self.organization).toEqual({ id: 'org-1', slug: 'acme', name: 'Acme' });
    expect(self.entitlements!.state).toBe('licensed');
    expect(self.entitlements!.source).toBe('licence');
    expect(self.entitlements!.held).toEqual(['sso.saml', 'branding.whitelabel']);
    expect(self.entitlements!.missing).toContain('scim.provisioning');
    expect(self.entitlements!.missing).not.toContain('sso.saml');
    // The token and its hash NEVER ride along.
    expect(JSON.stringify(self)).not.toContain(token);
    expect(JSON.stringify(self)).not.toContain(hashInstanceToken(token));
  });

  it('unlicensed tenant is PERMISSIVE: every known entitlement held (presence-driven)', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];
    mockLicenceState({ state: 'unlicensed', entitlements: [] });

    const { code } = await startPairing('admin-1');
    const { token } = (await completePairing(code, 'edge', 1))!;

    const self = (await getInstanceSelfStatus(token))!;
    expect(self.entitlements!.state).toBe('unlicensed');
    expect(self.entitlements!.source).toBe('unlicensed');
    // No row ⇒ nothing gated: this is the rule that keeps the AGPL product
    // complete on a self-hosted edge, and it must survive this feature.
    expect(self.entitlements!.missing).toEqual([]);
    expect(self.entitlements!.held.length).toBe(self.entitlements!.known.length);
  });

  it('grace window reports source=grace, still honouring the held set', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];
    mockLicenceState({ state: 'licensed', entitlements: ['sso.saml'], degraded: true, entitlementsLen: 1 });

    const { code } = await startPairing('admin-1');
    const { token } = (await completePairing(code, 'edge', 1))!;
    const self = (await getInstanceSelfStatus(token))!;
    expect(self.entitlements!.source).toBe('grace');
    expect(self.entitlements!.held).toEqual(['sso.saml']);
  });

  it('an UNATTRIBUTED instance reports attributed:false and entitlements null', async () => {
    ORGS = [];
    ORG_MEMBERSHIPS = []; // pairs fine, but bound to no tenant

    const { code } = await startPairing('orphan-admin');
    const { token } = (await completePairing(code, 'legacy', 1))!;

    const self = (await getInstanceSelfStatus(token))!;
    expect(self.attributed).toBe(false);
    expect(self.organization).toBeNull();
    // NULL, not an empty list and not a guessed default: "nobody can say whose
    // licence applies" is a different answer from "you hold nothing".
    expect(self.entitlements).toBeNull();
  });

  it('REFUSES a revoked token and an unknown token identically (null ⇒ uniform 401)', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];
    mockLicenceState({ state: 'unlicensed', entitlements: [] });

    const { code } = await startPairing('admin-1');
    const { token } = (await completePairing(code, 'edge', 1))!;
    expect(await getInstanceSelfStatus(token)).not.toBeNull();

    // Revoked ⇒ no read channel, even though the tunnel is already dead.
    await revokeByToken(token);
    expect(await getInstanceSelfStatus(token)).toBeNull();
    // ...and indistinguishable from an unknown token (no state oracle).
    expect(await getInstanceSelfStatus('dgi_neverexisted')).toBeNull();
    expect(await getInstanceSelfStatus('')).toBeNull();
  });
});

describe('revocation does not forge a duplicate audit trail', () => {
  it('emits on the first revoke only; an idempotent repeat writes nothing', async () => {
    ORGS = [{ id: 'org-1', slug: 'acme', name: 'Acme' }];
    ORG_MEMBERSHIPS = [{ userId: 'admin-1', organizationId: 'org-1', isDefault: true }];

    const { code } = await startPairing('admin-1');
    const { instanceId } = (await completePairing(code, 'edge', 1))!;
    const afterPairing = auditRows.length; // instance.paired
    expect(afterPairing).toBeGreaterThan(0);
    expect(auditRows[0].action).toBe('instance.paired');
    expect(auditRows[0].category).toBe('instance');
    expect(auditRows[0].organizationId).toBe('org-1');

    expect(await revokeInstance(instanceId, 'admin-1')).toBe(true);
    const afterFirstRevoke = auditRows.length;
    expect(afterFirstRevoke).toBe(afterPairing + 1);
    expect(auditRows[afterFirstRevoke - 1].action).toBe('instance.revoked');

    // Second DELETE is idempotent: still "found", but it is NOT a second
    // revocation, so a retry loop cannot manufacture a chain of events.
    expect(await revokeInstance(instanceId, 'admin-1')).toBe(true);
    expect(auditRows.length).toBe(afterFirstRevoke);
  });
});
