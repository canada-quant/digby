import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TurnSnapshotStore, createReplCompleter } from '../src/local/snapshots';

describe('TurnSnapshotStore (/rewind, /diff) & @file REPL completion', () => {
  it('captures pre-turn snapshots, rewinds modified & newly created files, and reports diff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-snap-'));
    try {
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n');
      const store = new TurnSnapshotStore(dir);
      const s1 = await store.capture('initial edit');
      expect(s1.turn).toBe(1);

      // Mutate existing file + create a brand new file
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 999;\n');
      fs.writeFileSync(path.join(dir, 'extra.ts'), 'export const extra = true;\n');

      const diffText = await store.diff();
      expect(diffText).toContain('app.ts');
      expect(diffText).toContain('extra.ts');

      const rw = await store.rewind(1);
      expect(rw.ok).toBe(true);
      expect(rw.restored).toEqual(['app.ts']);
      expect(rw.removed).toEqual(['extra.ts']);
      expect(fs.readFileSync(path.join(dir, 'app.ts'), 'utf8')).toBe('export const v = 1;\n');
      expect(fs.existsSync(path.join(dir, 'extra.ts'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to restore through a swapped directory symlink out of the workspace', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-snap-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-snap-outside-'));
    try {
      fs.mkdirSync(path.join(dir, 'x'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'x', 'authorized_keys'), 'original');
      const store = new TurnSnapshotStore(dir);
      await store.capture('pre-turn');

      // Untrusted repo trick: swap the directory for a symlink pointing outside.
      fs.rmSync(path.join(dir, 'x'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dir, 'x'), 'dir');

      const rw = await store.rewind(1);
      expect(rw.ok).toBe(true);
      expect(rw.restored).toEqual([]);
      expect(rw.refused).toContain('x/authorized_keys');
      // /rewind must never write through the symlink outside the workspace.
      expect(fs.existsSync(path.join(outside, 'authorized_keys'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses to delete through a symlink pointing outside the workspace during rewind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-snap-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-snap-outside-'));
    try {
      const victim = path.join(outside, 'keep.txt');
      fs.writeFileSync(victim, 'do-not-delete');
      const store = new TurnSnapshotStore(dir);
      await store.capture('pre-turn');

      // Symlink file pointing outside created after snapshot
      fs.symlinkSync(victim, path.join(dir, 'escape.txt'));
      const rw = await store.rewind(1);
      expect(rw.ok).toBe(true);
      expect(fs.existsSync(victim)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('completes slash commands and @file workspace paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-comp-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), '');
      fs.writeFileSync(path.join(dir, 'src', 'helper.ts'), '');

      const complete = createReplCompleter(dir);
      const [slashHits] = complete('/rew');
      expect(slashHits).toEqual(['/rewind']);

      const [fileHits, sub] = complete('inspect @src/ind');
      expect(sub).toBe('@src/ind');
      expect(fileHits).toEqual(['@src/index.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves gitignored files (.env) and does not overwrite in-repo symlink targets during git /rewind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-git-snap-'));
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });

      fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n*.log\n');
      fs.writeFileSync(path.join(dir, '.env'), 'SECRET=keep_me\n');
      fs.writeFileSync(path.join(dir, 'target.txt'), 'real target content\n');
      fs.symlinkSync('target.txt', path.join(dir, 'alias.txt'));
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n');
      execFileSync('git', ['add', '.gitignore', 'target.txt', 'alias.txt', 'app.ts'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

      const store = new TurnSnapshotStore(dir);
      const snap = await store.capture('pre-turn');
      expect(snap.gitTreeSha).toMatch(/^[0-9a-f]{40,64}$/i);

      // Modify tracked file and create a new untracked file
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 2;\n');
      fs.writeFileSync(path.join(dir, 'temp.ts'), 'export const tmp = true;\n');

      const rw = await store.rewind(1);
      expect(rw.ok).toBe(true);
      expect(rw.restored).toEqual(['app.ts']);
      expect(rw.removed).toEqual(['temp.ts']);
      // Gitignored .env MUST still exist untouched
      expect(fs.existsSync(path.join(dir, '.env'))).toBe(true);
      expect(fs.readFileSync(path.join(dir, '.env'), 'utf8')).toBe('SECRET=keep_me\n');
      // In-repo symlink target MUST retain its real content (not overwritten with "target.txt")
      expect(fs.readFileSync(path.join(dir, 'target.txt'), 'utf8')).toBe('real target content\n');
      expect(fs.lstatSync(path.join(dir, 'alias.txt')).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
