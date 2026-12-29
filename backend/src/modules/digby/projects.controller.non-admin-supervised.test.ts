jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    statusCode: number;
    constructor(statusCode: number, message: string) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./platform/platform.service', () => ({
  __esModule: true,
  updateProject: jest.fn(),
  isFrameworkProject: jest.fn(() => false),
  frameworkProjectRefusal: jest.fn(() => ({ error: 'Forbidden' })),
}));
jest.mock('./langgraph/memory.graph', () => ({
  __esModule: true,
  getProjectSettings: jest.fn(),
}));
jest.mock('./fleet/project-status.service', () => ({
  __esModule: true,
  getLatestProjectStatus: jest.fn(),
}));
jest.mock('./platform/framework-admin', () => ({
  __esModule: true,
  frameworkRowRefused: jest.fn(() => false),
  isFrameworkAdmin: jest.fn(() => false),
  FRAMEWORK_ADMIN_REFUSAL_BODY: { error: 'Forbidden' },
}));
jest.mock('./platform/framework-project', () => ({
  __esModule: true,
  isFrameworkProjectRow: jest.fn(() => false),
  instanceOwnRepoSlugSoft: jest.fn(() => null),
}));
jest.mock('./platform/instance-identity', () => ({
  __esModule: true,
  publicBaseUrl: jest.fn(() => 'https://digby.example.test'),
}));

import * as platformService from './platform/platform.service';
import { updateProject } from './projects.controller';

function mockRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('projects.controller — non-admin supervised write guard (ticket ddbf9bb7)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('PUT /projects/:id ignores supervised writes from non-admin users while forwarding for admins', async () => {
    (platformService.updateProject as jest.Mock).mockResolvedValue({
      id: 'proj-1',
      name: 'Renamed Folder',
    });

    const userReq: any = {
      user: { id: 'user-1', role: 'USER', email: 'member@example.test' },
      params: { id: 'proj-1' },
      body: { name: 'Renamed Folder', supervised: false },
    };
    const userRes = mockRes();
    await updateProject(userReq, userRes);

    expect(userRes.statusCode).toBe(200);
    const userCallArg = (platformService.updateProject as jest.Mock).mock.calls.at(-1)?.[0];
    expect(userCallArg.name).toBe('Renamed Folder');
    expect('supervised' in userCallArg).toBe(false);

    const adminReq: any = {
      user: { id: 'admin-1', role: 'ADMIN', email: 'admin@example.test' },
      params: { id: 'proj-1' },
      body: { name: 'Renamed Folder', supervised: false },
    };
    const adminRes = mockRes();
    await updateProject(adminReq, adminRes);

    expect(adminRes.statusCode).toBe(200);
    const adminCallArg = (platformService.updateProject as jest.Mock).mock.calls.at(-1)?.[0];
    expect(adminCallArg.supervised).toBe(false);
  });
});
