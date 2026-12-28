/**
 * Unit tests for git ref and SHA argument validation in workspace.service.ts.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) },
}));

import {
  isSafeGitRefArg,
  isSafeGitSha,
  ensureWorktree,
  ensureBlankWorktree,
} from './workspace.service';

describe('workspace.service git ref & SHA argument validation', () => {
  it('accepts valid branch and tag refs', () => {
    for (const ref of [
      'main',
      'develop',
      'digby/session-583e3bf9',
      'release/v1.3.10',
      'feat_123-abc.def',
      'refs/heads/main',
    ]) {
      expect(isSafeGitRefArg(ref)).toBe(true);
    }
  });

  it('rejects option-like, traversal, lock-suffixed, empty, and malformed refs', () => {
    for (const bad of [
      '',
      '-b',
      '--upload-pack=sh',
      '/leading-slash',
      'trailing-slash/',
      'trailing-dot.',
      'branch.lock',
      'a..b',
      'main@{1}',
      'a//b',
      'has space',
      'has\ttab',
      'has\nnewline',
      'has\u0000nul',
      'bad~1',
      'bad^2',
      'bad:ref',
      'bad?glob',
      'bad*glob',
      'bad[0]',
      'bad\\slash',
      'a'.repeat(257),
    ]) {
      expect(isSafeGitRefArg(bad)).toBe(false);
    }
  });

  it('accepts 7..64 hex SHAs and rejects non-hex or option-like strings', () => {
    expect(isSafeGitSha('1a2b3c4')).toBe(true);
    expect(isSafeGitSha('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(isSafeGitSha('A'.repeat(64))).toBe(true);
    for (const bad of ['', '123456', 'g123456', '--index', '1a2b3c4;id', 'a'.repeat(65)]) {
      expect(isSafeGitSha(bad)).toBe(false);
    }
  });

  it('rejects invalid baseBranch or session branch before invoking git in ensureWorktree and ensureBlankWorktree', async () => {
    await expect(
      ensureWorktree('p1', 's1', 'https://example.invalid/repo.git', '--bad-base', 'digby/session-1'),
    ).rejects.toThrow('Invalid base branch ref: --bad-base');

    await expect(
      ensureWorktree('p1', 's1', 'https://example.invalid/repo.git', 'main', '--bad-branch'),
    ).rejects.toThrow('Invalid session branch ref: --bad-branch');

    await expect(
      ensureBlankWorktree('s1', '../bad', 'digby/session-1'),
    ).rejects.toThrow('Invalid base branch ref: ../bad');

    await expect(
      ensureBlankWorktree('s1', 'main', 'branch@{0}'),
    ).rejects.toThrow('Invalid session branch ref: branch@{0}');
  });
});
