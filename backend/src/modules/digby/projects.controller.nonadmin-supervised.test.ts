import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: {},
}));

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../middleware/error-handler', () => ({
  AppError: class AppError extends Error {
    statusCode: number;
    constructor(statusCode: number, message: string) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

jest.mock('./langgraph/memory.graph', () => ({
  getProjectSettings: jest.fn(),
}));

jest.mock('./fleet/project-status.service', () => ({
  getLatestProjectStatus: jest.fn(),
}));

jest.mock('./platform/platform.service', () => ({
  updateProject: jest.fn(),
  getFolderTree: jest.fn(),
  createProject: jest.fn(),
  deleteProject: jest.fn(),
  archiveProject: jest.fn(),
  isFrameworkProject: jest.fn(() => false),
  frameworkProjectRefusal: jest.fn(),
}));

import * as platformService from './platform/platform.service';
import { updateProject } from './projects.controller';

function mockRes() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
}

describe('projects.controller — non-admin supervised write guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('PUT /projects/:id ignores supervised writes from non-admin users while forwarding for admins', async () => {
    (platformService.updateProject as jest.Mock).mockResolvedValue({
      id: 'proj-1',
      name: 'Renamed Folder',
    } as never);

    const userReq: any = {
      user: { id: 'user-1', role: 'USER', email: 'member@example.test' },
      params: { id: 'proj-1' },
      body: { name: 'Renamed Folder', supervised: false },
    };
    const userRes = mockRes();
    await updateProject(userReq, userRes);

    expect(userRes.statusCode).toBe(200);
    const userCallArg = (platformService.updateProject as jest.Mock).mock.calls.at(-1)?.[0] as Record<string, unknown>;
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
    const adminCallArg = (platformService.updateProject as jest.Mock).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(adminCallArg.supervised).toBe(false);
  });
});
