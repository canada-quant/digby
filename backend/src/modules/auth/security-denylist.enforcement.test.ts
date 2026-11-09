/**
 * Enforcement lifecycle + matcher precedence fixtures
 * (goal 6c5459d9, todos 055b00d4 + 44de011d, 2026-11-09).
 *
 * WHY THIS FILE EXISTS. The merged suite proves each subject type CAN match, but
 * it never asserted:
 *
 *  1. AN EMAIL BAN ACTUALLY DENIES. `matchProbe` has an email branch, and the
 *     merged tests only ever exercise email through `createBan` (the WRITE path).
 *     A missing or mis-keyed email branch in `matchProbe` would leave every
 *     email ban silently inert while the write-path tests stayed green.
 *  2. the documented PRECEDENCE (`ip` → `cidr` → `account` → `email` → `guest`)
 *     when one probe carries several banned subjects. Precedence decides WHICH
 *     ban an operator's log names, and a reordered matcher reports the wrong
 *     subject without ever failing to deny.
 *  3. over-matching: a ban on one subject must not deny a DIFFERENT subject.
 *     This is the failure that bans innocent users.
 *  4. the unblock AUDIT trail end-to-end: `revokeBan` records actor + reason and
 *     CLEARS the snapshot cache, so the lifted ban stops enforcing on the very
 *     next request rather than at the next TTL. A revoke that forgets
 *     `clearDenylistCache` keeps an innocent user locked out for up to a TTL —
 *     the exact asymmetry an "audited unblock" exists to prevent.
 *
 * Every identity is DISPOSABLE (RFC 5737 / RFC 3849 ranges, example domains,
 * synthetic uuids). Nothing here touches a real account, address or database.
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {
    securityDenylist: {
      findMany: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { SECURITY_DENYLIST_LOOKUP_FAILED: 'security_denylist_lookup_failed' },
  recordLoopMetric: jest.fn(),
}));

import prisma from '../../config/database';
import {
  isDenied,
  createBan,
  revokeBan,
  clearDenylistCache,
  type DenylistEntry,
} from './security-denylist.service';

const db = prisma as any;

function entry(
  over: Partial<DenylistEntry> & Pick<DenylistEntry, 'subjectType' | 'subjectValue'>,
): DenylistEntry {
  return {
    id: over.id ?? `ban-${Math.random().toString(16).slice(2, 10)}`,
    reason: over.reason ?? 'test fixture',
    source: over.source ?? 'admin',
    permanent: over.permanent ?? true,
    expiresAt: over.expiresAt ?? null,
    createdBy: over.createdBy ?? 'admin-fixture',
    createdAt: over.createdAt ?? new Date(0),
    revokedAt: over.revokedAt ?? null,
    revokedBy: over.revokedBy ?? null,
    revokeReason: over.revokeReason ?? null,
    ...over,
  } as DenylistEntry;
}

beforeEach(() => {
  jest.clearAllMocks();
  clearDenylistCache();
});

// ── 1. An EMAIL ban denies ─────────────────────────────────────────────────

describe('email bans deny through the matcher (not just through the write path)', () => {
  it('denies a probe whose email is banned', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'email', subjectValue: 'attacker@example.com' }),
    ]);
    const match = await isDenied({ email: 'attacker@example.com' });
    expect(match.denied).toBe(true);
    expect(match.matchedOn).toBe('email');
  });

  it('denies a DIFFERENTLY-CASED probe against a lowercase ban (the ban is usable)', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'email', subjectValue: 'attacker@example.com' }),
    ]);
    // The probe side is normalized too; without that, an attacker evades every
    // email ban with Shift.
    expect((await isDenied({ email: 'Attacker@Example.COM' })).denied).toBe(true);
  });

  it('does NOT deny a different mailbox on the same domain', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'email', subjectValue: 'attacker@example.com' }),
    ]);
    expect((await isDenied({ email: 'innocent@example.com' })).denied).toBe(false);
  });

  it('does NOT deny the same local part on a different domain', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'email', subjectValue: 'attacker@example.com' }),
    ]);
    expect((await isDenied({ email: 'attacker@example.net' })).denied).toBe(false);
  });
});

// ── 2. Documented precedence ───────────────────────────────────────────────

describe('matcher precedence — ip → cidr → account → email → guest', () => {
  it('reports the IP when the ip AND the account are both banned', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9' }),
      entry({ subjectType: 'account', subjectValue: 'user-fixture-1' }),
    ]);
    const match = await isDenied({ ip: '203.0.113.9', userId: 'user-fixture-1' });
    expect(match.denied).toBe(true);
    expect(match.matchedOn).toBe('ip');
  });

  it('reports the ACCOUNT over the email, and the email over the guest', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'account', subjectValue: 'user-fixture-2' }),
      entry({ subjectType: 'email', subjectValue: 'both@example.com' }),
      entry({ subjectType: 'guest', subjectValue: 'guest-fixture-1' }),
    ]);
    const acctOrEmail = await isDenied({ userId: 'user-fixture-2', email: 'both@example.com' });
    expect(acctOrEmail.matchedOn).toBe('account');
    const emailOrGuest = await isDenied({ email: 'both@example.com', guestSessionId: 'guest-fixture-1' });
    expect(emailOrGuest.matchedOn).toBe('email');
  });

  it('reports CIDR when a banned network covers the ip', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'cidr', subjectValue: '203.0.113.0/24' }),
    ]);
    const match = await isDenied({ ip: '203.0.113.7' });
    expect(match.denied).toBe(true);
    expect(match.matchedOn).toBe('cidr');
  });

  it('prefers an EXACT ip ban over the covering CIDR', async () => {
    // Both refuse; the reported subject is the precise one the operator set.
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'cidr', subjectValue: '203.0.113.0/24' }),
      entry({ subjectType: 'ip', subjectValue: '203.0.113.7' }),
    ]);
    expect((await isDenied({ ip: '203.0.113.7' })).matchedOn).toBe('ip');
  });
});

// ── 3. No over-matching ────────────────────────────────────────────────────

describe('a ban is scoped to its own subject — never a blanket deny', () => {
  it('an empty denylist denies nobody', async () => {
    db.securityDenylist.findMany.mockResolvedValue([]);
    const match = await isDenied({ ip: '203.0.113.7', userId: 'u1', email: 'a@example.com', guestSessionId: 'g1' });
    expect(match.denied).toBe(false);
  });

  it('an ip ban does not deny an unrelated account probing from a foreign address', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9' }),
    ]);
    expect((await isDenied({ userId: 'innocent-user', ip: '198.51.100.20' })).denied).toBe(false);
  });

  it('an account ban does not deny a different account', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'account', subjectValue: 'banned-user' }),
    ]);
    expect((await isDenied({ userId: 'other-user' })).denied).toBe(false);
  });

  it('a guest ban does not deny another guest session', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'guest', subjectValue: '11111111-1111-1111-1111-111111111111' }),
    ]);
    expect((await isDenied({ guestSessionId: '22222222-2222-2222-2222-222222222222' })).denied).toBe(false);
  });

  it('a ban does not spill across subject types that share a raw string', async () => {
    // The same literal banned as a GUEST must not refuse an ACCOUNT of that id:
    // snapshot keys are namespaced by subject type.
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'guest', subjectValue: 'shared-literal' }),
    ]);
    expect((await isDenied({ userId: 'shared-literal' })).denied).toBe(false);
    expect((await isDenied({ guestSessionId: 'shared-literal' })).denied).toBe(true);
  });
});

// ── 4. Permanent vs temporary, on the read path ─────────────────────────────

describe('ban lifetime is enforced on read', () => {
  it('a PERMANENT ban has no expiry and keeps denying', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9', permanent: true, expiresAt: null }),
    ]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(true);
  });

  it('a LIVE temporary ban denies', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9', permanent: false, expiresAt: new Date(Date.now() + 60_000) }),
    ]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(true);
  });

  it('a temporary ban that EXPIRED 1ms ago no longer denies', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9', permanent: false, expiresAt: new Date(Date.now() - 1) }),
    ]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(false);
  });

  it('an expired ban does not suppress a still-live ban on the same list', async () => {
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ subjectType: 'ip', subjectValue: '198.51.100.1', permanent: false, expiresAt: new Date(Date.now() - 60_000) }),
      entry({ subjectType: 'ip', subjectValue: '203.0.113.9', permanent: true }),
    ]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(true);
    expect((await isDenied({ ip: '198.51.100.1' })).denied).toBe(false);
  });
});

// ── 5. Write-path guards that keep a ban reviewable ─────────────────────────

describe('a ban is only writable in a reviewable shape', () => {
  it('REFUSES a ban with no reason — an unexplained ban cannot be reviewed later', async () => {
    const out = await createBan({ subjectType: 'ip', subjectValue: '203.0.113.9', reason: '   ', permanent: true });
    expect(out.ok).toBe(false);
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });

  it('REFUSES a temporary ban with no expiry instead of defaulting to forever', async () => {
    const out = await createBan({ subjectType: 'ip', subjectValue: '203.0.113.9', reason: 'spray', permanent: false, expiresAt: null });
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe('invalid_expiry');
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });

  it('REFUSES a dated PERMANENT ban (a contradiction the UI would misrender)', async () => {
    const out = await createBan({
      subjectType: 'ip',
      subjectValue: '203.0.113.9',
      reason: 'spray',
      permanent: true,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe('invalid_expiry');
  });

  it('REFUSES an unknown ban source rather than recording it', async () => {
    const out = await createBan({
      subjectType: 'ip',
      subjectValue: '203.0.113.9',
      reason: 'spray',
      permanent: true,
      source: 'totally_made_up' as any,
    });
    expect(out.ok).toBe(false);
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });

  it('REFUSES an unnormalizable subject before it reaches the database', async () => {
    const out = await createBan({ subjectType: 'ip', subjectValue: '999.1.1.1', reason: 'spray', permanent: true });
    expect(out.ok).toBe(false);
    expect(out.outcome).toBe('invalid_subject');
    expect(db.securityDenylist.create).not.toHaveBeenCalled();
  });

  it('stores the NORMALIZED subject, so the ban matches the input that created it', async () => {
    db.securityDenylist.create.mockImplementation(async ({ data }: any) => ({
      id: 'ban-new', createdAt: new Date(), revokedAt: null, revokedBy: null, revokeReason: null, evidence: null, ...data,
    }));
    await createBan({ subjectType: 'email', subjectValue: '  Attacker@Example.COM ', reason: 'spray', permanent: true });
    expect(db.securityDenylist.create.mock.calls[0][0].data.subjectValue).toBe('attacker@example.com');
  });
});

// ── 6. Audited unblock, end to end ──────────────────────────────────────────

describe('unblock is audited AND takes effect immediately', () => {
  it('records the actor and the reason on the row it lifts', async () => {
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-1', revokedAt: null });
    db.securityDenylist.update.mockImplementation(async ({ data }: any) => ({
      id: 'ban-1',
      subjectType: 'ip',
      subjectValue: '203.0.113.9',
      reason: 'original reason',
      source: 'admin',
      permanent: true,
      expiresAt: null,
      createdBy: 'admin-1',
      createdAt: new Date(),
      ...data,
    }));
    const out = await revokeBan({ id: 'ban-1', revokedBy: 'admin-9', reason: 'false positive' });
    expect(out.ok).toBe(true);
    const data = db.securityDenylist.update.mock.calls[0][0].data;
    expect(data.revokedBy).toBe('admin-9');
    expect(data.revokeReason).toBe('false positive');
    expect(data.revokedAt).toBeInstanceOf(Date);
  });

  it('CLEARS THE SNAPSHOT CACHE so the lift bites on the NEXT request, not the next TTL', async () => {
    // Prime the cache with a live ban.
    db.securityDenylist.findMany.mockResolvedValue([
      entry({ id: 'ban-2', subjectType: 'ip', subjectValue: '203.0.113.9' }),
    ]);
    expect((await isDenied({ ip: '203.0.113.9' })).denied).toBe(true);
    const loadsBefore = db.securityDenylist.findMany.mock.calls.length;

    // Lift it, then serve an empty list on the reload.
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-2', revokedAt: null });
    db.securityDenylist.update.mockResolvedValue({ id: 'ban-2' });
    db.securityDenylist.findMany.mockResolvedValue([]);
    await revokeBan({ id: 'ban-2', revokedBy: 'admin-9', reason: 'false positive' });

    // A CACHED snapshot would answer from memory and never reload here.
    const after = await isDenied({ ip: '203.0.113.9' });
    expect(db.securityDenylist.findMany.mock.calls.length).toBeGreaterThan(loadsBefore);
    expect(after.denied).toBe(false);
  });

  it('a second lift says already_revoked and never moves the timestamp', async () => {
    const firstRevoke = new Date(Date.now() - 60_000);
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-3', revokedAt: firstRevoke });
    const out = await revokeBan({ id: 'ban-3', revokedBy: 'admin-9', reason: 'again' });
    expect(out.outcome).toBe('already_revoked');
    expect(db.securityDenylist.update).not.toHaveBeenCalled();
  });

  it('lifting an unknown id is not_found, never a silent success', async () => {
    db.securityDenylist.findUnique.mockResolvedValue(null);
    const out = await revokeBan({ id: 'ban-does-not-exist', revokedBy: 'admin-9' });
    expect(out.outcome).toBe('not_found');
    expect(db.securityDenylist.update).not.toHaveBeenCalled();
  });

  it('a lift with no reason records a default reason rather than an empty audit field', async () => {
    db.securityDenylist.findUnique.mockResolvedValue({ id: 'ban-4', revokedAt: null });
    db.securityDenylist.update.mockImplementation(async ({ data }: any) => ({ id: 'ban-4', subjectType: 'ip', subjectValue: '203.0.113.9', ...data }));
    await revokeBan({ id: 'ban-4', revokedBy: 'admin-9' });
    expect(db.securityDenylist.update.mock.calls[0][0].data.revokeReason).toBe('lifted');
  });
});