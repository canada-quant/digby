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

/**
 * Review M2 on PR #24 — the `frameworkLabelOnly` bypass.
 *
 * `labelOnly` means "re-pin the label of an EXISTING workspace", so it is only
 * meaningful on a row that HAS a provider. Without the `!!p.repoProvider`
 * clause, an empty `{}` call on a framework row whose `repoProvider` is
 * null/absent passed the framework guard, missed the downstream
 * `if (p.repoProvider)` idempotent early-return, and landed on the bottom
 * write: { repoProvider: 'local', repoUrl: null, ... }. The schema has NO
 * `isFramework` column, so identity resolves from `repoUrl` alone — that write
 * silently converted the platform surface into an ordinary user project and
 * stood down every guard, the Management tab and the d3d2ac90 admin gates.
 *
 * Fail-first baseline for these two cases is the SUPERSEDED PR #24 head
 * (95d141e0), i.e. the relaxation-without-the-clause this PR repairs; on
 * pre-relaxation main the same call is refused by the unconditional guard, so
 * the regression half is not expressible there. The feature half below (an
 * idempotent same-target configure must be ALLOWED) fails on main, which is
 * the dead end this change closes.
 */
describe('framework row whose repoProvider is null/absent (review M2)', () => {
  // The framework identity leg here is repoUrl = SELF_REPO (set in beforeEach);
  // the provider is null, which is the state the bypass needs.
  const UNCONFIGURED_FRAME = {
    ...PROJECT,
    repoProvider: null,
    repoUrl: 'https://github.com/example-org/digby-selfhost-lab',
    workspaceAt: null,
  };

  beforeEach(() => {
    (prisma.crossModelProject.findFirst as jest.Mock).mockResolvedValue(UNCONFIGURED_FRAME);
    (prisma.crossModelProject.findUnique as jest.Mock).mockResolvedValue(UNCONFIGURED_FRAME);
  });

  it('an empty {} configure is REFUSED and never writes repoUrl:null', async () => {
    await expect(configureWorkspace('p1', 'u1', {})).rejects.toMatchObject({ status: 403 });

    // The identity-erasing write is the defect: assert on the DATA, not just
    // the throw — a future refactor that throws after writing must still fail.
    const writes = (prisma.crossModelProject.update as jest.Mock).mock.calls;
    for (const [arg] of writes) {
      expect(arg?.data?.repoUrl).not.toBe(null);
      expect(arg?.data?.repoProvider).not.toBe('local');
    }
  });

  it('a label-only re-pin is REFUSED on an UNCONFIGURED framework row (nothing to re-pin)', async () => {
    // Same shape the tool/HTTP seam produces for "just re-pin the label".
    await expect(configureWorkspace('p1', 'u1', { githubLabel: 'example-org' }))
      .rejects.toMatchObject({ status: 403 });
    expect(prisma.crossModelProject.update).not.toHaveBeenCalled();
  });

  it('negative control: a NON-framework project with no provider still configures (fix is not over-broad)', async () => {
    (prisma.crossModelProject.findFirst as jest.Mock).mockResolvedValue({
      ...PROJECT,
      repoProvider: null,
      repoUrl: null,
      workspaceAt: null,
    });
    (prisma.crossModelProject.findUnique as jest.Mock).mockResolvedValue({
      ...PROJECT,
      repoProvider: null,
      repoUrl: null,
      workspaceAt: null,
    });

    await configureWorkspace('p1', 'u1', {});
    // An ordinary plain project still becomes a Digby-owned local workspace —
    // the guard must not turn into "framework rows AND every unconfigured one".
    // Assert on the WRITE payload: the returned WorkspaceInfo is re-read via
    // findUnique, which this suite stubs to the pre-call row.
    expect(prisma.crossModelProject.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: expect.objectContaining({ repoProvider: 'local', repoUrl: null }),
    });
  });
});
