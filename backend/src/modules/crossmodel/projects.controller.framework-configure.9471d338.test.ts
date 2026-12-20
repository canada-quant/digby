/**
 * projects.controller — framework CONFIGURE guard pin (review M1 on PR #24).
 *
 * The framework workspace (repo URL, branch, mirror path) is an admin-only
 * internal (ticket d3d2ac90). Its SIBLING handlers — getProjectWorkspace and
 * syncProjectWorkspace — gate the row with
 * `if (refuseFrameworkRow(req, project)) return sendFrameworkRefusal(res)`.
 * `configureProjectWorkspace` omitted that pair, which stayed INERT only while
 * `configureWorkspace` refused every framework call at the service layer. The
 * moment the service guard learned to allow an idempotent same-target
 * re-configure (the Management tab's "Provision workspace"), the omission went
 * live: a non-admin OWNER of the framework row reached configureWorkspace +
 * ensureProvisioned — a network clone/fetch with the caller's GitHub token and
 * a disk write under repos/<id>.git — with no admin answer on the path.
 *
 * This suite pins the CONTROLLER wiring with the REAL gate
 * (`framework-admin.refuseFrameworkRow` → `framework-project` identity +
 * `view-mode.isAdminViewer`). The service module is stubbed so "the service was
 * never entered" is an observation, not an inference.
 */
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelProject: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
};
jest.mock('../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error { statusCode: number; constructor(m: string, c = 500) { super(m); this.statusCode = c; } },
}));

// The service is the thing the gate must protect. Stub it so a call is
// observable: on the pre-fix controller these mocks ARE invoked (a 200), on
// the fixed controller they must not be.
const mockSvc = {
  configureWorkspace: jest.fn(async () => ({ repoUrl: 'example-org/crossmodel', provider: 'github', provisioned: true })),
  ensureProvisioned: jest.fn(async () => undefined),
  getWorkspace: jest.fn(async () => ({ repoUrl: 'example-org/crossmodel', provider: 'github', provisioned: true })),
};
jest.mock('../digby/coding/project-workspace.service', () => ({ __esModule: true, ...mockSvc }));

// Heavy barrels the controller imports at module scope (same stubs the sibling
// framework-guard suite uses, so this pins the controller and nothing else).
jest.mock('../digby/platform/platform.service', () => ({
  __esModule: true,
  isFrameworkProject: (row: any) => row?.repoUrl === 'example-org/crossmodel',
  frameworkProjectRefusal: (action: string) => `The Digby Framework project is a platform surface and cannot be ${action}ed like a user project (manage it from Manager → Framework).`,
}));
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

import { configureProjectWorkspace } from './projects.controller';

const OWNER = 'u-owner';
const FW = 'proj-fw';
const FRAMEWORK_ROW = { id: FW, userId: OWNER, name: 'crossmodel', repoUrl: 'example-org/crossmodel' };

function res() {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
}
const req = (over: Record<string, unknown> = {}) =>
  ({ user: { id: OWNER, role: 'USER' }, params: { id: FW }, body: {}, ...over } as any);

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.crossModelProject.findFirst.mockResolvedValue({ ...FRAMEWORK_ROW });
});

describe('configureProjectWorkspace — framework admin gate (review M1)', () => {
  it('a NON-ADMIN owner is refused with the framework admin body, before any service work', async () => {
    const r = res();
    await configureProjectWorkspace(req(), r);

    // The refusal is the d3d2ac90 admin body (stable code), not the generic
    // re-point 403 the service layer answers with.
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FRAMEWORK_ADMIN_ONLY' }));

    // Nothing was configured, cloned, fetched or provisioned on the way.
    expect(mockSvc.configureWorkspace).not.toHaveBeenCalled();
    expect(mockSvc.ensureProvisioned).not.toHaveBeenCalled();
    expect(mockPrisma.crossModelProject.update).not.toHaveBeenCalled();
  });

  it('the refusal holds for the idempotent Provision-workspace shape (same target re-send)', async () => {
    // This is exactly what the Management tab POSTs when provisioning: the
    // row's OWN target. Pre-fix the service-layer relaxation let it through.
    const r = res();
    await configureProjectWorkspace(
      req({ body: { repoUrl: FRAMEWORK_ROW.repoUrl, provider: 'github', defaultBranch: 'main' } }),
      r,
    );
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FRAMEWORK_ADMIN_ONLY' }));
    expect(mockSvc.configureWorkspace).not.toHaveBeenCalled();
    expect(mockSvc.ensureProvisioned).not.toHaveBeenCalled();
  });

  it('an ADMIN owner still provisions the framework workspace (the gate is not over-broad)', async () => {
    const r = res();
    await configureProjectWorkspace(req({ user: { id: OWNER, role: 'ADMIN' }, body: {} }), r);

    expect(mockSvc.configureWorkspace).toHaveBeenCalledWith(FW, OWNER, expect.any(Object));
    expect(mockSvc.ensureProvisioned).toHaveBeenCalled();
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(r.status).not.toHaveBeenCalledWith(403);
  });

  it('a non-framework project is untouched by the gate', async () => {
    mockPrisma.crossModelProject.findFirst.mockResolvedValue({ id: 'p-ord', userId: OWNER, name: 'ordinary', repoUrl: null });
    const r = res();
    await configureProjectWorkspace(req({ params: { id: 'p-ord' }, body: { provider: 'local' } }), r);

    expect(mockSvc.configureWorkspace).toHaveBeenCalledWith('p-ord', OWNER, expect.any(Object));
    expect(r.status).not.toHaveBeenCalledWith(403);
  });

  it('a project the caller does not own keeps the exact 404 (no gate leak, no service call)', async () => {
    mockPrisma.crossModelProject.findFirst.mockResolvedValue(null);
    const r = res();
    await configureProjectWorkspace(req({ user: { id: 'someone-else', role: 'USER' } }), r);

    expect(r.status).toHaveBeenCalledWith(404);
    expect(mockSvc.configureWorkspace).not.toHaveBeenCalled();
  });
});
