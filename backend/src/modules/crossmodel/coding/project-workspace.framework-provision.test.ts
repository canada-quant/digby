/**
 * Framework workspace provisioning (2026-11-11): the Management → Framework
 * tab's "Provision workspace" action re-sends the project's EXISTING target to
 * trigger ensureProvisioned. The framework guard must allow that idempotent
 * same-target configure (and a label-only re-pin) while still refusing a
 * re-point.
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelProject: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));
jest.mock('./workspace.service', () => ({
  __esModule: true,
  repoMirrorPath: jest.fn((id: string) => `/repos/${id}.git`),
  ensureRepoMirror: jest.fn(async () => '/repos/x.git'),
  git: jest.fn(async () => ({ stdout: '', stderr: '' })),
}));
jest.mock('fs/promises', () => ({
  __esModule: true,
  ...jest.requireActual('fs/promises'),
  access: jest.fn(async () => undefined),
}));

import prisma from '../../../config/database';
import { configureWorkspace } from './project-workspace.service';

const PROJECT = {
  id: 'p1',
  userId: 'u1',
  name: 'Digby Self-Host Lab',
  repoProvider: 'github',
  repoUrl: 'https://github.com/example-org/digby-selfhost-lab',
  defaultBranch: 'main',
  githubLabel: null,
  workspaceAt: new Date(),
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SELF_REPO = 'example-org/digby-selfhost-lab';
  (prisma.crossModelProject.findFirst as jest.Mock).mockResolvedValue(PROJECT);
  (prisma.crossModelProject.findUnique as jest.Mock).mockResolvedValue(PROJECT);
  (prisma.crossModelProject.update as jest.Mock).mockResolvedValue(PROJECT);
});

afterAll(() => {
  delete process.env.SELF_REPO;
});

it('allows an idempotent same-target configure on the framework project', async () => {
  const ws = await configureWorkspace('p1', 'u1', {
    repoUrl: PROJECT.repoUrl,
    provider: 'github',
    defaultBranch: 'main',
  });
  expect(ws?.repoUrl).toBe(PROJECT.repoUrl);
  expect(prisma.crossModelProject.findFirst).toHaveBeenCalled();
});

it('still refuses a re-point of the framework project', async () => {
  await expect(configureWorkspace('p1', 'u1', {
    repoUrl: 'https://github.com/example-org/some-other-repo',
    provider: 'github',
  })).rejects.toMatchObject({ status: 403 });
});
