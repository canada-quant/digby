/**
 * Agent commits are authored with THIS instance's identity (platform/
 * instance-identity), never a fixed vendor address — exercised against REAL git:
 *   - the mirror-local seed commit for an empty upstream (seedEmptyMirrorBase),
 *   - the per-worktree repo-local identity (setWorktreeIdentity),
 *   - a harness commit through git() (gitEnv's GIT_AUTHOR_* / GIT_COMMITTER_*).
 *
 * CODING_WORKSPACE_ROOT is overridden BEFORE the module is required (it is read
 * at module load), so the mirror + worktrees land in the tmp dir.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-ws-identity-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ws = require('./workspace.service') as typeof import('./workspace.service');

const plainGit = (args: string[], cwd: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();

const saved = { FRONTEND_URL: process.env.FRONTEND_URL, SELFHOST_PUBLIC_URL: process.env.SELFHOST_PUBLIC_URL };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function emptyRemote(name: string): string {
  const remote = path.join(ROOT, `${name}.git`);
  plainGit(['init', '--bare', '-b', 'main', remote], ROOT);
  return remote;
}

describe('workspace git identity follows the instance', () => {
  test('a configured instance: seed commit, worktree config and harness commits all use noreply@<host>', async () => {
    process.env.FRONTEND_URL = 'https://ai.acme.example,http://localhost:8247';
    delete process.env.SELFHOST_PUBLIC_URL;
    const remote = emptyRemote('remote-a');
    const wt = await ws.ensureWorktree('proj-identity-a', 's-id-a', remote, 'main', 'digby/session-s-id-a', null);

    // The mirror-local seed commit (empty upstream).
    expect(plainGit(['log', '-1', '--format=%an <%ae> / %cn <%ce>', 'HEAD'], wt))
      .toBe('Digby <noreply@ai.acme.example> / Digby <noreply@ai.acme.example>');
    // Repo-local identity for the lane's own shell-side commits.
    expect(plainGit(['config', '--local', 'user.name'], wt)).toBe('Digby');
    expect(plainGit(['config', '--local', 'user.email'], wt)).toBe('noreply@ai.acme.example');
    // A harness commit through git(): author AND committer from gitEnv.
    await ws.git(['commit', '--allow-empty', '--no-verify', '-m', 'harness commit'], wt);
    expect(plainGit(['log', '-1', '--format=%ae %ce', 'HEAD'], wt)).toBe('noreply@ai.acme.example noreply@ai.acme.example');
  });

  test('an unconfigured instance commits as noreply@localhost — never a vendor address', async () => {
    delete process.env.FRONTEND_URL;
    delete process.env.SELFHOST_PUBLIC_URL;
    const remote = emptyRemote('remote-b');
    const wt = await ws.ensureWorktree('proj-identity-b', 's-id-b', remote, 'main', 'digby/session-s-id-b', null);

    const authors = plainGit(['log', '--format=%ae %ce', 'HEAD'], wt);
    expect(authors).toBe('noreply@localhost noreply@localhost');
    expect(plainGit(['config', '--local', 'user.email'], wt)).toBe('noreply@localhost');
    expect(authors).not.toMatch(/digby\.ai/);
  });
});
