/**
 * Tests for local-checkout (`clientWorkspace`) repository skill discovery,
 * loading, supporting file reads, secret-path refusals, and client agent guide.
 */

jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test' },
  default: { NODE_ENV: 'test' },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    user: { findUnique: jest.fn() },
    userSkill: { findMany: jest.fn(), findFirst: jest.fn() },
    crossModelChat: { findFirst: jest.fn() },
    namedAgent: { findFirst: jest.fn() },
  },
}));

import {
  discoverClientRepoSkills,
  listClientSkillFiles,
  readClientRepoSkillFile,
  type ClientRepoSkillReader,
} from './repo-skills';
import { loadRunSkills } from './run-skills';
import { buildClientAgentGuide } from '../coding/agent';

function makeReader(tree: {
  dirs: Record<string, Array<{ name: string; type: string }>>;
  files: Record<string, string>;
}): ClientRepoSkillReader {
  return {
    async listDir(p: string) {
      const key = p.replace(/^\/+|\/+$/g, '') || '.';
      if (!(key in tree.dirs)) {
        const err: any = new Error(`not found: ${key}`);
        err.code = 'not_found';
        throw err;
      }
      return tree.dirs[key];
    },
    async readFile(p: string) {
      const key = p.replace(/^\/+|\/+$/g, '');
      if (!(key in tree.files)) {
        const err: any = new Error(`not found: ${key}`);
        err.code = 'not_found';
        throw err;
      }
      const content = tree.files[key];
      return { content, bytes: Buffer.byteLength(content, 'utf8') };
    },
  };
}

describe('discoverClientRepoSkills & client-backed skill loading', () => {
  it('discovers .digby/skills before .claude/skills, refuses symlinks, and handles clashes', async () => {
    const reader = makeReader({
      dirs: {
        '.digby/skills': [
          { name: 'release', type: 'dir' },
          { name: 'linked-evil', type: 'symlink' },
        ],
        '.claude/skills': [
          { name: 'release', type: 'dir' },
          { name: 'triage', type: 'dir' },
        ],
        '.digby/skills/release': [
          { name: 'SKILL.md', type: 'file' },
          { name: 'checklist.md', type: 'file' },
          { name: '.env', type: 'file' },
        ],
      },
      files: {
        '.digby/skills/release/SKILL.md': '---\nname: release\ndescription: Ship a Digby release\n---\n1. Run tests.\n2. Tag release.\n',
        '.digby/skills/release/checklist.md': '- Verify changelog\n- Tag semver\n',
        '.digby/skills/release/.env': 'SECRET_KEY=do-not-read',
        '.claude/skills/release/SKILL.md': '---\nname: release\ndescription: Shadowed Claude skill\n---\nShadowed body.\n',
        '.claude/skills/triage/SKILL.md': '---\nname: triage\ndescription: Triage bug reports\n---\nCheck reproduction steps.\n',
      },
    });

    const discovery = await discoverClientRepoSkills(reader);
    expect(discovery.skills.map((s) => `${s.root}:${s.name}`)).toEqual([
      '.digby/skills:release',
      '.claude/skills:triage',
    ]);
    expect(discovery.skills[0].clientRelDir).toBe('.digby/skills/release');
    expect(discovery.problems.some((p) => p.path === '.digby/skills/linked-evil' && p.reason.includes('symlink'))).toBe(true);
    expect(discovery.problems.some((p) => p.path === '.claude/skills/release/SKILL.md' && p.reason.includes('already defined'))).toBe(true);

    // Listing omits SKILL.md and secret basenames like .env
    const listed = await listClientSkillFiles(reader, '.digby/skills/release');
    expect(listed).toEqual({ files: ['checklist.md'], more: false });

    // Reading supporting file works and refuses secret paths & path traversal
    const okRead = await readClientRepoSkillFile(reader, '.digby/skills/release', 'checklist.md');
    expect(okRead.ok).toBe(true);
    if (okRead.ok) expect(okRead.content).toContain('Verify changelog');

    const envRead = await readClientRepoSkillFile(reader, '.digby/skills/release', '.env');
    expect(envRead.ok).toBe(false);

    const escapeRead = await readClientRepoSkillFile(reader, '.digby/skills/release', '../secret.txt');
    expect(escapeRead.ok).toBe(false);
  });

  it('loads and frames local-checkout repo skills through loadRunSkills(clientWorkspace)', async () => {
    const reader = makeReader({
      dirs: {
        '.digby/skills': [{ name: 'local-deploy', type: 'dir' }],
        '.digby/skills/local-deploy': [
          { name: 'SKILL.md', type: 'file' },
          { name: 'notes.md', type: 'file' },
        ],
      },
      files: {
        '.digby/skills/local-deploy/SKILL.md': '---\nname: local-deploy\ndescription: Local deploy checklist\nallowed-tools: run_command\n---\nCheck tests before deploy.\n',
        '.digby/skills/local-deploy/notes.md': 'Use staging first.',
      },
    });

    const rs = await loadRunSkills({ userId: null, worktree: null, clientWorkspace: reader });
    expect(rs).not.toBeNull();
    expect(rs!.repoCount).toBe(1);
    expect(rs!.index).toContain('local-deploy');

    const body = await rs!.execute('load_skill', { name: 'local-deploy' });
    expect(body).toContain('BEGIN REPOSITORY SKILL "local-deploy"');
    expect(body).toContain('Check tests before deploy.');
    expect(body).toContain('allowed-tools');
    expect(body).toContain('notes.md');

    const fileOut = await rs!.execute('read_skill_file', { name: 'local-deploy', path: 'notes.md' });
    expect(fileOut).toContain('Use staging first.');
  });
});

describe('buildClientAgentGuide', () => {
  it('reads AGENTS.md, .digby/notes/learnings.md, and .digby/rules/*.md over clientWorkspace', async () => {
    const reader = makeReader({
      dirs: {
        '.digby/rules': [
          { name: '01-style.md', type: 'file' },
          { name: '.hidden.md', type: 'file' },
        ],
      },
      files: {
        'AGENTS.md': '# Local Repo Guide\nRun vitest before commit.',
        '.digby/notes/learnings.md': '# Learnings\n- Always pass --frozen-lockfile.\n',
        '.digby/rules/01-style.md': 'Prefer strict TypeScript.',
      },
    });

    const guide = await buildClientAgentGuide(reader);
    expect(guide).toContain('=== AGENTS.md');
    expect(guide).toContain('Run vitest before commit.');
    expect(guide).toContain('=== .digby/notes/learnings.md');
    expect(guide).toContain('--frozen-lockfile');
    expect(guide).toContain('=== .digby/rules/01-style.md');
    expect(guide).toContain('Prefer strict TypeScript.');
  });

  it('falls back to CLAUDE.md when AGENTS.md is absent', async () => {
    const reader = makeReader({
      dirs: {},
      files: { 'CLAUDE.md': 'Use pnpm test.' },
    });
    const guide = await buildClientAgentGuide(reader);
    expect(guide).toContain('=== CLAUDE.md');
    expect(guide).toContain('Use pnpm test.');
  });
});
