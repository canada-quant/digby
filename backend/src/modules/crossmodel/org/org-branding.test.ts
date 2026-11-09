/**
 * PER-ORGANIZATION WHITE-LABEL BRANDING — behaviour pins (todo 9a19e00a).
 *
 * What this file is FOR. The feature's risk is not "does the logo appear" — that
 * is visible in ten seconds. The risks are the ones that fail silently:
 *
 *   1. TENANT BLEED. Org A reading or writing org B's branding. Pinned here at
 *      the HTTP boundary (a foreign revision is a 404, never a 403, so it cannot
 *      be used as an existence oracle) AND at the service boundary (every query
 *      carries an organizationId predicate).
 *   2. THE VALIDATOR. A lying Content-Type, an SVG (which can execute script on
 *      a same-origin asset route), an oversized file, a file whose dimensions are
 *      not what its slot needs. Each is a separate rejection with an operator-
 *      facing reason, and NOTHING is written when any of them fires.
 *   3. PREVIEW WRITING. A "preview" that quietly activates would be the worst
 *      possible bug here: an admin checking their work would publish it.
 *   4. ROLLBACK DRIFT. A rollback that re-uploads or re-encodes is not a rollback.
 *      The pinned property is that the restored asset's sha256 is the SAME value
 *      it had when it was last live.
 *   5. THE LEDGER BECOMING A BYPASS. An audit write failure must never change the
 *      outcome of the mutation it observes — same rule the licence feature pins.
 *
 * NOT EXERCISED HERE (stated so the gap is not mistaken for coverage): the
 * partial unique index that enforces one-active-per-org, and the FK cascades.
 * Those are DATABASE constraints — they are asserted structurally (the migration
 * declares them) and by `prisma validate` in the verify chain. A mocked Prisma
 * client cannot prove a real index exists.
 */

jest.mock('../../../config/database', () => {
  const client: Record<string, any> = {
    orgBrandingRevision: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
    orgBrandingAsset: { findFirst: jest.fn(), create: jest.fn(), upsert: jest.fn() },
    membership: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    organization: { findUnique: jest.fn(), update: jest.fn() },
    auditEvent: { create: jest.fn() },
    auditDelivery: { create: jest.fn(), findMany: jest.fn() },
    auditSink: { findUnique: jest.fn() },
    orgLicence: { findUnique: jest.fn() },
    $transaction: jest.fn(async (arg: any) => (typeof arg === 'function' ? arg(client) : Promise.all(arg))),
  };
  return { __esModule: true, default: client };
});
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

import express, { type Express } from 'express';
import type { Server } from 'http';
import { AddressInfo } from 'net';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { orgBrandingRoutes } from './org-branding.routes';
import {
  OrgBrandingNotFoundError,
  OrgBrandingValidationError,
  activateRevision,
  getActiveAssetForOrg,
  getActiveBranding,
  getPreviewAsset,
  prepareOrgAssets,
  rollbackToDefault,
  rollbackToRevision,
} from './org-branding.service';

const db = prisma as unknown as Record<string, any>;

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // OWNER of A
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // ADMIN of A
const CAROL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // MEMBER of A
const DAVE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'; // OWNER of B
const REV_A = '33333333-3333-4333-8333-333333333333';
const REV_B = '44444444-4444-4444-8444-444444444444';

/** Membership table for the authorization gate. */
const ROLES: Record<string, Record<string, string>> = {
  [ORG_A]: { [ALICE]: 'OWNER', [BOB]: 'ADMIN', [CAROL]: 'MEMBER' },
  [ORG_B]: { [DAVE]: 'OWNER' },
};

/** A real 64×64 PNG header — sniffed as PNG with provable dimensions, so the
 *  validator accepts it the way it would accept a genuine upload. */
function png64(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(64, 8); // width
  ihdr.writeUInt32BE(64, 12); // height
  ihdr[16] = 8; // bit depth
  ihdr[17] = 6; // colour type RGBA
  return Buffer.concat([sig, ihdr, Buffer.alloc(16)]);
}

function userHeaders(id: string) {
  return {
    'content-type': 'application/json',
    'x-test-user': JSON.stringify({ id, userId: id, role: 'USER', email: `${id.slice(0, 4)}@example.com` }),
  };
}

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.header('x-test-user');
    if (raw) (req as any).user = JSON.parse(raw);
    next();
  });
  app.use(orgBrandingRoutes);
  app.use((_req, res) => res.status(404).json({ error: 'not found' }));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Validation error' });
    if (err instanceof OrgBrandingValidationError) {
      return res.status(400).json({ error: err.message, rejections: err.rejections });
    }
    if (err instanceof OrgBrandingNotFoundError) return res.status(404).json({ error: 'Not found' });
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
  db.membership.findUnique.mockImplementation(async (arg: any) => {
    const { userId, organizationId } = arg.where.userId_organizationId;
    const role = ROLES[organizationId]?.[userId];
    return role ? { organizationId, userId, role, deactivatedAt: null } : null;
  });
  db.membership.findMany.mockResolvedValue([{ organizationId: ORG_A }]);
  db.organization.findUnique.mockResolvedValue({ slug: 'org-a' });
  // UNLICENSED is the state in which nothing is gated — the presence-driven rule.
  db.orgLicence.findUnique.mockResolvedValue(null);
  db.auditSink.findUnique.mockResolvedValue(null);
  db.auditEvent.create.mockResolvedValue({ id: 'evt-1' });
  db.auditDelivery.create.mockResolvedValue({ id: 'del-1' });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. THE VALIDATOR — the gate that makes an asset servable
// ─────────────────────────────────────────────────────────────────────────────
describe('upload validation', () => {
  it('accepts a real PNG and records the SNIFFED type, not the upload header', () => {
    const result = prepareOrgAssets([{ slot: 'logo', bytes: png64() }]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0].mimeType).toBe('image/png');
    expect(result.assets[0].width).toBe(64);
    expect(result.assets[0].height).toBe(64);
    // The sha256 is what an ETag and an incident review key on.
    expect(result.assets[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('REFUSES SVG — it can execute script on a same-origin asset route', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const result = prepareOrgAssets([{ slot: 'logo', bytes: svg }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections[0].slot).toBe('logo');
    expect(result.rejections[0].reason).toMatch(/SVG/i);
  });

  it('REFUSES a file that is not an image at all, whatever it claims to be', () => {
    const result = prepareOrgAssets([{ slot: 'logo', bytes: Buffer.from('this is a text file, not a png') }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections[0].reason).toMatch(/recognised image/i);
  });

  it('REFUSES an empty file', () => {
    const result = prepareOrgAssets([{ slot: 'logo', bytes: Buffer.alloc(0) }]);
    expect(result.ok).toBe(false);
  });

  it('REFUSES a file below its slot minimum (an app icon that would look broken)', () => {
    // icon512 demands a short side ≥ 192; 64×64 is far too small.
    const result = prepareOrgAssets([{ slot: 'icon512', bytes: png64() }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections[0].reason).toMatch(/too small|at least 192/i);
  });

  it('REFUSES an unknown slot rather than storing an entry nothing can render', () => {
    const result = prepareOrgAssets([{ slot: 'not-a-slot', bytes: png64() }]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections[0].reason).toMatch(/unknown asset slot/i);
  });

  it('reports EVERY bad file at once, not just the first', () => {
    const result = prepareOrgAssets([
      { slot: 'logo', bytes: Buffer.from('nope') },
      { slot: 'favicon32', bytes: Buffer.from('also nope') },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections.map((r) => r.slot).sort()).toEqual(['favicon32', 'logo']);
  });

  it('REFUSES two files for the same slot (nothing is silently dropped)', () => {
    const result = prepareOrgAssets([
      { slot: 'logo', bytes: png64() },
      { slot: 'logo', bytes: png64() },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejections[0].reason).toMatch(/two files/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. TENANT ISOLATION — at the service layer
// ─────────────────────────────────────────────────────────────────────────────
describe('tenant isolation (service)', () => {
  it('getActiveBranding filters by organizationId — never a bare status lookup', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);
    await getActiveBranding(ORG_A);
    const where = db.orgBrandingRevision.findFirst.mock.calls[0][0].where;
    // THE property. `{ status: 'active' }` alone would return another tenant's logo.
    expect(where).toEqual({ organizationId: ORG_A, status: 'active' });
  });

  it('returns null for an org with no active revision (presence-driven default)', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);
    await expect(getActiveBranding(ORG_A)).resolves.toBeNull();
  });

  it('getActiveAssetForOrg scopes the asset by org AND by status:active', async () => {
    db.orgBrandingAsset.findFirst.mockResolvedValue(null);
    await getActiveAssetForOrg(ORG_A, 'logo');
    const where = db.orgBrandingAsset.findFirst.mock.calls[0][0].where;
    expect(where.slot).toBe('logo');
    // Both predicates, both load-bearing: `status` stops a draft leaking,
    // `organizationId` stops a cross-tenant leak.
    expect(where.revision).toEqual({ organizationId: ORG_A, status: 'active' });
  });

  it('refuses an unknown slot before touching the database', async () => {
    await expect(getActiveAssetForOrg(ORG_A, 'bogus')).resolves.toBeNull();
    expect(db.orgBrandingAsset.findFirst).not.toHaveBeenCalled();
  });

  it('a revision belonging to ANOTHER org is a 404, not a 403 (no existence oracle)', async () => {
    // org B's revision requested under org A: the scoped findFirst finds nothing.
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);
    await expect(getPreviewAsset(ORG_A, REV_B, 'logo')).resolves.toBeNull();
    const where = db.orgBrandingAsset.findFirst.mock.calls.at(-1)?.[0].where;
    expect(where.revision).toEqual({ organizationId: ORG_A });
  });

  it('activateRevision archives only WITHIN the org being activated', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'draft',
      manifest: {},
      note: null,
      assets: [{ slot: 'logo' }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: null,
      archivedAt: null,
    });
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 1 });
    db.orgBrandingRevision.update.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'active',
      manifest: {},
      note: null,
      assets: [{ slot: 'logo' }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: new Date(),
      archivedAt: null,
    });

    await activateRevision({ organizationId: ORG_A, revisionId: REV_A });

    const where = db.orgBrandingRevision.updateMany.mock.calls[0][0].where;
    // Without `organizationId` here, activating org A would archive org B's live
    // branding — the single most damaging possible bug in this feature.
    expect(where.organizationId).toBe(ORG_A);
    expect(where.status).toBe('active');
  });

  it('rollbackToDefault only archives the named org', async () => {
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 1 });
    await rollbackToDefault(ORG_A);
    expect(db.orgBrandingRevision.updateMany.mock.calls[0][0].where).toEqual({
      organizationId: ORG_A,
      status: 'active',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. ACTIVATION COMPLETENESS
// ─────────────────────────────────────────────────────────────────────────────
describe('activation completeness', () => {
  function rev(assets: Array<{ slot: string }>) {
    return {
      id: REV_A,
      organizationId: ORG_A,
      status: 'draft',
      manifest: {},
      note: null,
      assets,
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: null,
      archivedAt: null,
    };
  }

  it('refuses to go live with no logo', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(rev([{ slot: 'favicon32' }]));
    await expect(activateRevision({ organizationId: ORG_A, revisionId: REV_A })).rejects.toThrow(/missing: logo/i);
    expect(db.orgBrandingRevision.update).not.toHaveBeenCalled();
  });

  it('refuses an animated spinner without its reduced-motion twin', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(rev([{ slot: 'logo' }, { slot: 'spinner' }]));
    await expect(activateRevision({ organizationId: ORG_A, revisionId: REV_A })).rejects.toThrow(/spinnerStatic/i);
  });

  it('accepts logo + spinner + static twin', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(
      rev([{ slot: 'logo' }, { slot: 'spinner' }, { slot: 'spinnerStatic' }]),
    );
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 0 });
    db.orgBrandingRevision.update.mockResolvedValue({
      ...rev([{ slot: 'logo' }, { slot: 'spinner' }, { slot: 'spinnerStatic' }]),
      status: 'active',
      activatedAt: new Date(),
    });
    await expect(activateRevision({ organizationId: ORG_A, revisionId: REV_A })).resolves.toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. ROLLBACK FIDELITY
// ─────────────────────────────────────────────────────────────────────────────
describe('rollback fidelity', () => {
  it('restoring a revision returns the SAME sha256 it was archived with — byte-identical', async () => {
    const SHA = 'a'.repeat(64);
    db.orgBrandingRevision.findFirst.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'archived',
      manifest: { name: 'Acme' },
      note: null,
      assets: [{ slot: 'logo', sha256: SHA }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: new Date('2026-01-01'),
      archivedAt: new Date('2026-02-01'),
    });
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 1 });
    db.orgBrandingRevision.update.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'active',
      manifest: { name: 'Acme' },
      note: null,
      // THE point: the bytes were never rewritten, so the hash is unchanged.
      assets: [{ slot: 'logo', sha256: SHA }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: new Date(),
      archivedAt: null,
    });

    const restored = await rollbackToRevision({ organizationId: ORG_A, revisionId: REV_A });
    expect(restored.assets[0].sha256).toBe(SHA);
    expect(restored.status).toBe('active');
  });

  it('refuses to restore a revision that cannot go live', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'archived',
      manifest: {},
      note: null,
      assets: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: null,
      archivedAt: null,
    });
    await expect(rollbackToRevision({ organizationId: ORG_A, revisionId: REV_A })).rejects.toThrow(/missing: logo/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. RBAC AT THE HTTP BOUNDARY
// ─────────────────────────────────────────────────────────────────────────────
describe('permissions', () => {
  it('a NON-MEMBER gets 404 — never 403 (no cross-tenant existence oracle)', async () => {
    // CAROL is a member of A only; asking about B must be indistinguishable from B
    // never existing.
    const res = await fetch(`${base}/orgs/${ORG_B}/branding`, { headers: userHeaders(CAROL) });
    expect(res.status).toBe(404);
  });

  it('a MEMBER (org:read only) gets 403 on the branding list — branding:read is not implied', async () => {
    // 403 and not 404, and the distinction is the posture org-access.ts documents:
    // CAROL has already PROVEN she belongs to org A, so there is no tenancy fact
    // left to hide. Withholding a capability is an IN-TENANT refusal; a 404 here
    // would imply the workspace does not exist, which would be a lie. Non-members
    // get the 404 (see the test above), which is where the oracle defence lives.
    const res = await fetch(`${base}/orgs/${ORG_A}/branding`, { headers: userHeaders(CAROL) });
    expect(res.status).toBe(403);
  });

  it('an ADMIN may read the branding list', async () => {
    db.orgBrandingRevision.findMany.mockResolvedValue([]);
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_A}/branding`, { headers: userHeaders(BOB) });
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.data.revisions).toEqual([]);
    expect(json.data.activeRevisionId).toBeNull();
    // The vocabulary is shared with the instance pack layer — one naming scheme.
    expect(json.data.slots).toContain('logoDark');
  });

  it('unauthenticated is 401, not 404', async () => {
    const res = await fetch(`${base}/orgs/${ORG_A}/branding`, { headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(401);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. PREVIEW IS A READ — it must never activate
// ─────────────────────────────────────────────────────────────────────────────
describe('preview does not activate', () => {
  it('GET preview issues NO status write at all', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'draft',
      manifest: { name: 'Acme' },
      note: 'pending review',
      assets: [{ slot: 'logo', mimeType: 'image/png', sizeBytes: 100, width: 64, height: 64, sha256: 'b'.repeat(64) }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: null,
      archivedAt: null,
    });

    const res = await fetch(`${base}/orgs/${ORG_A}/branding/${REV_A}/preview`, { headers: userHeaders(BOB) });
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.data.revision.status).toBe('draft');
    expect(json.data.isActive).toBe(false);

    // The structural guarantee: the preview path never writes. A "preview" that
    // silently published would be the worst bug in this feature.
    expect(db.orgBrandingRevision.update).not.toHaveBeenCalled();
    expect(db.orgBrandingRevision.updateMany).not.toHaveBeenCalled();
  });

  it('previewing a revision of ANOTHER org is 404', async () => {
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);
    const res = await fetch(`${base}/orgs/${ORG_A}/branding/${REV_B}/preview`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. THE LEDGER NEVER CHANGES THE OUTCOME
// ─────────────────────────────────────────────────────────────────────────────
describe('audit trail', () => {
  it('activation emits `branding.activated` with the asset sha256 (the exact bytes)', async () => {
    const SHA = 'c'.repeat(64);
    db.orgBrandingRevision.findFirst
      .mockResolvedValueOnce(null) // previous active (none)
      .mockResolvedValueOnce({
        id: REV_A,
        organizationId: ORG_A,
        status: 'draft',
        manifest: { name: 'Acme', theme: {} },
        note: null,
        assets: [{ slot: 'logo', sha256: SHA }],
        createdAt: new Date(),
        updatedAt: new Date(),
        activatedAt: null,
        archivedAt: null,
      });
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 0 });
    db.orgBrandingRevision.update.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'active',
      manifest: { name: 'Acme', theme: {} },
      note: null,
      assets: [{ slot: 'logo', sha256: SHA }],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: new Date(),
      archivedAt: null,
    });

    const res = await fetch(`${base}/orgs/${ORG_A}/branding/${REV_A}/activate`, {
      method: 'POST',
      headers: userHeaders(ALICE),
    });
    expect(res.status).toBe(200);

    const events = db.auditEvent.create.mock.calls.map((c: any) => c[0].data);
    const activated = events.find((e: any) => e.action === 'branding.activated');
    expect(activated).toBeDefined();
    expect(activated.category).toBe('branding');
    // Critical severity: this act changes what the LOGIN page looks like.
    expect(activated.severity).toBe('critical');
    expect(JSON.stringify(activated.detail)).toContain(SHA);
  });

  it('a FAILING ledger does not fail the activation (a lost row is not a lost action)', async () => {
    db.orgBrandingRevision.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: REV_A,
        organizationId: ORG_A,
        status: 'draft',
        manifest: { name: 'Acme', theme: {} },
        note: null,
        assets: [{ slot: 'logo', sha256: 'd'.repeat(64) }],
        createdAt: new Date(),
        updatedAt: new Date(),
        activatedAt: null,
        archivedAt: null,
      });
    db.orgBrandingRevision.updateMany.mockResolvedValue({ count: 0 });
    db.orgBrandingRevision.update.mockResolvedValue({
      id: REV_A,
      organizationId: ORG_A,
      status: 'active',
      manifest: { name: 'Acme', theme: {} },
      note: null,
      assets: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      activatedAt: new Date(),
      archivedAt: null,
    });
    // The ledger is DOWN.
    db.auditEvent.create.mockRejectedValue(new Error('ledger unavailable'));

    const res = await fetch(`${base}/orgs/${ORG_A}/branding/${REV_A}/activate`, {
      method: 'POST',
      headers: userHeaders(ALICE),
    });
    // The activation stands. A ledger outage must never become an outage of the
    // product's admin surface.
    expect(res.status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. THE RUNTIME OVERLAY RESOLVES THE ORG FROM THE CALLER
// ─────────────────────────────────────────────────────────────────────────────
describe('runtime overlay', () => {
  it('derives the org from the CALLER — there is no org parameter to tamper with', async () => {
    db.membership.findFirst.mockResolvedValue({ organizationId: ORG_A });
    db.orgBrandingRevision.findFirst.mockResolvedValue(null);

    const res = await fetch(`${base}/branding/me`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(200);
    expect(db.membership.findFirst.mock.calls[0][0].where).toEqual({ userId: ALICE });
    // No active tenant branding ⇒ null ⇒ the client keeps the shipped identity.
    const json: any = await res.json();
    expect(json.data.branding).toBeNull();
  });

  it('a caller with no membership gets null, not another tenant\'s branding', async () => {
    db.membership.findFirst.mockResolvedValue(null);
    const res = await fetch(`${base}/branding/me`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.data.branding).toBeNull();
    // Crucially: it never even queried for branding.
    expect(db.orgBrandingRevision.findFirst).not.toHaveBeenCalled();
  });

  it('the overlay asset route is 404 for a slot that is not set', async () => {
    db.membership.findFirst.mockResolvedValue({ organizationId: ORG_A });
    db.orgBrandingAsset.findFirst.mockResolvedValue(null);
    const res = await fetch(`${base}/branding/me/asset/logo`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(404);
  });

  it('the overlay asset route serves bytes with an ETag carrying the sha256', async () => {
    const SHA = 'e'.repeat(64);
    db.membership.findFirst.mockResolvedValue({ organizationId: ORG_A });
    db.orgBrandingAsset.findFirst.mockResolvedValue({
      data: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      sha256: SHA,
      revisionId: REV_A,
    });
    const res = await fetch(`${base}/branding/me/asset/logo`, { headers: userHeaders(ALICE) });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    // A deploy probe can prove served bytes == validated bytes with this.
    expect(res.headers.get('etag')).toBe(`"${SHA}"`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});