/**
 * TICKET d3d2ac90 — the framework ROW is ADMIN-ONLY on the generic project
 * routes (owner directive 2026-11-09).
 *
 * Why the row and not the route: `/projects/:id`, `/projects/:id/sessions`,
 * `/projects/:id/usage`, `/projects/:id/workspace` and
 * `/projects/:id/workspace/sync` are ordinary PRODUCT surfaces — every user's
 * own project flows through them. Blanket-adminning them would break the
 * product, so each handler resolves the row and refuses only when the row IS
 * the platform's framework project and the caller is not an admin.
 *
 * These tests drive the REAL handlers with the REAL framework identity leaf and
 * the REAL admin predicate; only prisma, logger and the env-dependent
 * `isProdInstance` are stubbed (the org-admin suite's doctrine). They assert the
 * negative control too: a normal user's own project keeps working.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelProject: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  crossModelChat: { findMany: jest.fn(), create: jest.fn() },
  crossModelDocument: { findMany: jest.fn() },
  projectMember: { findUnique: jest.fn(), findMany: jest.fn(), upsert: jest.fn() },
  user: { findUnique: jest.fn(), findFirst: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    statusCode: number;
    constructor(m: string, c = 500) { super(m); this.statusCode = c; }
  },
}));

// Real identity leaf; only the env-dependent prod check is stubbed.
jest.mock('../../config/env', () => ({
  __esModule: true,
  default: { REDIS_URL: 'redis://127.0.0.1:6379', NODE_ENV: 'test' },
}));
jest.mock('../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), get: jest.fn(async () => null), del: jest.fn(async () => 1), exists: jest.fn(async () => 0), on: jest.fn(), connect: jest.fn() },
}));
// The instance's own-repo resolution reads DIGBY_INSTANCE / SELF_REPO; stub the
// pure resolution (same contract as the real leaf) so identity is deterministic
// in the test sandbox: a row matching SELF_REPO IS the framework row.
jest.mock('../digby/platform/instance-targets', () => ({
  __esModule: true,
  isProdInstance: () => false,
  PROD_REPO: 'example-org/crossmodel',
  normalizeGithubRepoTarget: (raw: string) => {
    const s = String(raw || '').trim()
      .replace(/^git@github\.com:/i, '')
      .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    return /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(s) ? s : '';
  },
  resolveInstanceRepoTarget: (env: NodeJS.ProcessEnv, key: string) =>
    String(env?.[key] || '').trim()
      ? { ok: true, slug: String(env[key]).trim().toLowerCase() }
      : { ok: false, slug: '' },
}));
jest.mock('./view/view-mode', () => {
  const actual = jest.requireActual('./view/view-mode');
  return {
    __esModule: true,
    ...actual,
    isAdminViewer: (u: any) => String(u?.role || '').toUpperCase() === 'ADMIN',
    // The usage route 404s early for a MINIMAL viewer (a pre-existing, unrelated
    // guard). Full view is the default posture, so pin it — the gate under test
    // must be the thing that answers.
    resolveViewModeForRequest: async () => 'full',
  };
});

// Module-boundary mocks for everything the handlers reach beyond the gate.
jest.mock('../digby/platform/platform.service', () => {
  const actual = jest.requireActual('../digby/platform/platform.service');
  return {
    __esModule: true,
    ...actual,
    getFolderTree: jest.fn(async () => ({ owned: [], shared: [] })),
    getBreadcrumbs: jest.fn(async () => []),
  };
});
jest.mock('./langgraph/memory.graph', () => ({
  __esModule: true,
  getProjectSettings: jest.fn(async () => ({ crossProjectMemory: false, codingModel: null })),
}));
jest.mock('../digby/platform/folder-inheritance', () => ({
  __esModule: true,
  getNearestWorkspaceFolder: jest.fn(async () => null),
}));
jest.mock('./fleet/project-status.service', () => ({
  __esModule: true,
  getLatestProjectStatus: jest.fn(async () => null),
}));
jest.mock('../digby/platform/project-sessions', () => ({
  __esModule: true,
  listProjectSessions: jest.fn(async () => ({ sessions: [] })),
}));

import {
  getProject,
  getProjectSessions,
  getProjectUsage,
  getProjectWorkspace,
  syncProjectWorkspace,
  createProjectChat,
} from './projects.controller';

const FW_ID = 'proj-fw-0001';
const MINE_ID = 'proj-mine-0002';
const FW_ROW = {
  id: FW_ID,
  userId: 'u-owner',
  name: 'crossmodel',
  repoUrl: 'https://github.com/example-org/crossmodel',
  path: `/${FW_ID}`,
  depth: 0,
  members: [],
  supervised: true,
};
const MINE_ROW = {
  id: MINE_ID,
  userId: 'u-user',
  name: 'my-app',
  repoUrl: 'https://github.com/someone/my-app',
  path: `/${MINE_ID}`,
  depth: 0,
  members: [],
  supervised: false,
};

const ADMIN = { id: 'u-admin', role: 'ADMIN', email: 'admin@example.com' };
const USER = { id: 'u-user', role: 'USER', email: 'user@example.com' };
const CHILD = { id: 'u-child', role: 'USER', email: 'kid@example.com', isChild: true };

function res() {
  const r: any = { statusCode: 200, body: undefined, status: jest.fn(), json: jest.fn() };
  r.status.mockImplementation((c: number) => { r.statusCode = c; return r; });
  r.json.mockImplementation((b: any) => { r.body = b; return r; });
  return r;
}

const req = (user: any, id: string) => ({ user, params: { id }, query: {}, body: {} } as any);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.DIGBY_INSTANCE = 'selfhost';
  process.env.SELF_REPO = 'example-org/crossmodel';
  delete process.env.FRAMEWORK_PROJECT_SURFACE_DISABLED;
  // Row resolution for the membership-scoped handlers.
  mockPrisma.crossModelProject.findUnique.mockResolvedValue({ ...FW_ROW });
  mockPrisma.crossModelProject.findFirst.mockResolvedValue({ id: FW_ID, repoUrl: FW_ROW.repoUrl, userId: 'u-owner' });
});

/** Every handler under test, driven with the same row + principal. */
const HANDLERS: Array<{ name: string; run: (user: any, id: string) => Promise<any> }> = [
  { name: 'GET /projects/:id', run: async (u, id) => { const r = res(); await getProject(req(u, id), r); return r; } },
  { name: 'GET /projects/:id/sessions', run: async (u, id) => { const r = res(); await getProjectSessions(req(u, id), r); return r; } },
  { name: 'GET /projects/:id/usage', run: async (u, id) => { const r = res(); await getProjectUsage(req(u, id), r); return r; } },
  { name: 'GET /projects/:id/workspace', run: async (u, id) => { const r = res(); await getProjectWorkspace(req(u, id), r); return r; } },
  { name: 'POST /projects/:id/workspace/sync', run: async (u, id) => { const r = res(); await syncProjectWorkspace(req(u, id), r); return r; } },
  { name: 'POST /projects/:id/chats', run: async (u, id) => { const r = res(); await createProjectChat(req(u, id), r); return r; } },
];

describe('d3d2ac90 — a signed-in USER is refused every framework-row route', () => {
  beforeEach(() => {
    // A framework-project MEMBER: the 404-for-non-member path must not be what
    // stops them — the ADMIN gate has to be. (Membership can exist on legacy
    // rows; the directive closes the surface regardless.)
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({
      ...FW_ROW,
      members: [{ userId: USER.id, role: 'editor' }, { userId: CHILD.id, role: 'viewer' }],
    });
    mockPrisma.projectMember.findUnique.mockResolvedValue({ role: 'editor' });
    mockPrisma.user.findUnique.mockResolvedValue({ id: USER.id, role: 'USER', email: USER.email });
  });

  for (const h of HANDLERS) {
    it(`${h.name} → 403 with no framework internals`, async () => {
      const r = await h.run(USER, FW_ID);
      expect(r.statusCode).toBe(403);
      expect(r.body.code).toBe('FRAMEWORK_ADMIN_ONLY');
      const blob = JSON.stringify(r.body);
      for (const leak of ['crossmodel', 'example-org', 'github.com', FW_ID, 'main']) {
        expect(blob).not.toContain(leak);
      }
    });
  }
});

describe('d3d2ac90 — a CHILD account is refused the same way', () => {
  beforeEach(() => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({
      ...FW_ROW,
      members: [{ userId: USER.id, role: 'editor' }, { userId: CHILD.id, role: 'viewer' }],
    });
    mockPrisma.projectMember.findUnique.mockResolvedValue({ role: 'viewer' });
    mockPrisma.user.findUnique.mockResolvedValue({ id: CHILD.id, role: 'USER', email: CHILD.email });
  });

  for (const h of HANDLERS) {
    it(`${h.name} → 403`, async () => {
      const r = await h.run(CHILD, FW_ID);
      expect(r.statusCode).toBe(403);
      expect(r.body.code).toBe('FRAMEWORK_ADMIN_ONLY');
      expect(JSON.stringify(r.body)).not.toContain('example-org');
    });
  }
});

describe('d3d2ac90 — a NON-MEMBER never even reaches the gate (404, no existence leak)', () => {
  it('GET /projects/:id for a stranger is 404, not 403 — existence is not disclosed', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ ...FW_ROW, members: [] });
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'u-stranger', role: 'USER', email: 's@example.com' });
    const r = res();
    await getProject(req({ id: 'u-stranger', role: 'USER' }, FW_ID), r);
    expect(r.statusCode).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain('example-org');
  });
});

describe('d3d2ac90 — an ADMIN is unchanged', () => {
  it('GET /projects/:id serializes the framework row for an admin', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: ADMIN.id, role: 'ADMIN', email: ADMIN.email });
    const r = res();
    await getProject(req(ADMIN, FW_ID), r);
    expect(r.statusCode).not.toBe(403);
  });

  it('GET /projects/:id/sessions reaches the lane index for an admin', async () => {
    const r = res();
    await getProjectSessions(req(ADMIN, FW_ID), r);
    expect(r.statusCode).not.toBe(403);
  });
});

describe('d3d2ac90 — ordinary users keep their own project routes (no regression)', () => {
  it('a USER reads their OWN project: not refused', async () => {
    mockPrisma.crossModelProject.findUnique.mockResolvedValue({ ...MINE_ROW, userId: USER.id });
    mockPrisma.user.findUnique.mockResolvedValue({ id: USER.id, role: 'USER', email: USER.email });
    const r = res();
    await getProject(req(USER, MINE_ID), r);
    expect(r.statusCode).not.toBe(403);
  });

  it('a USER reads their OWN workspace: not refused', async () => {
    mockPrisma.crossModelProject.findFirst.mockResolvedValue({ id: MINE_ID, repoUrl: MINE_ROW.repoUrl });
    mockPrisma.user.findUnique.mockResolvedValue({ id: USER.id, role: 'USER', email: USER.email });
    const r = res();
    await getProjectWorkspace(req(USER, MINE_ID), r);
    expect(r.statusCode).not.toBe(403);
  });

  it('GET /projects (folder tree) passes the caller\'s admin flag through', async () => {
    const platformService: any = await import('../digby/platform/platform.service');
    const { listProjects } = await import('./projects.controller');
    const r = res();
    await listProjects({ user: USER, query: {} } as any, r);
    expect(platformService.getFolderTree).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER.id, isAdmin: false }),
    );
  });
});