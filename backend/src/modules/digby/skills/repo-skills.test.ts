/**
 * ENG-6 — repository skill discovery (skills/repo-skills.ts) over a REAL temp
 * worktree: both folder conventions, precedence, bounds, and the refusals that
 * keep a repository's files from escaping their folder (symlinks, `..`).
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { cleanSkillFilePath, discoverRepoSkills, listSkillFiles, readRepoSkillFile, readSkillMd, REPO_SKILL_LIMITS } from './repo-skills';

const SKILL = (name: string, description = `About ${name}.`, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# ${name}\nStep one.\n`;

let wt: string;
let outside: string;

async function write(rel: string, text: string, base = wt) {
  const p = path.join(base, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text);
  return p;
}

beforeEach(async () => {
  wt = await fs.mkdtemp(path.join(os.tmpdir(), 'eng6-wt-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'eng6-outside-'));
});
afterEach(async () => {
  await fs.rm(wt, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe('discoverRepoSkills', () => {
  it('finds skills under .digby/skills and .claude/skills', async () => {
    await write('.digby/skills/deploy/SKILL.md', SKILL('deploy'));
    await write('.claude/skills/review/SKILL.md', SKILL('review', 'Review a diff.', 'when_to_use: before a merge\n'));
    const d = await discoverRepoSkills(wt);
    expect(d.problems).toEqual([]);
    expect(d.skills.map((s) => [s.name, s.root, s.folder])).toEqual([['deploy', '.digby/skills', 'deploy'], ['review', '.claude/skills', 'review']]);
    expect(d.skills[1].whenToUse).toBe('before a merge');
    expect(d.skills[0].dir).toBe(await fs.realpath(path.join(wt, '.digby/skills/deploy')));
  });

  it('.digby/skills wins a name clash over .claude/skills, and the loser is reported', async () => {
    await write('.digby/skills/deploy/SKILL.md', SKILL('deploy', 'Digby version.'));
    await write('.claude/skills/deploy/SKILL.md', SKILL('deploy', 'Claude version.'));
    const d = await discoverRepoSkills(wt);
    expect(d.skills).toHaveLength(1);
    expect(d.skills[0]).toMatchObject({ name: 'deploy', description: 'Digby version.', root: '.digby/skills' });
    expect(d.problems).toEqual([{ path: '.claude/skills/deploy/SKILL.md', reason: expect.stringMatching(/already defined in \.digby\/skills\/deploy/) }]);
  });

  it('uses the folder name when the front-matter omits name, and reports invalid SKILL.md files', async () => {
    await write('.claude/skills/from-folder/SKILL.md', '---\ndescription: No name key.\n---\nBody\n');
    await write('.claude/skills/broken/SKILL.md', '# no front-matter\n');
    await write('.claude/skills/empty-dir/.keep', '');
    await write('.claude/skills/README.md', 'a stray file next to the folders');
    const d = await discoverRepoSkills(wt);
    expect(d.skills.map((s) => s.name)).toEqual(['from-folder']);
    expect(d.problems.map((p) => p.path)).toEqual(['.claude/skills/broken/SKILL.md', '.claude/skills/empty-dir/SKILL.md']);
    expect(d.problems[0].reason).toMatch(/front-matter/);
    expect(d.problems[1].reason).toMatch(/no SKILL.md/);
  });

  it('refuses a SKILL.md over 64 KB', async () => {
    await write('.digby/skills/huge/SKILL.md', SKILL('huge') + 'x'.repeat(70 * 1024));
    const d = await discoverRepoSkills(wt);
    expect(d.skills).toEqual([]);
    expect(d.problems[0].reason).toMatch(/the limit is 65,536/);
  });

  it('refuses symlinks: a symlinked skills root, a symlinked skill folder and a symlinked SKILL.md', async () => {
    await write('real/SKILL.md', SKILL('escaped'), outside);
    await fs.mkdir(path.join(wt, '.claude'), { recursive: true });
    await fs.symlink(outside, path.join(wt, '.claude', 'skills')); // root → outside the repo
    await fs.mkdir(path.join(wt, '.digby', 'skills'), { recursive: true });
    await fs.symlink(path.join(outside, 'real'), path.join(wt, '.digby', 'skills', 'linked-dir'));
    await fs.mkdir(path.join(wt, '.digby', 'skills', 'linked-file'));
    await fs.symlink(path.join(outside, 'real', 'SKILL.md'), path.join(wt, '.digby', 'skills', 'linked-file', 'SKILL.md'));
    const d = await discoverRepoSkills(wt);
    expect(d.skills).toEqual([]);
    expect(d.problems).toEqual(expect.arrayContaining([
      { path: '.digby/skills/linked-dir', reason: 'a symlink — refused' },
      { path: '.digby/skills/linked-file/SKILL.md', reason: 'SKILL.md is a symlink — refused' },
      { path: '.claude/skills', reason: expect.stringMatching(/symlink/) },
    ]));
  });

  it('is empty (never throws) for a missing worktree, no skills folder, or no worktree at all', async () => {
    expect(await discoverRepoSkills(path.join(wt, 'nope'))).toEqual({ skills: [], problems: [] });
    expect(await discoverRepoSkills(wt)).toEqual({ skills: [], problems: [] });
    expect(await discoverRepoSkills('')).toEqual({ skills: [], problems: [] });
  });

  it('reads at most maxDirsPerRoot folders per root and says so', async () => {
    for (let k = 0; k <= REPO_SKILL_LIMITS.maxDirsPerRoot; k++) await write(`.digby/skills/s${String(k).padStart(3, '0')}/SKILL.md`, SKILL(`s${String(k).padStart(3, '0')}`));
    const d = await discoverRepoSkills(wt);
    expect(d.skills).toHaveLength(REPO_SKILL_LIMITS.maxDirsPerRoot);
    expect(d.problems[0].reason).toMatch(/only the first 100 are read/);
  });
});

describe('readRepoSkillFile — confined to the skill folder', () => {
  let dir: string;
  beforeEach(async () => {
    await write('.digby/skills/deploy/SKILL.md', SKILL('deploy'));
    await write('.digby/skills/deploy/reference.md', '# Reference\nUse the blue button.');
    await write('.digby/skills/deploy/templates/report.md', 'Report: {{x}}');
    await write('secret.txt', 'placeholder-not-a-secret');
    dir = path.join(wt, '.digby/skills/deploy');
  });

  it('reads a file and a nested file (a leading ./ is fine)', async () => {
    expect(await readRepoSkillFile(dir, 'reference.md')).toEqual({ ok: true, path: 'reference.md', content: '# Reference\nUse the blue button.', bytes: 32, truncated: false });
    expect(await readRepoSkillFile(dir, './templates/report.md')).toMatchObject({ ok: true, path: 'templates/report.md', content: 'Report: {{x}}' });
  });

  it('refuses .., absolute paths, backslashes, folders and missing files', async () => {
    expect(await readRepoSkillFile(dir, '../../../secret.txt')).toMatchObject({ ok: false, reason: expect.stringMatching(/"\.\." is not allowed/) });
    expect(await readRepoSkillFile(dir, 'templates/../../../../secret.txt')).toMatchObject({ ok: false, reason: expect.stringMatching(/"\.\." is not allowed/) });
    expect(await readRepoSkillFile(dir, path.join(wt, 'secret.txt'))).toMatchObject({ ok: false, reason: expect.stringMatching(/relative to the skill folder/) });
    expect(await readRepoSkillFile(dir, '..\\secret.txt')).toMatchObject({ ok: false, reason: expect.stringMatching(/forward slashes/) });
    expect(await readRepoSkillFile(dir, 'templates')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a regular file/) });
    expect(await readRepoSkillFile(dir, 'nope.md')).toMatchObject({ ok: false, reason: expect.stringMatching(/no such file/) });
    expect(await readRepoSkillFile(dir, '')).toMatchObject({ ok: false });
    expect(await readRepoSkillFile(dir, 42)).toMatchObject({ ok: false });
  });

  it('refuses a symlinked file and a path through a symlinked folder, even when they point inside the repo', async () => {
    await fs.symlink(path.join(wt, 'secret.txt'), path.join(dir, 'link.txt'));
    await fs.symlink(outside, path.join(dir, 'linked-folder'));
    await write('leak.md', 'outside content', outside);
    expect(await readRepoSkillFile(dir, 'link.txt')).toMatchObject({ ok: false, reason: 'link.txt is a symlink — refused' });
    expect(await readRepoSkillFile(dir, 'linked-folder/leak.md')).toMatchObject({ ok: false, reason: 'linked-folder is a symlink — refused' });
  });

  it('cuts a file over 64 KB and refuses a binary one', async () => {
    await write('.digby/skills/deploy/big.txt', 'y'.repeat(REPO_SKILL_LIMITS.fileReadMaxBytes + 10));
    await fs.writeFile(path.join(dir, 'blob.bin'), Buffer.from([0x50, 0x00, 0x4b]));
    const big = await readRepoSkillFile(dir, 'big.txt');
    expect(big).toMatchObject({ ok: true, truncated: true, bytes: REPO_SKILL_LIMITS.fileReadMaxBytes + 10 });
    expect(big.ok && big.content.length).toBe(REPO_SKILL_LIMITS.fileReadMaxBytes);
    expect(await readRepoSkillFile(dir, 'blob.bin')).toMatchObject({ ok: false, reason: expect.stringMatching(/looks binary/) });
  });

  it('cleanSkillFilePath drops "." segments and refuses ".." anywhere', () => {
    expect(cleanSkillFilePath('./a/./b.md')).toEqual({ ok: true, segments: ['a', 'b.md'] });
    expect(cleanSkillFilePath('a/../b.md')).toMatchObject({ ok: false });
    expect(cleanSkillFilePath('~/x')).toMatchObject({ ok: false });
    expect(cleanSkillFilePath('C:/x')).toMatchObject({ ok: false });
    expect(cleanSkillFilePath('a\u0000b')).toMatchObject({ ok: false });
    expect(cleanSkillFilePath('x'.repeat(513))).toMatchObject({ ok: false });
  });
});

describe('listSkillFiles + readSkillMd', () => {
  it('lists the folder (SKILL.md, hidden entries and symlinks left out)', async () => {
    const dir = path.dirname(await write('.digby/skills/deploy/SKILL.md', SKILL('deploy')));
    await write('.digby/skills/deploy/reference.md', 'r');
    await write('.digby/skills/deploy/scripts/run.sh', 'echo hi');
    await write('.digby/skills/deploy/.hidden', 'h');
    await fs.symlink(outside, path.join(dir, 'zlink'));
    expect(await listSkillFiles(dir)).toEqual({ files: ['reference.md', 'scripts/run.sh'], more: false });
  });

  it('readSkillMd re-reads a folder safely', async () => {
    const dir = path.dirname(await write('.digby/skills/deploy/SKILL.md', SKILL('deploy')));
    expect(await readSkillMd(dir)).toMatchObject({ ok: true, skill: { name: 'deploy', body: '# deploy\nStep one.' } });
    expect(await readSkillMd(path.join(wt, 'missing'))).toEqual({ ok: false, error: 'no SKILL.md in the folder' });
  });
});

describe('discoverRepoSkills — multi-harness cross-standard roots', () => {
  it('discovers skills from .agents/skills, .gemini/skills, .cursor/skills, .codex/skills, .opencode/skills, .windsurf/skills, and .github/skills with .digby/skills winning precedence', async () => {
    await write('.digby/skills/shared/SKILL.md', SKILL('shared', 'Digby primary.'));
    await write('.agents/skills/shared/SKILL.md', SKILL('shared', 'Open standard shadowed.'));
    await write('.agents/skills/open-std/SKILL.md', SKILL('open-std', 'Open Agent Skills root.'));
    await write('.gemini/skills/gem-ops/SKILL.md', SKILL('gem-ops', 'Gemini skill.'));
    await write('.cursor/skills/cur-ops/SKILL.md', SKILL('cur-ops', 'Cursor skill.'));
    await write('.opencode/skills/oc-ops/SKILL.md', SKILL('oc-ops', 'OpenCode skill.'));
    await write('.windsurf/skills/ws-ops/SKILL.md', SKILL('ws-ops', 'Windsurf skill.'));
    await write('.github/skills/gh-ops/SKILL.md', SKILL('gh-ops', 'Copilot skill.'));
    const d = await discoverRepoSkills(wt);
    expect(d.skills.map((s) => [s.name, s.root])).toEqual([
      ['shared', '.digby/skills'],
      ['open-std', '.agents/skills'],
      ['gem-ops', '.gemini/skills'],
      ['cur-ops', '.cursor/skills'],
      ['oc-ops', '.opencode/skills'],
      ['ws-ops', '.windsurf/skills'],
      ['gh-ops', '.github/skills'],
    ]);
    expect(d.problems).toEqual([
      { path: '.agents/skills/shared/SKILL.md', reason: expect.stringMatching(/already defined in \.digby\/skills\/shared/) },
    ]);
  });
});
