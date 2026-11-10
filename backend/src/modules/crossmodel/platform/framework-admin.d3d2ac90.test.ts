/**
 * TICKET d3d2ac90 — the Framework surface is ADMIN-ONLY (owner directive
 * 2026-11-09, Fleet Supervisor chat msg 14c11844: "only ADMINS should ever have
 * access to the Framework tab and acess to see anything related to the acutal
 * framework").
 *
 * This suite pins the AUTHORIZATION BOUNDARY, not a tab label. The framework
 * surface is not a route prefix — it is a ROW (a project plus the chats filed in
 * it) that arrives through generic, legitimately user-facing routes, so the gate
 * is row-level and lives in framework-admin.ts. Everything below runs the REAL
 * gate (real framework-project identity leaf + real isAdminViewer predicate);
 * only the env-dependent `isProdInstance` and prisma/logger are stubbed — the
 * org-admin suite's doctrine: a copied predicate stays green while the thing it
 * guards rots.
 *
 * Coverage — the four principals the directive names:
 *   guest  → 401 (mid-chain, no framework read)
 *   USER   → 403 + a body with no framework internals
 *   child  → 403 the same way
 *   ADMIN  → unchanged (allowed through)
 * and the row/list forms that have no route of their own.
 */

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    crossModelProject: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// Keep the REAL admin predicate (role === ADMIN + production owner-email
// fallback); stub only the env-dependent half so this suite runs in the
// self-host posture where the ADMIN role is the only authority.
jest.mock('./instance-targets', () => ({
  __esModule: true,
  isProdInstance: () => false,
  normalizeGithubRepoTarget: (raw: string) => {
    const s = String(raw || '').trim()
      .replace(/^git@github\.com:/i, '')
      .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    return /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(s) ? s : '';
  },
  PROD_REPO: 'example-org/crossmodel',
  resolveInstanceRepoTarget: (_env: NodeJS.ProcessEnv, key: string) =>
    String(_env[key] || '').trim()
      ? { ok: true, slug: String(_env[key]).trim().toLowerCase() }
      : { ok: false, slug: '' },
}));

import prisma from '../../../config/database';
import {
  __resetFrameworkAdminCache,
  __resetFrameworkProjectIdCache,
  frameworkChatHiddenForUser,
  frameworkProjectIdSoft,
  frameworkRowRefused,
  FRAMEWORK_ADMIN_REFUSAL_BODY,
  isFrameworkAdmin,
  isFrameworkAdminUser,
  requireFrameworkAdmin,
  resolveFrameworkProjectId,
} from './framework-admin';

const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
const USER = { id: 'u-user', role: 'USER', email: 'user@example.com' };
const CHILD = { id: 'u-child', role: 'USER', email: 'kid@example.com', isChild: true };
const OWNER_EMAIL_USER = { id: 'u-owner-email', role: 'USER', email: 'example-user@example.com' };

const FRAMEWORK_ROW = { id: 'proj-fw', repoUrl: 'https://github.com/example-org/crossmodel' };
const USER_ROW = { id: 'proj-mine', repoUrl: 'https://github.com/someone/their-app' };
const BLANK_ROW = { id: 'proj-blank', repoUrl: null };

function res() {
  const r: any = { statusCode: 0, body: undefined, status: jest.fn(), json: jest.fn() };
  r.status.mockImplementation((c: number) => { r.statusCode = c; return r; });
  r.json.mockImplementation((b: any) => { r.body = b; return r; });
  return r;
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetFrameworkAdminCache();
  __resetFrameworkProjectIdCache();
  process.env.DIGBY_INSTANCE = 'selfhost';
  process.env.SELF_REPO = 'example-org/crossmodel';
  delete process.env.FRAMEWORK_PROJECT_SURFACE_DISABLED;
});

afterAll(() => {
  delete process.env.SELF_REPO;
});

describe('d3d2ac90 — the admin predicate (one authority, not a local copy)', () => {
  it('ADMIN role is an admin; USER, child and guest are not', () => {
    expect(isFrameworkAdmin(ADMIN)).toBe(true);
    expect(isFrameworkAdmin(USER)).toBe(false);
    expect(isFrameworkAdmin(CHILD)).toBe(false);
    expect(isFrameworkAdmin(null)).toBe(false);
    expect(isFrameworkAdmin(undefined)).toBe(false);
    expect(isFrameworkAdmin({})).toBe(false);
  });

  it('the owner e-mail is NOT a bypass on this posture (self-host: role is the only authority)', () => {
    expect(isFrameworkAdmin(OWNER_EMAIL_USER)).toBe(false);
  });

  it('a null role/casing never widens the gate', () => {
    expect(isFrameworkAdmin({ id: 'x', role: null })).toBe(false);
    expect(isFrameworkAdmin({ id: 'x', role: 'user' })).toBe(false);
    // case-insensitive on the REAL predicate (view-mode upper-cases)
    expect(isFrameworkAdmin({ id: 'x', role: 'admin' })).toBe(true);
  });
});

describe('d3d2ac90 — the row gate (generic project routes)', () => {
  it('refuses a USER on the framework row, allows them on their own row', () => {
    expect(frameworkRowRefused({ user: USER }, FRAMEWORK_ROW)).toBe(true);
    expect(frameworkRowRefused({ user: USER }, USER_ROW)).toBe(false);
    expect(frameworkRowRefused({ user: USER }, BLANK_ROW)).toBe(false);
  });

  it('refuses a CHILD account too', () => {
    expect(frameworkRowRefused({ user: CHILD }, FRAMEWORK_ROW)).toBe(true);
  });

  it('refuses a guest (no resolved principal)', () => {
    expect(frameworkRowRefused({ user: null }, FRAMEWORK_ROW)).toBe(true);
    expect(frameworkRowRefused({}, FRAMEWORK_ROW)).toBe(true);
  });

  it('ADMIN is unchanged — the row serializes for an admin', () => {
    expect(frameworkRowRefused({ user: ADMIN }, FRAMEWORK_ROW)).toBe(false);
  });

  it('the refusal body carries NO framework internals', () => {
    const blob = JSON.stringify(FRAMEWORK_ADMIN_REFUSAL_BODY).toLowerCase();
    // The copy may NAME the withheld categories ("repo, lanes, agenda") — that is
    // a refusal, not a disclosure. What it must never carry is a VALUE: the
    // instance's repo slug, a branch, a backlog path, a project/chat id.
    for (const leak of ['crossmodel', 'example-org', 'github.com', 'backlog', 'proj-fw', '/blob/']) {
      expect(blob).not.toContain(leak);
    }
    expect(FRAMEWORK_ADMIN_REFUSAL_BODY.code).toBe('FRAMEWORK_ADMIN_ONLY');
  });

  it('the kill switch restores yesterday\'s surface (operator escape hatch)', () => {
    process.env.FRAMEWORK_PROJECT_SURFACE_DISABLED = '1';
    expect(frameworkRowRefused({ user: USER }, FRAMEWORK_ROW)).toBe(false);
    delete process.env.FRAMEWORK_PROJECT_SURFACE_DISABLED;
  });
});

describe('d3d2ac90 — requireFrameworkAdmin middleware (framework-native routes)', () => {
  const run = (user: any) => {
    const r = res();
    const next = jest.fn();
    requireFrameworkAdmin()({ user } as any, r, next);
    return { r, next };
  };

  it('guest → 401 and the chain STOPS', () => {
    const { r, next } = run(undefined);
    expect(r.statusCode).toBe(401);
    expect(r.body).toEqual({ error: 'Unauthorized' });
    expect(next).not.toHaveBeenCalled();
  });

  it('a user object without an id → 401 (never treated as authenticated)', () => {
    const { r, next } = run({ role: 'ADMIN' });
    expect(r.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('USER → 403 with the framework refusal, chain stopped', () => {
    const { r, next } = run(USER);
    expect(r.statusCode).toBe(403);
    expect(r.body).toEqual(FRAMEWORK_ADMIN_REFUSAL_BODY);
    expect(next).not.toHaveBeenCalled();
  });

  it('child → 403, chain stopped', () => {
    const { r, next } = run(CHILD);
    expect(r.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('ADMIN → next() unchanged', () => {
    const { r, next } = run(ADMIN);
    expect(next).toHaveBeenCalledTimes(1);
    expect(r.status).not.toHaveBeenCalled();
  });
});

describe('d3d2ac90 — the user-id form (service seams without req.user)', () => {
  it('resolves the role from the DB and fails CLOSED on a lookup error', async () => {
    const db = prisma as any;
    db.user.findUnique.mockResolvedValueOnce({ id: ADMIN.id, role: 'ADMIN', email: ADMIN.email });
    await expect(isFrameworkAdminUser(ADMIN.id)).resolves.toBe(true);

    __resetFrameworkAdminCache();
    db.user.findUnique.mockResolvedValueOnce({ id: USER.id, role: 'USER', email: USER.email });
    await expect(isFrameworkAdminUser(USER.id)).resolves.toBe(false);

    __resetFrameworkAdminCache();
    db.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(isFrameworkAdminUser(USER.id)).resolves.toBe(false);
  });

  it('a missing userId is never an admin', async () => {
    await expect(isFrameworkAdminUser(null)).resolves.toBe(false);
    await expect(isFrameworkAdminUser(undefined)).resolves.toBe(false);
    expect((prisma as any).user.findUnique).not.toHaveBeenCalled();
  });
});

describe('d3d2ac90 — frameworkProjectIdSoft (the row the gates key on)', () => {
  it('finds the framework row by repoUrl and caches it', async () => {
    (prisma as any).crossModelProject.findMany.mockResolvedValue([USER_ROW, FRAMEWORK_ROW]);
    await expect(frameworkProjectIdSoft()).resolves.toBe('proj-fw');
    await frameworkProjectIdSoft(); // second call from the memo
    expect((prisma as any).crossModelProject.findMany).toHaveBeenCalledTimes(1);
  });

  it('an instance with no own repo configured has no framework row (isolation posture)', async () => {
    delete process.env.SELF_REPO;
    (prisma as any).crossModelProject.findMany.mockResolvedValue([USER_ROW, FRAMEWORK_ROW]);
    __resetFrameworkProjectIdCache();
    await expect(frameworkProjectIdSoft()).resolves.toBeNull();
    process.env.SELF_REPO = 'example-org/crossmodel';
  });

  it('a DB failure degrades to "no framework row" (never fails the user request)', async () => {
    __resetFrameworkProjectIdCache();
    (prisma as any).crossModelProject.findMany.mockRejectedValue(new Error('db down'));
    await expect(frameworkProjectIdSoft()).resolves.toBeNull();
  });
});

// The composite must fail CLOSED where it matters: a failed framework-row
// lookup must NOT read as "this is not a framework lane" and hand a non-admin
// the lane. This is the distinction frameworkProjectIdSoft deliberately
// conflates (safe for list-EXCLUSION clauses) and resolveFrameworkProjectId
// keeps apart (required by the chat seam).
describe('d3d2ac90 — resolveFrameworkProjectId / frameworkChatHiddenForUser (fail-closed on an unresolvable row)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetFrameworkAdminCache();
    __resetFrameworkProjectIdCache();
    process.env.SELF_REPO = 'example-org/crossmodel';
  });

  it('distinguishes "resolved, no framework row" from "could not resolve"', async () => {
    (prisma as any).crossModelProject.findMany.mockResolvedValue([USER_ROW]);
    await expect(resolveFrameworkProjectId()).resolves.toEqual({ ok: true, id: null });

    __resetFrameworkProjectIdCache();
    (prisma as any).crossModelProject.findMany.mockRejectedValue(new Error('db down'));
    await expect(resolveFrameworkProjectId()).resolves.toEqual({ ok: false });
  });

  it('does NOT memoize a failure — the next call retries and can resolve', async () => {
    (prisma as any).crossModelProject.findMany.mockRejectedValueOnce(new Error('blip'));
    await expect(resolveFrameworkProjectId()).resolves.toEqual({ ok: false });

    (prisma as any).crossModelProject.findMany.mockResolvedValue([FRAMEWORK_ROW]);
    await expect(resolveFrameworkProjectId()).resolves.toEqual({ ok: true, id: 'proj-fw' });
  });

  it('hides an unclassifiable chat from a NON-ADMIN when the row lookup fails (fail closed)', async () => {
    (prisma as any).user.findUnique.mockResolvedValue(USER);
    (prisma as any).crossModelProject.findUnique.mockRejectedValue(new Error('db down'));
    // The chat's own project could not be read: refuse rather than serve.
    await expect(frameworkChatHiddenForUser({ projectId: 'proj-unknown' }, USER.id)).resolves.toBe(true);
  });

  it('never hides it from an ADMIN, even when the row lookup fails', async () => {
    (prisma as any).user.findUnique.mockResolvedValue(ADMIN);
    (prisma as any).crossModelProject.findUnique.mockRejectedValue(new Error('db down'));
    await expect(frameworkChatHiddenForUser({ projectId: 'proj-unknown' }, ADMIN.id)).resolves.toBe(false);
    // The admin path short-circuits BEFORE the project lookup: the gate can
    // never take the surface away from the caller entitled to it.
    expect((prisma as any).crossModelProject.findUnique).not.toHaveBeenCalled();
  });

  it("hides a framework-project chat from a NON-ADMIN (the ticket's core case)", async () => {
    (prisma as any).user.findUnique.mockResolvedValue(USER);
    (prisma as any).crossModelProject.findUnique.mockResolvedValue(FRAMEWORK_ROW);
    await expect(frameworkChatHiddenForUser({ projectId: 'proj-fw' }, USER.id)).resolves.toBe(true);
  });

  it('an ordinary user\'s OWN chat stays readable (the gate is scoped to framework rows)', async () => {
    (prisma as any).user.findUnique.mockResolvedValue(USER);
    (prisma as any).crossModelProject.findUnique.mockResolvedValue(USER_ROW);
    await expect(frameworkChatHiddenForUser({ projectId: 'proj-mine' }, USER.id)).resolves.toBe(false);
  });

  it('resolves the chat\'s ONE project row, never a whole-table scan', async () => {
    // A per-chat primary-key lookup keeps a DB blip scoped to that one read
    // instead of 404-ing every regular user's session for the memo's lifetime.
    (prisma as any).user.findUnique.mockResolvedValue(USER);
    (prisma as any).crossModelProject.findUnique.mockResolvedValue(USER_ROW);
    await frameworkChatHiddenForUser({ projectId: 'proj-mine' }, USER.id);
    expect((prisma as any).crossModelProject.findUnique).toHaveBeenCalledWith({
      where: { id: 'proj-mine' },
      select: { id: true, repoUrl: true },
    });
    expect((prisma as any).crossModelProject.findMany).not.toHaveBeenCalled();
  });

  it('a chat with no projectId is never hidden (nothing to classify)', async () => {
    (prisma as any).crossModelProject.findUnique.mockRejectedValue(new Error('db down'));
    await expect(frameworkChatHiddenForUser({ projectId: null }, USER.id)).resolves.toBe(false);
  });
});